import { markdownHasFindings } from '../review/formatter.js'
import { parseRootText } from '../inline/registry.js'
import type { FindingFormat } from './finding-format.js'

// Arrows read the imports at call time, so the registry import cycle never touches a binding at load.
export const LegacyFormat: FindingFormat = {
  hasFindings: body => markdownHasFindings(body),
  classic: () => [],
  root: body => parseRootText(body),
}
