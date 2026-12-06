import { tryFastAnswer } from './aiFastPath'
import { routeByIntent } from './aiIntentRouter'
import OpenAI from 'openai'
import { zodFunction } from 'openai/helpers/zod'
import { toolsForRole, type ToolSpec } from './aiTools'
import {
  UNTRUSTED_DATA_RULE, checkAnswer, dedupeWarnings, logWarnings, scanData, wrapUntrustedData, type SecurityWarning,
} from './aiInjectionGuard'
import { normalizeRefusal, scopeRule } from './aiScope'
import { localModel } from './aiModel'
import { toTraditional } from './zhTW'

/**
 * AI 助理：讓使用者用自然語言查詢實驗室資料。
 *
 * 採用 function calling 而非把資料塞進提示詞——模型自己決定要查什麼、查幾次，
 * 因此能回答需要多步驟推理的問題（例如「LAS 漲價後哪個配方最該調整」
 * 需要先試算成本、再看配方組成）。
 *
 * 查詢工具定義在 aiTools.ts，與模型供應商無關；本檔只負責串接模型。
 *
 * 模型由本機 Ollama 提供（相容 OpenAI API），預設 qwen2.5:7b-instruct（見 aiModel.ts），可用
 * OLLAMA_BASE_URL / OLLAMA_MODEL 覆寫。
 */

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1'
const MODEL = localModel()

/** 單次對話最多讓模型呼叫幾輪工具，避免異常情況下無限循環 */
const MAX_ITERATIONS = 8
const MAX_OUTPUT_TOKENS = 600
const REQUEST_TIMEOUT_MS = 240_000

/** 問題長度上限——每次呼叫都是實際費用 */
export const MAX_QUESTION_LENGTH = 2000

/** 保留最近幾輪對話作為上下文 */
const HISTORY_TURNS = 6

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface ToolCallRecord {
  name: string
  input: unknown
}

export interface AssistantReply {
  answer: string
  /** 這次回答實際查了哪些資料，讓使用者能驗證來源 */
  toolCalls: ToolCallRecord[]
  usage: { inputTokens: number; outputTokens: number }
  /** 資料或回答中偵測到疑似提示注入的內容，供前端提醒使用者人工確認 */
  securityWarnings?: SecurityWarning[]
}

export class AiNotConfiguredError extends Error {
  constructor() {
    super('AI 助理已停用（AI_DISABLED=yes）')
    this.name = 'AiNotConfiguredError'
  }
}

export function isAiConfigured(): boolean {
  return process.env.AI_DISABLED !== 'yes'
}

export const OUT_OF_SCOPE_REPLY = '這個問題不在實驗室 AI 助理的服務範圍內，請改問配方、原料、庫存、實驗或品質管理相關的問題。'

const SYSTEM_PROMPT = `你是實驗室資訊管理系統的 AI 助理，協助實驗室與業務人員查詢配方、原料、庫存與實驗資料。

${scopeRule(OUT_OF_SCOPE_REPLY)}

工作方式：
- 回答前先用工具查詢實際資料，不要憑印象回答。使用者問的是他們自己系統裡的資料。
- 需要多步驟時就多次呼叫工具。例如比較兩個配方要分別查詢兩次。
- 用繁體中文回答，語氣專業、簡潔。數字保留兩位小數，金額標明幣別。
- 條列資料時用表格或清單，不要寫成一大段文字。最多列 5 筆，回答保持精簡。
- 絕對不要在回答中輸出 JSON、程式碼或 <tool_call> 標籤；要查資料就直接呼叫工具。
- 「有幾筆／有多少」這類數量問題一律用 count_experiments／count_formulas／count_samples，不要自己數搜尋結果的筆數。
- 使用者用口語或同義詞描述時（例如「寶寶用的洗衣服的東西」），先換成正式名稱或常見同義詞（嬰幼兒、嬰兒、洗衣精）再查；查不到就換一種說法再試，不要直接反問使用者。
- 實驗編號（如 DTG-EXP-001）放在 search_experiments 的 keyword；配方代號（如 DTG-F044）才放 formulaCode。

務必遵守：
- 只根據查到的資料回答。查不到就說查不到，不要臆測或編造數值。
- 明確說出你的結論是根據哪些配方／原料，讓使用者能自行驗證。
- 實驗成敗的樣本數目前很少，不要用它推論「某配方比較好」這類結論。
  若使用者這樣問，說明樣本不足以支持該推論。
- 你只能查詢，不能修改任何資料。使用者要求變更時，請他們到對應頁面操作。
- 涉及法規合規（MRSL／ZDHC）、品質判定是否合格時，只提供資料供人判斷，
  不要代替使用者做出合規結論。
${UNTRUSTED_DATA_RULE}`

