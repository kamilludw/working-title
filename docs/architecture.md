# Architecture (proposed)

Minimal by construction: one backend writer, small typed wire, thin per-provider drivers, no event sourcing.

## Process model
```mermaid
flowchart LR
  R[Renderer<br/>React + atom-react] -- MessagePort<br/>Effect RPC --> B
  M[Main<br/>windows, menus, updater,<br/>dialogs] -- forks + hands port --> B
  R -. tiny preload bridge .- M
  subgraph B[Backend utilityProcess]
    S[Thread service] --> DB[(SQLite<br/>node:sqlite)]
    S --> G[Git: worktrees,<br/>checkpoints]
    S --> P[PTY: node-pty]
    S --> D{ProviderDriver}
  end
  D -- stdio JSON-RPC --> CX[user's codex<br/>app-server]
  D -- Agent SDK query --> CL[user's claude<br/>binary]
  D -- stdio ACP v1 --> AC[ACP agent<br/>e.g. opencode acp]
  CX -. modelProvider .-> LM[Ollama / LM Studio]
  AC -. local discovery .-> LM
```

| Process | Owns | Why |
|---|---|---|
| Main | windows, menus, updater, native dialogs | thin; crash-free; no native modules on startup path |
| Renderer | UI only, sandboxed, CSP | standard Electron security baseline |
| Backend (`utilityProcess`) | threads, SQLite, git, PTYs, driver lifecycles | single writer; crash isolated from UI; no open port; `runAsNode` fuse stays off |
| Agent processes | `codex app-server`, `claude`, ACP agents | spawned per workspace/thread, owned by an Effect `Scope` |

`node:sqlite` and node-pty work in `utilityProcess` ([spike](research/spike.md)). Fallback if packaging breaks it: `ELECTRON_RUN_AS_NODE` child as t3code does, with the same RPC group carried over stdio/IPC instead of MessagePort.

## Provider abstraction
Normalised session/turn/item model (Codex-shaped; Claude and ACP map onto it). Capabilities gate UI. Sketch only: v4 Schema names to verify while building.

```ts
import { Schema } from "effect"

export const ThreadId = Schema.String.pipe(Schema.brand("ThreadId"))
export const TurnId = Schema.String.pipe(Schema.brand("TurnId"))
export const ItemId = Schema.String.pipe(Schema.brand("ItemId"))
export const RequestId = Schema.String.pipe(Schema.brand("RequestId"))

export const ProviderKind = Schema.Literals(["claude", "codex", "acp"])

export const Capabilities = Schema.Struct({
  rollback: Schema.Boolean,   // codex: revert/fork; claude: resumeSessionAt/forkSession
  steer: Schema.Boolean,
  modelSwitch: Schema.Boolean,
  permissionModes: Schema.Array(Schema.Literals(["ask", "acceptEdits", "plan", "auto", "full"])),
})

export const SessionState = Schema.Union([
  Schema.TaggedStruct("Starting", {}),
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Running", { turnId: TurnId }),
  Schema.TaggedStruct("AwaitingApproval", { turnId: TurnId, requestId: RequestId }),
  Schema.TaggedStruct("Failed", { reason: Schema.String }),
  Schema.TaggedStruct("Stopped", {}),
])

export const ItemKind = Schema.Literals(["message", "reasoning", "command", "fileChange", "tool", "plan"])

export const ApprovalRequest = Schema.Struct({
  requestId: RequestId,
  kind: Schema.Literals(["command", "fileChange", "permission", "userInput"]),
  summary: Schema.String,
  options: Schema.Array(Schema.Literals(["accept", "acceptForSession", "decline", "cancel"])),
})

export const ProviderEvent = Schema.Union([
  Schema.TaggedStruct("SessionState", { state: SessionState }),
  Schema.TaggedStruct("TurnStarted", { turnId: TurnId }),
  Schema.TaggedStruct("TurnEnded", {
    turnId: TurnId,
    outcome: Schema.Literals(["completed", "failed", "interrupted"]),
  }),
  Schema.TaggedStruct("ItemStarted", { itemId: ItemId, kind: ItemKind }),
  Schema.TaggedStruct("ItemDelta", { itemId: ItemId, text: Schema.String }),
  Schema.TaggedStruct("ItemCompleted", { itemId: ItemId, payload: Schema.Unknown }),
  Schema.TaggedStruct("ApprovalRequested", { request: ApprovalRequest }),
  Schema.TaggedStruct("ApprovalResolved", { requestId: RequestId }),
  Schema.TaggedStruct("Usage", {
    inputTokens: Schema.Number,
    outputTokens: Schema.Number,
    costUsd: Schema.optional(Schema.Number), // estimate; absent for subscription/local
  }),
])
```

