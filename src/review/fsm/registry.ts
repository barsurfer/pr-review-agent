import { State, type ReviewContext } from '../types.js'
import type { FsmBlock } from './block.js'
import { IntakeBlock } from './intake.js'
import { HistoryBlock } from './history.js'
import { RepliesBlock } from './replies.js'
import { InputBlock } from './input.js'
import { ReviewCallBlock } from './review-call.js'
import { ExtraPassesBlock } from './extra-passes.js'
import { LensBlock } from './lens.js'
import { JudgeBlock } from './judge.js'
import { PostBlock } from './post.js'

export const FSM_BLOCKS: readonly FsmBlock[] = [
  new IntakeBlock(),
  new HistoryBlock(),
  new RepliesBlock(),
  new InputBlock(),
  new ReviewCallBlock(),
  new ExtraPassesBlock(),
  new LensBlock(),
  new JudgeBlock(),
  new PostBlock(),
]

const OWNER = new Map<State, FsmBlock>(FSM_BLOCKS.flatMap(b => b.states.map(s => [s, b] as const)))

// Not async: returning the block's promise as-is keeps the original microtask timing between states.
export function transition(state: State, ctx: ReviewContext): Promise<State> {
  const block = OWNER.get(state)
  return block ? block.run(state, ctx) : Promise.resolve(State.DONE)
}
