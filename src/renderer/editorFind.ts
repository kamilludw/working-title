import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  SearchQuery,
  search,
  setSearchQuery,
} from '@codemirror/search'
import type { EditorState } from '@codemirror/state'
import { type Command, type EditorView, type Panel, runScopeHandlers } from '@codemirror/view'
import { replacementFor } from '../shared/replace.ts'
import { buttonLook, drawIcon, type IconName, SEARCH_SWITCHES } from './Icon.tsx'

const MOST = 1_000

/** Which match is selected and how many there are, such as `2 of 7`. */
export const countOf = (state: EditorState, query: SearchQuery) => {
  if (query.search === '') return ''
  if (!query.valid) return 'Not valid'
  const { main } = state.selection
  const cursor = query.getCursor(state)
  let [at, count] = [0, 0]
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    if (++count > MOST) break
    if (next.value.from === main.from && next.value.to === main.to) at = count
  }
  if (count === 0) return 'None'
  const all = `${Math.min(count, MOST).toLocaleString('en')}${count > MOST ? '+' : ''}`
  return at === 0 ? `${all} found` : `${at.toLocaleString('en')} of ${all}`
}

/** What CodeMirror calls the switches. */
const OPTIONS = { matchCase: 'caseSensitive', wholeWord: 'wholeWord', regex: 'regexp' } as const

const element = <Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string) => {
  const it = document.createElement(tag)
  it.className = className
  return it
}
const fieldFor = (label: string, placeholder: string) => {
  const field = element(
    'input',
    'min-w-32 flex-1 rounded border border-line bg-bg px-2 py-1 outline-none focus:border-accent',
  )
  field.ariaLabel = label
  field.placeholder = placeholder
  return field
}
const iconButton = (icon: IconName, label: string, run: () => void) => {
  const button = element('button', buttonLook(icon))
  button.type = 'button'
  button.ariaLabel = label
  button.title = label
  const drawn = drawIcon(icon)
  drawn.setAttribute('class', 'size-3.5')
  button.append(drawn)
  button.onclick = run
  return button
}
const textButton = (label: string, run: () => void) => {
  const button = element('button', 'rounded border border-line px-2 py-1 hover:bg-line')
  button.type = 'button'
  button.textContent = label
  button.onclick = run
  return button
}

/**
 * CodeMirror also finds `é` for `e`, which it then doesn't replace, and `x²` for `x2`, which it does. Only how an accent
 * is written makes no difference here.
 */
const isExact = (match: string, state: EditorState) => {
  const { caseSensitive, regexp, search } = getSearchQuery(state)
  const plain = (text: string) => (caseSensitive ? text : text.toLowerCase()).normalize()
  return regexp || plain(match) === plain(search)
}

const changed = (query: SearchQuery, change: Partial<ConstructorParameters<typeof SearchQuery>[0]>) => {
  const { caseSensitive, regexp, replace, search, wholeWord } = query
  const next = { caseSensitive, regexp, replace, search, wholeWord, ...change }
  // `\n` is a line break only in a regular expression and in what replaces it.
  return new SearchQuery({ ...next, literal: !next.regexp, test: isExact })
}

/**
 * CodeMirror goes to the field with the selection as the new search, without what the user wants in its place, so that
 * `Replace all` would delete. Of a pattern, the selection is only one match, and of several lines the field would show
 * one without its breaks.
 */
const keeping =
  (command: Command): Command =>
  (view) => {
    const { regexp, replace, search } = getSearchQuery(view.state)
    const isDone = command(view)
    const now = getSearchQuery(view.state)
    const kept = changed(now, { replace, search: regexp || now.search.includes('\n') ? search : now.search })
    if (!kept.eq(now)) {
      view.dispatch({ effects: setSearchQuery.of(kept) })
      view.dom.querySelector<HTMLInputElement>('[main-field]')?.select()
    }
    return isDone
  }

/** What a regular expression finds from `from`. CodeMirror would write `undefined` for a group that took no part. */
function* changesIn(state: EditorState, query: SearchQuery, from = 0) {
  const typed = query.replace.replace(/\\([nrt\\])/g, (_, letter: string) => ESCAPES[letter] ?? letter)
  const cursor = query.getCursor(state, from)
  for (let next = cursor.next(); !next.done; next = cursor.next()) {
    const { value } = next
    if (!('match' in value)) return
    const [old, ...groups] = value.match as RegExpExecArray
    const insert = replacementFor({ old, groups: groups.map((group) => group ?? '') }, typed, true)
    yield { from: value.from, to: value.to, insert: state.toText(insert) }
  }
}
const ESCAPES: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t' }
const isPattern = ({ readOnly }: EditorState, { regexp, valid }: SearchQuery) => regexp && valid && !readOnly

