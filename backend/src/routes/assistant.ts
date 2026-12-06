import { Router } from 'express'
import OpenAI from 'openai'
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth'
import { aiLimiter } from '../middleware/rateLimit'
import {
  askAssistant, describeTools, isAiConfigured,
  AiNotConfiguredError, MAX_QUESTION_LENGTH, OUT_OF_SCOPE_REPLY,
  type ChatTurn,
} from '../lib/aiAssistant'

import { askHybrid, cloudReady } from '../lib/aiHybrid'
import { isInScope, outOfScopePartNote, splitMixedQuestion } from '../lib/aiScope'

const EXPERIMENT_OUT_OF_SCOPE = '這段描述看起來不是實驗需求，無法整理成實驗草稿。請描述要測試的產品、變因與流程，例如「比較三種溫度對洗髮精黏度的影響，各重複三次」。'
const TEMPLATE_OUT_OF_SCOPE = '這段描述看起來不是實驗範本需求，無法產生範本。請描述要記錄的實驗主題與量測項目，例如「洗髮精黏度與泡沫比較」。'

import { requirePermission, hasPermission } from '../middleware/permission'
import { generateDraft, prepareDraft, confirmDraft, DraftError } from '../lib/experimentDraft'

import { prepareTemplate, enrichTemplate, saveTemplate, supplementTemplate } from '../lib/templateDraft'

import insightsRouter from './assistantInsights'
import cloudGeneralRouter from './assistantCloud'

const router = Router()
router.use(insightsRouter)
router.use(cloudGeneralRouter)

/**
 * GET /assistant/status — 前端用來判斷是否顯示 AI 功能，以及有哪些工具可用
 */
router.get('/status', requireAuth, async (req: AuthRequest, res) => {
  const enabled = isAiConfigured()
  res.json({
    success: true,
    data: {
      enabled,
      insightsAllowed: await hasPermission(req.user!.role, 'experiments', 'view') && await hasPermission(req.user!.role, 'results', 'view'),
      templateAllowed: req.user!.role === 'ADMIN',
      draftAllowed: ['ADMIN', 'LAB_STAFF'].includes(req.user!.role) && await hasPermission(req.user!.role, 'experiments', 'create'),
      cloudReady: cloudReady(),
      cloudHost: cloudReady() ? new URL(process.env.AI_CLOUD_BASE_URL!).hostname : null,
      hybridAllowed: req.user!.role === 'ADMIN',
      generalCloudAllowed: req.user!.role === 'ADMIN',
      tools: enabled ? await describeTools(req.user!.role) : [],
    },
  })
})

/**
 * POST /assistant/ask — 自然語言查詢
 *
 * 不掛 requirePermission：可用的查詢工具已依角色權限過濾，
 * 使用者無權檢視的資料類別，模型也拿不到對應工具。
 */
