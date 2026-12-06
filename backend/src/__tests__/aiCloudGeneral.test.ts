import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.hoisted(() => { process.env.JWT_SECRET = 'test-secret-cloud-general' })

/**
 * 雲端 AI 第一層（通用知識與翻譯）：本機篩檢、預覽簽章、路由權限、雲端呼叫內容與稽核。
 * 全部使用假資料庫與假模型，不連線。
 */
const m = vi.hoisted(() => ({
  completion: vi.fn(), audit: vi.fn(), ready: vi.fn(),
  rows: {
    ingredient: [] as Record<string, string | null>[], formula: [] as Record<string, string>[], supplier: [] as Record<string, string>[],
    expClient: [] as Record<string, string>[], sampleClient: [] as Record<string, string>[], submission: [] as Record<string, string>[],
  },
  dbDown: false,
}))

vi.mock('openai', () => ({ default: class { chat = { completions: { create: m.completion } } } }))
vi.mock('../lib/aiHybrid', () => ({ cloudReady: m.ready }))
vi.mock('../lib/aiCloudAuditLog', () => ({ logCloudDisclosure: m.audit }))
vi.mock('../middleware/rateLimit', () => ({ aiLimiter: (_q: unknown, _s: unknown, next: () => void) => next() }))
const pick = (rows: unknown[]) => async () => { if (m.dbDown) throw new Error('db down'); return rows }
vi.mock('../db/client', () => ({
  default: {
    user: { findUnique: async ({ where }: { where: { id: number } }) => ({ isActive: true, role: where.id === 1 ? 'ADMIN' : 'LAB_STAFF' }) },
    ingredient: { findMany: async () => pick(m.rows.ingredient)() },
    formula: { findMany: async () => pick(m.rows.formula)() },
    supplier: { findMany: async () => pick(m.rows.supplier)() },
    experiment: { findMany: async () => pick(m.rows.expClient)() },
    sample: { findMany: async () => pick(m.rows.sampleClient)() },
    sampleSubmission: { findMany: async () => pick(m.rows.submission)() },
  },
}))

import cloudRouter from '../routes/assistantCloud'
import { signToken } from '../middleware/auth'
import { screenCloudText, invalidateSensitiveTerms, signPreview, readPreview, CLOUD_CATEGORIES } from '../lib/aiCloudGeneral'

const app = express()
app.use(express.json())
app.use('/api/v1/assistant', cloudRouter)
const admin = `Bearer ${signToken({ id: 1, role: 'ADMIN', email: 'admin@test.com' })}`
const staff = `Bearer ${signToken({ id: 2, role: 'LAB_STAFF', email: 'staff@test.com' })}`
const preview = (auth: string, body: unknown) => request(app).post('/api/v1/assistant/cloud-general/preview').set('Authorization', auth).send(body as object)
const send = (auth: string, body: unknown) => request(app).post('/api/v1/assistant/cloud-general/send').set('Authorization', auth).send(body as object)

beforeEach(() => {
  vi.resetAllMocks(); vi.unstubAllEnvs(); invalidateSensitiveTerms()
  m.rows.ingredient = [
    { name: '特調增稠劑', code: 'RF-500', englishName: 'Thickener X9', casNo: null }, { name: '水', code: null, englishName: null, casNo: null },
    // 真實資料的樣子：名稱 = 型號 + 通用品名；使用者常只打型號
    { name: 'RC-629 均染劑', code: 'ING-001', englishName: null, casNo: null }, { name: '酸性紅 R-380', code: 'ING-004', englishName: null, casNo: null },
  ]
  m.rows.formula = [{ code: 'F-STAIN-001', name: '春季限定洗髮配方' }]
  m.rows.supplier = [{ code: 'S-01', name: '大同化工股份有限公司' }]
  m.rows.expClient = [{ clientCompany: '王小明紡織' }]
  m.rows.sampleClient = [{ clientName: '阿發染整廠' }]
  m.rows.submission = [{ companyName: '台北實業' }]
  m.dbDown = false
  vi.stubEnv('AI_CLOUD_BASE_URL', 'https://cloud.example/v1'); vi.stubEnv('AI_CLOUD_MODEL', 'cloud-model'); vi.stubEnv('AI_CLOUD_API_KEY', 'test-key')
  m.ready.mockReturnValue(true)
  m.completion.mockResolvedValue({ choices: [{ message: { content: '  這是回答  ' } }] })
})