```ts
// Driver contract: one per provider, implemented as an Effect service.
export interface ProviderDriver {
  readonly kind: ProviderKind
  readonly capabilities: Effect.Effect<Capabilities>
  readonly start: (cfg: SessionConfig) => Effect.Effect<Session, ProviderError, Scope.Scope>
}
export interface Session {
  readonly events: Stream.Stream<ProviderEvent, ProviderError>
  readonly sendTurn: (input: TurnInput) => Effect.Effect<TurnId, ProviderError>
  readonly interrupt: Effect.Effect<void, ProviderError>
  readonly respond: (id: RequestId, decision: Decision) => Effect.Effect<void, ProviderError>
  readonly rollbackTo: (turn: TurnId) => Effect.Effect<void, ProviderError | Unsupported>
}
```
- Session lifetime = `Scope`: closing it interrupts, then kills (`forceKillAfter`).
- Drivers: Codex (user's `codex app-server`, generated + leniently-decoded schemas), Claude (Agent SDK `query()` streaming input with `pathToClaudeCodeExecutable` = user's `claude`, `canUseTool` → `Deferred`), ACP v1 (`@agentclientprotocol/sdk`). Local models ride Codex (`modelProvider`) or ACP.
- Why SDK over raw `claude -p` stream-json: same protocol, but SDK already does the control channel (`initialize`, `canUseTool`, `hook_callback`, `interrupt`) and exposes every shared-context lever as a typed option. Install with `--omit=optional` (no 337 MB binary).
- Version gate before spawn: `claude --version` ≥ **2.1.327** (`settingsDelivery: "initialize"`; AGENTS.md plugin ID needs 2.1.285), confirm via `initialize` `claude_code_version`; `codex --version` ≥ **0.171.0-alpha.13** (prerelease: compare with semver rules), warn above tested range. Too old → `ProviderUnavailable` with upgrade hint.
- Each driver decodes provider payloads at its edge; core sees only `ProviderEvent`.

## IPC
- Contracts package: one Effect `RpcGroup`, target **≤30 methods** (t3code: 281). Streams for thread events and PTY output.
- Transport: Effect's own worker protocol over `MessagePort`; the backend only adapts Electron's port.
- Preload exposes only: port handshake, `pickFolder`, `openExternal`, theme.
- Why: typed end to end, streaming, no port/token/Origin handling.

- Beside that, a few plain messages between backend and main (`src/shared/host.ts`): what the menu bar, the Dock and notifications show, and the answer given in a notification.

## Persistence
- `node:sqlite` via `@effect/sql-sqlite-node`, WAL, `SqliteMigrator`.
- Tables: `accounts`, `grants`, `projects` (setup command for new worktrees), `threads` (account, permission, context use, provider thread id and whose it is, memory last seen, queued messages), `items` (rendered transcript cache, with when each was added), `item_search` (full-text index of `items`, kept up to date by triggers), `settings` (one JSON object per area, see `src/shared/preferences.ts`). Images of messages are files next to it, in `images/<thread>/`. `token_usage` (per turn and account; stays when the thread is deleted) and `token_totals` (the last running total of each conversation).
- The provider thread id is saved when the first turn starts: neither agent can resume a conversation without one. It is saved again when a turn ends, because `/clear` in Claude starts a new conversation.
- Blobs (images, large outputs) as files under app data, referenced by path.
- Provider remains source of truth for conversation history; we store a resumable id + display cache.
- Why: plain CRUD is enough for one writer; event sourcing cost t3code a migration that dropped history.

