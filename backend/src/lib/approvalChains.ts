/**
 * 各表單的簽核關卡定義。
 *
 * 預設關卡寫在這個檔案；管理員可以在「簽核流程設定」頁自訂，自訂內容存在
 * ApprovalChainSlot 資料表。某表單類型在資料表沒有任何列時，沿用預設關卡，
 * 所以資料表尚未建立（還沒執行 add-approval-chains.sql）時行為與先前完全相同。
 *
 * 前端 constants/approvalChains.ts 保留一份預設值，只在讀取設定失敗時當備援。
 */
import prisma from '../db/client'

export interface ApprovalSlot {
  name: string
  order: number
  roles: string[]
}

export const ROLES = ['LAB_STAFF', 'MANAGER', 'ADMIN'] as const

export const DEFAULT_APPROVAL_CHAINS: Record<string, ApprovalSlot[]> = {
  SampleSubmission: [
    { name: '承辦人', order: 1, roles: ['LAB_STAFF'] },
    { name: '化驗室', order: 2, roles: ['LAB_STAFF', 'MANAGER'] },
    { name: '管理部', order: 3, roles: ['MANAGER'] },
    { name: '行管部', order: 4, roles: ['MANAGER'] },
    { name: '財務部', order: 5, roles: ['MANAGER'] },
    { name: '核准', order: 6, roles: ['MANAGER', 'ADMIN'] },
    { name: '總經理', order: 7, roles: ['ADMIN'] },
  ],
  ChemicalEvaluation: [
    { name: '評估人員', order: 1, roles: ['LAB_STAFF'] },
    { name: '化驗室主管', order: 2, roles: ['MANAGER'] },
    { name: '廠長', order: 3, roles: ['ADMIN'] },
  ],
  ChemicalRequest: [
    { name: '申請人', order: 1, roles: ['LAB_STAFF'] },
    { name: '技術主管', order: 2, roles: ['MANAGER'] },
    { name: '廠長', order: 3, roles: ['MANAGER', 'ADMIN'] },
    { name: '總經理', order: 4, roles: ['ADMIN'] },
  ],
  QcReport: [
    { name: '檢測員', order: 1, roles: ['LAB_STAFF'] },
    { name: '審核', order: 2, roles: ['MANAGER'] },
    { name: '單位主管', order: 3, roles: ['ADMIN'] },
  ],
  FormulaChange: [
    { name: '技術經理', order: 1, roles: ['MANAGER'] },
    { name: '管理部', order: 2, roles: ['MANAGER', 'ADMIN'] },
    { name: '總經理', order: 3, roles: ['ADMIN'] },
    { name: '董事長', order: 4, roles: ['ADMIN'] },
  ],
  MassProduction: [
    { name: '管理部', order: 1, roles: ['MANAGER', 'ADMIN'] },
    { name: '總經理', order: 2, roles: ['ADMIN'] },
    { name: '董事長', order: 3, roles: ['ADMIN'] },
  ],
}

export const FORM_TYPES = Object.keys(DEFAULT_APPROVAL_CHAINS)

/** 表單類型 → 前端路由，供提醒項目導向對應頁面 */
export const FORM_ROUTES: Record<string, string> = {
  SampleSubmission: '/sample-submissions',
  ChemicalEvaluation: '/chemical-evaluations',
  ChemicalRequest: '/chemical-requests',
  QcReport: '/materials',
  FormulaChange: '/formula-changes',
  MassProduction: '/mass-production-approvals',
}

/**
 * 表單類型 → 前端 i18n key。
 * 這裡不放中文，讓提醒文字能隨介面語系切換。
 */
export const FORM_LABEL_KEYS: Record<string, string> = {
  SampleSubmission: 'menu.sampleSubmissions',
  ChemicalEvaluation: 'menu.chemicalEvaluations',
  ChemicalRequest: 'menu.chemicalRequests',
  QcReport: 'formType.qcReport',
  FormulaChange: 'menu.formulaChanges',
  MassProduction: 'menu.massProductionApprovals',
}

// ── 讀取（含快取與備援） ───────────────────────────────────────

export const MAX_SLOTS = 10
export const MAX_SLOT_NAME = 20

type Chains = Record<string, ApprovalSlot[]>
interface Loaded { chains: Chains; custom: string[] }

const CACHE_TTL_MS = 30_000
let cache: { at: number; value: Loaded } | null = null
let warnedMissingTable = false

export function invalidateApprovalChains() {
  cache = null
}

const cloneDefaults = (): Chains =>
  Object.fromEntries(Object.entries(DEFAULT_APPROVAL_CHAINS).map(([k, v]) => [k, v.map(s => ({ ...s, roles: [...s.roles] }))]))

