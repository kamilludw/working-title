# Hearthside

A minimal IDE for agentic dev, built with Electron, TypeScript and Effect. One window, many threads, each driving Claude, Codex or a local model in its own git worktree, with diffs, approvals and per-turn undo. Inspired by [t3code](https://github.com/pingdotgg/t3code), but a fraction of its size, with local models treated as first-class.

## Run

Status: early v1. Claude and Codex threads, macOS.

Needs Node 24, pnpm and a signed-in Claude or Codex (the CLI, or the Claude / ChatGPT desktop app).

```sh
pnpm install
pnpm dev
```

`pnpm run package` makes `dist/mac-arm64/Hearthside.app`, which you can move to Applications. It is signed for this Mac only, and uses the same data as `pnpm dev`, so run one at a time.

Checks: `pnpm check`, then `pnpm test:e2e`. `HEARTHSIDE_DRIVER=fake pnpm dev` uses a fake agent. The app creates `~/.agents/` for shared context and never overwrites what is there.

Each thread has a permission, below the message box:

| | Claude | Codex |
|---|---|---|
| **Ask first** (default) | asks before edits and commands | can only read; asks for the rest |
| **Edit files** | edits the project; asks before other commands | works freely in the project; asks to leave its sandbox |
| **Full access** | never asks | never asks, no sandbox |

Your own Claude settings can allow more. A new thread never starts with full access. Settings → Permissions → Memory lets agents change the shared memory without asking, in every thread.

Type `/` for the installed skills of the thread's agent. When another thread changes the project's memory, the agent is told with your next message.

The bar next to it shows how full the agent's context is. Above "Add project" is each account's plan usage: the limit it will hit first. Click it for all limits. Click a project's name for its folder, agents, instructions, skills, MCP servers and memory.

Agent, model, effort, speed and Ultracode are set per thread too. A new thread copies the account, model, effort and permission of the newest one in its project, or anywhere if the project has none. Switching agent or account mid-thread gives the new one the earlier messages, but not what commands and tools returned. Closing the window (⌘W) leaves the app in the menu bar, where agents keep working; ⌘Q quits, ⌘, opens Settings. Right-click a thread or project, or use its pencil, to rename it, or type `/rename new name` in the thread; the folder keeps its name. The sidebar fits its longest name. Deleting a thread removes it from the app; Claude and Codex keep their own copy. A project is tied to the folder it was added with. Deleting it deletes its threads, never the folder.

The first choice below the message box is where a chat works: the project folder, or a worktree next to it. Files listed in `.worktreeinclude` are copied to a new one, and the project page has a command to run in it. That page also lists all worktrees and cleans up merged ones, with `gh` if you have it.

Settings (the gear) → Providers: each agent can have a second account, say for work, which you sign in to there. It shares `~/.agents`, including memory, with your own account, but not your `~/.claude` or `~/.codex` settings, plugins and permission rules. Removing it signs it out and deletes its folder; your threads stay.

Changes (⌘⇧G) shows what changed in the chat's folder, uncommitted or on the whole branch. Click a file for its diff. Click a line number, or select lines and press Enter, to comment; "Send to chat" puts all comments in the message box. Commit with ⌘Enter: what is staged, or everything when nothing is.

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
- Kanban, voice.

## Docs

- [Features](FEATURES.md): what each is for, and why
- [Architecture](docs/architecture.md)
- [Decisions](docs/decisions.md)
- [Roadmap](docs/roadmap.md)
- [Open questions](docs/open-questions.md)
- Research (as of 2026-12-21): [t3code](docs/research/t3code.md) · [Claude](docs/research/claude.md) · [Codex](docs/research/codex.md) · [Local models](docs/research/local-models.md) · [Stack](docs/research/stack.md) · [Landscape](docs/research/landscape.md) · [Spike results](docs/research/spike.md) · [Shared context](docs/research/shared-context.md)