// 限流掛在 requireAuth 之後，keyGenerator 才讀得到 req.user 以登入者計數
router.post('/ask', requireAuth, aiLimiter, async (req: AuthRequest, res) => {
  const { question, history, mode = 'local' } = req.body as { question?: string; history?: ChatTurn[]; mode?: string }

  if (!['local', 'preview', 'hybrid'].includes(mode)) {
    res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: '無效的 AI 模式' } }); return
  }
  if (mode !== 'local' && req.user!.role !== 'ADMIN') {
    res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: '混合測試模式目前僅開放管理員' } }); return
  }
  if (!isAiConfigured()) {
    res.status(503).json({ success: false, error: { code: 'AI_NOT_CONFIGURED', message: 'AI 已停用' } }); return
  }
  if (typeof question !== 'string' || !question.trim()) {
    res.status(400).json({ success: false, error: { code: 'BAD_REQUEST', message: '請輸入問題' } })
    return
  }
  if (question.length > MAX_QUESTION_LENGTH) {
    res.status(400).json({
      success: false,
      error: { code: 'QUESTION_TOO_LONG', message: `問題長度上限 ${MAX_QUESTION_LENGTH} 字` },
    })
    return
  }

  // 只接受合法的對話輪次，避免前端傳入異常結構
  const cleanHistory: ChatTurn[] = Array.isArray(history)
    ? history
        .filter((h) => (h?.role === 'user' || h?.role === 'assistant') && typeof h?.content === 'string')
        .map((h) => ({ role: h.role, content: h.content.slice(0, MAX_QUESTION_LENGTH) }))
    : []

  const previousQuestion = cleanHistory.filter((h) => h.role === 'user').at(-1)?.content.slice(0, 500)
  if (!(await isInScope(question.trim(), previousQuestion))) {
    res.json({
      success: true,
      data: {
        answer: OUT_OF_SCOPE_REPLY, toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 },
        routing: { engine: 'local', reason: '問題不在服務範圍內，未查詢任何資料', disclosed: [] },
      },
    })
    return
  }
  const split = await splitMixedQuestion(question.trim())

  try {
    const reply = await askHybrid({
      question: split?.keep ?? question.trim(),
      history: cleanHistory,
      mode: mode as 'local' | 'preview' | 'hybrid',
      role: req.user!.role,
      userId: req.user!.id,
      userEmail: req.user!.email,
    })
    if (split && reply.answer !== OUT_OF_SCOPE_REPLY) reply.answer = `${reply.answer}\n\n${outOfScopePartNote(split.dropped)}`
    res.json({ success: true, data: reply })
  } catch (e) {
    if (e instanceof AiNotConfiguredError) {
      res.status(503).json({
        success: false,
        error: { code: 'AI_NOT_CONFIGURED', message: e.message },
      })
      return
    }
    // 由具體到一般依序判斷，讓前端能區分可重試與不可重試
    if (e instanceof OpenAI.RateLimitError) {
      res.status(429).json({
        success: false,
        error: { code: 'AI_RATE_LIMITED', message: 'AI 服務請求過於頻繁，請稍後再試' },
      })
      return
    }
    if (e instanceof OpenAI.AuthenticationError) {
      res.status(503).json({
        success: false,
        error: { code: 'AI_AUTH_FAILED', message: 'AI 服務金鑰無效，請洽系統管理員' },
      })
      return
    }
    if (e instanceof OpenAI.APIConnectionError) {
      res.status(504).json({
        success: false,
        error: { code: 'AI_UNREACHABLE', message: '無法連線至 AI 服務，請稍後再試' },
      })
      return
    }
    if (e instanceof OpenAI.APIError) {
      console.error('[assistant] OpenAI API error:', e.status, e.message)
      res.status(502).json({
        success: false,
        error: { code: 'AI_ERROR', message: `AI 服務異常（${e.status}）` },
      })
      return
    }
    throw e
  }
})

router.post('/experiment-draft', requireAuth, requireRole('ADMIN', 'LAB_STAFF'), requirePermission('experiments', 'create'), aiLimiter, async (req: AuthRequest, res) => {
  const { question, token, completionLevel = 'faithful' } = req.body
  if (req.body.enrich !== undefined && typeof req.body.enrich !== 'boolean') { res.status(400).json({ success: false, error: { message: '補全設定不正確' } }); return }
  if (req.body.enrich === true && typeof token !== 'string') { res.status(400).json({ success: false, error: { message: '請先整理基本草稿，再執行 AI 補全' } }); return }
  if (!['faithful', 'common'].includes(completionLevel)) { res.status(400).json({ success: false, error: { message: '無效的補全方式' } }); return }
  if (!isAiConfigured()) { res.status(503).json({ success: false, error: { message: 'AI 已停用' } }); return }
  if (typeof question !== 'string' || !question.trim() || question.length > MAX_QUESTION_LENGTH || (token !== undefined && (typeof token !== 'string' || token.length > 80000))) {
    res.status(400).json({ success: false, error: { message: '請輸入 1–2000 字的實驗描述' } }); return
  }
  // 只擋新草稿；已有草稿時是在修改內容（例如「日期改為…」），不重新判斷範圍
  if (token === undefined && !(await isInScope(question.trim()))) {
    res.status(422).json({ success: false, error: { message: EXPERIMENT_OUT_OF_SCOPE } }); return
  }
  try { res.json({ success: true, data: await (req.body.enrich === true ? generateDraft : prepareDraft)(question.trim(), token, req.user!.id, completionLevel) }) }
  catch (e) {
    if (e instanceof DraftError) { res.status(422).json({ success: false, error: { message: e.message } }); return }
    if (e instanceof OpenAI.APIError) { res.status(503).json({ success: false, error: { message: '本機 AI 未能完成補全，原有基本草稿仍保留。請檢查後建立，或稍後再試 AI 補全。' } }); return }
    throw e
  }
})
router.post('/experiment-draft/confirm', requireAuth, requireRole('ADMIN', 'LAB_STAFF'), requirePermission('experiments', 'create'), async (req: AuthRequest, res) => {
  if (req.body.confirmed !== true || typeof req.body.token !== 'string' || req.body.token.length > 80000) {
    res.status(400).json({ success: false, error: { message: '請先檢查草稿並確認建立' } }); return
  }
  try { res.status(201).json({ success: true, data: await confirmDraft(req.body.token, req.user!.id, req.body.reviewedSuggestions === true) }) }
  catch (e) {
    if (e instanceof DraftError) { res.status(422).json({ success: false, error: { message: e.message } }); return }
    throw e
  }
})

