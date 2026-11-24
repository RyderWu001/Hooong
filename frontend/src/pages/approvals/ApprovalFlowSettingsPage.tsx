import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Input, Popconfirm, Select, Space, Spin, Table, Tag, Typography, message } from 'antd'
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, PlusOutlined, ReloadOutlined, SaveOutlined } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { getApprovalChains, resetApprovalChain, saveApprovalChain, type ApprovalChainsData } from '../../api/approvalChains'
import { useApprovalChainStore } from '../../stores/approvalChainStore'

const { Text, Title } = Typography

const MAX_SLOTS = 10
const MAX_NAME = 20

const FORM_LABEL_KEYS: Record<string, string> = {
  SampleSubmission: 'menu.sampleSubmissions',
  ChemicalEvaluation: 'menu.chemicalEvaluations',
  ChemicalRequest: 'menu.chemicalRequests',
  QcReport: 'formType.qcReport',
  FormulaChange: 'menu.formulaChanges',
  MassProduction: 'menu.massProductionApprovals',
}

const ROLE_OPTIONS = [
  { value: 'LAB_STAFF', label: '實驗室人員' },
  { value: 'MANAGER', label: '經理' },
  { value: 'ADMIN', label: '管理員' },
]
const ROLE_LABEL: Record<string, string> = Object.fromEntries(ROLE_OPTIONS.map(o => [o.value, o.label]))

interface Row { key: number; name: string; roles: string[] }

let keySeq = 0
const toRows = (slots: { name: string; roles: string[] }[]): Row[] => slots.map(s => ({ key: ++keySeq, name: s.name, roles: [...s.roles] }))
const sameRows = (a: Row[], b: Row[]) => a.length === b.length && a.every((r, i) => r.name === b[i].name && [...r.roles].sort().join() === [...b[i].roles].sort().join())

