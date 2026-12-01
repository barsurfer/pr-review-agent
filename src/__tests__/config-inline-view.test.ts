import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'

beforeAll(() => { process.env.ANTHROPIC_API_KEY = 'test-key' })

describe('INLINE_VIEW', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('unset, empty and threads in any case mean threads, silently', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env.INLINE_VIEW
    expect((await load({})).review.inlineView).toBe('threads')
    for (const v of ['', 'threads', 'THREADS', ' Threads ']) expect((await load({ INLINE_VIEW: v })).review.inlineView).toBe('threads')
    expect(warn).not.toHaveBeenCalled()
  })

  it('compact in any case means compact', async () => {
    for (const v of ['compact', 'COMPACT', ' Compact ']) expect((await load({ INLINE_VIEW: v })).review.inlineView).toBe('compact')
  })

  it('any other value warns once and means threads', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({ INLINE_VIEW: 'bogus' })).review.inlineView).toBe('threads')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('INLINE_VIEW=bogus')
  })
})
