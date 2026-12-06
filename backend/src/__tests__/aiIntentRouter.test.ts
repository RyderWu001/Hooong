import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

const m = vi.hoisted(() => ({ create: vi.fn(), run: vi.fn() }))
vi.mock('openai', () => ({ default: class { chat = { completions: { create: m.create } } } }))
vi.mock('../db/client', () => ({ default: { formula: { findMany: async () => [{ productType: '液體洗滌劑' }, { productType: '粉體洗滌劑' }] } } }))

import { routeByIntent } from '../lib/aiIntentRouter'

const reply = (content: string) => ({ choices: [{ message: { content } }] })
const rankSpec = {
  name: 'rank_formula_cost', description: '', module: 'formulas',
  inputSchema: z.object({ order: z.enum(['asc', 'desc']).optional(), limit: z.number().int().min(1).max(25).optional() }),
  run: m.run,
} as never

describe('意圖路由', () => {
  beforeEach(() => { m.create.mockReset(); m.run.mockReset() })

  it('模型選好工具後，由程式查詢並用模板產生答案', async () => {
    m.create.mockResolvedValue(reply('{"tool":"rank_formula_cost","input":{"order":"asc","limit":2}}'))
    m.run.mockResolvedValue({ formulas: [{ code: 'F-1', name: '甲', costPerKg: 1.234 }, { code: 'F-2', name: '乙', costPerKg: 2 }] })
    const r = await routeByIntent({ question: '成本最低的兩個', specs: [rankSpec] })
    expect(m.run).toHaveBeenCalledWith({ order: 'asc', limit: 2 })
    expect(r?.answer).toContain('由低到高')
    expect(r?.answer).toContain('F-1')
    expect(r?.answer).toContain('1.23')
    expect(r?.toolCalls).toEqual([{ name: 'rank_formula_cost', input: { order: 'asc', limit: 2 } }])
  })

  it('需要比較或分析時模型回 model，交回完整流程', async () => {
    m.create.mockResolvedValue(reply('{"tool":"model"}'))
    expect(await routeByIntent({ question: '比較兩個配方', specs: [rankSpec] })).toBeNull()
    expect(m.run).not.toHaveBeenCalled()
  })

  it('沒有權限的工具不在清單裡，不會被執行', async () => {
    m.create.mockResolvedValue(reply('{"tool":"get_formula_detail","input":{"code":"F-1"}}'))
    expect(await routeByIntent({ question: 'F-1 的成分', specs: [rankSpec] })).toBeNull()
  })

  it('參數不符合工具規格時交回完整流程', async () => {
    m.create.mockResolvedValue(reply('{"tool":"rank_formula_cost","input":{"limit":999}}'))
    expect(await routeByIntent({ question: '成本排行', specs: [rankSpec] })).toBeNull()
    expect(m.run).not.toHaveBeenCalled()
  })

  it('提示中列出資料庫實際的產品類型', async () => {
    m.create.mockResolvedValue(reply('{"tool":"model"}'))
    await routeByIntent({ question: '洗衣精哪個最便宜', specs: [rankSpec] })
    expect(m.create.mock.calls[0][0].messages[0].content).toContain('液體洗滌劑、粉體洗滌劑')
  })

  it('配方明細只給名稱時，先搜尋配方：一筆就換成代號，多筆就請使用者指定', async () => {
    const search = vi.fn()
    const detail = vi.fn().mockResolvedValue({ code: 'RC-1', name: '黑色皮革', costPerKg: 2, totalRatio: 100, ingredients: [{ name: '染料A', code: 'D-1', ratio: 6, unitPrice: 10, costContribution: 0.6 }] })
    const specs = [
      { name: 'search_formulas', inputSchema: z.object({ keyword: z.string().optional(), limit: z.number().optional() }), run: search },
      { name: 'get_formula_detail', inputSchema: z.object({ code: z.string() }), run: detail },
    ] as never
    m.create.mockResolvedValue(reply('{"tool":"get_formula_detail","input":{"code":"黑色皮革"}}'))

    search.mockResolvedValueOnce([{ code: 'RC-1', name: '黑色皮革染色配方' }])
    const one = await routeByIntent({ question: '黑色皮革的成分', specs })
    expect(detail).toHaveBeenCalledWith({ code: 'RC-1' })
    expect(one?.answer).toContain('染料A')

    search.mockResolvedValueOnce([{ code: 'RC-1', name: '黑色皮革 A' }, { code: 'RC-2', name: '黑色皮革 B' }])
    const many = await routeByIntent({ question: '黑色皮革的成分', specs })
    expect(many?.answer).toContain('請指定')
    expect(detail).toHaveBeenCalledTimes(1)
  })

  it('模型回覆不是 JSON 或呼叫失敗時交回完整流程', async () => {
    m.create.mockResolvedValueOnce(reply('不是 JSON'))
    expect(await routeByIntent({ question: '成本排行', specs: [rankSpec] })).toBeNull()
    m.create.mockRejectedValueOnce(new Error('timeout'))
    expect(await routeByIntent({ question: '成本排行', specs: [rankSpec] })).toBeNull()
  })
})
