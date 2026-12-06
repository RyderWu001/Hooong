import { useEffect, useState } from 'react'
import { Alert, Space, Spin, Tag, Typography } from 'antd'
import { Link } from 'react-router-dom'
import dayjs from 'dayjs'
import { getFormulaRiskAlerts, type FormulaRiskAlerts } from '../api/risks'
import type { RiskLevel } from '../types'

const { Text } = Typography

const LEVEL: Record<RiskLevel, { label: string; tag: string; stripe: string }> = {
  CRITICAL: { label: '嚴重', tag: 'magenta', stripe: '#c41d7f' },
  HIGH: { label: '高風險', tag: 'red', stripe: '#cf1322' },
  MEDIUM: { label: '中風險', tag: 'orange', stripe: '#d46b08' },
  LOW: { label: '低風險', tag: 'blue', stripe: '#1677ff' },
}
const STATUS_LABEL = { OPEN: '待處理', INVESTIGATING: '調查中', RESOLVED: '已解決', CLOSED: '已關閉' } as const
const ORDER: RiskLevel[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']

function Item({ level, tags, children }: { level: RiskLevel; tags: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ borderLeft: `4px solid ${LEVEL[level].stripe}`, background: 'rgba(255,255,255,.7)', borderRadius: 4, padding: '8px 12px' }}>
      <Space size={[4, 4]} wrap style={{ marginBottom: 4 }}>
        <Tag color={LEVEL[level].tag} style={{ fontWeight: 600 }}>{LEVEL[level].label}</Tag>
        {tags}
      </Space>
      <div style={{ display: 'grid', gap: 2 }}>{children}</div>
    </div>
  )
}

function Line({ label, value }: { label: string; value: string }) {
  if (!value) return null
  return <div><Text strong>{label}：</Text><Text>{value}</Text></div>
}

function Section({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  if (!count) return null
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <Text strong style={{ fontSize: 14 }}>{title}（{count}）</Text>
      {children}
    </div>
  )
}

export default function FormulaRiskAlert({ formulaId }: { formulaId?: number | null }) {
  const [data, setData] = useState<FormulaRiskAlerts | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!formulaId) { setData(null); return }
    let active = true
    setLoading(true); setFailed(false)
    getFormulaRiskAlerts(formulaId)
      .then((d) => { if (active) setData(d) })
      .catch(() => { if (active) { setData(null); setFailed(true) } })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [formulaId])

  if (!formulaId) return null
  if (loading) return <Spin size="small" tip="正在檢查配方風險…"><div style={{ height: 40 }} /></Spin>
  if (failed) return <Alert type="warning" showIcon message="無法取得此配方的風險資訊，請到風險管理頁面確認。" />
  if (!data) return null

  const { formulaRisks, ingredientRisks, openEvents } = data
  const total = formulaRisks.length + ingredientRisks.length + openEvents.length
  if (!total) {
    return <Alert type="success" showIcon message={`${data.formula.code} 目前沒有風險紀錄或未結案的異常事件`} />
  }

  const levels = [...formulaRisks.map((r) => r.riskLevel), ...ingredientRisks.map((r) => r.riskLevel), ...openEvents.map((e) => e.severity)]
  const top = ORDER.find((l) => levels.includes(l)) ?? 'LOW'
  const counts = ORDER.map((l) => ({ l, n: levels.filter((x) => x === l).length })).filter((c) => c.n)

  return (
    <Alert
      type={top === 'CRITICAL' || top === 'HIGH' ? 'error' : top === 'MEDIUM' ? 'warning' : 'info'}
      showIcon
      message={
        <Space size={[6, 4]} wrap>
          <Text strong>使用 {data.formula.code} {data.formula.name} 前，有 {total} 項事項需要注意</Text>
          {counts.map((c) => <Tag key={c.l} color={LEVEL[c.l].tag}>{LEVEL[c.l].label} {c.n}</Tag>)}
        </Space>
      }
      description={
        <div style={{ display: 'grid', gap: 14, marginTop: 6 }}>
          <Section title="配方本身的風險" count={formulaRisks.length}>
            {formulaRisks.map((r) => (
              <Item key={`f${r.id}`} level={r.riskLevel} tags={<Tag>{r.riskType}</Tag>}>
                <Line label="可能發生的問題" value={r.description} />
                <Line label="建議處理方式" value={r.mitigation} />
                <Text type="secondary" style={{ fontSize: 12 }}>下次複審：{dayjs(r.nextReviewAt).format('YYYY-MM-DD')}</Text>
              </Item>
            ))}
          </Section>

          <Section title="配方使用的原料風險" count={ingredientRisks.length}>
            {ingredientRisks.map((r) => (
              <Item key={`i${r.id}`} level={r.riskLevel} tags={<><Tag>{r.riskType}</Tag><Text strong>{r.ingredientName}</Text></>}>
                <Line label="危害說明" value={r.hazardDescription} />
                <Line label="安全操作" value={r.safeHandling} />
                <Line label="儲存條件" value={r.storageRequirements} />
              </Item>
            ))}
          </Section>

          <Section title="尚未結案的異常事件" count={openEvents.length}>
            {openEvents.map((e) => (
              <Item key={`e${e.id}`} level={e.severity} tags={<>
                <Tag color={e.status === 'OPEN' ? 'red' : 'gold'}>{STATUS_LABEL[e.status]}</Tag>
                <Text strong>{e.eventCode} {e.title}</Text>
              </>}>
                <Line label="事件說明" value={e.description} />
                <Text type="secondary" style={{ fontSize: 12 }}>
                  發生日期：{dayjs(e.occurredAt).format('YYYY-MM-DD')}{e.relatedIngredientName ? `　相關原料：${e.relatedIngredientName}` : ''}
                </Text>
              </Item>
            ))}
          </Section>

          <Text type="secondary">此提醒不會阻擋建立實驗，請確認後再繼續。詳細內容可到<Link to="/risks">風險管理</Link>查看。</Text>
        </div>
      }
    />
  )
}
