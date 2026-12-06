import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_LOCAL_MODEL, EXPECTED_MODEL_DIGEST, checkLocalModel, localModel } from '../lib/aiModel'

const tags = (models: { name: string; digest: string }[]) =>
  (async () => ({ ok: true, status: 200, json: async () => ({ models }) })) as unknown as typeof fetch

describe('本機模型統一設定', () => {
  let warn: ReturnType<typeof vi.spyOn>
  let log: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    vi.unstubAllEnvs()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    log = vi.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

  it('預設是團隊約定的 qwen2.5:7b-instruct；OLLAMA_MODEL 可覆寫', () => {
    expect(DEFAULT_LOCAL_MODEL).toBe('qwen2.5:7b-instruct')
    vi.stubEnv('OLLAMA_MODEL', '')
    expect(localModel()).toBe('qwen2.5:7b-instruct')
    vi.stubEnv('OLLAMA_MODEL', 'qwen3:8b')
    expect(localModel()).toBe('qwen3:8b')
  })

  it('版本一致時只記錄模型與指紋，不警告', async () => {
    await checkLocalModel(tags([{ name: DEFAULT_LOCAL_MODEL, digest: EXPECTED_MODEL_DIGEST }]))
    expect(warn).not.toHaveBeenCalled()
    expect(log.mock.calls[0][0]).toContain(EXPECTED_MODEL_DIGEST.slice(0, 12))
  })

  it('本機沒有安裝約定的模型：警告並告知 pull 指令', async () => {
    await checkLocalModel(tags([{ name: 'qwen3:8b', digest: 'x'.repeat(64) }]))
    expect(String(warn.mock.calls[0][0])).toContain(`ollama pull ${DEFAULT_LOCAL_MODEL}`)
  })

  it('同名標籤但指紋不同：警告與組員版本不一致', async () => {
    await checkLocalModel(tags([{ name: DEFAULT_LOCAL_MODEL, digest: 'a'.repeat(64) }]))
    const msg = String(warn.mock.calls[0][0])
    expect(msg).toContain('與團隊約定的版本不同')
    expect(msg).toContain('aaaaaaaaaaaa')
  })

  it('自訂模型時只檢查是否存在，不比對指紋', async () => {
    vi.stubEnv('OLLAMA_MODEL', 'qwen3:8b')
    await checkLocalModel(tags([{ name: 'qwen3:8b', digest: 'b'.repeat(64) }]))
    expect(warn).not.toHaveBeenCalled()
  })

  it('Ollama 沒開：只警告，不丟錯', async () => {
    const down = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    await expect(checkLocalModel(down)).resolves.toBeUndefined()
    expect(String(warn.mock.calls[0][0])).toContain('無法連線本機 Ollama')
  })

  it('AI 停用或模型位址不是本機時，完全不連線', async () => {
    const spy = vi.fn()
    vi.stubEnv('AI_DISABLED', 'yes')
    await checkLocalModel(spy as unknown as typeof fetch)
    vi.stubEnv('AI_DISABLED', '')
    vi.stubEnv('OLLAMA_BASE_URL', 'https://cloud.example/v1')
    await checkLocalModel(spy as unknown as typeof fetch)
    expect(spy).not.toHaveBeenCalled()
  })
})
