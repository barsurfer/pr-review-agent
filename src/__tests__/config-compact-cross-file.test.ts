import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'

beforeAll(() => { process.env.ANTHROPIC_API_KEY = 'test-key' })

describe('COMPACT_CROSS_FILE_FIXES', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('is off when unset, empty or false, without a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env.COMPACT_CROSS_FILE_FIXES
    expect((await load({})).review.compactCrossFileFixes).toBe(false)
    for (const v of ['', 'false']) expect((await load({ COMPACT_CROSS_FILE_FIXES: v })).review.compactCrossFileFixes).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('is on for true, with surrounding whitespace ignored', async () => {
    for (const v of ['true', ' true ']) expect((await load({ COMPACT_CROSS_FILE_FIXES: v })).review.compactCrossFileFixes).toBe(true)
  })

  it('any other value warns once and stays off', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({ COMPACT_CROSS_FILE_FIXES: 'yes' })).review.compactCrossFileFixes).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('COMPACT_CROSS_FILE_FIXES=yes')
  })
})
