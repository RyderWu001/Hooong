import OpenAI from 'openai'
import prisma from '../db/client'
import { localModel } from './aiModel'
import { formatTemplateAnswer } from './aiPrivacy'
import { FORMULA_STATUS, formatCount, formatExperiments, formatFormulas, type FastAnswer } from './aiFastPath'
import type { ToolSpec } from './aiTools'

/**
 * 意圖路由：本機模型只負責「看懂問題、選工具、填參數」，輸出一小段 JSON；
 * 查詢由工具執行，答案由程式模板產生。
 *
 * 完整的模型流程要兩輪以上（選工具 → 讀資料寫答案），CPU 上動輒數分鐘；
 * 這裡只跑一輪、輸出很短，所以快，而且答案裡的數字全部來自資料庫，不會被改寫或編造。
 * 需要比較、解釋、建議或多個工具的問題，模型會回 "model"，交回完整流程處理。
 */

const STATUS_LABEL: Record<string, string> = { SUCCESS: '成功', FAILED: '失敗', OBSERVING: '觀察中', NEEDS_ADJUST: '需調整' }

const ROUTER_PROMPT = `你是實驗室管理系統的查詢路由器。讀使用者的問題，判斷能不能用「一個」查詢工具直接回答，只輸出 JSON：{"tool":"工具名稱","input":{參數}}。

可用工具與參數（沒提到的參數就省略，不可自行猜測）：
- search_formulas：列出配方。keyword 配方名稱或代號關鍵字、productType 產品類型、status 狀態、limit 筆數
- get_formula_detail：單一配方的成分、比例與成本。code 配方代號（必填，例如 RC-2025-003、DTG-F007）
- search_ingredients：列出原料資料與庫存。keyword 名稱或代號關鍵字、category 原料分類、lowStockOnly true/false、limit
- where_ingredient_used：某個原料用在哪些配方。ingredientName 原料名稱或代號（必填）
- simulate_price_change：原料漲跌價對配方成本的影響。ingredientName（必填）、changePercent 數字，漲價為正、跌價為負（必填）
- rank_formula_cost：配方每公斤成本排行。order "desc"（高到低）或 "asc"（低到高）、productType、limit
- check_inventory：庫存不足或效期。scope "lowStock"／"expiring"／"both"、withinDays 天數
- search_experiments：列出實驗紀錄。keyword 實驗編號或備註、客戶關鍵字、resultStatus "SUCCESS"／"FAILED"／"OBSERVING"／"NEEDS_ADJUST"、formulaCode 配方代號、limit
- count_experiments：實驗數量統計。resultStatus 同上，或 "NONE" 表示尚無結果
- count_formulas：配方數量統計。productType、status "DRAFT"／"REVIEWING"／"PUBLISHED"／"FROZEN"／"INACTIVE"
- count_samples：樣品數量統計。status、sampleType

產品類型（productType）只能填下列其中一個值，不可自創：{PRODUCT_TYPES}
問題指定了產品種類時（例如洗衣精、洗衣粉、柔軟精、漂白水），一定要對應到上面其中一個值填入 productType；對應不到就輸出 {"tool":"model"}。
get_formula_detail 的 code 可以填配方代號；使用者只說配方名稱時，就填配方名稱。

以下情況一律輸出 {"tool":"model"}：需要比較兩個以上的對象、解釋原因、給建議或分析趨勢、需要兩個以上的工具、問題看不懂或不屬於上述任何工具。

範例：
「給我成本最低的前 5 名」→ {"tool":"rank_formula_cost","input":{"order":"asc","limit":5}}
「洗衣粉類的配方哪個最貴」→ {"tool":"rank_formula_cost","input":{"order":"desc","productType":"粉體洗滌劑","limit":1}}
「RC-2025-003 用了哪些原料」→ {"tool":"get_formula_detail","input":{"code":"RC-2025-003"}}
「蛋白酶被哪些配方用到」→ {"tool":"where_ingredient_used","input":{"ingredientName":"蛋白酶"}}
「列出審核中的配方」→ {"tool":"search_formulas","input":{"status":"審核中"}}
「審核中的配方有幾個」→ {"tool":"count_formulas","input":{"status":"REVIEWING"}}
「最近失敗的實驗」→ {"tool":"search_experiments","input":{"resultStatus":"FAILED","limit":5}}
「比較濃縮洗衣精和一般洗衣精的差異」→ {"tool":"model"}
「為什麼這個實驗會失敗」→ {"tool":"model"}`

