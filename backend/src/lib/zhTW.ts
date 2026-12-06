// opencc-js 沒有附型別宣告
// eslint-disable-next-line @typescript-eslint/no-require-imports
const OpenCC = require('opencc-js') as { Converter: (o: { from: string; to: string }) => (s: string) => string }

const convert = OpenCC.Converter({ from: 'cn', to: 'tw' })

/**
 * 本機 Qwen 模型偶爾會混入簡體字，只靠提示詞無法完全避免；回答送出前逐字轉為臺灣繁體。
 * 只做字形轉換、不換用語，避免改動專有名詞；已是繁體的文字不受影響。
 */
export function toTraditional(text: string): string {
  return convert(text)
}
