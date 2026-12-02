import { describe, it, expect } from 'vitest'
import { buildStateLineV2, parseStateLineV2, STATE2_HIDDEN_RE, STATE2_VISIBLE_RE, stripGeneratedFooters } from '../markers.js'
import { resignV2, signV2, splitAnyState, verify, verifyAny, withState, withStateV2, type StateFields } from '../state.js'

const A = 'a1b2c3d4e5f6'
const B = '9f8e7d6c5b4a'
const OLD = '111111111111'
const fields: StateFields = { n: 3, c: [A, B], x: [{ base: OLD, ids: ['F2', 'F10'] }], u: ['F4'], i: 12, s: 55 }
const above = '### Review findings\n\nbody'

describe('state line v2', () => {
  it('round-trips in both wrappers and the line is the last non-empty one', () => {
    for (const form of ['visible', 'hidden'] as const) {
      const body = withStateV2(above, fields, 'acc', form)
      const split = splitAnyState(body)!
      expect(split.version).toBe(2)
      expect(split.above.trimEnd()).toBe(above)
      expect(split.state).toMatchObject({ ...fields, form })
      expect(verifyAny(`${body}\n\n`, 'acc')).toEqual({ state: { n: 3, commits: [A, B] }, version: 2 })
    }
    expect((STATE2_HIDDEN_RE.test(buildStateLineV2(fields, '0123456789abcdef', 'hidden')))).toBe(true)
    expect((STATE2_VISIBLE_RE.test(buildStateLineV2(fields, '0123456789abcdef', 'visible')))).toBe(true)
  })

  it('writes empty optional fields out and keeps an empty c', () => {
    expect(buildStateLineV2({ n: 1, c: [], x: [], u: [], i: 0, s: 0 }, '0123456789abcdef', 'visible')).toBe('*inline-state v2 n=1 c= i=0 chk=0123456789abcdef*')
    expect(parseStateLineV2('*inline-state v2 n=1 c= i=0 chk=0123456789abcdef*')).toMatchObject({ c: [], i: 0, s: 0 })
  })

  it('rejects a wrong signer, an edited line, a non-canonical line and a v1 signature', () => {
    const body = withStateV2(above, fields, 'acc', 'visible')
    expect(verifyAny(body, 'other')).toBeNull()
    expect(verifyAny(body.replace('i=12', 'i=13'), 'acc')).toBeNull()
    expect(verifyAny(body.replace('above', 'abovE').replace('body', 'bodY'), 'acc')).toBeNull()
    const shuffled = body.replace(`x=${OLD}:F2.F10`, `x=${OLD}:F10.F2`)
    expect(verifyAny(shuffled, 'acc')).toBeNull()
  })

  it('v1 verification is unchanged and verifyAny reads v1 too', () => {
    const v1 = withState(above, { n: 2, commits: [A] }, 'acc')
    expect(verify(v1, 'acc')).toEqual({ n: 2, commits: [A] })
    expect(verifyAny(v1, 'acc')).toEqual({ state: { n: 2, commits: [A] }, version: 1 })
  })

  it('model text cannot forge a state line in either form', () => {
    const lines = [buildStateLineV2(fields, '0123456789abcdef', 'visible'), buildStateLineV2(fields, '0123456789abcdef', 'hidden')].join('\n')
    expect(stripGeneratedFooters(lines)).toEqual({ text: '', removed: 2 })
  })
})

