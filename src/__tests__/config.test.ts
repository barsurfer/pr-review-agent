import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'

// config.ts calls required('ANTHROPIC_API_KEY') at import, so set it before the dynamic import.
let modelContextWindow: (model: string) => number
beforeAll(async () => {
  process.env.ANTHROPIC_API_KEY = 'test-key'
  ;({ modelContextWindow } = await import('../config.js'))
})

describe('modelContextWindow', () => {
  it('maps 4.5-generation reviewers to 200K', () => {
    expect(modelContextWindow('claude-haiku-4-5-20251001')).toBe(200_000)
    expect(modelContextWindow('claude-sonnet-4-5-20250929')).toBe(200_000)
    expect(modelContextWindow('claude-opus-4-5')).toBe(200_000)
  })

  it('maps 4.6+/5.x reviewers (incl. Haiku 5.5) to 1M', () => {
    expect(modelContextWindow('claude-haiku-5-5')).toBe(1_000_000)
    expect(modelContextWindow('claude-sonnet-4-6')).toBe(1_000_000)
    expect(modelContextWindow('claude-sonnet-5')).toBe(1_000_000)
    expect(modelContextWindow('claude-sonnet-5-5')).toBe(1_000_000)
    expect(modelContextWindow('claude-opus-4-8')).toBe(1_000_000)
    expect(modelContextWindow('claude-opus-5-5')).toBe(1_000_000)
  })

  it('falls back to a conservative 200K for an unmapped model', () => {
    expect(modelContextWindow('claude-something-7')).toBe(200_000)
  })
})

describe('modelContextWindow — provider-prefixed, dot-versioned, :variant and dated ids', () => {
  // The window table as of this change, enumerated so a resolution change for any entry fails here.
  const TABLE: Array<[string, number]> = [
    ['claude-haiku-4-5', 200_000], ['claude-sonnet-4-5', 200_000], ['claude-opus-4-5', 200_000],
    ['claude-haiku-5', 1_000_000], ['claude-sonnet-4-6', 1_000_000], ['claude-sonnet-5', 1_000_000],
    ['claude-opus-4-6', 1_000_000], ['claude-opus-4-7', 1_000_000], ['claude-opus-4-8', 1_000_000],
    ['claude-opus-5', 1_000_000], ['claude-fable-5', 1_000_000], ['claude-mythos-5', 1_000_000],
  ]
  const legacy = (m: string) => TABLE.find(([p]) => m.startsWith(p))?.[1]
  const dotted = (p: string) => p.replace(/-(\d+)-(\d+)$/, '-$1.$2')

  it('resolves the OpenRouter prod pair to the 1M window of its bare id', () => {
    expect(modelContextWindow('anthropic/claude-sonnet-5.5')).toBe(1_000_000)
    expect(modelContextWindow('anthropic/claude-haiku-5.5')).toBe(1_000_000)
  })

  it('every table entry: ids that resolve today keep their window, and their aliases resolve to it', () => {
    for (const [prefix, window] of TABLE) {
      const forms = [
        prefix, `${prefix}-20251001`, `${prefix}-5`, `${prefix}-5-20260101`, dotted(prefix), `${dotted(prefix)}-20251001`,
        `anthropic/${prefix}`, `anthropic/${dotted(prefix)}`, `anthropic/${dotted(prefix)}:thinking`, `anthropic/${prefix}.5:beta`, `anthropic/${dotted(prefix)}-20251001`,
      ]
      for (const id of forms) {
        const today = legacy(id)
        if (today !== undefined) expect(modelContextWindow(id), id).toBe(today)
        expect(modelContextWindow(id), id).toBe(window)
      }
    }
    for (const id of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-5-20250929', 'claude-opus-4-5-20251101']) expect(modelContextWindow(id), id).toBe(200_000)
    for (const id of ['anthropic/claude-opus-5.5', 'anthropic/claude-opus-4.8', 'anthropic/claude-fable-5.2', 'anthropic/claude-mythos-5.1:thinking', 'claude-sonnet-5.5']) {
      expect(modelContextWindow(id), id).toBe(1_000_000)
    }
  })

  it('non-Claude and unmapped slugs keep the 200K fallback; dot→dash creates no false match', () => {
    for (const id of [
      'openai/gpt-5', 'openai/gpt-4.1', 'openai/gpt-5.1-codex', 'google/gemini-2.5-pro', 'meta-llama/llama-3.1-405b-instruct',
      'deepseek/deepseek-chat-v3.1', 'x-ai/grok-4', 'openai/claude-sonnet-5.5', 'anthropic/claude-3.7-sonnet', 'anthropic/claude-3.5-haiku',
      'anthropic/claude-opus-4.1', 'anthropic/claude-sonnet-4', 'anthropic/claude-something-7.5', 'claude-something-7', '',
    ]) {
      expect(legacy(id), id).toBeUndefined()
      expect(modelContextWindow(id), id).toBe(200_000)
    }
  })
})

describe('breadth settings', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (env: Record<string, string>) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config.breadth
  }

  it('falls back to the default thresholds when the parameter is empty or not a number', async () => {
    expect(await load({ BREADTH_MIN_FILES: '', BREADTH_MIN_UNTOUCHED: '' })).toMatchObject({ minFiles: 5, minUntouched: 3 })
    expect(await load({ BREADTH_MIN_FILES: 'many', BREADTH_MIN_UNTOUCHED: 'few' })).toMatchObject({ minFiles: 5, minUntouched: 3 })
  })

  it('honors explicit thresholds, including 0', async () => {
    expect(await load({ BREADTH_MIN_FILES: '8', BREADTH_MIN_UNTOUCHED: '0' })).toMatchObject({ minFiles: 8, minUntouched: 0 })
  })

  it('reads the benchmark deadline with the entrypoint fallback for empty, malformed or non-positive values', async () => {
    expect((await load({ BENCHMARK_DEADLINE_SECONDS: '600' })).benchmarkDeadlineSeconds).toBe(600)
    for (const bad of ['', '15m', '0', '-5']) {
      expect((await load({ BENCHMARK_DEADLINE_SECONDS: bad })).benchmarkDeadlineSeconds).toBe(840)
    }
  })
})

