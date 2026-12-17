import { describe, it, expect } from 'vitest'
import { decideDirectedElsewhere, mentionsAgent, hasMentionShapedId, maskId, mentionVerdict, mentionLine, identityLine, mentionSummaryLines, type MentionObservation } from '../mention-filter.js'

// Live PR 82: agent "HeyTech" is NNN:uuid; Fernando (a dev) is legacy 24-hex.
const AGENT_ID = '712020:1257b717-eb9e-4c24-905e-59185f811af3'
const AGENT_UUID = '1886cb80-0000-0000-0000-000000000000'
const FERNANDO = '5cf55f9a3fa1890e7f16e51f'
const AGENT_IDS = new Set([AGENT_ID, AGENT_UUID])
const AGENT_NAMES = new Set(['heytech'])

const decide = (body: string, ids = AGENT_IDS, names = AGENT_NAMES) => decideDirectedElsewhere(body, ids, names)

describe('decideDirectedElsewhere — drop rule', () => {
  it('drops a leading account_id mention of another user (the PR 82 fixture)', () => {
    const d = decide(`@{${FERNANDO}} Hey, there's no need to explicitly point out the fixes`)
    expect(d.drop).toBe(true)
    expect(d.matchedToken).toBe(FERNANDO)
  })

  it('keeps a leading mention of the agent by account_id', () => {
    expect(decide(`@{${AGENT_ID}} why is this HIGH?`).drop).toBe(false)
  })

  it('matches the agent by uuid as a secondary id', () => {
    expect(decide(`@{${AGENT_UUID}} please explain`).drop).toBe(false)
  })

  it('tolerates the @{{uuid}} double-brace echo for the agent', () => {
    expect(decide(`@{{${AGENT_UUID}}} explain`).drop).toBe(false)
  })

  it('drops a leading team/other mention with no agent id anywhere', () => {
    expect(decide(`@{557058:da3d2616-0000-4000-8000-000000000000} can you take this?`).drop).toBe(true)
  })

  it('keeps @{vm.name}-style data-binding (not id-shaped)', () => {
    expect(decide('@{vm.name} is the binding here').drop).toBe(false)
  })

  it('keeps @{vm.name} inside a code fence', () => {
    expect(decide('```xml\nandroid:text="@{vm.name}"\n```\nwhy flag this?').drop).toBe(false)
  })

  it('keeps @{vm.name} inside inline code', () => {
    expect(decide('`@{vm.name}` why?').drop).toBe(false)
  })

  it('keeps an incidental mid-sentence mention of another user', () => {
    expect(decide(`Per @{${FERNANDO}}'s suggestion we did X, why is this HIGH?`).drop).toBe(false)
  })

  it('keeps when a later token is the agent (leading other + agent later)', () => {
    expect(decide(`@{${FERNANDO}} @{${AGENT_ID}} please both look`).drop).toBe(false)
  })

  it('keeps a picker-less plain-text @agentname after a leading other mention', () => {
    expect(decide(`@{${FERNANDO}} @HeyTech please explain`).drop).toBe(false)
  })

  it('keeps everything when the agent id-set is empty', () => {
    expect(decide(`@{${FERNANDO}} anything`, new Set(), new Set()).drop).toBe(false)
  })

  it('parses both legacy 24-hex and NNN:uuid forms as id-shaped', () => {
    expect(decide(`@{${FERNANDO}} x`).drop).toBe(true)
    expect(decide(`@{712020:a48e4db6-0000-4000-8000-000000000000} x`).drop).toBe(true)
  })

  it('keeps a reply with no mention at all', () => {
    expect(decide('Fixed in d4f2b43e.').drop).toBe(false)
  })
})

describe('mentionsAgent — plain-text name needs a word boundary', () => {
  const ids = new Set(['712020:1257b717-eb9e-4c24-905e-59185f811af3'])
  const names = new Set(['dev'])

  it.each([
    ['@dev can you check', true],
    ['thanks @Dev', true],
    ['@dev, see above', true],
    ['(@dev)', true],
    ['@devon can you check', false],
    ['ask @dev2 instead', false],
    ['@dev-ops owns this', false],
    ['@dev_team owns this', false],
    ['@devon and @dev', true],
    ['mail alice@dev.co', false],
    ['mail alice@dev', false],
    ['mail alice@dev.co then @dev', true],
  ])('%s -> %s', async (body, expected) => {
    const { mentionsAgent } = await import('../mention-filter.js')
    expect(mentionsAgent(body, ids, names)).toBe(expected)
  })
})

