import { describe, it, expect, vi } from 'vitest'

// compact-replies imports config, which requires a key at load; CI has no .env.
vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn() }))
vi.mock('../../review/client.js', () => ({ getReplyPrompt: () => 'reply prompt' }))
import { confirmBlock, foldRecorded, gateClaims, headContext, notInDelta, priorBlock } from '../compact.js'
import { checkSinceFound, currentCode, invertSection, reportedAtHead, sinceFoundBlock, sinceFoundExcerpt, sinceFoundGate, sinceFoundWindows, stillPresent } from '../since-found.js'
import { buildUnifiedFilePatch, PatchBoundError } from '../../vcs/unified-patch.js'
import { answerText, composeAnswer, gateDecisions, runCompactSummaryReplies, sentences, type DecisionLog, type RawDecision } from '../compact-replies.js'
import { createProvider } from '../../llm/provider.js'
import { recordedLine, type Finding } from '../compact-rows.js'
import { planRun } from '../plan.js'
import { mapLine, matches, parseDeltaMap, type MappedEntry } from '../match.js'
import { entryOf } from '../compact.js'
import { buildAnswerMarker } from '../markers.js'
import type { ThreadView, Question } from '../replies.js'

const BASE = 'a1b2c3d4e5f6'
const ROW: Finding = { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Null dereference', file: 'src/config.ts', lines: '40-44', base: BASE, body: 'cfg can be undefined.' }
const section = (file: string, hunk: string): string => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n${hunk}\n`
const gate = (delta: string, evidence: string, over: Partial<Finding> = {}, candidates: Array<{ title: string; file?: string; lines?: string }> = []) =>
  gateClaims({ claims: [{ id: 'F1', evidence }], rows: new Map([['F1', { ...ROW, ...over }]]), deltaDiff: delta, deltaBase: BASE, candidates })[0]

describe('G2 and G3', () => {
  const fix = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS')

  it('accepts a quoted added line inside the range', () => {
    expect(gate(fix, 'if (!cfg) return DEFAULTS')).toMatchObject({ reason: 'ok', file: 'src/config.ts' })
  })

  it('strips the gutter and the sign from the evidence', () => {
    expect(gate(fix, '  42 +if (!cfg) return DEFAULTS').reason).toBe('ok')
    expect(gate(fix, '+  if (!cfg)   return DEFAULTS').reason).toBe('ok')
  })

  it('accepts the edge at three lines and rejects four', () => {
    expect(gate(section('src/config.ts', '@@ -47,1 +47,1 @@\n-old\n+const guard = check(cfg)'), 'const guard = check(cfg)').reason).toBe('ok')
    expect(gate(section('src/config.ts', '@@ -48,1 +48,1 @@\n-old\n+const guard = check(cfg)'), 'const guard = check(cfg)').reason).toBe('g3')
    expect(gate(section('src/config.ts', '@@ -37,1 +37,1 @@\n-old\n+const guard = check(cfg)'), 'const guard = check(cfg)').reason).toBe('ok')
    expect(gate(section('src/config.ts', '@@ -36,1 +36,1 @@\n-old\n+const guard = check(cfg)'), 'const guard = check(cfg)').reason).toBe('g3')
  })

  it('compares a removed line by its old-side number', () => {
    expect(gate(section('src/config.ts', '@@ -43,1 +43,0 @@\n-const risky = cfg.timeout'), 'const risky = cfg.timeout').reason).toBe('ok')
  })

  it('rejects evidence that is not a changed line or is too short', () => {
    expect(gate(fix, 'something else entirely').reason).toBe('g3')
    expect(gate(section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+x = 1'), 'x = 1').reason).toBe('g3')
  })

  it('rejects a row whose base is not the delta base', () => {
    expect(gate(fix, 'if (!cfg) return DEFAULTS', { base: 'ffffffffffff' }).reason).toBe('g3')
  })

  it('three reviews: a row re-mapped to the delta base is compared in old-side numbers, a stale one is refused', () => {
    const shift = section('src/config.ts', `@@ -1,0 +1,10 @@\n${Array.from({ length: 10 }, (_, i) => `+added ${i}`).join('\n')}`)
    const moved = mapLine(parseDeltaMap(shift), 'src/config.ts', '40-44')
    const remapped = { base: 'c2c2c2c2c2c2', lines: `${moved!.line}-${moved!.end}` }
    const third = (hunk: string) => gateClaims({ claims: [{ id: 'F1', evidence: 'if (!cfg) return DEFAULTS' }], rows: new Map([['F1', { ...ROW, ...remapped }]]), deltaDiff: section('src/config.ts', hunk), deltaBase: 'c2c2c2c2c2c2', candidates: [] })[0]
    expect(remapped.lines).toBe('50-54')
    expect(third('@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS').reason).toBe('g3')
    expect(third('@@ -52,1 +52,1 @@\n-old\n+if (!cfg) return DEFAULTS').reason).toBe('ok')
    expect(gate(section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS'), 'if (!cfg) return DEFAULTS', { base: 'c1c1c1c1c1c1' }).reason).toBe('g3')
  })

  it('rejects a row without lines or without the file in the delta', () => {
    expect(gate(fix, 'if (!cfg) return DEFAULTS', { lines: undefined }).reason).toBe('g2')
    expect(gate(section('src/other.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS'), 'if (!cfg) return DEFAULTS').reason).toBe('g2')
  })

  it('follows a rename and maps the range through earlier hunks', () => {
    const renamed = `diff --git a/src/config.ts b/src/settings.ts\nsimilarity index 90%\nrename from src/config.ts\nrename to src/settings.ts\n--- a/src/config.ts\n+++ b/src/settings.ts\n@@ -1,0 +1,10 @@\n${Array.from({ length: 10 }, (_, i) => `+line ${i}`).join('\n')}\n@@ -42,1 +52,1 @@\n-old\n+if (!cfg) return DEFAULTS\n`
    expect(gate(renamed, 'if (!cfg) return DEFAULTS')).toMatchObject({ reason: 'ok', file: 'src/settings.ts' })
  })
})

describe('G3 reorder and reformat', () => {
  const rows = { lines: '9-10' }
  const filter = '.filter { it.isNotEmpty() }'
  const map = '.map { it.trim() }'
  const filterMoved = section('src/config.ts', `@@ -8,3 +8,3 @@\n labels\n-    ${filter}\n     ${map}\n+    ${filter}`)
  const mapMoved = section('src/config.ts', `@@ -8,3 +8,3 @@\n labels\n+    ${map}\n     ${filter}\n-    ${map}`)

  it('accepts a swap of two lines whichever line is quoted', () => {
    for (const delta of [filterMoved, mapMoved]) for (const ev of [filter, map]) expect(gate(delta, ev, rows).reason).toBe('ok')
  })

  it('rejects an indentation-only change', () => {
    expect(gate(section('src/config.ts', '@@ -42,1 +42,1 @@\n-  const guard = check(cfg)\n+    const guard = check(cfg)'), 'const guard = check(cfg)').reason).toBe('g3')
  })

  it('accepts a quoted added half of a line re-wrapped into two', () => {
    expect(gate(section('src/config.ts', '@@ -42,1 +42,2 @@\n-const guard = check(cfg, opts)\n+const guard = check(cfg,\n+  opts)'), 'const guard = check(cfg,').reason).toBe('ok')
  })

  it('accepts two lines joined into one', () => {
    expect(gate(section('src/config.ts', '@@ -42,2 +42,1 @@\n-return\n-loadConfig();\n+return loadConfig();'), 'return loadConfig();').reason).toBe('ok')
  })

  it('accepts a swap that also appends a new line, for a swapped line quoted as context', () => {
    const delta = section('src/config.ts', `@@ -8,3 +8,4 @@\n labels\n-    ${filter}\n     ${map}\n+    ${filter}\n+    .distinct()`)
    expect(gate(delta, map, rows).reason).toBe('ok')
    expect(gate(delta, filter, rows).reason).toBe('ok')
  })

  it('accepts a change of whitespace inside a literal', () => {
    const delta = section('src/config.ts', '@@ -42,1 +42,1 @@\n-const prefix = "Bearer"\n+const prefix = "Bearer "')
    expect(gate(delta, 'const prefix = "Bearer "').reason).toBe('ok')
  })

  it('rejects a reindented quoted line whose neighbour was edited', () => {
    const delta = section('src/config.ts', '@@ -42,2 +42,2 @@\n-  const guard = check(cfg)\n-  const other = old()\n+    const guard = check(cfg)\n+    const other = fresh()')
    expect(gate(delta, 'const guard = check(cfg)').reason).toBe('g3')
  })

  it('rejects an unchanged line above a swap of two other lines', () => {
    const delta = section('src/config.ts', '@@ -40,3 +40,3 @@\n sendPayment(user)\n-log(a)\n log(b)\n+log(a)')
    expect(gate(delta, 'sendPayment(user)', { lines: '40-41' }).reason).toBe('g3')
  })

  it('rejects a block moved away from the finding in one hunk', () => {
    const block = ['one()', 'two()', 'three()']
    const gap = ['g1()', 'g2()', 'g3()', 'g4()', 'g5()', 'g6()', 'g7()', 'g8()']
    const delta = section('src/config.ts', `@@ -40,11 +40,11 @@\n${block.map(l => `-${l}`).join('\n')}\n${gap.map(l => ` ${l}`).join('\n')}\n${block.map(l => `+${l}`).join('\n')}`)
    expect(gate(delta, 'two()', { lines: '40-42' }).reason).toBe('g3')
  })

  it('rejects an unchanged line above a swap when a duplicate line is inserted above it', () => {
    const delta = section('src/config.ts', '@@ -40,2 +40,3 @@\n+log(a);\n sendPayment(user);\n log(a);')
    expect(gate(delta, 'sendPayment(user);', { lines: '40-41' }).reason).toBe('g3')
  })

  it('rejects an unchanged line when only a comment moved from above it to below it', () => {
    const delta = section('src/config.ts', '@@ -40,2 +40,2 @@\n-// Log the payment\n sendPayment(user);\n+// Log the payment')
    expect(gate(delta, 'sendPayment(user);', { lines: '40-41' }).reason).toBe('g3')
  })

  it('rejects an unchanged line when only a block comment moved from above it to below it', () => {
    const delta = section('src/config.ts', '@@ -40,4 +40,4 @@\n-/*\n-  Log the payment\n-*/\n sendPayment(user);\n+/*\n+  Log the payment\n+*/')
    expect(gate(delta, 'sendPayment(user);', { lines: '40-43' }).reason).toBe('g3')
  })

  it('rejects a code line moved below an unchanged block comment kept as context', () => {
    const delta = section('src/config.ts', '@@ -40,4 +40,4 @@\n-sendPayment(user);\n /*\n   Log the payment\n */\n+sendPayment(user);')
    expect(gate(delta, 'sendPayment(user);', { lines: '40-43' }).reason).toBe('g3')
  })

  it('rejects an unchanged line when a far line moved past it within the same hunk', () => {
    const ctx = ['a2()', 'a3()', 'a4()', 'sendPayment(user);', 'a6()', 'a7()', 'a8()']
    const delta = section('src/config.ts', `@@ -1,8 +1,8 @@\n-const debug = false;\n${ctx.map(l => ` ${l}`).join('\n')}\n+const debug = false;`)
    expect(gate(delta, 'sendPayment(user);', { lines: '5' }).reason).toBe('g3')
  })

  it('rejects a line removed at the finding and re-added far away in another hunk', () => {
    const delta = section('src/config.ts', '@@ -42,1 +42,0 @@\n-const risky = cfg.timeout\n@@ -82,0 +81,1 @@\n+const risky = cfg.timeout')
    expect(gate(delta, 'const risky = cfg.timeout').reason).toBe('g3')
  })

  it('rejects an indentation-only change and a rejoined line even with a far hunk', () => {
    expect(gate(section('src/config.ts', '@@ -42,1 +42,1 @@\n-  const guard = check(cfg)\n+    const guard = check(cfg)\n@@ -142,1 +142,1 @@\n-old\n+new'), 'const guard = check(cfg)').reason).toBe('g3')
  })
})

describe('G4', () => {
  const fix = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS')
  it('rejects a claim the same run also reported again', () => {
    expect(gate(fix, 'if (!cfg) return DEFAULTS', {}, [{ title: 'Null dereference', file: 'src/config.ts', lines: '42' }]).reason).toBe('g4')
    expect(gate(fix, 'if (!cfg) return DEFAULTS', {}, [{ title: 'Unrelated thing', file: 'src/other.ts', lines: '42' }]).reason).toBe('ok')
  })
})

describe('confirm block and prior block', () => {
  it('names the finding, the evidence and the file section', () => {
    const block = confirmBlock([{ row: ROW, evidence: 'if (!cfg) return `x`', section: 'diff --git a/x b/x\n+```\n', base: BASE }])
    expect(block).toContain('## Fixed Claims to Confirm')
    expect(block).toContain(`### F1 · HIGH · src/config.ts:40-44 (as of ${BASE})`)
    expect(block).toContain("Reviewer's evidence (a changed line): `if (!cfg) return 'x'`")
    expect(block).toContain('````diff')
  })

  it('lists open and ignored rows with ids and leaves fixed rows out', () => {
    const rows: Finding[] = [ROW, { ...ROW, id: 'F2', k: 2, status: 'fixed', closed: 2 }, { ...ROW, id: 'F3', k: 3, status: 'ignored', closed: 1, severity: 'LOW' }, { ...ROW, id: 'F4', k: 4, title: undefined }]
    const p = priorBlock(rows, 2, BASE)!
    expect(p.ids).toEqual(['F1'])
    expect(p.block).toContain('[F1] HIGH · src/config.ts:40-44 · Null dereference: cfg can be undefined.')
    expect(p.block).toContain('[F3] LOW')
    expect(p.block).not.toContain('F2')
    expect(p.block).not.toContain('F4')
    expect(priorBlock(rows, 2, BASE, ['src/other.ts'])).toBeUndefined()
  })
})

