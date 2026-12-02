import { describe, it, expect, afterEach, vi } from 'vitest'

const pairs = [
  { label: 'reviewer', next: 'REVIEW_MODEL', old: 'CLAUDE_MODEL', def: 'claude-haiku-4-5-20251001', read: (c: any) => c.anthropic.model },
  { label: 'judge', next: 'JUDGE_MODEL', old: 'JUDGING_MODEL', def: 'claude-sonnet-5', read: (c: any) => c.judge.model },
]

describe.each(pairs)('$label model env names', ({ next, old, def, read }) => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    // A missing dotenv file stops a developer .env (which sets CLAUDE_MODEL/JUDGING_MODEL) refilling the unset names.
    vi.stubEnv('DOTENV_CONFIG_PATH', 'D:/nonexistent/.env')
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    for (const name of [next, old]) vi.stubEnv(name, undefined)
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return read((await import('../config.js')).config)
  }

  it('new name only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await load({ [next]: 'new-model' })).toBe('new-model')
    expect(warn).not.toHaveBeenCalled()
  })

  it('old name only falls back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await load({ [old]: 'old-model' })).toBe('old-model')
    expect(warn).not.toHaveBeenCalled()
  })

  it('neither uses the default', async () => {
    expect(await load({})).toBe(def)
  })

  it('both set and different: new wins, one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await load({ [next]: 'new-model', [old]: 'old-model' })).toBe('new-model')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toBe(`${next} and ${old} are both set and differ - using ${next}`)
  })

  it('both set and equal: no warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await load({ [next]: 'same', [old]: 'same' })).toBe('same')
    expect(warn).not.toHaveBeenCalled()
  })

  it('new name empty wins over the old name', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await load({ [next]: '', [old]: 'old-model' })).toBe('')
  })
})