## Worktrees and checkpoints
- Worktree per thread, by choice and only before the agent has a conversation (ADR 34): branch from fresh `origin/<default>`, copy `.worktreeinclude` files, run the user's setup command (`projects.setup`). Never removed with its thread.
- Made in the backend, so that it goes on without the window. `Threads` holds messages back until it is there.
- Heads are read from `.git` files every 2 s for all folders in use; asking git would cost a process each.
- Merged = in the default branch's history, or merging would change nothing (`git merge-tree`), or a merged pull request has the commit (`gh`). A branch without commits of its own is new, not merged.
- Checkpoint per turn: temp `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `update-ref refs/<app>/<thread>/<turn>`. Async, bounded timeout, cancellable.
- Undo = restore files from ref **and** provider rollback; refuse if provider lacks `rollback`.
- Diffs: per turn (ref↔ref) and cumulative (base↔worktree), `@pierre/diffs`.

## Terminals
- node-pty in the backend, xterm in the renderer. A place (chat or project) owns its terminals; they end with it or with the app.
- Each keeps its last ~2 MB as output, sizes and clears in order. Every subscription replays that, then goes on live. While replaying, what xterm answers to old output is dropped, or it would reach the program as typed text. Only the first subscription answers: nobody has yet.
- Pastes lose their escape characters: with the sequence that ends a paste in it, copied text could run commands.
- Flow control: Effect RPC waits for the renderer after every chunk. When a reader is 512 K behind, the program is paused, but never for more than 100 ms: hidden pages hardly run, and node-pty drops what is unread 200 ms after an exit. A reader that falls out of the 2 MB starts again.
- Ending: SIGHUP, then SIGKILL after 1 s, to the groups of all processes on the terminal or descended from its first one. Shells give each job its own group, so killing the shell's isn't enough. After a crash of the backend, the system hangs up the terminal.

## Language servers
- A small client in the backend, JSON-RPC over stdio. One server per real folder and program, shared by the chats in it. `known.ts` has the table of languages and programs: looked for in `node_modules/.bin` from the file's folder up to the chat's, then on the login PATH.
- The editor sends the whole text, in order, and gets a number for it. Problems say which text they are about, and the editor moves them along with what was typed since, so none is ever drawn at a wrong place.
- What the watcher sees is passed on to servers that asked for it: agents write files that no editor has open.
- Changes from a server are data: the backend refuses paths outside the folder or in packages, and files that changed after it was asked. A server can't change files by itself (`workspace/applyEdit` is refused).

## Preview
- Main owns the view (`src/main/preview.ts`), and there is at most one: it is closed with the panel, the chat or a reload of our page. The renderer sends its place in the window and actions, and gets its state; nothing of the page itself gets into the renderer but text and PNGs.
- Servers: `ps` for the processes of the place's terminals, `lsof` for what those listen on.
- Picking uses Chromium's inspector through `webContents.debugger`, attached only meanwhile: the page doesn't get the click, and disabled elements work too. `describeElement` then runs in the page's own world, as React's data on elements can't be seen from an isolated one. So its answer is the page's word.

## Permissions and approvals
- App modes mapped to provider-native modes; expose only what the provider enforces.
- Per thread, default **ask**; a new thread never inherits full access (ADR 29). `approvalsReviewer: user`, or a repo's config could hand approvals to a model.

  | | Claude `permissionMode` | Codex `sandbox` + `approvalPolicy` |
  |---|---|---|
  | ask | `default` | `read-only` + `on-request` |
  | edit | `acceptEdits` | `workspace-write` + `on-request` |
  | full | `bypassPermissions` | `danger-full-access` + `never` |

- A change closes the session; the next turn resumes the conversation with the new permission, once the old session has stopped. Each Codex session has its own app-server: a shared one keeps the thread loaded, and with it the old permissions, its subagents and what was allowed for the session.
- Approval flow: driver emits `ApprovalRequested` → thread state `AwaitingApproval` → UI decision → `respond`. Every request resolves (cancel on scope close) so nothing hangs.
- Cards show what decides the answer: command and its directory, changed paths, MCP arguments.
- Claude: "Allow for this session" uses the rule Claude suggests, but never saves it to a settings file (Claude's own default is the repo's). For edits Claude suggests `acceptEdits`, which also lets it run `rm` in the project without asking, so we grant an `Edit(//<project>/**)` rule instead; Claude still asks for `.git`, `.claude`, `.mcp.json` and dotfiles such as `.zshrc`. The card says what is covered.
- Limit: with Claude's own sandbox on, a command allowed for the session may also run outside it.
- Codex subagents run in their own threads; `thread/read.parentThreadId` routes their requests to the parent.
- Workspace trust gate before first run in a folder; v0 only adds trusted folders (Claude project hooks/MCP load without prompt; untrusted → `settingSources: []`).
- Credentials: owned by each CLI. User signs in via the CLI's own flow (`claude auth login`, Codex login) run unmodified with plain pipes; status via `claude auth status` / Codex `account/read`. App stores no keys or tokens, never reads credential files, never uses `--bare` (breaks OAuth), and sets `CLAUDE_CONFIG_DIR` / `CODEX_HOME` only for an added account (ADR 28).

## Agent lifecycle and cancellation
- Spawn via Effect `ChildProcess` in the session `Scope`; own process group (`detached`) so close kills the tree. Codex gives its commands groups of their own and stops them on SIGTERM; after a crash or SIGKILL they survive.
- Stop button = `interrupt` (Codex `turn/interrupt`, Claude `interrupt()`, ACP `session/cancel`), then SIGTERM after 5 s without an answer, then SIGKILL 3 s later. Codex rejects an interrupt before `turn/started`, so an earlier Stop waits for it. Claude accepts an interrupt before `system/init` but runs the turn anyway, so Stop is sent again then.
- PID file per agent; sweep orphans on startup (backend crash, force quit).
- Concurrency cap per provider (memory: ~230–260 MB per Claude process).

## Security of running agents
- Agents run as the user: approvals are UX, not a boundary. Claude Bash sandbox (Seatbelt/bubblewrap, opt-in) is "not a security boundary" per Anthropic; Codex `workspace-write` sandbox is OS-enforced but still user-level.
- Real isolation (container/VM) is a non-goal for v1; say so in README.
- Child env: allowlist, not `process.env` wholesale; never pass other providers' keys. MCP secrets reach Codex but not its shell (`shell_environment_policy.exclude`, which replaces the user's own list).
- Untrusted repo → trust gate (above); Codex `exec` already disables project config in untrusted dirs, app-server equivalent unverified.

