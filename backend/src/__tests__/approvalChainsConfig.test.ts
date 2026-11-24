import { beforeEach, describe, expect, it, vi } from 'vitest'

// 這份測試完全不連資料庫：以假的 prisma 驗證「讀取備援、編輯驗證、已簽核保護」。
const findMany = vi.fn()
vi.mock('../db/client', () => ({ default: { approvalChainSlot: { findMany: (...a: unknown[]) => findMany(...a) } } }))

import {
  DEFAULT_APPROVAL_CHAINS, checkProtectedEdit, getChain, invalidateApprovalChains, loadChains, slotsForRoleIn, validateChain,
} from '../lib/approvalChains'

const slot = (name: string, order: number, roles = ['MANAGER']) => ({ name, order, roles })

describe('簽核流程設定：讀取', () => {
  beforeEach(() => { findMany.mockReset(); invalidateApprovalChains() })

  it('資料表還沒建立（查詢失敗）時沿用預設關卡，簽核功能不會停擺', async () => {
    findMany.mockRejectedValue(Object.assign(new Error('relation "ApprovalChainSlot" does not exist'), { code: 'P2021' }))
    const { chains, custom } = await loadChains()
    expect(custom).toEqual([])
    expect(chains.ChemicalRequest.map(s => s.name)).toEqual(['申請人', '技術主管', '廠長', '總經理'])
  })

  it('getChain：未知或帶有原型名稱的 formType 一律回空陣列（不會取到 Object.prototype）', async () => {
    findMany.mockResolvedValue([])
    for (const bad of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'NoSuchForm', '']) {
      expect(await getChain(bad)).toEqual([])
    }
    expect((await getChain('QcReport')).length).toBeGreaterThan(0)
  })

  it('某表單類型沒有任何自訂列時用預設，有列時用自訂', async () => {
    findMany.mockResolvedValue([
      { formType: 'QcReport', slotOrder: 1, name: '檢驗', roles: ['LAB_STAFF'] },
      { formType: 'QcReport', slotOrder: 2, name: '主管簽', roles: ['MANAGER', 'ADMIN'] },
    ])
    const { chains, custom } = await loadChains()
    expect(custom).toEqual(['QcReport'])
    expect(chains.QcReport).toEqual([slot('檢驗', 1, ['LAB_STAFF']), slot('主管簽', 2, ['MANAGER', 'ADMIN'])])
    expect(chains.FormulaChange).toEqual(DEFAULT_APPROVAL_CHAINS.FormulaChange)
  })

  it('自訂資料損壞（編號不連續、角色不合法、名稱重複）時該表單改用預設關卡', async () => {
    findMany.mockResolvedValue([
      { formType: 'QcReport', slotOrder: 1, name: 'A', roles: ['LAB_STAFF'] },
      { formType: 'QcReport', slotOrder: 3, name: 'B', roles: ['MANAGER'] },
      { formType: 'FormulaChange', slotOrder: 1, name: 'A', roles: ['HACKER'] },
      { formType: 'MassProduction', slotOrder: 1, name: 'X', roles: ['ADMIN'] },
      { formType: 'MassProduction', slotOrder: 2, name: 'X', roles: ['ADMIN'] },
    ])
    const { chains, custom } = await loadChains()
    expect(custom).toEqual([])
    expect(chains.QcReport).toEqual(DEFAULT_APPROVAL_CHAINS.QcReport)
    expect(chains.FormulaChange).toEqual(DEFAULT_APPROVAL_CHAINS.FormulaChange)
    expect(chains.MassProduction).toEqual(DEFAULT_APPROVAL_CHAINS.MassProduction)
  })

  it('讀取結果有快取，不會每次請求都查資料庫', async () => {
    findMany.mockResolvedValue([])
    await loadChains(); await loadChains(); await loadChains()
    expect(findMany).toHaveBeenCalledTimes(1)
  })

  it('資料庫暫時失敗時，繼續使用上一次成功讀到的關卡，而不是退回預設', async () => {
    findMany.mockResolvedValueOnce([
      { formType: 'QcReport', slotOrder: 1, name: '檢驗', roles: ['LAB_STAFF'] },
    ])
    expect((await loadChains()).custom).toEqual(['QcReport'])
    vi.useFakeTimers(); vi.setSystemTime(Date.now() + 60_000)
    findMany.mockRejectedValue(new Error('connection lost'))
    expect((await loadChains()).custom).toEqual(['QcReport'])
    vi.useRealTimers()
  })

  it('slotsForRoleIn 依角色列出可簽的關卡順序', () => {
    expect(slotsForRoleIn(DEFAULT_APPROVAL_CHAINS.SampleSubmission, 'MANAGER')).toEqual([2, 3, 4, 5, 6])
    expect(slotsForRoleIn(DEFAULT_APPROVAL_CHAINS.SampleSubmission, 'ADMIN')).toEqual([6, 7])
  })
})

