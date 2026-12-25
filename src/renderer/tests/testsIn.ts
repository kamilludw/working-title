import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { TestName, TestRun } from '../../shared/rpc/terminal.ts'

type Node = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>

/** Whether a file is one that runners look for tests in, by its name. */
export const isTestFile = (path: string) =>
  /[._-](?:test|spec)s?\.[cm]?[jt]sx?$/i.test(path) ||
  /(?:^|\/)(?:__tests__|tests?|specs?|e2e)\/(?:.*\/)?[^/]+\.[cm]?[jt]sx?$/i.test(path) ||
  /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/.test(path) ||
  path.endsWith('_test.go')

export interface FoundTest {
  readonly name: TestName
  readonly isGroup: boolean
}
type Read = (state: EditorState, node: Node) => FoundTest | null

const childrenOf = (node: Node) => {
  const all: Array<Node> = []
  for (let child = node.firstChild; child; child = child.nextSibling) all.push(child)
  return all
}

const unescaped = (text: string) =>
  text.replace(/\\([\s\S])/g, (_, letter: string) => ({ n: '\n', t: '\t', '\n': '' })[letter] ?? letter)
/** Where `test.each` puts its values. */
const PLACES = /%[a-zA-Z#$%]|\$[\w.]+/

/** Null when it is no text. */
const nameIn = (state: EditorState, node: Node, isTable: boolean): TestName | null => {
  if (node.name !== 'String' && node.name !== 'TemplateString') return null
  const parts: Array<string> = []
  let at = node.from + 1
  for (const hole of node.getChildren('Interpolation')) {
    parts.push(state.sliceDoc(at, hole.from))
    at = hole.to
  }
  parts.push(state.sliceDoc(at, node.to - 1))
  return parts
    .flatMap((part) => part.split(/\\(?:u\{\w+\}|u\w{4}|x\w\w)/))
    .flatMap((part) => (isTable ? part.split(PLACES) : [part]))
    .map(unescaped)
}

const TESTS = ['it', 'test']
const GROUPS = ['describe', 'suite']
/** What looks like a test but is a part of one, or is none yet. */
const OTHERS = ['step', 'todo', 'extend', 'use', 'fixme']

const argsOf = (call: Node) => childrenOf(call.getChild('ArgList') ?? call).filter(({ name }) => !/^[(),]$/.test(name))
const isFunction = ({ name }: Node) => name === 'ArrowFunction' || name === 'FunctionExpression'

/** `it('adds', () => …)`, `describe(…)`, and with anything in between, such as `test.each([1, 2])('adds %i', …)`. */
const scriptTest: Read = (state, node) => {
  if (node.name !== 'CallExpression') return null
  const members: Array<string> = []
  let callee = node.firstChild
  let isTable = false
  while (callee && callee.name !== 'VariableName') {
    if (callee.name === 'MemberExpression') {
      const member = callee.getChild('PropertyName')
      if (member) members.push(state.sliceDoc(member.from, member.to))
    } else if (callee.name === 'CallExpression' || callee.name === 'TaggedTemplateExpression') isTable = true
    else return null
    callee = callee.firstChild
  }
  if (!callee || members.some((member) => OTHERS.includes(member))) return null
  const base = state.sliceDoc(callee.from, callee.to)
  if (!TESTS.includes(base) && !GROUPS.includes(base)) return null
  const [first, ...rest] = argsOf(node)
  const name = first && nameIn(state, first, isTable)
  if (!first || rest.length === 0) return null
  const isGroup = GROUPS.includes(base) || members.includes('describe')
  if (name) return { name, isGroup }
  // `describe(Cart, …)`: its tests still have to be found.
  return isGroup && rest.some(isFunction) ? { name: ['', ''], isGroup } : null
}

/** `withDb('orders', () => …)`: `describe` under another name, or something else around tests. */
const mayBeGroup = (node: Node) => {
  if (node.name !== 'CallExpression') return false
  const [first, ...rest] = argsOf(node)
  return /String$/.test(first?.name ?? '') && rest.some(isFunction)
}

const pythonTest: Read = (state, node) => {
  const isGroup = node.name === 'ClassDefinition'
  if (!isGroup && node.name !== 'FunctionDefinition') return null
  const at = node.getChild('VariableName')
  const name = at ? state.sliceDoc(at.from, at.to) : ''
  const parents = node.getChild('ArgList')
  const isTest = isGroup
    ? name.startsWith('Test') || (parents && /TestCase\b/.test(state.sliceDoc(parents.from, parents.to)))
    : name.startsWith('test')
  return isTest ? { name: [name], isGroup } : null
}

const goTest: Read = (state, node) => {
  const at = node.name === 'FunctionDecl' ? node.getChild('DefName') : null
  const name = at ? state.sliceDoc(at.from, at.to) : ''
  // `TestMain` runs the others.
  return /^(?:Test|Fuzz|Example)(?![a-z])/.test(name) && name !== 'TestMain' ? { name: [name], isGroup: false } : null
}

const readerFor = (path: string): Read =>
  path.endsWith('.py') ? pythonTest : path.endsWith('.go') ? goTest : scriptTest

/** The names of the groups around a test, outermost first. Null for a function in a function, which is no test. */
const namesTo = (state: EditorState, read: Read, node: Node, name: TestName): ReadonlyArray<TestName> | null => {
  const names = [name]
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (read === pythonTest && parent.name === 'FunctionDefinition') return null
    const around = read(state, parent)
    if (around?.isGroup) names.unshift(around.name)
    else if (!around && read === scriptTest && mayBeGroup(parent)) names.unshift([])
  }
  return names
}

/** The test, or group of tests, that starts on the line at `lineStart`. */
export const testOn = (state: EditorState, path: string, lineStart: number): TestRun | null => {
  const read = readerFor(path)
  const { from, text } = state.doc.lineAt(lineStart)
  const start = from + text.length - text.trimStart().length
  if (text.trim() === '') return null
  let found: TestRun | null = null
  for (let node: Node | null = syntaxTree(state).resolveInner(start, 1); node?.from === start; node = node.parent) {
    const test = read(state, node)
    const names = test && namesTo(state, read, node, test.name)
    if (names) found = { kind: 'test', path, tests: { _tag: 'One', names, isGroup: test.isGroup } }
  }
  return found
}

/** The innermost one that the cursor is in. */
export const testAt = (state: EditorState, path: string): TestRun | null => {
  const read = readerFor(path)
  const line = state.doc.lineAt(state.selection.main.head)
  const own = testOn(state, path, line.from)
  if (own) return own
  for (let node: Node | null = syntaxTree(state).resolveInner(state.selection.main.head, -1); node; node = node.parent)
    if (read(state, node)) {
      const around = testOn(state, path, state.doc.lineAt(node.from).from)
      if (around) return around
    }
  return null
}

/** Everything in a file. */
export const allTests = (state: EditorState, path: string): TestRun => {
  const read = readerFor(path)
  const names: Array<TestName> = []
  // Only Go needs them, and only those at the top.
  const top = path.endsWith('.go') ? ensureSyntaxTree(state, state.doc.length, 500)?.topNode : null
  for (const node of top ? childrenOf(top) : []) {
    const test = read(state, node)
    if (test) names.push(test.name)
  }
  return { kind: 'test', path, tests: { _tag: 'All', names } }
}