describe('lens settings', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config.lenses
  }

  it('defaults to off with an empty list and model', async () => {
    expect(await load({})).toEqual({ enabled: false, list: '', model: '', recommend: false, sections: '', everyReview: true })
  })

  it('turns on only from the exact string true and keeps LENSES unparsed', async () => {
    expect(await load({ ENABLE_LENSES: 'true', LENSES: 'reliability+security', LENS_MODEL: 'claude-haiku-5-5' }))
      .toEqual({ enabled: true, list: 'reliability+security', model: 'claude-haiku-5-5', recommend: false, sections: '', everyReview: true })
    expect((await load({ ENABLE_LENSES: '1' })).enabled).toBe(false)
  })

  it('ENABLE_LENS_RECOMMENDATION turns on only from the exact string true, independent of ENABLE_LENSES', async () => {
    expect(await load({ ENABLE_LENS_RECOMMENDATION: 'true' })).toEqual({ enabled: false, list: '', model: '', recommend: true, sections: '', everyReview: true })
    for (const value of ['false', '1', '']) expect((await load({ ENABLE_LENS_RECOMMENDATION: value })).recommend).toBe(false)
  })
})

describe('lens placement and re-review settings', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config.lenses
  }

  it('LENS_SECTIONS keeps the raw trimmed value, empty when unset', async () => {
    expect((await load({})).sections).toBe('')
    expect((await load({ LENS_SECTIONS: ' rel, slop ' })).sections).toBe('rel, slop')
    expect((await load({ LENS_SECTIONS: 'none' })).sections).toBe('none')
  })

  it('ENABLE_LENS_REREVIEW is on unless exactly false, and warns on a typo', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({})).everyReview).toBe(true)
    expect((await load({ ENABLE_LENS_REREVIEW: '' })).everyReview).toBe(true)
    expect((await load({ ENABLE_LENS_REREVIEW: 'true' })).everyReview).toBe(true)
    expect((await load({ ENABLE_LENS_REREVIEW: 'false' })).everyReview).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    expect((await load({ ENABLE_LENS_REREVIEW: 'flase' })).everyReview).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})

