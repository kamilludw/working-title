import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { skippedInstructions } from '../src/backend/codex/claudeMd.ts'

describe('skippedInstructions', () => {
  let root = ''
  const write = (path: string, text: string) => writeFileSync(join(root, path), text)
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'claude-md-'))
    mkdirSync(join(root, '.git'))
    mkdirSync(join(root, 'app/web'), { recursive: true })
  })
  afterEach(() => rmSync(root, { recursive: true }))

  it('has what stands next to an AGENTS.md, from the root down', async () => {
    for (const dir of ['', 'app/web/']) {
      write(`${dir}AGENTS.md`, 'shared')
      write(`${dir}CLAUDE.md`, `only in ${dir || 'root'}\n`)
    }
    // Codex reads this one itself.
    write('app/CLAUDE.md', 'alone')
    const text = await skippedInstructions(join(root, 'app/web'))
    expect(text).toContain(
      `## ${join(root, 'CLAUDE.md')}\nonly in root\n\n## ${join(root, 'app/web/CLAUDE.md')}\nonly in app/web/`,
    )
    expect(text).not.toContain('alone')
  })
  it('is empty when Codex misses nothing', async () => {
    expect(await skippedInstructions(root)).toBe('')
    write('AGENTS.md', 'shared')
    expect(await skippedInstructions(root)).toBe('')
    write('CLAUDE.md', '@AGENTS.md\n')
    expect(await skippedInstructions(root)).toBe('')
    write('CLAUDE.md', 'shared\n')
    expect(await skippedInstructions(root)).toBe('')
    rmSync(join(root, 'CLAUDE.md'))
    symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'))
    expect(await skippedInstructions(root)).toBe('')
  })
  it('keeps what is added to the import', async () => {
    write('AGENTS.md', 'shared')
    write('CLAUDE.md', '@AGENTS.md\n\nUse plan mode.')
    expect(await skippedInstructions(root)).toMatch(/CLAUDE\.md\nUse plan mode\.$/)
  })
})
