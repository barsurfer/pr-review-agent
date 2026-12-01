import { describe, it, expect, vi, afterEach } from 'vitest'
import { parseReplyMode, replyModeFor, type ReplyMode, type ReplyView } from '../reply-mode.js'

const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
afterEach(() => { warn.mockClear(); vi.unstubAllEnvs() })

describe('parseReplyMode', () => {
  it.each([['on', 'on'], ['ON', 'on'], [' mention ', 'mention'], ['Off', 'off']])('%j resolves to %s', (value, mode) => {
    expect(parseReplyMode(value)).toBe(mode)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['', '   '])('%j is unset with no warning', value => {
    expect(parseReplyMode(value)).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('an unknown value warns once with a capped echo and is unset', () => {
    expect(parseReplyMode('x'.repeat(100))).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toBe(`REPLY_MODE=${'x'.repeat(64)} is not on, mention or off - using the default`)
  })
})

describe('replyModeFor', () => {
  const views: ReplyView[] = ['classic', 'threads', 'compact']
  const settings: Array<ReplyMode | undefined> = [undefined, 'on', 'mention', 'off']
  const expected = { classic: 'on', threads: 'on', compact: 'mention' } as const

  it.each(views.flatMap(v => settings.map(s => [v, s] as const)))('%s with %s', (view, configured) => {
    expect(replyModeFor(view, configured)).toBe(configured ?? expected[view])
  })
})

describe('config.ts', () => {
  const load = async () => {
    vi.resetModules()
    vi.stubEnv('DOTENV_CONFIG_PATH', 'D:/nonexistent/.env')
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key')
    return (await import('../../config.js')).config
  }

  it('REPLY_MODE unset or empty leaves reply.mode undefined', async () => {
    vi.stubEnv('REPLY_MODE', '')
    expect((await load()).reply.mode).toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })

  it('REPLY_MODE is read once, trimmed and case-insensitive', async () => {
    vi.stubEnv('REPLY_MODE', ' Mention ')
    expect((await load()).reply.mode).toBe('mention')
  })

  it('a bad REPLY_MODE warns once and stays unset', async () => {
    vi.stubEnv('REPLY_MODE', 'sometimes')
    expect((await load()).reply.mode).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
