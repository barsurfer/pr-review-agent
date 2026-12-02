import type { AgentIdentity } from '../vcs/adapter.js'

export type IdentityResult =
  | { status: 'api' | 'setting_only'; ids: string[]; names: string[]; agentId: string; previous?: string[] }
  | { status: 'unavailable' }
  | { status: 'identity_mismatch'; reason: string }

const norm = (id: string): string => id.trim().replace(/[{}]/g, '')

export const parseAccountIds = (setting: string): string[] => [...new Set(setting.split(',').map(norm).filter(Boolean))]

// The first setting id is current, the rest are previous bot ids: trusted, never edited. The adapter's first id signs when it has one.
export function resolveIdentity(api: AgentIdentity | null | undefined, setting: string): IdentityResult {
  const [configured = '', ...rest] = parseAccountIds(setting)
  const apiIds = (api?.ids ?? []).map(norm).filter(Boolean)
  if (apiIds.length > 0) {
    if (configured && !apiIds.includes(configured)) {
      return { status: 'identity_mismatch', reason: 'AGENT_ACCOUNT_ID does not match the adapter identity' }
    }
    const previous = rest.filter(id => !apiIds.includes(id))
    return { status: 'api', ids: [...apiIds, ...previous], names: api?.names ?? [], agentId: apiIds[0], ...(previous.length ? { previous } : {}) }
  }
  if (configured) return { status: 'setting_only', ids: [configured, ...rest], names: [], agentId: configured, ...(rest.length ? { previous: rest } : {}) }
  return { status: 'unavailable' }
}

export const isTrusted = (ids: readonly string[], authorIds: readonly string[]): boolean => {
  const trusted = new Set(ids)
  return authorIds.some(a => trusted.has(norm(a)))
}
