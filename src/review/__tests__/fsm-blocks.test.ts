import { describe, it, expect, vi } from 'vitest'
// config.ts throws at import without an API key; ownership needs no real values.
vi.mock('../../config.js', () => ({ config: {} }))

import { State, type ReviewContext } from '../types.js'
import { FSM_BLOCKS, transition } from '../fsm/registry.js'

describe('FSM blocks', () => {
  it('owns every state except DONE exactly once', () => {
    const owned = FSM_BLOCKS.flatMap(b => [...b.states])
    expect(new Set(owned).size).toBe(owned.length)
    const all = Object.values(State).filter((v): v is State => typeof v === 'number')
    expect(owned.sort((a, b) => a - b)).toEqual(all.filter(s => s !== State.DONE))
  })

  it('treats DONE as terminal', async () => {
    expect(await transition(State.DONE, {} as ReviewContext)).toBe(State.DONE)
  })
})
