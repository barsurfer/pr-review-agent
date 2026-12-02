import { describe, it, expect, afterEach, vi } from 'vitest'

describe('LLM_PROVIDER=codex-cli', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('needs no API key', async () => {
    vi.stubEnv('LLM_PROVIDER', 'codex-cli'); vi.stubEnv('ANTHROPIC_API_KEY', ''); vi.stubEnv('OPENROUTER_API_KEY', '')
    vi.resetModules()
    const { config } = await import('../config.js')
    expect(config.llmProvider).toBe('codex-cli')
    expect(config.llmApiKey).toBe('')
  })

  it('selects the Codex provider without reading a key', async () => {
    vi.stubEnv('LLM_PROVIDER', 'codex-cli'); vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.resetModules()
    const { createProvider } = await import('../llm/provider.js')
    const { CodexCliProvider } = await import('../llm/codex-cli-provider.js')
    expect(createProvider('')).toBeInstanceOf(CodexCliProvider)
  })

  it('leaves the existing key throws unchanged', async () => {
    vi.stubEnv('LLM_PROVIDER', 'anthropic'); vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.resetModules()
    await expect(import('../config.js')).rejects.toThrow('Missing required environment variable: ANTHROPIC_API_KEY')

    vi.stubEnv('LLM_PROVIDER', 'openrouter'); vi.stubEnv('OPENROUTER_API_KEY', '')
    vi.resetModules()
    await expect(import('../config.js')).rejects.toThrow(/OPENROUTER_API_KEY/)
  })
})