describe('foldRecorded', () => {
  const rows = (): Finding[] => [{ ...ROW }, { ...ROW, id: 'F2', k: 2, status: 'fixed', closed: 1 }]
  const answer = (id: string, line: string) => ({ id, body: `text\n\n${line}\n\n${buildAnswerMarker('summary', id)}` })
  const ignore = recordedLine(ROW, { action: 'ignored', by: 'Jane', commentId: '9', quote: 'We keep F1.' })
  const reopen = recordedLine({ ...ROW, id: 'F2' }, { action: 'reopened', by: 'Jane', commentId: '10', quote: 'F2 is not fixed.' })

  it('applies answers newer than seen once, in order, and reports the new seen', () => {
    const r = rows()
    expect(foldRecorded(r, [answer('20', ignore), answer('21', reopen)], 0, 3)).toEqual({ seen: 21, applied: 2 })
    expect(r[0]).toMatchObject({ status: 'ignored', by: 'Jane', closed: 3, reason: 'We keep F1.' })
    expect(r[1]).toMatchObject({ status: 'reopened', by: 'Jane', closed: 3 })
    expect(foldRecorded(r, [answer('20', ignore), answer('21', reopen)], 21, 3)).toEqual({ seen: 21, applied: 0 })
  })

  it('skips an answer at or below seen and a decision that no longer fits the row', () => {
    const r = rows()
    expect(foldRecorded(r, [answer('20', ignore)], 20, 3).applied).toBe(0)
    expect(r[0].status).toBe('open')
    expect(foldRecorded(r, [answer('30', reopen), answer('31', reopen)], 0, 3).applied).toBe(1)
  })
})

describe('plan options', () => {
  const entry = (f: Finding): MappedEntry => ({ entry: entryOf(f), loc: { file: f.file ?? '', line: 42, g: 0, mapped: true } })
  const kept = { severity: 'HIGH' as const, title: 'Null dereference', body: 'b', file: 'src/config.ts', lines: '42' }

  it('without options nothing changes, and with them twins become rows and no anchor is needed', () => {
    const twins = [kept, { ...kept }]
    const legacy = planRun({ findings: twins, entries: [], diff: '', nextK: 1, lowThreads: true })
    expect(legacy.create).toHaveLength(0)
    const compact = planRun({ findings: twins, entries: [], diff: '', nextK: 5, lowThreads: true }, { anchors: false, cap: Infinity, twinsAsRows: true })
    expect(compact.create.map(r => r.id)).toEqual(['F5', 'F6'])
    expect(compact.reopen).toBeUndefined()
  })

  it('a finding strictly matching a closed row reopens it, an open row suppresses it, an ignored one re-raises only when higher', () => {
    const closed = entry({ ...ROW, status: 'fixed', closed: 2 })
    const opts = (c: MappedEntry[]) => ({ anchors: false, cap: Infinity, twinsAsRows: true, closed: c })
    expect(planRun({ findings: [kept], entries: [], diff: '', nextK: 9, lowThreads: true }, opts([closed])).reopen).toEqual([{ finding: kept, id: 'F1' }])
    expect(planRun({ findings: [kept], entries: [entry(ROW)], diff: '', nextK: 9, lowThreads: true }, opts([])).suppressed.open).toHaveLength(1)
    const ignored = entry({ ...ROW, status: 'ignored', closed: 1, severity: 'MEDIUM' })
    expect(planRun({ findings: [{ ...kept, severity: 'MEDIUM' }], entries: [ignored], diff: '', nextK: 9, lowThreads: true }, opts([])).suppressed.resolved).toHaveLength(1)
    expect(planRun({ findings: [kept], entries: [ignored], diff: '', nextK: 9, lowThreads: true }, opts([])).create[0]).toMatchObject({ id: 'F9', was: 'F1' })
  })

  it('a title-less entry matches by file and line only', () => {
    const bare = entry({ ...ROW, title: undefined })
    expect(matches(bare, { title: 'anything at all', file: 'src/config.ts', lines: '45' }, 'open')).toBe(true)
    expect(matches(bare, { title: 'anything at all', file: 'src/config.ts', lines: '80' }, 'open')).toBe(false)
    expect(matches(bare, { title: 'anything at all', file: 'src/other.ts', lines: '42' }, 'open')).toBe(false)
    expect(matches(bare, { title: 'anything at all', file: 'src/config.ts' }, 'open')).toBe(false)
  })
})

// --- decisions ---

const q = (id: string, seq: number, body: string, author = 'Jane Doe'): Question => ({ id, seq, author, body, createdOn: '' })
const view = (questions: Question[], extra: Partial<ThreadView> = {}): ThreadView => ({
  target: 'summary', rootId: '1', rootBody: '', comments: questions.map(x => ({ id: x.id, seq: x.seq, body: x.body, author: x.author, authorIds: ['dev'], createdOn: '' })),
  questions, pending: questions, used: 0, noted: false, ...extra,
})
const rows: Finding[] = [
  { ...ROW, id: 'F1', k: 1, title: 'Null dereference when the config file is missing', file: 'src/config.ts' },
  { ...ROW, id: 'F3', k: 3, severity: 'LOW', title: 'Timeout is a magic number', file: 'src/net/client.ts', lines: '17' },
  { ...ROW, id: 'F5', k: 5, title: 'Config cache never expires', file: 'src/cache/config-cache.ts', lines: '9' },
  { ...ROW, id: 'F8', k: 8, status: 'fixed', closed: 2, title: 'Old fixed thing', file: 'src/old.ts' },
]
const decide = (over: Partial<RawDecision> & { id: string }): RawDecision => ({ action: 'ignore', comment_id: '10', matched_by: 'id', quote: '', ...over })
const run = (raw: RawDecision[], body: string, extra: Partial<ThreadView> = {}) => gateDecisions({ raw, view: view([q('10', 10, body)], extra), throughId: '10', findings: rows, isAgent: () => false })

