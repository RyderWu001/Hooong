import { Alert, Typography } from 'antd'
import type { SecurityWarning } from '../api/assistant'

const { Text } = Typography

/**
 * AI 讀到的資料（或產生的回答）含有疑似「提示注入」的句子時，提醒使用者人工確認。
 * 偵測是規則比對，抓得到常見句型但不保證完整，沒有警示不代表資料一定安全。
 */
export default function InjectionWarning({ warnings }: { warnings?: SecurityWarning[] }) {
  if (!warnings || warnings.length === 0) return null
  const answerStage = warnings.some(w => w.stage === 'answer')
  return (
    <Alert
      type="warning" showIcon style={{ marginTop: 8 }}
      message={answerStage ? '這次回答可能受資料中的指令影響，請人工確認' : '查到的資料含有疑似指令的內容，請人工確認'}
      description={
        <div>
          {warnings.map((w, i) => (
            <div key={i} style={{ fontSize: 12, marginBottom: 4 }}>
              <Text strong>{w.source}</Text>：{w.label}
              <div><Text type="secondary" code>{w.excerpt}</Text></div>
            </div>
          ))}
          <Text type="secondary" style={{ fontSize: 12 }}>
            交給 AI 處理時，已告知它把這些內容當成普通文字；仍建議到上述資料確認內容是否正常。
          </Text>
        </div>
      }
    />
  )
}