describe('簽核流程設定：編輯驗證', () => {
  const ok = [{ name: '承辦', roles: ['LAB_STAFF'] }, { name: '主管', roles: ['MANAGER', 'ADMIN'] }]

  it('合法的設定：順序依陣列位置，名稱會去除前後空白，角色去重', () => {
    const r = validateChain([{ name: ' 承辦 ', roles: ['LAB_STAFF', 'LAB_STAFF'] }, ok[1]])
    expect(r).toEqual({ slots: [slot('承辦', 1, ['LAB_STAFF']), slot('主管', 2, ['MANAGER', 'ADMIN'])] })
  })

  it.each([
    ['不是陣列', 'x'],
    ['空陣列', []],
    ['超過 10 個關卡', Array.from({ length: 11 }, (_, i) => ({ name: `關${i}`, roles: ['ADMIN'] }))],
    ['缺少名稱', [{ name: '  ', roles: ['ADMIN'] }]],
    ['名稱過長', [{ name: 'x'.repeat(21), roles: ['ADMIN'] }]],
    ['名稱重複', [{ name: 'A', roles: ['ADMIN'] }, { name: ' A ', roles: ['MANAGER'] }]],
    ['沒有指定角色', [{ name: 'A', roles: [] }]],
    ['角色不合法', [{ name: 'A', roles: ['ROOT'] }]],
    ['角色不是字串', [{ name: 'A', roles: [1] }]],
    ['項目不是物件', [null]],
  ])('拒絕：%s', (_label, input) => {
    expect(validateChain(input)).toHaveProperty('error')
  })
})

describe('簽核流程設定：已簽核資料保護', () => {
  const cur = [slot('承辦人', 1, ['LAB_STAFF']), slot('主管', 2), slot('總經理', 3, ['ADMIN'])]

  it('沒有任何簽核紀錄時，什麼都能改（改名、刪除、調序）', () => {
    expect(checkProtectedEdit(cur, [slot('總經理', 1, ['ADMIN'])], 0)).toBeNull()
    expect(checkProtectedEdit(cur, [slot('B', 1), slot('A', 2)], 0)).toBeNull()
  })

  it('已有簽核紀錄：可以改既有關卡的可簽角色', () => {
    const next = [slot('承辦人', 1, ['LAB_STAFF', 'MANAGER']), slot('主管', 2, ['ADMIN']), slot('總經理', 3, ['ADMIN'])]
    expect(checkProtectedEdit(cur, next, 5)).toBeNull()
  })

  it('已有簽核紀錄：可以在最後面新增關卡', () => {
    expect(checkProtectedEdit(cur, [...cur, slot('董事長', 4, ['ADMIN'])], 5)).toBeNull()
  })

  it('已有簽核紀錄：不能刪除關卡', () => {
    expect(checkProtectedEdit(cur, cur.slice(0, 2), 5)).toMatch(/不能刪除關卡/)
  })

  it('已有簽核紀錄：不能改名，錯誤訊息指出是哪一關', () => {
    const next = [cur[0], slot('經理', 2), cur[2]]
    expect(checkProtectedEdit(cur, next, 5)).toMatch(/第 2 關原為「主管」/)
  })

  it('已有簽核紀錄：不能調換順序，也不能在中間插入關卡', () => {
    expect(checkProtectedEdit(cur, [cur[1], cur[0], cur[2]], 5)).toMatch(/修改名稱或調整順序/)
    expect(checkProtectedEdit(cur, [cur[0], slot('插入', 2), cur[1], cur[2]], 5)).toMatch(/修改名稱或調整順序/)
  })
})