describe('D1 to D6', () => {
  it('records an ignore by id, with the leading mention stripped and the sentence as the reason', () => {
    const out = run([decide({ id: 'F3', quote: 'F3 stays, by design.' })], '@review-bot F3 stays, by design. Thanks')
    expect(out.applied).toEqual([{ id: 'F3', action: 'ignored', by: 'Jane Doe', commentId: '10', quote: 'F3 stays, by design.' }])
    expect(out.log[0]).toMatchObject({ accepted: true, reason: 'ok' })
  })

  it.each([
    ["don't ignore F3", "Please don't ignore F3."],
    ['should we ignore F3?', 'Should we ignore F3?'],
    ['can we ignore F3?', 'Can we ignore F3?'],
    ['maybe ignore F3', 'Maybe ignore F3.'],
    ['F3 should not be ignored', 'F3 should not be ignored.'],
    ['a hedge', 'We could leave F3 as it is.'],
    ['if', 'If it is cheap, skip F3.'],
  ])('vetoes %s', (_n, text) => {
    const out = run([decide({ id: 'F3', quote: text })], `@review-bot ${text}`)
    expect(out.applied).toEqual([])
    expect(out.log[0].reason).toBe('d4')
  })

  it.each([['We won\'t fix F3, by design.'], ['F3 is not an issue.'], ['Leave F3 alone, it is accepted risk.']])('passes %s', text => {
    expect(run([decide({ id: 'F3', quote: text })], `@review-bot ${text}`).applied).toHaveLength(1)
  })

  it('D1: the comment must be a pending question at or before through', () => {
    expect(run([decide({ id: 'F3', comment_id: '99', quote: 'F3 stays.' })], 'F3 stays.').log[0].reason).toBe('d1')
    expect(run([decide({ id: 'F77', quote: 'F3 stays.' })], 'F3 stays.').log[0].reason).toBe('d1')
  })

  it('records a decision whose leading mention is a multi-word picker name', () => {
    const out = run([decide({ id: 'F3', quote: 'F3 is by design.' })], '@<Review Bot> F3 is by design.')
    expect(out.applied).toEqual([{ id: 'F3', action: 'ignored', by: 'Jane Doe', commentId: '10', quote: 'F3 is by design.' }])
  })

  it.each([
    ['an Azure id mention', '@<8c8523bc-6e12-62d0-b2cd-df7128c29d15>, F3 is by design.'],
    ['a Bitbucket id mention', '@{557058:abc1234-def}: F3 is by design.'],
    ['a multi-word name mention', '@<Review Bot>: F3 is by design.'],
  ])('records an ignore when %s is followed by punctuation', (_n, text) => {
    expect(run([decide({ id: 'F3', quote: 'F3 is by design.' })], text).applied).toHaveLength(1)
  })

  it('does not record a decision from a sentence inside a tilde fence', () => {
    const body = '@<Review Bot>, please check this sample:\n~~~\nF3 is by design.\n~~~'
    expect(run([decide({ id: 'F3', quote: 'F3 is by design.' })], body).applied).toEqual([])
  })

  it('does not record a decision from a sentence in a fence that follows a list marker', () => {
    const body = '@<Review Bot>, check this example:\n\n- ```text\n  F3 is by design.\n  ```'
    expect(run([decide({ id: 'F3', quote: 'F3 is by design.' })], body).applied).toEqual([])
  })

  it('D2: an id the comment does not name, or names another, is rejected', () => {
    expect(run([decide({ id: 'F3', quote: 'F5 stays, by design.' })], 'F5 stays, by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', matched_by: 'title', quote: 'F5 stays, by design.' })], 'F5 stays, by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', quote: 'The timeout stays.' })], 'The timeout stays.').log[0].reason).toBe('d2')
  })

  it('D2 file: the comment must contain the basename', () => {
    expect(run([decide({ id: 'F3', matched_by: 'file', quote: 'client.ts stays as it is.' })], 'client.ts stays as it is.').applied).toHaveLength(1)
    expect(run([decide({ id: 'F3', matched_by: 'file', quote: 'That one stays as it is.' })], 'That one stays as it is.').log[0].reason).toBe('d2')
  })

  it('D2/D3 keep inline code in the sentence, so a backticked id still counts', () => {
    expect(run([decide({ id: 'F3', quote: 'We keep `F3` as is.' })], 'We keep `F3` as is.').applied).toHaveLength(1)
  })

  it('D2 file: a basename shared by two titled rows needs the parent directory too', () => {
    const twins: Finding[] = [
      { ...ROW, id: 'F1', title: 'First', file: 'src/a/index.ts' },
      { ...ROW, id: 'F2', k: 2, title: 'Second', file: 'src/b/index.ts' },
    ]
    const go = (text: string) => gateDecisions({ raw: [decide({ id: 'F2', matched_by: 'file', quote: text })], view: view([q('10', 10, text)]), throughId: '10', findings: twins, isAgent: () => false })
    expect(go('index.ts stays as it is.').log[0].reason).toBe('d2')
    expect(go('b/index.ts stays as it is.').applied).toHaveLength(1)
  })

  it('D2 title: two shared words or one long distinctive word; one short word is not enough', () => {
    const only: Finding[] = [{ ...ROW, id: 'F9', k: 9, title: 'Missing null check in parseConfig', file: 'src/p.ts' }]
    const go = (text: string) => gateDecisions({ raw: [decide({ id: 'F9', matched_by: 'title', quote: text })], view: view([q('10', 10, text)]), throughId: '10', findings: only, isAgent: () => false })
    expect(go("I'll leave the null check in parseConfig.").applied).toHaveLength(1)
    expect(go("I'll leave it, the check is fine.").log[0].reason).toBe('d2')
    expect(go('Skipping this one, the null is intended.').log[0].reason).toBe('d2')
  })

  it('D2 title: the quote must share a word of four letters with the title', () => {
    expect(run([decide({ id: 'F3', matched_by: 'title', quote: "I'll leave the timeout one." })], "I'll leave the timeout one.").applied).toHaveLength(1)
    expect(run([decide({ id: 'F3', matched_by: 'title', quote: "I'll leave the other one." })], "I'll leave the other one.").log[0].reason).toBe('d2')
  })

  it('D2 context: the parent must be an agent answer naming this id and no other', () => {
    const body = 'Yes, leave it.'
    const mk = (parentBody: string) => gateDecisions({
      raw: [decide({ id: 'F3', matched_by: 'context', quote: body })],
      view: { ...view([q('10', 10, body)]), comments: [{ id: '9', seq: 9, body: parentBody, author: 'bot', authorIds: ['bot'], createdOn: '' }, { id: '10', seq: 10, parentId: '9', body, author: 'Jane Doe', authorIds: ['dev'], createdOn: '' }] },
      throughId: '10', findings: rows, isAgent: id => id === '9',
    })
    expect(mk('Do you want to keep F3 as it is?').applied).toHaveLength(1)
    expect(mk('Do you mean F3 or F5?').log[0].reason).toBe('d2')
    expect(mk('No ids here.').log[0].reason).toBe('d2')
  })

  it('D2: an id-less quote borrows the id of the nearest earlier sentence that names it alone, whatever label the model chose', () => {
    const body = 'F3 was fixed, the client now reads the timeout from config. Expected slow calls remain intentionally capped; retries are handled elsewhere. F5 still needs a look.'
    const bare = 'Expected slow calls remain intentionally capped; retries are handled elsewhere.'
    const run3 = 'F3 was fixed, the client now reads the timeout from config. Expected slow calls remain intentionally capped; retries are handled elsewhere.'
    for (const matched_by of ['id', 'context', 'title', 'file']) {
      for (const [quote, count] of [[bare, 2], [run3, 3]] as const) {
        const out = run([decide({ id: 'F3', matched_by, quote })], body)
        expect(out.applied.map(d => d.id)).toEqual(['F3'])
        expect(out.log[0]).toMatchObject({ accepted: true, reason: 'ok', quote_sentences: count })
      }
    }
    expect(run([decide({ id: 'F5', matched_by: 'context', quote: bare })], body).log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F5', matched_by: 'context', quote: run3 })], body).log[0].reason).toBe('d2')
  })

  it('D2 file: a file named elsewhere in the comment counts only when the quote names no other row file', () => {
    expect(run([decide({ id: 'F3', matched_by: 'file', quote: 'config-cache.ts is by design.' })], 'client.ts needs a fix. config-cache.ts is by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', matched_by: 'file', quote: "I'll leave it as is." })], "The client.ts timeout. I'll leave it as is.").applied.map(d => d.id)).toEqual(['F3'])
  })

  it('D2: a shared basename needs its directory before it points at a row', () => {
    const twins: Finding[] = [
      { ...ROW, id: 'F1', title: 'First', file: 'src/a/index.ts' },
      { ...ROW, id: 'F2', k: 2, title: 'Second', file: 'src/b/index.ts' },
    ]
    const body = 'F1 needs a fix. src/b/index.ts is by design.'
    const go = gateDecisions({ raw: [decide({ id: 'F1', quote: 'src/b/index.ts is by design.' })], view: view([q('10', 10, body)]), throughId: '10', findings: twins, isAgent: () => false })
    expect(go.log[0].reason).toBe('d2')
  })

  it('D2: an id-less quote that points at another row by file or title is not borrowed', () => {
    expect(run([decide({ id: 'F3', quote: 'The config cache in config-cache.ts is by design.' })], 'F3 needs a fix. The config cache in config-cache.ts is by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', quote: 'The config cache never expiring is by design.' })], 'F3 needs a fix. The config cache never expiring is by design.').log[0].reason).toBe('d2')
  })

  it('D2 file: a written path must end the row path at a segment boundary', () => {
    const cache: Finding[] = [
      { ...ROW, id: 'F1', title: 'Stale entries kept forever', file: 'src/cache.ts' },
      { ...ROW, id: 'F5', k: 5, title: 'Config cache never expires', file: 'src/cache/config-cache.ts' },
    ]
    const go = (id: string, text: string) => gateDecisions({ raw: [decide({ id, matched_by: 'file', quote: text })], view: view([q('10', 10, text)]), throughId: '10', findings: cache, isAgent: () => false })
    expect(go('F1', 'config-cache.ts is by design.').log[0].reason).toBe('d2')
    expect(go('F5', 'config-cache.ts is by design.').applied.map(d => d.id)).toEqual(['F5'])
    expect(go('F1', 'lib/cache.ts is by design.').log[0].reason).toBe('d2')
    expect(go('F1', 'src/cache.ts is by design.').applied.map(d => d.id)).toEqual(['F1'])
    expect(go('F1', '`cache.ts` is by design.').applied.map(d => d.id)).toEqual(['F1'])
  })

  it('D2: a file or title that fits another open row as well as this one is ambiguous, even with one decision proposed', () => {
    const timeouts: Finding[] = [
      { ...ROW, id: 'F1', title: 'Timeout ignores configuration', file: 'src/a.ts' },
      { ...ROW, id: 'F2', k: 2, title: 'Retry loop never stops', file: 'src/net/client.ts' },
      { ...ROW, id: 'F3', k: 3, title: 'Timeout is a magic number', file: 'src/net/client.ts' },
      { ...ROW, id: 'F8', k: 8, status: 'fixed', closed: 2, title: 'Retry delay is constant', file: 'src/net/client.ts' },
    ]
    const go = (id: string, matched_by: string, text: string) => gateDecisions({ raw: [decide({ id, matched_by, quote: text })], view: view([q('10', 10, text)]), throughId: '10', findings: timeouts, isAgent: () => false })
    expect(go('F1', 'title', 'The timeout is by design.').log[0].reason).toBe('d2')
    expect(go('F2', 'file', 'client.ts is by design.').log[0].reason).toBe('d2')
    expect(go('F2', 'file', 'The retry loop in client.ts is by design.').applied.map(d => d.id)).toEqual(['F2'])
  })

  it('D2: another row named by file or title in the quote or between it and the anchor ends the borrow', () => {
    expect(run([decide({ id: 'F3', quote: 'old.ts is by design.' })], 'F3 needs a fix. old.ts is by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F1', quote: 'The timeout is by design.' })], 'F1 needs a fix. The timeout is by design.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', quote: 'We will leave it as is.' })], 'F3 needs a fix. The config-cache.ts behavior is intentional. We will leave it as is.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F3', quote: 'We will leave it as is.' })], 'F3 is noted. Thanks for the details. We will leave it as is.').applied.map(d => d.id)).toEqual(['F3'])
    expect(run([decide({ id: 'F3', matched_by: 'file', quote: 'The config cache never expiring is by design.' })], 'client.ts needs a fix. The config cache never expiring is by design.').log[0].reason).toBe('d2')
  })

  it('D2: in a comment that names ids, a quote naming other ids or following a sentence that names two is rejected', () => {
    expect(run([decide({ id: 'F5', matched_by: 'context', quote: 'F3 is by design.' })], 'F3 is by design. F5 I will fix tomorrow.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F5', quote: 'F3 is by design.' })], 'F3 is by design. F5 I will fix tomorrow.').log[0].reason).toBe('d2')
    expect(run([decide({ id: 'F1', matched_by: 'title', quote: 'The config cache is intentionally never expired, it is reloaded on deploy.' })], 'Thanks for F1 and F5. The config cache is intentionally never expired, it is reloaded on deploy.').log[0].reason).toBe('d2')
    const pair = 'F3 and F5 are both fine. We keep them as they are.'
    expect(run([decide({ id: 'F3', matched_by: 'context', quote: 'We keep them as they are.' }), decide({ id: 'F5', matched_by: 'context', quote: 'We keep them as they are.' })], pair).log.map(e => e.reason)).toEqual(['d2', 'd2'])
    expect(run([decide({ id: 'F3', quote: 'F3 and F5 are both fine.' }), decide({ id: 'F5', quote: 'F3 and F5 are both fine.' })], pair).applied.map(d => d.id)).toEqual(['F3', 'F5'])
  })

  it('D6: a quote naming two open findings is about both, or nothing is recorded', () => {
    const body = 'F3 duplicates F5, so ignore F3.'
    expect(run([decide({ id: 'F5', quote: body })], body).log[0].reason).toBe('d6')
    expect(run([decide({ id: 'F3', quote: body })], body).log[0].reason).toBe('d6')
    expect(run([decide({ id: 'F3', quote: 'F3 still needs fixing, but F8 is by design.' })], 'F3 still needs fixing, but F8 is by design.').log[0].reason).toBe('d6')
    expect(run([decide({ id: 'F3', quote: 'F3 is like F8, leave it.' }), decide({ id: 'F8', quote: 'F3 is like F8, leave it.' })], 'F3 is like F8, leave it.').log.map(e => e.reason)).toEqual(['ok', 'd5'])
  })

  it('D6: one quote that names no id, mapped to two ids, records nothing', () => {
    const body = 'The timeout and the cache that never expires stay as they are.'
    const out = run([decide({ id: 'F3', matched_by: 'title', quote: body }), decide({ id: 'F5', matched_by: 'title', quote: body })], body)
    expect(out.applied).toEqual([])
    expect(out.log.map(e => e.reason)).toEqual(['d6', 'd6'])
  })

  it('D2 ignores ids that only appear in a quoted line or in code', () => {
    const body = '> F5 is a problem\nF3 stays, by design. See `F5`.'
    expect(run([decide({ id: 'F3', quote: 'F3 stays, by design.' })], body).applied).toHaveLength(1)
  })

  it('D3: the quote must be one full sentence of the comment', () => {
    expect(run([decide({ id: 'F3', quote: 'F3 stays' })], 'F3 stays, by design.').log[0].reason).toBe('d3')
    expect(run([decide({ id: 'F3', quote: 'F3 stays, by design' })], 'F3 stays, by design.').applied).toHaveLength(1)
    expect(run([decide({ id: 'F3', quote: 'something invented' })], 'F3 stays, by design.').log[0].reason).toBe('d3')
  })

  it('D5: ignore needs an open row and reopen a closed or ignored one', () => {
    expect(run([decide({ id: 'F8', quote: 'F8 stays, by design.' })], 'F8 stays, by design.').log[0].reason).toBe('d5')
    expect(run([decide({ id: 'F3', action: 'reopen', quote: 'F3 still applies.' })], 'F3 still applies.').log[0].reason).toBe('d5')
    expect(run([decide({ id: 'F8', action: 'reopen', quote: 'F8 is not fixed.' })], 'F8 is not fixed.').applied[0]).toMatchObject({ action: 'reopened' })
  })

  it('D6: two actions for one id, or one quote mapped to several ids, record nothing', () => {
    const two = run([decide({ id: 'F3', quote: 'F3 stays, by design.' }), decide({ id: 'F3', action: 'reopen', quote: 'F3 stays, by design.' })], 'F3 stays, by design.')
    expect(two.applied).toEqual([])
    const several = run([
      decide({ id: 'F3', matched_by: 'title', quote: 'The timeout and the cache that never expires stay.' }),
      decide({ id: 'F5', matched_by: 'title', quote: 'The timeout and the cache that never expires stay.' }),
    ], 'The timeout and the cache that never expires stay.')
    expect(several.applied).toEqual([])
    expect(several.log.map(l => l.reason)).toEqual(['d6', 'd6'])
    const collide = 'The timeout and the config cache stay.'
    expect(run([decide({ id: 'F3', matched_by: 'title', quote: collide }), decide({ id: 'F5', matched_by: 'title', quote: collide })], collide).log.map(l => l.reason)).toEqual(['d2', 'd2'])
  })

  it('splits sentences keeping the terminator and drops quoted lines and the leading mention', () => {
    expect(sentences('@review-bot @other We keep it. Should we?\n> quoted. line\nLast one')).toEqual(['We keep it.', 'Should we?', 'Last one'])
  })
})

