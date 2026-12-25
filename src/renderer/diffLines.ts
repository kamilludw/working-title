export interface DiffLine {
  readonly kind: 'added' | 'removed' | 'same' | 'place'
  readonly text: string
}

const KINDS: Readonly<Record<string, DiffLine['kind']>> = { '+': 'added', '-': 'removed', '@': 'place' }

/** What each line of a diff starts with. A new file has no lines that go, so there a `-` is a part of the text. */
const IN_DIFF = { add: /^(\+|@@ .* @@|\\ )/, delete: /^(-|@@ .* @@|\\ )/ }

const isDiff = (kind: 'add' | 'delete' | 'update', lines: ReadonlyArray<string>) =>
  kind === 'update'
    ? lines.some((line) => /^@@ .* @@/.test(line)) || lines.every((line) => /^[+-]/.test(line))
    : lines.every((line) => IN_DIFF[kind].test(line))

/** The lines of a change. For a new or deleted file, agents may send only what is or was in it. A `part` of a diff may have no place. */
export const diffLines = (kind: 'add' | 'delete' | 'update' | 'part', diff: string): ReadonlyArray<DiffLine> => {
  if (diff === '') return []
  const lines = diff.replace(/\n$/, '').split('\n')
  if (kind === 'part' || isDiff(kind, lines))
    return lines.map((text) => ({ kind: KINDS[text.charAt(0)] ?? 'same', text }))
  if (kind === 'update') return lines.map((text) => ({ kind: 'same', text }))
  return lines.map((line) =>
    kind === 'add' ? { kind: 'added', text: `+${line}` } : { kind: 'removed', text: `-${line}` },
  )
}
