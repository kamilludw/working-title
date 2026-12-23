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
| Local models | Models in Ollama or LM Studio, picked like any other. They run through Codex | Free, private or offline work | No agent of our own to build. It has its own folder without a login, so it can't use your plan by mistake |
| Undo per message | An arrow at each message puts the files back as before it, after showing which. It can be undone, and the agent is told | Let an agent try things without fear | Kept as hidden git refs: no commits, and your branch and staged files stay as they are. Works in git projects only |
| New thread from a message | Copies what came before it, with the message as a draft | Ask differently, or try another agent, without losing the first answer | The files stay as they are now |
| Switch agent halfway | The new agent gets the earlier messages | Get a second opinion without starting over | Neither CLI can read the other's history |
| Rename and delete | Pencil, right-click or `/rename`; the bin deletes a chat at once, a project after asking | Keep the list readable | Only the project's deletion is hard to undo. Folders are never touched |
| `/` menu | The app's commands and the agent's installed skills | See what is installed without remembering it | Asked from the agent itself, so it is what will really run |
| Context bar | How full the agent's context is | Know when to start a new chat | Quality drops before the agent says so |
| Schedules | On a project's page: a chat that starts by itself on chosen days, or once on a date. Can be run by hand too | Morning checks, and "look again next week" | One missed by less than 12 hours starts when the app does; an older one has lost its point. Never with full access, as nobody is watching |

## Shared between agents

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| One context | `~/.agents` holds instructions, skills, memory and MCP servers for both agents | Teach once | Your repos and your own CLI settings stay untouched |
| Memory news | Open chats are told what other chats changed in the memory | No reloading by hand | Agents only read memory when they start |
| Edit the shared context | Settings → Shared context: instructions, MCP servers and skills. A project's page has its memory notes | Teach and correct agents without hunting for files | A save never overwrites what an agent wrote meanwhile. MCP servers take the names of secrets, never the secrets |
| Memory permission | A tick in Settings lets agents write memory without asking | Fewer interruptions | Enforced by the agents' own rules, and only for that folder |

## Accounts

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Two accounts per agent | Your own login and one added in the app, chosen per chat | Work and personal apart | Each lives in a folder of its own; your own login is never changed |
| Plan usage | Each account's nearest limit in the sidebar, all limits on click | No surprise stops | One bar is enough until it is nearly full |

## The app

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Project page | Folder, agents, instructions, skills, MCP servers and memory of a project | See what an agent will get | Answers "why did it do that?" |
| Menu bar | Closing the window leaves agents working; the icon has Open, Settings, Close and Quit | Out of the way, not off | Long tasks outlive the window |
| Sidebar that fits | As wide as its longest name, up to 40% | No cut-off names, nothing to drag | |
| Workbench | Panels next to the chat for changes, files and the pull request, and a terminal below. They can fill the window | Review and fix without leaving the app | One chat, one place: every panel works in the folder of the open chat |
| Command palette | ⌘K finds commands, chats and projects | Hands stay on the keyboard | One list for everything beats many menus |
| A real app | `pnpm run package` makes `Hearthside.app` | Start it like any other app, without a terminal | Signed for this Mac only: notarising needs a paid Apple account |
| Picks up where you were | The open chat, its panels and unsent messages are back after a restart | No lost thoughts | |
