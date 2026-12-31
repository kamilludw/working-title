import { standardKeymap } from '@codemirror/commands'
import { LanguageDescription, type LanguageSupport } from '@codemirror/language'
import { getOriginalDoc, originalDocChangeEffect, uncollapseUnchanged, unifiedMergeView } from '@codemirror/merge'
import { ChangeSet, EditorState, Prec, StateEffect, StateField, Text } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  showTooltip,
  WidgetType,
} from '@codemirror/view'
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Finding } from '../shared/findings.ts'
import { byLine } from '../shared/lineDiff.ts'
import type { MovedLines } from '../shared/rpc/parts.ts'
import { askFrom } from './askFrom.ts'
import { codeTheme } from './codeTheme.ts'
import { isCommand } from './commands.ts'
import { isFinishKey } from './finishKey.ts'
import { IconButton } from './Icon.tsx'
import { languages } from './languages.ts'
import { movedLines, showMoved } from './movedLines.ts'
import { changeButton, changeButtons, makePartControls, type PartActions } from './partControls.ts'
import { removedIn, roomAt, watchRemoved } from './parts.ts'
import { cutQuote, findQuote, follow, isWritten, type ReviewComment } from './review.ts'
import { type FoundAt, spotOf } from './reviewFindings.ts'
import { enterIn, goToChange, type Step, stepIn } from './steps.ts'

const toText = (content: string) => Text.of(content.split(/\r\n?|\n/))

/** The smallest single change from one text to the other, so that the rest of the view stays as it is. */
const changeFrom = (old: Text, now: Text) => {
  const [a, b] = [old.toString(), now.toString()]
  const shortest = Math.min(a.length, b.length)
  let start = 0
  while (start < shortest && a[start] === b[start]) start++
  let end = 0
  while (end < shortest - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  if (start === a.length && start === b.length) return null
  return ChangeSet.of({ from: start, to: a.length - end, insert: b.slice(start, b.length - end) }, a.length)
}

/** Room for what React renders into `element`. */
class Below extends WidgetType {
  readonly element: HTMLElement
  constructor(element: HTMLElement) {
    super()
    this.element = element
  }
  override eq(other: Below) {
    return other.element === this.element
  }
  toDOM() {
    return this.element
  }
  override ignoreEvent() {
    return true
  }
}
interface Room {
  readonly at: number
  /** Below the line when it is above 0. */
  readonly side: number
  readonly element: HTMLElement
}
const setBelow = StateEffect.define<ReadonlyArray<Room>>()
const below = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (now, { changes, effects }) =>
    effects.reduce(
      (decorations, effect) =>
        effect.is(setBelow)
          ? Decoration.set(
              effect.value.map(({ at, element, side }) =>
                Decoration.widget({ widget: new Below(element), block: true, side }).range(at),
              ),
              true,
            )
          : decorations,
      now.map(changes),
    ),
  provide: (field) => EditorView.decorations.from(field),
})

/** Opens the unchanged lines around `at`, or what is there would stay hidden. */
const reveal = (view: EditorView, at: number) => {
  for (const set of view.state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue
    set.between(at, at, (from, to, { spec }) => {
      if (spec.block && to > from) view.dispatch({ effects: uncollapseUnchanged.of(from) })
    })
  }
}

const theme = EditorView.theme({
  // Says where the keys work.
  '.cm-activeLine': { backgroundColor: 'transparent' },
  '&.cm-focused .cm-activeLine': { boxShadow: 'inset 2px 0 var(--accent)' },
  // As strong as they can be with every colour of code still at 4.5:1 on what changed, which is tinted twice.
  '&.cm-merge-b .cm-changedLine, &.only-added .cm-line': {
    backgroundColor: 'color-mix(in srgb, var(--good) 7%, transparent)',
  },
  '.cm-deletedChunk, &.only-removed .cm-line': {
    backgroundColor: 'color-mix(in srgb, var(--bad) 6%, transparent)',
  },
  '.cm-deletedChunk': { paddingLeft: '6px' },
  // One where only new lines are has nothing to say something about.
  '.cm-deletedChunk:not(:has(.cm-deletedLine)) .comment-removed': { display: 'none' },
  '&.cm-merge-b .cm-changedText': { background: 'color-mix(in srgb, var(--good) 11%, transparent)' },
  '& .cm-deletedChunk .cm-deletedText': { background: 'color-mix(in srgb, var(--bad) 10%, transparent)' },
  '.cm-insertedLine, .cm-deletedLine, .cm-deletedLine del': { textDecoration: 'none' },
  '&.cm-merge-b .cm-changedLineGutter': { background: 'var(--good)' },
  '& .cm-deletedLineGutter': { background: 'var(--bad)' },
  '& .cm-collapsedLines': {
    background: 'var(--panel)',
    color: 'var(--muted)',
    fontFamily: 'system-ui, sans-serif',
    fontSize: '11px',
    padding: '3px 8px 3px 12px',
  },
  '&.commentable .cm-lineNumbers .cm-gutterElement': { cursor: 'pointer' },
  '&.commentable .cm-lineNumbers .cm-gutterElement:hover': { color: 'var(--accent)', textDecoration: 'underline' },
})

