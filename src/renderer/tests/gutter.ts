import { syntaxTree } from '@codemirror/language'
import { type Extension, Prec } from '@codemirror/state'
import { EditorView, GutterMarker, gutter } from '@codemirror/view'
import type { TestRun } from '../../shared/rpc/terminal.ts'
import { isTestFile } from '../../shared/testFile.ts'
import { drawIcon } from '../Icon.tsx'
import { testOn } from './testsIn.ts'

class RunMarker extends GutterMarker {
  readonly isGroup: boolean
  constructor(isGroup: boolean) {
    super()
    this.isGroup = isGroup
  }
  override eq(other: RunMarker) {
    return other.isGroup === this.isGroup
  }
  override toDOM() {
    const element = document.createElement('div')
    element.className = 'cm-run'
    element.title = this.isGroup ? 'Run these tests' : 'Run this test'
    element.append(drawIcon('play'))
    return element
  }
}
const ONE = new RunMarker(false)
const GROUP = new RunMarker(true)

const look = EditorView.theme({
  '.cm-tests .cm-gutterElement': { width: '18px' },
  '.cm-run': { display: 'grid', placeItems: 'center end', height: '100%', cursor: 'pointer', color: 'var(--good)' },
  '.cm-run svg': { width: '12px', height: '12px', opacity: '0.75' },
  '.cm-run:hover svg': { opacity: '1', fill: 'currentColor' },
})

/** An icon beside each test. The first thing on a line, so that it is never in the way of the text. */
export const testGutter = (path: string, run: (tests: TestRun) => void): Extension =>
  isTestFile(path)
    ? [
        Prec.high(
          gutter({
            class: 'cm-tests',
            lineMarker: ({ state }, { from }) => {
              const found = testOn(state, path, from)
              if (found?.tests._tag !== 'One') return null
              return found.tests.isGroup ? GROUP : ONE
            },
            lineMarkerChange: ({ startState, state }) => syntaxTree(startState) !== syntaxTree(state),
            domEventHandlers: {
              click: ({ state }, { from }) => {
                const found = testOn(state, path, from)
                if (found) run(found)
                return found !== null
              },
            },
          }),
        ),
        look,
      ]
    : []
