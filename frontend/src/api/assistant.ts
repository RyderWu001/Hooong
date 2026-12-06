import client from './client'

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface ToolCallRecord {
  name: string
  input: unknown
}

export type AssistantMode = 'local' | 'preview' | 'hybrid'
export interface RoutingInfo {
  engine: 'local' | 'preview' | 'cloud'
  reason: string
  disclosed: string[]
  payload?: unknown
}
/** 資料或回答中偵測到疑似提示注入的內容 */
export interface SecurityWarning {
  rule: string
  label: string
  source: string
  excerpt: string
  stage: 'data' | 'answer'
}
export interface AssistantReply {
  securityWarnings?: SecurityWarning[]
  routing?: RoutingInfo
  answer: string
  /** 這次回答查了哪些資料，供使用者驗證來源 */
  toolCalls: ToolCallRecord[]
  usage: { inputTokens: number; outputTokens: number }
}

export interface AssistantStatus {
  insightsAllowed?: boolean
  templateAllowed?: boolean
  draftAllowed?: boolean
  enabled: boolean
  cloudReady?: boolean
  cloudHost?: string | null
  hybridAllowed?: boolean
  generalCloudAllowed?: boolean
  tools: { name: string; description: string }[]
}

// ── 雲端 AI 第一層：通用知識與翻譯（僅管理員）─────────────────────
export type CloudCategory = 'design' | 'method' | 'regulation' | 'translate_vi' | 'translate_zh'
export interface CloudScreenReason { code: string; message: string; term?: string }
export type CloudPreview =
  | { allowed: false; reasons: CloudScreenReason[] }
  | {
    allowed: true; token: string; category: CloudCategory; categoryLabel: string; text: string
    payload: { category: string; text: string }; disclosed: string[]; cloudReady: boolean; cloudHost: string | null
  }
export interface CloudAnswer { answer: string; category: CloudCategory; categoryLabel: string; host: string }

/** 本機檢查並產生預覽；這一步不會呼叫雲端 */
export const previewCloudGeneral = (category: CloudCategory, text: string) =>
  client.post<{ data: CloudPreview }>('/assistant/cloud-general/preview', { category, text }).then(r => r.data.data)

/** 使用者確認預覽後才送出 */
export const sendCloudGeneral = (token: string) =>
  client.post<{ data: CloudAnswer }>('/assistant/cloud-general/send', { token }, { timeout: 45000 }).then(r => r.data.data)

export const getAssistantStatus = () =>
  client.get<{ success: boolean; data: AssistantStatus }>('/assistant/status')
    .then(r => r.data.data)

export const askAssistant = (question: string, history: ChatTurn[] = [], mode: AssistantMode = 'local') =>
  client.post<{ success: boolean; data: AssistantReply }>('/assistant/ask', { question, history, mode })
    .then(r => r.data.data)

/** 工具名稱 → 顯示用的中文說明 */
export const TOOL_LABEL: Record<string, string> = {
  search_formulas: '搜尋配方',
  get_formula_detail: '查看配方成分',
  search_ingredients: '搜尋原料',
  where_ingredient_used: '查詢原料用於哪些配方',
  simulate_price_change: '試算價格變動影響',
  rank_formula_cost: '配方成本排行',
  check_inventory: '查詢庫存與效期',
  search_experiments: '搜尋實驗紀錄',
}

export interface ExperimentDraftReply {
  securityWarnings?: SecurityWarning[]
  engine?: 'rules' | 'model'
  reviewRequired: boolean
  completionLevel: 'faithful' | 'common'
  token: string
  code: string
  answer: string
  missing: string[]
  templateName: string | null
  fields: { key: string; label: string; unit?: string }[]
  draft: {
    plan: { objective: string; equipment: string[]; measurements: string[]; checks: string[] }
    inferredTemplate: boolean
    title: string
    templateKey: string | null
    experimentDate: string | null
    formulaCode: string | null
    notes: string
    groups: { name: string; conditions: Record<string, string | number | string[]>; steps: string[]; repeats: number; inferred: { conditions: string[]; steps: number[]; repeats: boolean } }[]
    suggestions: string[]
  }
}
export const prepareExperimentDraft = (question: string, token?: string, completionLevel: 'faithful' | 'common' = 'common', enrich = false) =>
  client.post<{ data: ExperimentDraftReply }>('/assistant/experiment-draft', { question, token, completionLevel, enrich }).then(r => {
    const data = r.data.data
    if (!data?.draft || !Array.isArray(data.draft.groups) || !Array.isArray(data.missing) || typeof data.token !== 'string') throw new Error('無效的草稿回應')
    return data
  })
