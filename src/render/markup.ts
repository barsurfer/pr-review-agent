// Leaf with no imports: the finding renderer loads it first, and suggested-fix reads the fix label at load.
export interface Markup { heading(level: 4, text: string): string; text(t: string): string; code(t: string): string }

// Azure DevOps renders raw HTML in comments, so a tag-like `<` in model text gains U+200B.
export const defangHtml = (t: string): string => t.replace(/<(?=[A-Za-z/!?])/g, '<\u200b')

export const MARKDOWN: Markup = { heading: (l, t) => `${'#'.repeat(l)} ${t}`, text: t => t, code: t => `\`${t}\`` }
export const AZURE_MARKUP: Markup = { ...MARKDOWN, text: defangHtml }
export const markupOf = (a: { markup?: Markup }): Markup => a.markup ?? MARKDOWN
