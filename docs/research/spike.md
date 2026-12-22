# Spike results

Run 2026-12-22 on macOS arm64. Code: branch [`spike/shared-context`](https://github.com/kamilludw/working-title/tree/spike/shared-context/spike). All checks pass; the live run was done twice.

## Runtime: Electron 45.8.2 `utilityProcess` (Node 24.24.0)
| Check | Result |
|---|---|
| `node:sqlite`: file, WAL, 10k-row transaction | works |
| `@effect/sql-sqlite-node` 4.2.1 | works |
| node-pty 1.1.0: tty, input, resize, exit code, kill | works after a fix (below) |
| MessagePort main ↔ backend | one message passed; Effect RPC over it not built |

- **node-pty fix:** npm 11 skips its install script, and `spawn-helper` ships without the execute bit → `posix_spawnp failed`. `chmod +x` in our own `postinstall`.
- **ESM main:** top-level `await app.whenReady()` deadlocks. Use `.then`.

## Shared context: live, Claude 2.1.354 + Codex 0.171.0-alpha.13
| Check | Claude | Codex |
|---|---|---|
| Global + repo AGENTS.md + memory index, no tool calls | ✓ | ✓ |
| Skill, MCP tool, memory topic file | ✓ | ✓ |
| Saves memory (file + index line), no approval prompt | ✓ | ✓ |
| Fresh session knows what the other saved | ✓ | ✓ |

- Small sample: two runs, explicit "remember this" prompts. Unprompted saving and concurrent writes not tested.

## Codex 0.179.0: wire-level, fake model API, isolated `CODEX_HOME`
- Prompt contains global, repo and memory text, skill descriptions and the MCP tool.
- Per-thread `writable_roots` works: memory dir writable, elsewhere blocked, no prompts.
- `omit_skill_descriptions: false` works per thread and is needed: 0.179.0 omits by default, 0.171 doesn't.
- `skills/extraRoots/set` and the CLAUDE.md fallback work.
- **Trust:** passing `projects.<cwd>.trust_level = "trusted"` in `thread/start.config` stops Codex writing to `~/.codex/config.toml`. Also holds on 0.171.
- No live 0.179.0 turn: it could have migrated the state ChatGPT.app's older build uses.

## Changes to the design
- Set SDK `settingsDelivery: "initialize"`. The default puts settings on the command line, readable by other users. Needs Claude ≥2.1.327, so the minimum goes up from 2.1.285.
- `PATH` detection isn't enough: on the test Mac neither CLI is on `PATH`; both exist only inside the desktop apps, signed in and usable:
  - `~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude`
  - `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`

## Not covered
Packaged/asar build, signing, renderer, Windows/Linux, older Claude versions, MCP name clashes, skill name clashes.