## MCP
- Shared list injected per launch: see [Shared context](#shared-context). Harness-native configs still load (not strict).
- v1: no MCP editing UI; show what loaded (Claude `system/init`, Codex `mcpServerStatus/list`).

## Shared context
Requirement: Claude and Codex see the same instructions, skills, memory and MCP. Scope: inside the app only (ADR 20), via per-launch injection (design B). Research: [shared-context](research/shared-context.md).

```mermaid
flowchart LR
  subgraph H["~/.agents (canonical)"]
    I[AGENTS.md]
    SK[skills/]
    ME[memory/repo-key/]
    MC[mcp.json]
  end
  R[repo AGENTS.md<br/>.agents/skills]
  I -- systemPrompt.append --> CL[claude]
  I -- developerInstructions --> CX[codex]
  SK -- per-skill symlinks in<br/>bridge/.claude/skills --> CL
  SK -- native ~/.agents/skills --> CX
  ME -- settings.autoMemoryDirectory --> CL
  ME -- path + MEMORY.md in<br/>developerInstructions --> CX
  MC -- mcpServers --> CL
  MC -- config.mcp_servers.* --> CX
  R -- instructionFiles:<br/>claude-md-and-agents-md --> CL
  R -- bridge symlinks --> CL
  R -- native --> CX
```

### Canonical layout
- `~/.agents/AGENTS.md`: user-global instructions.
- `~/.agents/skills/<name>/SKILL.md`: user skills; Codex reads natively (works outside the app). Frontmatter: `name` + `description` (required by Codex); Claude-only keys and `$ARGUMENTS` do nothing in Codex, so lint them in the UI.
- `~/.agents/memory/<repo-key>/`: `MEMORY.md` index + typed topic files (Claude auto-memory format). `<repo-key>` from git common dir, so all thread worktrees share it.
- `~/.agents/mcp.json`: `{ mcpServers: { <name>: { command, args, env } | { url, headers } } }` (Claude shape); stdio + streamable HTTP only (Codex has no SSE); secrets as env var names, never values; translated for Codex.
- `<appData>/bridge/<repo-key>/.claude/skills/<name>` → per-skill symlinks (never the whole dir: [#109687](https://github.com/anthropics/claude-code/issues/109687)).
- Repo: AGENTS.md canonical; app never creates CLAUDE.md or writes into the repo.

### Injected per Claude thread (Agent SDK)
- `pathToClaudeCodeExecutable`: resolved user `claude`. `settingsDelivery: "initialize"`: keeps settings off the command line.
- `settings` (flag layer): `{ autoMemoryDirectory: "~/.agents/memory/<repo-key>", pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } } }`. Stray CLAUDE.md can't hide AGENTS.md.
- `systemPrompt: { type: "preset", preset: "claude_code", append: <~/.agents/AGENTS.md> }`. No memory protocol: Claude's own memory reads and writes the shared folder.
- `additionalDirectories: ["<appData>/bridge/<repo-key>"]`: links to `~/.agents/skills/*` and repo `.agents/skills/*` (needs `project` setting source). `permissions.allow` has `Read` rules for the bridge and for `~/.agents/skills`, or Claude asks before it opens a skill's extra files. Links are updated when a session starts.
- `mcpServers`: from `mcp.json`. Not strict by default. The backend fills in `${NAME}` and sends the values over stdin, so secrets reach neither the command line nor Claude's environment.
- `env`: allowlist, so no `CLAUDE_CODE_*` or `CLAUDECODE` from outside.
- `permissionMode`: always set, or the user's own default could be one that doesn't ask. `allowDangerouslySkipPermissions` only for full access, or a repo's subagents could use it.
- External `@path` imports (CLAUDE.md or AGENTS.md): load only if the user already approved them in a terminal session; SDK can't set the approval. Flag in UI.

### Injected per Codex thread (`codex app-server`)
- `CODEX_HOME` only for an added account.
- `thread/start.developerInstructions`: `~/.agents/AGENTS.md` + memory protocol + `MEMORY.md` (first 200 lines / 25 KB, mirroring Claude).
- `thread/start.config`: `project_doc_fallback_filenames: ["CLAUDE.md"]` (CLAUDE.md-only repos; AGENTS.md still wins per dir); `mcp_servers.<name>.*` from `mcp.json`; `features.omit_skill_descriptions: false` (descriptions listed, as in Claude); `sandbox_workspace_write.writable_roots: [<abs memory dir>]`.
- Skills: `~/.agents/skills`, repo `.agents/skills` native. Repo `.claude/skills` → `skills/extraRoots/set` (process-wide; fine, as sessions never share an app-server).

### Memory
- One store per repo in Claude's format; Claude writes natively, Codex via file tools following the injected protocol (read index, write typed topic files, update index).
- Concurrency: agents may race on `MEMORY.md`; backend rebuilds the index from topic-file frontmatter at turn end (proposal; see open questions).
- Agents read the index only when they start (Codex: only a new conversation). So before each turn the backend compares the files' times with those of the thread's last turn (`threads.memorySeen`) and puts what changed, with the new index, before the message. That includes the agent's own changes, or a change made at the same time could be missed.
- Granted in Settings (`grants`): Claude gets an `Edit` allow rule for the folder; Codex in ask mode gets a permission profile, `:read-only` plus this folder. Codex then tells its model that the project is writable too, so the session's first message corrects that: without it the model gave up instead of asking (5 of 5, gpt-6-luna).
- Memory text is data: injected under a heading saying so.

### Trust
- Untrusted workspace: inject instructions + MCP only; no shared memory or skills; Claude `settingSources: []`.
- Codex `thread/start` with `cwd` writes `trusted` to `~/.codex/config.toml` when no trust level is set and the sandbox can write cwd. Trusted workspace → pass `projects.<cwd>.trust_level = "trusted"` in `thread/start.config` (nothing written, [spike](research/spike.md)). Untrusted → `sandbox: read-only` (nothing written) until `disableImplicitProjectTrust` ships stable.

### Precedence and conflicts
- Additive, not overriding: Claude still loads `~/.claude/CLAUDE.md` and repo CLAUDE.md; Codex still loads `~/.codex/AGENTS.md`. Native user files stay per tool.
- Dir with both AGENTS.md and CLAUDE.md: Claude reads both, Codex only AGENTS.md → lint warning in UI.
- Skills: Claude ≥2.1.309 runs a bridged skill that clashes with a native one as `<repo-key>:<name>` (bridge folder name); Codex lists both. Show clashes in UI.
- MCP same name: Codex merges `thread/start.config` into user/project config field by field and fails when command and URL mix, so that server is dropped from ours with a notice; Claude: SDK `mcpServers` wins for `reconnectMcpServer`/`toggleMcpServer` name resolution (≥2.1.257); load-time precedence unverified.
- Edits to `~/.agents/AGENTS.md`: Claude's system-prompt snapshot → new threads or after compaction; Codex → new threads.
- `/` menu: Claude `supportedCommands()` without its `builtin` ones, Codex `skills/list`. Claude runs `/name` itself, after `reloadSkills()`; for Codex it becomes a `skill` input item and `$name`.
- UI lists loaded sources per thread: Codex `instructionSources`, `skills/list`, `mcpServerStatus/list`; Claude `system/init`, `getContextUsage()`.

### Outside the app
- Default (no bridge): terminal Codex gets `~/.agents/skills` + repo AGENTS.md; terminal Claude gets repo AGENTS.md (if no CLAUDE.md) only.
- Not a goal for now (ADR 20). Terminal bridge (design A in [research](research/shared-context.md#designs-considered)) parked in roadmap Later.

### Parity gaps (accepted v1)
- Instructions: Codex never loads AGENTS.md below cwd or above the repo root, caps at 32 KiB, shows `@path` literally; Claude does all three. Keep repo AGENTS.md single-file, import-free, <32 KiB; warn otherwise.
- Native user files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`) and native MCP configs still load per tool: "same" means the shared layer only.
- Skill behaviour: Claude-only frontmatter features, see canonical layout.
- Windows: bridge symlinks need Developer Mode; junctions untested.
- Not shared: hooks (Codex hook trust; payload parity untested), subagents, plugins, Codex native memories.

## Cost and usage
- Claude: `result.total_cost_usd` / `modelUsage` are client-side estimates and running totals: only what a total grew by is counted (`Store.countTokens`); `maxBudgetUsd` for caps.
- Context bar: Codex `thread/tokenUsage/updated` (`last.totalTokens` of `modelContextWindow`); Claude the usage of its newest request, of `modelUsage.contextWindow` in the result. Nothing extra is asked.
- Plan usage: Codex `account/rateLimits/read`; Claude the SDK's experimental usage call, on a process started for it. Asked at start, after an account's turns, and on focus after 5 minutes.
- A used-up plan: Claude's `rate_limit_event` (`rejected`) with an assistant error `rate_limit`; Codex' `usageLimitExceeded`, without when it resets, so the account's plan usage is read then. Other `rate_limit`, overloaded and 5xx errors are the service's own.
- Codex: `thread/tokenUsage/updated` tokens only, also of subagents, whose threads count apart; no $ (subscription or unknown price).
- Local: $0. Subscription: "worth about $x at API prices", only where the agent reports it.

## Cross-platform
- macOS first. GUI-launched apps don't inherit shell `PATH`: resolve login-shell env once at startup to find `claude`/`codex`/`ollama`.
- Fallback for `claude`/`codex` (ADR 16), resolved on every launch because the apps update themselves. Paths are undocumented: not found → `ProviderUnavailable` with install hint.
  - `~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude`, highest version
  - `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`
- Windows: `.cmd` shims, ConPTY, path quoting, Claude sandbox needs WSL2. Linux: node-pty source build. Both unverified, post-v1.

## Testing
- Core pure → unit tests with `@effect/vitest`.
- Drivers: recorded JSONL fixtures per pinned provider version, replayed through a fake child process; re-record on bump.
- Fake `ProviderDriver` for UI and thread-service tests.
- One smoke E2E (Playwright `_electron`) launching app + fake driver; real-provider runs manual.

## Error handling (Effect)
- `Schema.TaggedError` per domain: `ProviderUnavailable`, `ProviderProtocolError`, `AuthRequired`, `GitError`, `Unsupported`, `PersistenceError`.
- Parse at the edge (driver decode, RPC decode); core trusts types.
- Supervision: driver fibres forked in session `Scope`; crash → `Failed` state + user retry, with capped exponential backoff for app-server restarts.
- Timeouts on every external call (git, binary detection, handshake).
- `ManagedRuntime` only in backend entry and renderer root.
- Services: `Context.Service` → `make` → `layer`; `Effect.fn("Svc.op")` spans.

## Rejected alternatives
| Alternative | Why not |
|---|---|
| Loopback WS server (t3code) | port + token + Origin auth for clients we won't build |
| `ipcMain.handle` only | weak for streams; all traffic through main |
| Backend in main process | native modules + crashes take down the UI |
| ACP-only providers | lagging adapters, extra hop, lost features; kept as one driver instead |
| Codex SDK / `exec --json` | no interactive approvals |
| Own agent loop | months of work; `effect/ai` unstable |
| Event sourcing + outbox | complexity and migrations; no replay need |
| better-sqlite3 | native addon, no Effect v4 driver |
| Electron Forge | Vite plugin experimental |
| zustand alongside atoms | two state systems |
| Bundling `claude` / `codex` binaries | 170–337 MB per platform; use user's install |
| Raw `claude -p` stream-json driver | rebuilds SDK control channel; same binary either way |
| Sync generators (ruler, rulesync) | write files into repo/home; drift |
| `CLAUDE_CONFIG_DIR` / `CODEX_HOME` for isolation | second sign-in; `~/.claude` instructions stop loading. Used only for added accounts |
| Context MCP server for memory (now) | model must choose to call it; lifecycle cost; later maybe |
