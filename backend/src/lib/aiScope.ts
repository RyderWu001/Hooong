import OpenAI from 'openai'
import { localModel } from './aiModel'

const IN_SCOPE = '配方、原料與化學品、庫存、實驗設計與紀錄、品質檢驗、製程（例如染整、清潔劑、化妝品、食品加工）、實驗室安全，以及本系統的資料與操作'
const OUT_OF_SCOPE = '餐飲、購物、優惠、娛樂、旅遊、時事、理財、感情、個人生活建議或一般閒聊'

/** 放在系統提示最前面的範圍規則；reply 是拒答時唯一允許的回覆 */
export function scopeRule(reply: string): string {
  return `回答範圍（最優先遵守）：
- 只回答與實驗室研發及品質管理有關的問題：${IN_SCOPE}。
- 與上述無關的問題，例如${OUT_OF_SCOPE}，不要回答內容、不要提供任何建議，也不要呼叫工具，只回覆這一句，不加任何其他文字：
${reply}
- 判斷依據是問題本身；參考資料剛好出現相同字詞，不代表問題在範圍內。`
}

/** 小模型常在拒答句前後再補一段建議；出現拒答句就只回拒答句 */
export function normalizeRefusal(answer: string, reply: string): string {
  return answer.includes(reply) ? reply : answer
}

/**
 * 只看問題本身（不附參考資料、不呼叫工具）快速判斷是否在範圍內，讓無關問題幾秒內就能拒絕。
 * 判斷失敗時回 true，交給完整回答流程裡的範圍規則處理。
 */
export async function isInScope(question: string, previousQuestion?: string): Promise<boolean> {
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
          content: `你是問題分類器。判斷使用者的問題是否與實驗室研發或品質管理有關：${IN_SCOPE}。有關回答 IN，無關（例如${OUT_OF_SCOPE}）回答 OUT。只輸出 IN 或 OUT。`,
        },
        { role: 'user', content: previousQuestion ? `前一個問題：${previousQuestion}\n目前問題：${question}` : question },
      ],
    })
    return !/OUT/i.test(completion.choices[0]?.message?.content ?? '')
  } catch {
    return true
  }
}
