import { closeBrackets, insertBracket } from '@codemirror/autocomplete'
import { toggleComment } from '@codemirror/commands'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { isCode, loadLanguage } from '../src/renderer/editor.ts'
import { fileIn } from '../src/renderer/files/links.ts'
import { highlighterFor } from '../src/renderer/highlight.ts'

/** Every coloured part with what it is, but for brackets and the like. */
const colours = async (name: string, code: string) =>
  ((await highlighterFor(name))?.(code) ?? [])
    .filter(({ classes }) => classes !== '' && !classes.includes('punctuation'))
    .map(({ classes, text }) => `${text}:${classes.replaceAll('tok-', '')}`)
const stateOf = async (path: string, doc: string, selection = 0) => {
  const state = EditorState.create({
    doc,
    selection: { anchor: selection },
    extensions: [await loadLanguage(path), closeBrackets()],
  })
  ensureSyntaxTree(state, doc.length, 5_000)
  return state
}

describe('SQL', () => {
  it('goes on after an apostrophe in a comment of Jinja', async () => {
    const found = await colours('sql', "{# Don't join here #}\nselect id from {{ ref('orders') }} where a = 'x'")
    assert.deepStrictEqual(found, [
      " Don't join here :comment",
      'select:keyword',
      'from:keyword',
      'ref:variableName',
      "'orders':string",
      'where:keyword',
      '=:operator',
      "'x':string",
    ])
  })
  it('without Jinja is coloured as SQL alone', async () => {
    const code = `-- it's a comment\nselect "a", count(*) as n from t where b = 'it''s' and c > 1.5 /* x */;\ncreate table t (id int);`
    const { StandardSQL } = await import('@codemirror/lang-sql')
    const { classHighlighter, highlightCode } = await import('@lezer/highlight')
    const plain: Array<string> = []
    const { parser } = StandardSQL.language
    highlightCode(
      code,
      parser.parse(code),
      classHighlighter,
      (text, classes) =>
        classes && !classes.includes('punctuation') && plain.push(`${text}:${classes.replaceAll('tok-', '')}`),
      () => {},
    )
    assert.deepStrictEqual(await colours('sql', code), plain)
  })
  it.each(['select 1', '{{ config() }}'])('%s is commented out with --', async (line) => {
    let doc = ''
    const state = await stateOf('models/a.sql', line)
    toggleComment({ state, dispatch: (transaction) => (doc = transaction.state.doc.toString()) })
    assert.strictEqual(doc, `-- ${line}`)
  })
  it.each(['(', "'", '{'])('closes %s', async (bracket) => {
    const state = await stateOf('a.sql', 'select ', 7)
    assert.strictEqual(insertBracket(state, bracket)?.state.doc.length, 9)
  })
})

it.each([
  ...['Makefile', 'src/makefile', 'GNUmakefile', 'rules.mk', 'justfile', '.gitignore', 'web/.dockerignore'],
  ...['.worktreeinclude', 'requirements.txt', 'requirements-dev.txt', '.github/CODEOWNERS'],
])('%s has comments, though no language', async (path) => {
  let state = await stateOf(path, '\tone')
  const toggle = () =>
    toggleComment({
      state,
      dispatch: (transaction) => {
        state = transaction.state
      },
    })
  toggle()
  assert.strictEqual(state.doc.toString(), '\t# one')
  toggle()
  assert.strictEqual(state.doc.toString(), '\tone')
  assert.isFalse(isCode(path))
})
it('other text has no comments', async () => {
  for (const path of ['notes.txt', 'my-requirements.txt', 'Makefile.txt'])
    assert.isFalse(toggleComment({ state: await stateOf(path, 'one'), dispatch: () => {} }), path)
})

it('files of a shell and of Terraform have colours', async () => {
  for (const path of [
    '.env',
    'app/.env.local',
    '.envrc',
    '.zshrc',
    '.zprofile',
    'a.zsh',
    'main.tf',
    'x.tfvars',
    'a.hcl',
  ])
    assert.isTrue(isCode(path), path)
  assert.isFalse(isCode('.environment'))
  assert.deepStrictEqual(fileIn('/w', 'main.tf:3'), { path: 'main.tf', line: 3 })
  assert.isNull(fileIn('/w', '.zshrc'))
  assert.deepStrictEqual(fileIn('/w', '.env'), { path: '.env', line: undefined })
  const code = `# it's a bucket
resource "aws_s3_bucket" "logs" { // one
  /* two
  lines */ count = 3
  name  = "a-\\"logs"
  force = true
}`
  assert.deepStrictEqual(await colours('tf', code), [
    "# it's a bucket:comment",
    'resource:keyword',
    '"aws_s3_bucket":string',
    '"logs":string',
    '// one:comment',
    '/* two:comment',
    '  lines */:comment',
    'count:propertyName',
    '3:number',
    'name:propertyName',
    '"a-\\"logs":string',
    'force:propertyName',
    'true:atom',
  ])
})

it('a heredoc of Terraform is text up to its end word', async () => {
  const code = `a = <<-EOF
  #!/bin/sh
  rm /tmp/* # EOF

  EOF
count = 3
b = <<END
EOF
END
c = 4`
  assert.deepStrictEqual(await colours('tf', code), [
    'a:propertyName',
    '<<-EOF:string',
    '  #!/bin/sh:string',
    '  rm /tmp/* # EOF:string',
    '  EOF:string',
    'count:propertyName',
    '3:number',
    'b:propertyName',
    '<<END:string',
    'EOF:string',
    'END:string',
    'c:propertyName',
    '4:number',
  ])
})
