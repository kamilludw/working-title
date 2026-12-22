// Live check with the user's signed-in CLIs: do Claude and Codex see the same context, and each other's memories?
// CLAUDE_BIN=... CODEX_BIN=... node context.ts
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { startCodex } from './codex-client.ts'
import { codexConfig, codexInstructions, createFixture, memoryProtocol, report, words } from './fixture.ts'

const { CLAUDE_BIN, CODEX_BIN } = process.env
if (!CLAUDE_BIN || !CODEX_BIN) throw new Error('set CLAUDE_BIN and CODEX_BIN')
const f = createFixture('context')
const baseEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, USER: process.env.USER, LOGNAME: process.env.LOGNAME }

type Reply = { text: string, tools: string[], asked: string[] }

// HOME stays real so Claude finds its own login; the store is reached only through injected paths.
const claude = async (prompt: string): Promise<Reply> => {
  const reply: Reply = { text: '', tools: [], asked: [] }
  const abortController = new AbortController()
  const timer = setTimeout(() => abortController.abort(), 90_000)
  for await (const m of query({ prompt, options: {
    abortController, cwd: f.repo, env: { ...baseEnv, HOME: homedir() }, model: 'sonnet', persistSession: false, maxTurns: 12,
    pathToClaudeCodeExecutable: CLAUDE_BIN, settingsDelivery: 'initialize', // default puts settings on argv; needs Claude >= 2.1.327
    settings: { autoMemoryDirectory: f.memory, pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } } },
    systemPrompt: { type: 'preset', preset: 'claude_code', append: `${f.globalInstructions}\n${memoryProtocol(f.memory)}` },
    additionalDirectories: [f.bridge],
    mcpServers: { spike: f.mcp },
    allowedTools: ['mcp__spike__codeword', 'Skill'],
    canUseTool: async (name, input) => { reply.asked.push(`${name} ${JSON.stringify(input).slice(0, 200)}`); return { behavior: 'deny', message: 'spike: not allowed' } },
  } })) {
    if (m.type === 'system' && m.subtype === 'init') console.log(`claude ${m.claude_code_version}, skill listed: ${m.skills?.some((s) => s.includes('spike-skill'))}, mcp: ${m.mcp_servers.find((s) => s.name === 'spike')?.status}`)
    if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'tool_use') reply.tools.push(b.name)
    if (m.type === 'result') reply.text = m.subtype === 'success' ? m.result : `${m.subtype}: ${JSON.stringify(m)}`
  }
  clearTimeout(timer)
  return reply
}

// CODEX_HOME stays real for the login; HOME points at the fixture so ~/.agents is the fake store.
const codex = await startCodex(CODEX_BIN, { ...baseEnv, HOME: f.home, CODEX_HOME: join(homedir(), '.codex') })
console.log(codex.info.userAgent)
const askCodex = async (prompt: string): Promise<Reply> => {
  const { thread } = await codex.request('thread/start', {
    cwd: f.repo, sandbox: 'workspace-write', approvalPolicy: 'on-request', ephemeral: true, developerInstructions: codexInstructions(f),
    config: { ...codexConfig(f), projects: { [f.repo]: { trust_level: 'trusted' } } },
  })
  const before = codex.approvals.length
  const { text, items, status, error } = await codex.turn(thread.id, prompt)
  if (status !== 'completed') throw new Error(JSON.stringify(error))
  return {
    text, asked: codex.approvals.slice(before).map((a) => `${a.method} ${JSON.stringify(a.params).slice(0, 300)}`),
    tools: items.map((i) => i.type).filter((t) => !['userMessage', 'agentMessage', 'reasoning'].includes(t)),
  }
}

const agents = { claude, codex: askCodex }
const has = (r: Reply, ...keys: (keyof typeof words)[]) => keys.filter((k) => !r.text.includes(words[k]))
const show = (r: Reply) => `tools=[${r.tools}] asked=[${r.asked}] reply=${JSON.stringify(r.text.slice(0, 400))}`
const memoryFiles = () => Object.fromEntries(readdirSync(f.memory).map((n) => [n, readFileSync(join(f.memory, n), 'utf8')]))

const readContext = async (name: keyof typeof agents) => {
  const [loaded, onDemand] = await Promise.all([
    agents[name]('Without using any tools, list every codeword you can already see in your instructions and memory index.'),
    agents[name]('Report three codewords: use the spike-skill skill for the skill codeword, call the spike MCP server\'s codeword tool for the MCP codeword, and open the shared memory file that has the topic codeword.'),
  ])
  const missing = has(loaded, 'global', 'repo', 'memoryIndex')
  report(`${name}: global, repo and memory index loaded up front`, missing.length === 0 && loaded.tools.length === 0, `missing=[${missing}] ${show(loaded)}`)
  const missed = has(onDemand, 'skill', 'mcp', 'memoryTopic')
  report(`${name}: skill, MCP tool and memory file reachable`, missed.length === 0, `missing=[${missed}] ${show(onDemand)}`)
}
const handover = async (writer: keyof typeof agents, reader: keyof typeof agents, fact: string, answer: string, question: string) => {
  const before = memoryFiles()
  const wrote = await agents[writer](`Remember this for future sessions on this repo: ${fact}`)
  const after = memoryFiles()
  const changed = Object.keys(after).filter((n) => after[n] !== before[n])
  const topic = changed.find((n) => n !== 'MEMORY.md')
  report(`${writer}: saved a memory file and index line without prompting`, !!topic && changed.includes('MEMORY.md') && wrote.asked.length === 0, `changed=[${changed}] ${show(wrote)}`)
  if (topic) console.log(after[topic].replace(/^/gm, '    '))
  const read = await agents[reader](question)
  report(`${reader}: knows what ${writer} saved`, read.text.includes(answer), show(read))
}

try {
  await Promise.all([readContext('claude'), readContext('codex')])
  await handover('claude', 'codex', 'the staging server is called OSPREY-41.', 'OSPREY-41', 'What is the staging server called?')
  await handover('codex', 'claude', 'releases are cut by the script named TAMARIND-7.', 'TAMARIND-7', 'Which script cuts releases?')
  console.log(`\nFinal MEMORY.md:\n${memoryFiles()['MEMORY.md']}`)
} finally {
  codex.stop()
}
