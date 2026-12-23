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

## GitHub

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Pull request panel | The pull request of the open chat's branch: state, reviews, checks, open review comments, description and conversation | See what holds it up without a browser | On your own `gh`, so your login, single sign-on and Enterprise host apply |
| New pull request | A form filled in from the commits, the branch's ticket and the repo's template. It pushes first when needed. What you typed is kept while you look elsewhere | From commit to review in one step | Never forces a push. Starts as a draft until you say otherwise, per project |
| Merge, draft and checks | Merge the way the repo allows, mark ready or back to draft, run failed checks again, reply to and resolve comments | Finish where you started | Merging asks first, and stops if there are newer commits than you saw. Auto-merge only when GitHub offers it |
| Fix and Address | Put a failing check with the end of its log, or review comments with their place in the code, in the message box | The agent gets the facts, not your summary | You read it and send it; the text of others is marked as data |
| Pull requests (⌘⇧P) | Those that wait for your review, yours, and those assigned to you, with their checks | Start the day's reviews from the keyboard | Only what concerns you, only this repo |
| Keeps itself up to date | Asks GitHub every 30 seconds while checks run, else every 2 minutes, and when you come back to the window | No reload button to hammer | Only while you look at it, and less often when GitHub fails |