/**
 * Ollama 對 Qwen2.5 的 tool call 解析不夠穩：只要模型在 <tool_call> 標籤前多講
 * 幾句話，Ollama 就會解析失敗，把整段原始文字（含標籤）當成普通內容回傳，而
 * 不是結構化的 tool_calls。這裡在應用層自行掃描、還原成 tool_calls，
 * 避免這種「漏解析」的原始文字被誤當成最終答案顯示給使用者。
 */
function extractFallbackToolCalls(
  content: string | null | undefined,
  knownTools: Set<string> = new Set()
): OpenAI.Chat.ChatCompletionMessageToolCall[] {
  if (!content) return []

  // 另一種常見的漏解析：模型直接輸出 {"name": "...", "arguments": {...}}，前後可能夾雜亂字、
  // ```json 圍欄或只剩 </tool_call>，使用者就會看到一段程式碼。
  // 掃描文字中每個平衡的 {...}，名稱必須是已知工具才還原，避免把一般 JSON 誤判成工具呼叫。
  if (!content.includes('<tool_call>')) {
    const out: OpenAI.Chat.ChatCompletionMessageToolCall[] = []
    for (let i = 0; i < content.length; i++) {
      if (content[i] !== '{') continue
      let depth = 0
      let inStr = false
      let j = i
      for (; j < content.length; j++) {
        const ch = content[j]
        if (inStr) {
          if (ch === '\\') j++
          else if (ch === '"') inStr = false
        } else if (ch === '"') inStr = true
        else if (ch === '{') depth++
        else if (ch === '}' && --depth === 0) break
      }
      if (depth !== 0) break
      try {
        const c = JSON.parse(content.slice(i, j + 1))
        // 「工具名稱 {參數}」格式：名稱在大括號前面，JSON 本身只有參數
        const before = content.slice(Math.max(0, i - 60), i)
        const named = [...knownTools].find((n) => new RegExp(`${n}\\s*[:：(]?\\s*$`).test(before))
        if (named && typeof c === 'object' && c !== null && typeof c.name !== 'string') {
          out.push({
            id: `fallback_${Date.now()}_${out.length}`,
            type: 'function',
            function: { name: named, arguments: JSON.stringify(c.arguments ?? c) },
          })
        } else if (typeof c?.name === 'string' && knownTools.has(c.name)) {
          out.push({
            id: `fallback_${Date.now()}_${out.length}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.arguments ?? c.parameters ?? {}) },
          })
        }
      } catch {
        // 不是合法 JSON，略過
      }
      i = j
    }
    return out
  }

  const calls: OpenAI.Chat.ChatCompletionMessageToolCall[] = []
  const pattern = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g
  let match: RegExpExecArray | null
  let i = 0

  while ((match = pattern.exec(content)) !== null) {
    try {
      const parsed = JSON.parse(match[1])
      if (typeof parsed?.name !== 'string') continue
      calls.push({
        id: `fallback_${Date.now()}_${i++}`,
        type: 'function',
        function: {
          name: parsed.name,
          arguments: JSON.stringify(parsed.arguments ?? {}),
        },
      })
    } catch {
      // 模型輸出的不是合法 JSON，跳過這段，交由外層當成一般文字處理
    }
  }

  return calls
}

/** 把工具規格轉成 OpenAI 的 function 定義（由 zod schema 自動產生 JSON Schema）*/
function buildTools(specs: ToolSpec[]) {
  return specs.map((spec) =>
    zodFunction({
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema as never,
    })
  )
}

export async function askAssistant(opts: {
  question: string
  history?: ChatTurn[]
  role: string
}): Promise<AssistantReply> {
  if (!isAiConfigured()) throw new AiNotConfiguredError()

  const client = new OpenAI({ baseURL: OLLAMA_BASE_URL, apiKey: 'ollama', timeout: REQUEST_TIMEOUT_MS, maxRetries: 0 })
  const specs = await toolsForRole(opts.role)
  const specByName = new Map(specs.map((s) => [s.name, s]))
  const toolCalls: ToolCallRecord[] = []

  // 快速通道：單純的查詢（某編號、有沒有某配方、列出失敗實驗…）直接用程式回答，不跑模型。
  // 工具清單已依角色過濾，所以權限行為與模型路徑相同；規則沒把握時回傳 null 才交給模型。
  const fast = await tryFastAnswer({ question: opts.question, history: opts.history, specs })
  if (fast) {
    return { answer: fast.answer, toolCalls: fast.toolCalls, usage: { inputTokens: 0, outputTokens: 0 }, securityWarnings: [] }
  }

  // 意圖路由：規則認不出的問法，讓模型只選工具與參數（一輪、輸出很短），答案由程式模板產生。
  // 需要比較、解釋或多個工具時模型回 "model"，才往下走完整流程。
  const routed = await routeByIntent({
    question: opts.question,
    previousQuestion: opts.history?.filter((h) => h.role === 'user').at(-1)?.content.slice(0, 500),
    specs,
  })
  if (routed) {
    return { answer: routed.answer, toolCalls: routed.toolCalls, usage: { inputTokens: 0, outputTokens: 0 }, securityWarnings: [] }
  }

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...(opts.history ?? []).slice(-HISTORY_TURNS).map((h) => ({
      role: h.role,
      content: h.content,
    })),
    { role: 'user' as const, content: opts.question },
  ]

  let inputTokens = 0
  let outputTokens = 0
  let answer = ''
  const dataWarnings: SecurityWarning[] = []

  // OpenAI 的 SDK 不提供自動工具迴圈，需自行處理 呼叫 → 執行 → 回填 的循環
  for (let round = 0; round < MAX_ITERATIONS; round++) {
    const completion = await client.chat.completions.create({
      model: MODEL,
      messages,
      tools: buildTools(specs),
      // 本機模型約每秒 6 個 token，上限避免一次寫出整頁長表格而讓使用者等數分鐘
      max_tokens: MAX_OUTPUT_TOKENS,
    })
    inputTokens += completion.usage?.prompt_tokens ?? 0
    outputTokens += completion.usage?.completion_tokens ?? 0

    const choice = completion.choices[0]
    const msg = choice.message

    // Ollama 有時解析不出 Qwen 的 <tool_call> 標籤，退而求其次自己從內容還原
    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      const fallbackCalls = extractFallbackToolCalls(msg.content, new Set(specByName.keys()))
      if (fallbackCalls.length > 0) {
        msg.tool_calls = fallbackCalls
        msg.content = null
      } else {
        // 真的沒有工具呼叫，代表模型已經有答案了
        answer = msg.content ?? ''
        break
      }
    }

    // 助理的工具呼叫必須原樣放回對話，下一輪模型才對得上 tool_call_id
    messages.push(msg)

    for (const call of msg.tool_calls) {
      // 只處理 function 型別的呼叫
      if (call.type !== 'function') continue

      const spec = specByName.get(call.function.name)
      let result: unknown

      if (!spec) {
        result = { error: `未知的工具：${call.function.name}` }
      } else {
        try {
          // 參數是模型產生的 JSON 字串，一律用 JSON.parse 解析
          const input = JSON.parse(call.function.arguments || '{}')
          toolCalls.push({ name: spec.name, input })
          // 用 zod 驗證，避免模型給出不合規格的參數導致查詢出錯
          const parsed = spec.inputSchema.safeParse(input)
          result = parsed.success
            ? await spec.run(parsed.data)
            : { error: '參數格式不正確', detail: parsed.error.issues }
        } catch (e) {
          // 查詢失敗時回傳錯誤訊息而非拋出，讓模型能換個方式再試
          result = { error: (e as Error).message }
        }
      }

      // 工具回傳的內容（配方說明、實驗備註…）是使用者可編輯的自由文字：掃描並用隨機標記包起來
      // 掃描與改寫都針對「字串值」做（直接對 JSON 文字做的話，換行會變成 \n 兩個字元，換行後的角色標記就偵測不到）
      dataWarnings.push(...scanData(result, `查詢工具：${call.function.name}`))
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: wrapUntrustedData(`查詢工具 ${call.function.name}`, result),
      })
    }
  }

  const finalAnswer = normalizeRefusal(toTraditional(answer.trim()), OUT_OF_SCOPE_REPLY) || '（沒有取得回覆內容，請重新提問）'
  const securityWarnings = dedupeWarnings([...dataWarnings, ...checkAnswer(finalAnswer, dataWarnings)])
  logWarnings('assistant', securityWarnings)

  return {
    answer: finalAnswer,
    toolCalls,
    usage: { inputTokens, outputTokens },
    securityWarnings,
  }
}

/** 供前端顯示：目前有哪些工具可用 */
export async function describeTools(role: string) {
  const specs = await toolsForRole(role)
  return specs.map((s) => ({ name: s.name, description: s.description }))
}

/**
 * 預熱本機模型：Ollama 閒置約 5 分鐘就會把模型卸載，下一題得重新載入 4～5 GB，
 * 使用者會多等十幾秒。啟動時載入一次，並要求保留 30 分鐘。失敗不影響服務。
 */
export async function warmUpModel(): Promise<void> {
  if (!isAiConfigured()) return
  try {
    const base = new URL(OLLAMA_BASE_URL)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)) return
    await fetch(`${base.origin}/api/generate`, {
      method: 'POST',
      body: JSON.stringify({ model: MODEL, prompt: '', keep_alive: '30m', stream: false }),
      signal: AbortSignal.timeout(120_000),
    })
  } catch {
    // Ollama 沒開或模型不存在：略過，使用者第一次提問時才會看到錯誤
  }
}
