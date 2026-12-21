# Decisions (ADR-lite)

Status: proposed, 2026-12-21.

1. **Electron 45 + TypeScript 7.** Why: user choice; latest stable (t3code still on 44). Alt: Tauri, native (OpenCode went Rust).
2. **Effect 4.2.x, pinned exactly, `@effect/*` in lockstep.** Why: stable LTS line, merged rpc/sql/process modules; many modules tagged unstable. Alt: Effect 3.22 (`prev`, would need migration).
3. **Backend in `utilityProcess`.** Why: single writer, crash isolation, `runAsNode` fuse off. Alt: `ELECTRON_RUN_AS_NODE` child (fallback if spike fails), main process.
4. **Effect RPC over MessagePort (custom Protocol), ≤30 methods.** Why: typed streams, no open port. Alt: loopback WS (t3code), `ipcMain.handle`.
5. **Codex via `codex app-server` stdio.** Why: only surface with interactive approvals. Alt: Codex SDK / `exec --json` (auto-reject approvals), ACP codex adapter.
6. **Claude via Agent SDK `query()` streaming input, user's installed `claude`.** Why: permissions, interrupt, resume/fork built in; avoids 337 MB bundle. Alt: raw `claude -p` stream-json, ACP claude adapter, bundled binary.
7. **Claude auth: API key or user's own unmodified `claude auth login`; never touch tokens.** Why: Anthropic policy carve-out. **Pending open question 1.** Alt: API key only (safest; stack report's position), own OAuth (prohibited).
8. **Local models via existing harnesses, not our own loop.** Codex `modelProvider: ollama|lmstudio` first, generic ACP (OpenCode v2) next. Why: zero/low code, tool use already solved. Alt: `effect/ai` loop (unstable, months), Claude Code + `ANTHROPIC_BASE_URL` (unsupported by Anthropic).
9. **Normalised Codex-shaped event model with capability flags.** Why: Codex thread/turn/item is the richest; Claude/ACP map down. Alt: per-provider UI, ACP as the internal model.
10. **SQLite via `node:sqlite` + `@effect/sql-sqlite-node`, plain tables, blobs on disk.** Why: no native build; t3code's 1.4 GB blob bloat. Alt: better-sqlite3, event sourcing.
11. **Worktree per thread (default on) + hidden-ref checkpoints.** Why: isolation and undo; proven in t3code. Alt: shared checkout, git stash.
12. **Default permission mode = ask.** Why: t3code/Paradev full-access defaults are a known complaint. Alt: full access default.
13. **Renderer: React 19 + `@effect/atom-react` + Tailwind 4 + `@pierre/diffs` + xterm 6.** Why: one state system, Effect-native. Alt: zustand, Solid, Ghostty terminal.
14. **Tooling: pnpm + electron-vite 6 + electron-builder 26.** Why: Forge+Vite experimental. Alt: Forge, Vite+ (t3code).
15. **Codex schema: generate from pinned binary, decode leniently.** Why: ~2 minors/week, closed enums break turns. Alt: hand-written types, t3code's package (private; copy under MIT with credit).
16. **No bundled agent binaries; detect on PATH, min-version check.** Why: size, update churn. Alt: bundle, managed download (later).
