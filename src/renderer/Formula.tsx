import type Katex from 'katex'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CodeBlock } from './CodeBlock.tsx'
import { lettersIn } from './formulas.ts'

/** Only a font made for formulas has brackets that grow. Cells get back the room that the page's reset takes from all. */
const LOOKS = "[&_math]:font-['STIX_Two_Math',math] [&_mtd]:px-[0.4em] [&_mtd]:py-[0.5ex]"

/** What the browser leaves out of MathML: styles of letters, and to which side the columns go. */
const complete = (box: HTMLElement) => {
  for (const letters of box.querySelectorAll('[mathvariant]'))
    letters.textContent = lettersIn(letters.getAttribute('mathvariant') ?? '', letters.textContent)
  for (const row of box.querySelectorAll('mtable[columnalign] > mtr')) {
    const sides = row.parentElement?.getAttribute('columnalign')?.split(' ') ?? []
    // What is in a cell is a block to CSS, and only this moves blocks.
    for (const [at, cell] of [...row.children].entries())
      if (cell instanceof MathMLElement) cell.style.textAlign = `-webkit-${sides[at] ?? 'center'}`
  }
}

/** Once it is there, a formula is drawn at once, without a moment of its source. */
let loaded: typeof Katex | null = null

/** A formula in LaTeX, with or without the marks around it. What can't be drawn stays as it was written. */
export const Formula = ({ code }: { readonly code: string }) => {
  const [, mark, inner = code, stop = ''] =
    /^\s*(\\\(|\\\[|\$\$)([\s\S]*)(?:\\\)|\\\]|\$\$)([.,;:!?]?)\s*$/.exec(code) ?? []
  const tex = inner + stop
  const isInLine = mark === '\\('
  const box = useRef<HTMLDivElement & HTMLSpanElement>(null)
  const [katex, setKatex] = useState(() => loaded)
  const [failed, setFailed] = useState<string | null>(null)
  useEffect(() => {
    let wanted = true
    // Large, and most chats have no formula. Also when `loaded` is set, as that can be since this one was drawn.
    import('katex').then(
      ({ default: katex }) => {
        loaded = katex
        if (wanted) setKatex(() => katex)
      },
      () => {},
    )
    return () => {
      wanted = false
    }
  }, [])
  useLayoutEffect(() => {
    if (!katex || !box.current) return
    try {
      // Agents write them, so one can neither link to anything nor become huge.
      katex.render(tex, box.current, {
        displayMode: !isInLine,
        output: 'mathml',
        throwOnError: true,
        strict: false,
        trust: false,
        maxSize: 20,
      })
      complete(box.current)
    } catch {
      setFailed(code)
    }
  }, [katex, code, tex, isInLine])

  if (!katex || failed === code) return isInLine ? <code>{code}</code> : <CodeBlock language="" code={code} />
  return isInLine ? (
    <span ref={box} className={LOOKS} />
  ) : (
    <div ref={box} className={`overflow-x-auto overflow-y-hidden py-1 ${LOOKS}`} />
  )
}
