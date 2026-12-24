import { type EditorView, repositionTooltips } from '@codemirror/view'
import { useCallback, useLayoutEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Prose } from '../Prose.tsx'
import type { ShowProse } from './extension.ts'

interface Box {
  readonly id: number
  readonly element: HTMLElement
  readonly markdown: string
}
let nextId = 0

const Content = ({ markdown, onDrawn }: { readonly markdown: string; readonly onDrawn: () => void }) => {
  useLayoutEffect(onDrawn, [])
  return <Prose text={markdown} />
}

/** Lets an editor show Markdown in its tooltips. `prose` has to be drawn somewhere for that. */
export const useProse = (viewNow: () => EditorView | undefined) => {
  const [boxes, setBoxes] = useState<ReadonlyArray<Box>>([])
  const showProse: ShowProse = useCallback((element, markdown) => {
    const box = { id: nextId++, element, markdown }
    setBoxes((boxes) => [...boxes, box])
    return () => setBoxes((boxes) => boxes.filter((other) => other !== box))
  }, [])
  // The editor placed them while they were empty.
  const place = () => {
    const view = viewNow()
    if (view) repositionTooltips(view)
  }
  return {
    showProse,
    prose: boxes.map(({ element, id, markdown }) =>
      createPortal(<Content markdown={markdown} onDrawn={place} />, element, `${id}`),
    ),
  }
}