/** 資料表的列要連續編號 1..n、名稱不重複、角色合法，否則視為損壞，該表單改用預設關卡。 */
function rowsToChain(rows: { slotOrder: number; name: string; roles: string[] }[]): ApprovalSlot[] | null {
  const sorted = [...rows].sort((a, b) => a.slotOrder - b.slotOrder)
  const ok = sorted.length > 0 && sorted.length <= MAX_SLOTS
    && sorted.every((r, i) => r.slotOrder === i + 1 && r.roles.length > 0 && r.roles.every(x => (ROLES as readonly string[]).includes(x)))
    && new Set(sorted.map(r => r.name)).size === sorted.length
  return ok ? sorted.map(r => ({ name: r.name, order: r.slotOrder, roles: [...r.roles] })) : null
}

export async function loadChains(): Promise<Loaded> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value
  const chains = cloneDefaults()
  const custom: string[] = []
  try {
    const rows = await prisma.approvalChainSlot.findMany()
    for (const formType of FORM_TYPES) {
      const mine = rows.filter(r => r.formType === formType)
      if (!mine.length) continue
      const chain = rowsToChain(mine)
      if (chain) { chains[formType] = chain; custom.push(formType) }
      else console.warn(`[approvalChains] ${formType} 的自訂關卡資料不完整，改用預設關卡`)
    }
  } catch (e) {
    // 資料表尚未建立（尚未執行 add-approval-chains.sql）或資料庫暫時失敗。
    // 有舊快取就繼續用舊的，沒有就用預設關卡，避免簽核功能整個停擺。
    if (cache) return cache.value
    if (!warnedMissingTable) {
      warnedMissingTable = true
      console.warn('[approvalChains] 讀取自訂簽核關卡失敗，使用預設關卡：', (e as Error).message.split('\n').pop())
    }
    const value = { chains, custom: [] }
    cache = { at: Date.now() - CACHE_TTL_MS + 5_000, value }   // 5 秒後再試，不要每次請求都打資料庫
    return value
  }
  cache = { at: Date.now(), value: { chains, custom } }
  return cache.value
}

export async function getChain(formType: string): Promise<ApprovalSlot[]> {
  const { chains } = await loadChains()
  // 用 hasOwn：formType 來自請求，'__proto__'、'constructor' 這類名稱不能取到原型上的東西
  return Object.prototype.hasOwnProperty.call(chains, formType) ? chains[formType] : []
}

/** 該角色在這條關卡中可簽的關卡順序 */
export function slotsForRoleIn(chain: ApprovalSlot[], role: string): number[] {
  return chain.filter(s => s.roles.includes(role)).map(s => s.order)
}

// ── 編輯驗證（純函式，方便測試） ────────────────────────────────

export type ChainInput = { name: string; roles: string[] }

/** 驗證管理員送來的關卡清單，順序以陣列位置為準。 */
export function validateChain(input: unknown): { error: string } | { slots: ApprovalSlot[] } {
  if (!Array.isArray(input)) return { error: 'slots 必須是陣列' }
  if (input.length < 1) return { error: '至少要有一個關卡' }
  if (input.length > MAX_SLOTS) return { error: `關卡最多 ${MAX_SLOTS} 個` }
  const names = new Set<string>()
  const slots: ApprovalSlot[] = []
  for (const [i, raw] of input.entries()) {
    const n = `第 ${i + 1} 個關卡`
    if (!raw || typeof raw !== 'object') return { error: `${n}格式錯誤` }
    const { name, roles } = raw as Record<string, unknown>
    if (typeof name !== 'string' || !name.trim()) return { error: `${n}缺少名稱` }
    const trimmed = name.trim()
    if (trimmed.length > MAX_SLOT_NAME) return { error: `${n}名稱不可超過 ${MAX_SLOT_NAME} 個字` }
    if (names.has(trimmed)) return { error: `關卡名稱「${trimmed}」重複` }
    names.add(trimmed)
    if (!Array.isArray(roles) || roles.length === 0) return { error: `${n}至少要指定一個可簽核的角色` }
    if (!roles.every(r => typeof r === 'string' && (ROLES as readonly string[]).includes(r))) return { error: `${n}的角色不合法` }
    slots.push({ name: trimmed, order: i + 1, roles: [...new Set(roles as string[])] })
  }
  return { slots }
}

/**
 * 已經有人簽過的表單類型，只允許：
 * - 調整既有關卡的可簽角色
 * - 在最後面新增關卡
 * 不允許改名、刪除、調整順序，否則既有簽核紀錄會對不上關卡。
 * 沒有任何簽核紀錄時不限制。回傳錯誤訊息，允許時回傳 null。
 */
export function checkProtectedEdit(current: ApprovalSlot[], next: ApprovalSlot[], signatureCount: number): string | null {
  if (signatureCount <= 0) return null
  const prefix = `這類表單已有 ${signatureCount} 筆簽核紀錄，只能調整既有關卡的可簽角色，或在最後面新增關卡；`
  if (next.length < current.length) return prefix + '不能刪除關卡。'
  for (let i = 0; i < current.length; i++) {
    if (next[i].name !== current[i].name) {
      return prefix + `不能修改名稱或調整順序（第 ${i + 1} 關原為「${current[i].name}」）。`
    }
  }
  return null
}
