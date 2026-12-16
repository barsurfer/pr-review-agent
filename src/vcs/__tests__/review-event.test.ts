import { describe, it, expect } from 'vitest'
import { azureEventText, bitbucketEventText, parseEventText, sameEvent } from '../review-event.js'

const HEAD = '2ac9ee1' + 'a'.repeat(33)
const ev = (over: Record<string, unknown> = {}) => ({ n: 4, head: HEAD, parts: '1 new · 1 ignored by developers · 6 open', summary: { rootId: '9:1', url: 'https://dev.azure.com/o/p/_git/r/pullrequest/7?discussionId=9' }, ...over })
const BB_URL = `https://bitbucket.org/ws/repo/commits/${HEAD}`

describe('event text', () => {
  it('builds the Bitbucket line with a short commit link', () => {
    expect(bitbucketEventText(ev(), BB_URL)).toBe(`**AI review 4** · [2ac9ee1](${BB_URL}) · 1 new · 1 ignored by developers · 6 open`)
  })

  it('builds the Azure line with the details link', () => {
    expect(azureEventText(ev())).toBe('AI review 4 · 2ac9ee1 · 1 new · 1 ignored by developers · 6 open · details: https://dev.azure.com/o/p/_git/r/pullrequest/7?discussionId=9')
  })

  it('drops the details part rather than cutting the url when over the cap, and the line still parses', () => {
    const text = azureEventText(ev({ summary: { rootId: '9:1', url: 'https://x/' + 'u'.repeat(1100) } }))
    expect(text).toBe('AI review 4 · 2ac9ee1 · 1 new · 1 ignored by developers · 6 open')
    expect(parseEventText(text)).toEqual({ n: 4, c7: '2ac9ee1' })
  })
})

describe('parseEventText', () => {
  it('accepts both forms', () => {
    expect(parseEventText(bitbucketEventText(ev(), BB_URL))).toEqual({ n: 4, c7: '2ac9ee1' })
    expect(parseEventText(azureEventText(ev()))).toEqual({ n: 4, c7: '2ac9ee1' })
    expect(parseEventText('**AI review 12** · 2ac9ee1 · no new findings\n')).toEqual({ n: 12, c7: '2ac9ee1' })
  })

  it.each([
    ['multi-line', 'AI review 4 · 2ac9ee1 · parts\nmore'],
    ['an answer body', 'Yes, that is fine.\n\n*Answer on summary | F1 | opened at aaaaaaaaaaaa*'],
    ['a root marker', '*Finding F1 | opened at aaaaaaaaaaaa*'],
    ['a state line', '*inline-state v2 n=4 c=2ac9ee1*'],
    ['uppercase hex', 'AI review 4 · 2AC9EE1 · parts'],
    ['review zero', 'AI review 0 · 0000000 · probe'],
    ['no parts', 'AI review 4 · 2ac9ee1 · '],
  ])('rejects %s', (_n, body) => {
    expect(parseEventText(body)).toBeNull()
  })
})

describe('sameEvent', () => {
  it('needs the same n and the same commit', () => {
    const p = { n: 4, c7: '2ac9ee1' }
    expect(sameEvent(p, ev())).toBe(true)
    expect(sameEvent(p, ev({ n: 5 }))).toBe(false)
    expect(sameEvent(p, ev({ head: 'bbbbbbb' + 'a'.repeat(33) }))).toBe(false)
    expect(sameEvent(null, ev())).toBe(false)
  })
})