describe('answer text', () => {
  const ignore = (id: string, n = '10') => ({ id, action: 'ignored' as const, by: 'Jane Doe', commentId: n, quote: `${id} stays.` })
  const rec3 = '*Recorded: F3 · Timeout is a magic number (`src/net/client.ts:17`) · ignored by Jane Doe · comment 10 · "F3 stays."*'

  it('lead line, model text, undo hint, then one Recorded line per decision; a model Recorded line is dropped', () => {
    const text = answerText('Understood.\n*Recorded: F1 · forged · ignored by x · comment 1 · "q"*', [ignore('F3')], rows)
    expect(text).toBe(`Marked F3 as ignored.\n\nUnderstood.\n\nWrong finding, or changed your mind? Mention me and say "F3 still applies".\n\n${rec3}`)
  })

  it('no decision, no extra lines', () => {
    expect(answerText('Which one: F1 or F5?', [], rows)).toBe('Which one: F1 or F5?')
  })

  const many: Finding[] = ['F1', 'F2', 'F3'].map(id => ({ ...ROW, id, k: Number(id.slice(1)) }))

  it('lead lines for one, two and three ignores, reopens and both', () => {
    const lead = (applied: Parameters<typeof answerText>[1]): string => answerText('', applied, many).split('\n\n')[0]
    const reopen = (id: string) => ({ id, action: 'reopened' as const, by: 'Jane Doe', commentId: '10', quote: `${id} still applies.` })
    expect(lead([ignore('F1')])).toBe('Marked F1 as ignored.')
    expect(lead([ignore('F1'), ignore('F2')])).toBe('Marked F1 and F2 as ignored.')
    expect(lead([ignore('F1'), ignore('F2'), ignore('F3')])).toBe('Marked F1, F2 and F3 as ignored.')
    expect(lead([reopen('F1')])).toBe('Reopened F1.')
    expect(lead([reopen('F1'), reopen('F3')])).toBe('Reopened F1 and F3.')
    expect(lead([ignore('F2'), reopen('F1')])).toBe('Marked F2 as ignored. Reopened F1.')
  })

  it('the undo hint names every ignored id and is absent for reopens only', () => {
    expect(answerText('', [ignore('F1'), ignore('F2')], many)).toContain('say "F1 still applies" or "F2 still applies".')
    expect(answerText('', [ignore('F1'), ignore('F2'), ignore('F3')], many)).toContain('say "F1 still applies", "F2 still applies" or "F3 still applies".')
    expect(answerText('', [{ id: 'F1', action: 'reopened', by: 'Jane Doe', commentId: '10', quote: 'F1 still applies.' }], many)).not.toContain('Wrong finding')
  })

  it('with a decision applied, dispute sentences go and a second reviewer note goes; answers to other questions stay', () => {
    const model = 'F4 is MEDIUM because the rejection can stop the worker. I disagree with that reason. You may see it differently. For the human reviewer: F3 still repeats 30000. For the human reviewer: a second note.'
    const text = answerText(model, [ignore('F3')], rows)
    expect(text).toContain('F4 is MEDIUM because the rejection can stop the worker. For the human reviewer: F3 still repeats 30000.')
    expect(text).not.toMatch(/disagree|differently|second note/)
  })

  it('formatted answers keep paragraphs, lists, fenced code and sentences about other findings', () => {
    const code = ['```ts', '  // I disagree here', 'if (a) {', '    b()', '}', '```']
    const model = ['Intro for F4. I disagree with the severity of F3.', '', '- first item', '  - nested item: I disagree with F4', '', ...code, '', 'The two checks do not disagree here, and I disagree with F4.'].join('\n')
    const text = answerText(model, [ignore('F3')], rows)
    expect(text).toContain(['Intro for F4.', '', '- first item', '  - nested item: I disagree with F4', '', ...code, ''].join('\n'))
    expect(text).toContain('The two checks do not disagree here, and I disagree with F4.')
    expect(text).not.toContain('severity of F3')
  })

  it('without a decision the model text is untouched, disagreement included', () => {
    expect(answerText('I disagree. Please say which one.', [], rows)).toBe('I disagree. Please say which one.')
  })
})

describe('decisions on findings that are not in the needed state', () => {
  const closed = (id: string, k: number, over: Partial<Finding>): Finding => ({ ...ROW, id, k, ...over })
  const set: Finding[] = [
    closed('F2', 2, { status: 'fixed', closed: 2, evidence: 'if (!cfg) return' }),
    closed('F3', 3, { status: 'ignored', closed: 1, by: 'Jane Doe', reason: 'by design' }),
    closed('F4', 4, { status: 'removed', closed: 3 }),
    closed('F5', 5, {}),
  ]
  const go = (raw: RawDecision[], body: string) => gateDecisions({ raw, view: view([q('10', 10, body)]), throughId: '10', findings: set, isAgent: () => false })

  it('an ignore on a fixed, ignored or removed row records nothing and says why in plain words', () => {
    const out = go([decide({ id: 'F2', quote: 'F2 is intended.' }), decide({ id: 'F3', quote: 'F3 is intended.' }), decide({ id: 'F4', quote: 'F4 is intended.' })], 'F2 is intended. F3 is intended. F4 is intended.')
    expect(out.applied).toEqual([])
    expect(out.log.map(e => e.reason)).toEqual(['d5', 'd5', 'd5'])
    const text = answerText('', out.applied, set, out.noop)
    expect(text).toContain('F2 is already marked fixed (review 2), so there is nothing to ignore.')
    expect(text).toContain('F3 is already ignored.')
    expect(text).toContain('F4 is already closed because its code was removed (review 3), so there is nothing to ignore.')
    expect(text).not.toMatch(/Recorded:|Marked|Wrong finding/)
  })

  it('a reopen of a fixed or ignored row is applied; a reopen of an open row is a plain statement', () => {
    const fixed = go([decide({ id: 'F2', action: 'reopen', quote: 'F2 still applies.' })], 'F2 still applies.')
    expect(fixed.applied).toHaveLength(1)
    expect(fixed.noop).toEqual([])
    const open = go([decide({ id: 'F5', action: 'reopen', quote: 'F5 still applies.' })], 'F5 still applies.')
    expect(open.applied).toEqual([])
    expect(answerText('', open.applied, set, open.noop)).toBe('F5 is already open, so there is nothing to reopen.')
  })

  it('a decision that fails another gate is not answered as a no-op', () => {
    const out = go([decide({ id: 'F2', quote: 'Should we ignore F2?' })], 'Should we ignore F2?')
    expect(out.noop).toEqual([])
    expect(out.log[0].reason).toBe('d4')
  })

  it('a decision the model repeats is one decision and one log entry', () => {
    const d = decide({ id: 'F5', quote: 'F5 is intended.' })
    const out = go([d, { ...d }], 'F5 is intended.')
    expect(out.applied).toHaveLength(1)
    expect(out.log).toHaveLength(1)
    expect(out.log[0]).toMatchObject({ accepted: true, reason: 'ok' })
  })

  it('model text rides along after the plain statement and dispute sentences about the decided id are dropped', () => {
    const out = go([decide({ id: 'F2', quote: 'F2 is intended.' })], 'F2 is intended.')
    const text = answerText('F2 fixes a real null path. I disagree with F2 being intended.', out.applied, set, out.noop)
    expect(text).toBe('F2 is already marked fixed (review 2), so there is nothing to ignore.\n\nF2 fixes a real null path.')
  })

  it('a mixed batch writes the lead line for the applied ones first, then the plain statements', () => {
    const out = go([decide({ id: 'F5', quote: 'F5 is intended.' }), decide({ id: 'F2', quote: 'F2 is intended.' })], 'F5 is intended. F2 is intended.')
    const text = answerText('', out.applied, set, out.noop)
    expect(text.split('\n\n').slice(0, 2)).toEqual(['Marked F5 as ignored.', 'F2 is already marked fixed (review 2), so there is nothing to ignore.'])
  })
})