describe('branch and trigger settings', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const name of ['SKIP_SOURCE_BRANCHES', 'SKIP_TARGET_BRANCHES', 'ONLY_TARGET_BRANCHES', 'TRIGGER_EVENT', 'TRIGGER_COMMENT_AUTHOR', 'IGNORE_COMMENT_AUTHORS']) {
      vi.stubEnv(name, env[name] as string)
    }
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('ONLY_TARGET_BRANCHES defaults to [] and stays [] for empty, whitespace and bare commas; parses and trims a list', async () => {
    expect((await load({})).onlyTargetBranches).toEqual([])
    for (const value of ['', ' ', ',', ' , ']) expect((await load({ ONLY_TARGET_BRANCHES: value })).onlyTargetBranches).toEqual([])
    expect((await load({ ONLY_TARGET_BRANCHES: ' develop , release/* ,' })).onlyTargetBranches).toEqual(['develop', 'release/*'])
  })

  it('skip-list defaults are unchanged', async () => {
    const c = await load({})
    expect(c.skipSourceBranches).toEqual(['main', 'master', 'release/*', 'hotfix/*'])
    expect(c.skipTargetBranches).toEqual(['main', 'master'])
  })

  it('trigger settings default to empty, trim values, and split/trim/filter IGNORE_COMMENT_AUTHORS', async () => {
    expect((await load({})).trigger).toEqual({ event: '', commentAuthor: '', ignoreCommentAuthors: [] })
    expect((await load({ TRIGGER_EVENT: ' pullrequest:comment_created ', TRIGGER_COMMENT_AUTHOR: ' {abc} ', IGNORE_COMMENT_AUTHORS: ' {a} ,, b ,' })).trigger)
      .toEqual({ event: 'pullrequest:comment_created', commentAuthor: '{abc}', ignoreCommentAuthors: ['{a}', 'b'] })
    expect((await load({ IGNORE_COMMENT_AUTHORS: ' , ' })).trigger.ignoreCommentAuthors).toEqual([])
  })
})

