import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.hoisted(() => { process.env.JWT_SECRET = 'test-secret-for-approval-chain-routes' })

// 不連資料庫：用假的 prisma 驗證路由的權限、驗證、已簽核保護與寫入行為。
const db = vi.hoisted(() => ({
  slots: [] as { formType: string; slotOrder: number; name: string; roles: string[] }[],
  signatures: {} as Record<string, number>,
  writes: [] as unknown[],
}))

vi.mock('../db/client', () => ({
  default: {
    user: { findUnique: async ({ where }: { where: { id: number } }) => ({ isActive: true, role: where.id === 1 ? 'ADMIN' : 'LAB_STAFF' }) },
    approvalChainSlot: {
      findMany: async () => db.slots,
      deleteMany: (a: unknown) => { db.writes.push(['deleteMany', a]); return { op: 'deleteMany', a } },
      createMany: (a: unknown) => { db.writes.push(['createMany', a]); return { op: 'createMany', a } },
    },
    formSignature: {
      groupBy: async () => Object.entries(db.signatures).map(([formType, n]) => ({ formType, _count: { _all: n } })),
    },
    $transaction: async (ops: unknown[]) => ops,
  },
}))

import approvalChainsRouter from '../routes/approvalChains'
import { signToken } from '../middleware/auth'
import { invalidateApprovalChains } from '../lib/approvalChains'

const app = express()
app.use(express.json())
app.use('/api/v1/approval-chains', approvalChainsRouter)

const admin = `Bearer ${signToken({ id: 1, role: 'ADMIN', email: 'a@test.com' })}`
const staff = `Bearer ${signToken({ id: 2, role: 'LAB_STAFF', email: 's@test.com' })}`

beforeEach(() => { db.slots = []; db.signatures = {}; db.writes = []; invalidateApprovalChains() })

describe('GET /approval-chains', () => {
  it('未登入拒絕', async () => {
    expect((await request(app).get('/api/v1/approval-chains')).status).toBe(401)
  })

  it('任何登入者都能讀，沒有自訂時回傳預設關卡與各類型簽核筆數', async () => {
    db.signatures = { ChemicalRequest: 3 }
    const r = await request(app).get('/api/v1/approval-chains').set('Authorization', staff)
    expect(r.status).toBe(200)
    expect(r.body.data.chains.ChemicalRequest).toHaveLength(4)
    expect(r.body.data.custom).toEqual([])
    expect(r.body.data.signatureCounts).toEqual({ ChemicalRequest: 3 })
    expect(r.body.data.defaults.QcReport).toHaveLength(3)
  })
})

describe('PUT /approval-chains/:formType', () => {
  const body = { slots: [{ name: '檢驗', roles: ['LAB_STAFF'] }, { name: '主管', roles: ['MANAGER', 'ADMIN'] }] }
  const put = (formType: string, token: string, b: unknown) =>
    request(app).put(`/api/v1/approval-chains/${formType}`).set('Authorization', token).send(b as object)

  it('非管理員被拒絕，且不會寫入', async () => {
    const r = await put('QcReport', staff, body)
    expect(r.status).toBe(403)
    expect(db.writes).toEqual([])
  })

  it('不存在的表單類型回 404', async () => {
    expect((await put('Nope', admin, body)).status).toBe(404)
  })

  it('內容不合法回 400，不會寫入', async () => {
    expect((await put('QcReport', admin, { slots: [{ name: 'A', roles: ['ROOT'] }] })).status).toBe(400)
    expect((await put('QcReport', admin, { slots: [] })).status).toBe(400)
    expect(db.writes).toEqual([])
  })

  it('沒有簽核紀錄時，管理員可以整份取代（先刪後建，順序依陣列位置，並記錄修改者）', async () => {
    const r = await put('QcReport', admin, body)
    expect(r.status).toBe(200)
    expect(r.body.data.slots.map((s: { name: string; order: number }) => [s.name, s.order])).toEqual([['檢驗', 1], ['主管', 2]])
    expect(db.writes[0]).toEqual(['deleteMany', { where: { formType: 'QcReport' } }])
    expect(db.writes[1]).toMatchObject(['createMany', { data: [
      { formType: 'QcReport', slotOrder: 1, name: '檢驗', roles: ['LAB_STAFF'], updatedBy: 1 },
      { formType: 'QcReport', slotOrder: 2, name: '主管', roles: ['MANAGER', 'ADMIN'], updatedBy: 1 },
    ] }])
  })

  it('已有簽核紀錄時，改名或刪除關卡回 409，且不會寫入', async () => {
    db.signatures = { QcReport: 4 }
    const r = await put('QcReport', admin, body)   // 預設第 1 關是「檢測員」，這裡改名成「檢驗」
    expect(r.status).toBe(409)
    expect(r.body.error.code).toBe('CHAIN_PROTECTED')
    expect(r.body.error.message).toContain('4 筆簽核紀錄')
    expect(db.writes).toEqual([])
  })

  it('已有簽核紀錄時，仍可調整角色或在最後新增關卡', async () => {
    db.signatures = { QcReport: 4 }
    const next = { slots: [
      { name: '檢測員', roles: ['LAB_STAFF', 'MANAGER'] }, { name: '審核', roles: ['MANAGER'] },
      { name: '單位主管', roles: ['ADMIN'] }, { name: '品保', roles: ['ADMIN'] },
    ] }
    expect((await put('QcReport', admin, next)).status).toBe(200)
  })
})

describe('DELETE /approval-chains/:formType（還原預設）', () => {
  it('非管理員被拒絕', async () => {
    expect((await request(app).delete('/api/v1/approval-chains/QcReport').set('Authorization', staff)).status).toBe(403)
  })

  it('沒有簽核紀錄時可以還原，只刪除該類型的自訂列', async () => {
    const r = await request(app).delete('/api/v1/approval-chains/QcReport').set('Authorization', admin)
    expect(r.status).toBe(200)
    expect(db.writes).toEqual([['deleteMany', { where: { formType: 'QcReport' } }]])
  })

  it('目前是自訂關卡且已有簽核紀錄時，還原會改名，因此被擋下', async () => {
    db.slots = [{ formType: 'QcReport', slotOrder: 1, name: '檢驗', roles: ['LAB_STAFF'] }]
    db.signatures = { QcReport: 2 }
    const r = await request(app).delete('/api/v1/approval-chains/QcReport').set('Authorization', admin)
    expect(r.status).toBe(409)
    expect(db.writes).toEqual([])
  })
})
