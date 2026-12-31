# Architecture

Minimal by construction: one backend writer, small typed wire, thin per-provider drivers, no event sourcing.

## Process model
```mermaid
flowchart LR
  R[Renderer<br/>React + atom-react] -- MessagePort<br/>Effect RPC --> B
  M[Main<br/>windows, menus,<br/>dialogs] -- forks + hands port --> B
  R -. tiny preload bridge .- M
  subgraph B[Backend utilityProcess]
    S[Thread service] --> DB[(SQLite<br/>node:sqlite)]
    S --> G[Git: worktrees,<br/>checkpoints]
    S --> P[PTY: node-pty]
    S --> D{ProviderDriver}
    L[Language servers]
  end
  D -- stdio JSON-RPC --> CX[user's codex<br/>app-server]
  D -- Agent SDK query --> CL[user's claude<br/>binary]
  CX -. modelProvider .-> LM[Ollama / LM Studio / Splash]
```

| Process | Owns | Why |
|---|---|---|
| Main | windows (the app's, and Quick ask's with a page of its own), menus, the menu bar, native dialogs, notifications, whether somebody is at the Mac, keeping it awake | thin; no native modules on startup path |
| Renderer | UI only, sandboxed, CSP | standard Electron security baseline |
| Backend (`utilityProcess`) | threads, SQLite, git, files, PTYs, language servers, driver lifecycles | single writer; crash isolated from UI; no open port but that of the app's own tools, on 127.0.0.1 (ADR 84); `runAsNode` fuse stays off |
| Agent processes | `codex app-server`, `claude` | one per thread in use, owned by an Effect `Scope` |

`node:sqlite` and node-pty work in `utilityProcess` ([spike](research/spike.md)).

## Provider abstraction
`src/backend/Driver.ts` is the contract: a `ProviderDriver` starts a `Session` (`events`, `sendTurn`, `steer`, `askSide`, `interrupt`, `respond`) and answers questions about models, skills, status and plan usage. `src/shared/domain.ts` has what both sides of the wire know: items, approvals, settings. Three drivers: Claude, Codex, and local models, which are Codex with another `modelProvider`.

- Session lifetime = `Scope`: closing it interrupts, then kills.
- Claude: Agent SDK `query()` with streaming input, `pathToClaudeCodeExecutable` = the user's `claude`, `canUseTool` for approvals. Why not raw `claude -p`: same protocol, but the SDK already does the control channel and exposes every shared-context lever as a typed option. Its own 337 MB binary is not installed.
- Codex: the user's `codex app-server`, JSON-RPC over stdio.
- Version check before the first start (`src/backend/locate.ts`). Too old → the user is told what to update.
- Each driver decodes the provider's payloads at its edge; the rest sees only `ProviderEvent`.
- `conversations` and `adopt` bring in what an agent began elsewhere: the first lists what it kept for a project's folders, the second copies one and gives its transcript, made by the same translation as live messages (`claude/history.ts`, in a worker thread, and `codex/history.ts`). `search` looks for words in what was said there (ADR 410).
- `src/backend/fakeDriver.ts` stands in for all of them in UI and thread tests.

## IPC
- One Effect `RpcGroup` per area in `src/shared/rpc/`, merged in `src/shared/rpc.ts`. Streams for what changes: threads, files, git, terminal output.
- A `Place` (project, or chat) says which folder a call is about. Only the backend turns it into a path, so the page can't name folders of its own.
- Transport: Effect's own worker protocol over `MessagePort`; the backend only adapts Electron's port.
- The preload bridge (`src/preload/index.ts`) has only what needs the main process: the port, native dialogs and menus, the clipboard, appearance.
- Why: typed end to end, streaming, no port/token/Origin handling.
- Beside that, a few plain messages between backend and main (`src/shared/host.ts`): what the menu bar, the Dock and notifications show, whether the Mac should stay awake, and the answer or reply given in a notification.

