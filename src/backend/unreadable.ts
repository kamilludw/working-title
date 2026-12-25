/**
 * Why the system doesn't let the app read something, or null when that isn't what went wrong. EACCES is for the rights
 * of the file itself, EPERM for what macOS keeps from apps, such as Documents.
 */
export const unreadable = (error: unknown, what: 'file' | 'folder') => {
  const { code } = error as NodeJS.ErrnoException
  if (code === 'EACCES') return `You may not read this ${what}.`
  if (code !== 'EPERM') return null
  return `macOS doesn’t let Hearthside read this ${what}. Allow it in System Settings → Privacy & Security → Files and Folders.`
}
