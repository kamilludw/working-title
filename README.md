# Hearthside

A minimal IDE for agentic dev, built with Electron, TypeScript and Effect. One window, many chats, each with Claude, Codex or a local model in its own git worktree, with diffs, approvals and per-turn undo. Inspired by [t3code](https://github.com/pingdotgg/t3code), but a fraction of its size, with local models treated as first-class.

## Run

Status: macOS, in daily development. Claude, Codex and local models.

Needs Node 24, pnpm and a signed-in Claude or Codex (the CLI, or the Claude / ChatGPT desktop app).

```sh
pnpm install
pnpm dev
```

`pnpm run install-app` builds the app and puts it in Applications; run it again after a `git pull` to update. It is signed for this Mac only, and uses the same data as `pnpm dev`, so run one at a time.

To go back to an older build, copy these steps first, as its own README may lack them. Quit the app and install that build (`git checkout 6217ac8 && pnpm install && pnpm run install-app`), but don't open it yet. If the newer one changed the database, which it also does under `pnpm dev`, it first copied it to `data.db.<number>`; the highest number is the newest copy. For 6217ac8 it is `data.db.24`. Without any such file it was never changed: just open the older build. Otherwise put that back first. Later chats and messages are then only in a new folder, `newer-<date>`. Schedules go on from now, what a chat had waiting for a set time waits for you, and Look after is off until you switch it on again, so nothing runs a second time:

```sh
cd ~/Library/Application\ Support/Hearthside &&
[ -e data.db.24 ] &&
newer=newer-$(date +%Y%m%d-%H%M%S) &&
mkdir $newer &&
for file in data.db data.db-wal data.db-shm; do [ ! -e $file ] || mv $file $newer; done &&
cp data.db.24 data.db &&
sqlite3 data.db "UPDATE schedules SET since = $(date +%s)000;
  UPDATE threads SET queue = (SELECT json_group_array(json_remove(value, '$.at')) FROM json_each(queue));
  UPDATE care SET pullRequest = json_set(pullRequest, '$.since', NULL) WHERE pullRequest IS NOT NULL"
```

If the app no longer starts because `data.db` is damaged, the end of its log (Show log in Finder) says “database disk image is malformed” or “file is not a database”. Keep the build you have, quit the app and paste these steps. They put back the newest daily copy, `data.db.day-<date>`; a `data.db.<number>` is only for an older build. What came after that copy is then only in the damaged file, which moves to a new folder, `damaged-<date>`. Nothing runs a second time here either, as above; a follow-up whose time has passed is dropped, even if it was never sent. Without a daily copy, or if it can't be made ready, `data.db` stays as it is:

```sh
cd ~/Library/Application\ Support/Hearthside &&
for copy in data.db.day-????-??-??; do :; done &&
[ -e $copy ] &&
damaged=damaged-$(date +%Y%m%d-%H%M%S) &&
mkdir $damaged &&
cp $copy $damaged/ready.db &&
sqlite3 $damaged/ready.db "DELETE FROM follow_ups WHERE at <= $(date +%s)000;
  UPDATE schedules SET since = $(date +%s)000;
  UPDATE threads SET queue = (SELECT json_group_array(json_remove(value, '$.at')) FROM json_each(queue));
  UPDATE care SET owedSince = NULL;
  UPDATE care SET pullRequest = json_set(pullRequest, '$.since', NULL) WHERE pullRequest IS NOT NULL" &&
for file in data.db data.db-wal data.db-shm; do [ ! -e $file ] || mv $file $damaged; done &&
mv $damaged/ready.db data.db
```

Checks: `pnpm check`, then `pnpm test:e2e`. `HEARTHSIDE_DRIVER=fake pnpm dev` uses a fake agent, with data of its own in `Hearthside-fake`. The app creates `~/.agents/` for shared context and never overwrites what is there.

Each chat has a permission, below the message box:

| | Claude | Codex |
|---|---|---|
| **Ask first** (default) | asks before edits and commands | can only read; asks for the rest |
| **Edit files** | edits the project; asks before other commands | works freely in the project; asks to leave its sandbox |
| **Full access** | never asks | never asks, no sandbox |

Your own Claude settings can allow more. A new chat never starts with full access. Settings → Permissions → Memory lets agents change the shared memory without asking, in every chat.

## Use

Every feature, and why it is there: [FEATURES.md](FEATURES.md). The main keys:

| Keys | |
|---|---|
| ⌘K | every command, chat and project |
| ⌘P | open a file; `name:line`, `@symbol`, `#symbol` |
| ⌘⇧F | search in files |
| ⌘N, ⌘⇧N | new chat, new chat from a ticket |
| ⌘⇧E, ⌘⇧G, ⌘⇧R, ⌘J | files, changes, pull request, terminal of the open chat |
| ⌘⇧P | all pull requests that wait for you |
| F6, ⇧F6 | next and previous part of the window |
| ⌘, | settings, where you can change these |
| ⌘W, ⌘Q | close to the menu bar (agents keep working), quit (asks while a chat is at work) |

Good to know:

- A project is tied to its folder. Deleting a chat or a project never deletes files; Claude and Codex keep their own copy of a conversation.
- A chat works in the project folder or in a worktree next to it. Files listed in `.worktreeinclude` are copied to a new one.
- Switching agent or account halfway gives the new one the earlier messages and the end of what the last commands printed, not all that tools returned.
- A second account (Settings → Providers) shares `~/.agents`, including memory, but not your `~/.claude` or `~/.codex` settings. Removing it signs it out and deletes its folder; your chats stay.
- Pull requests need `gh`, signed in. Language servers are the project's own or the ones on your PATH.

## Goals

- Drive the user's installed `claude` (Agent SDK) and `codex` (`codex app-server`) in the background, plus local models (Ollama / LM Studio / Splash), behind one adapter contract.
- Projects → chats sidebar; streaming transcript; inline approvals.
- Worktree per chat when you want one, diffs, undo via hidden git refs.
- Local SQLite. No account, no telemetry.
- Small.
- Policy-clean auth: user signs in to each CLI; we never read, store or relay tokens.
- Shared context: one set of instructions (AGENTS.md), skills, memory and MCP for Claude and Codex.

## Non-goals

- Mobile, web or remote clients; relays; cloud sandboxes.
- Our own agent loop (v1).
- Many providers, forges beyond `gh`. Tickets are only read: a GitHub issue's text with `gh`, others by their key.
- Kanban, voice.

## Docs

- [Features](FEATURES.md): what each is for, and why
- [Architecture](docs/architecture.md)
- [Decisions](docs/decisions.md)
- [Roadmap](docs/roadmap.md)
- [Open questions](docs/open-questions.md)
- Research (as of 2026-12-21): [t3code](docs/research/t3code.md) · [Claude](docs/research/claude.md) · [Codex](docs/research/codex.md) · [Local models](docs/research/local-models.md) · [Stack](docs/research/stack.md) · [Landscape](docs/research/landscape.md) · [Spike results](docs/research/spike.md) · [Shared context](docs/research/shared-context.md)
