// Codex 0.179 with an isolated CODEX_HOME and a local fake Responses API: no account, no real model.
// The fake API records the exact prompt Codex sends, and asks Codex to write into the memory dir.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { startCodex } from './codex-client.ts'
import { codexConfig, codexInstructions, createFixture, report, words } from './fixture.ts'

const f = createFixture(process.env.FIXTURE ?? 'codex-wire')
const bin = process.env.CODEX_BIN ?? join(import.meta.dirname, 'node_modules/.bin/codex')
const env = (codexHome: string) => ({ PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: f.home, CODEX_HOME: codexHome })
const target = join(f.memory, 'from-sandbox.md'), outside = join(f.root, 'outside.md')

const requests: any[] = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => { body += d }).on('end', () => {
    if (!req.url?.endsWith('/responses')) return res.writeHead(404).end()
    requests.push(JSON.parse(body))
    const exec = (id: string, cmd: string) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name: 'exec_command', arguments: JSON.stringify({ cmd }) })
    const output = requests.length === 1
      ? [exec('inside', `echo ok > '${target}'`), exec('outside', `echo bad > '${outside}'`)]
      : [{ type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text: 'done', annotations: [] }] }]
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('response.created', { response: { id: 'r' } })
    output.forEach((item, output_index) => event('response.output_item.done', { output_index, item }))
    event('response.completed', { response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
    res.end()
  })
}).listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const { port } = server.address() as { port: number }

const newHome = (name: string) => {
  const home = join(f.root, name)
  mkdirSync(home)
  writeFileSync(join(home, 'config.toml'), `model = "fake"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\n`)
  return home
}
const start = { cwd: f.repo, sandbox: 'workspace-write', approvalPolicy: 'never', ephemeral: true, developerInstructions: codexInstructions(f), config: codexConfig(f) }
const trusted = (home: string) => readFileSync(join(home, 'config.toml'), 'utf8').includes('trust_level')

const home = newHome('codex-home')
const codex = await startCodex(bin, env(home))
report('version', true, codex.info.userAgent)
const { thread, instructionSources, sandbox } = await codex.request('thread/start', start)
report('repo AGENTS.md loaded, stray CLAUDE.md not', JSON.stringify(instructionSources) === JSON.stringify([join(f.repo, 'AGENTS.md')]), JSON.stringify(instructionSources))
report('memory dir in writable roots', sandbox.writableRoots?.includes(f.memory), JSON.stringify(sandbox))
report('workspace-write writes trust to config.toml (expected by the design)', trusted(home))

const claudeOnly = await codex.request('thread/start', { ...start, cwd: f.claudeOnlyRepo })
report('CLAUDE.md fallback', claudeOnly.instructionSources.some((s: string) => s.endsWith('CLAUDE.md')))

const skillNames = async () => (await codex.request('skills/list', { cwds: [f.repo], forceReload: true })).data[0].skills.map((s: any) => s.name)
report('~/.agents/skills found natively', (await skillNames()).includes('spike-skill'))
const extra = join(f.root, 'extra-skills')
mkdirSync(join(extra, 'extra-skill'), { recursive: true })
writeFileSync(join(extra, 'extra-skill/SKILL.md'), '---\nname: extra-skill\ndescription: extra\n---\nbody\n')
await codex.request('skills/extraRoots/set', { extraRoots: [extra] })
report('skills/extraRoots/set', (await skillNames()).includes('extra-skill'))

const { status, error } = await codex.turn(thread.id, 'go', 40_000)
report('turn ran', status === 'completed', JSON.stringify(error ?? status))
const prompt = JSON.stringify(requests[0])
for (const key of ['global', 'repo', 'memoryIndex'] as const) report(`prompt has ${key}`, prompt.includes(words[key]))
report('prompt lists the skill with its description', prompt.includes('Reveals the skill codeword'))
report('prompt has the MCP tool', prompt.includes('Returns the MCP codeword'))
report('sandbox allows writing to memory', existsSync(target), JSON.stringify(requests[1]?.input?.filter((i: any) => i.type === 'function_call_output').map((i: any) => i.output)).slice(0, 700))
report('sandbox blocks writing elsewhere', !existsSync(outside))
report('no approval requests', codex.approvals.length === 0)
for (const [name, features, listed] of [['default', {}, null], ['true', { omit_skill_descriptions: true }, false]] as const) {
  const control = await codex.request('thread/start', { ...start, config: { ...start.config, features } })
  await codex.turn(control.thread.id, 'go', 20_000)
  const has = JSON.stringify(requests.at(-1)).includes('Reveals the skill codeword')
  report(`control: omit_skill_descriptions ${name}`, listed === null || has === listed, `description listed: ${has}`)
}
codex.stop()

// How can the app avoid Codex writing trust into the user's config?
const variants: [string, string[], object][] = [
  ['read-only sandbox', [], { ...start, sandbox: 'read-only' }],
  ['-c projects.<cwd>.trust_level at launch', ['-c', `projects={"${f.repo}"={trust_level="trusted"}}`], start],
  ['projects.<cwd>.trust_level in thread/start.config', [], { ...start, config: { ...start.config, projects: { [f.repo]: { trust_level: 'trusted' } } } }],
]
await Promise.all(variants.map(async ([name, args, params], i) => {
  const h = newHome(`codex-home-${i}`)
  const c = await startCodex(bin, env(h), args)
  await c.request('thread/start', params)
  report(`config.toml untouched with ${name}`, !trusted(h))
  c.stop()
}))
writeFileSync(join(f.root, 'requests.json'), JSON.stringify(requests, null, 2))
server.close()
server.closeAllConnections()
