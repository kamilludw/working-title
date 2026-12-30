/** What an agent says that something is for: one short line, so that it can't push anything away. */
export const purposeOf = (said: unknown) => {
  const text = typeof said === 'string' ? said.replace(/\s+/g, ' ').trim() : ''
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
/** The same with whose words they are, where they could pass for the app's own. */
export const saysOf = (agent: string, said: unknown) => {
  const text = purposeOf(said)
  return text && { says: `${agent}: ${text}` }
}