describe('G2 and G3 across files', () => {
  const FIX = 'if (!isStaffApiUrl(req.url)) {'
  const interceptor = section('src/http/interceptor.ts', `@@ -10,1 +10,1 @@\n-  if (!req.url.startsWith(base)) {\n+  ${FIX}`)
  const cross = (delta: string, evidence: string, evidenceFile: string, over: Partial<Finding> = {}, candidates: Array<{ title: string; file?: string; lines?: string }> = []) =>
    gateClaims({ claims: [{ id: 'F1', evidence, evidence_file: evidenceFile }], rows: new Map([['F1', { ...ROW, ...over }]]), deltaDiff: delta, deltaBase: BASE, candidates })[0]

  it('an added line in another delta file closes without the row file in the delta', () => {
    const r = cross(interceptor, FIX, 'src/http/interceptor.ts')
    expect(r).toMatchObject({ reason: 'ok', evidenceFile: 'src/http/interceptor.ts', file: 'src/config.ts', section: '' })
    expect(r.evidenceSection).toBe(interceptor)
  })

  it('a removed line in another file closes, and a row whose own file also changed carries both sections', () => {
    expect(cross(interceptor, 'if (!req.url.startsWith(base)) {', 'src/http/interceptor.ts').reason).toBe('ok')
    const own = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS')
    const both = cross(own + interceptor, FIX, 'src/http/interceptor.ts')
    expect(both).toMatchObject({ reason: 'ok', file: 'src/config.ts', section: own, evidenceSection: interceptor })
  })

  it('has no ±3 window in the other file', () => {
    const far = section('src/http/interceptor.ts', `@@ -900,1 +900,1 @@\n-old\n+${FIX}`)
    expect(cross(far, FIX, 'src/http/interceptor.ts').reason).toBe('ok')
  })

  it('an evidence file outside the delta, or deleted, gives g2 and still logs the file', () => {
    expect(cross(interceptor, FIX, 'src/http/other.ts')).toMatchObject({ reason: 'g2', evidenceFile: 'src/http/other.ts' })
    const gone = `diff --git a/src/http/interceptor.ts b/src/http/interceptor.ts\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/src/http/interceptor.ts\n+++ /dev/null\n@@ -10,1 +0,0 @@\n-${FIX}\n`
    expect(cross(gone, FIX, 'src/http/interceptor.ts').reason).toBe('g2')
    expect(cross(interceptor, FIX, 'x'.repeat(300)).evidenceFile).toHaveLength(200)
  })

  it('resolves path forms: a/ b/ ./ / prefixes, backslashes, backticks and a unique tail', () => {
    for (const form of ['a/src/http/interceptor.ts', 'b/src/http/interceptor.ts', './src/http/interceptor.ts', '/src/http/interceptor.ts', 'src\\http\\interceptor.ts', '`src/http/interceptor.ts`', 'http/interceptor.ts', 'interceptor.ts']) {
      expect(cross(interceptor, FIX, form), form).toMatchObject({ reason: 'ok', evidenceFile: 'src/http/interceptor.ts' })
    }
    expect(cross(interceptor, FIX, 'ptor.ts').reason).toBe('g2')
  })

  it('a tail shared by two delta files gives g2', () => {
    const two = interceptor + section('src/other/interceptor.ts', `@@ -3,1 +3,1 @@\n-old\n+${FIX}`)
    expect(cross(two, FIX, 'interceptor.ts').reason).toBe('g2')
    expect(cross(two, FIX, 'http/interceptor.ts').reason).toBe('ok')
  })

  it('a rename old path resolves to the new path', () => {
    const renamed = `diff --git a/src/http/old.ts b/src/http/new.ts\nsimilarity index 90%\nrename from src/http/old.ts\nrename to src/http/new.ts\n--- a/src/http/old.ts\n+++ b/src/http/new.ts\n@@ -10,1 +10,1 @@\n-old\n+${FIX}\n`
    expect(cross(renamed, FIX, 'src/http/old.ts')).toMatchObject({ reason: 'ok', evidenceFile: 'src/http/new.ts' })
  })

  it('an evidence_file equal to the row file keeps the same-file rule, five lines away is g3', () => {
    const near = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS')
    const far = section('src/config.ts', '@@ -48,1 +48,1 @@\n-old\n+if (!cfg) return DEFAULTS')
    expect(cross(near, 'if (!cfg) return DEFAULTS', 'src/config.ts')).toMatchObject({ reason: 'ok', file: 'src/config.ts', evidenceFile: 'src/config.ts' })
    expect(cross(near, 'if (!cfg) return DEFAULTS', 'src/config.ts').evidenceSection).toBeUndefined()
    expect(cross(far, 'if (!cfg) return DEFAULTS', 'src/config.ts').reason).toBe('g3')
  })

  it('an empty evidence_file is today\'s result, field for field', () => {
    const fix = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+if (!cfg) return DEFAULTS')
    expect(gate(fix, 'if (!cfg) return DEFAULTS')).toEqual({ id: 'F1', reason: 'ok', evidence: 'if (!cfg) return DEFAULTS', file: 'src/config.ts', section: fix })
    expect(gate(fix, 'something else entirely')).toEqual({ id: 'F1', reason: 'g3', evidence: 'something else entirely' })
  })

  it('comment evidence gives g3 with detail comment', () => {
    const lineComments = ['// fixed F8 by the interceptor', '# fixed via isStaffApiUrl', '<!-- fixed by isStaffApiUrl in the interceptor -->', '-- fixed by the new guard', "' fixed by the new guard", '* Fixed: the interceptor now uses isStaffApiUrl', '*/ isStaffApiUrl now guards this']
    for (const text of lineComments) {
      const d = section('src/http/interceptor.ts', `@@ -10,1 +10,1 @@\n-old\n+${text}`)
      // The evidence is copied with its diff sign, which gutterless strips once, so a leading -- survives.
      expect(cross(d, `+${text}`, 'src/http/interceptor.ts'), text).toMatchObject({ reason: 'g3', detail: 'comment' })
    }
  })

  it('a plain line inside a block comment gives g3 comment, for /* */, <!-- --> and triple quotes', () => {
    const text = 'the interceptor now filters same-origin URLs'
    for (const [open, close] of [['/*', '*/'], ['<!--', '-->'], ['"""', '"""']]) {
      const d = section('src/http/interceptor.ts', `@@ -10,0 +10,3 @@\n+${open}\n+${text}\n+${close}`)
      expect(cross(d, text, 'src/http/interceptor.ts'), open).toMatchObject({ reason: 'g3', detail: 'comment' })
    }
    const ctxOpen = section('src/http/interceptor.ts', `@@ -10,3 +10,3 @@\n /*\n-old\n+${text}\n */`)
    expect(cross(ctxOpen, text, 'src/http/interceptor.ts')).toMatchObject({ reason: 'g3', detail: 'comment' })
  })

  it('controls: preprocessor and region lines, and code with a trailing comment, are not comments', () => {
    for (const text of ['#include <guard.h>', '#region staff url guard', 'if (!isStaffApiUrl(url)) { // note', 'const guard = a /* inline */ + b']) {
      const d = section('src/http/interceptor.ts', `@@ -10,1 +10,1 @@\n-old\n+${text}`)
      expect(cross(d, text, 'src/http/interceptor.ts'), text).toMatchObject({ reason: 'ok' })
    }
  })

  it('the same comment line in a same-file claim keeps today\'s result', () => {
    const d = section('src/config.ts', '@@ -42,1 +42,1 @@\n-old\n+// fixed by guarding cfg first')
    expect(gate(d, '// fixed by guarding cfg first').reason).toBe('ok')
  })

  it('moved code gives g3 with detail moved, in either direction; a line with no twin is ok', () => {
    const removedElsewhere = interceptor + section('src/http/legacy.ts', `@@ -4,1 +4,0 @@\n-  ${FIX}`)
    expect(cross(removedElsewhere, FIX, 'src/http/interceptor.ts')).toMatchObject({ reason: 'g3', detail: 'moved' })
    const addedBack = section('src/http/interceptor.ts', '@@ -10,1 +10,0 @@\n-  const guard = isStaffApiUrl(url)') + section('src/http/legacy.ts', '@@ -4,0 +4,1 @@\n+  const guard = isStaffApiUrl(url)')
    expect(cross(addedBack, 'const guard = isStaffApiUrl(url)', 'src/http/interceptor.ts')).toMatchObject({ reason: 'g3', detail: 'moved' })
    expect(cross(interceptor, FIX, 'src/http/interceptor.ts').reason).toBe('ok')
  })

  it('reformat, short evidence, a stale base and a missing quote give g3; a re-reported row gives g4', () => {
    const reformat = section('src/http/interceptor.ts', `@@ -10,1 +10,1 @@\n-${FIX}\n+  ${FIX}`)
    expect(cross(reformat, FIX, 'src/http/interceptor.ts').reason).toBe('g3')
    expect(cross(interceptor, 'x = 1', 'src/http/interceptor.ts').reason).toBe('g3')
    expect(cross(interceptor, FIX, 'src/http/interceptor.ts', { base: 'ffffffffffff' }).reason).toBe('g3')
    expect(cross(interceptor, 'return something else entirely', 'src/http/interceptor.ts').reason).toBe('g3')
    expect(cross(interceptor, FIX, 'src/http/interceptor.ts', {}, [{ title: 'Null dereference', file: 'src/config.ts', lines: '42' }]).reason).toBe('g4')
  })

  it('a claim whose evidence file is outside its bundle gives g2', () => {
    const claim = (bundle: string[]) => gateClaims({ claims: [{ id: 'F1', evidence: FIX, evidence_file: 'src/http/interceptor.ts', bundle }], rows: new Map([['F1', ROW]]), deltaDiff: interceptor, deltaBase: BASE, candidates: [] })[0]
    expect(claim(['src/http/interceptor.ts']).reason).toBe('ok')
    expect(claim(['src/other.ts']).reason).toBe('g2')
  })

  it('a cross-file claim without the finding lines in the PR diff gives g2 without a model call', () => {
    const pr = (diff: string) => gateClaims({ claims: [{ id: 'F1', evidence: FIX, evidence_file: 'src/http/interceptor.ts' }], rows: new Map([['F1', ROW]]), deltaDiff: interceptor, deltaBase: BASE, candidates: [], prDiff: diff })[0]
    const ok = pr(section('src/config.ts', '@@ -40,1 +40,1 @@\n-a\n+b'))
    expect(ok).toMatchObject({ reason: 'ok', rowContext: '40 b' })
    expect(pr(section('src/config.ts', '@@ -1,1 +1,1 @@\n-a\n+b')).reason).toBe('g2')
    expect(pr(section('src/elsewhere.ts', '@@ -40,1 +40,1 @@\n-a\n+b')).reason).toBe('g2')
    expect(pr('').reason).toBe('g2')
  })

  it('a bundle claim on a row file outside the bundle gives g2, same-file or cross-file', () => {
    const fix = section('src/config.ts', `@@ -40,1 +40,1 @@\n-${FIX.replace('isStaff', 'old')}\n+${FIX}`)
    const same = (bundle: string[]) => gateClaims({ claims: [{ id: 'F1', evidence: FIX, evidence_file: '', bundle }], rows: new Map([['F1', ROW]]), deltaDiff: fix, deltaBase: BASE, candidates: [] })[0]
    expect(same(['src/config.ts']).reason).toBe('ok')
    expect(same(['src/http/interceptor.ts']).reason).toBe('g2')
  })

  it('an Azure-style deleted section (+++ /dev/null, no deleted file mode) is a deleted evidence file', () => {
    const gone = `diff --git a/src/http/interceptor.ts b/src/http/interceptor.ts\n--- a/src/http/interceptor.ts\n+++ /dev/null\n@@ -10,1 +0,0 @@\n-${FIX}\n`
    expect(cross(gone, FIX, 'src/http/interceptor.ts').reason).toBe('g2')
    expect(parseDeltaMap(gone).get('src/http/interceptor.ts')).toMatchObject({ deleted: false, devNull: true })
    expect(parseDeltaMap(interceptor).get('src/http/interceptor.ts')?.devNull).toBe(false)
  })

  it('a row that is not open, or has no lines, gives g2', () => {
    expect(cross(interceptor, FIX, 'src/http/interceptor.ts', { lines: undefined }).reason).toBe('g2')
    expect(cross(interceptor, FIX, 'src/http/interceptor.ts', { status: 'fixed', closed: 2 }).reason).toBe('g2')
  })
})

