import { Router } from 'express'
import prisma from '../db/client'
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth'
import {
  DEFAULT_APPROVAL_CHAINS, FORM_TYPES, checkProtectedEdit, invalidateApprovalChains, loadChains, validateChain,
} from '../lib/approvalChains'

const router = Router()

const bad = (code: string, message: string) => ({ success: false, error: { code, message } })

// 424 而不是 503：前端開發模式把 503 當成「後端不存在」而改回 mock 資料，會掩蓋這個提示
const SETUP_HINT = '簽核流程設定的資料表尚未建立。請先在資料庫執行 backend/prisma/add-approval-chains.sql。'
const isMissingTable = (e: unknown) =>
  (e as { code?: string }).code === 'P2021' || /does not exist|relation .* does not exist|no such table/i.test(String((e as Error)?.message))

async function signatureCounts(): Promise<Record<string, number>> {
  const rows = await prisma.formSignature.groupBy({
    by: ['formType'], where: { formType: { in: FORM_TYPES }, signedAt: { not: null } }, _count: { _all: true },
  })
  return Object.fromEntries(rows.map(r => [r.formType, r._count._all]))
}

/**
 * GET /approval-chains
 * 所有登入者都需要讀（簽核元件要知道關卡與可簽角色）。
 * custom：目前使用自訂關卡的表單類型；signatureCounts：各類型已有的簽核筆數（編輯時用來判斷哪些操作受保護）。
 */
router.get('/', requireAuth, async (_req, res) => {
  const { chains, custom } = await loadChains()
  const counts = await signatureCounts().catch(() => ({} as Record<string, number>))
  res.json({ success: true, data: { chains, defaults: DEFAULT_APPROVAL_CHAINS, custom, signatureCounts: counts } })
})

/**
 * PUT /approval-chains/:formType   body: { slots: [{ name, roles }] }（僅管理員）
 * 整份取代該表單類型的關卡，順序以陣列位置為準。
 */
router.put('/:formType', requireAuth, requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const formType = String(req.params.formType)
  if (!FORM_TYPES.includes(formType)) { res.status(404).json(bad('NOT_FOUND', '找不到這個表單類型')); return }

  const parsed = validateChain(req.body?.slots)
  if ('error' in parsed) { res.status(400).json(bad('INVALID_CHAIN', parsed.error)); return }

  try {
    const { chains } = await loadChains()
    const count = (await signatureCounts())[formType] ?? 0
    const blocked = checkProtectedEdit(chains[formType], parsed.slots, count)
    if (blocked) { res.status(409).json(bad('CHAIN_PROTECTED', blocked)); return }

    await prisma.$transaction([
      prisma.approvalChainSlot.deleteMany({ where: { formType } }),
      prisma.approvalChainSlot.createMany({
        data: parsed.slots.map(s => ({ formType, slotOrder: s.order, name: s.name, roles: s.roles, updatedBy: req.user!.id })),
      }),
    ])
    invalidateApprovalChains()
    res.json({ success: true, data: { formType, slots: parsed.slots } })
  } catch (e) {
    if (isMissingTable(e)) { res.status(424).json(bad('SETUP_REQUIRED', SETUP_HINT)); return }
    throw e
  }
})

/** DELETE /approval-chains/:formType  還原成預設關卡（僅管理員，同樣受已簽核資料保護） */
router.delete('/:formType', requireAuth, requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const formType = String(req.params.formType)
  if (!FORM_TYPES.includes(formType)) { res.status(404).json(bad('NOT_FOUND', '找不到這個表單類型')); return }

  try {
    const { chains } = await loadChains()
    const count = (await signatureCounts())[formType] ?? 0
    const blocked = checkProtectedEdit(chains[formType], DEFAULT_APPROVAL_CHAINS[formType], count)
    if (blocked) { res.status(409).json(bad('CHAIN_PROTECTED', blocked)); return }

    await prisma.approvalChainSlot.deleteMany({ where: { formType } })
    invalidateApprovalChains()
    res.json({ success: true, data: { formType, slots: DEFAULT_APPROVAL_CHAINS[formType] } })
  } catch (e) {
    if (isMissingTable(e)) { res.status(424).json(bad('SETUP_REQUIRED', SETUP_HINT)); return }
    throw e
  }
})

export default router
