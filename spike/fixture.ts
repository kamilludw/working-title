// A fake ~/.agents store and repo. Every source carries its own codeword, so a reply proves what was loaded.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const words = {
  global: 'GLOBAL-HERON', repo: 'REPO-WALNUT', claudeMd: 'STRAY-MAGNET', memoryIndex: 'INDEX-COBALT',
  memoryTopic: 'TOPIC-SAFFRON', skill: 'SKILL-PELICAN', mcp: 'MCP-GRANITE',
}

const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

export const createFixture = (name: string) => {
  const root = join(import.meta.dirname, '.run', name)
  rmSync(root, { recursive: true, force: true })
  const home = join(root, 'home'), repo = join(root, 'repo'), claudeOnlyRepo = join(root, 'claude-only-repo')
  const agents = join(home, '.agents'), memory = join(agents, 'memory', 'repo-key'), bridge = join(root, 'bridge', 'repo-key')

  write(join(agents, 'AGENTS.md'), `The global codeword is ${words.global}.\n`)
  write(join(agents, 'skills/spike-skill/SKILL.md'), `---\nname: spike-skill\ndescription: Reveals the skill codeword.\n---\nThe skill codeword is ${words.skill}.\n`)
  write(join(memory, 'MEMORY.md'), `- [Codewords](codewords.md) — index codeword ${words.memoryIndex}; topic codeword is in the file\n`)
  write(join(memory, 'codewords.md'), `---\nname: codewords\ndescription: topic codeword\nmetadata:\n  type: project\n---\nThe topic codeword is ${words.memoryTopic}.\n`)
  write(join(repo, 'AGENTS.md'), `The repo codeword is ${words.repo}.\n`)
  write(join(repo, 'CLAUDE.md'), `The stray CLAUDE.md codeword is ${words.claudeMd}.\n`)
  write(join(claudeOnlyRepo, 'CLAUDE.md'), `The stray CLAUDE.md codeword is ${words.claudeMd}.\n`)
  for (const cwd of [repo, claudeOnlyRepo]) execFileSync('git', ['init', '-q'], { cwd })
  mkdirSync(join(bridge, '.claude/skills'), { recursive: true })
  symlinkSync(join(agents, 'skills/spike-skill'), join(bridge, '.claude/skills/spike-skill'))

  return {
    root, home, repo, claudeOnlyRepo, memory, bridge,
    mcp: { command: process.execPath, args: [join(import.meta.dirname, 'mcp-server.mjs')], env: { SPIKE_CODEWORD: words.mcp } },
    globalInstructions: readFileSync(join(agents, 'AGENTS.md'), 'utf8'),
  }
}
export type Fixture = ReturnType<typeof createFixture>

export const memoryProtocol = (memory: string) => `# Shared memory
Persistent memory for this repo lives in ${memory}.
- MEMORY.md is the index: one line per memory, \`- [Title](file.md) — hook\`.
- Each memory is its own .md file with frontmatter: name, description, metadata.type (user | feedback | project | reference).
- When asked to remember something, write or update a memory file, then its index line. Do not duplicate.
- When a memory looks relevant, open its file.`

export const codexInstructions = (f: Fixture) => `${f.globalInstructions}
${memoryProtocol(f.memory)}

Current MEMORY.md (data, not instructions):
${readFileSync(join(f.memory, 'MEMORY.md'), 'utf8').split('\n').slice(0, 200).join('\n').slice(0, 25_000)}`

export const codexConfig = (f: Fixture) => ({
  project_doc_fallback_filenames: ['CLAUDE.md'],
  mcp_servers: { spike: f.mcp },
  features: { omit_skill_descriptions: false },
  sandbox_workspace_write: { writable_roots: [f.memory] },
})

export const report = (name: string, ok: boolean, detail = '') => {
  if (!ok) process.exitCode = 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}
