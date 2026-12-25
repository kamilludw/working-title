import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectServers } from '../src/backend/context/projectServers.ts'

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'servers-')))
  mkdirSync(join(root, 'repo/.git'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const write = (path: string, content: unknown) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
}
const read = (cwd = 'repo') => projectServers(join(root, cwd), join(root, 'claude'))

describe('the MCP servers of a project', () => {
  it('are those of its folder and the ones above, up to the repo, the nearest first', async () => {
    expect(await read()).toEqual({ servers: {}, notices: [] })
    write('.mcp.json', { mcpServers: { outside: { command: 'a' } } })
    write('repo/.mcp.json', { mcpServers: { top: { command: 'top' }, both: { command: 'top' } } })
    write('repo/app/.mcp.json', { mcpServers: { both: { command: 'app' }, web: { type: 'http', url: 'https://x' } } })
    expect(await read('repo/app')).toEqual({
      servers: { both: { command: 'app' }, web: { url: 'https://x' }, top: { command: 'top' } },
      notices: [],
    })
  })

  it('are not those that Claude was told to leave out', async () => {
    const names = ['mine', 'shared', 'local', 'above', 'on']
    write('repo/app/.mcp.json', { mcpServers: Object.fromEntries(names.map((name) => [name, { command: name }])) })
    write('claude/settings.json', { disabledMcpjsonServers: ['mine'] })
    write('repo/app/.claude/settings.json', { disabledMcpjsonServers: ['shared'] })
    write('repo/app/.claude/settings.local.json', { disabledMcpjsonServers: ['local'] })
    write('repo/.claude/settings.local.json', { disabledMcpjsonServers: ['above'], model: 'x' })
    expect(await read('repo/app')).toEqual({ servers: { on: { command: 'on' } }, notices: [] })
  })

  it('are not those refused in the main checkout, when the folder is a worktree of it', async () => {
    const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: join(root, 'main') })
    write('main/app/.mcp.json', { mcpServers: { refused: { command: 'a' }, on: { command: 'b' } } })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-qm', 'a')
    git('worktree', 'add', '-q', '../tree')
    write('main/.claude/settings.local.json', { disabledMcpjsonServers: ['refused'] })
    // Claude takes only that one file from there.
    write('main/.claude/settings.json', { disabledMcpjsonServers: ['on'] })
    write('main/app/.claude/settings.local.json', { disabledMcpjsonServers: ['on'] })
    expect(await read('tree/app')).toEqual({ servers: { on: { command: 'b' } }, notices: [] })
  })

  it('are not those that Claude’s settings deny, by name, command or address', async () => {
    const web = (url: string) => ({ url })
    const denied = {
      name: { command: 'x' },
      command: { command: 'npx', args: ['it'] },
      host: web('https://A.example.com/mcp?x=1'),
      root: web('https://b.example.com'),
      path: web('https://c.example.com/mcp/'),
    }
    const servers = {
      Name: { command: 'x' },
      more: { command: 'npx', args: ['it', 'too'] },
      other: web('https://c.example.com/MCP'),
      dot: web('https://a-example.com/mcp'),
    }
    write('repo/.mcp.json', { mcpServers: { ...denied, ...servers } })
    write('claude/settings.json', {
      deniedMcpServers: [
        { odd: 1 },
        { serverCommand: ['npx', 'it'] },
        { serverUrl: 'https://*.example.com/mcp' },
        { serverUrl: 'https://b.example.com/*' },
      ],
    })
    write('repo/.claude/settings.local.json', { deniedMcpServers: [{ serverName: 'name' }] })
    expect(await read()).toEqual({ servers, notices: [] })
    write('claude/settings.json', { deniedMcpServers: 'odd', disabledMcpjsonServers: ['more'] })
    expect((await read()).servers).not.toHaveProperty('more')
  })

  it('go on without what is wrong, which is told but not quoted', async () => {
    write('repo/.mcp.json', {
      mcpServers: { odd: { token: 'hunter2' }, 'a b': { command: 'x' }, fine: { command: 'y' } },
    })
    const { notices, servers } = await read()
    expect(servers).toEqual({ fine: { command: 'y' } })
    expect(notices).toEqual([expect.stringContaining('"odd"'), expect.stringContaining('"a b"')])
    expect(notices.join()).not.toContain('hunter2')
    write('repo/.mcp.json', '{ "token": "hunter2", ')
    expect(await read()).toEqual({
      servers: {},
      notices: [`MCP servers in ${root}/repo/.mcp.json skipped: the file is not valid.`],
    })
  })
})
