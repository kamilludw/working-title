/** `path` as seen from `prefix`, both from the same top folder. */
export const seenFrom = (prefix: string, path: string) => {
  const folders = prefix.split('/').slice(0, -1)
  const parts = path.split('/')
  const different = folders.findIndex((folder, index) => folder !== parts[index])
  const shared = different === -1 ? folders.length : different
  return [...folders.slice(shared).map(() => '..'), ...parts.slice(shared)].join('/')
}
