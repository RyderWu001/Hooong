import { Alert, Typography } from 'antd'
import type { SecurityWarning } from '../api/assistant'

const { Text } = Typography

/**
 * AI 讀到的資料（或產生的回答）含有疑似「提示注入」的句子時，提醒使用者人工確認。
 * 偵測是規則比對，抓得到常見句型但不保證完整，沒有警示不代表資料一定安全。
 * 用字刻意避開「指令、注入」等術語，讓一般使用者一看就知道要做什麼。
 */
export default function InjectionWarning({ warnings }: { warnings?: SecurityWarning[] }) {
  if (!warnings || warnings.length === 0) return null
  const answerStage = warnings.some(w => w.stage === 'answer')
  return (
    <Alert
      type="warning" showIcon style={{ marginTop: 8 }}
      message={answerStage ? '這次的回答可能不準確，請自行確認' : '有資料的內容需要確認'}
      description={
        <div>
          <div style={{ marginBottom: 8 }}>
            {answerStage
              ? 'AI 的回答可能被資料裡的一段文字影響了，請不要直接採用，先到下面這筆資料核對。'
              : '下面這筆資料裡有一段文字，看起來像是在指揮 AI 怎麼回答。AI 不會照做，回答仍以實際資料為準；但建議點進這筆資料看看，確認是不是誤植或被改過。'}
          </div>
          {warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 12, marginBottom: 6 }}>
              <div>📄 <Text strong>{w.source}</Text></div>
              <div>原因：{w.label}</div>
              <div><Text type="secondary">那段文字：「{w.excerpt}」</Text></div>
            </div>
          ))}
        </div>
      }
    />
  )
}