export const confirmExperimentDraft = (token: string, reviewedSuggestions = false) =>
  client.post<{ data: { id: number; code: string } }>('/assistant/experiment-draft/confirm', { token, confirmed: true, reviewedSuggestions }).then(r => {
    if (!Number.isInteger(r.data.data?.id)) throw new Error('未收到實驗建立結果')
    return r.data.data
  })

export interface TemplateDraft {
  name: string; domain: string; description: string
  fields: { key: string; label: string; type: 'text' | 'textarea' | 'number' | 'select' | 'multiselect' | 'date'; unit: string; section: string; options: string[]; placeholder: string }[]
  protocol: string[]; checks: string[]
}
export interface TemplateReply {
  draft: TemplateDraft; token: string; engine: 'rules' | 'local' | 'cloud'; target: 'rules' | 'local' | 'cloud'; reason: string
  disclosed: string[]; cloudSummary: { topic: string; goals: string[] } | null
  securityWarnings?: SecurityWarning[]
}
export const prepareTemplateDraft = (question: string, signal: AbortSignal) => client.post<{ data: TemplateReply }>('/assistant/template-draft', { question }, { signal, timeout: 30000 }).then(r => r.data.data)
export const enrichTemplateDraft = (token: string, signal: AbortSignal) => client.post<{ data: TemplateReply }>('/assistant/template-draft/enrich', { token }, { signal, timeout: 25000 }).then(r => r.data.data)
export const saveTemplateDraft = (token: string, draft: TemplateDraft) => client.post<{ data: { id: number; name: string } }>('/assistant/template-draft/confirm', { token, draft, reviewed: true, confirmed: true }, { timeout: 20000 }).then(r => r.data.data)

export const supplementTemplateDraft = (token: string, draft: TemplateDraft) => client.post<{ data: TemplateReply }>('/assistant/template-draft/supplement', { token, draft }, { timeout: 10000 }).then(r => r.data.data)

export interface InsightExperiment { id: number; code: string; date: string; templateName: string | null; hasResult: boolean }
export interface InsightGroup { id: number; name: string; conditions: Record<string, unknown>; steps: string[] }
export interface HistoryMatch {
  id: number; code: string; date: string; score: number; reasons: string[]; differences: string[]; suggestions: string[]
  templateName: string | null; formulaName: string | null; purpose: string
  fields: { key: string; label: string; unit?: string }[]; groups: InsightGroup[]
  result: { status: string; description: string; reflection: string; improvement: string; measurements: Record<string, number> } | null
}
export interface ResultAnalysis {
  groupComparisons: { field: string; templateName: string; varies: boolean; values: { code: string; group: string; value: unknown }[] }[]
  experiments: { id: number; code: string; date: string; templateName: string | null; groups: InsightGroup[]; resultDescription: string; status: string | null }[]
  metrics: { dimension: string; points: { experimentId: number; code: string; date: string; value: number | null }[]; stats: { n: number; min: number; max: number; mean: number; sampleSd: number | null; dateChange: number | null; outliers: string[] } | null }[]
  warnings: string[]; summary: string; engine: 'rules' | 'local'; modelNotice?: string
  securityWarnings?: SecurityWarning[]
}
export const getInsightExperiments = () => client.get<{ data: InsightExperiment[] }>('/assistant/insight-experiments').then(r => r.data.data)
export const findHistoryExperiments = (question: string, referenceId?: number) => client.post<{ data: { matches: HistoryMatch[]; searched: number; capped: boolean; notice: string } }>('/assistant/history-search', { question, referenceId }).then(r => r.data.data)
export const analyzeExperimentResults = (experimentIds: number[], comparable: boolean, explain: boolean) => client.post<{ data: ResultAnalysis }>('/assistant/result-analysis', { experimentIds, comparable, explain }, { timeout: 25000 }).then(r => r.data.data)