// 產品類型清單放進提示，讓模型把「洗衣精」對應到資料庫裡實際的「液體洗滌劑」；清單很少變動，快取 5 分鐘
let productTypeCache: { at: number; list: string[] } | null = null
async function productTypes(): Promise<string[]> {
  if (productTypeCache && Date.now() - productTypeCache.at < 300_000) return productTypeCache.list
  try {
    const rows = await prisma.formula.findMany({ distinct: ['productType'], select: { productType: true } })
    const list = rows.map((r) => r.productType).filter((t): t is string => !!t).sort()
    productTypeCache = { at: Date.now(), list }
    return list
  } catch {
    return productTypeCache?.list ?? []
  }
}

const LOOKS_LIKE_CODE = /^[A-Z]{1,5}-[A-Z0-9-]+$/i

/**
 * 配方明細工具只認代號；使用者只說名稱時先用名稱搜尋配方。
 * 剛好一筆就換成它的代號；多筆時列出讓使用者指定，避免猜錯配方。
 */
async function resolveFormulaCode(specs: ToolSpec[], name: string): Promise<{ code: string } | { answer: string } | null> {
  const search = specs.find((s) => s.name === 'search_formulas')
  if (!search) return null
  const rows = (await search.run({ keyword: name, limit: 6 })) as any[]
  if (!Array.isArray(rows)) return null
  if (rows.length === 1) return { code: rows[0].code }
  if (!rows.length) return { answer: `查不到名稱包含「${name}」的配方，請確認名稱或改用配方代號。` }
  return { answer: `有 ${rows.length} 個配方名稱包含「${name}」，請指定要查哪一個的配方代號：\n${formatFormulas(rows)}` }
}

const n2 = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '—')

function formatFormulaDetail(r: any): string {
  const lines = [
    `${r.code} ${r.name}（${r.productType ?? '未分類'}，${FORMULA_STATUS[r.status] ?? r.status ?? '—'}）`,
    `每公斤原料成本 ${n2(r.costPerKg)} 元，成分比例合計 ${n2(r.totalRatio)}%`,
    `成分（${r.ingredients?.length ?? 0} 項，依比例由高到低）：`,
    ...(r.ingredients ?? []).map((i: any) =>
      `- ${i.name}（${i.code ?? '無代號'}）比例 ${i.ratio}%，單價 ${i.unitPrice ?? '—'} 元，成本貢獻 ${n2(i.costContribution)} 元/kg`),
  ]
  return lines.join('\n')
}

/** 筆數到達查詢上限時，結果可能被截斷：明講只列出前幾筆，不要讓使用者以為就是全部 */
function listHeader(count: number, limit: number, noun: string): string {
  return count >= limit ? `列出前 ${count} ${noun}（可能還有更多，可加上條件縮小範圍）：` : `找到 ${count} ${noun}：`
}

function formatIngredients(rows: any[], limit: number): string {
  if (!rows.length) return '查不到符合條件的原料。'
  return `${listHeader(rows.length, limit, '項原料')}\n` + rows.map((r) =>
    `- ${r.name}（${r.code ?? '無代號'}）${r.category ?? '未分類'}｜單價 ${r.unitPrice ?? '—'} 元/${r.unit ?? ''}｜` +
    (r.currentStock == null ? '無庫存資料' : `庫存 ${r.currentStock}／安全庫存 ${r.safetyStock}${r.isLowStock ? '（低於安全庫存）' : ''}`)).join('\n')
}