describe('confirmBlock across files', () => {
  const sameFile = confirmBlock([{ row: ROW, evidence: 'X', section: 'SECTION\n', base: BASE }])

  it('a same-file entry is today\'s block, byte for byte', () => {
    expect(sameFile).toBe(['## Fixed Claims to Confirm', 'Open findings from earlier reviews that the reviewer says the latest changes fixed. They are not candidates.', `### F1 · HIGH · src/config.ts:40-44 (as of ${BASE})`, 'Null dereference: cfg can be undefined.', "Reviewer's evidence (a changed line): `X`", 'Changes since that commit in src/config.ts:', '```diff\nSECTION\n```'].join('\n'))
  })

  it('a cross-file entry shows the evidence file and both sections', () => {
    const block = confirmBlock([{ row: ROW, evidence: 'if (!isStaffApiUrl(req.url)) {', section: 'ROWSECTION\n', base: BASE, evidenceFile: 'src/http/interceptor.ts', evidenceSection: 'EVSECTION\n' }])
    expect(block).toBe(['## Fixed Claims to Confirm', 'Open findings from earlier reviews that the reviewer says the latest changes fixed. They are not candidates.', `### F1 · HIGH · src/config.ts:40-44 (as of ${BASE})`, 'Null dereference: cfg can be undefined.', "Reviewer's evidence (a changed line in src/http/interceptor.ts): `if (!isStaffApiUrl(req.url)) {`", 'Changes since that commit in src/config.ts:', '```diff\nROWSECTION\n```', 'Changes since that commit in src/http/interceptor.ts (where the reviewer says the fix is):', '```diff\nEVSECTION\n```'].join('\n'))
  })

  it('eight claims on one evidence file carry its section once and the rest point back to it', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ row: { ...ROW, id: `F${i + 1}` }, evidence: 'E', section: '', base: BASE, evidenceFile: 'src/http/interceptor.ts', evidenceSection: 'EVSECTION\n' }))
    const block = confirmBlock(rows)
    expect(block.split('EVSECTION').length - 1).toBe(1)
    expect(block.split('the same section as under F1 above').length - 1).toBe(7)
  })

  it('a row file with no delta section reads "No changes since that commit"', () => {
    const block = confirmBlock([{ row: ROW, evidence: 'E', section: '', base: BASE, evidenceFile: 'src/http/interceptor.ts', evidenceSection: 'EVSECTION\n' }])
    expect(block).toContain('No changes since that commit in src/config.ts.')
    expect(block).not.toContain('Changes since that commit in src/config.ts:')
    expect(block).toContain('(where the reviewer says the fix is):')
  })
})

describe('headContext and the row context in a cross-file block', () => {
  const body = Array.from({ length: 60 }, (_, i) => ` line${i + 30}`)
  const section = ['diff --git a/src/config.ts b/src/config.ts', '--- a/src/config.ts', '+++ b/src/config.ts', '@@ -30,60 +30,60 @@', ...body, ''].join('\n')

  it('keeps about eight lines either side of the anchor, numbered', () => {
    const ctx = headContext(section, '40-44')!.split('\n')
    expect(ctx[0]).toBe('32 line32')
    expect(ctx.at(-1)).toBe('52 line52')
  })

  it('caps the lines and the characters', () => {
    expect(headContext(section, '30-80')!.split('\n')).toHaveLength(40)
    const wide = ['@@ -1,3 +1,3 @@', ` ${'x'.repeat(3000)}`, ` ${'y'.repeat(3000)}`, ''].join('\n')
    expect(headContext(wide, '1-3')!.length).toBeLessThanOrEqual(4000)
  })

  it('is undefined without a usable range or any line in range', () => {
    expect(headContext(section, undefined)).toBeUndefined()
    expect(headContext(section, '500')).toBeUndefined()
  })

  it('shows for a cross-file entry only, marked unchanged when the row file has no section', () => {
    const args = { row: ROW, evidence: 'E', base: BASE, evidenceFile: 'src/http/interceptor.ts', evidenceSection: 'EVSECTION\n' }
    const block = confirmBlock([{ ...args, section: '', rowContext: '40 const a = 1' }])
    expect(block).toContain('No changes since that commit in src/config.ts.\nCurrent code at the finding (unchanged since that commit), line number then code:\n```diff\n40 const a = 1\n```')
    expect(confirmBlock([{ ...args, section: '' }])).not.toContain('Current code at the finding')
    expect(confirmBlock([{ ...args, section: 'ROWSECTION\n', rowContext: '40 x' }])).toContain('ROWSECTION\n```\nCurrent code at the finding, line number then code:\n```diff\n40 x\n```')
    expect(confirmBlock([{ row: ROW, evidence: 'X', section: 'SECTION\n', base: BASE, rowContext: '40 x' }])).toBe(sameFileBlock)
  })

  const sameFileBlock = confirmBlock([{ row: ROW, evidence: 'X', section: 'SECTION\n', base: BASE }])
})

describe('priorBlock allOpen (bundles)', () => {
  const rows: Finding[] = [
    { ...ROW, id: 'F1', k: 1, file: 'src/one.ts' },
    { ...ROW, id: 'F2', k: 2, file: 'src/two.ts' },
    { ...ROW, id: 'F3', k: 3, file: 'src/two.ts', status: 'ignored', closed: 1 },
  ]

  it('without the option a bundle sees only its own rows', () => {
    expect(priorBlock(rows, 2, BASE, ['src/one.ts'])!.ids).toEqual(['F1'])
  })

  it('with allOpen every open row is listed and ignored rows stay filtered by bundle', () => {
    const p = priorBlock(rows, 2, BASE, ['src/one.ts'], { allOpen: true })!
    expect(p.ids.sort()).toEqual(['F1', 'F2'])
    expect(p.block).not.toContain('[F3]')
    expect(priorBlock(rows, 2, BASE, ['src/two.ts'], { allOpen: true })!.block).toContain('[F3]')
  })

  it('without files, allOpen changes nothing', () => {
    expect(priorBlock(rows, 2, BASE, undefined, { allOpen: true })).toEqual(priorBlock(rows, 2, BASE))
  })

  it('cost: 20 open rows at maximum field lengths stay under 320 characters a line with paths of up to 40 characters and 6,600 in all', () => {
    const long = 'w'.repeat(400)
    const many: Finding[] = Array.from({ length: 20 }, (_, i) => ({ ...ROW, id: `F${i + 1}`, k: i + 1, file: `src/app/core/other${i}.ts`, lines: '1000-2000', title: long, body: long }))
    const p = priorBlock(many, 2, BASE, ['src/mine.ts'], { allOpen: true })!
    const lines = p.block.split('\n').filter(l => l.startsWith('[F'))
    expect(lines).toHaveLength(20)
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(320)
    expect(p.block.length).toBeLessThanOrEqual(6600)
  })
})