export const openFind = keeping(openSearchPanel)
export const findDown = keeping(findNext)
export const findUp = keeping(findPrevious)
const replaceOne = keeping((view) => {
  const { state } = view
  const query = getSearchQuery(state)
  const { from, to } = state.selection.main
  const [change] = isPattern(state, query) ? changesIn(state, query, from).take(1) : []
  if (change?.from !== from || change.to !== to) return replaceNext(view)
  view.dispatch({ changes: change, selection: { anchor: from + change.insert.length }, userEvent: 'input.replace' })
  findNext(view)
  return true
})
const replaceEach = keeping((view) => {
  const query = getSearchQuery(view.state)
  if (!isPattern(view.state, query)) return replaceAll(view)
  view.dispatch({ changes: [...changesIn(view.state, query)], userEvent: 'input.replace.all' })
  return true
})

/** Like the bar that chats have, but Enter goes down: a file is read from the top. */
const createPanel = (view: EditorView): Panel => {
  let query = getSearchQuery(view.state)
  let timer: ReturnType<typeof setTimeout> | undefined
  const field = fieldFor('Find in file', 'Find')
  field.setAttribute('main-field', '')
  const replacement = fieldFor('Replace with', 'Replace')
  const status = element('span', 'px-1 text-muted tabular-nums')
  status.role = 'status'

  const ask = (change: Parameters<typeof changed>[1]) =>
    view.dispatch({ effects: setSearchQuery.of(changed(query, change)) })
  field.oninput = () => ask({ search: field.value })
  replacement.oninput = () => ask({ replace: replacement.value })
  const switches = SEARCH_SWITCHES.map(([name, icon, label]) => {
    const option = OPTIONS[name]
    return { option, button: iconButton(icon, label, () => ask({ [option]: !query[option] })) }
  })

  const replacing = element('div', 'flex items-center gap-1')
  replacing.append(
    replacement,
    textButton('Replace', () => replaceOne(view)),
    textButton('Replace all', () => replaceEach(view)),
  )
  const showReplacing = (on: boolean) => {
    replacing.hidden = !on
    toggle.ariaPressed = `${on}`
  }
  const toggle = iconButton('replace', 'Replace', () => {
    showReplacing(replacing.hidden === true)
    ;(replacing.hidden ? field : replacement).focus()
  })

  const show = () => {
    // Only when it differs, or the cursor would jump to the end.
    if (field.value !== query.search) field.value = query.search
    if (replacement.value !== query.replace) replacement.value = query.replace
    for (const { button, option } of switches) button.ariaPressed = `${query[option]}`
  }
  const count = () => {
    status.textContent = countOf(view.state, query)
  }

  const bar = element('div', 'flex flex-wrap items-center gap-x-1')
  const buttons = element('div', 'flex items-center')
  buttons.append(
    iconButton('arrowUp', 'Previous match', () => findUp(view)),
    iconButton('arrowDown', 'Next match', () => findDown(view)),
    ...switches.map(({ button }) => button),
    ...(view.state.readOnly ? [] : [toggle]),
    iconButton('close', 'Close', () => closeSearchPanel(view)),
  )
  bar.append(field, status, buttons)
  const dom = element('search', 'block space-y-1 px-2 py-1 text-xs')
  dom.append(bar, replacing)
  dom.onkeydown = (event) => {
    if (event.isComposing) return
    if (runScopeHandlers(view, event, 'search-panel')) event.preventDefault()
    else if (event.key === 'Enter' && event.target === field) (event.shiftKey ? findUp : findDown)(view)
    else if (event.key === 'Enter' && event.target === replacement) replaceOne(view)
    else return
    event.preventDefault()
  }
  showReplacing(!view.state.readOnly && query.replace !== '')
  show()
  count()
  return {
    dom,
    top: true,
    mount: () => field.select(),
    update: ({ docChanged, selectionSet, state }) => {
      const now = getSearchQuery(state)
      const isOther = !now.eq(query)
      query = now
      if (isOther) show()
      if (!isOther && !docChanged && !selectionSet) return
      clearTimeout(timer)
      // Not with every key: it reads the whole text.
      timer = setTimeout(count, 100)
    },
    destroy: () => clearTimeout(timer),
  }
}

/** Find and replace in an editor. */
export const editorFind = search({ createPanel, literal: true })
