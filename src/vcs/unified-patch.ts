import { structuredPatch } from 'diff'

export interface BlobIds { from: string; to: string }

export class PatchBoundError extends Error {}

export interface PatchBound { timeout: number; maxEditLength: number }

// Headers must stay byte-compatible with filterDiff (diff --git), scanTodos (+++ b/) and the hunk parsers.
export function buildUnifiedFilePatch(
  oldPath: string | null,
  newPath: string | null,
  oldContent: string,
  newContent: string,
  ids?: BlobIds,
  bound?: PatchBound
): string {
  const aPath = oldPath ?? newPath!
  const bPath = newPath ?? oldPath!
  const patch = bound ? structuredPatch(aPath, bPath, oldContent, newContent, '', '', bound) : structuredPatch(aPath, bPath, oldContent, newContent, '', '')
  if (!patch) throw new PatchBoundError('diff exceeded its bound')
  if (patch.hunks.length === 0) return ''

  const lines: string[] = [`diff --git a/${aPath} b/${bPath}`]
  if (ids) lines.push(`index ${ids.from}..${ids.to}`)
  lines.push(`--- ${oldPath ? `a/${oldPath}` : '/dev/null'}`)
  lines.push(`+++ ${newPath ? `b/${newPath}` : '/dev/null'}`)
  for (const h of patch.hunks) {
    lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`)
    for (const l of h.lines) lines.push(l)
  }
  return lines.join('\n') + '\n'
}
