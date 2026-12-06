import { useState } from 'react'
import { Alert, Button, Card, Checkbox, Input, Select, Space, Tag, Typography } from 'antd'
import { CloudOutlined, SafetyCertificateOutlined } from '@ant-design/icons'
import {
  previewCloudGeneral, sendCloudGeneral,
  type AssistantStatus, type CloudAnswer, type CloudCategory, type CloudPreview,
} from '../../api/assistant'

const { Text, Paragraph } = Typography

const CATEGORIES: { value: CloudCategory; label: string; max: number; placeholder: string }[] = [
  { value: 'design', label: '通用實驗設計建議', max: 60, placeholder: '例如：洗髮精黏度與泡沫穩定性的比較實驗' },
  { value: 'method', label: '檢驗方法與流程說明', max: 60, placeholder: '例如：活性染料的色牢度測試方法' },
  { value: 'regulation', label: '法規與名詞解釋', max: 60, placeholder: '例如：ZDHC MRSL 是什麼' },
  { value: 'translate_vi', label: '翻譯成越南文', max: 120, placeholder: '貼上要翻譯的短文字，例如：請填寫試驗條件' },
  { value: 'translate_zh', label: '翻譯成繁體中文', max: 120, placeholder: '貼上越南文短文字' },
]

const errorText = (e: unknown) =>
  (e as { response?: { data?: { error?: { message?: string } } } })?.response?.data?.error?.message || '操作失敗，請稍後再試'

/**
 * 雲端 AI 第一層：與公司資料無關的通用知識與翻譯（僅管理員）。
 * 流程：輸入短文字 → 本機檢查並預覽 → 確認送出。檢查只能比對資料庫裡已有的名稱與固定樣式，
 * 所以畫面上必須明確提醒使用者：自己現打的新機密抓不到。
 */
export default function CloudGeneralPanel({ status }: { status: AssistantStatus | null }) {
  const [category, setCategory] = useState<CloudCategory>('design')
  const [text, setText] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [checking, setChecking] = useState(false)
  const [sending, setSending] = useState(false)
  const [preview, setPreview] = useState<CloudPreview | null>(null)
  const [answer, setAnswer] = useState<CloudAnswer | null>(null)
  const [error, setError] = useState('')

  const meta = CATEGORIES.find(c => c.value === category)!
  const resetResult = () => { setPreview(null); setAnswer(null); setError('') }

  const check = async () => {
    resetResult(); setChecking(true)
    try { setPreview(await previewCloudGeneral(category, text)) }
    catch (e) { setError(errorText(e)) }
    finally { setChecking(false) }
  }

  const confirmSend = async () => {
    if (!preview || !preview.allowed) return
    setError(''); setSending(true)
    try { setAnswer(await sendCloudGeneral(preview.token)); setPreview(null) }
    catch (e) { setError(errorText(e)) }
    finally { setSending(false) }
  }

  const cloudReady = !!status?.cloudReady

  return (
    <div style={{ overflow: 'auto', padding: 20 }}>
      <Paragraph>
        向雲端 AI 詢問<b>通用</b>的知識或翻譯短文字。這不是查你公司的資料；沒有按「確認送出」之前，任何內容都不會離開本機。
      </Paragraph>

      <Alert
        type="warning" showIcon style={{ marginBottom: 12 }}
        message="送出前請注意：本機檢查有它的極限"
        description={
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            <li>系統只能比對<b>資料庫裡已經有</b>的配方、原料、客戶、供應商名稱與代號，以及百分比、用量、比例、長數字、聯絡方式等固定樣式。</li>
            <li><b>你自己現打的新配方想法、客戶或專案名稱、製程細節、未公開的研究方向，系統抓不到</b>；確認送出後，內容就會離開本機、送到雲端服務。</li>
            <li>請只輸入通用名詞或一般性問題，不要輸入任何你不想讓外部知道的內容。</li>
            <li>回答是雲端 AI 產生的通用資訊，不是驗證過的標準，請自行核對；每次送出都會留下稽核紀錄。</li>
          </ul>
        }
      />
      {!cloudReady && (
        <Alert type="info" showIcon style={{ marginBottom: 12 }}
          message="雲端 AI 目前未啟用：只能做本機檢查與預覽，無法送出。" />
      )}

      <Space direction="vertical" style={{ width: '100%' }} size={10}>
        <Space wrap>
          <Text>類別</Text>
          <Select aria-label="雲端 AI 類別" value={category} style={{ width: 210 }} disabled={checking || sending}
            onChange={v => { setCategory(v); resetResult() }}
            options={CATEGORIES.map(c => ({ value: c.value, label: c.label }))} />
          <Tag color="purple">最多 {meta.max} 字</Tag>
        </Space>
        <Input.TextArea
          aria-label="雲端 AI 輸入" rows={3} maxLength={meta.max} showCount value={text}
          placeholder={meta.placeholder} disabled={checking || sending}
          onChange={e => { setText(e.target.value); resetResult() }}
        />
        <Checkbox checked={acknowledged} disabled={checking || sending} onChange={e => setAcknowledged(e.target.checked)}>
          我已確認輸入的內容不含機密或不想外洩的資訊
        </Checkbox>
        <Button type="primary" icon={<SafetyCertificateOutlined />} loading={checking}
          disabled={!text.trim() || !acknowledged || sending} onClick={check}>
          本機檢查並預覽
        </Button>
      </Space>

      {error && <Alert type="error" showIcon message={error} style={{ marginTop: 12 }} />}

      {preview && !preview.allowed && (
        <Alert
          type="error" showIcon style={{ marginTop: 12 }}
          message="沒有通過本機檢查，內容不會送出"
          description={<ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{preview.reasons.map((r, i) => <li key={i}>{r.message}</li>)}</ul>}
        />
      )}

      {preview && preview.allowed && (
        <Card size="small" style={{ marginTop: 12 }} title={<Space><CloudOutlined />即將送出的完整內容（尚未送出）</Space>}>
          <Paragraph type="secondary" style={{ marginBottom: 8 }}>
            {preview.cloudReady ? <>確認後會送往 <b>{preview.cloudHost}</b>。</> : '雲端未啟用，只能預覽。'}
            送出的就是下面這份，不含你的帳號、公司名稱或其他系統資料。
          </Paragraph>
          <pre style={{ background: '#f5f5f5', padding: 10, borderRadius: 6, whiteSpace: 'pre-wrap', margin: 0 }}>
            {JSON.stringify(preview.payload, null, 2)}
          </pre>
          <Space style={{ marginTop: 10 }}>
            <Button type="primary" danger loading={sending} disabled={!preview.cloudReady} onClick={confirmSend}>確認送出</Button>
            <Button disabled={sending} onClick={resetResult}>取消，回去修改</Button>
          </Space>
        </Card>
      )}

      {answer && (
        <Card size="small" style={{ marginTop: 12 }}
          title={<Space><Tag color="purple">雲端 AI・通用資訊</Tag><Text type="secondary">{answer.categoryLabel}</Text></Space>}>
          <Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 8 }}>{answer.answer}</Paragraph>
          <Text type="secondary" style={{ fontSize: 12 }}>
            由 {answer.host} 的雲端 AI 產生，不是驗證過的標準或法律意見，請自行核對；這次送出已寫入稽核紀錄。
          </Text>
        </Card>
      )}
    </div>
  )
}
