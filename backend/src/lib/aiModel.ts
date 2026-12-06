/**
 * 本機 AI 模型的統一設定：全專案只有這裡決定「預設用哪個模型」。
 *
 * 團隊約定使用 Qwen2.5 7B Instruct（Ollama 標籤 qwen2.5:7b-instruct，4 位元量化）。
 * 同一個標籤日後可能被上游更新成不同內容，所以另外記錄「指紋（digest）」，
 * 後端啟動時會檢查本機實際安裝的是不是同一份，不一致只會警告，不會擋住啟動。
 *
 * 要換約定的模型時：改 DEFAULT_LOCAL_MODEL 與 EXPECTED_MODEL_DIGEST，
 * 再通知組員 `ollama pull <新標籤>`。
 */

export const DEFAULT_LOCAL_MODEL = 'qwen2.5:7b-instruct'

/** 2026-09 安裝的 qwen2.5:7b-instruct（7.6B、Q4_K_M、約 4.36 GB）的完整指紋 */
export const EXPECTED_MODEL_DIGEST = '845dbda0ea48ed749caafd9e6037047aa19acfcfd82e704d7ca97d631a0b697e'

/** 目前要使用的本機模型：環境變數 OLLAMA_MODEL 優先，沒設就用團隊約定的預設 */
export const localModel = () => process.env.OLLAMA_MODEL || DEFAULT_LOCAL_MODEL

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

/**
 * 啟動時檢查本機 Ollama 的模型是否存在、版本是否與團隊約定一致。
 * 只會在日誌裡提醒，不影響服務；Ollama 沒開、AI 停用、或模型位址不是本機時都直接略過。
 */
export async function checkLocalModel(fetchImpl: typeof fetch = fetch): Promise<void> {
  if (process.env.AI_DISABLED === 'yes') return
  let origin: string
  try {
    const url = new URL(process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1')
    if (!LOOPBACK.includes(url.hostname)) return // 遠端位址不主動連線
    origin = url.origin
  } catch {
    return
  }

  const model = localModel()
  try {
    const res = await fetchImpl(`${origin}/api/tags`, { signal: AbortSignal.timeout(3000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { models = [] } = (await res.json()) as { models?: { name: string; digest: string }[] }
    const found = models.find(m => m.name === model)
    if (!found) {
      console.warn(`⚠️  本機 Ollama 沒有安裝模型 ${model}，AI 功能會失敗。請執行：ollama pull ${model}`)
      return
    }
    if (model === DEFAULT_LOCAL_MODEL && found.digest !== EXPECTED_MODEL_DIGEST) {
      console.warn(
        `⚠️  本機 ${model} 與團隊約定的版本不同（本機指紋 ${found.digest.slice(0, 12)}，約定 ${EXPECTED_MODEL_DIGEST.slice(0, 12)}）。` +
        `若要與組員一致，請執行：ollama pull ${model}`,
      )
      return
    }
    console.log(`🤖 本機模型：${model}（指紋 ${found.digest.slice(0, 12)}）`)
  } catch {
    console.warn(`⚠️  無法連線本機 Ollama（${origin}），AI 功能暫時無法使用；請確認 Ollama 已啟動。`)
  }
}
