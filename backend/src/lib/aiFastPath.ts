import { formatTemplateAnswer } from './aiPrivacy'
import type { ToolSpec } from './aiTools'

/**
 * 快速通道：單純的「查某個東西有沒有／某個編號的內容」不需要語言模型。
 *
 * 本機 7B 模型每一題至少要跑兩輪（決定工具 → 整理答案），在一般筆電上約半分鐘到數分鐘；
 * 這類問題直接查資料庫、用程式組出答案，通常不到一秒，而且不會答錯或編造。
 *
 * 保守原則：只處理規則明確的句型，其餘一律回傳 null 交給模型。
 * 查詢仍走各工具的 run()，而工具清單已依角色權限過濾，所以權限行為與模型路徑相同。
 */

export interface FastAnswer {
  answer: string
  toolCalls: { name: string; input: unknown }[]
}

const COMPLEX = /(成分|比例|成本|價格|化學|機理|合規|簽核|修改|刪除|新增|建立|比較|為什麼|為何|如何|怎麼|建議|分析|原因|趨勢|影響|預測|評估)/

const EXP_CODE = /\b([A-Z]{2,5}-EXP-\d{1,4}|EXP-\d{4}-\d{1,4}|EXP-DEMO-[\w-]+)\b/i
const FORMULA_CODE = /\b([A-Z]{2,5}-F\d{1,4}|RC-\d{4}-\d{1,4})\b/i

const STATUS_WORDS: Record<string, 'SUCCESS' | 'FAILED' | 'OBSERVING' | 'NEEDS_ADJUST'> = {
  失敗: 'FAILED', 成功: 'SUCCESS', 需調整: 'NEEDS_ADJUST', 需要調整: 'NEEDS_ADJUST', 觀察中: 'OBSERVING',
}
const STATUS_LABEL: Record<string, string> = {
  SUCCESS: '成功', FAILED: '失敗', OBSERVING: '觀察中', NEEDS_ADJUST: '需調整',
}

const FORMULA_STATUS: Record<string, string> = {
  DRAFT: '草稿', REVIEWING: '審核中', PUBLISHED: '已發布', FROZEN: '已凍結', INACTIVE: '已停用',
}

const CONDITION_LABELS: Record<string, string> = {
  temperature: '溫度', duration: '時間', ph: 'pH', amount: '用量', method: '操作方法',
  dilution: '稀釋倍率', washTemp: '清洗溫度', testMethod: '測試方法', ingredients: '主要成分',
  viscosity: '黏度', foamHeight: '泡沫高度', remark: '觀察紀錄',
}

const COUNT_WORDS = /(有幾|幾筆|幾個|幾件|幾項|多少|總共|總數|數量|共有)/

const LOOKUP_WORDS = /(有沒有|有無|有這個嗎|有這個|有嗎|查一下|幫我查|查詢|搜尋|查|找)/

/** 把問句裡的口語詞拿掉，剩下的就是要查的名稱 */
function extractKeyword(q: string): string {
  return q
    .replace(/[？?。！!，,、\s]/g, '')
    .replace(/(請問|幫我|麻煩|我想|想要|可以|能不能|有沒有|有無|有這個嗎|有這個|有嗎|查一下|查詢|搜尋|查|找|相關的?|相關|紀錄|記錄|資料|實驗|配方|系統裡|系統中|系統|這個|一下|嗎|呢|的|有)/g, '')
}

