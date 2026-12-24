# Roadmap

## Spike (done 2026-12-22, [results](research/spike.md))
- `utilityProcess` × `node:sqlite` × node-pty × MessagePort on Electron 45 (macOS): works, ADR 3 stands. Effect RPC over MessagePort moves to v0.
- Shared context across live Claude and Codex: works.

## v0: walking skeleton (built 2026-12-22)
Must
- App shell: main, sandboxed renderer, backend `utilityProcess`, MessagePort RPC.
- Add project (folder picker), create thread, SQLite persistence, resume on relaunch.
- Codex driver: `initialize`, `thread/start|resume`, `turn/start|interrupt`, streaming items, two approval requests.
- Streaming transcript, collapsed tool calls, inline approval buttons.
- Detect user's `codex` on login-shell PATH, then inside ChatGPT.app; min version 0.171.0-alpha.13 from `codex --version`.
- Shared context, Codex side: create `~/.agents/` layout; inject `AGENTS.md` + memory protocol via `developerInstructions`, `mcp.json` via `config.mcp_servers.*`, `project_doc_fallback_filenames`.
- Agent process-group kill on stop/close; orphan sweep on startup.
- Driver fixture-replay tests; fake driver for UI.

Not doing
- Worktrees, diffs, terminal, Claude, local, packaging.

Known limits, then
- Subagents: their approvals show up, their work doesn't.
- Questions, forms and extra-permission requests from Codex are refused with a notice.
- A thread whose Codex history was deleted can't continue.
- Commands Codex was running survive if Codex crashes or is force-killed.

## v1: usable daily (built 2026-12-22 to 12-24)
Everything it does: [FEATURES.md](../FEATURES.md).

Known limits
- Each thread used since the start keeps a process until you quit (Claude ~250 MB).
- Claude deletes old conversations (30 days by default); such a thread continues without its earlier messages, with a notice.
- Commands Claude was running survive if it crashes or is force-killed.
- When a refused answer is retried on another model, a notice says so but the refused text stays.

Still to do
- Close the agent of a thread that has been idle for long; resume on the next message.
- Shared memory: what happens when two agents write `MEMORY.md` at once.
- Project page: say when AGENTS.md and CLAUDE.md are both there, as Codex only reads the first.
- Signed, notarised build; updates.

Not doing
- Mobile/web/remote, cloud sandboxes, kanban, own agent loop, accounts of our own, telemetry.

## Later
- Generic ACP driver for other local runtimes.
- Linux / Windows builds.
- Terminal bridge (design A), only if needed: shared context in terminal CLIs. App-only for now (ADR 20).
- Port allocation per worktree.
- Managed Codex download (sha256-pinned); SIWC for Codex.
- Own loop on `effect/ai` once stable.
- Strict MCP toggle.
- Context MCP server (`memory.*`, `handoff.*`) if the file protocol proves unreliable.
- Shared hooks once Codex hook trust + payload parity checked.

## Differentiating ideas
- **One context, two agents** (built): same instructions, skills, memory, MCP for Claude and Codex.
- **Cross-provider best-of-N** (two agents built, as Ask both).
- **Local-first:** RAM-aware model suggestion.
- **Measurably minimal:** published cold-start and idle-memory budgets.
