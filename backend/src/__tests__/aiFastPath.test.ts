import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { tryFastAnswer } from '../lib/aiFastPath'

const exp = (over: Record<string, unknown> = {}) => ({
  code: 'DTG-EXP-001', category: '新原料評估', date: '2026-04-01', formula: 'DTG-F044 洗劑', experimenter: 'x', client: '全聯實業',
  notes: '低溫測試', groupCount: 2, sampleCount: 0,
  result: { status: 'SUCCESS', score: 6, description: '達標', improvement: null },
  groups: [
    { name: '對照組', conditions: { washTemp: 30, remark: '基準' }, isSuccess: false, notes: null, steps: ['配製', '測試'] },
    { name: '試驗組 A', conditions: { washTemp: 15 }, isSuccess: true, notes: null, steps: [] },
  ],
  ...over,
})
const formula = { id: 1, code: 'DTG-F019', name: '嬰幼兒洗衣精（白麝香）', productType: '液體洗滌劑', status: '已發布', description: null, ingredientCount: 7 }

function specs(opts: { exps?: unknown[]; formulas?: unknown[] } = {}) {
  const searchExp = vi.fn().mockResolvedValue(opts.exps ?? [])
  const searchFor = vi.fn().mockResolvedValue(opts.formulas ?? [])
  const schema = z.object({ keyword: z.string().nullable().optional(), resultStatus: z.string().nullable().optional(), limit: z.number().nullable().optional() })
  return {
    searchExp, searchFor,
    list: [
      { name: 'search_experiments', description: '', module: 'experiments', inputSchema: schema, run: searchExp },
      { name: 'search_formulas', description: '', module: 'formulas', inputSchema: schema, run: searchFor },
    ] as any,
  }
}

describe('fast path', () => {
  it('answers an experiment code with groups and no model', async () => {
    const s = specs({ exps: [exp()] })
    const r = await tryFastAnswer({ question: 'DTG-EXP-001 的試驗組條件是什麼？', specs: s.list })
    expect(r?.answer).toContain('對照組')
    expect(r?.answer).toContain('清洗溫度 15')
    expect(s.searchExp).toHaveBeenCalledWith(expect.objectContaining({ keyword: 'DTG-EXP-001' }))
  })
  it('reports an unknown experiment code', async () => {
    const r = await tryFastAnswer({ question: 'DTG-EXP-999 的結果', specs: specs().list })
    expect(r?.answer).toContain('查不到')
  })
  it('lookup phrase searches formulas and experiments', async () => {
    const s = specs({ formulas: [formula], exps: [exp()] })
    const r = await tryFastAnswer({ question: '嬰幼兒洗衣精 有這個嗎', specs: s.list })
    expect(s.searchFor).toHaveBeenCalledWith(expect.objectContaining({ keyword: '嬰幼兒洗衣精' }))
    expect(r?.answer).toContain('DTG-F019')
  })
  it('defers to the model when a literal lookup finds nothing (synonyms/colloquial)', async () => {
    expect(await tryFastAnswer({ question: '有沒有寶寶用的洗衣服的東西', specs: specs().list })).toBeNull()
  })
  it('lists failed experiments by status', async () => {
    const s = specs({ exps: [exp({ result: { status: 'FAILED', score: 2, description: null } })] })
    const r = await tryFastAnswer({ question: '最近有哪些實驗的結果失敗？', specs: s.list })
    expect(s.searchExp).toHaveBeenCalledWith(expect.objectContaining({ resultStatus: 'FAILED' }))
    expect(r?.answer).toContain('失敗')
  })
  it.each(['比較 DTG-EXP-001 和 DTG-EXP-002', '為什麼嬰幼兒洗衣精有沒有分層', '幫我分析配方成本'])('hands complex question to the model: %s', async (q) => {
    expect(await tryFastAnswer({ question: q, specs: specs().list })).toBeNull()
  })
  it('counts experiments through the DB tool, never by counting rows', async () => {
    const countExp = vi.fn().mockResolvedValue({
      total: 39, byResultStatus: [{ name: 'SUCCESS', count: 20 }, { name: 'FAILED', count: 9 }], byCategory: [{ name: '配方優化', count: 4 }], byClient: [], filters: {},
    })
    const list = [{ name: 'count_experiments', description: '', module: 'experiments', inputSchema: z.object({ resultStatus: z.string().nullable().optional() }), run: countExp }] as any
    const r = await tryFastAnswer({ question: '有幾筆實驗', specs: list })
    expect(r?.answer).toContain('**39** 筆')
    expect(r?.answer).toContain('成功 20')
    expect(countExp).toHaveBeenCalledWith({})
  })
  it('passes a status filter to the count tool', async () => {
    const countExp = vi.fn().mockResolvedValue({ total: 9, byResultStatus: [], byCategory: [], byClient: [], filters: { resultStatus: 'FAILED' } })
    const list = [{ name: 'count_experiments', description: '', module: 'experiments', inputSchema: z.object({ resultStatus: z.string().nullable().optional() }), run: countExp }] as any
    const r = await tryFastAnswer({ question: '失敗的實驗有幾筆', specs: list })
    expect(countExp).toHaveBeenCalledWith({ resultStatus: 'FAILED' })
    expect(r?.answer).toContain('失敗')
    expect(r?.answer).toContain('**9** 筆')
  })
  it('does not answer counts when the user lacks the count tool', async () => {
    expect(await tryFastAnswer({ question: '有幾筆實驗', specs: [] })).toBeNull()
  })
  it('never fast-paths multi-turn conversations', async () => {
    expect(await tryFastAnswer({ question: 'DTG-EXP-001', history: [{ role: 'user', content: 'x' }], specs: specs().list })).toBeNull()
  })
  it('respects missing tool permission', async () => {
    expect(await tryFastAnswer({ question: 'DTG-EXP-001 的條件', specs: [] })).toBeNull()
  })
})