describe('parseBranchList (branch-list env vars and their CLI overrides)', () => {
  it('trims entries and drops empty ones; an empty or blank value is an empty list', async () => {
    const { parseBranchList } = await import('../config.js')
    expect(parseBranchList('')).toEqual([])
    for (const blank of [' ', ',', ' , , ']) expect(parseBranchList(blank)).toEqual([])
    expect(parseBranchList('main')).toEqual(['main'])
    expect(parseBranchList(' main , ,release/* ,')).toEqual(['main', 'release/*'])
  })

  it('is exactly what the env values get', async () => {
    vi.unstubAllEnvs()
    vi.stubEnv('SKIP_SOURCE_BRANCHES', ' a ,, b/* ')
    vi.stubEnv('SKIP_TARGET_BRANCHES', ' , ')
    vi.stubEnv('ONLY_TARGET_BRANCHES', 'main,')
    vi.resetModules()
    try {
      const { config, parseBranchList } = await import('../config.js')
      expect(config.skipSourceBranches).toEqual(parseBranchList(' a ,, b/* '))
      expect(config.skipTargetBranches).toEqual(parseBranchList(' , '))
      expect(config.onlyTargetBranches).toEqual(parseBranchList('main,'))
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('IGNORE_COMMENT_AUTHORS parses with the shared list parser', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  const inline = (v: string) => v.split(',').map(p => p.trim()).filter(Boolean)

  it('the env value parses exactly as the former inline split/trim/filter did', async () => {
    for (const value of [undefined, '', ' ', ',', ' , , ', '{a}', ' {A} ,, b ,', 'a,b', '\ta\t,\nb\n', 'a,,b,,', ' x ,y', 'a b,c', '{bot},{Bot}']) {
      vi.unstubAllEnvs()
      vi.stubEnv('IGNORE_COMMENT_AUTHORS', value as string)
      vi.resetModules()
      const { config, parseBranchList } = await import('../config.js')
      expect(config.trigger.ignoreCommentAuthors, JSON.stringify(value)).toEqual(inline(value ?? ''))
      expect(config.trigger.ignoreCommentAuthors, JSON.stringify(value)).toEqual(parseBranchList(value ?? ''))
    }
  })

  it('parseBranchList equals the inline parse on random inputs', async () => {
    const { parseBranchList } = await import('../config.js')
    const alphabet = [',', ' ', '\t', '\n', ' ', 'a', 'B', '{', '}', '-', '*']
    let seed = 42
    const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31)
    for (let i = 0; i < 500; i++) {
      const value = Array.from({ length: next() % 12 }, () => alphabet[next() % alphabet.length]).join('')
      expect(parseBranchList(value), JSON.stringify(value)).toEqual(inline(value))
    }
  })
})

describe('checked commit setting', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (value: string | undefined) => {
    vi.unstubAllEnvs()
    vi.stubEnv('LAST_CHECKED_COMMIT', value as string)
    vi.resetModules()
    return (await import('../config.js')).config.lastCheckedCommit
  }

  it('C1 LAST_CHECKED_COMMIT defaults to empty and is trimmed, otherwise unparsed', async () => {
    expect(await load(undefined)).toBe('')
    expect(await load('')).toBe('')
    expect(await load('  ')).toBe('')
    expect(await load(' 0123456789AB ')).toBe('0123456789AB')
    expect(await load('garbage')).toBe('garbage')
  })
})

describe('instructions lookup retry setting', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (value: string | undefined) => {
    vi.unstubAllEnvs()
    vi.stubEnv('ENABLE_INSTRUCTIONS_LOOKUP_RETRY', value as string)
    vi.resetModules()
    return (await import('../config.js')).config.review.instructionsLookupRetry
  }

  it('ENABLE_INSTRUCTIONS_LOOKUP_RETRY defaults on and turns off only from the exact string false', async () => {
    expect(await load(undefined)).toBe(true)
    expect(await load('false')).toBe(false)
    for (const value of ['', 'true', '0', 'FALSE', ' false', 'no']) expect(await load(value), value).toBe(true)
  })
})

describe('llmApiKey — conditional required key per provider', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('keeps the exact ANTHROPIC_API_KEY throw for the default anthropic provider', async () => {
    vi.stubEnv('LLM_PROVIDER', 'anthropic'); vi.stubEnv('ANTHROPIC_API_KEY', ''); vi.stubEnv('OPENROUTER_API_KEY', 'or-key')
    vi.resetModules()
    await expect(import('../config.js')).rejects.toThrow('Missing required environment variable: ANTHROPIC_API_KEY')
  })

  it('requires only OPENROUTER_API_KEY when LLM_PROVIDER=openrouter', async () => {
    vi.stubEnv('LLM_PROVIDER', 'openrouter'); vi.stubEnv('ANTHROPIC_API_KEY', ''); vi.stubEnv('OPENROUTER_API_KEY', 'or-key')
    vi.resetModules()
    const { config } = await import('../config.js')
    expect(config.llmProvider).toBe('openrouter')
    expect(config.llmApiKey).toBe('or-key')
  })

  it('falls back to the ANTHROPIC_API_KEY slot for openrouter when OPENROUTER_API_KEY is unset', async () => {
    vi.stubEnv('LLM_PROVIDER', 'openrouter'); vi.stubEnv('ANTHROPIC_API_KEY', 'anth-key'); vi.stubEnv('OPENROUTER_API_KEY', '')
    vi.resetModules()
    const { config } = await import('../config.js')
    expect(config.llmApiKey).toBe('anth-key')
  })

  it('throws for openrouter when neither key is set', async () => {
    vi.stubEnv('LLM_PROVIDER', 'openrouter'); vi.stubEnv('ANTHROPIC_API_KEY', ''); vi.stubEnv('OPENROUTER_API_KEY', '')
    vi.resetModules()
    await expect(import('../config.js')).rejects.toThrow(/OPENROUTER_API_KEY/)
  })
})