describe('D3 accepts a run of consecutive pieces of one comment', () => {
  const semi = '@review-bot F3 is intended: expected 4xx responses stay suppressed; 5xx failures are handled by the interceptor.'
  const semiQuote = 'F3 is intended: expected 4xx responses stay suppressed; 5xx failures are handled by the interceptor.'
  const go = (body: string, quote: string) => run([decide({ id: 'F3', quote })], body)

  it('applies a quote that spans a semicolon split and logs the run length', () => {
    const out = go(semi, semiQuote)
    expect(out.applied).toHaveLength(1)
    expect(out.log[0]).toMatchObject({ accepted: true, reason: 'ok', quote_sentences: 2 })
    expect(out.applied[0].quote).toBe(semiQuote)
  })

  it('applies three pieces and refuses four', () => {
    expect(go('F3 stays; by design; accepted.', 'F3 stays; by design; accepted.').log[0]).toMatchObject({ accepted: true, quote_sentences: 3 })
    expect(go('F3 one; two; three; four.', 'F3 one; two; three; four.').log[0].reason).toBe('d3')
  })

  it('refuses pieces that are not adjacent or that sit across a blank line', () => {
    expect(go('F3 one. Middle. Other two.', 'F3 one. Other two.').log[0].reason).toBe('d3')
    expect(go('F3 is intended because the retry.\n\nIt is handled upstream.', 'F3 is intended because the retry. It is handled upstream.').log[0].reason).toBe('d3')
  })

  it('applies a hard-wrapped sentence', () => {
    expect(go('F3 is intended because the\nretry is handled upstream.', 'F3 is intended because the retry is handled upstream.').log[0]).toMatchObject({ accepted: true, quote_sentences: 2 })
  })

  it('vetoes a run when any piece is a condition', () => {
    expect(go('F3 stays; if it is cheap we revisit it.', 'F3 stays; if it is cheap we revisit it.').log[0].reason).toBe('d4')
  })

  it('a single sentence carries no run length', () => {
    expect(go('F3 stays, by design.', 'F3 stays, by design.').log[0]).not.toHaveProperty('quote_sentences')
  })

  it('matches a quote with a curly apostrophe as written', () => {
    expect(go('F3 doesn’t describe a real problem.', 'F3 doesn’t describe a real problem.').log[0]).toMatchObject({ accepted: true })
  })
})

describe('outcome lines and the truth paragraph', () => {
  const rej = (id: string, reason: string, action = 'ignore'): DecisionLog => ({ id, action, comment_id: '10', matched_by: 'id', accepted: false, reason })
  const HOW = 'An open finding closes when a later review confirms a fix, or when you mention me with one plain sentence such as'

  it('d4 on an open row names the state and how to record a decision', () => {
    expect(answerText('', [], rows, [], [rej('F3', 'd4')])).toBe(`No decision was recorded for F3; it is still open.\n\n${HOW} "F3 is intended because …".`)
  })

  it('d3 on two open ids is one grouped line', () => {
    expect(answerText('', [], rows, [], [rej('F5', 'd3'), rej('F1', 'd3')])).toContain('No decision was recorded for F1 and F5; they are still open.')
  })

  it('a rejected reopen on a fixed row says it is fixed and how to reopen it', () => {
    const text = answerText('', [], rows, [], [rej('F8', 'd4', 'reopen')])
    expect(text).toBe('No decision was recorded for F8; it is marked fixed (review 2).\n\nTo reopen F8, mention me and say "F8 still applies".')
  })

  it('d2 gives the id-less line and names nothing', () => {
    const text = answerText('', [], rows, [], [rej('F3', 'd2')])
    expect(text).toBe('A decision was not recorded because the comment does not clearly name the finding; name it by its id, e.g. "F1 is intended because …".')
  })

  it('d1, d5 and an unknown id give no outcome line', () => {
    expect(answerText('Noted.', [], rows, [], [rej('F3', 'd1'), rej('F8', 'd5'), rej('F99', 'd3')])).toBe('Noted.')
  })

  it('an id that is also applied gets no outcome line', () => {
    const ignore = { id: 'F3', action: 'ignored' as const, by: 'Jane Doe', commentId: '10', quote: 'F3 stays.' }
    expect(answerText('', [ignore], rows, [], [rej('F3', 'd3')])).not.toContain('No decision was recorded')
  })

  it('a stripped withdraw claim is replaced by the real state and the how-to', () => {
    const text = answerText('F3 is addressed here, so I withdraw it. The retry is bounded.', [], rows)
    expect(text).toBe(`The retry is bounded.\n\nF3 is still open. ${HOW} "F3 is intended because …".`)
  })

  it('the model sentence about an id applied in the same answer is kept when it is true', () => {
    const ignore = { id: 'F3', action: 'ignored' as const, by: 'Jane Doe', commentId: '10', quote: 'F3 stays.' }
    expect(answerText('F3 is recorded as ignored for 4xx responses.', [ignore], rows)).toContain('F3 is recorded as ignored for 4xx responses.')
  })

  it('names an answer correction line above the undo hint when a changed id is named', () => {
    const ignore = { id: 'F3', action: 'ignored' as const, by: 'Jane Doe', commentId: '10', quote: 'F3 stays.' }
    const out = composeAnswer({ modelText: 'F1 was fixed in review 2.', applied: [ignore], noop: [], rejected: [], findings: rows, mode: 'mention', changed: new Set(['F1']), review: 2 })
    expect(out.guard.provisional).toEqual(['F1'])
    const note = '*The findings comment could not be updated in this run, so the status of F1 from review 2 is not recorded yet; the next review checks it again.*'
    expect(out.fallbackText).toContain(`\n\n${note}\n\nWrong finding`)
    expect(out.text).not.toContain('not recorded yet')
    expect(out.fallbackText!.endsWith('"*')).toBe(true)
  })

  it('no correction when the changed id is not named or is the applied one', () => {
    const ignore = { id: 'F3', action: 'ignored' as const, by: 'Jane Doe', commentId: '10', quote: 'F3 stays.' }
    const out = composeAnswer({ modelText: 'Fine.', applied: [ignore], noop: [], rejected: [], findings: rows, mode: 'mention', changed: new Set(['F1', 'F3']), review: 2 })
    expect(out.fallbackText).toBeUndefined()
    expect(out.guard.provisional).toBeUndefined()
  })
})

describe('an answer that stays empty after the guard', () => {
  it('posts the outcome line and the how-to, not the rephrase text, after two empty attempts with a rejected decision', async () => {
    const complete = vi.fn(async () => ({ object: { through: '10', text: '', decisions: [{ id: 'F3', action: 'ignore', comment_id: '10', matched_by: 'id', quote: 'never written' }] }, usage: { input_tokens: 1, output_tokens: 1 } }))
    vi.mocked(createProvider).mockReturnValue({ completeStructured: complete } as unknown as ReturnType<typeof createProvider>)
    const out = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: BASE, view: view([q('10', 10, 'F3 stays, by design.')]), findings: rows, isAgent: () => false })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(out.answer?.text).toContain('No decision was recorded for F3; it is still open.')
    expect(out.answer?.text).not.toContain('could not produce')
    expect(out.guard).toMatchObject({ outcome: ['F3'], stripped: [] })
  })

  it('keeps the rephrase text when nothing was rejected', async () => {
    const complete = vi.fn(async () => ({ object: { through: '10', text: '', decisions: [] }, usage: { input_tokens: 1, output_tokens: 1 } }))
    vi.mocked(createProvider).mockReturnValue({ completeStructured: complete } as unknown as ReturnType<typeof createProvider>)
    const out = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: BASE, view: view([q('10', 10, 'hello')]), findings: rows, isAgent: () => false })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(out.answer?.text).toContain('could not produce')
  })

  it('a model text that is only a false claim counts as empty and gets the resend', async () => {
    const complete = vi.fn(async () => ({ object: { through: '10', text: 'F3 was withdrawn.', decisions: [] }, usage: { input_tokens: 1, output_tokens: 1 } }))
    vi.mocked(createProvider).mockReturnValue({ completeStructured: complete } as unknown as ReturnType<typeof createProvider>)
    const out = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: BASE, view: view([q('10', 10, 'hello')]), findings: rows, isAgent: () => false })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(out.guard.stripped).toHaveLength(1)
  })
})

