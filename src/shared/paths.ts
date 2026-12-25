/** `path` as seen from `prefix`, both from the same top folder. */
export const seenFrom = (prefix: string, path: string) => {
  const folders = prefix.split('/').slice(0, -1)
  const parts = path.split('/')
  const different = folders.findIndex((folder, index) => folder !== parts[index])
  const shared = different === -1 ? folders.length : different
  return [...folders.slice(shared).map(() => '..'), ...parts.slice(shared)].join('/')
}

/** Whether a file is of an installed package, not the project's own code. */
export const isPackage = (path: string) =>
  path.split('/').some((part) => part === 'node_modules' || part === 'site-packages')
