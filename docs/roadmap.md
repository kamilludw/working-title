# Roadmap

## Spike (before v0)
- `utilityProcess` × `node:sqlite` × node-pty × MessagePort RPC on Electron 45 (macOS first). Decides ADR 3.

## v0: walking skeleton
Must
- App shell: main, sandboxed renderer, backend `utilityProcess`, MessagePort RPC.
- Add project (folder picker), create thread, SQLite persistence, resume on relaunch.
- Codex driver: `initialize`, `thread/start|resume`, `turn/start|interrupt`, streaming items, two approval requests.
- Streaming transcript, collapsed tool calls, inline approval buttons.
- Detect `codex` on login-shell PATH + version range check.
- Agent process-group kill on stop/close; orphan sweep on startup.
- Driver fixture-replay tests; fake driver for UI.

Not doing
- Worktrees, diffs, terminal, Claude, local, packaging.

## v1: usable daily
Must
- Claude driver (Agent SDK, user's `claude`, API key or own login, trust gate).
- Local models via Codex `modelProvider` (Ollama / LM Studio detection, context warning).
- Worktree per thread (`.worktreeinclude`, setup script, cleanup on archive).
- Per-turn checkpoints, diffs (turn + cumulative), undo with provider rollback.
- Terminal per thread (node-pty + xterm).
- Threads sidebar with status; OS notification + dock badge on done / needs-you.
- Commit → push → PR via `gh`.
- Per-thread usage: Claude $ estimate, Codex tokens, local $0.
- Signed, notarised macOS build; auto-update from a public releases repo.

Nice
- Generic ACP driver (OpenCode v2) for other local runtimes.
- Model picker (`model/list`, `supportedModels()`).
- Batch line comments on diffs sent back to the agent.
- Linux / Windows builds.

Not doing
- Mobile/web/remote, cloud sandboxes, kanban, issue trackers, editor, own agent loop, accounts, telemetry.

## Later
- Steer / queue follow-ups mid-turn.
- Multiple accounts (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`).
- Port allocation per worktree; preview browser.
- Managed Codex download (sha256-pinned).
- SIWC for Codex.
- Own loop on `effect/ai` once stable.
- MCP config UI; scheduled runs.

## Differentiating ideas
- **Local-first:** one-click Ollama/LM Studio, RAM-aware model suggestion, $0 cost shown.
- **Measurably minimal:** published cold-start, idle-memory and LOC budgets, checked in CI.
- **Review inbox:** keyboard queue of threads needing you, oldest first.
- **Cross-provider best-of-N:** same prompt, N worktrees, side-by-side diff.
- **Honest cost:** per-thread estimate, plan usage labelled as such.
- **Plain-file export:** thread as JSONL/markdown.
- **Policy-clean auth** stated in README.
