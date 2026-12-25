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

/** The end of the last whole part of a name, unless next to nothing is before it. */
const LAST_PART = /^(.{12,})(?:,\s|\s(?:and|or|then|with|for|from|to|in|on|at|of|when|while|after|before)\s)/i

/** What a small model may put first, or give instead of a name: what it was asked to do. */
const TASK = /^(?:naming|(?:name|title) (?:of|for))\s+(?:(?:a|the|this)\s+)?chat\b[^:]*(?::\s*|$)/i

/**
 * The same for a name that an agent gave. One that is too long is not cut in the middle of a phrase. Empty when it says
 * nothing about the chat.
 */
export const nameFrom = (told: string) => {
  const answer = told.trim().replace(TASK, '')
  const name = titleFrom(answer)
  if (answer.length <= LONGEST) return name
  // With a space, a joining word that the cut left at the end counts too. Not first: half a part may be before it.
  const whole = (LAST_PART.exec(name) ?? LAST_PART.exec(`${name} `))?.[1] ?? name
  return whole.replace(/,$/, '')
}
