export interface DiffLine {
  readonly kind: 'added' | 'removed' | 'same' | 'place'
  readonly text: string
}

const KINDS: Readonly<Record<string, DiffLine['kind']>> = { '+': 'added', '-': 'removed', '@': 'place' }

/** The lines of a change. For a new or deleted file, agents may send only what is or was in it. */
export const diffLines = (kind: 'add' | 'delete' | 'update', diff: string): ReadonlyArray<DiffLine> => {
  if (diff === '') return []
  const lines = diff.replace(/\n$/, '').split('\n')
  const isDiff = lines.some((line) => /^@@ .* @@/.test(line)) || lines.every((line) => /^[+-]/.test(line))
  if (isDiff) return lines.map((text) => ({ kind: KINDS[text.charAt(0)] ?? 'same', text }))
  if (kind === 'update') return lines.map((text) => ({ kind: 'same', text }))
  return lines.map((line) =>
    kind === 'add' ? { kind: 'added', text: `+${line}` } : { kind: 'removed', text: `-${line}` },
  )
}