describe('recall-lever flags', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('all four default to off', async () => {
    const c = await load({})
    expect([c.judge.quality, c.judge.shownAnchors, c.review.secondLookBreadthTargets, c.breadth.priorityTargets]).toEqual([false, false, false, false])
  })

  it('ENABLE_JUDGE_PROPOSALS defaults off and turns on only from the exact string true', async () => {
    expect((await load({})).judge.proposals).toBe(false)
    expect((await load({ ENABLE_JUDGE_PROPOSALS: 'true' })).judge.proposals).toBe(true)
    expect((await load({ ENABLE_JUDGE_PROPOSALS: '1' })).judge.proposals).toBe(false)
  })

  it('ENABLE_JUDGE_CONSISTENCY defaults off, turns on only from the exact string true, and leaves the other policy flags alone', async () => {
    expect((await load({})).judge.policy.consistency).toBe(false)
    expect((await load({ ENABLE_JUDGE_CONSISTENCY: 'true' })).judge.policy).toEqual({ keepMinor: false, keepUnverified: false, keepTestGaps: false, consistency: true })
    expect((await load({ ENABLE_JUDGE_CONSISTENCY: '1' })).judge.policy.consistency).toBe(false)
  })

  it('ENABLE_JUDGE_KEEP_TEST_GAPS defaults off, turns on only from the exact string true, and leaves the other policy flags alone', async () => {
    expect((await load({})).judge.policy.keepTestGaps).toBe(false)
    expect((await load({ ENABLE_JUDGE_KEEP_TEST_GAPS: 'true' })).judge.policy).toEqual({ keepMinor: false, keepUnverified: false, keepTestGaps: true, consistency: false })
    expect((await load({ ENABLE_JUDGE_KEEP_TEST_GAPS: '1' })).judge.policy.keepTestGaps).toBe(false)
  })

  it('ENABLE_SUGGESTED_FIXES defaults off, turns on only from the exact string true, and leaves proposals alone', async () => {
    expect((await load({})).judge.suggestedFixes).toBe(false)
    const on = await load({ ENABLE_SUGGESTED_FIXES: 'true' })
    expect(on.judge.suggestedFixes).toBe(true)
    expect(on.judge.proposals).toBe(false)
    expect((await load({ ENABLE_SUGGESTED_FIXES: 'TRUE' })).judge.suggestedFixes).toBe(false)
  })

  it('each turns on only from the exact string true, independently', async () => {
    expect((await load({ ENABLE_JUDGE_QUALITY: 'true' })).judge).toMatchObject({ quality: true, shownAnchors: false })
    expect((await load({ ENABLE_JUDGE_SHOWN_CONTEXT_ANCHORS: 'true' })).judge).toMatchObject({ quality: false, shownAnchors: true })
    expect((await load({ ENABLE_SECOND_LOOK_BREADTH_TARGETS: 'true' })).review.secondLookBreadthTargets).toBe(true)
    expect((await load({ ENABLE_BREADTH_PRIORITY_TARGETS: 'true' })).breadth.priorityTargets).toBe(true)
    expect((await load({ ENABLE_JUDGE_QUALITY: '1' })).judge.quality).toBe(false)
  })

  it('ENABLE_JUDGE_QUALITY unset and explicitly false yield identical judge and review config', async () => {
    const unset = await load({})
    const snapshot = JSON.stringify([unset.judge, unset.review, unset.breadth])
    const explicit = await load({ ENABLE_JUDGE_QUALITY: 'false' })
    expect(explicit.judge.quality).toBe(false)
    expect(JSON.stringify([explicit.judge, explicit.review, explicit.breadth])).toBe(snapshot)
  })
})

