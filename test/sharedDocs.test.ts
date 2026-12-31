import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { bringNotes, claudeMemoryDir, missingClaudeNotes, moveMemory } from '../src/backend/context/claudeMemory.ts'
import { addMcpServer, listMcpServers, removeMcpServer, words } from '../src/backend/context/mcpServers.ts'
import { deleteNote, listMemory, listSharedSkills, readDoc, saveDoc } from '../src/backend/context/sharedDocs.ts'
import { findMemory, load, memoryKey } from '../src/backend/SharedContext.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { Rejected } from '../src/shared/rejected.ts'

/** A home folder of its own, as `os.homedir` reads `HOME`. */
const home = Effect.acquireRelease(
  Effect.sync(() => {
    const before = process.env.HOME
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'home-')))
    process.env.HOME = dir
    return { dir, before }
  }),
  ({ before, dir }) =>
    Effect.sync(() => {
      process.env.HOME = before
      rmSync(dir, { recursive: true, force: true })
    }),
).pipe(
  Effect.map(({ dir }) => ({
    dir,
    write: (path: string, text: string) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    },
    read: (path: string) => readFileSync(join(dir, path), 'utf8'),
  })),
)
const none = new Rejected({ message: 'none' })
const projectId = ProjectId.make('p')

describe('shared docs', () => {
  it.effect('save what the user wrote, but not over what an agent wrote meanwhile', () =>
    Effect.gen(function* () {
      const { read, write } = yield* home
      const doc = { _tag: 'Instructions' } as const
      const empty = yield* readDoc(doc, none)
      assert.deepStrictEqual(empty, { text: '', version: null })
      // The app makes an empty one when it starts, which is no change.
      write('.agents/AGENTS.md', '')
      const saved = yield* saveDoc(doc, { ...empty, text: 'Be brief.\n' }, none)
      assert.strictEqual(read('.agents/AGENTS.md'), 'Be brief.\n')
      write('.agents/AGENTS.md', 'Agent was here.\n')
      const error = yield* Effect.flip(saveDoc(doc, { ...saved, text: 'Mine' }, none))
      assert.match(error.message, /Reload/)
      assert.strictEqual(read('.agents/AGENTS.md'), 'Agent was here.\n')
    }).pipe(Effect.scoped),
  )

  it.effect('save through a link, but never over one whose file is gone', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const doc = { _tag: 'Instructions' } as const
      write('dot/AGENTS.md', 'old')
      mkdirSync(join(dir, '.agents'))
      const link = join(dir, '.agents/AGENTS.md')
      symlinkSync('../dot/AGENTS.md', link)
      const { version } = yield* readDoc(doc, none)
      yield* saveDoc(doc, { version, text: 'new' }, none)
      assert.strictEqual(read('dot/AGENTS.md'), 'new')
      rmSync(join(dir, 'dot/AGENTS.md'))
      symlinkSync('../dot/mcp.json', join(dir, '.agents/mcp.json'))
      const errors = [
        yield* Effect.flip(saveDoc(doc, { version: null, text: 'x' }, none)),
        yield* Effect.flip(addMcpServer({ name: 'x', runs: 'y', needs: [] })),
      ]
      assert.deepStrictEqual(
        errors.map(({ message }) => message),
        ['AGENTS.md', 'mcp.json'].map(
          (name) => `${name} is a link to ../dot/${name}, which isn’t there. Nothing was saved.`,
        ),
      )
      assert.strictEqual(readlinkSync(link), '../dot/AGENTS.md')
      assert.deepStrictEqual(readdirSync(join(dir, 'dot')), [])
    }).pipe(Effect.scoped),
  )

  it.effect('list notes and skills, and stay inside their folders', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      write('memory/MEMORY.md', '- index')
      write('memory/a.md', '---\nname: tea\ndescription: "How to make it"\nmetadata:\n  type: user\n---\nname: no\n')
      write('.agents/skills/pdf/SKILL.md', '')
      write('.agents/skills/empty/README.md', '')
      const { index, notes } = yield* listMemory(join(dir, 'memory'))
      assert.deepStrictEqual(index, { lines: 1, characters: 7, unseen: 0 })
      assert.deepStrictEqual(
        notes.map(({ changedAt: _, ...note }) => note),
        [{ file: 'a.md', name: 'tea', description: 'How to make it' }],
      )
      assert.deepStrictEqual(yield* listSharedSkills, [{ name: 'pdf', codexLacksIt: 'NoDescription' }])
      const memory = Effect.succeed(join(dir, 'memory'))
      for (const file of ['../.agents/mcp.json', '../x.md', '.hidden.md', 'notes.txt'])
        yield* Effect.flip(readDoc({ _tag: 'Memory', projectId, file }, memory))
      yield* Effect.flip(readDoc({ _tag: 'Skill', name: '..' }, none))
    }).pipe(Effect.scoped),
  )

  it.effect('delete a note with its line in the index, and nothing that changed meanwhile', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const memory = Effect.succeed(join(dir, 'memory'))
      const trash = (path: string) => Effect.sync(() => renameSync(path, join(dir, 'trash', basename(path))))
      const remove = (file: string, how: Parameters<typeof deleteNote>[3] = trash) =>
        deleteNote(file, statSync(join(dir, 'memory', file)).mtimeMs, memory, how)
      const left = () =>
        readdirSync(join(dir, 'memory'))
          .filter((file) => file !== '.deleted')
          .sort()
      mkdirSync(join(dir, 'trash'))
      for (const file of ['tea.md', 'black tea.md', 'jam.md', 'last.md']) write(`memory/${file}`, file)
      yield* remove('last.md')
      assert.deepStrictEqual(left(), ['black tea.md', 'jam.md', 'tea.md'])
      assert.strictEqual(read('trash/last.md'), 'last.md')

      const kept = [
        '# Index\r\n\r\nSee [Tea](tea.md) first.\n',
        '- [Tea](tea.md) — goes with [Jam](jam.md)  \n',
        '- [Green tea](green-tea.md) — hook\n',
        '- [Broken](%.md)\n',
      ]
      const [head = '', ...rest] = kept
      const index = (...lines: ReadonlyArray<string>) => write('memory/MEMORY.md', lines.join(''))
      index(head, '- [Tea](tea.md) — hook\r\n', ...rest, '  * [Tea](./tea.md)\n- [Black](black%20tea.md)')
      const before = read('memory/MEMORY.md')
      write('jar.md', 'not a note')

      const old = yield* Effect.flip(deleteNote('tea.md', 1, memory, trash))
      assert.match(old.message, /changed this meanwhile/)
      for (const [file, path] of [
        ['MEMORY.md', 'memory/MEMORY.md'],
        ['memory.md', 'memory/MEMORY.md'],
        ['../jar.md', 'jar.md'],
        ['gone.md', 'jar.md'],
      ] as const)
        yield* Effect.flip(deleteNote(file, statSync(join(dir, path)).mtimeMs, memory, trash))
      assert.strictEqual(read('jar.md'), 'not a note')
      const failed = yield* Effect.flip(remove('tea.md', () => Effect.fail(new Rejected({ message: 'No Trash' }))))
      assert.strictEqual(failed.message, 'No Trash')
      assert.deepStrictEqual(left(), ['MEMORY.md', 'black tea.md', 'jam.md', 'tea.md'])
      assert.strictEqual(read('memory/MEMORY.md'), before)

      yield* remove('tea.md')
      assert.strictEqual(read('memory/MEMORY.md'), `${kept.join('')}- [Black](black%20tea.md)`)
      yield* remove('black tea.md')
      assert.strictEqual(read('memory/MEMORY.md'), kept.join(''))
      assert.deepStrictEqual(left(), ['MEMORY.md', 'jam.md'])

      // The index can't be written: the note is gone all the same.
      index('- [Jam](jam.md)\n')
      const stuck = yield* Effect.flip(
        remove('jam.md', (path) =>
          Effect.andThen(
            trash(path),
            Effect.sync(() => chmodSync(join(dir, 'memory'), 0o500)),
          ),
        ),
      )
      chmodSync(join(dir, 'memory'), 0o700)
      assert.match(stuck.message, /^jam\.md is in the Trash, but its line in MEMORY\.md is still there\./)
      assert.deepStrictEqual(left(), ['MEMORY.md'])
    }).pipe(Effect.scoped),
  )

  // As seen with Codex 0.171.0-alpha.13.
  it.effect('say which skills Codex leaves out', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      const skill = (name: string, text: string) => write(`.agents/skills/${name}/SKILL.md`, text)
      const good = '---\nname: x\ndescription: Does it\n---\n'
      skill('good', good)
      skill('windows', good.replaceAll('\n', '\r\n'))
      skill('folded', '---\ndescription: >\n  Does it\n---\n')
      skill('below', '---\ndescription:\n  Does it\n---\n')
      skill('bare', 'Does it')
      skill('empty', '---\ndescription:\nname: empty\n---\n')
      skill('quoted', '---\ndescription: ""\n---\n')
      skill('late', `\n${good}`)
      skill('unclosed', '---\ndescription: Does it\n')
      skill('named-64', good.replace('x', 'é'.repeat(64)))
      skill('named-65', good.replace('x', 'x'.repeat(65)))
      skill('f'.repeat(65), good.replace('name: x\n', ''))
      write('elsewhere/SKILL.md', good)
      symlinkSync(join(dir, 'elsewhere'), join(dir, '.agents/skills/linked-folder'))
      mkdirSync(join(dir, '.agents/skills/linked-file'))
      symlinkSync(join(dir, 'elsewhere/SKILL.md'), join(dir, '.agents/skills/linked-file/SKILL.md'))
      skill('.hidden', good)
      // macOS finds it by either name, and so does Claude.
      write('.agents/skills/lower/skill.md', good)
      const lacking = (yield* listSharedSkills).filter(({ codexLacksIt }) => codexLacksIt !== null)
      assert.deepStrictEqual(
        lacking.map(({ codexLacksIt, name }) => `${name} ${codexLacksIt}`),
        [
          ...['.hidden IsHidden', 'bare NoDescription'],
          'empty NoDescription',
          `${'f'.repeat(65)} NameTooLong`,
          'late NoDescription',
          'linked-file IsLink',
          ...(existsSync(join(dir, '.agents/skills/lower/SKILL.md')) ? ['lower OtherCase'] : []),
          'named-65 NameTooLong',
          'quoted NoDescription',
          'unclosed NoDescription',
        ],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('bring in what Claude remembers, without touching what is there', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const from = claudeMemoryDir('/Users/me/my.repo')
      assert.strictEqual(from, join(dir, '.claude/projects/-Users-me-my-repo/memory'))
      const to = join(dir, 'shared')
      const theirs = '.claude/projects/-Users-me-my-repo/memory'
      mkdirSync(to)
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), [])

      write(`${theirs}/new.md`, 'new')
      write(`${theirs}/same.md`, 'theirs')
      write(`${theirs}/sub/deep.md`, 'deep')
      write(`${theirs}/MEMORY.md`, '# Memory Index\n\n- [New](new.md) — hook\n- [Same](same.md) — theirs\n')
      write('shared/same.md', 'ours')
      write('shared/MEMORY.md', '- [Same](same.md) — ours')
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), ['new.md'])
      yield* bringNotes(from, to)
      assert.strictEqual(read('shared/new.md'), 'new')
      assert.strictEqual(read('shared/same.md'), 'ours')
      assert.strictEqual(read('shared/MEMORY.md'), '- [Same](same.md) — ours\n- [New](new.md) — hook\n')
      assert.strictEqual(read(`${theirs}/new.md`), 'new')
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), [])
    }).pipe(Effect.scoped),
  )

  it.effect('never offer a note again that was deleted here', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const [from, to] = [join(dir, 'theirs'), join(dir, 'shared')]
      const remove = (file: string) =>
        deleteNote(file, statSync(join(to, file)).mtimeMs, Effect.succeed(to), (path) =>
          Effect.sync(() => rmSync(path)),
        )
      write('shared/MEMORY.md', '')
      write('theirs/MEMORY.md', '- [Wrong](wrong.md)\n- [Old](old.md)\n')
      for (const name of ['wrong', 'old']) write(`theirs/${name}.md`, name)
      yield* bringNotes(from, to)
      yield* remove('wrong.md')
      yield* remove('old.md')
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), [])

      write('theirs/new.md', 'new')
      write('theirs/MEMORY.md', '- [Wrong](wrong.md)\n- [New](new.md)\n')
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), ['new.md'])
      yield* bringNotes(from, to)
      assert.strictEqual(read('shared/MEMORY.md'), '- [New](new.md)\n')
      assert.isFalse(existsSync(join(to, 'wrong.md')))
    }).pipe(Effect.scoped),
  )

  it.effect('never offer a deleted note again after the project moved, or moved back', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      const move = (from: string, to: string) => {
        renameSync(join(dir, from), join(dir, to))
        return moveMemory(join(dir, from), join(dir, to))
      }
      const missingIn = Effect.fnUntraced(function* (name: string) {
        const root = join(dir, name)
        return yield* missingClaudeNotes(claudeMemoryDir(root), yield* findMemory(root))
      })
      // Claude has the same folder for the first two names.
      write('my_app/.git/HEAD', 'ref: refs/heads/main')
      const theirs = claudeMemoryDir(join(dir, 'my_app'))
      write(`${theirs.slice(dir.length + 1)}/wrong.md`, 'wrong')
      const memory = yield* findMemory(join(dir, 'my_app'))
      mkdirSync(memory, { recursive: true })
      yield* bringNotes(theirs, memory)
      const { mtimeMs } = statSync(join(memory, 'wrong.md'))
      yield* deleteNote('wrong.md', mtimeMs, Effect.succeed(memory), (path) => Effect.sync(() => rmSync(path)))
      yield* move('my_app', 'my-app')
      assert.deepStrictEqual(yield* missingIn('my-app'), [])
      yield* move('my-app', 'store')
      yield* move('store', 'my_app')
      assert.deepStrictEqual(yield* missingIn('my_app'), [])
    }).pipe(Effect.scoped),
  )

  it.effect('bring in the rest of what Claude remembers after a note that could not be read', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const [from, to] = [join(dir, 'theirs'), join(dir, 'shared')]
      const lines = ['a', 'b', 'c'].map((name) => `- [${name}](${name}.md) — hook`)
      write('theirs/MEMORY.md', lines.join('\n'))
      for (const name of ['a', 'b', 'c']) write(`theirs/${name}.md`, name)
      write('shared/MEMORY.md', `${lines[2]}\n`)
      chmodSync(join(from, 'b.md'), 0)
      yield* Effect.flip(bringNotes(from, to))
      assert.include(yield* missingClaudeNotes(from, to), 'b.md')
      chmodSync(join(from, 'b.md'), 0o644)
      yield* bringNotes(from, to)
      assert.deepStrictEqual(yield* missingClaudeNotes(from, to), [])
      assert.sameMembers(read('shared/MEMORY.md').trim().split('\n'), lines)
    }).pipe(Effect.scoped),
  )

  it.effect('bring the memory along when a project was moved', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const memoryOf = (path: string) => `.agents/memory/${memoryKey(join(dir, path))}`
      write(`${memoryOf('shop')}/tea.md`, 'tea')
      write(`${memoryOf('shop')}/MEMORY.md`, '- [Tea](tea.md) — hook\n')
      write('new/.git/HEAD', 'ref: refs/heads/main')
      write('new/apps/web/x', '')
      yield* moveMemory(join(dir, 'shop'), join(dir, 'new'))
      assert.strictEqual(read(`${memoryOf('new')}/tea.md`), 'tea')
      assert.strictEqual(read(`${memoryOf('new')}/MEMORY.md`), '- [Tea](tea.md) — hook\n')
      // The memory is of the whole repo, also when the project is a folder in it.
      write(`${memoryOf('old')}/milk.md`, 'milk')
      yield* moveMemory(join(dir, 'old/apps/web'), join(dir, 'new/apps/web'))
      assert.strictEqual(read(`${memoryOf('new')}/milk.md`), 'milk')
      assert.strictEqual(read(`${memoryOf('old')}/milk.md`), 'milk')
    }).pipe(Effect.scoped),
  )

  it.effect('are one memory for a moved project and its worktrees, whatever still writes to the old place', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' })
      git('init', '-q', 'shop')
      git('-C', 'shop', 'commit', '-q', '--no-gpg-sign', '--allow-empty', '-m', 'x')
      git('-C', 'shop', 'worktree', 'add', '-q', '../tree')
      const [shop, store, tree] = [join(dir, 'shop'), join(dir, 'store'), join(dir, 'tree')]
      const old = yield* findMemory(shop)
      const oldName = `.agents/memory/${memoryKey(shop)}`
      write(`${oldName}/tea.md`, 'tea')
      write(`${oldName}/kept.txt`, 'not a note')
      renameSync(shop, store)
      yield* moveMemory(shop, store)

      const memory = yield* findMemory(store)
      assert.notStrictEqual(memory, old)
      assert.strictEqual(yield* findMemory(tree), memory)
      // An agent that was started before still knows the old path.
      write(`${oldName}/milk.md`, 'milk')
      git('-C', 'store', 'worktree', 'repair', tree)
      assert.strictEqual(yield* findMemory(tree), memory)
      assert.deepStrictEqual(readdirSync(memory).sort(), ['kept.txt', 'milk.md', 'tea.md'])
      const [kept = ''] = readdirSync(join(dir, '.agents/memory')).filter((name) => name.endsWith('.old'))
      assert.strictEqual(read(`.agents/memory/${kept}/tea.md`), 'tea')
      assert.strictEqual(read(`.agents/memory/${kept}/kept.txt`), 'not a note')

      // Another project in the same repo moves too. What was deleted meanwhile stays so.
      rmSync(join(memory, 'tea.md'))
      yield* moveMemory(join(shop, 'app'), join(store, 'app'))
      renameSync(store, shop)
      yield* moveMemory(store, shop)
      assert.strictEqual(yield* findMemory(shop), memory)
      assert.deepStrictEqual(readdirSync(memory).sort(), ['kept.txt', 'milk.md'])
      // Somebody threw it away.
      rmSync(memory, { recursive: true })
      assert.strictEqual(yield* findMemory(shop), memory)
    }).pipe(Effect.scoped),
  )

  it.effect('get their folder back for a worktree that knows only the first of two old places', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      const [first, second, third] = [join(dir, 'first'), join(dir, 'second'), join(dir, 'third')]
      write(`.agents/memory/${memoryKey(first)}/tea.md`, 'tea')
      yield* moveMemory(first, second)
      yield* moveMemory(second, third)
      const memory = yield* findMemory(third)
      rmSync(memory, { recursive: true })
      assert.strictEqual(yield* findMemory(first), memory)
    }).pipe(Effect.scoped),
  )

  it.effect('come along whatever they are and wherever they lie, the newer one of each', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const [shop, store] = ['shop', 'store'].map((name) => `.agents/memory/${memoryKey(join(dir, name))}`)
      const old = (path: string, text: string) => {
        write(path, text)
        utimesSync(join(dir, path), 1_000, 1_000)
      }
      old(`${shop}/topics/deploy.md`, 'old')
      old(`${shop}/MEMORY.md`, '- [Deploy](topics/deploy.md)\n- [Ports](topics/ports.md)\n')
      old(`${shop}/topics/ports.md`, 'ports')
      write(`${shop}/prices.bin`, '')
      writeFileSync(join(dir, `${shop}/prices.bin`), Buffer.from([0xff, 0, 0xfe]))
      // An agent may run the one, and look whether the other is there.
      old(`${shop}/check.sh`, 'true')
      chmodSync(join(dir, `${shop}/check.sh`), 0o755)
      write(`${shop}/secret.json`, '{}')
      chmodSync(join(dir, `${shop}/secret.json`), 0o600)
      write(`${shop}/DONE`, '')
      write(`${shop}/empty.md`, '')
      write(`${shop}/count`, '')
      old(`${store}/count`, '1')
      write(`${shop}/clash/a.md`, 'a')
      write(`${shop}/clash2`, 'a')
      write(`${shop}/clash3/a.md`, 'a')
      write(`${shop}/tea.md.1000.old`, 'older')
      write(`${shop}/.tea.md.half`, 'being written')
      write(`${shop}/linked.md`, 'newer')
      write('dot/style.md', 'style')
      for (const [name, to] of [
        ['style.md', '../../../dot/style.md'],
        ['dot', '../../../dot'],
        ['gone.md', 'nowhere.md'],
        ['round.md', 'round.md'],
      ] as const)
        symlinkSync(to, join(dir, `${shop}/${name}`))
      write(`${store}/topics/deploy.md`, 'new')
      write(`${store}/MEMORY.md`, '- [Deploy](topics/deploy.md) — better\n')
      write(`${store}/clash`, 'b')
      symlinkSync('nowhere', join(dir, `${store}/clash3`))
      symlinkSync('nowhere.md', join(dir, `${store}/linked.md`))
      write(`${store}/clash2/b.md`, 'b')
      yield* moveMemory(join(dir, 'shop'), join(dir, 'store'))
      const files = () => (readdirSync(join(dir, store ?? ''), { recursive: true }) as Array<string>).sort()
      const all = files()
      assert.deepStrictEqual(all, [
        ...['DONE', 'MEMORY.md', 'check.sh', 'clash', 'clash2', 'clash2/b.md', 'clash3', 'count', 'dot'],
        ...['dot/style.md', 'gone.md', 'linked.md', 'prices.bin', 'round.md', 'secret.json', 'style.md', 'topics'],
        ...['topics/deploy.md', 'topics/ports.md'],
      ])
      const modeOf = (name: string) => statSync(join(dir, `${store}/${name}`)).mode & 0o777
      assert.deepStrictEqual(['check.sh', 'secret.json'].map(modeOf), [0o755, 0o600])
      assert.strictEqual(read(`${store}/count`), '1')
      assert.strictEqual(read(`${store}/topics/deploy.md`), 'new')
      assert.strictEqual(
        read(`${store}/MEMORY.md`),
        '- [Deploy](topics/deploy.md) — better\n- [Ports](topics/ports.md)\n',
      )
      assert.deepStrictEqual([...readFileSync(join(dir, `${store}/prices.bin`))], [0xff, 0, 0xfe])
      assert.strictEqual(readlinkSync(join(dir, `${store}/style.md`)), '../../../dot/style.md')
      assert.strictEqual(read(`${store}/style.md`), 'style')
      assert.strictEqual(readlinkSync(join(dir, `${store}/linked.md`)), 'nowhere.md')
      // Back again: nothing is lost, and nothing kept twice.
      yield* moveMemory(join(dir, 'store'), join(dir, 'shop'))
      assert.strictEqual(yield* findMemory(join(dir, 'shop')), join(dir, store ?? ''))
      assert.deepStrictEqual(files(), all)
    }).pipe(Effect.scoped),
  )

  it.effect('are found through links that the user made, wherever the app runs', () =>
    Effect.gen(function* () {
      const { dir } = yield* home
      const memory = join(dir, '.agents/memory')
      const linked = (name: string, to: string) => {
        symlinkSync(to, join(memory, memoryKey(join(dir, name))))
        return findMemory(join(dir, name))
      }
      mkdirSync(join(memory, 'dot'), { recursive: true })
      const around = readdirSync(process.cwd())
      assert.strictEqual(yield* linked('there', 'dot'), join(memory, 'dot'))
      assert.strictEqual(yield* linked('gone', 'dots/new'), join(memory, 'dots/new'))
      // A link to a link, each from its own folder.
      symlinkSync('../newer', join(memory, 'dot/next'))
      assert.strictEqual(yield* linked('twice', 'dot/next'), join(memory, 'newer'))
      assert.deepStrictEqual(readdirSync(process.cwd()), around)
      const own = memoryKey(join(dir, 'circle'))
      symlinkSync(own, join(memory, 'back'))
      const { message } = yield* Effect.flip(linked('circle', 'back'))
      assert.strictEqual(message, `The links at ${join(memory, own)} lead to each other.`)
    }).pipe(Effect.scoped),
  )

  it.effect(
    'are one for all old places of a project that was back at one of them, but leave a folder of the user’s',
    () =>
      Effect.gen(function* () {
        const { dir, read, write } = yield* home
        const [first, second, third] = ['first', 'second', 'third'].map((name) => join(dir, name)) as [
          string,
          string,
          string,
        ]
        write(`.agents/memory/${memoryKey(first)}/tea.md`, 'tea')
        yield* moveMemory(first, second)
        yield* moveMemory(second, first)
        yield* moveMemory(first, third)
        const memory = yield* findMemory(third)
        for (const place of [first, second]) assert.strictEqual(yield* findMemory(place), memory)

        write('dot/milk.md', 'milk')
        const [linked, fourth] = [join(dir, 'linked'), join(dir, 'fourth')]
        symlinkSync('../../dot', join(dir, `.agents/memory/${memoryKey(linked)}`))
        yield* moveMemory(linked, fourth)
        assert.strictEqual(yield* findMemory(linked), yield* findMemory(fourth))
        assert.strictEqual(read('dot/milk.md'), 'milk')
      }).pipe(Effect.scoped),
  )

  it.effect('stay those of a repo that is still there when only a project in it moves to another', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const [old, now] = [join(dir, 'old'), join(dir, 'new')]
      const [oldName, newName] = [old, now].map((root) => `.agents/memory/${memoryKey(root)}`)
      write('old/.git/HEAD', 'ref: refs/heads/main')
      write('old/api/x', '')
      write('new/.git/HEAD', 'ref: refs/heads/main')
      write('new/web/x', '')
      write(`${newName}/build.md`, 'pnpm')
      utimesSync(join(dir, `${newName}/build.md`), 2_000_000_000, 2_000_000_000)
      write(`${oldName}/build.md`, 'make')
      write(`${oldName}/tea.md`, 'tea')
      yield* moveMemory(join(old, 'web'), join(now, 'web'))
      assert.strictEqual(read(`${newName}/tea.md`), 'tea')
      assert.strictEqual(basename(yield* findMemory(join(old, 'api'))), memoryKey(old))
      assert.strictEqual(read(`${oldName}/build.md`), 'make')
      assert.strictEqual(read(`${newName}/build.md`), 'pnpm')
    }).pipe(Effect.scoped),
  )

  it.effect('stay when only the capitals of the folder change', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      const [old, now] = [join(dir, 'Shop'), join(dir, 'shop')]
      write('Shop/.git/HEAD', 'ref: refs/heads/main')
      write(`.agents/memory/${memoryKey(old)}/tea.md`, 'tea')
      renameSync(old, now)
      yield* moveMemory(old, now)
      const memory = yield* findMemory(now)
      assert.strictEqual(basename(memory), memoryKey(now))
      assert.deepStrictEqual(readdirSync(memory), ['tea.md'])
    }).pipe(Effect.scoped),
  )

  it.effect('keep the newer notes when a project moves to where it was before', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const [shop, store] = ['shop', 'store'].map((name) => `.agents/memory/${memoryKey(join(dir, name))}`)
      const old = (path: string, text: string) => {
        write(path, text)
        utimesSync(join(dir, path), 1_000, 1_000)
      }
      write('shop/.git/HEAD', 'ref: refs/heads/main')
      write('store/.git/HEAD', 'ref: refs/heads/main')
      old(`${shop}/tea.md`, 'old')
      old(`${shop}/milk.md`, 'milk')
      old(`${shop}/MEMORY.md`, '# Rules\nUse npm.\n- [Tea](tea.md) — hook\n- [Milk](milk.md)\n')
      write(`${store}/tea.md`, 'new')
      write(`${store}/jam.md`, 'jam')
      write(`${store}/MEMORY.md`, '# Rules\nUse pnpm.\n- [Tea](tea.md) — better\n- [Jam](jam.md)\n')
      yield* moveMemory(join(dir, 'store'), join(dir, 'shop'))
      assert.strictEqual(read(`${shop}/tea.md`), 'new')
      assert.strictEqual(read(`${shop}/jam.md`), 'jam')
      assert.strictEqual(
        read(`${shop}/MEMORY.md`),
        '# Rules\nUse pnpm.\n- [Tea](tea.md) — better\n- [Jam](jam.md)\n- [Milk](milk.md)\n',
      )
      assert.strictEqual(read(`${shop}/tea.md.1000000.old`), 'old')
      const files = readdirSync(join(dir, `${shop}`))
      // Another project in the same repo moves too.
      yield* moveMemory(join(dir, 'store'), join(dir, 'shop'))
      write(`${shop}/tea.md`, 'newest')
      yield* moveMemory(join(dir, 'store'), join(dir, 'shop'))
      assert.strictEqual(read(`${shop}/tea.md`), 'newest')
      assert.deepStrictEqual(readdirSync(join(dir, `${shop}`)), files)
    }).pipe(Effect.scoped),
  )

  it.effect('bring the memory of a submodule along when the repo around it was moved', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* home
      const memoryOf = (repo: string) => `.agents/memory/${memoryKey(join(dir, repo, '.git/modules/lib'))}`
      write(`${memoryOf('app')}/tea.md`, 'tea')
      write('app2/.git/modules/lib/HEAD', 'ref: refs/heads/main')
      write('app2/packages/lib/.git', 'gitdir: ../../.git/modules/lib\n')
      yield* moveMemory(join(dir, 'app/packages/lib'), join(dir, 'app2/packages/lib'))
      assert.strictEqual(read(`${memoryOf('app2')}/tea.md`), 'tea')
    }).pipe(Effect.scoped),
  )

  it.effect('add and remove MCP servers, with names of secrets only, and keep the rest of the file', () =>
    Effect.gen(function* () {
      const { read, write } = yield* home
      write(
        '.agents/mcp.json',
        JSON.stringify({ note: 'mine', mcpServers: { old: { command: 'x', env: { A: 'secret' } } } }),
      )
      yield* addMcpServer({ name: 'files', runs: `npx -y "@org/files server" 'it'"'"'s'`, needs: ['TOKEN'] })
      yield* addMcpServer({ name: 'web', runs: 'https://mcp.example.com/v1', needs: ['KEY'] })
      const file = JSON.parse(read('.agents/mcp.json'))
      assert.strictEqual(file.note, 'mine')
      assert.deepStrictEqual(file.mcpServers.files, {
        command: 'npx',
        args: ['-y', '@org/files server', "it's"],
        env: { TOKEN: `\${TOKEN}` },
      })
      assert.strictEqual(file.mcpServers.web.headers.Authorization, `Bearer \${KEY}`)
      const listed = yield* listMcpServers({ KEY: 'k' })
      assert.notInclude(JSON.stringify(listed), 'secret')
      assert.deepStrictEqual(listed[2]?.needs, [{ name: 'KEY', isSet: true }])
      assert.deepStrictEqual(listed[1]?.needs, [{ name: 'TOKEN', isSet: false }])
      assert.match(
        (yield* Effect.flip(addMcpServer({ name: 'x', runs: 'y', needs: ['ghp_a-b'] }))).message,
        /not the secret/,
      )
      yield* removeMcpServer('files')
      assert.deepStrictEqual(
        (yield* listMcpServers({})).map(({ name }) => name),
        ['old', 'web'],
      )
      write('.agents/mcp.json', '{ "token": "secret", ')
      assert.notInclude((yield* Effect.flip(listMcpServers({}))).message, 'secret')
    }).pipe(Effect.scoped),
  )

  it.effect('refuse what can’t start an MCP server, without telling a value, and take what only looks like it', () =>
    Effect.gen(function* () {
      const { read, write } = yield* home
      const before = '{ "mcpServers": {} }'
      write('.agents/mcp.json', before)
      const add = (runs: string, name = 'x') => addMcpServer({ name, runs, needs: [] })
      const [json, line, variable] = [
        'Give only the command and its arguments, without the JSON around it.',
        'Give only the command or address at the end of that line.',
        'Put DATABASE_URL under Variables, and set its value in your shell.',
      ]
      for (const [runs, why] of [
        ['{ "mcpServers": { "db": { "command": "npx", "env": { "KEY": "secret" } } } }', json],
        [' "db": { "command": "npx" }', json],
        ['claude mcp add db -- npx -y db', line],
        ['codex  mcp add db --env KEY=secret -- npx -y db', line],
        ['DATABASE_URL=postgres://me:secret@host/db npx -y db', variable],
        ['DATABASE_URL="a secret" npx -y db', variable],
      ] as const)
        assert.strictEqual((yield* Effect.flip(add(runs))).message, why)
      assert.strictEqual(read('.agents/mcp.json'), before)

      const good = [
        'npx -y x',
        'env A=b npx x',
        'https://mcp.example.com/v1?a=b',
        'npx x --set a=b \'{"a":1}\'',
        '"/Applications/My App/server" --stdio',
        'claude mcp serve',
      ]
      for (const [at, runs] of good.entries()) yield* add(runs, `good${at}`)
      assert.deepStrictEqual(
        (yield* listMcpServers({})).map(({ runs }) => runs),
        good.map((runs) => runs.replaceAll('"/Applications/My App/server"', "'/Applications/My App/server'")),
      )
    }).pipe(Effect.scoped),
  )

  it.effect('leave out one MCP server that is not valid, by name only, and keep the others', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* home
      const file = (mcpServers: unknown) => write('.agents/mcp.json', JSON.stringify({ mcpServers }))
      const good = { command: 'good' }
      file({ good, port: { command: 'x', env: { PORT: 3000, KEY: 'secret' } }, none: null })
      const { mcpServers, notices } = yield* load(dir)
      assert.deepStrictEqual(mcpServers, { good })
      const skipped = (name: string) => `MCP server "${name}" from ~/.agents/mcp.json skipped: its entry is not valid.`
      assert.deepStrictEqual(notices, [skipped('port'), skipped('none')])
      assert.deepStrictEqual(
        (yield* listMcpServers({})).map(({ isValid, name }) => `${name} ${isValid}`),
        ['good true', 'port false', 'none false'],
      )
      file({ good })
      assert.deepStrictEqual((yield* load(dir)).notices, [])
      for (const wrong of ['{ "token": "secret", ', '{ "mcpServers": "secret" }']) {
        write('.agents/mcp.json', wrong)
        const { message } = yield* Effect.flip(load(dir))
        assert.strictEqual(message, '~/.agents/mcp.json is not valid. Fix it, then try again.')
      }
    }).pipe(Effect.scoped),
  )

  it('splits a command line', () => {
    assert.deepStrictEqual(words(`a "b c"d 'e  f' g\\ h`), { done: ['a', 'b cd', 'e  f'], open: 'g h' })
  })
})
