# working-title

Minimal Electron + TypeScript + Effect desktop app for agentic dev. One window, many threads, each driving Claude, Codex or a local model in its own git worktree, with diffs, approvals and per-turn undo. Inspired by [t3code](https://github.com/pingdotgg/t3code), but a fraction of its size, with local models treated as first-class.

## Goals
- Claude (Agent SDK), Codex (`codex app-server`), local models (Ollama / LM Studio) behind one adapter contract.
- Projects → threads sidebar; streaming transcript; inline approvals.
- Worktree per thread, per-turn diffs, undo via hidden git refs.
- Local SQLite. No account, no telemetry.
- Small: measurable cold-start, idle-memory and LOC budgets.
- Policy-clean auth: never read, store or relay provider tokens.

## Non-goals
- Mobile, web or remote clients; relays; cloud sandboxes.
- Our own agent loop (v1).
- Many providers, issue trackers, forges beyond `gh`.
- Kanban, built-in editor, voice.

## Docs
- [Architecture](docs/architecture.md)
- [Decisions](docs/decisions.md)
- [Roadmap](docs/roadmap.md)
- [Open questions](docs/open-questions.md)
- Research (as of 2026-12-21): [t3code](docs/research/t3code.md) · [Claude](docs/research/claude.md) · [Codex](docs/research/codex.md) · [Local models](docs/research/local-models.md) · [Stack](docs/research/stack.md) · [Landscape](docs/research/landscape.md)
