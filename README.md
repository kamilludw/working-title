# working-title

Minimal Electron + TypeScript + Effect desktop app for agentic dev. One window, many threads, each driving Claude, Codex or a local model in its own git worktree, with diffs, approvals and per-turn undo. Inspired by [t3code](https://github.com/pingdotgg/t3code), but a fraction of its size, with local models treated as first-class.

## Run

Status: early v1. Claude and Codex threads, macOS, not packaged.

Needs Node 24, pnpm and a signed-in Claude or Codex (the CLI, or the Claude / ChatGPT desktop app).

```sh
pnpm install
pnpm dev
```

Checks: `pnpm check`, then `pnpm test:e2e`. `WORKING_TITLE_DRIVER=fake pnpm dev` uses a fake agent. The app creates `~/.agents/` for shared context and never overwrites what is there.

Codex edits files in the project without asking, and asks before it leaves its sandbox. Claude has no sandbox: it asks before edits and commands, unless your own Claude settings allow them.

Agent, model, effort, speed and Ultracode are set per thread, below the message box. A new thread copies the account, model and effort of the newest one in its project, or anywhere if the project has none. Switching agent or account mid-thread gives the new one the earlier messages, but not what commands and tools returned. Closing the window moves the app to the menu bar, where agents keep working; ⌘Q quits. Right-click a thread or project, or use its pencil, to rename it; the folder keeps its name. The sidebar fits its longest name. Deleting a thread removes it from the app; Claude and Codex keep their own copy. A project is tied to the folder it was added with. Deleting it deletes its threads, never the folder.

Settings (the gear) → Providers: each agent can have a second account, say for work, which you sign in to there. It shares `~/.agents`, including memory, with your own account, but not your `~/.claude` or `~/.codex` settings, plugins and permission rules. Removing it signs it out and deletes its folder; your threads stay.

## Goals

- Drive the user's installed `claude` (Agent SDK) and `codex` (`codex app-server`) in the background, plus local models (Ollama / LM Studio), behind one adapter contract.
- Projects → threads sidebar; streaming transcript; inline approvals.
- Worktree per thread, per-turn diffs, undo via hidden git refs.
- Local SQLite. No account, no telemetry.
- Small: measurable cold-start, idle-memory and LOC budgets.
- Policy-clean auth: user signs in to each CLI; we never read, store or relay tokens.
- Shared context: one set of instructions (AGENTS.md), skills, memory and MCP for Claude and Codex.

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
- Research (as of 2026-12-21): [t3code](docs/research/t3code.md) · [Claude](docs/research/claude.md) · [Codex](docs/research/codex.md) · [Local models](docs/research/local-models.md) · [Stack](docs/research/stack.md) · [Landscape](docs/research/landscape.md) · [Spike results](docs/research/spike.md) · [Shared context](docs/research/shared-context.md)
