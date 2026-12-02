import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { composeCompact } from '../compact-compose.js'
import { isOpen, parseCompactBody, parseCompactHistory, validateV2, type Finding } from '../compact-rows.js'
import { verifyAny } from '../state.js'

const dir = dirname(fileURLToPath(import.meta.url))
const V1 = join(dir, '__fixtures__', 'compact-v1-real')
const V2 = join(dir, '__fixtures__', 'compact-v2-old')
const SIGNER = '8c8523bc-6e12-62d0-b2cd-df7128c29d15'
const load = (d: string): Array<{ name: string; body: string }> => readdirSync(d).filter(f => f.endsWith('.md')).sort().map(name => ({ name, body: readFileSync(join(d, name), 'utf8') }))

const key = (f: Finding): string => JSON.stringify({ id: f.id, sev: f.severity, st: f.status, t: f.title, file: f.file, lines: f.lines, base: f.base, found: f.found, closed: f.closed, by: f.by, reason: f.reason, ev: f.evidence, was: f.was, body: isOpen(f) ? f.body : undefined })

describe('summaries posted by v0.0.68 on Azure DevOps', () => {
  const v1 = load(V1)

  it('the fixtures are real v1 bodies that verify', () => {
    expect(v1.length).toBeGreaterThanOrEqual(10)
    for (const b of v1) expect(verifyAny(b.body, SIGNER)?.version, b.name).toBe(1)
  })

  it.each(['plain', 'details'] as const)('each one migrates to a verified v2 body with the same rows (%s footer)', history => {
    const footer = history === 'plain' ? { history, state: 'visible' as const } : { history, state: 'hidden' as const }
    for (const b of v1) {
      const parsed = parseCompactBody(b.body)
      const state = verifyAny(b.body, SIGNER)!.state
      const head = state.commits[state.commits.length - 1]
      for (const f of parsed.findings) if (f.file && !f.base) f.base = head
      const input = { findings: parsed.findings.map(f => ({ ...f })), ledger: parsed.ledger, history: parseCompactHistory(b.body), historyText: '', head12: head, baseDefault: head, retired: parsed.retired, untracked: 0, state, agentId: 'agent', refresh: true, help: 'mention' as const, footer }
      const out = composeCompact(input)
      const back = parseCompactBody(out.body)
      expect(verifyAny(out.body, 'agent')?.version, b.name).toBe(2)
      expect(validateV2(back), b.name).toBeNull()
      const drawable = parsed.findings.filter(f => isOpen(f) || (f.title !== undefined && !f.short))
      expect(back.findings.map(key).sort(), b.name).toEqual(drawable.map(key).sort())
      expect(back.ledger.ids, b.name).toBeGreaterThanOrEqual(parsed.ledger.ids)
      expect(back.ledger.seen, b.name).toBe(parsed.ledger.seen)
      expect(composeCompact({ ...input, findings: back.findings, ledger: back.ledger, history: parseCompactHistory(out.body), retired: back.retired, baseDefault: back.defaultBase ?? head }).body, b.name).toBe(out.body)
    }
  })

  it('a migrated row has no opening commit, so its meta line shows none rather than a moving base', () => {
    for (const b of v1) {
      const parsed = parseCompactBody(b.body)
      const head = verifyAny(b.body, SIGNER)!.state.commits.at(-1)!
      for (const f of parsed.findings) if (f.file && !f.base) f.base = head
      const out = composeCompact({ findings: parsed.findings, ledger: parsed.ledger, history: [], historyText: '', head12: head, baseDefault: head, state: { n: 1, commits: [head] }, agentId: 'agent', refresh: true })
      expect(out.body, b.name).not.toMatch(/found in review \d+ · [0-9a-f]{7}\n/)
      expect(parseCompactBody(out.body).state?.o, b.name).toBeUndefined()
    }
  })
})

describe('v2 summaries posted before the opening commit was recorded', () => {
  const old = load(V2)

  it('still verify and parse, and the rows have no opening commit', () => {
    expect(old.map(o => o.name)).toEqual(['D1-b.md', 'D2-d.md'])
    for (const b of old) {
      expect(verifyAny(b.body, SIGNER)?.version, b.name).toBe(2)
      const parsed = parseCompactBody(b.body)
      expect(validateV2(parsed), b.name).toBeNull()
      expect(parsed.state?.o, b.name).toBeUndefined()
      expect(parsed.findings.every(f => f.opened === undefined), b.name).toBe(true)
    }
  })

  it('are rewritten in the new form: new findings get an opening commit, old ones are left without one', () => {
    for (const b of old) {
      const parsed = parseCompactBody(b.body)
      const state = verifyAny(b.body, SIGNER)!.state
      const head = 'f'.repeat(12)
      const fresh: Finding = { id: `F${parsed.ledger.ids + 1}`, k: parsed.ledger.ids + 1, severity: 'LOW', found: state.n + 1, status: 'open', title: 'Fresh finding', file: 'src/new.ts', lines: '3', base: head, opened: head, body: 'New problem.' }
      const out = composeCompact({ findings: [...parsed.findings.map(f => ({ ...f, ...(f.file ? { base: f.base ?? state.commits.at(-1) } : {}) })), fresh], ledger: { ...parsed.ledger, ids: fresh.k }, history: parseCompactHistory(b.body), historyText: '1 new', head12: head, baseDefault: head, retired: parsed.retired, state: { n: state.n + 1, commits: [...state.commits, head] }, agentId: SIGNER, footer: { history: 'details', state: 'hidden' } })
      const back = parseCompactBody(out.body)
      expect(verifyAny(out.body, SIGNER)?.version, b.name).toBe(2)
      expect(validateV2(back), b.name).toBeNull()
      expect(back.state?.o, b.name).toEqual([{ commit: head, ids: [fresh.id] }])
      expect(back.findings.filter(f => f.opened).map(f => f.id), b.name).toEqual([fresh.id])
    }
  })
})

describe('summaries posted with the "Review details" footer label', () => {
  it('still verify and parse, and a rewrite carries the "Review history" label', () => {
    for (const b of load(V2)) {
      expect(b.body).toContain('<summary>Review details</summary>')
      expect(verifyAny(b.body, SIGNER)?.version, b.name).toBe(2)
      const parsed = parseCompactBody(b.body)
      expect(validateV2(parsed), b.name).toBeNull()
      const state = verifyAny(b.body, SIGNER)!.state
      const head = state.commits.at(-1)!
      const out = composeCompact({ findings: parsed.findings, ledger: parsed.ledger, history: parseCompactHistory(b.body), historyText: '', head12: head, baseDefault: head, retired: parsed.retired, untracked: 0, state, agentId: SIGNER, refresh: true, help: 'mention', footer: { history: 'details', state: 'hidden' } })
      expect(out.body, b.name).toContain('<details><summary>Review history</summary>')
      expect(out.body, b.name).not.toContain('Review details')
      expect(verifyAny(out.body, SIGNER)?.version, b.name).toBe(2)
      expect(parseCompactHistory(out.body), b.name).toEqual(parseCompactHistory(b.body))
    }
  })
})
