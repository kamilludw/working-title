const LONGEST = 40
/** How people start a request, which says nothing about it. */
const OPENING =
  /^(?:(?:ok|okay|so|and|also|then|now|please|pls|can you|could you|i want you to|i want to|i want|i need you to|i need to|i need|let['’]?s|go ahead and)\b[\s,.:!-]*)+/i

/** A few words that say what a message is about, short enough for the sidebar. Empty when it has none. */
export const titleFrom = (message: string) => {
  const line = message.trim().split('\n', 1)[0]?.trim() ?? ''
  const subject = line.replace(OPENING, '') || line
  const sentence = /^.{12,}?(?=[.?!;:](?:\s|$))/u.exec(subject)?.[0] ?? subject
  const words = sentence.split(/\s+/)
  let title = words[0]?.slice(0, LONGEST) ?? ''
  for (const word of words.slice(1)) {
    if (title.length + 1 + word.length > LONGEST) break
    title += ` ${word}`
  }
  return title.replace(/[\s,.;:–-]+$/, '')
}