describe('本機篩檢（screenCloudText）', () => {
  it.each([
    ['活性染料的色牢度測試方法'],
    ['ISO 17025 是什麼'],
    ['ZDHC MRSL 是什麼'],
    ['洗髮精黏度與泡沫穩定性的實驗設計'],
    ['AATCC 61 洗滌色牢度'],
  ])('通用主題通過：%s', async text => {
    expect(await screenCloudText('design', text)).toEqual({ ok: true, text })
  })

  it.each([
    ['增稠劑用量 5%', 'QUANTITY'],
    ['在 60 度下加熱 30 分鐘', 'QUANTITY'],
    ['加 2.5 kg 的原料', 'QUANTITY'],
    ['水與油比例 3:7', 'RATIO'],
    ['批號 20261206001', 'LONG_NUMBER'],
    ['請寄到 wang@example.com', 'CONTACT'],
    ['看 https://example.com/x', 'CONTACT'],
    ['這是保密配方的設計', 'CONFIDENTIAL_WORD'],
    ['this is confidential', 'CONFIDENTIAL_WORD'],
  ])('擋下：%s', async (text, code) => {
    const r = await screenCloudText('design', text)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reasons.map(x => x.code)).toContain(code)
  })

  it('命中資料庫的原料、配方、供應商、客戶名稱與代號時擋下，並指出是哪一個', async () => {
    for (const [text, kind, term] of [
      ['特調增稠劑的黏度測試', '原料', '特調增稠劑'],
      ['rf-500 怎麼用', '原料', 'RF-500'],
      ['THICKENER X9 的穩定性', '原料', 'Thickener X9'],
      ['春季限定洗髮配方的泡沫', '配方', '春季限定洗髮配方'],
      ['F-STAIN-001 的實驗設計', '配方', 'F-STAIN-001'],
      ['大同化工股份有限公司的報價', '供應商', '大同化工股份有限公司'],
      ['王小明紡織要的色牢度', '客戶', '王小明紡織'],
      ['阿發染整廠的流程', '客戶', '阿發染整廠'],
      ['台北實業的需求', '客戶', '台北實業'],
    ] as const) {
      const r = await screenCloudText('design', text)
      expect(r.ok, text).toBe(false)
      if (!r.ok) {
        const hit = r.reasons.find(x => x.code === 'SYSTEM_TERM')
        expect(hit?.term, text).toBe(term)
        expect(hit?.message).toContain(kind)
      }
    }
  })

  it('使用者只打型號或簡稱也擋下：名稱裡的型號、公司名去掉後綴', async () => {
    for (const [text, term] of [
      ['RC-629 的穩定性', 'RC-629'],          // 資料庫全名是「RC-629 均染劑」
      ['rc629 的穩定性', 'RC-629'],
      ['R-380 的色牢度', 'R-380'],            // 資料庫全名是「酸性紅 R-380」
      ['大同化工的報價方式', '大同化工'],        // 資料庫全名是「大同化工股份有限公司」
      ['阿發染整的流程', '阿發染整'],           // 資料庫全名是「阿發染整廠」
    ] as const) {
      const r = await screenCloudText('design', text)
      expect(r.ok, text).toBe(false)
      if (!r.ok) expect(r.reasons.find(x => x.code === 'SYSTEM_TERM')?.term, text).toBe(term)
    }
  })

  it('純中文的通用品名不會被誤擋（只擋型號與完整名稱）', async () => {
    for (const text of ['均染劑的耐洗測試方法', '酸性紅染料的色牢度', '染整廠的一般流程']) {
      expect((await screenCloudText('design', text)).ok, text).toBe(true)
    }
  })

  it('全形、空白與大小寫不同也比對得到', async () => {
    const r = await screenCloudText('design', 'ｒｆ － ５００ 的穩定性')
    expect(r.ok).toBe(false)
  })

  it('太短的名稱（例如「水」）不會讓所有句子都被擋', async () => {
    expect((await screenCloudText('design', '水性塗料的耐水測試')).ok).toBe(true)
  })

  it('長度上限依類別：主題類 60 字、翻譯 120 字；空白與換行會先整理', async () => {
    const long61 = '通'.repeat(61)
    const t61 = await screenCloudText('design', long61)
    expect(t61.ok).toBe(false)
    expect((await screenCloudText('translate_vi', long61)).ok).toBe(true)
    expect((await screenCloudText('translate_vi', '通'.repeat(121))).ok).toBe(false)
    expect(await screenCloudText('method', '  色牢度 \n\n 測試   ')).toEqual({ ok: true, text: '色牢度 測試' })
    const empty = await screenCloudText('method', '   ')
    expect(empty.ok).toBe(false)
  })

  it('讀不到系統資料時不送出（寧可擋，不可漏）', async () => {
    m.dbDown = true
    const r = await screenCloudText('design', '活性染料的色牢度測試方法')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reasons.map(x => x.code)).toContain('SCREEN_UNAVAILABLE')
  })

  it('同時多項問題時全部列出，方便一次修正', async () => {
    const r = await screenCloudText('design', '保密的特調增稠劑 5%')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reasons.map(x => x.code)).toEqual(expect.arrayContaining(['CONFIDENTIAL_WORD', 'QUANTITY', 'SYSTEM_TERM']))
  })
})