export function formatIngredientUsage(r: any): string {
  const rows = (r.usages ?? []) as any[]
  if (!rows.length) return `${r.ingredient.name}（${r.ingredient.code ?? '無代號'}）目前沒有被任何配方使用。`
  return `${r.ingredient.name}（${r.ingredient.code ?? '無代號'}）用在 ${r.usedInFormulaCount} 個配方：\n` +
    rows.map((u) => `- ${u.formulaCode} ${u.formulaName}（${FORMULA_STATUS[u.status] ?? u.status}）比例 ${u.ratio}%`).join('\n')
}

/** 依工具把查詢結果排成文字；沒有對應模板時回 null，交回完整流程 */
function formatResult(tool: string, input: Record<string, unknown>, raw: any): string | null {
  if (raw && typeof raw === 'object' && 'error' in raw && typeof raw.error === 'string') return `${raw.error}，請確認名稱或代號是否正確。`
  switch (tool) {
    case 'rank_formula_cost':
    case 'check_inventory':
    case 'simulate_price_change':
      return formatTemplateAnswer(tool, raw, input)
    case 'get_formula_detail':
      return formatFormulaDetail(raw)
    case 'where_ingredient_used':
      return formatIngredientUsage(raw)
    case 'search_formulas':
      return Array.isArray(raw)
        ? (raw.length ? `${listHeader(raw.length, Number(input.limit ?? 10), '筆配方')}\n${formatFormulas(raw)}` : '查不到符合條件的配方。')
        : null
    case 'search_ingredients':
      return Array.isArray(raw) ? formatIngredients(raw, Number(input.limit ?? 15)) : null
    case 'search_experiments': {
      if (!Array.isArray(raw)) return null
      if (!raw.length) return '查不到符合條件的實驗。'
      const status = typeof input.resultStatus === 'string' ? `結果為「${STATUS_LABEL[input.resultStatus] ?? input.resultStatus}」的` : ''
      return `${listHeader(raw.length, Number(input.limit ?? 5), `筆${status}實驗`)}\n\n${formatExperiments(raw, raw.length <= 3)}`
    }
    case 'count_experiments': return formatCount('experiments', raw)
    case 'count_formulas': return formatCount('formulas', raw)
    case 'count_samples': return formatCount('samples', raw)
    default: return null
  }
}

export async function routeByIntent(opts: {
  question: string
  previousQuestion?: string
  specs: ToolSpec[]
}): Promise<FastAnswer | null> {
  let choice: { tool?: unknown; input?: unknown }
  try {
    const completion = await new OpenAI({
      baseURL: process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
      apiKey: 'ollama',
      timeout: 60_000,
      maxRetries: 0,
    }).chat.completions.create({
      model: localModel(),
      temperature: 0,
      max_tokens: 120,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: ROUTER_PROMPT.replace('{PRODUCT_TYPES}', (await productTypes()).join('、') || '（無資料）') },
        { role: 'user', content: opts.previousQuestion ? `前一個問題：${opts.previousQuestion}\n目前問題：${opts.question}` : opts.question },
      ],
    })
    choice = JSON.parse(completion.choices[0]?.message?.content ?? '{}')
  } catch {
    return null
  }

  const tool = typeof choice.tool === 'string' ? choice.tool : ''
  // 工具清單已依角色權限過濾：沒有權限的工具在這裡就找不到
  const spec = opts.specs.find((s) => s.name === tool)
  if (!spec) return null
  const parsed = spec.inputSchema.safeParse(choice.input && typeof choice.input === 'object' ? choice.input : {})
  if (!parsed.success) return null
  const input = parsed.data as Record<string, unknown>

  if (tool === 'get_formula_detail' && typeof input.code === 'string' && !LOOKS_LIKE_CODE.test(input.code.trim())) {
    let resolved: Awaited<ReturnType<typeof resolveFormulaCode>>
    try { resolved = await resolveFormulaCode(opts.specs, input.code.trim()) } catch { return null }
    if (!resolved) return null
    if ('answer' in resolved) return { answer: resolved.answer, toolCalls: [{ name: 'search_formulas', input: { keyword: input.code } }] }
    input.code = resolved.code
  }

  let raw: unknown
  try { raw = await spec.run(input) } catch { return null }
  const answer = formatResult(tool, input, raw)
  return answer ? { answer, toolCalls: [{ name: tool, input }] } : null
}
