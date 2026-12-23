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

Known limits
- Subagents: their approvals show up, their work doesn't.
- Questions, forms and extra-permission requests from Codex are refused with a notice.
- A thread whose Codex history was deleted can't continue.
- Commands Codex was running survive if Codex crashes or is force-killed.

## v1: usable daily
Done
- Claude driver (Agent SDK → user's `claude` ≥2.1.327, PATH then Claude.app, user's own CLI login); agent chosen per thread.
- Agent, model, effort, speed and Ultracode per thread, from what each CLI reports; switching agent mid-thread hands over the messages.
- Settings with providers; two accounts per agent, switchable per thread.
- Permission and context bar per thread; plan usage per account; project page (folder, agents, shared context).
- Rename and delete threads and projects, collapse projects, open a project folder; the sidebar fits its names.
- Closing the window moves the app to the menu bar (macOS).
- `/` menu with the installed skills. Memory changes reach open threads. Settings → Permissions: memory without asking.
- Shared context, Claude side: SDK `settings` (`autoMemoryDirectory`, `instructionFiles`), `systemPrompt.append`, `additionalDirectories` skills bridge, `mcpServers`.

Known limits of the Claude driver
- Questions and plan mode are off: Claude asks in plain text.
- Each thread used since the start keeps a process until you quit (Claude ~250 MB).
- Subagents: their approvals and final report show up, their work doesn't.
- Claude deletes old conversations (30 days by default); such a thread continues without its earlier messages, with a notice.
- Commands Claude was running survive if it crashes or is force-killed.
- Ultracode: a workflow is one item in the transcript, without its progress.
- When a refused answer is retried on another model, a notice says so but the refused text stays.

Must
- Shared memory: index rebuild at turn end; trust gate (untrusted → no memory/skills).
- Project page: clash + AGENTS.md/CLAUDE.md divergence warnings.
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
- Batch line comments on diffs sent back to the agent.
- Linux / Windows builds.

Not doing
- Mobile/web/remote, cloud sandboxes, kanban, issue trackers, editor, own agent loop, accounts of our own, telemetry.

## Later
- Terminal bridge (design A), only if needed: shared context in terminal CLIs (writes `~/.claude/CLAUDE.md` import, `~/.codex/AGENTS.md` link, per-skill links, `mcp add`). App-only for now (ADR 20).
- Steer / queue follow-ups mid-turn.
- Port allocation per worktree; preview browser.
- Managed Codex download (sha256-pinned).
- SIWC for Codex.
- Own loop on `effect/ai` once stable.
- MCP config UI; strict MCP toggle; scheduled runs.
- Context MCP server (`memory.*`, `handoff.*`) if file protocol proves unreliable.
- Shared hooks once Codex hook trust + payload parity checked.

## Differentiating ideas
- **Local-first:** one-click Ollama/LM Studio, RAM-aware model suggestion, $0 cost shown.
- **Measurably minimal:** published cold-start, idle-memory and LOC budgets, checked in CI.
- **Review inbox:** keyboard queue of threads needing you, oldest first.
- **Cross-provider best-of-N:** same prompt, N worktrees, side-by-side diff.
- **One context, two agents:** same instructions, skills, memory, MCP for Claude and Codex.
- **Honest cost:** per-thread estimate, plan usage labelled as such.
- **Plain-file export:** thread as JSONL/markdown.
- **Policy-clean auth** stated in README.
