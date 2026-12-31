import { readdir, readFile, realpath } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { isInside } from '../files/paths.ts'

/** As setuptools writes them: `'shop.cart': '/repo/src/shop/cart'`, in brackets for a folder without `__init__.py`. */
const MODULES = /'([\w.]+)': \[?'(\/[^'\n]+)'/g
const PATHS = /'(\/[^'\n]+)'/g

const allOf = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(([, ...groups]) => groups)

/**
 * The folders of the repo at `root` whose code a virtualenv in it takes from there, wherever the tests are, as after
 * `uv sync` or `pip install -e .`. Null when it does so in a way that no `PYTHONPATH` could turn elsewhere.
 */
export const editableFolders = async (root: string, virtualenv: string): Promise<ReadonlyArray<string> | null> => {
  const [top, own] = [await realpath(root), await realpath(virtualenv)]
  /** Null for what isn't the repo's code, or not there. */
  const inRepo = async (path: string) => {
    const real = await realpath(path).catch(() => null)
    return real !== null && isInside(top, real) && !isInside(own, real) ? relative(top, real) : null
  }
  const found = new Set<string>()
  for (const version of await readdir(join(virtualenv, 'lib')).catch(() => [])) {
    const packages = join(virtualenv, 'lib', version, 'site-packages')
    for (const name of await readdir(packages).catch(() => [])) {
      const isFinder = /editable.*\.py$/.test(name)
      if (!isFinder && !name.endsWith('.pth')) continue
      const text = await readFile(join(packages, name), 'utf8')
      if (!isFinder) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim() === '' || /^(#|import\s)/.test(line)) continue
          const folder = await inRepo(resolve(packages, line.trimEnd()))
          if (folder !== null) found.add(folder)
        }
        continue
      }
      const known = new Set<string>()
      for (const [module = '', path = ''] of allOf(text, MODULES)) {
        const ending = `/${module.replaceAll('.', '/')}`
        const folder = path.replace(/\.py$/, '')
        if (!folder.endsWith(ending)) continue
        known.add(path)
        const above = await inRepo(folder.slice(0, -ending.length))
        if (above !== null) found.add(above)
      }
      for (const [path = ''] of allOf(text, PATHS)) if (!known.has(path) && (await inRepo(path)) !== null) return null
    }
  }
  return [...found]
}