/** Fetches the highlighter that belongs to a file name. Undefined until then, null when there is none. */
const useLanguage = (path: string) => {
  const [language, setLanguage] = useState<LanguageSupport | null>()
  useEffect(() => {
    let current = true
    const found = LanguageDescription.matchFilename(languages, path.slice(path.lastIndexOf('/') + 1))
    const loaded = found ? found.load().catch(() => null) : Promise.resolve(null)
    void loaded.then((support) => current && setLanguage(support))
    return () => {
      current = false
    }
  }, [path])
  return language
}

/** How the diff of one file goes on in the next. */
export interface Steps {
  /** Set when the cursor comes in from another file, until `onEntered`. */
  readonly entering: Step | null
  readonly onEntered: () => void
  readonly onLeave: (step: Step) => void
}

export interface Review {
  readonly comments: ReadonlyArray<ReviewComment>
  /** Git's name for the file as it is now. */
  readonly file: string | null
  /** And for the one where the branch began, when that is what it is compared with. */
  readonly base: string | null
  readonly add: (comment: Pick<ReviewComment, 'line' | 'quote' | 'removed'>) => void
  /** Asks the agent on the side. */
  readonly ask: (about: Pick<ReviewComment, 'line' | 'quote' | 'removed'>) => void
  readonly change: (
    id: string,
    change: Partial<Pick<ReviewComment, 'changed' | 'file' | 'isOnly' | 'line' | 'text'>>,
  ) => void
  readonly remove: (id: string) => void
}

export interface Note {
  /** Another one for each that is shown. */
  readonly id: string
  readonly about: Pick<Finding, 'code' | 'line'>
  /** Gets its lines, or null when they aren't there. */
  readonly draw: (spot: FoundAt | null) => ReactNode
}

const CommentBox = ({
  comment,
  isChanged,
  review,
  onDone,
  onLeave,
}: {
  readonly comment: ReviewComment
  /** Whether its lines are no longer there, so that it says which they were. */
  readonly isChanged: boolean
  readonly review: Review
  readonly onDone: () => void
  readonly onLeave: () => void
}) => (
  <div className="border-y border-line bg-panel py-1 pr-1 pl-2 font-sans">
    {isChanged && (
      <div className="pb-1 text-xs text-muted">
        These lines have changed since:
        <pre className="overflow-x-auto font-mono">{cutQuote(comment.quote).join('\n')}</pre>
      </div>
    )}
    <div className="flex items-start gap-1">
      <textarea
        aria-label="Comment"
        placeholder="Comment for the agent"
        className="field-sizing-content min-h-7 min-w-0 flex-1 resize-none rounded border border-line bg-bg px-2 py-1 text-xs"
        value={comment.text}
        onChange={(event) => review.change(comment.id, { text: event.target.value })}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key !== 'Escape' && !isFinishKey(event)) return
          event.preventDefault()
          onDone()
        }}
        onBlur={({ currentTarget }) => {
          // Only the window lost it, to another app.
          if (document.activeElement !== currentTarget) onLeave()
        }}
      />
      <IconButton icon="trash" label="Delete comment" onClick={() => review.remove(comment.id)} />
    </div>
  </div>
)

