# Features

What Hearthside can do, what each thing is for, and why it is there. New ones are added at the end of their section.

## Agents and chats

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Claude and Codex | Chats run on your own `claude` and `codex`, with your own logins | One place for both agents | No keys or tokens in the app, and your plans keep paying for it |
| Projects and chats | A project is a folder; it holds chats that are still there after a restart | Work on many things at once | The unit you think in is a repo, not a window |
| Live transcript | Replies, reasoning, commands, edits and tools as they happen, folded until you open them | Follow along without drowning in output | The end of a command matters more than its start, so long output keeps its end |
| Approvals | A card with the exact command, folder or change, to allow once, for the session, or to decline | Decide with the facts in front of you | Agents run as you; the default is to ask |
| Permission per chat | Ask first, Edit files or Full access | Give trust per task | A new chat never starts with full access |
| Agent, model, effort, speed, Ultracode per chat | Picked below the message box, from what each CLI reports | The right model for the job | Nothing to maintain when models change |
| Switch agent halfway | The new agent gets the earlier messages | Get a second opinion without starting over | Neither CLI can read the other's history |
| Rename and delete | Pencil, right-click or `/rename`; the bin deletes a chat at once, a project after asking | Keep the list readable | Only the project's deletion is hard to undo. Folders are never touched |
| `/` menu | The app's commands and the agent's installed skills | See what is installed without remembering it | Asked from the agent itself, so it is what will really run |
| Context bar | How full the agent's context is | Know when to start a new chat | Quality drops before the agent says so |

## Shared between agents

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| One context | `~/.agents` holds instructions, skills, memory and MCP servers for both agents | Teach once | Your repos and your own CLI settings stay untouched |
| Memory news | Open chats are told what other chats changed in the memory | No reloading by hand | Agents only read memory when they start |
| Memory permission | A tick in Settings lets agents write memory without asking | Fewer interruptions | Enforced by the agents' own rules, and only for that folder |

## Accounts

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Two accounts per agent | Your own login and one added in the app, chosen per chat | Work and personal apart | Each lives in a folder of its own; your own login is never changed |
| Plan usage | Each account's nearest limit in the sidebar, all limits on click | No surprise stops | One bar is enough until it is nearly full |

## Changes

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Changes panel | The branch, how far it is from its server, and every changed file with its diff, of the open chat's folder (⌘⇧G) | Read what the agent did before it counts | Diffs are only read when opened, so thousands of files stay quick |
| Whole branch | The same list, but from where the branch started, with what isn't committed yet | See what a pull request will show | Compares with what the chat was started from, or else the repo's main branch |
| Always up to date | The list and open diffs follow the files, the commits and the agents | No reloading | Only what changed is replaced, so you keep your place |
| Stage, discard, commit, amend | A button per file and one for all; ⌘Enter commits, everything when nothing is staged | Finish the work where you read it | Discarding asks first, and new files go to the Trash. Conflicts are never committed by accident, nor are repos inside the repo, such as worktrees |
| Fetch, pull, push | Your own git, with your hooks and signing. Shows what they print, and can be stopped | No terminal for the daily round | Never forces, only pulls what fast-forwards, and gives a new branch its own name on the server |
| Review comments | Click a line number, or select lines and press Enter, to write to the agent | Say it at the line it is about | They wait, also after a restart, until "Send to chat" puts them in the message box as one list, for you to send |

## The app

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Project page | Folder, agents, instructions, skills, MCP servers and memory of a project | See what an agent will get | Answers "why did it do that?" |
| Menu bar | Closing the window leaves agents working; the icon has Open, Settings, Close and Quit | Out of the way, not off | Long tasks outlive the window |
| Sidebar that fits | As wide as its longest name, up to 40% | No cut-off names, nothing to drag | |
| Workbench | Panels next to the chat for changes, files and the pull request, and a terminal below. They can fill the window | Review and fix without leaving the app | One chat, one place: every panel works in the folder of the open chat |
| Command palette | ⌘K finds commands, chats and projects | Hands stay on the keyboard | One list for everything beats many menus |
| Picks up where you were | The open chat, its panels and unsent messages are back after a restart | No lost thoughts | |
