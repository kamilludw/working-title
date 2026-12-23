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

## The app

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Project page | Folder, agents, instructions, skills, MCP servers and memory of a project | See what an agent will get | Answers "why did it do that?" |
| Menu bar | Closing the window leaves agents working; the icon has Open, Settings, Close and Quit | Out of the way, not off | Long tasks outlive the window |
| Sidebar that fits | As wide as its longest name, up to 40% | No cut-off names, nothing to drag | |
| Workbench | Panels next to the chat for changes, files and the pull request, and a terminal below. They can fill the window | Review and fix without leaving the app | One chat, one place: every panel works in the folder of the open chat |
| Command palette | ⌘K finds commands, chats and projects | Hands stay on the keyboard | One list for everything beats many menus |
| Picks up where you were | The open chat, its panels and unsent messages are back after a restart | No lost thoughts | |

## Terminal

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Terminals per chat | Your login shell in the chat's folder, in tabs named after what runs in them. ⌘J shows and hides them, ⌘⇧J opens another | Run things next to the agent | Same environment as your own terminal, without the app's variables |
| They keep going | Programs and their output stay while hidden, in other chats, with the window closed and after a reload; quitting the app, or deleting the chat, stops them all | Start a server and forget it | The last 2 MB are replayed at the width they were written for. Nothing is left running unseen |
| Floods don't matter | A program that prints faster than the window can show has to wait a little | `yes` or a huge log can't freeze the app | A hidden window never holds a build up |
| Asks before stopping | Closing a tab in which something other than the shell runs asks first | No lost work by a stray click | An idle shell closes at once |
| Project commands | ▷ lists package.json scripts, make targets and just recipes, then the scripts of every other package; searchable | Run without remembering names | Read from the files, and run with the package manager of the nearest lockfile |
| Command tabs | A command's tab shows if it runs, succeeded or failed, and has Run again | See the result at a glance | A second run takes the same tab; one that still runs is shown instead of started twice |
| Links | Web links open in the browser, paths such as `src/app.ts:12` in the app | From an error to the line in a click | Only files that exist in the chat's folder become links |
| Send to chat | A selection goes to the message box as a code block | Show the agent what you see | Nothing is sent until you do |
