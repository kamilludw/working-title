import { describe, expect, it } from 'vitest'
import { threadParams, translateServer, translateServers } from '../src/backend/codex/config.ts'
import { agentEnv, parseEnv } from '../src/backend/LoginEnv.ts'
import { CODEX, compareVersions, parseVersion } from '../src/backend/locate.ts'
import { memoryKey, withMemory } from '../src/backend/SharedContext.ts'
import { type Item, ItemId } from '../src/shared/domain.ts'
import * as Transcript from '../src/shared/transcript.ts'

describe('versions', () => {
  it('orders by semver', () => {
    const sorted = ['0.9.0', '0.171.0-alpha.2', '0.171.0-alpha.13', '0.171.0-beta', '0.171.0', '0.171.1', '1.0.0']
    expect(sorted.toReversed().toSorted(compareVersions)).toEqual(sorted)
  })
  it('accepts the build inside ChatGPT.app', () => {
    expect(parseVersion('codex-cli 0.171.0-alpha.13\n')).toBe(CODEX.minimum)
    expect(parseVersion('command not found')).toBeNull()
  })
})

describe('mcp.json for Codex', () => {
  it('keeps secrets as references', () => {
    expect(translateServer({ command: 'npx', args: ['-y', 'x'], env: { TOKEN: '${TOKEN}', MODE: 'fast' } })).toEqual({
      needs: ['TOKEN'],
      config: { command: 'npx', args: ['-y', 'x'], env: { MODE: 'fast' }, env_vars: ['TOKEN'] },
    })
    expect(
      translateServer({ url: 'https://x', headers: { Authorization: 'Bearer ${T}', 'X-Key': '${K}', A: 'b' } }),
    ).toEqual({
      needs: ['T', 'K'],
      config: {
        url: 'https://x',
        http_headers: { A: 'b' },
        env_http_headers: { 'X-Key': 'K' },
        bearer_token_env_var: 'T',
      },
    })
  })
  it('skips what Codex cannot express or resolve, and says why', () => {
    const servers = {
      renamed: { command: 'a', env: { A: '${B}' } },
      unset: { command: 'b', env: { MISSING: '${MISSING}' } },
      fine: { command: 'c' },
    }
    const { config, notices } = translateServers(servers, { B: 'secret' })
    expect(Object.keys(config)).toEqual(['fine'])
    expect(notices).toHaveLength(2)
    expect(notices.join()).toContain('MISSING not set')
    expect(notices.join()).not.toContain('secret')
  })
  it('refuses references where Codex cannot resolve them', () => {
    expect(translateServer({ command: 'npx', args: ['--key', '${KEY}'] })).toContain('only works in env and headers')
    expect(translateServer({ url: 'https://x/${TENANT}' })).toContain('only works in env and headers')
  })
  it('asks the user, trusts only the project folder and keeps MCP secrets from commands', () => {
    const context = { instructions: 'i', skillsDir: '/s', memoryDir: '/m', memoryIndex: '- a memory', mcpServers: {} }
    const params = threadParams('/repo', context, { config: {}, needs: ['TOKEN', 'PATH'] })
    expect(params).toMatchObject({
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      developerInstructions: expect.stringMatching(/^i\n[\s\S]*- a memory$/),
    })
    expect(params.config).toMatchObject({
      project_doc_fallback_filenames: ['CLAUDE.md'],
      projects: { '/repo': { trust_level: 'trusted' } },
      sandbox_workspace_write: { writable_roots: ['/m'] },
      shell_environment_policy: { exclude: ['TOKEN'] },
    })
    expect(threadParams('/repo', context, { config: {}, needs: [] }).config).not.toHaveProperty(
      'shell_environment_policy',
    )
  })
})

describe('environment', () => {
  it('survives noisy shell startup files and multi-line values', () => {
    const mark = '__working_title_env__'
    expect(parseEnv(`welcome!\n${mark}PATH=/a:/b\0MULTI=one\ntwo=2\0${mark}bye`)).toEqual({
      PATH: '/a:/b',
      MULTI: 'one\ntwo=2',
    })
    expect(parseEnv('no marker')).toBeNull()
  })
  it('passes agents only what they need', () => {
    const env = { PATH: '/bin', LC_ALL: 'C', ANTHROPIC_API_KEY: 'x', TOKEN: 'y' }
    expect(agentEnv(env, ['TOKEN'])).toEqual({ PATH: '/bin', LC_ALL: 'C', TOKEN: 'y' })
  })
})

describe('shared context', () => {
  const text = (instructions: string, memoryIndex: string) => withMemory({ instructions, memoryDir: '/m', memoryIndex })
  it('gives different repos with the same name different memory', () => {
    expect(memoryKey('/a/app')).toMatch(/^app-[0-9a-f]{8}$/)
    expect(memoryKey('/a/app')).not.toBe(memoryKey('/b/app'))
  })
  it('limits the memory index without breaking characters', () => {
    expect(text('', Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n'))).not.toContain('line 200')
    const long = text('', 'é'.repeat(20_000))
    expect(long).not.toContain('\uFFFD')
    expect(Buffer.byteLength(long)).toBeLessThan(26_000)
  })
  it('leaves out empty parts', () => {
    const brief = text('Be brief.', '')
    expect(brief.startsWith('Be brief.\n\n# Shared memory')).toBe(true)
    expect(brief).not.toContain('Current MEMORY.md')
  })
})

describe('transcript', () => {
  const command = (output: string, status: Item['status']): Item => ({
    id: ItemId.make('c'),
    status,
    content: { _tag: 'Command', command: 'ls', output },
  })
  it('keeps streamed output when the finished item has none', () => {
    const events = [
      { _tag: 'ItemUpserted', item: command('', 'running') },
      { _tag: 'ItemDelta', itemId: ItemId.make('c'), text: 'a\n' },
      { _tag: 'ItemUpserted', item: command('', 'completed') },
    ] as const
    expect(events.reduce(Transcript.apply, Transcript.empty).items).toEqual([command('a\n', 'completed')])
  })
  it('caps output, keeping the end', () => {
    const { items } = Transcript.apply(Transcript.empty, {
      _tag: 'ItemUpserted',
      item: command(`${'x'.repeat(200_000)}END`, 'completed'),
    })
    const [item] = items
    if (item?.content._tag !== 'Command') throw new Error('expected a command')
    expect(item.content.output.length).toBeLessThan(100_100)
    expect(item.content.output.endsWith('END')).toBe(true)
  })
})
