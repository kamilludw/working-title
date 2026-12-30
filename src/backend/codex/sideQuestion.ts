import type { SideAnswer } from '../../shared/domain.ts'

/** Without this Codex reaches for a tool, which it can't have here. */
const ONLY_KNOWN = 'Answer from what is already in this conversation. Don’t use any tools. If you don’t know, say so.'

/** In bytes. Codex refuses more. */
const LONGEST = 4_000

/** The question with as many of the newest earlier ones as fit. Null when it is too long by itself. */
export const sidePrompt = (question: string, earlier: ReadonlyArray<SideAnswer>): string | null => {
  const before = earlier.map((it) => `Asked before: ${it.question}\n\n${it.answer}`)
  for (let from = 0; from <= before.length; from++) {
    const prompt = [ONLY_KNOWN, ...before.slice(from), question].join('\n\n')
    if (Buffer.byteLength(prompt) <= LONGEST) return prompt
  }
  return null
}