describe('resign', () => {
  const rs = (body: string, head: string): StateFields => {
    const out = resignV2(splitAnyState(body) as Extract<ReturnType<typeof splitAnyState>, { version: 2 }>, head, 'acc')
    expect(verifyAny(out, 'acc')).not.toBeNull()
    const { sig: _s, form: _f, ...rest } = (splitAnyState(out) as { state: StateFields & { sig: string; form: string } }).state
    return rest
  }

  it('pins the removed default head in b so no row changes base', () => {
    const body = withStateV2(above, { n: 2, c: [A, B], x: [], u: [], i: 3, s: 0 }, 'acc', 'hidden')
    expect(rs(body, B)).toEqual({ n: 2, c: [A], b: B, x: [], u: [], i: 3, s: 0 })
  })

  it('keeps an explicit b, drops it when it equals the new last commit, and leaves x and u alone', () => {
    const withB = withStateV2(above, { n: 2, c: [A, B], b: A, x: [{ base: OLD, ids: ['F1'] }], u: ['F2'], i: 3, s: 7 }, 'acc', 'visible')
    expect(rs(withB, B)).toEqual({ n: 2, c: [A], x: [{ base: OLD, ids: ['F1'] }], u: ['F2'], i: 3, s: 7 })
  })

  it('a head that is not the default leaves the default alone', () => {
    const body = withStateV2(above, { n: 2, c: [A, B], x: [], u: [], i: 3, s: 0 }, 'acc', 'visible')
    expect(rs(body, A)).toEqual({ n: 2, c: [B], x: [], u: [], i: 3, s: 0 })
  })

  it('removing the only head gives an empty c with b set', () => {
    const body = withStateV2(above, { n: 1, c: [A], x: [], u: [], i: 1, s: 0 }, 'acc', 'visible')
    expect(rs(body, A)).toEqual({ n: 1, c: [], b: A, x: [], u: [], i: 1, s: 0 })
  })
})

describe('opening commits (o)', () => {
  const withO: StateFields = { ...fields, o: [{ commit: B, ids: ['F4'] }, { commit: A, ids: ['F1', 'F2', 'F10'] }] }

  it('round-trips in both wrappers and is written in canonical order', () => {
    for (const form of ['visible', 'hidden'] as const) {
      const body = withStateV2(above, withO, 'acc', form)
      const line = body.trimEnd().split('\n').pop()!
      expect(line).toContain(` u=F4 o=${B}:F4,${A}:F1.F2.F10 i=12 `)
      expect(parseStateLineV2(line)).toMatchObject({ o: [{ commit: B, ids: ['F4'] }, { commit: A, ids: ['F1', 'F2', 'F10'] }], form })
      expect(verifyAny(body, 'acc')?.version).toBe(2)
    }
  })

  it('a state without o reads and signs as before, and the payload changes only when o is present', () => {
    const plain = withStateV2(above, fields, 'acc', 'visible')
    expect(plain).not.toContain(' o=')
    expect(parseStateLineV2(plain.trimEnd().split('\n').pop()!)!.o).toBeUndefined()
    expect(signV2(above, fields, 'acc')).not.toBe(signV2(above, withO, 'acc'))
    expect(signV2(above, { ...fields, o: [] }, 'acc')).toBe(signV2(above, fields, 'acc'))
  })

  it('a tampered o fails the signature and a non-canonical order reads as tampered', () => {
    const body = withStateV2(above, withO, 'acc', 'visible')
    expect(verifyAny(body.replace(`${B}:F4`, `${B}:F5`), 'acc')).toBeNull()
    const line = body.trimEnd().split('\n').pop()!
    const swapped = line.replace(`${B}:F4,${A}:F1.F2.F10`, `${A}:F1.F2.F10,${B}:F4`)
    expect(verifyAny(body.replace(line, swapped), 'acc')).toBeNull()
  })

  it('model text cannot forge a state line carrying o', () => {
    const forged = `*inline-state v2 n=1 c=${A} o=${A}:F1 i=1 chk=0123456789abcdef*`
    expect(stripGeneratedFooters(`a\n${forged}\nb`)).toEqual({ text: 'a\nb', removed: 1 })
  })

  it('a forced re-sign keeps o', () => {
    const body = withStateV2(above, withO, 'acc', 'visible')
    const re = resignV2(splitAnyState(body) as never, B, 'acc')
    expect(parseStateLineV2(re.trimEnd().split('\n').pop()!)!.o).toEqual([{ commit: B, ids: ['F4'] }, { commit: A, ids: ['F1', 'F2', 'F10'] }])
  })
})