describe('mentionsAgent with a syntax seam', () => {
  const stub = (body: string): string[] => [...body.matchAll(/<@([\w-]+)>/g)].map(m => m[1])

  it('without a syntax it is the @{id} scan, ids must be mention-shaped', () => {
    expect(mentionsAgent(`@{${AGENT_ID}} hi`, AGENT_IDS, AGENT_NAMES)).toBe(true)
    expect(mentionsAgent('<@guid-1> hi', new Set(['guid-1']), new Set())).toBe(false)
  })

  it('with a syntax the ids come from its output and the @{id} scan is not used', () => {
    expect(mentionsAgent('<@guid-1> hi', new Set(['guid-1']), new Set(), stub)).toBe(true)
    expect(mentionsAgent(`@{${AGENT_ID}} hi`, AGENT_IDS, AGENT_NAMES, stub)).toBe(false)
    expect(mentionsAgent('<@other> hi', new Set(['guid-1']), new Set(), stub)).toBe(false)
  })

  it('the plain-text name test still applies with a syntax', () => {
    expect(mentionsAgent('thanks @HeyTech', AGENT_IDS, AGENT_NAMES, stub)).toBe(true)
    expect(mentionsAgent('thanks @HeyTechnician', AGENT_IDS, AGENT_NAMES, stub)).toBe(false)
  })
})

describe('hasMentionShapedId', () => {
  it.each([
    [['5b10ac8d82e05b22cc7d4ef5'], true],
    [['5B10AC8D82E05B22CC7D4EF5'], true],
    [['712020:1257b717-eb9e-4c24-905e-59185f811af3'], true],
    [['agent-acc', '1257b717-eb9e-4c24-905e-59185f811af3'], false],
    [['agent-acc', '5b10ac8d82e05b22cc7d4ef5'], true],
    [[], false],
  ])('%j -> %s', (ids, expected) => {
    expect(hasMentionShapedId(ids)).toBe(expected)
  })
})

describe('maskId', () => {
  it.each([
    ['9bab3fd2-1111-4222-8333-444455556666', '9bab…6666'],
    ['123456789', '1234…6789'],
    ['12345678', '12345678'],
    ['bot', 'bot'],
    ['', ''],
  ])('%j -> %j', (id, masked) => {
    expect(maskId(id)).toBe(masked)
  })
})

describe('mentionsAgent - @<name>', () => {
  const names = new Set(['coderabbit'])
  const ids = new Set(['8c8523bc-6e12-62d0-b2cd-df7128c29d15'])

  it('matches @<CodeRabbit> against a bot named coderabbit', () => {
    expect(mentionsAgent('@<CodeRabbit> F3 is fixed!', ids, names)).toBe(true)
  })

  it('matches upper case and padded brackets', () => {
    expect(mentionsAgent('@<CODERABBIT> hi', ids, names)).toBe(true)
    expect(mentionsAgent('@< coderabbit > hi', ids, names)).toBe(true)
  })

  it('still matches the plain @name and keeps its word boundaries', () => {
    expect(mentionsAgent('thanks @coderabbit', ids, names)).toBe(true)
    expect(mentionsAgent('thanks @coderabbitx', ids, names)).toBe(false)
  })

  it('does not match a foreign @<guid>', () => {
    expect(mentionsAgent('@<9bab3fd2-1111-4222-8333-444455556666> F3 is fixed!', ids, names)).toBe(false)
  })

  it('does not match @<Reviewbot> when the bot name is an email: nobody types the full address', () => {
    expect(mentionsAgent('@<Reviewbot> hi', ids, new Set(['reviewbot@example.onmicrosoft.com']))).toBe(false)
  })

  it('does not match a name that only starts inside the brackets', () => {
    expect(mentionsAgent('@<coderabbit-bot> hi', ids, names)).toBe(false)
  })
})