router.post('/template-draft', requireAuth, requireRole('ADMIN'), aiLimiter, async (req: AuthRequest, res) => {
  if (!isAiConfigured()) { res.status(503).json({ success: false, error: { message: 'AI 已停用' } }); return }
  const { question } = req.body
  if (typeof question !== 'string' || !question.trim() || question.length > 2000) { res.status(400).json({ success: false, error: { message: '請輸入 1–2000 字的範本需求' } }); return }
  if (!(await isInScope(question.trim()))) { res.status(422).json({ success: false, error: { message: TEMPLATE_OUT_OF_SCOPE } }); return }
  res.json({ success: true, data: prepareTemplate(question.trim(), req.user!.id) })
})
router.post('/template-draft/enrich', requireAuth, requireRole('ADMIN'), aiLimiter, async (req: AuthRequest, res) => {
  if (!isAiConfigured()) { res.status(503).json({ success: false, error: { message: 'AI 已停用' } }); return }
  if (typeof req.body.token !== 'string' || req.body.token.length > 80000) { res.status(400).json({ success: false, error: { message: '無效的範本草稿' } }); return }
  const controller = new AbortController()
  const abort = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', abort)
  try { const data = await enrichTemplate(req.body.token, req.user!.id, controller.signal, { email: req.user!.email, role: req.user!.role }); if (!res.destroyed) res.json({ success: true, data }) }
  catch (e) { if (e instanceof DraftError) { res.status(422).json({ success: false, error: { message: e.message } }); return } throw e }
  finally { res.off('close', abort) }
})
router.post('/template-draft/supplement', requireAuth, requireRole('ADMIN'), aiLimiter, async (req: AuthRequest, res) => {
  if (typeof req.body.token !== 'string' || req.body.token.length > 80000) { res.status(400).json({ success: false, error: { message: '無效的範本草稿' } }); return }
  try { res.json({ success: true, data: supplementTemplate(req.body.token, req.user!.id, req.body.draft) }) }
  catch (e) { if (e instanceof DraftError) { res.status(422).json({ success: false, error: { message: e.message } }); return } throw e }
})
router.post('/template-draft/confirm', requireAuth, requireRole('ADMIN'), async (req: AuthRequest, res) => {
  if (req.body.confirmed !== true || typeof req.body.token !== 'string' || req.body.token.length > 80000) { res.status(400).json({ success: false, error: { message: '請確認範本內容再建立' } }); return }
  try { res.status(201).json({ success: true, data: await saveTemplate(req.body.token, req.user!.id, req.body.reviewed === true, req.body.draft) }) }
  catch (e) { if (e instanceof DraftError) { res.status(422).json({ success: false, error: { message: e.message } }); return } throw e }
})

export default router
