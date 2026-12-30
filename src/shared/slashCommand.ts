/** Whether an agent, or the app, takes it for a `/command`. A path isn't one. */
export const isSlashCommand = (text: string) => /^\s*\/[^\s/]+(\s|$)/.test(text)