describe('mentionVerdict', () => {
  const ids = new Set(['8c8523bc-6e12-62d0-b2cd-df7128c29d15'])
  const names = new Set(['coderabbit'])
  const syntax = (b: string): string[] => [...b.matchAll(/@<([0-9a-f-]{36})>/gi)].map(m => m[1].toLowerCase())

  it('by id', () => {
    const v = mentionVerdict('@<8C8523BC-6E12-62D0-B2CD-DF7128C29D15> hi', ids, names, syntax)
    expect(v).toMatchObject({ matched: true, by: 'id', matchedWith: '8c85…9d15', tokens: ['@<8C85…9D15>'] })
  })

  it('by name', () => {
    expect(mentionVerdict('@<CodeRabbit> hi', ids, names, syntax)).toMatchObject({ matched: true, by: 'name', matchedWith: 'coderabbit', tokens: ['@<CodeRabbit>'] })
  })

  it('no mention token', () => {
    expect(mentionVerdict('F3 is fixed', ids, names, syntax)).toMatchObject({ matched: false, tokens: [], reason: 'no mention token' })
  })

  it('a foreign guid names the masked id and never prints it whole', () => {
    const v = mentionVerdict('@<9bab3fd2-1111-4222-8333-444455556666> hi', ids, names, syntax)
    expect(v.reason).toBe('id 9bab…6666 is not an agent id')
    expect(JSON.stringify(v)).not.toContain('9bab3fd2')
  })

  it('an unknown name says so', () => {
    expect(mentionVerdict('@<Someone> and @other', ids, names, syntax).reason).toBe('someone is not an agent name; 1 @-word is not an agent name')
  })

  it('an HTML-form mention that is absent from the text is still shown, masked', () => {
    const html = (b: string): string[] => (b.includes('data-vss') ? ['9bab3fd2-1111-4222-8333-444455556666'] : [])
    expect(mentionVerdict('<a data-vss="x">@Jane</a>', ids, names, html).tokens).toEqual(['@<9bab…6666>', '+1 other mentions'])
  })

  it('caps tokens at 5 and each at 60 chars', () => {
    const v = mentionVerdict(`${'@<a> '.repeat(8)}@<${'x'.repeat(100)}>`, ids, names)
    expect(v.tokens).toHaveLength(5)
    expect(mentionVerdict(`@<${'x'.repeat(100)}>`, ids, names).tokens).toEqual(['+1 other mentions'])
  })

  it('an email address is not a mention token', () => {
    expect(mentionVerdict('mail alice@dev.co', ids, names).tokens).toEqual([])
  })

  it('mentionLine puts the verdict in one line without the body', () => {
    const v = mentionVerdict('@<9bab3fd2-1111-4222-8333-444455556666> secret text', ids, names, syntax)
    const line = mentionLine('summary thread 12', '5', ['3a1b77c2-1111-4111-8111-000000000001'], v)
    expect(line).toBe('  Mention check [summary thread 12] comment 5 by 3a1b…0001: tokens [@<9bab…6666>] -> no match (id 9bab…6666 is not an agent id)')
  })
})

