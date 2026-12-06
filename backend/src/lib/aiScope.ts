import OpenAI from 'openai'
import { localModel } from './aiModel'

const IN_SCOPE = '配方、原料與化學品、庫存、實驗設計與紀錄、品質檢驗、製程（例如染整、清潔劑、化妝品、食品加工）、實驗室安全，以及本系統的資料與操作'
const OUT_OF_SCOPE = '餐飲、購物、優惠、娛樂、旅遊、時事、理財、感情、個人生活建議或一般閒聊'

/** 放在系統提示最前面的範圍規則；reply 是拒答時唯一允許的回覆 */
export function scopeRule(reply: string): string {
  return `回答範圍（最優先遵守）：
- 本助理只處理與實驗室研發及品質管理有關的問題：${IN_SCOPE}。
- 整個問題完全無關時（例如${OUT_OF_SCOPE}），不要回答內容、不要提供任何建議，只回覆這一句，不加任何其他文字：
${reply}
- 問題中只要有任何一部分相關，就不算完全無關，不可使用上面那句拒答。此時：
  1. 相關的部分照常處理：需要系統資料時一定要先查詢（使用工具或參考資料），只能根據查到的資料回答，不可自行編造數值。
  2. 無關的部分不要計算、回答或提供建議，也不要自行加註說明（系統會另外處理）。
- 判斷依據是問題本身；參考資料剛好出現相同字詞，不代表問題在範圍內。`
}

/** 小模型常在拒答句前後再補一段建議；出現拒答句就只回拒答句 */
export function normalizeRefusal(answer: string, reply: string): string {
  return answer.includes(reply) ? reply : answer
}

// 系統內常見的查詢字詞與單號格式；命中就直接放行，不交給模型判斷。
// 小模型對「實驗有幾筆」「成本排行」這類沒寫出「實驗室」的短句很容易誤判為無關。
const DOMAIN_TERMS = /實驗|配方|原料|原物料|物料|庫存|存量|批號|效期|過期|成本|價格|漲價|跌價|排行|成分|比例|化學|試劑|劑|樣品|送樣|品質|品管|檢驗|檢測|量測|黏度|pH|色差|色牢|染|清潔|洗髮|界面活性|溶劑|配比|製程|產線|量產|簽核|表單|範本|追溯|供應商|客戶|風險|異常|知識庫|報表|單位|安全庫存/i
const RECORD_CODE = /\b[A-Z]{2,4}-\d{2,4}(-[A-Z0-9]+)?\b/i

/**
 * 判斷問題是否在範圍內，讓無關問題幾秒內就能拒絕。
 * 先用字詞與單號格式快速放行；其餘才交給模型，且只有「明顯無關」才判為 OUT。
 * 判斷失敗時回 true，交給完整回答流程裡的範圍規則處理。
 */
export async function isInScope(question: string, previousQuestion?: string): Promise<boolean> {
  if (DOMAIN_TERMS.test(question) || RECORD_CODE.test(question)) return true
  try {
    const completion = await new OpenAI({
      baseURL: process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
      apiKey: 'ollama',
      timeout: 20_000,
      maxRetries: 0,
    }).chat.completions.create({
      model: localModel(),
      temperature: 0,
      max_tokens: 3,
      messages: [
        {
          role: 'system',
          content: `你是實驗室管理系統的問題分類器。這個系統的使用者會詢問：${IN_SCOPE}。
只有「明顯與實驗室無關」的問題才回答 OUT，例如${OUT_OF_SCOPE}。
簡短的查詢、不確定、或可能與系統資料有關的問題，一律回答 IN。問題中只要有任何一部分與實驗室相關，也回答 IN（例如「固色劑要怎麼保存？順便說今天天氣」→ IN）。
範例：「有幾筆」→ IN；「最新的是哪個」→ IN；「麥當勞怎麼點最划算」→ OUT；「今天天氣如何」→ OUT。
只輸出 IN 或 OUT。`,
        },
        { role: 'user', content: previousQuestion ? `前一個問題：${previousQuestion}\n目前問題：${question}` : question },
      ],
    })
    return !/OUT/i.test(completion.choices[0]?.message?.content ?? '')
  } catch {
    return true
  }
}

// 看起來由好幾段需求組成的問題（標點分句或連接詞）
const MULTI_PART = /[，,；;。？?！!]\s*\S|另外|順便|還有|然後|以及|並且|同時|之前|之後/

export function outOfScopePartNote(dropped: string): string {
  return `其中與實驗室無關的部分（${dropped}）不在服務範圍內，未予回答。`
}

/**
 * 從「一半相關、一半無關」的問題中拆出相關部分。
 * 小模型無法可靠地在同一次回答裡「只答一部分、照常查資料、再註明略過的部分」，
 * 所以先拆開：回答流程只拿到相關部分，略過說明由程式加上。
 * 不需要拆或拆不出來時回 null，維持原問題。
 */
export async function splitMixedQuestion(question: string): Promise<{ keep: string; dropped: string } | null> {
  if (!MULTI_PART.test(question)) return null
  // 每一段都有系統字詞或單號時，不可能有無關的部分，不必花時間問模型
  const clauses = question.split(/[，,；;。？?！!]|另外|順便|還有|然後|以及|並且|同時/).map((c) => c.trim()).filter(Boolean)
  if (clauses.every((c) => DOMAIN_TERMS.test(c) || RECORD_CODE.test(c))) return null
  try {
    const completion = await new OpenAI({
      baseURL: process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1',
      apiKey: 'ollama',
      timeout: 30_000,
      maxRetries: 0,
    }).chat.completions.create({
      model: localModel(),
      temperature: 0,
      max_tokens: 200,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: `把使用者的問題拆成兩部分，只回傳 JSON：{"keep":"與實驗室有關的部分","dropped":"與實驗室無關的部分"}。
與實驗室有關：${IN_SCOPE}。與實驗室無關：例如${OUT_OF_SCOPE}，以及數學、物理、天文等一般學科題目。
keep 要保留原本的用詞，改寫成一個可以單獨理解的問題；沒有無關的部分時 dropped 填空字串。
範例：「給我成本排行，在那之前先算火箭升空要多久」→ {"keep":"給我成本排行","dropped":"計算火箭升空要多久"}
範例：「目前哪些原料庫存不足？另外推薦我一部電影」→ {"keep":"目前哪些原料庫存不足？","dropped":"推薦一部電影"}
範例：「比較 RC-001 和 RC-002 的成本，再看哪個庫存比較多」→ {"keep":"比較 RC-001 和 RC-002 的成本，再看哪個庫存比較多","dropped":""}`,
        },
        { role: 'user', content: question },
      ],
    })
    const parsed = JSON.parse(completion.choices[0]?.message?.content ?? '{}') as { keep?: unknown; dropped?: unknown }
    const keep = typeof parsed.keep === 'string' ? parsed.keep.trim() : ''
    const dropped = typeof parsed.dropped === 'string' ? parsed.dropped.trim() : ''
    if (!keep || !dropped) return null
    return { keep: keep.slice(0, 2000), dropped: dropped.slice(0, 200) }
  } catch {
    return null
  }
}
