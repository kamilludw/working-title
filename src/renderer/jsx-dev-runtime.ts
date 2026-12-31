import type { ElementType } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'

export { Fragment }

/** Those that only draw something: the part they belong to is around them. */
const DRAWN = new Set(['svg', 'path'])

/**
 * What the build makes of every tag, here with where it is written: `data-from="src/renderer/Icon.tsx:147"`. Only for
 * `pointing.ts`, which has to find that in the packaged app too.
 */
export const jsxDEV = (
  type: ElementType,
  props: object,
  key: string | undefined,
  isStatic: boolean,
  source: { readonly fileName: string; readonly lineNumber: number } | undefined,
) => {
  const make = isStatic ? jsxs : jsx
  if (typeof type !== 'string' || !source || DRAWN.has(type)) return make(type, props, key)
  const { fileName, lineNumber } = source
  return make(
    type,
    { 'data-from': `${fileName.slice(fileName.lastIndexOf('/src/') + 1)}:${lineNumber}`, ...props },
    key,
  )
}