describe('what never counts as a mention', () => {
  const ids = new Set(['8c8523bc-6e12-62d0-b2cd-df7128c29d15'])
  const names = new Set(['review bot'])
  const azure = (b: string): string[] => [...b.matchAll(/@<\s*([0-9a-f-]{36})\s*>|data-vss-mention=["']version:[\d.]+,([0-9a-f-]{36})["']/gi)].map(m => (m[1] ?? m[2]).toLowerCase())

  it('ignores fenced code, inline code and quoted lines', () => {
    expect(mentionsAgent('```\n@<review bot> hi\n```', ids, names)).toBe(false)
    expect(mentionsAgent('see `@review bot` here', ids, new Set(['review']))).toBe(false)
    expect(mentionsAgent('> @<Review Bot> F3 is fixed!\nthanks', ids, names)).toBe(false)
    expect(mentionsAgent('  > @<8c8523bc-6e12-62d0-b2cd-df7128c29d15> hi', ids, names, azure)).toBe(false)
    expect(mentionsAgent('reply\n@<Review Bot> F3 is fixed!', ids, names)).toBe(true)
  })

  it('treats multi-backtick inline code and tilde fences as code', () => {
    expect(mentionsAgent('see ``@<Review Bot> hi`` there', ids, names)).toBe(false)
    expect(mentionsAgent('~~~\n@<Review Bot> hi\n~~~', ids, names)).toBe(false)
    expect(mentionsAgent('``@<8c8523bc-6e12-62d0-b2cd-df7128c29d15>``', ids, names, azure)).toBe(false)
    expect(mentionsAgent('`a` @<Review Bot> hi', ids, names)).toBe(true)
  })

  it('opens a fence only at a line start', () => {
    expect(mentionsAgent('Use `~~~` here. @bot can we use `~~~` too?', ids, new Set(['bot']))).toBe(true)
  })

  it('closes a fence only with a run at least as long as its opener', () => {
    expect(mentionsAgent('````\n```\n@<Review Bot> hi\n```\n````', ids, names)).toBe(false)
  })

  it('treats ```foo``` on one line as inline code, not a fence opener', () => {
    const body = '```foo``` @bot please review\n\n```\nbar\n```'
    expect(mentionVerdict(body, ids, new Set(['bot'])).tokens).toEqual(['+1 other mentions'])
    expect(mentionsAgent(body, ids, new Set(['bot']))).toBe(true)
  })

  it('does not open a fence after a list marker', () => {
    expect(mentionsAgent('- ~~~\n  example\n\n@bot should we fix this?\n\n~~~\nother example\n~~~', ids, new Set(['bot']))).toBe(true)
  })

  it('does not count a PowerShell hashtable as a mention or print it', () => {
    const v = mentionVerdict("Try $headers = @{ Authorization = 'Bearer demo-token' }", ids, names)
    expect(v).toMatchObject({ matched: false, tokens: [], reason: 'no mention token' })
    const lines = mentionSummaryLines([{ scope: 's', commentId: '1', seq: 1, createdOn: '2026-01-01T00:00:00Z', authorIds: [], verdict: v }]).join('\n')
    expect(lines).toContain('0 unanswered comment(s) with a mention')
    expect(lines).not.toMatch(/Authorization|demo-token/)
  })

  it('sees a fence in a body with Windows line endings', () => {
    expect(mentionsAgent('```text\r\n@<8c8523bc-6e12-62d0-b2cd-df7128c29d15> please review\r\n```', ids, names, azure)).toBe(false)
  })

  it('keeps a mention after a lone backtick used as line continuation', () => {
    const body = '    Get-ChildItem `\n        -Force\n\n@{5cf55f9a3fa1890e7f16e51f} should we use `-Recurse`?'
    expect(mentionsAgent(body, new Set(['5cf55f9a3fa1890e7f16e51f']), names)).toBe(true)
  })

  it('ignores words inside a data hashtable and prints none of them', () => {
    const v = mentionVerdict("Try $creds = @{ Password = '@DemoPass123' }", ids, names)
    expect(v).toMatchObject({ matched: false, tokens: [], reason: 'no mention token' })
    const lines = mentionSummaryLines([{ scope: 's', commentId: '1', seq: 1, createdOn: '2026-01-01T00:00:00Z', authorIds: [], verdict: v }]).join('\n')
    expect(lines).not.toContain('DemoPass123')
  })

  it('prints a display name or an email from @<…> and counts anything else', () => {
    const razor = mentionVerdict('@<input type="password" value="@DemoPass123" />', ids, names)
    const lines = mentionSummaryLines([{ scope: 's', commentId: '1', seq: 1, createdOn: '2026-01-01T00:00:00Z', authorIds: [], verdict: razor }]).join('\n')
    expect(lines).not.toMatch(/DemoPass123|password/)
    expect(razor.reason).not.toMatch(/DemoPass123|password/)
    expect(mentionVerdict('@<CodeRabbit>', ids, names).tokens).toEqual(['@<CodeRabbit>'])
    expect(mentionVerdict('@<reviewbot@x.onmicrosoft.com>', ids, names).tokens).toEqual(['@<reviewbot@x.onmicrosoft.com>'])
  })

  it('never prints the text of a plain @word', () => {
    for (const body of ['@{ User = "${env:USERNAME}"; Password = \'@DemoPass123\' }', "curl -u 'deploy:@DemoPass123' https://ci.example.com"]) {
      const v = mentionVerdict(body, ids, names)
      const lines = mentionSummaryLines([{ scope: 's', commentId: '1', seq: 1, createdOn: '2026-01-01T00:00:00Z', authorIds: [], verdict: v }]).join('\n') + mentionLine('s', '1', [], v)
      expect(lines).not.toContain('DemoPass123')
    }
    expect(mentionVerdict('hi @one @two', ids, names)).toMatchObject({ tokens: ['+2 other mentions'], reason: '2 @-words are not agent names' })
  })

  it('keeps a mention on a line that starts with inline code containing a quote sign', () => {
    expect(mentionsAgent('`count` > 0 here. @bot should this be >= 0?', ids, new Set(['bot']))).toBe(true)
  })

  it('does not treat a four-space indented tilde line as a fence', () => {
    expect(mentionsAgent('    ~~~\n    example 1\n\n@bot is this correct?\n\n    ~~~\n    example 2', ids, new Set(['bot']))).toBe(true)
  })

  it('reads a spaced @<guid> and both quote styles of the HTML mention', () => {
    expect(mentionsAgent('@< 8c8523bc-6e12-62d0-b2cd-df7128c29d15 > hi', ids, names, azure)).toBe(true)
    expect(mentionsAgent("<a href=\"#\" data-vss-mention='version:2.0,8c8523bc-6e12-62d0-b2cd-df7128c29d15'>@x</a>", ids, names, azure)).toBe(true)
  })

  it('does not take the label of a foreign HTML mention as a name', () => {
    const body = '<a href="#" data-vss-mention="version:2.0,9bab3fd2-1111-4222-8333-444455556666">@Review Bot</a> hi'
    expect(mentionsAgent(body, ids, names, azure)).toBe(false)
  })

  it('compares Bitbucket ids case-insensitively', () => {
    expect(mentionsAgent('@{5B0A1C2D3E4F5A6B7C8D9E0F} hi', new Set(['5b0a1c2d3e4f5a6b7c8d9e0f']), new Set())).toBe(true)
    expect(mentionsAgent('@{5b0a1c2d3e4f5a6b7c8d9e0f} hi', new Set(['5B0A1C2D3E4F5A6B7C8D9E0F']), new Set())).toBe(true)
  })

  it('lets a dot followed by a letter continue the name but not a sentence end', () => {
    const dev = new Set(['dev'])
    expect(mentionsAgent('thanks @dev.ops', ids, dev)).toBe(false)
    expect(mentionsAgent('thanks @dev.', ids, dev)).toBe(true)
    expect(mentionsAgent('thanks @dev. Next', ids, dev)).toBe(true)
  })
})

describe('log safety', () => {
  const ids = new Set(['8c8523bc-6e12-62d0-b2cd-df7128c29d15'])
  const guid = '9bab3fd2-1111-4222-8333-444455556666'

  it('masks every id in the finished lines, even in names and scopes', () => {
    const line = identityLine([guid], [`bot ${guid}`, 'x@712020:' + guid, '5b0a1c2d3e4f5a6b7c8d9e0f'], `lookup ${guid}`)
    expect(line).not.toContain('9bab3fd2')
    expect(line).not.toContain('5b0a1c2d3e4f5a6b7c8d9e0f')
    expect(line).toContain('agent ids [9bab…6666]')
  })

  it('defuses control characters and CI log commands in tokens and reasons', () => {
    const v = mentionVerdict('@<##vso[task.complete]\u0007x\ny> and @##[error]z', ids, new Set())
    const line = mentionLine('summary thread 1', '2', [], v)
    expect(line).not.toMatch(/##vso\[|##\[|[\u0000-\u001f]/)
    expect(line.split('\n')).toHaveLength(1)
  })

  it('caps a reason fragment at 60 characters and the reasons at three', () => {
    const v = mentionVerdict(`@<${'y'.repeat(200)}> @<a> @<b> @<c>`, ids, new Set())
    expect(v.reason.split('; ')).toHaveLength(3)
    expect(v.reason.split('; ').every(r => r.length <= 60)).toBe(true)
  })

  it('lists an HTML-form id even when the body contains the id text', () => {
    const html = (b: string): string[] => [...b.matchAll(/version:2.0,([0-9a-f-]{36})/g)].map(m => m[1])
    const v = mentionVerdict(`<a data-vss-mention="version:2.0,${guid}">@x</a> ${guid}`, ids, new Set(), html)
    expect(v.tokens).toEqual(['@<9bab…6666>'])
  })
})

describe('mentionSummaryLines', () => {
  const obs = (commentId: string, seq: number, createdOn: string, body: string): MentionObservation => ({ scope: 'summary thread 1', commentId, seq, createdOn, authorIds: [], verdict: mentionVerdict(body, new Set(), new Set(['bot'])) })

  it('prints the count and the newest comment that has a mention', () => {
    const lines = mentionSummaryLines([obs('1', 1, '2026-01-01T00:00:00Z', '@bot a'), obs('2', 2, '2026-01-02T00:00:00Z', '@other b'), obs('3', 3, '2026-01-03T00:00:00Z', 'no mention')])
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe('  Mention check: 2 unanswered comment(s) with a mention, 1 addressed to the agent')
    expect(lines[1]).toContain('comment 2 ')
  })

  it('prints only the count line when nothing mentions anyone', () => {
    expect(mentionSummaryLines([obs('3', 3, '2026-01-03T00:00:00Z', 'plain')])).toEqual(['  Mention check: 0 unanswered comment(s) with a mention, 0 addressed to the agent'])
  })
})