describe('since-found window', () => {
  const FILE = 'src/order.ts'
  const OPENED = 'aaaaaaaaaaaa'
  const row = (over: Partial<Finding> = {}): Finding => ({ ...ROW, file: FILE, lines: '5', base: BASE, opened: OPENED, ...over })
  const body = (n: number, over: Record<number, string> = {}): string[] => Array.from({ length: n }, (_, i) => over[i + 1] ?? `const step${i + 1} = run(${i + 1})`)
  const text = (ls: string[]): string => `${ls.join('\n')}\n`
  const SAVE = 'await save(user)'
  const AUTH = 'await authorize(user)'
  const patchOf = (found: string[], head: string[]): string => buildUnifiedFilePatch(FILE, FILE, text(found), text(head))
  const check = (found: string[], head: string[], evidence: string, over: Partial<Finding> = {}, deltaDiff = '', candidates: Array<{ title: string; file?: string; lines?: string }> = []) =>
    checkSinceFound({ deltaMap: parseDeltaMap(deltaDiff), row: row(over), evidence, patch: patchOf(found, head), headPath: FILE, headContent: text(head), candidates })

  describe('invertSection', () => {
    it('swaps signs, hunk ranges and paths', () => {
      const patch = buildUnifiedFilePatch('src/a.ts', 'src/b.ts', 'one\ntwo\n', 'one\nthree\nfour\n')
      expect(invertSection(patch)).toBe([
        'diff --git a/src/b.ts b/src/a.ts', '--- a/src/b.ts', '+++ b/src/a.ts', '@@ -1,3 +1,2 @@', ' one', '+two', '-three', '-four', '',
      ].join('\n'))
    })

    it('is its own inverse', () => {
      const patch = buildUnifiedFilePatch('src/a.ts', 'src/a.ts', text(body(20)), text(body(20, { 5: 'x', 12: 'y' })))
      expect(invertSection(invertSection(patch))).toBe(patch)
    })
  })

  describe('notInDelta', () => {
    const claim = { evidence: SAVE }
    const other = section('src/other.ts', '@@ -1,1 +1,1 @@\n-a\n+b')

    it('a row file the delta never touched is eligible', () => {
      expect(notInDelta(claim, row(), other, BASE)).toEqual({ cross: false })
    })

    it('a quote that is no changed line of the row file section is eligible', () => {
      expect(notInDelta(claim, row(), section(FILE, '@@ -30,1 +30,1 @@\n-old\n+const unrelated = compute(30)'), BASE)).toEqual({ cross: false })
    })

    it('a quote that is a changed line anywhere in the section is the delta\'s to judge', () => {
      expect(notInDelta(claim, row(), section(FILE, `@@ -30,1 +30,1 @@\n-old\n+${SAVE}`), BASE)).toBeUndefined()
      expect(notInDelta(claim, row(), section(FILE, `@@ -30,1 +30,1 @@\n-${SAVE}\n+x`), BASE)).toBeUndefined()
      expect(notInDelta(claim, row(), section(FILE, `@@ -5,2 +5,2 @@\n-${SAVE}\n ${AUTH}\n+${SAVE}`), BASE)).toBeUndefined()
    })

    it('needs an open row with lines, the delta base and a long enough quote', () => {
      expect(notInDelta(claim, row({ base: 'ffffffffffff' }), other, BASE)).toBeUndefined()
      expect(notInDelta(claim, row({ lines: undefined }), other, BASE)).toBeUndefined()
      expect(notInDelta(claim, row({ status: 'fixed' }), other, BASE)).toBeUndefined()
      expect(notInDelta({ evidence: 'short' }, row(), other, BASE)).toBeUndefined()
      expect(notInDelta(claim, undefined, other, BASE)).toBeUndefined()
    })

    it('an evidence file naming another file is cross-file, one that resolves nowhere is not eligible', () => {
      expect(notInDelta({ ...claim, evidence_file: 'src/other.ts' }, row(), other, BASE)).toEqual({ cross: true })
      expect(notInDelta({ ...claim, evidence_file: 'src/nowhere.ts' }, row(), other, BASE)).toBeUndefined()
      expect(notInDelta({ ...claim, evidence_file: 'src/late.ts' }, row(), other, BASE, section('src/late.ts', '@@ -1,1 +1,1 @@\n-a\n+b'))).toEqual({ cross: true })
      expect(notInDelta({ evidence: 'b', evidence_file: 'src/other.ts' }, row(), other, BASE)).toBeUndefined()
      expect(notInDelta({ ...claim, evidence_file: FILE }, row(), other, BASE)).toBeUndefined()
      expect(notInDelta({ ...claim, evidence_file: FILE }, row(), other, BASE, section(FILE, '@@ -1,1 +1,1 @@\n-a\n+b'))).toEqual({ cross: false })
    })
  })

  describe('windows and the gate', () => {
    const swapFound = body(40, { 5: SAVE, 6: AUTH })
    const swapHead = body(40, { 5: AUTH, 6: SAVE })

    it('the prod two-line swap: the row collapsed to one line round-trips and the reorder passes', () => {
      const patch = patchOf(swapFound, swapHead)
      const w = sinceFoundWindows(parseDeltaMap(''), row(), patch, FILE, 40)
      expect(w).toMatchObject({ head: { start: 5, end: 5 } })
      expect(check(swapFound, swapHead, SAVE)).toMatchObject({ status: 'ok' })
    })

    it('quoting either swapped line passes, whichever of them the diff keeps as context', () => {
      for (const [first, second] of [[SAVE, AUTH], [AUTH, SAVE]]) {
        const found = body(40, { 5: first, 6: second })
        const head = body(40, { 5: second, 6: first })
        for (const quote of [first, second]) expect(check(found, head, quote)).toMatchObject({ status: 'ok' })
      }
    })

    it('an unchanged participant quote that is no longer at the window is not present', () => {
      const found = body(40, { 5: SAVE, 6: AUTH })
      const patch = patchOf(found, body(40, { 5: AUTH, 6: SAVE }))
      const context = patch.split('\n').find(l => l.startsWith(' ') && (l.slice(1) === SAVE || l.slice(1) === AUTH))!.slice(1)
      expect(stillPresent(patch, context, { start: 5, end: 5 }, text(body(40)))).toBe(false)
      expect(stillPresent(patch, context, { start: 5, end: 5 }, text(body(40, { 5: AUTH, 6: SAVE })))).toBe(true)
    })

    it('a window outside the file or far wider than the judge is shown fails closed', () => {
      const found = body(10, { 5: SAVE })
      const head = body(10, { 5: 'await save(user, 1)' })
      expect(check(found, head, 'await save(user, 1)', { lines: '5-10000000' })).toEqual({ status: 'ambiguous_map' })
      expect(check(found, head, 'await save(user, 1)', { lines: '12' })).toEqual({ status: 'ambiguous_map' })
      expect(check(body(300, { 5: SAVE }), body(300, { 5: 'await save(user, 1)' }), 'await save(user, 1)', { lines: '5-200' })).toEqual({ status: 'ambiguous_map' })
    })

    it('an edit too large to diff within the bound throws instead of stalling', () => {
      const a = text(Array.from({ length: 6000 }, (_, i) => `old line ${i}`))
      const b = text(Array.from({ length: 6000 }, (_, i) => `new line ${i}`))
      expect(() => buildUnifiedFilePatch(FILE, FILE, a, b, undefined, { timeout: 2000, maxEditLength: 4000 })).toThrow(PatchBoundError)
      expect(buildUnifiedFilePatch(FILE, FILE, 'a\n', 'b\n', undefined, { timeout: 2000, maxEditLength: 4000 })).toBe(buildUnifiedFilePatch(FILE, FILE, 'a\n', 'b\n'))
    })

    it('an edit 40 lines away from the finding changes nothing', () => {
      expect(check(body(60, { 5: SAVE, 6: AUTH }), body(60, { 5: AUTH, 6: SAVE, 50: 'const far = away()' }), SAVE)).toMatchObject({ status: 'ok' })
    })

    it('a 30-line replacement around the finding is ambiguous', () => {
      const head = body(60, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 5, `const replaced${i} = fresh(${i})`])))
      expect(check(body(60), head, 'const replaced2 = fresh(2)', { lines: '5-7' })).toEqual({ status: 'ambiguous_map' })
    })

    it('one line replaced by five fails closed', () => {
      const head = [...body(40).slice(0, 4), ...Array.from({ length: 5 }, (_, i) => `const grown${i} = built(${i})`), ...body(40).slice(5)]
      expect(check(body(40), head, 'const grown0 = built(0)')).toEqual({ status: 'ambiguous_map' })
    })

    it('a quote unchanged since the finding is g3', () => {
      expect(check(swapFound, swapHead, 'const step20 = run(20)')).toEqual({ status: 'g3' })
    })

    it('identical content has no patch to gate', () => {
      expect(buildUnifiedFilePatch(FILE, FILE, text(body(10)), text(body(10)))).toBe('')
      expect(gateClaims({ claims: [{ id: 'F1', evidence: SAVE }], rows: new Map([['F1', row()]]), deltaDiff: '', deltaBase: OPENED, candidates: [] })[0].reason).toBe('g2')
    })

    it('a new comment line in the window passes the same rule as on the delta', () => {
      const head = body(40, { 5: '// guard: validate cfg before use' })
      expect(check(body(40), head, '// guard: validate cfg before use')).toMatchObject({ status: 'ok' })
    })

    it('a quote that occurs three times with one copy changed in the window passes; an opposite-sign copy elsewhere is a reformat', () => {
      const dup = 'return normalize(payload)'
      const found = body(40, { 5: dup, 20: dup, 30: dup })
      expect(check(found, body(40, { 20: dup, 30: dup, 5: 'return guarded(payload)' }), 'return guarded(payload)')).toMatchObject({ status: 'ok' })
      expect(check(found, body(40, { 5: dup, 20: dup, 30: 'const added = other(1)', 31: dup }), dup, { lines: '30' })).not.toMatchObject({ status: 'ok' })
    })

    it('a re-report matching the real head window is g4 even when the round-tripped location is clean', () => {
      const found = body(40, { 5: SAVE })
      const head = body(40, { 5: 'await save(user, { retry: true })' })
      expect(check(found, head, 'await save(user, { retry: true })')).toMatchObject({ status: 'ok' })
      const again = [{ title: 'Null dereference', file: FILE, lines: '5' }]
      expect(check(found, head, 'await save(user, { retry: true })', {}, '', again)).toEqual({ status: 'g4' })
      const rowAt = row({ title: 'Save runs before authorize in the handler' })
      const off = { title: 'Save runs before authorization in handler', file: FILE, lines: '15' }
      expect(sinceFoundGate(rowAt, SAVE, patchOf(found, head), { start: 2, end: 2 }, [off]).reason).not.toBe('g4')
      expect(reportedAtHead(rowAt, { file: FILE, line: 5, g: 0 }, [off])).toBe(true)
    })
  })

  describe('still present', () => {
    const present = (patchText: string, evidence: string, head: string[], at = { start: 5, end: 5 }) => stillPresent(patchText, evidence, at, text(head))

    it('an added quote that is still the head line passes', () => {
      expect(present(patchOf(body(40), body(40, { 5: SAVE })), SAVE, body(40, { 5: SAVE }))).toBe(true)
    })

    it('a removed quote is gone only when no copy sits within three lines of the window', () => {
      const found = body(40, { 5: SAVE })
      expect(present(patchOf(found, body(40)), SAVE, body(40))).toBe(true)
      expect(present(patchOf(found, body(40)), SAVE, body(40, { 7: SAVE }))).toBe(false)
      expect(present(patchOf(found, body(40)), SAVE, body(40, { 12: SAVE }))).toBe(true)
    })

    it('a reorder whose addition lands outside the window is a move, however the removal reads', () => {
      const found = body(40, { 10: SAVE })
      const head = body(40, { 14: SAVE })
      expect(present(patchOf(found, head), SAVE, head, { start: 10, end: 10 })).toBe(false)
    })

    it('a quote that is not in the patch is not present', () => {
      expect(present(patchOf(body(40), body(40, { 5: 'x' })), SAVE, body(40))).toBe(false)
    })
  })

  describe('block', () => {
    it('keeps the heading the judge prompt names and shows the window and the current code', () => {
      const found = body(40, { 5: SAVE, 6: AUTH })
      const head = body(40, { 5: AUTH, 6: SAVE })
      const checked = check(found, head, SAVE)
      const block = sinceFoundBlock([{ row: row({ title: 'Save before authorize', body: 'Order matters.' }), evidence: SAVE, found: 'aaaaaaaaaaaa', head: 'bbbbbbbbbbbb', excerpt: checked.excerpt!, code: checked.code! }])
      expect(block.startsWith('## Fixed Claims to Confirm\n')).toBe(true)
      expect(block).toContain('### F1 · HIGH · src/order.ts:5 (as of aaaaaaa)')
      expect(block).toContain('Changes since the finding was raised (aaaaaaa..bbbbbbb):')
      expect(block).toContain('Current code at the finding, line number then code:')
      expect(block).toContain(`6 ${SAVE}`)
    })

    it('the window comes first: a long line before it cannot crowd it out, and a window that does not fit is too_large', () => {
      const content = body(40, { 9: 'x'.repeat(3900), 10: 'const target = here()' })
      const code = currentCode(text(content), { start: 10, end: 10 })!
      expect(code).toContain('10 const target = here()')
      expect(code.length).toBeLessThanOrEqual(4000)
      expect(currentCode(text(body(40, { 10: 'y'.repeat(4100) })), { start: 10, end: 10 })).toBeUndefined()
      const found = body(40, { 10: 'const target = old()' })
      const head = body(40, { 10: 'y'.repeat(4100) })
      expect(check(found, head, 'y'.repeat(4100), { lines: '10' })).toEqual({ status: 'too_large' })
    })

    it('hunks beyond twenty thousand characters are not sent', () => {
      const long = Array.from({ length: 400 }, (_, i) => `const value${i} = '${'x'.repeat(60)}${i}'`)
      const head = long.map((l, i) => (i % 2 === 0 ? `${l} // changed` : l))
      expect(sinceFoundExcerpt(patchOf(long, head), { start: 200, end: 200 }, { start: 200, end: 200 })).toBeUndefined()
      expect(sinceFoundExcerpt(patchOf(body(40), body(40, { 5: 'x' })), { start: 5, end: 5 }, { start: 5, end: 5 })).toContain('@@')
    })
  })
})