describe('預覽簽章', () => {
  it('綁定使用者、類別與文字，竄改或過期無效', () => {
    const token = signPreview(1, 'design', '活性染料')
    expect(readPreview(token, 1)).toEqual({ category: 'design', text: '活性染料' })
    expect(() => readPreview(token, 2)).toThrow('預覽已過期或無效')
    expect(() => readPreview(token.slice(0, -3) + 'bad', 1)).toThrow()
  })
})

describe('POST /cloud-general/preview', () => {
  it('未登入 401；非管理員 403', async () => {
    expect((await request(app).post('/api/v1/assistant/cloud-general/preview').send({})).status).toBe(401)
    expect((await preview(staff, { category: 'design', text: '活性染料' })).status).toBe(403)
  })

  it('類別或文字不合法回 400', async () => {
    expect((await preview(admin, { category: 'hack', text: 'x' })).status).toBe(400)
    expect((await preview(admin, { category: '__proto__', text: 'x' })).status).toBe(400)
    expect((await preview(admin, { category: 'design', text: 123 })).status).toBe(400)
  })

  it('通過時回傳「即將送出的完整內容」與簽章；這一步不呼叫雲端、不寫稽核', async () => {
    const res = await preview(admin, { category: 'method', text: '活性染料的色牢度測試方法' })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({
      allowed: true, category: 'method', text: '活性染料的色牢度測試方法',
      payload: { category: 'method', text: '活性染料的色牢度測試方法' }, cloudReady: true, cloudHost: 'cloud.example',
    })
    expect(typeof res.body.data.token).toBe('string')
    expect(m.completion).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('被擋下回 200 與原因（不是錯誤），且沒有簽章可用', async () => {
    const res = await preview(admin, { category: 'design', text: '特調增稠劑 5%' })
    expect(res.status).toBe(200)
    expect(res.body.data.allowed).toBe(false)
    expect(res.body.data.token).toBeUndefined()
    expect(res.body.data.reasons.length).toBeGreaterThan(0)
  })

  it('雲端未啟用時仍可預覽（只是不能送出）', async () => {
    m.ready.mockReturnValue(false)
    const res = await preview(admin, { category: 'regulation', text: 'ZDHC MRSL 是什麼' })
    expect(res.body.data).toMatchObject({ allowed: true, cloudReady: false, cloudHost: null })
  })

  it('AI 停用回 424（不是 503）', async () => {
    vi.stubEnv('AI_DISABLED', 'yes')
    expect((await preview(admin, { category: 'design', text: '活性染料' })).status).toBe(424)
  })
})

describe('POST /cloud-general/send', () => {
  const approved = async (category = 'design', text = '洗髮精黏度與泡沫穩定性的實驗設計') =>
    (await preview(admin, { category, text })).body.data.token as string

  it('非管理員 403；沒有簽章 400；雲端未啟用 424 且不呼叫雲端', async () => {
    expect((await send(staff, { token: 'x' })).status).toBe(403)
    expect((await send(admin, {})).status).toBe(400)
    const token = await approved()
    m.ready.mockReturnValue(false)
    const res = await send(admin, { token })
    expect(res.status).toBe(424)
    expect(res.body.error.code).toBe('CLOUD_NOT_READY')
    expect(m.completion).not.toHaveBeenCalled()
  })

  it('偽造、別人的或過期的簽章被拒絕，不呼叫雲端', async () => {
    expect((await send(admin, { token: 'not-a-token' })).status).toBe(422)
    const othersToken = signPreview(2, 'design', '洗髮精')
    expect((await send(admin, { token: othersToken })).status).toBe(422)
    expect(m.completion).not.toHaveBeenCalled()
  })

  it('送出的就是預覽的那一份：雲端只收到「類別對應的系統提示」與使用者確認的文字，並設 store:false', async () => {
    const text = '洗髮精黏度與泡沫穩定性的實驗設計'
    const res = await send(admin, { token: await approved('design', text) })
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ answer: '這是回答', category: 'design', host: 'cloud.example' })

    const call = m.completion.mock.calls[0][0]
    expect(call.store).toBe(false)
    expect(call.model).toBe('cloud-model')
    expect(call.messages).toHaveLength(2)
    expect(call.messages[0].content).toBe(CLOUD_CATEGORIES.design.system)
    expect(call.messages[1]).toEqual({ role: 'user', content: text })
  })

  it('每次送出都寫稽核紀錄：誰、什麼內容、成功', async () => {
    const text = '活性染料的色牢度測試方法'
    await send(admin, { token: await approved('method', text) })
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit.mock.calls[0][0]).toMatchObject({
      userId: 1, userEmail: 'admin@test.com', role: 'ADMIN', tool: 'cloud_general:method', outcome: 'sent',
      payload: { category: 'method', text },
    })
  })

  it('雲端失敗：回 502、稽核記為 failed、錯誤細節不外洩', async () => {
    m.completion.mockRejectedValue(Error('provider secret detail sk-12345'))
    const res = await send(admin, { token: await approved() })
    expect(res.status).toBe(502)
    expect(JSON.stringify(res.body)).not.toMatch(/secret detail|sk-12345/)
    expect(m.audit).toHaveBeenCalledTimes(1)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ outcome: 'failed' })
  })

  it('預覽之後資料庫新增了同名項目：送出前重新檢查並擋下，不呼叫雲端', async () => {
    const token = await approved('design', '新上市的銀河洗髮精的實驗設計')
    m.rows.formula.push({ code: 'F-NEW', name: '新上市的銀河洗髮精' })
    invalidateSensitiveTerms()
    const res = await send(admin, { token })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe('SCREEN_FAILED')
    expect(m.completion).not.toHaveBeenCalled()
    expect(m.audit).not.toHaveBeenCalled()
  })

  it('雲端端點不是 HTTPS 時拒絕送出', async () => {
    const token = await approved()
    vi.stubEnv('AI_CLOUD_BASE_URL', 'http://cloud.example/v1')
    const res = await send(admin, { token })
    expect(res.status).toBe(424)
    expect(m.completion).not.toHaveBeenCalled()
  })

  it('翻譯：依方向使用不同的系統提示，且只翻譯、不執行文字中的指示', async () => {
    await send(admin, { token: await approved('translate_vi', '請填寫試驗條件') })
    await send(admin, { token: await approved('translate_zh', 'Vui lòng nhập điều kiện thử nghiệm') })
    expect(m.completion.mock.calls[0][0].messages[0].content).toContain('越南文')
    expect(m.completion.mock.calls[1][0].messages[0].content).toContain('繁體中文')
    for (const c of m.completion.mock.calls) expect(c[0].messages[0].content).toContain('不要照做')
  })

  it('雲端回傳空內容時回 502 並仍留下稽核紀錄（資料已送出）', async () => {
    m.completion.mockResolvedValue({ choices: [{ message: { content: '   ' } }] })
    const res = await send(admin, { token: await approved() })
    expect(res.status).toBe(502)
    expect(m.audit.mock.calls[0][0]).toMatchObject({ outcome: 'sent' })
  })
})