describe('inline review settings', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  const load = async (env: Record<string, string>) => {
    vi.unstubAllEnvs()
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    vi.resetModules()
    return (await import('../config.js')).config
  }

  it('defaults to off, empty account id and 5 finding replies', async () => {
    // Keys must be unset (an empty string bypasses the default), and a missing dotenv file stops a developer .env refilling them.
    vi.stubEnv('DOTENV_CONFIG_PATH', 'D:/nonexistent/.env')
    for (const k of ['ENABLE_INLINE_REVIEWS', 'ENABLE_INLINE_LOW_THREADS', 'AGENT_ACCOUNT_ID', 'MAX_FINDING_REPLIES']) vi.stubEnv(k, undefined)
    vi.resetModules()
    const c = (await import('../config.js')).config
    expect(c.review).toMatchObject({ inlineReviews: false, inlineLowThreads: true, inlineAgentAccountId: '' })
    expect(c.reply.maxFindingReplies).toBe(5)
  })

  it('turns the flags on only from the exact string true and trims the account id', async () => {
    const c = await load({ ENABLE_INLINE_REVIEWS: 'true', ENABLE_INLINE_LOW_THREADS: 'true', AGENT_ACCOUNT_ID: ' 712020:abc ' })
    expect(c.review).toMatchObject({ inlineReviews: true, inlineLowThreads: true, inlineAgentAccountId: '712020:abc' })
    const off = await load({ ENABLE_INLINE_REVIEWS: '1', ENABLE_INLINE_LOW_THREADS: 'false' })
    expect(off.review).toMatchObject({ inlineReviews: false, inlineLowThreads: false })
  })

  it('ENABLE_INLINE_LOW_THREADS defaults to true for unset or empty, honors false, and warns once on anything else', async () => {
    expect((await load({ ENABLE_INLINE_LOW_THREADS: '' })).review.inlineLowThreads).toBe(true)
    expect((await load({ ENABLE_INLINE_LOW_THREADS: 'false' })).review.inlineLowThreads).toBe(false)
    expect((await load({ ENABLE_INLINE_LOW_THREADS: 'true' })).review.inlineLowThreads).toBe(true)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({ ENABLE_INLINE_LOW_THREADS: 'yes' })).review.inlineLowThreads).toBe(true)
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ENABLE_INLINE_LOW_THREADS'))).toHaveLength(1)
    warn.mockRestore()
  })

  it('INLINE_HIDE is empty by default, trims and lowercases known values, and warns once about unknown ones', async () => {
    vi.stubEnv('DOTENV_CONFIG_PATH', 'D:/nonexistent/.env')
    vi.stubEnv('INLINE_HIDE', undefined)
    vi.resetModules()
    expect((await import('../config.js')).config.review.inlineHide).toEqual([])
    expect((await load({ INLINE_HIDE: '' })).review.inlineHide).toEqual([])
    expect((await load({ INLINE_HIDE: ' Model , confidence,model' })).review.inlineHide).toEqual(['model', 'confidence'])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await load({ INLINE_HIDE: 'model,color,size' })).review.inlineHide).toEqual(['model'])
    expect(warn.mock.calls.filter(c => String(c[0]).includes('INLINE_HIDE'))).toHaveLength(1)
    expect(String(warn.mock.calls.find(c => String(c[0]).includes('INLINE_HIDE'))![0])).toContain('color, size')
    warn.mockRestore()
  })

  it('MAX_FINDING_REPLIES honors 0 and positives and falls back to 5 for empty, NaN or negative', async () => {
    expect((await load({ MAX_FINDING_REPLIES: '0' })).reply.maxFindingReplies).toBe(0)
    expect((await load({ MAX_FINDING_REPLIES: '9' })).reply.maxFindingReplies).toBe(9)
    for (const bad of ['', 'many', '-1']) expect((await load({ MAX_FINDING_REPLIES: bad })).reply.maxFindingReplies).toBe(5)
  })
})
