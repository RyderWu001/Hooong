import { Router } from 'express'
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth'
import { aiLimiter } from '../middleware/rateLimit'
import { isAiConfigured } from '../lib/aiAssistant'
import { cloudReady } from '../lib/aiHybrid'
import {
  CLOUD_CATEGORIES, CloudGeneralError, askCloudGeneral, isCloudCategory, readPreview, screenCloudText, signPreview,
} from '../lib/aiCloudGeneral'

/**
 * 雲端 AI 第一層：通用知識與翻譯（僅管理員）。
 *
 * 兩步驟：
 *  1. preview：本機篩檢；通過才回傳「即將送出的完整內容」與簽章。這一步不會呼叫雲端，雲端未啟用時也能用。
 *  2. send：使用者確認後才送；會重新篩檢一次（資料庫在預覽之後可能有新增），並寫稽核紀錄。
 *
 * 注意：雲端未啟用回 424 而不是 503——前端開發模式會把 503 當成「後端不存在」而改用假資料。
 */
const router = Router()

const err = (status: number, code: string, message: string) => ({ status, body: { success: false, error: { code, message } } })

router.post('/cloud-general/preview', requireAuth, requireRole('ADMIN'), aiLimiter, async (req: AuthRequest, res) => {
  if (!isAiConfigured()) { const e = err(424, 'AI_DISABLED', 'AI 已停用'); res.status(e.status).json(e.body); return }
  const { category, text } = req.body ?? {}
  if (!isCloudCategory(category)) { const e = err(400, 'BAD_CATEGORY', '請選擇有效的類別'); res.status(e.status).json(e.body); return }
  if (typeof text !== 'string' || text.length > 2000) { const e = err(400, 'BAD_TEXT', '請輸入文字'); res.status(e.status).json(e.body); return }

  const screened = await screenCloudText(category, text)
  if (!screened.ok) {
    // 被擋下是正常結果，不是錯誤：回 200，讓畫面把原因列給使用者看
    res.json({ success: true, data: { allowed: false, reasons: screened.reasons } })
    return
  }
  res.json({
    success: true,
    data: {
      allowed: true,
      token: signPreview(req.user!.id, category, screened.text),
      category,
      categoryLabel: CLOUD_CATEGORIES[category].label,
      text: screened.text,
      payload: { category, text: screened.text },
      disclosed: [`類別：${CLOUD_CATEGORIES[category].label}`, '你輸入並確認的短文字'],
      cloudReady: cloudReady(),
      cloudHost: cloudReady() ? new URL(process.env.AI_CLOUD_BASE_URL!).hostname : null,
    },
  })
})

router.post('/cloud-general/send', requireAuth, requireRole('ADMIN'), aiLimiter, async (req: AuthRequest, res) => {
  if (!isAiConfigured()) { const e = err(424, 'AI_DISABLED', 'AI 已停用'); res.status(e.status).json(e.body); return }
  const { token } = req.body ?? {}
  if (typeof token !== 'string' || token.length > 4000) { const e = err(400, 'BAD_TOKEN', '無效的預覽'); res.status(e.status).json(e.body); return }
  if (!cloudReady()) { const e = err(424, 'CLOUD_NOT_READY', '雲端 AI 尚未啟用，目前只能預覽、無法送出'); res.status(e.status).json(e.body); return }

  try {
    const { category, text } = readPreview(token, req.user!.id)
    // 預覽之後資料庫可能新增了名稱：送出前再檢查一次
    const screened = await screenCloudText(category, text)
    if (!screened.ok) {
      res.status(422).json({ success: false, error: { code: 'SCREEN_FAILED', message: '重新檢查後發現不能送出的內容，請重新預覽' }, reasons: screened.reasons })
      return
    }
    const result = await askCloudGeneral(
      { userId: req.user!.id, userEmail: req.user!.email, role: req.user!.role }, category, screened.text,
    )
    res.json({ success: true, data: { answer: result.answer, category, categoryLabel: CLOUD_CATEGORIES[category].label, host: result.host } })
  } catch (e) {
    if (e instanceof CloudGeneralError) { res.status(e.status).json({ success: false, error: { code: e.code, message: e.message } }); return }
    throw e
  }
})

export default router
