# Landscape

As of 2026-12-21. Stars from GitHub API.

| App | Providers | Stack / licence | Note |
|---|---|---|---|
| [t3code](https://github.com/pingdotgg/t3code) | 10+ incl. ACP | Electron 44, Effect 4.2, MIT | 107k★; not minimal; no native local models |
| [Conductor](https://www.conductor.build/changelog.md) | Claude, Codex, Cursor, OpenCode… | Mac-only, closed | joined Meta (0.93, 2026-11-04), "back" 0.94.2; `.worktreeinclude`, 10 ports/workspace |
| [Claude desktop Code tab](https://code.claude.com/docs/en/desktop.md) | Claude (+Bedrock/Foundry/GCP) | closed | worktrees (off by default), 5 modes, batch line comments, PR/CI monitor |
| [Codex app](https://openai.com/index/introducing-the-codex-app/) | Codex | closed | merged into ChatGPT desktop ~2026-07-09 (secondary) |
| [Emdash](https://github.com/generalaction/emdash) | many CLIs | Electron 45, SQLite+drizzle, ACP SDK, Apache-2.0 | 6.4k★; 10 issue trackers |
| Paradev (ex-Superset) | CLIs, terminal or chat | Electron 44, MIT | 17.6k★; Claude preset defaults to skip-permissions flag |
| Jean | many | Go + React, Apache-2.0 | 1.5k★ |
| Sculptor | Claude Code, Pi | Electron 45 + Python, MIT | 289★ |
| [Vibe Kanban](https://www.vibekanban.com/blog/shutdown) | 10+ CLIs | Rust + TS, Apache-2.0 | 29k★; company shut 2026-04-10, project community-run |
| Crystal → Nimbalyst | Claude, Codex | Electron, MIT | Crystal dormant |
| opcode (ex-Claudia) | Claude Code | Tauri, **AGPL** | 22.5k★ |
| [OpenCode desktop](https://opencode.ai/desktop.md) | 38+ incl. local discovery | native Rust ("Rune"), core Effect 4.1, MIT | 235k★; left Electron |
| [Zed](https://zed.dev/blog/terminal-threads) | any ACP + terminal threads | Rust, GPL/AGPL | "only way for Claude subscription" post (2026-05-20) now stale |
| Cursor Agents Window | Cursor | closed | worktree UX complaints |
| Warp / Oz | Warp agent | AGPL client, Oz closed | cloud sandboxes |

## Cross-cutting
- Integration shapes: Agent SDK (Claude), app-server (Codex), ACP (both via official adapters), PTY-wrapped CLI (Paradev, Zed).
- **No GUI treats local models as first-class.**
- Pain points: checkpoint timeouts on big repos (t3code #26227), worktree disk use + missing gitignored files, port clashes, yolo defaults, slowness vs native CLI (#695).
- Universal asks: done/needs-approval notifications, diff since last turn, undo.
- Review is the bottleneck (Willison, [2025-10-05](https://simonwillison.net/2025/Oct/5/parallel-coding-agents/)).
- Market crowded and unstable (shutdowns, acquisitions, renames, first-party apps free) (O).

## Takeaways
- Case for building: multi-provider + first-class local + genuinely minimal; or personal tooling.
- Must: threads sidebar with status + notifications, worktree per thread (`.worktreeinclude`, setup script, cleanup), streaming transcript, inline approvals, diffs, per-turn undo with timeout, terminal, `gh` PR, local SQLite.
- Differentiators: see [roadmap](../roadmap.md#differentiating-ideas).
- Portable handoff is not unique (t3code ships it).
- Never default to full-access/yolo.