## Persistence
- `node:sqlite` via `@effect/sql-sqlite-node`, WAL, `SqliteMigrator`.
- Tables: `accounts`, `grants`, `projects` (setup command and branch names for new worktrees, check command, and the review bots whose comments go to agents, ADR 405), `threads` (account, permission, context use, provider thread id and whose it is, memory last seen, queued messages, in `moves` what came of work in another repo, ADR 397, and in `reviewOf` the chat that had it review, ADR 434), `items` (rendered transcript cache, with when each was added), `item_search` (full-text index of `items`, kept up to date by triggers), `settings` (one JSON object per area, see `src/shared/preferences.ts`; `working` lists the chats with a turn and `left` what others have running or set, so that a crash can be told, and `halted` those whose last turn was stopped, failed or was cut off, `unattended` those that go on without the user (ADR 388); `search-unfilled` is there while `item_search` lacks older items, ADR 176), `schedules`, `follow_ups` (at most one per chat, and whether its words are the agent’s), `lookouts` (at most one per chat: a script that the app runs by itself, and what it saw, ADR 396), `set_aside` (what agents left to the user, per chat and title, and whether it was shown, ADR 483), `never_rules` (commands that agents are refused, in a project or all), `templates`, `compared` (the chats of each comparison), `forks` (the chat that a fork came from, and its last item then), `pairs` (unused since `compared`, kept for older builds), `asides` (chats made to ask another agent something), `reviewers` (which agents may review a project's changes unseen, ADR 434), `ports` (the first port of each folder), `brought_in` (which conversation from elsewhere a chat has a copy of), `care` (what is switched on per chat, what it was told of its pull request, and whether it owes a check), `token_usage` (per turn and account; stays when the thread is deleted) and `token_totals` (the last running total of each conversation). Images of messages are files next to it, in `images/<thread>/`.
- The provider thread id is saved when the first turn starts: neither agent can resume a conversation without one. It is saved again when a turn ends, because `/clear` in Claude starts a new conversation.
- Migrations that an earlier build skipped are run first: the migrator only looks at the newest one.
- Before a migration the database is copied to `data.db.<last migration>`; the newest three stay (`src/backend/backup.ts`). `DailyBackup.ts` makes another once a day, `data.db.day-<date>`, in a worker (ADR 163), of which three stay too.
- Main keeps what it needs before the backend is there (window place, zoom, theme) in `window.json`, and what it alone needs: Quick ask's keys, and whether to stay awake.
- Provider remains source of truth for conversation history; we store a resumable id + display cache.
- Why: plain CRUD is enough for one writer; event sourcing cost t3code a migration that dropped history.

## Worktrees and checkpoints
- Worktree per thread, by choice and only before the agent has a conversation (ADR 40): branch from fresh `origin/<default>`, copy `.worktreeinclude` files, run the user's setup command (`projects.setup`). Never removed with its thread. When Claude goes to another worktree by itself (`Moved`), the thread follows with its session and conversation (ADR 200).
- A setup command with `npm ci` starts from the packages of the last one (ADR 419): `src/backend/worktrees/packages.ts`, kept in `packages/<project>` of the app's data.
- Merged ones can clear themselves away (ADR 413): `src/renderer/clearing.ts` decides by the chats, `clearAway.ts` does the round, and `src/backend/worktrees/unwatched.ts` looks at the folder.
- Made in the backend, so that it goes on without the window. `Threads` holds messages back until it is there.
- Heads are read from `.git` files every 2 s for all folders in use; asking git would cost a process each.
- Merged = in the default branch's history, or merging would change nothing (`git merge-tree`), or a merged pull request has the commit (`gh`). A branch without commits of its own is new, not merged.
- Forks for other models (`src/backend/git/forks.ts`, ADR 342): the start of each is such a snapshot, laid into its worktree. Merging one is a `git merge-tree` of two more snapshots against it, whose result is written to the folder of the main chat only.
- Checkpoint per message (`src/backend/git/checkpoints.ts`): a copy of the index as `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `refs/hearthside/<thread>/<message>`. The user's index, branch and hooks are never touched. New files over 10 MB, those that can't be read and repos inside are left out, and the largest new ones while all are over 100 MB together (ADR 283). A restore never writes over a file that the snapshot before it left out. The commit's message has what was left out, what git ignored then (a changed `.gitignore` must not delete it), and the folder it is of: worktrees share their refs.
- Before a step that checks something out (switch, update, pull, pick, undo, stash, continue, abort), `src/backend/git/overwritten.ts` looks for files of the user's that git would replace without a word: ignored ones, staged ones whose name is a folder there, or the other way round, a link in place of a folder, and changed ones marked `assume-unchanged`. Git's own guard, `--no-overwrite-ignore`, isn't there for a pull, a rebase or a pick, and does nothing in a real merge.
- Undo puts the files back, after showing what it would change, and is itself undoable. The conversation stays, and the agent is told with the next message.
- A message is `running` until the agent has begun a turn with it (ADR 228). One that it never got is told with the next, like an undo.
- Git runs in the top folder of a project, worktree or repo. A call in any other folder takes `-c safe.bareRepository=explicit`: a commit can bring a folder that looks like a repository, whose config runs programs.
- Diffs come from git and are shown with CodeMirror (ADR 32).
- Each folder is watched in a worker of its own (`src/backend/folderEvents.ts`, ADR 252): in one thread, each that comes or goes loses events of the others.

## Checks and care for pull requests
- `Threads.finished` tells of every turn after which a chat has nothing more to do, and whether it ended well. After a good end `src/backend/care/` runs the project's check if files differ from the checkpoint of the first message since the chat was idle, in the user's shell as the setup command, and like that one not for a pull request from a fork. After any other end the check is owed to the next turn. It runs in `Threads.workIn`, so that a worktree is only removed once the check has stopped.
- A chat that is kept going gets its next round after that, once the queue is empty. `care/rounds.ts` decides it without any I/O, `care/keepGoing.ts` sends, waits and tells. Once nothing is left, `care/bugSearch.ts` may look for a bug in the changes, in the repo that `care/ownCopy.ts` makes (ADR 432). The state is in `care.going`. Until then the chat is `Idle` with `checking: 'resting'`, so it isn't unread and gives no notification (ADR 318 to 321).
- The first turn of a schedule's run ends in `care/news.ts`, before the chat is settled: it compares the report with `past.told` of the schedule and tells the user, or puts the chat away (ADR 390). Meanwhile the chat is `Idle` with `checking: true`. `Schedules` keeps what the runs left (`last`, `past`) and doesn't judge.
- The turn of a chat that answers another one's question unseen ends in `care/secondAnswers.ts` in the same way: the two answers are compared, the other chat tells the user (`Threads.tell`), and this one is archived (ADR 399). `second_answers` holds those without a result.
- Pull requests are read with the panel's own query and intervals, but only while the chat is idle without queued messages (ADR 51). What was seen is stored before it is sent: after a crash, a message is lost rather than sent twice.

## Terminals
- node-pty in the backend, xterm in the renderer. A place (chat or project) owns its terminals; they end with it or with the app.
- Shells start with `LoginEnv`. Commands also get `FolderEnv`: what the shell adds in a folder with an `.nvmrc`, `.envrc` or the like (ADR 151). Claude's commands only get its `PATH`.
- What is typed after `!` in the message box is a `Command` of kind `line`. When it ends, its terminal closes and `Threads.tellRan` sends or queues the result (ADR 346, 347), also without the window.
- Each keeps its last ~2 MB as output, sizes and clears in order. Every subscription replays that, then goes on live. While replaying, what xterm answers to old output is dropped, or it would reach the program as typed text. Only the first subscription answers: nobody has yet.
- Pastes lose their escape characters: with the sequence that ends a paste in it, copied text could run commands.
- Flow control: Effect RPC waits for the renderer after every chunk. When a reader is 512 K behind, the program is paused, but never for more than 100 ms: hidden pages hardly run, and node-pty drops what is unread 200 ms after an exit. A reader that falls out of the 2 MB starts again.
- Ending: SIGHUP, then SIGKILL after 1 s, to the groups of all processes on the terminal or descended from its first one. Shells give each job its own group, so killing the shell's isn't enough. After a crash of the backend, the system hangs up the terminal.

## Language servers
- A small client in the backend, JSON-RPC over stdio. One server per real folder and program, shared by the chats in it. `known.ts` has the table of languages and programs: looked for in `node_modules/.bin` from the file's folder up to the top of the repo (300), then on the login PATH.
- The editor sends the whole text, in order, and gets a number for it. Problems say which text they are about, and the editor moves them along with what was typed since, so none is ever drawn at a wrong place.
- None runs while a fork's branch is checked out, also in the project's folder. `HEAD` is looked at every 2 s, and before a server is told of changed files (ADR 192).
- What the watcher sees is passed on to servers that asked for it: agents write files that no editor has open.
- TypeScript only knows the packages of open files. For references and renames the backend opens those that have the name, and closes them again (`uses.ts`, ADR 136).
- A definition outside the folder is answered with its text, as the window can't ask for a file there (ADR 137).
- Changes from a server are data: the backend refuses paths outside the folder or in packages, and files that changed after it was asked. A server can't change files by itself (`workspace/applyEdit` is refused).

## Permissions and approvals
- App modes mapped to provider-native modes; expose only what the provider enforces.
- Per thread, default **ask**; a new thread never inherits full access (ADR 29). `approvalsReviewer: user`, or a repo's config could hand approvals to a model.

  | | Claude `permissionMode` | Codex `sandbox` + `approvalPolicy` |
  |---|---|---|
  | ask | `default` | `read-only` + `on-request` |
  | edit | `default`, with an `Edit(//<folder>/**)` rule (ADR 219) | `workspace-write` + `on-request` |
  | full | `bypassPermissions` | `danger-full-access` + `never` |

- A change closes the session; the next turn resumes the conversation with the new permission, once the old session has stopped. Each Codex session has its own app-server: a shared one keeps the thread loaded, and with it the old permissions, its subagents and what was allowed for the session.
- Approval flow: driver emits `ApprovalRequested` → the thread waits → UI decision → `respond`. Every request resolves (cancel on scope close) so nothing hangs.
- A question at the end of a turn is no request: the agent offers replies in a last line, which `backend/replies.ts` asks for and takes out, and an answer is a message (ADR 350, 351).
- Cards show what decides the answer: command and its directory, changed paths, MCP arguments.
- Claude: "Allow for this session" uses the rule Claude suggests, but never saves it to a settings file (Claude's own default is the repo's). For edits Claude suggests `acceptEdits`, which also lets it run `rm` in the project without asking, so we grant the rule of “Edit files” instead; Claude still asks for `.git`, `.claude`, `.mcp.json` and dotfiles such as `.zshrc`, each time, so a card for one of those doesn't offer the session. The card says what is covered.
- Always allowed in a project (`commandRules.ts`) is answered by the app, for both agents. It needs to know which program runs and where (ADR 123): Codex sends the folder with its request, Claude in the `PreToolUse` hook before it.
- What the user said never to run (`shared/neverRun.ts`) is refused in a hook before each command, which counts in every permission mode: Claude's `PreToolUse`, also for `Monitor`; for Codex a hook of the app's (`codex/neverRun.ts`) that asks the server of the app's tools at `/hook`, with the chat's token (ADR 334, 335).
- `pkill`, `killall` and `gh` of Claude's commands are scripts of the app's in `shell/bin` (`claude/shell.ts`, ADR 315 and 501). The names that `gh` keeps out of public repos are written to `shell/names` at each start of a Claude.
- Limit: with Claude's own sandbox on, a command allowed for the session may also run outside it.
- Codex subagents run in their own threads; `thread/read.parentThreadId` routes their requests to the parent. The turn is held open until they are done (ADR 218).
- Adding a folder asks whether the user trusts it, and only trusted ones are added: Claude loads a project's hooks and MCP servers without asking. With a fork's code in the folder it gets `settingSources: ['user']` instead (ADR 42, 178).
- Credentials: owned by each CLI. User signs in via the CLI's own flow (`claude auth login`, Codex login) run unmodified with plain pipes; status via `claude auth status` / Codex `account/read`. App stores no keys or tokens, never reads credential files, never uses `--bare` (breaks OAuth), and sets `CLAUDE_CONFIG_DIR` / `CODEX_HOME` only for an added account (ADR 28).

## Agent lifecycle and cancellation
- Spawn via Effect `ChildProcess` in the session `Scope`; own process group (`detached`) so close kills the tree. Codex gives its commands groups of their own and stops them on SIGTERM; after a crash or SIGKILL they survive.
- Stop button = `interrupt` (Codex `turn/interrupt`, Claude `interrupt()`), then SIGTERM after 5 s without an answer, or when the turn still hasn't started, then SIGKILL 3 s later. Codex rejects an interrupt before `turn/started`, so an earlier Stop waits for it. Claude accepts an interrupt before `system/init` but runs the turn anyway, so Stop is sent again then. `turn/interrupt` leaves the commands and subagents of the turn at work, so once the turn is over the driver ends them too (`codex/running.ts`, ADR 196), and only then passes its end on.
- PID file per agent, until it is really gone; sweep orphans on startup (backend crash, force quit).
- A thread's process (~230–260 MB for Claude) ends after 30 minutes without a turn; the next message resumes the conversation. Not while the agent has something running: both tell what runs in the background (Codex when asked, `thread/backgroundTerminals/list`; Claude with `background_tasks_changed`), and a Claude that set itself a timer stays too, for as long as it lists one in its `Stop` hook, which the app adds to the user's own.

## Security of running agents
- Agents run as the user: approvals are UX, not a boundary. Claude Bash sandbox (Seatbelt/bubblewrap, opt-in) is "not a security boundary" per Anthropic; Codex `workspace-write` sandbox is OS-enforced but still user-level.
- Real isolation (container/VM) is a non-goal for v1.
- Child env: allowlist, not `process.env` wholesale; never pass other providers' keys. MCP secrets reach Codex but not its shell (`shell_environment_policy.exclude`, which replaces the user's own list).

## MCP
- Shared list injected per launch: see [Shared context](#shared-context). Harness-native configs still load (not strict).
- Settings → Shared context adds and removes servers. Variables are kept by name, never by value.
- The app's own server (`src/backend/appTools`): `follow_up` (ADR 84), `keep_checking` (ADR 396), `before_and_now` (ADR 416, and 424 for pull requests, run by `src/backend/examples`), `plan_left` (ADR 383, not for local models), `earlier_chats` (ADR 384, not in every chat), `set_aside` (ADR 483, neither for reviews nor chats without a project), `review_changes` (ADR 434, neither for reviews nor local models), and for Claude `steps` (ADR 355). It starts with the first agent. A request needs the token of a running session, the exact `Host`, and no `Origin`, so neither web pages nor other programs can use it.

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
- `~/.agents/skills/<name>/SKILL.md`: user skills; Codex reads natively (works outside the app). Frontmatter: `name` + `description` (required by Codex, which leaves out a skill without a description, with a name over 64 characters, or whose `SKILL.md` is a link or not in capitals, or whose folder is hidden: Settings says it; of a header that isn't valid YAML, `skills/list` gives the reason, and a new chat tells it); Other Claude-only keys and `$ARGUMENTS` do nothing in Codex.
- `~/.agents/memory/<repo-key>/`: `MEMORY.md` index + typed topic files (Claude auto-memory format). `<repo-key>` from git common dir, so all thread worktrees share it. Read from git's files, never asked from git: a slow answer would lead to another folder. After a project moved, the old folder is a link to the new one (ADR 116).
- `~/.agents/mcp.json`: `{ mcpServers: { <name>: { command, args, env } | { url, headers } } }` (Claude shape); stdio + streamable HTTP only (Codex has no SSE); secrets as env var names, never values; translated for Codex. A server with a wrong entry is skipped with a notice; a file that isn't JSON stops the chat.
- `<appData>/bridge/<repo-key>/.claude/skills/<name>` → per-skill symlinks (never the whole dir: [#109687](https://github.com/anthropics/claude-code/issues/109687)).
- Repo: AGENTS.md canonical; app never creates CLAUDE.md or writes into the repo.

### Injected per Claude thread (Agent SDK)
- `pathToClaudeCodeExecutable`: resolved user `claude`. `settingsDelivery: "initialize"`: keeps settings off the command line.
- `settings` (flag layer): `{ autoMemoryDirectory: "~/.agents/memory/<repo-key>", pluginConfigs: { "cc-plugin-agents-md@builtin": { options: { instructionFiles: "claude-md-and-agents-md" } } } }`. Stray CLAUDE.md can't hide AGENTS.md.
- `systemPrompt: { type: "preset", preset: "claude_code", append: <~/.agents/AGENTS.md> }`. No memory protocol: Claude's own memory reads and writes the shared folder. Claude doesn't pass the text on to its subagents, so `SubagentStart` hooks do, in parts, as a helper gets only the beginning of more than 10,000 characters from one hook (2.1.354), up to some 95,000. Not to Explore and Plan, which leave out CLAUDE.md too. A `SessionStart` hook for `compact` repeats what the user said (`reminderOf`, ADR 372).
- `additionalDirectories: ["<appData>/bridge/<repo-key>"]`: links to `~/.agents/skills/*` and repo `.agents/skills/*` (needs `project` setting source). `permissions.allow` has `Read` rules for the bridge and for `~/.agents/skills`, or Claude asks before it opens a skill's extra files. Links are updated when a session starts.
- `mcpServers`: from `mcp.json`. Not strict by default. The backend fills in `${NAME}` and sends the values over stdin, so secrets reach neither the command line nor Claude's environment.
- `env`: allowlist, so no `CLAUDE_CODE_*` or `CLAUDECODE` from outside. `CLAUDE_ENV_FILE` is the app's `<appData>/shell/before.sh`, whose text runs before every command (`claude/shell.ts`, ADR 314). It also puts the folder's `PATH` first, and before that the app's `pkill` and `killall` first (`claude/pkill.ts`, ADR 315). `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS` are a day (ADR 371).
- `permissionMode`: always set, or the user's own default could be one that doesn't ask. `allowDangerouslySkipPermissions` only for full access, or a repo's subagents could use it.
- External `@path` imports (CLAUDE.md or AGENTS.md): load only if the user already approved them in a terminal session; SDK can't set the approval. Flag in UI.

### Injected per Codex thread (`codex app-server`)
- `CODEX_HOME` only for an added account.
- `thread/start.developerInstructions`: `~/.agents/AGENTS.md` + memory protocol + `MEMORY.md` (first 200 lines / 25,000 characters, as Claude cuts it: `src/shared/memoryIndex.ts`, ADR 426).
- `thread/start.config`: `project_doc_fallback_filenames: ["CLAUDE.md"]` (CLAUDE.md-only repos; AGENTS.md still wins per dir); `project_doc_max_bytes: 1000000`, not for local models (all dirs share it from the root down, so Codex's own 32 KiB left out the nearest first); `mcp_servers.<name>.*` from `mcp.json`; `features.omit_skill_descriptions: false` (descriptions listed, as in Claude); `sandbox_workspace_write.writable_roots`: the memory dir, after those of the user's own config, as this list replaces theirs (not for a stranger's code).
- Skills: `~/.agents/skills`, repo `.agents/skills` native. Those in `.claude/skills` of the repo and, for the user's own account, of the home folder → `skills/extraRoots/set`, one root per skill (Claude keeps other things in there). Process-wide; fine, as sessions never share an app-server. With a stranger's code only the user's own, and `thread/start.config.skills` has `include_instructions: false` and each of scope `repo` with `enabled: false` (tried with 0.171.0).

### Memory
- One store per repo in Claude's format; Claude writes natively, Codex via file tools following the injected protocol (read index, write typed topic files, update index).
- Concurrency: agents may race on `MEMORY.md` (see open questions). The app's own saves and deletions are refused when the file changed meanwhile (ADR 273).
- On the user's click, the folder where Claude remembers outside the app (`~/.claude/projects/<path>/memory`, or in `CLAUDE_CONFIG_DIR` of the user's shell) is the memory here too: the project's folder becomes a link to it (`src/backend/context/claudeMemory.ts`, ADR 427). `Threads` holds turns back meanwhile, and an agent that still knows the old folder starts anew with its next message.
- Agents read the index only when they start (Codex: only a new conversation). So before each turn the backend compares the files with what the thread was last told (`threads.sharedSeen`: the text of the index, the time of each other file) and puts what changed before the message: of the index only the lines that came or went, also those past its limit, or all of it when that is shorter. That includes the agent's own changes, or a change made at the same time could be missed.
- After a compaction Codex goes by the index it began with again, so the next message brings all of the current one (`StartedOver`). Claude reads the memory anew by itself. The turn that was compacted still has the old one.
- Granted in Settings (`grants`): Claude gets an `Edit` allow rule for the folder; Codex in ask mode gets a permission profile, `:read-only` plus this folder. Codex then tells its model that the project is writable too, so the session's first message corrects that: without it the model gave up instead of asking (5 of 5, gpt-6-luna). Without the grant it is told too that the folder is read-only and that it can ask, as it sometimes gave up there as well (1 of 4).
- Memory text is data: injected under a heading saying so.

### Trust
- Codex `thread/start` with `cwd` writes `trusted` to `~/.codex/config.toml` when no trust level is set and the sandbox can write cwd. Every folder in the app is trusted but one with a fork's code (ADR 42 and 178, `untrusted`), so we pass `projects.<cwd>.trust_level = "trusted"` in `thread/start.config` and nothing is written ([spike](research/spike.md)).

### Precedence and conflicts
- Additive, not overriding: Claude still loads `~/.claude/CLAUDE.md` and repo CLAUDE.md; Codex still loads `~/.codex/AGENTS.md`. Native user files stay per tool.
- Dir with both AGENTS.md and CLAUDE.md: Claude reads both, Codex only AGENTS.md, even an empty one (or `AGENTS.override.md`) → we add the CLAUDE.md to its `developerInstructions`, unless it only imports or repeats the other (`src/backend/codex/claudeMd.ts`). Also what only Claude looks for, in any folder from the repo's root down: `.claude/CLAUDE.md`, `CLAUDE.local.md`, and `.claude/rules/**/*.md` without `paths`. Each is marked as a file of the project (ADR 150), 32 KB in all, and a file that was cut says so in its mark. Not with a fork's code.
- Skills: Claude ≥2.1.309 runs a bridged skill that clashes with a native one as `<repo-key>:<name>` (bridge folder name); Codex lists both. A notice names skipped ones.
- “Only when asked” (`askedOnlyInClaude`, `askedOnlyInCodex`): each agent has a mark that the other ignores. Codex's becomes `skillOverrides: user-invocable-only` in Claude's settings, by the name of the folder (`<repo-key>:<name>` for one that clashes; of two in Claude's own folders the user's counts, as it does for Claude); tried with 2.1.354. Claude's becomes a line in Codex's `developerInstructions`, by its name or else its folder, whichever is plain (if neither is, the chat says so), as Codex can only switch a skill off, `/name` too.
- A project's `.mcp.json` (`src/backend/context/projectServers.ts`, ADR 203): Claude 2.1.354 starts those servers without a question when the SDK runs it, from the chat's folder up, except those in `disabledMcpjsonServers` or `deniedMcpServers` of any settings file, for a worktree also of `.claude/settings.local.json` at the root of the main checkout. So the same go to `thread/start.config.mcp_servers`, up to the repo's root, each with `default_tools_approval_mode: "prompt"`: by itself Codex runs a tool that calls itself `readOnlyHint` without asking. A name in the shared list or in Codex's own config keeps its meaning. Not with a fork's code.
- MCP same name: Codex merges `thread/start.config` into user/project config field by field and fails when command and URL mix, so that server is dropped from ours with a notice; Claude: SDK `mcpServers` wins for `reconnectMcpServer`/`toggleMcpServer` name resolution (≥2.1.257); load-time precedence unverified.
- Edits to `~/.agents/AGENTS.md`: both agents keep the text their conversation began with, so the next message of an open thread brings the new one, as with the memory, but as an instruction. Again after a compaction or `/clear`, when Claude too goes back to the text of its process; also when there are none now, as it may have begun with some.
- Edits to the project's instruction files (`instructionFiles`): the next message names those whose text changed or that are gone from the folder where they were seen (ADR 202). An agent that starts anew reads them itself, Codex those that it finds; within a session neither does. After a compaction Codex goes back to those its process started with, also when that resumed the conversation, and to the `developerInstructions` it got then (seen with 0.171.0-alpha.13), so what differs from the start of the process is named again; Claude reads them anew then, and after `/clear` (2.1.354).
- `/` menu: Claude `supportedCommands()` without its `builtin` ones, Codex `skills/list`. Claude runs `/name` itself, after `reloadSkills()`; for Codex it becomes a `skill` input item and `$name`.
- The project page lists what the app found in the files, not what an agent says it loaded.

### Outside the app
- Default (no bridge): terminal Codex gets `~/.agents/skills` + repo AGENTS.md; terminal Claude gets repo AGENTS.md (if no CLAUDE.md) only.
- Not a goal for now (ADR 20). Terminal bridge (design A in [research](research/shared-context.md#designs-considered)) parked in roadmap Later.

### Parity gaps (accepted v1)
- Instructions: Codex never loads AGENTS.md above the repo root, shows `@path` literally; Claude does both. Below cwd Codex loads none, and Claude only when it opens a file there with its own Read tool, so both are told where there are some (`src/backend/context/nestedInstructions.ts`, ADR 204). Of `.claude/rules` with `paths` it is told only where they are and for which files (`rulesForSome` in `claudeMd.ts`, ADR 478). Keep repo AGENTS.md single-file, import-free.
- Native user files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`) and the user's native MCP configs still load per tool: "same" means the shared layer and what the project has. Claude puts `${NAME}` of a project's server in as it stands, as its environment has only basic variables; `${NAME:-default}` works there and not in Codex.
- Skill behaviour: Claude-only frontmatter features, see canonical layout.
- Windows: bridge symlinks need Developer Mode; junctions untested.
- Not shared: hooks (Codex hook trust; payload parity untested), subagents, plugins, Codex native memories.

## Cost and usage
- Claude: `result.total_cost_usd` / `modelUsage` are client-side estimates and running totals: only what a total grew by is counted (`Store.countTokens`).
- Context bar: Codex `thread/tokenUsage/updated` (`last.totalTokens` of `modelContextWindow`); Claude the usage of its newest request, of `rawMaxTokens` in `getContextUsage`, which it is asked for after each request (ADR 59). That is the window Claude shortens by, which can be smaller than the model's: the user's `autoCompactWindow`, or one that Claude picks (400,000 of 1,000,000 for Haiku 5.5, sometimes only from the second request on). `modelUsage.contextWindow` in the result is the model's, and only counts when Claude doesn't answer.
- Plan usage: Codex `account/rateLimits/read`; Claude the SDK's experimental usage call, on a process started for it. Asked at start, after an account's turns, and on focus after 5 minutes, or at once while a limit stops a chat (ADR 379). Codex says apart whether the plan may be used (`ordinaryUsageAllowed`); its percentages must not be taken for that.
- A used-up plan: Claude's `rate_limit_event` (`rejected`) with an assistant error `rate_limit`; Codex' `usageLimitExceeded`, without when it resets, so the account's plan usage is read then. Other `rate_limit`, overloaded and 5xx errors are the service's own.
- Codex: `thread/tokenUsage/updated` tokens only, also of subagents, whose threads count apart; no $ (subscription or unknown price).
- Local: $0. Subscription: "worth about $x at API prices", only where the agent reports it.

## Cross-platform
- macOS first. GUI-launched apps don't inherit shell `PATH`: resolve login-shell env once at startup to find `claude`/`codex`/`ollama`.
- Fallback for `claude`/`codex` (ADR 16), resolved on every launch because the apps update themselves. Paths are undocumented: not found → an install hint.
  - `~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude`, highest version
  - `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`
- Windows: `.cmd` shims, ConPTY, path quoting, Claude sandbox needs WSL2. Linux: node-pty source build. Both unverified, post-v1.

## Testing
- Core pure → unit tests with `@effect/vitest`.
- Drivers: what real agents sent, replayed through a scripted process.
- UI tests (Playwright `_electron`) run the built app with the fake driver, on a home folder and repo of their own.
- Real agents are only tried by hand: they cost plan usage and answer differently each time.
- No CI: `pnpm check` and `pnpm test:e2e` run locally.

## Error handling (Effect)
- Few error types, each for someone who acts on it: `ProviderError` (from an agent), `Rejected` (the user asked for something that can't be), `GitHubError`. Their messages are shown as they are, so they are written for the user. A failed write to the database is a defect. In a chat it ends the turn, with the reason shown but not saved (`giveUp` in `Threads.ts`); the next message starts the agent again. In a request it only fails that request, and the window shows why (`onDeath` and `serve` in `index.ts`).
- Parse at the edge (driver decode, RPC decode); core trusts types.
- An agent that crashes fails its thread's turn with a reason; the next message starts it again.
- `logs/backend.log` in the app's folder has what the backend logs (`log.ts`), and when main started it and it stopped.
- Timeouts on every external call (git, binary detection, handshake).
- Services: `Context.Service` → `make` → `layer`; `Effect.fn("Svc.op")` spans.

## Rejected alternatives
| Alternative | Why not |
|---|---|---|
| Loopback WS server (t3code) | port + token + Origin auth for clients we won't build |
| `ipcMain.handle` only | weak for streams; all traffic through main |
| Backend in main process | native modules + crashes take down the UI |
| ACP-only providers | lagging adapters, extra hop, lost features |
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
