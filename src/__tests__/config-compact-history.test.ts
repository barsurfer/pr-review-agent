import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'

beforeAll(() => { process.env.ANTHROPIC_API_KEY = 'test-key' })

describe('COMPACT_HISTORY', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('is footer when unset, empty or footer, without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env.COMPACT_HISTORY
    expect((await load({})).review.compactHistory).toBe('footer')
    for (const v of ['', 'footer']) expect((await load({ COMPACT_HISTORY: v })).review.compactHistory).toBe('footer')
    expect(warn).not.toHaveBeenCalled()
  })

  it('is events for events, ignoring case and whitespace', async () => {
    expect((await load({ COMPACT_HISTORY: ' Events ' })).review.compactHistory).toBe('events')
  })

  it('any other value warns once and means footer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({ COMPACT_HISTORY: 'junk' })).review.compactHistory).toBe('footer')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('COMPACT_HISTORY=junk')
  })
})