/** What changed in one file, as one text. A side that is null wasn't there. */
const LoadedDiff = ({
  after,
  before,
  language,
  path,
  review,
  isFile,
  actions = null,
  onOpen = null,
  steps = null,
  note = null,
  moved = null,
}: {
  readonly path: string
  readonly before: string | null
  readonly after: string | null
  readonly language: LanguageSupport | null
  /** Null where there is no chat to comment to. */
  readonly review: Review | null
  /** Whether `after` is the file as it is now, so that its line numbers count. */
  readonly isFile: boolean
  /** Null where nothing can be staged or discarded. */
  readonly actions?: PartActions | null
  /** Opens a line in the editor. Null where the file isn't there. */
  readonly onOpen?: ((line: number) => void) | null
  /** Null where there is only this file. */
  readonly steps?: Steps | null
  /** Something about lines that nobody is sure of. The view goes there. */
  readonly note?: Note | null
  /** The lines that only moved. Null when there are none, or nobody knows. */
  readonly moved?: MovedLines | null
}) => {
  const parent = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<EditorView | null>(null)
  const elements = useRef(new Map<string, HTMLElement>())
  /** Whether the newest comment was made here. The same file can be open twice, staged and not. */
  const made = useRef(false)
  const [noteElement] = useState(() => document.createElement('div'))
  /** The comments that were at their lines while this was open. */
  const placedBefore = useRef(new Set<string>())
  /** Whether the boxes are being put in their places. One that loses the focus by that wasn't left by the user. */
  const isPlacing = useRef(false)
  const latest = useRef(review)
  latest.current = review
  const latestActions = useRef(actions)
  latestActions.current = actions
  const latestOpen = useRef(onOpen)
  latestOpen.current = onOpen
  const latestSteps = useRef(steps)
  latestSteps.current = steps

  useLayoutEffect(() => {
    /** The selected lines, or `line` when that is none of them. */
    const chosen = ({ state }: EditorView, line?: number) => {
      const { from, to } = state.selection.main
      let [first, last] = [state.doc.lineAt(from).number, state.doc.lineAt(to).number]
      if (line !== undefined && (from === to || line < first || line > last)) first = last = line
      // Selecting whole lines ends at the start of the next.
      else if (last > first && state.doc.line(last).from === to) last--
      const quote = state.sliceDoc(state.doc.line(first).from, state.doc.line(last).to)
      return { line: first, quote, ...(after === null && { removed: true as const }) }
    }
    const comment = (view: EditorView, line?: number) => {
      made.current = true
      latest.current?.add(chosen(view, line))
      return true
    }
    const ask = (view: EditorView) => latest.current?.ask(chosen(view))
    const removedButton = () => {
      const look = { icon: 'chat', label: 'Comment on the removed lines', title: 'Comment' } as const
      const button = changeButton(look, ({ state }, change) => {
        const removed = removedIn(state, change)
        if (!removed) return
        made.current = true
        latest.current?.add({ ...removed, removed: true })
      })
      button.className = 'comment-removed'
      return button
    }
    const shown = before === null ? 'added' : after === null ? 'removed' : 'both'
    const parts = latestActions.current && makePartControls(shown, () => latestActions.current)
    /** `unifiedMergeView` has room for two, one that accepts and one that rejects. */
    const mergeControls = (kind: 'accept' | 'reject') => {
      const both = document.createElement('span')
      both.style.display = 'contents'
      if (kind === 'accept' && latest.current) both.append(removedButton())
      if (parts) both.append(parts.mergeControls(kind))
      return both
    }
    const openAt = ({ state }: EditorView, at: number | null) => {
      if (at === null || !latestOpen.current) return false
      latestOpen.current(state.doc.lineAt(at).number)
      return true
    }
    const go = (view: EditorView, step: Step) => {
      const change = stepIn(view.state, step)
      if (change) goToChange(view, change)
      else latestSteps.current?.onLeave(step)
      return true
    }
    const tooltip = (state: EditorState) => {
      const { main } = state.selection
      const buttons = [
        ...(latest.current
          ? [
              { name: 'Comment', run: (view: EditorView) => comment(view) },
              { name: 'Ask', run: ask },
            ]
          : []),
        ...(parts?.forSelection(state) ?? []),
      ]
      if (main.empty || buttons.length === 0) return null
      const create = (view: EditorView) => {
        const dom = document.createElement('div')
        dom.onmousedown = (event) => event.preventDefault()
        for (const { name, run } of buttons) {
          const button = dom.appendChild(document.createElement('button'))
          button.type = 'button'
          button.textContent = name
          button.className = 'px-2 py-0.5 text-xs hover:bg-line'
          button.onclick = () => run(view)
        }
        return { dom }
      }
      return { pos: main.head, above: main.head < main.anchor, create }
    }
    const created = new EditorView({
      parent: parent.current as HTMLElement,
      state: EditorState.create({
        doc: toText(after ?? before ?? ''),
        extensions: [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': `Diff of ${path}` }),
          EditorView.lineWrapping,
          lineNumbers(
            latest.current
              ? {
                  domEventHandlers: {
                    mousedown: (view, { from }, event) =>
                      (event as MouseEvent).button === 0 && comment(view, view.state.doc.lineAt(from).number),
                  },
                }
              : {},
          ),
          latest.current
            ? [
                EditorView.editorAttributes.of({ class: 'commentable' }),
                keymap.of([{ key: 'Enter', run: (view) => comment(view) }]),
              ]
            : [],
          // Before the usual keys, and a click that would only move the cursor.
          Prec.high(
            EditorView.domEventHandlers({
              keydown: (event, view) =>
                (isCommand(event, 'open-line') && openAt(view, view.state.selection.main.head)) ||
                (isCommand(event, 'next-change') && go(view, 1)) ||
                (isCommand(event, 'previous-change') && go(view, -1)),
              mousedown: (event, view) => event.metaKey && event.button === 0 && openAt(view, view.posAtCoords(event)),
            }),
          ),
          keymap.of(standardKeymap),
          highlightActiveLine(),
          parts?.extension ?? [],
          showTooltip.compute(['selection', 'doc'], tooltip),
          before !== null && after !== null
            ? unifiedMergeView({
                original: toText(before),
                mergeControls: parts || latest.current ? mergeControls : false,
                collapseUnchanged: { margin: 3, minSize: 5 },
                diffConfig: byLine({ scanLimit: 1_000, timeout: 200 }),
              })
            : EditorView.editorAttributes.of({ class: after === null ? 'only-removed' : 'only-added' }),
          changeButtons,
          below,
          language ?? [],
          theme,
          movedLines(after === null),
          codeTheme,
        ],
      }),
    })
    if (latest.current) {
      const removedLine = watchRemoved(created)
      askFrom(created.contentDOM, () => {
        const removed = removedLine()
        if (removed) latest.current?.ask({ ...removed, removed: true })
        else ask(created)
      })
    }
    setView(created)
    return () => created.destroy()
  }, [])

  const text = toText(after ?? before ?? '')
  const lines = review?.comments.length ? text.toJSON() : []
  const spot = note && spotOf(note.about, before, after)
  const isBoth = before !== null && after !== null
  const oldLines = isBoth && review?.comments.some(({ removed }) => removed) ? toText(before).toJSON() : []
  const placed = review?.comments.map((comment) => {
    const element = elements.current.get(comment.id) ?? document.createElement('div')
    elements.current.set(comment.id, element)
    const isOld = isBoth && comment.removed === true
    const found = comment.whole ? null : findQuote(isOld ? oldLines : lines, comment)
    const isChanged = isFile && !comment.removed && !comment.whole && found === null
    if (found !== null) placedBefore.current.add(comment.id)
    return {
      comment,
      element,
      found,
      isChanged,
      isOld: isOld && found !== null,
      // Above the first one when no line is what it is about, but not out from under the user's hands.
      line:
        comment.whole || (isChanged && !placedBefore.current.has(comment.id))
          ? 0
          : (found ?? Math.min(comment.line, text.lines)),
    }
  })

  const places = placed?.map(({ comment, isChanged, line }) => `${comment.id} ${line} ${isChanged}`).join()
  const noteAt = note && `${note.id} ${spot?.line} ${spot?.removed}`
  const noteBefore = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!view) return
    const active = document.activeElement
    isPlacing.current = placed !== undefined
    const elements = [...(placed?.map(({ element }) => element) ?? []), noteElement]
    const writing = elements.some((element) => element.contains(active)) ? (active as HTMLElement) : null
    const changes = changeFrom(view.state.doc, text)
    const original = isBoth ? changeFrom(getOriginalDoc(view.state), toText(before)) : null
    if (changes || original)
      view.dispatch({
        ...(changes && { changes }),
        effects: original ? [originalDocChangeEffect(view.state, original)] : [],
      })
    if (!placed && !note) return
    const roomFor = (element: HTMLElement, line: number, quote: string, isOld: boolean): Room => {
      if (isOld) return { ...roomAt(view.state, line), element }
      if (line === 0) return { at: 0, side: -1, element }
      // Under the last of its lines.
      const last = Math.min(line + quote.split('\n').length - 1, view.state.doc.lines)
      return { at: view.state.doc.line(last).to, side: 1, element }
    }
    const noted = note && roomFor(noteElement, spot?.line ?? 0, spot?.quote ?? '', isBoth && spot?.removed === true)
    const rooms = [
      ...(noted ? [noted] : []),
      ...(placed?.map(({ comment, element, isOld, line }) => roomFor(element, line, comment.quote, isOld)) ?? []),
    ]
    // What is above the first line shows also when that is folded.
    for (const { at, side } of rooms) if (side >= 0 || at > 0) reveal(view, at)
    const isNew = noteBefore.current !== (note?.id ?? null)
    noteBefore.current = note?.id ?? null
    view.dispatch({
      effects: [
        setBelow.of(rooms),
        // What is far from sight isn't drawn, and couldn't get the focus.
        ...(noted && isNew ? [EditorView.scrollIntoView(noted.at, { y: 'center' })] : []),
      ],
    })
    const sizes = new ResizeObserver(() => view.requestMeasure())
    for (const { element } of rooms) sizes.observe(element)
    // A box that moves with its line, or whose line is written anew, is taken out for a moment.
    if (writing?.isConnected && writing !== document.activeElement) writing.focus({ preventScroll: true })
    isPlacing.current = false
    if (made.current) placed?.at(-1)?.element.querySelector('textarea')?.focus()
    made.current = false
    return () => sizes.disconnect()
    // What is gone moves with the changes and not with its lines.
  }, [view, places, noteAt, before, after])

  // Once the view has the text that they are of.
  useLayoutEffect(() => {
    if (view) showMoved(view, moved)
  }, [view, moved])

  const entering = steps?.entering ?? null
  useLayoutEffect(() => {
    if (!view || entering === null) return
    const change = enterIn(view.state, entering)
    if (change) goToChange(view, change)
    latestSteps.current?.onEntered()
  }, [view, entering])

  // The agent may have moved the lines since, or changed them.
  useEffect(() => {
    if (!isFile || !review) return
    for (const { comment } of placed ?? []) {
      if (comment.whole) continue
      // Where else lines are gone from, they have other numbers.
      if (comment.removed && (review.base === null || comment.madeOn !== 'SinceBase')) continue
      const now = comment.removed
        ? follow(comment, isBoth ? oldLines : lines, review.base)
        : follow(comment, lines, review.file)
      if (
        now.line !== comment.line ||
        now.changed !== (comment.changed ?? false) ||
        now.file !== (comment.file ?? null) ||
        now.isOnly !== (comment.isOnly ?? false)
      )
        review.change(comment.id, now)
    }
  }, [isFile, places, review?.file, review?.base])

  return (
    <div ref={parent}>
      {view && note && createPortal(note.draw(spot), noteElement, 'note')}
      {review &&
        placed?.map(({ comment, element, isChanged }) =>
          createPortal(
            <CommentBox
              comment={comment}
              isChanged={isChanged}
              review={review}
              onDone={() => view?.focus()}
              onLeave={() => !isPlacing.current && !isWritten(comment) && review.remove(comment.id)}
            />,
            element,
            comment.id,
          ),
        )}
    </div>
  )
}

export const DiffView = (props: Omit<Parameters<typeof LoadedDiff>[0], 'language'>) => {
  const { after, before, path } = props
  const language = useLanguage(path)
  // Waiting is hardly ever noticeable, and highlighting afterwards would leave out the removed lines.
  if (language === undefined) return null
  return <LoadedDiff key={`${before === null} ${after === null}`} {...props} language={language} />
}