const cell = (v: unknown): string => {
  if (v == null) return '—'
  if (Array.isArray(v)) return v.join('、')
  if (typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

function formatConditions(c: unknown): string {
  if (!c || typeof c !== 'object') return ''
  return Object.entries(c as Record<string, unknown>)
    .filter(([k, v]) => k !== 'remark' && v != null && v !== '')
    .map(([k, v]) => `${CONDITION_LABELS[k] ?? k} ${cell(v)}`)
    .join('、')
}

function formatExperiments(rows: any[], detail: boolean): string {
  return rows.map((r) => {
    const head = `**${r.code}**｜${r.formula ?? '未綁定配方'}｜${r.category ?? '未分類'}｜${r.date}` +
      (r.client ? `｜客戶：${r.client}` : '') +
      (r.result ? `｜結果：${STATUS_LABEL[r.result.status] ?? r.result.status}${r.result.score != null ? `（評分 ${r.result.score}）` : ''}` : '｜尚無結果')
    const lines = [head]
    if (r.notes) lines.push(`- 備註：${r.notes}`)
    if (r.result?.description) lines.push(`- 結果說明：${r.result.description}`)
    lines.push(`- 試驗組 ${r.groupCount} 組、樣品 ${r.sampleCount} 件`)
    if (detail && Array.isArray(r.groups)) {
      for (const g of r.groups) {
        const cond = formatConditions(g.conditions)
        const remark = g.conditions && typeof g.conditions === 'object' ? (g.conditions as any).remark : null
        lines.push(`- ${g.name}${g.isSuccess ? '（成功）' : ''}：${cond || '無條件資料'}${remark ? `；${remark}` : ''}`)
        if (g.steps?.length) lines.push(`  步驟：${g.steps.map((s: string, i: number) => `${i + 1}. ${s}`).join(' ')}`)
      }
    }
    return lines.join('\n')
  }).join('\n\n')
}

const bucketText = (rows: any[], labels: Record<string, string> = {}) =>
  rows.map((b) => `${labels[b.name] ?? b.name} ${b.count}`).join('、')

function formatCount(entity: 'experiments' | 'formulas' | 'samples', r: any): string {
  const noun = { experiments: ['實驗', '筆'], formulas: ['配方', '個'], samples: ['樣品', '件'] }[entity]
  const f = Object.entries(r.filters ?? {}).filter(([, v]) => v != null).map(([k, v]) => (k === 'resultStatus' ? (STATUS_LABEL[v as string] ?? (v === 'NONE' ? '尚無結果' : v)) : k === 'status' ? (FORMULA_STATUS[v as string] ?? v) : v))
  const lines = [`${f.length ? `符合「${f.join('、')}」的${noun[0]}共` : `目前${noun[0]}共有`} **${r.total}** ${noun[1]}。`]
  if (r.total > 0) {
    if (entity === 'experiments') {
      if (r.byResultStatus?.length) lines.push(`- 依結果狀態：${bucketText(r.byResultStatus, { ...STATUS_LABEL, NONE: '尚無結果' })}`)
      if (r.byCategory?.length) lines.push(`- 依類別：${bucketText(r.byCategory)}`)
      if (r.byClient?.length) lines.push(`- 客戶前 ${r.byClient.length} 名：${bucketText(r.byClient)}`)
    } else if (entity === 'formulas') {
      if (r.byProductType?.length) lines.push(`- 依產品類型：${bucketText(r.byProductType)}`)
      if (r.byStatus?.length) lines.push(`- 依狀態：${bucketText(r.byStatus, FORMULA_STATUS)}`)
    } else {
      if (r.byStatus?.length) lines.push(`- 依狀態：${bucketText(r.byStatus)}`)
      if (r.bySampleType?.length) lines.push(`- 依樣品類型：${bucketText(r.bySampleType)}`)
    }
  }
  return lines.join('\n')
}

function formatFormulas(rows: any[]): string {
  return rows.map((r) =>
    `- **${r.code}** ${r.name}｜${r.productType ?? '未分類'}｜${FORMULA_STATUS[r.status] ?? r.status ?? '—'}｜${r.ingredientCount} 項成分`
  ).join('\n')
}

export async function tryFastAnswer(opts: {
  question: string
  history?: unknown[]
  specs: ToolSpec[]
}): Promise<FastAnswer | null> {
  const q = opts.question.trim()
  // 多輪對話可能有代名詞，交給模型；太長的問題也不是單純查詢
  if (opts.history?.length || q.length > 60 || COMPLEX.test(q)) return null

  const spec = (name: string) => opts.specs.find((s) => s.name === name)
  const run = async (name: string, input: Record<string, unknown>) => {
    const s = spec(name)
    if (!s) return null
    const parsed = s.inputSchema.safeParse(input)
    if (!parsed.success) return null
    try { return await s.run(parsed.data) } catch { return null }
  }

  // 1) 固定句型：庫存不足、成本排行（結構化數字，本來就有程式模板）
  if (/^(目前)?(哪些)?原料庫存不足[？?。]?$/.test(q)) {
    const input = { scope: 'lowStock' }
    const raw = await run('check_inventory', input)
    const text = raw == null ? null : formatTemplateAnswer('check_inventory', raw, input)
    return text ? { answer: text, toolCalls: [{ name: 'check_inventory', input }] } : null
  }
  if (/^(哪些配方的每公斤成本最高|配方成本排行)[？?。]?$/.test(q)) {
    const input = { order: 'desc', limit: 10 }
    const raw = await run('rank_formula_cost', input)
    const text = raw == null ? null : formatTemplateAnswer('rank_formula_cost', raw, input)
    return text ? { answer: text, toolCalls: [{ name: 'rank_formula_cost', input }] } : null
  }

  // 2) 某個實驗編號 → 條件、步驟、結果
  const expMatch = q.match(EXP_CODE)
  if (expMatch && spec('search_experiments')) {
    const code = expMatch[1]
    const input = { keyword: code, limit: 5 }
    const rows = (await run('search_experiments', input)) as any[] | null
    if (!rows) return null
    const exact = rows.filter((r) => String(r.code).toLowerCase() === code.toLowerCase())
    const hit = exact.length ? exact : rows
    if (!hit.length) return { answer: `查不到實驗編號「${code}」，請確認編號是否正確。`, toolCalls: [{ name: 'search_experiments', input }] }
    // 只有查到單筆時才附上試驗組細節；多筆時工具本身也不回細節
    return { answer: formatExperiments(hit.slice(0, 3), hit.length <= 3), toolCalls: [{ name: 'search_experiments', input }] }
  }

  // 3) 某個配方代號
  const fMatch = q.match(FORMULA_CODE)
  if (fMatch && spec('search_formulas')) {
    const code = fMatch[1]
    const input = { keyword: code, limit: 5 }
    const rows = (await run('search_formulas', input)) as any[] | null
    if (!rows) return null
    if (!rows.length) return { answer: `查不到配方代號「${code}」。`, toolCalls: [{ name: 'search_formulas', input }] }
    return { answer: `找到 ${rows.length} 筆配方：\n${formatFormulas(rows)}`, toolCalls: [{ name: 'search_formulas', input }] }
  }

  // 3.5) 數量問題：「有幾筆實驗」「失敗的實驗有幾筆」「有幾個配方」「有幾件樣品」
  if (COUNT_WORDS.test(q)) {
    const entity = /實驗/.test(q) ? 'experiments' : /配方/.test(q) ? 'formulas' : /樣品/.test(q) ? 'samples' : null
    if (entity) {
      const name = { experiments: 'count_experiments', formulas: 'count_formulas', samples: 'count_samples' }[entity]
      const input: Record<string, unknown> = {}
      if (entity === 'experiments') {
        if (/(尚無結果|沒有結果|未填結果)/.test(q)) input.resultStatus = 'NONE'
        else { const w = Object.keys(STATUS_WORDS).find((x) => q.includes(x)); if (w) input.resultStatus = STATUS_WORDS[w] }
      }
      if (entity === 'formulas') {
        const st: Record<string, string> = { 已發布: 'PUBLISHED', 審核中: 'REVIEWING', 草稿: 'DRAFT', 已凍結: 'FROZEN', 已停用: 'INACTIVE' }
        const w = Object.keys(st).find((x) => q.includes(x)); if (w) input.status = st[w]
      }
      const raw = await run(name, input)
      if (raw && typeof raw === 'object') return { answer: formatCount(entity, raw), toolCalls: [{ name, input }] }
      return null
    }
  }

  // 4) 依結果狀態列出實驗：「最近有哪些實驗失敗」
  if (/實驗/.test(q) && spec('search_experiments')) {
    const word = Object.keys(STATUS_WORDS).find((w) => q.includes(w))
    if (word) {
      const input = { resultStatus: STATUS_WORDS[word], limit: 5 }
      const rows = (await run('search_experiments', input)) as any[] | null
      if (!rows) return null
      if (!rows.length) return { answer: `目前沒有結果為「${STATUS_LABEL[input.resultStatus]}」的實驗。`, toolCalls: [{ name: 'search_experiments', input }] }
      return {
        answer: `最近結果為「${STATUS_LABEL[input.resultStatus]}」的實驗（最多 5 筆）：\n\n${formatExperiments(rows, false)}`,
        toolCalls: [{ name: 'search_experiments', input }],
      }
    }
  }

  // 5) 「XXX 有這個嗎」「有沒有 XXX」：同時查配方與實驗
  if (LOOKUP_WORDS.test(q)) {
    const keyword = extractKeyword(q)
    if (keyword.length < 2 || keyword.length > 20) return null
    const toolCalls: { name: string; input: unknown }[] = []
    const parts: string[] = []
    if (spec('search_formulas')) {
      const input = { keyword, limit: 5 }
      const rows = (await run('search_formulas', input)) as any[] | null
      toolCalls.push({ name: 'search_formulas', input })
      if (rows?.length) parts.push(`**配方**（${rows.length} 筆${rows.length >= 5 ? '以上' : ''}）：\n${formatFormulas(rows)}`)
    }
    if (spec('search_experiments')) {
      const input = { keyword, limit: 5 }
      const rows = (await run('search_experiments', input)) as any[] | null
      toolCalls.push({ name: 'search_experiments', input })
      if (rows?.length) parts.push(`**實驗**（${rows.length} 筆${rows.length >= 5 ? '以上' : ''}）：\n${formatExperiments(rows, false)}`)
    }
    if (!toolCalls.length) return null
    // 字面查不到不代表真的沒有：使用者可能用口語或同義詞（「寶寶用的洗衣服的東西」）。
    // 這時交給模型改寫關鍵字再查，而不是在這裡直接下「查不到」的結論。
    if (!parts.length) return null
    return { answer: `有的，關於「${keyword}」查到：\n\n${parts.join('\n\n')}`, toolCalls }
  }

  return null
}
