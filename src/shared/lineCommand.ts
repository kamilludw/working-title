import type { Message } from './domain.ts'

/** The command in `! ls`, empty without one. Null for any other message, also with a space before the `!`. */
export const lineCommand = ({ text }: Pick<Message, 'text'>) => /^!\s*(.*)$/s.exec(text)?.[1]?.trimEnd() ?? null

/** The command in inline code such as `! gh auth login`. Not in `!important` or `!isReady && x`, which are code. */
export const offeredIn = (code: string) => /^!(?: +(?=\S)|(?=[\w./~-]+ +[\w./~-]))(.*)$/s.exec(code)?.[1] ?? null