/** 後端回傳的錯誤訊息（409 受保護、424 尚未建表、400 格式錯誤…） */
function errorMessage(e: unknown): string {
  const err = (e as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message
  return err ?? '儲存失敗，請稍後再試'
}

export default function ApprovalFlowSettingsPage() {
  const { t } = useTranslation()
  const reloadSharedChains = useApprovalChainStore(s => s.load)
  const [data, setData] = useState<ApprovalChainsData | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [formType, setFormType] = useState<string>('SampleSubmission')
  const [rows, setRows] = useState<Row[]>([])
  const [original, setOriginal] = useState<Row[]>([])

  const load = useCallback(async (keepType?: string) => {
    setLoading(true)
    try {
      const d = await getApprovalChains()
      setData(d)
      const ft = keepType ?? formType
      const r = toRows(d.chains[ft] ?? [])
      setRows(r); setOriginal(toRows(d.chains[ft] ?? []))
    } catch {
      message.error('讀取簽核流程失敗')
    } finally {
      setLoading(false)
    }
  }, [formType])

  useEffect(() => { load() }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const switchType = (ft: string) => {
    if (dirty && !window.confirm('目前的修改還沒有儲存，確定要離開嗎？')) return
    setFormType(ft)
    const slots = data?.chains[ft] ?? []
    setRows(toRows(slots)); setOriginal(toRows(slots))
  }

  const signatureCount = data?.signatureCounts[formType] ?? 0
  const protectedCount = signatureCount > 0 ? original.length : 0   // 前幾列是既有關卡，受保護
  const dirty = useMemo(() => !sameRows(rows, original), [rows, original])
  const isCustom = data?.custom.includes(formType) ?? false

  const update = (i: number, patch: Partial<Row>) => setRows(rs => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)))
  const move = (i: number, d: -1 | 1) => setRows(rs => {
    const j = i + d
    if (j < 0 || j >= rs.length) return rs
    const next = [...rs]; [next[i], next[j]] = [next[j], next[i]]
    return next
  })
  const remove = (i: number) => setRows(rs => rs.filter((_, k) => k !== i))
  const add = () => setRows(rs => [...rs, { key: ++keySeq, name: '', roles: ['MANAGER'] }])

  const problem = (): string | null => {
    const names = new Set<string>()
    for (const [i, r] of rows.entries()) {
      const n = r.name.trim()
      if (!n) return `第 ${i + 1} 個關卡缺少名稱`
      if (n.length > MAX_NAME) return `第 ${i + 1} 個關卡名稱不可超過 ${MAX_NAME} 個字`
      if (names.has(n)) return `關卡名稱「${n}」重複`
      names.add(n)
      if (r.roles.length === 0) return `第 ${i + 1} 個關卡至少要指定一個可簽核的角色`
    }
    return rows.length === 0 ? '至少要有一個關卡' : null
  }

  const save = async () => {
    const p = problem()
    if (p) { message.warning(p); return }
    setSaving(true)
    try {
      await saveApprovalChain(formType, rows.map(r => ({ name: r.name.trim(), roles: r.roles })))
      message.success('簽核流程已儲存')
      await load(formType)
      await reloadSharedChains(true)
    } catch (e) {
      message.error(errorMessage(e), 6)
    } finally {
      setSaving(false)
    }
  }

  const reset = async () => {
    setSaving(true)
    try {
      await resetApprovalChain(formType)
      message.success('已還原為預設流程')
      await load(formType)
      await reloadSharedChains(true)
    } catch (e) {
      message.error(errorMessage(e), 6)
    } finally {
      setSaving(false)
    }
  }

  const appended = signatureCount > 0 && rows.length > original.length

  return (
    <div>
      <Title level={4} style={{ marginBottom: 4 }}>簽核流程設定</Title>
      <Text type="secondary">
        設定每一種表單要經過哪些關卡、每一關由哪些角色簽核。管理員一律可以代簽各關。儲存後，新的簽核動作立即依新流程進行。
      </Text>

      <Card style={{ marginTop: 16 }} loading={loading && !data}>
        <Space wrap style={{ marginBottom: 12 }}>
          {Object.keys(FORM_LABEL_KEYS).map(ft => (
            <Button key={ft} type={ft === formType ? 'primary' : 'default'} onClick={() => switchType(ft)}>
              {t(FORM_LABEL_KEYS[ft])}
              {data?.custom.includes(ft) && <Tag color="gold" style={{ marginLeft: 6, marginInlineEnd: 0 }}>已自訂</Tag>}
            </Button>
          ))}
        </Space>

        {signatureCount > 0 && (
          <Alert
            type="info" showIcon style={{ marginBottom: 12 }}
            message={`這類表單已有 ${signatureCount} 筆簽核紀錄`}
            description="為了讓既有的簽核紀錄不會對不上關卡：既有的關卡只能調整「可簽核的角色」，不能改名、刪除或調整順序；可以在最後面新增關卡。"
          />
        )}
        {appended && (
          <Alert
            type="warning" showIcon style={{ marginBottom: 12 }}
            message="新增關卡會影響已完成簽核的表單"
            description="這類表單原本已經簽完所有關卡的紀錄，會因為多出的關卡回到「待簽核」狀態，需要新關卡的人補簽。"
          />
        )}

        <Spin spinning={loading || saving}>
          <Table<Row>
            rowKey="key" pagination={false} size="middle" dataSource={rows}
            locale={{ emptyText: '尚無關卡，請按「新增關卡」' }}
            columns={[
              { title: '順序', width: 70, render: (_v, _r, i) => <Tag color="blue">{i + 1}</Tag> },
              {
                title: '關卡名稱', width: 240,
                render: (_v, r, i) => (
                  <Input
                    value={r.name} maxLength={MAX_NAME} placeholder="例如：技術主管"
                    disabled={i < protectedCount}
                    onChange={e => update(i, { name: e.target.value })}
                  />
                ),
              },
              {
                title: '可簽核的角色',
                render: (_v, r, i) => (
                  <Select
                    mode="multiple" style={{ minWidth: 260 }} options={ROLE_OPTIONS} value={r.roles}
                    placeholder="選擇角色" onChange={v => update(i, { roles: v })}
                  />
                ),
              },
              {
                title: '操作', width: 150,
                render: (_v, _r, i) => {
                  const locked = i < protectedCount
                  return (
                    <Space>
                      <Button size="small" icon={<ArrowUpOutlined />} disabled={locked || i === 0 || i - 1 < protectedCount} onClick={() => move(i, -1)} />
                      <Button size="small" icon={<ArrowDownOutlined />} disabled={locked || i === rows.length - 1} onClick={() => move(i, 1)} />
                      <Button size="small" danger icon={<DeleteOutlined />} disabled={locked} onClick={() => remove(i)} />
                    </Space>
                  )
                },
              },
            ]}
          />
        </Spin>

        <div style={{ marginTop: 12 }}>
          <Text type="secondary">預覽：</Text>{' '}
          {rows.length === 0 ? <Text type="secondary">（沒有關卡）</Text> : rows.map((r, i) => (
            <span key={r.key}>
              {i > 0 && <Text type="secondary"> → </Text>}
              <Tag>{r.name.trim() || '（未命名）'}</Tag>
              <Text type="secondary" style={{ fontSize: 12 }}>{r.roles.map(x => ROLE_LABEL[x]).join('／')}</Text>
            </span>
          ))}
        </div>

        <Space style={{ marginTop: 16 }} wrap>
          <Button icon={<PlusOutlined />} disabled={rows.length >= MAX_SLOTS} onClick={add}>新增關卡</Button>
          <Button type="primary" icon={<SaveOutlined />} disabled={!dirty} loading={saving} onClick={save}>儲存</Button>
          <Button icon={<ReloadOutlined />} disabled={!dirty} onClick={() => setRows(toRows(original))}>放棄修改</Button>
          <Popconfirm title="還原成預設流程？" description="這會移除這類表單的自訂關卡。" okText="還原" cancelText="取消" onConfirm={reset} disabled={!isCustom}>
            <Button danger disabled={!isCustom}>還原預設</Button>
          </Popconfirm>
          <Text type="secondary" style={{ fontSize: 12 }}>最多 {MAX_SLOTS} 個關卡，名稱不可重複。</Text>
        </Space>
      </Card>
    </div>
  )
}
