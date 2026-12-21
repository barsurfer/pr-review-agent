import type { State, ReviewContext } from '../types.js'

export interface FsmBlock {
  readonly states: readonly State[]
  run(state: State, ctx: ReviewContext): Promise<State>
}
