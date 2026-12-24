# Features

What Hearthside can do, what each thing is for, and why it is there. New ones are added at the end of their section.

## Agents and chats

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Claude and Codex | Chats run on your own `claude` and `codex`, with your own logins | One place for both agents | No keys or tokens in the app, and your plans keep paying for it |
| Projects and chats | A project is a folder; it holds chats that are still there after a restart | Work on many things at once | The unit you think in is a repo, not a window |
| Live transcript | Replies, reasoning, commands, edits and tools as they happen, folded until you open them | Follow along without drowning in output | The end of a command matters more than its start, so long output keeps its end |
| Approvals | A card with the exact command, folder or change, to allow once, for the session, or to decline | Decide with the facts in front of you | Agents run as you; the default is to ask |
| Always allow in a project | A third answer on the card: `npm test`, whatever follows it, runs without asking in all chats of the project, with either agent. The project page lists them, with a bin | A small task asked nine times for the same tests | Checked by the app, so both agents get the same. Only lines it fully understands; never for `node -e`, `rm`, `git push`, installs, or anything else that could be anything, can't be undone or reaches others |
| Permission per chat | Ask first, Edit files or Full access | Give trust per task | A new chat never starts with full access |
| Agent, model, effort, speed, Ultracode per chat | Picked below the message box, from what each CLI reports | The right model for the job | Nothing to maintain when models change |
| Local models | Models in Ollama or LM Studio, picked like any other. They run through Codex | Free, private or offline work | No agent of our own to build. It has its own folder without a login, so it can't use your plan by mistake |
| Undo per message | An arrow at each message puts the files back as before it, after showing which. It can be undone, and the agent is told | Let an agent try things without fear | Kept as hidden git refs: no commits, and your branch and staged files stay as they are. So do files it keeps no copy of: ignored ones, new ones over 10 MB, and repos inside. Works in git projects only |
| New thread from a message | Copies what came before it, with the message as a draft | Ask differently, or try another agent, without losing the first answer | The files stay as they are now |
| Switch agent halfway | The new agent gets the earlier messages | Get a second opinion without starting over | Neither CLI can read the other's history |
| Short titles | A new chat is named by its agent's cheapest model, in a few words; until then, and with a local model, by the first words of its message | A list you can read | First words said too little and made the sidebar wide. One tiny request, only for messages of more than 32 letters |
| Rename and delete | Pencil, right-click or `/rename`; the bin deletes a chat at once, with Undo for ten seconds, a project after asking | Keep the list readable | A slip costs nothing, so there is no question. Only the project can't come back. Folders are never touched |
| `/` menu | The app's commands and the agent's installed skills | See what is installed without remembering it | Asked from the agent itself, so it is what will really run |
| Unread | A chat that finished while you looked elsewhere has a dot and a bold title until you open it | See at a glance what is new | Kept over a restart: an agent may finish while you are away |
| Pin and archive | Pin, right-click or ⌘K. Pinned chats stay on top of their project; archived ones fold away under it, with their agent stopped. The next message brings one back | A short list without losing anything | Chats never move by themselves: you know where they are |
| Context bar | How full the agent's context is | Know when to start a new chat | Quality drops before the agent says so |
| Left running | Above the message box: what the agent has running in the background, such as a dev server, with a Stop for each | See what an agent left behind, and end it without asking the agent | It's the agents' own list, so nothing is guessed from processes |
| Idle agents stop | After half an hour without a message a chat's agent is stopped; your next message brings it back where it was | Open as many chats as you like: each agent takes some 250 MB | Not while it has a command or a timer running. What you allowed "for this session" is asked again |
| Schedules | On a project's page: a chat that starts by itself on chosen days, or once on a date. Can be run by hand too | Morning checks, and "look again next week" | One missed by less than 12 hours starts when the app does; an older one has lost its point. Never with full access, as nobody is watching. One that can't start says why in its chat |
| Message queue | Enter while the agent works queues the message; edit or bin it above the box. ⌘Enter stops the agent and sends now | Think ahead without waiting | After Stop, a failure or a restart the queue waits for you: what you wrote for one situation may be wrong in the next |
| Message box keys | Escape twice stops the agent, ⌘↑ in an empty box brings back the last message | Hands stay on the keyboard | Twice, because one Escape is too easily meant for something else |
| `@` files | Completes the files of the chat's folder and inserts the path | Point at a file without typing its path | Asked from git, so ignored files stay out; a plain path is what both agents understand |
| Images | Paste or drop them in the box; click one to enlarge it | Show instead of describe | Kept in the app's folder with the chat, and made smaller only when the agents would refuse them |
| Readable transcript | Coloured code and diffs, copy buttons, the time on hover | Read and reuse what the agent wrote | The languages come from the editor's own highlighter, loaded when first needed |
| Folded steps | Commands and tools in a row are one line, like "Ran 6 commands, read 3 files" | See the answer, not the noise | What still runs or failed is never folded away |
| Find in chat | ⌘F, from the newest match back; opens what it is in | Get back to that one command | Searches folded output too, which the eye can't |
| Long chats | Only what is near is drawn; "Jump to latest" when you are elsewhere | A chat of 5,000 steps opens and scrolls like a new one | Long tasks are the point of agents |
| Plan | The agent's own to-do list as one line above the box, like "3 of 7: Fix the price", that opens | Know how far it is | One list that changes in place, instead of a new one at every step |
| Worktree per chat | Below the message box: work in the project folder, an existing worktree, or a new one named after the ticket (`shop-adplat1234`). A message waits until the folder is ready | Several agents in one repo without treading on each other | Chosen before the first message, because an agent's history belongs to its folder. Off by default: a small question needs no checkout |
| Live branch | The branch shown is the one checked out now; the sidebar has its ticket where there is room | Know what a chat works on | Agents switch branches too |
| Ready-made worktrees | Copies the ignored files that `.worktreeinclude` lists, then runs the project's setup command | A new worktree that just works | The file is what Claude and Conductor use. Only you can set the command, never the repo |
| Lost folder | A chat whose worktree is gone says so, and can go on in the project folder with a hand-over | No obscure errors | Deleting a chat or project never removes a worktree; other tools may |
| Questions from the agent | A card with its options, room for your own answer, and Skip. Your answers stay in the chat | Decide between options without typing them out | The same card for Claude and Codex. Secret answers go to the agent only; the chat keeps •••• |
| Plan first | A switch, or ⇧Tab: the agent looks around and proposes a plan. Then Build it, build it in a new chat, or say what to change | Agree on the way before anything changes | Both agents have a plan mode of their own, so theirs is used. Codex keeps the chat's permission while it plans: with Full access only its instructions stop it |
| Subagents | One line per subagent with what it is doing now; open it for its task, its steps and its report | See that a long silence is work, and on what | Its steps, not its whole transcript: the report is what the agent goes on with |
| Prompt templates | Your own prompts in the `/` menu, for every project (Settings) or one (its page). `{{ticket}}`, `{{branch}}`, `{{selection}}` and `{{clipboard}}` are filled in; Tab goes through the blanks that are left, and then on. A sent message can be saved as one | Stop typing the same request again | Choosing one only fills the box, so you always read it before it goes |
| Start from a ticket | ⌘⇧N: ticket keys, issue addresses or a few words, one per line. Each gets a chat with its own worktree and branch, named by the project's pattern, and a first message from a template. Start sends it; Make chat leaves it in the box | From ticket to working agent in one step, or five at once | The app never asks Jira or Linear: the agent has your MCP servers. Only GitHub issues are read, with your `gh`, and given to the agent as data. The key stays in capitals by default, as the sidebar and folder names know it by that |
| Ask both | Sends a new chat's message to Claude and Codex, each in its own worktree, and puts the last answer, questions and diff totals side by side. Keep one, and the other is archived | Compare on your own code instead of guessing which is better | They are two normal chats, so everything else works in them. The other's worktree only goes after the usual question |
| Review with the other agent | A button in Changes, or ⌘K: a chat with the agent that didn't write it, in the same folder, with a review request in the message box | A second pair of eyes that doesn't share the first one's assumptions | You send it. It asks for findings only, and starts with “Ask first”. For the uncommitted changes or the whole branch, whichever is shown |
| Pass on | An arrow at each answer puts it in the message box of another chat | Bring the review back to the one who can fix it, without copying | Marked with the chat it is from, as a block of text. Chats of the same folder come first |
| Export | Right-click or ⌘K: a chat as Markdown, to a file or the clipboard. Commands and changed files are one line each, or with all their output | Take a chat to a ticket, a colleague or another tool | Short by default: people read what was said, not the logs. Secret answers are only dots |
| Scratch chats | ⌘K “New scratch chat”, for questions that belong to no repo. They share one folder of the app's, shown last in the sidebar once used | Ask something small without picking a project | An ordinary project underneath, so files, terminal and search just work |
| Check after a turn | One command per project (its page), such as `pnpm lint && pnpm test`. It runs in the chat's folder when a turn that changed files is done, as a line in the chat: running, passed or failed, with its output | Know at once if it still works | Only you can set the command, never the repo, and it doesn't run on a branch from a fork: that code is somebody else's. One check per folder at a time; it stops when the chat goes on, by its button, after 15 minutes, or before its worktree is removed |
| Fix until it passes | A switch per chat below the message box: a failed check goes back to the agent by itself, with the end of its output marked as data | The agent finishes without you as messenger | Off by default. Stops after three tries, when the output stays the same, when nothing was changed, and at once when you write or press Stop. The chat's permission still applies |
| Diagrams | ` ```mermaid ` blocks in messages and Markdown previews are drawn, in the colours of the theme, with their code one click away and a button to enlarge | Read a flow instead of its source | Only a picture, that can't run or load anything. A broken one shows its code and the reason |
| Bring in a conversation | On a project's page, or ⌘K: what you began in a terminal, the Claude app's Code tab or Codex, in the project's folder or one of its worktrees. Choosing one makes a chat with its messages, and the agent goes on knowing all of it | Move from the terminal to here without explaining everything again | The agent goes on with a copy, so the terminal can go on with its own, even at the same time. Very long ones show their end only. Images aren't shown, and it asks first whatever it was allowed there |

## Shared between agents

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| One context | `~/.agents` holds instructions, skills, memory and MCP servers for both agents. Codex also gets the skills in `.claude/skills`, of the project and your own, and a CLAUDE.md that stands next to an AGENTS.md | Teach once | Your repos and your own CLI settings stay untouched |
| Memory news | Open chats are told what other chats changed in the memory | No reloading by hand | Agents only read memory when they start |
| Edit the shared context | Settings → Shared context: instructions, MCP servers and skills. A project's page has its memory notes | Teach and correct agents without hunting for files | A save never overwrites what an agent wrote meanwhile. MCP servers take the names of secrets, never the secrets |
| Claude's earlier memory | A button on a project's page copies the notes Claude took about it outside the app | Start with what Claude already knows, in Codex too | A copy, and only on your click: Claude's own notes stay as they are, and notes already here are never replaced |
| Memory permission | A tick in Settings lets agents write memory without asking | Fewer interruptions | Enforced by the agents' own rules, and only for that folder |

## Accounts

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Two accounts per agent | Your own login and one added in the app, chosen per chat | Work and personal apart | Each lives in a folder of its own; your own login is never changed |
| Plan usage | Each account's nearest limit in the sidebar, all limits on click | No surprise stops | One bar is enough until it is nearly full |
| Warning before a limit | A line above the message box when less than a tenth of the account's plan is left for the chat's model, with when it resets | Finish or switch in time | Limits of other models don't count |
| Going on after a limit | When a plan is used up the chat says which limit and when it resets, and offers "Continue at 14:05", your other account, or the other agent. The first waits in the queue, where you can take it back, and goes by itself, also after a restart | No turn lost to a limit, and nobody watching the clock | Accounts never switch by themselves. More than 12 hours late, it waits for you. An overloaded service is something else: it says so and offers Try again |
| Tokens and worth | Click the context bar for what the chat used, per account; Settings → Usage has the last 30 days by day, agent and project | See where it goes | "Worth about $x at API prices" only from Claude, which reports it; Codex tells tokens only, and no price is made up. Counted from this version on, for chats in this app |

## Changes

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Changes panel | The branch, how far it is from its server, and every changed file with its diff, of the open chat's folder (⌘⇧G) | Read what the agent did before it counts | Diffs are only read when opened, so thousands of files stay quick |
| Whole branch | The same list, but from where the branch started, with what isn't committed yet | See what a pull request will show | Compares with what the chat was started from, or else the repo's main branch |
| Always up to date | The list and open diffs follow the files, the commits and the agents | No reloading | Only what changed is replaced, so you keep your place |
| Stage, discard, commit, amend | A button per file and one for all; ⌘Enter commits, everything when nothing is staged | Finish the work where you read it | Discarding asks first, and new files go to the Trash. Conflicts are never committed by accident, nor are repos inside the repo, such as worktrees |
| Fetch, pull, push | Your own git, with your hooks and signing. Shows what they print, and can be stopped | No terminal for the daily round | Only pulls what fast-forwards, forces only when you ask for it (see Force push), and gives a new branch its own name on the server |
| Review comments | Click a line number, or select lines and press Enter, to write to the agent | Say it at the line it is about | They wait, also after a restart, until "Send to chat" puts them in the message box as one list, for you to send |
| History | The commits of the chat's branch: subject, branches and tags, author, age, and an arrow on what isn't pushed. Pick one for its message and files, with the same diffs and comments; copy its hash or open it on GitHub | See what the agent committed, and how it got there | Older commits load as you scroll. New ones appear by themselves |
| Stash | Put all changes away, new files too, with the message as an optional name; see, apply, pop or drop a stash | Make room without losing half-done work | Repos inside the repo, such as worktrees, stay where they are. What was staged is staged again; if that or the rest doesn't fit, the stash stays in the list. Dropping asks first, as does all that changes files while an agent works in the folder. All worktrees of a repo share them, as git has it |
| Commit message by an agent | A button in the commit box, also in ⌘K. What you typed is a hint and can be brought back; it can be stopped | Skip the part nobody likes | Follows the repo’s last subjects, the branch’s ticket and its commit rules. The cheapest model of the chat’s account, without tools, outside of any chat. Never commits |
| Update from the base | When the branch is behind: fetch, then merge or rebase, also in ⌘K. The choice is kept per project | Stay close to main without a terminal | Refuses while there are uncommitted changes. Says when a rebase would change pushed commits |
| Conflicts | Says what stopped halfway, with the files first. Each opens with both sides named by branch: take one, both, or edit; then continue or abort | Get out of a merge where you read the changes | Sees what an agent or a terminal started too. Never says “ours”: a rebase turns that round. What you edit is saved in the file at once; what can’t be is kept, and waits in Files if the conflict is gone. Files that git may not merge, such as binary ones or lockfiles, are taken from one side. Aborting a rebase puts what was changed in other files in a stash |
| Let the agent solve it | Puts a request with the branches and files in the message box | Hand over the dull ones | You send it, and you continue: the agent only stages |
| Parts of a file | Stage, unstage or discard one change, or only the selected lines: buttons in the diff, or S and ⌫. ⌥F5 and ⇧⌥F5 go to the next and previous change | Commit what belongs together | Refused when the file changed since you saw it. Discarded lines come back with Undo, next to what changed since |
| Branches | A menu at the branch's name, also in ⌘K: search, switch, make one from here or the base, rename, delete | No terminal to change what you work on | Last used first, then the server's. One that is open in another folder opens the chat there. Changes in the way are named and can be stashed. Asks while an agent works in the folder, and before deleting what isn't merged |
| Force push | Offered when your branch and its own copy on the server have parted. Asks first, with the commits it would replace | Finish after an amend, squash or rebase | Only replaces what the app last saw there, and never the main branch |
| Commits | From one in History: revert, cherry-pick (search its hash in the branch menu when it is on another branch), new branch, reset the branch to it and keep the changes | Fix the order of things where you see it | Asks before taking pushed commits off. Conflicts open as after a merge |
| Squash | Mark the last commits that aren't pushed, and make one of them with a message you can edit | A tidy branch before the review | Keeps the oldest one's author, and what you staged |
| Undo | Takes back the last delete, discard, force push, or step that moved the branch | Try without fear | Only while the same branch is still where that left it. Discards in a row in one file come back together |

## The app

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Project page | Folder, agents, instructions, skills, MCP servers and memory of a project | See what an agent will get | Answers "why did it do that?" |
| Worktrees of a project | On the project page: changes, commits ahead and behind, merged or not, chats and size, with new chat, open and remove | Keep a hundred folders in hand | All that git knows, whoever made them |
| Clean up worktrees | Ticks those that are clean and merged, also when squashed, and removes them after asking | Get the disk back | Says exactly what would be lost, also in repos inside. Branches stay, unless they are merged and you tick them |
| Menu bar | Closing the window leaves agents working; the icon has Open, Settings, Close and Quit | Out of the way, not off | Long tasks outlive the window |
| Sidebar that fits | As wide as its longest name, up to 40% | No cut-off names, nothing to drag | |
| Workbench | Panels next to the chat for changes, files and the pull request, and a terminal below. They can fill the window | Review and fix without leaving the app | One chat, one place: every panel works in the folder of the open chat |
| Open a folder from anywhere | `open -a Hearthside .` in a terminal, or drop a folder on the Dock icon. A known project opens; a new one is added once you trust it | No folder picker | In the packaged app only: macOS has to know that the app takes folders |
| Command palette | ⌘K finds commands, chats and projects | Hands stay on the keyboard | One list for everything beats many menus |
| A real app | `pnpm run package` makes `Hearthside.app` | Start it like any other app, without a terminal | Signed for this Mac only: notarising needs a paid Apple account |
| Notifications | One per chat when it finishes, fails or needs an answer, if you aren't looking at it. A click opens the chat; a question that fits can be allowed or declined right there. Settings → Notifications | Do something else meanwhile | Only what you would otherwise miss. What you stopped yourself is no news |
| Dock and menu bar | The Dock counts chats that need an answer; the menu bar's icon gets a dot, and its menu lists the chats that need you or work | Know without opening the window | |
| Through chats by keyboard | ⌘⇧A goes to the chat that has waited longest for you, ⌘⌥↓ and ⌘⌥↑ to the next and previous one, ⌘1–9 to one of the first nine | Many agents, no mouse | The longest wait first, so that no agent is forgotten |
| Filter chats | A field above the list once there are more than 15 chats; Escape clears it | Find a chat by its title | Not there while looking is faster |
| Search all chats | ⌘⇧K finds messages, commands and changed files in every chat, also archived ones, and opens the chat at that place | "Where did we do that?" | Any part of a word counts, so `1234` finds `ADPLAT-1234`. The index stays in the app's own database |
| Picks up where you were | The open chat, its panels and unsent messages are back after a restart | No lost thoughts | |
| Quick start | The window and all chats are there in under a second. Only agents, terminals and git wait until your login shell has told its environment | A slow `.zshrc` no longer holds up the app | About 0.6 s instead of 3.5 s on the Mac it was made on |
| Appearance | Settings → Appearance: light, dark or like the system, and the size of everything, also with ⌘+, ⌘- and ⌘0. The window opens where and as big as it was | Comfortable on every screen | Kept by the window itself, so it opens in the right colour at once |
| Backup before an upgrade | Before a new version changes the database, it is copied to `data.db.<number>` next to it; the newest three stay | An upgrade can't cost you your chats | There is no way back from such a change; the copy is one file |
| Keyboard shortcuts | ⌘⇧? lists every shortcut, the editor’s too | Learn them without a manual | Read from the commands themselves, so it is never out of date |
| Overview | ⌘⇧D, the top of the sidebar, or when nothing is open: all chats of all projects by what you have to do (needs you, working, unread, the rest). Each with its current step or last words, how long, its changes and its pull request. Answer there; arrows and Enter open, P pins, ⌘⌫ archives | Run many agents without opening each chat | GitHub gets one question per repo, only while you look, and changes are only counted for what is on screen |
| Back and forward | ⌘[ and ⌘] through the chats and projects you had open | Return to where you were | In the editor they indent, as in every editor |
| Quick ask | A small window over any app: Enter asks in the background, ⌘Enter opens the chat, Escape keeps the draft. From the menu bar, or a shortcut chosen in Settings → General | Ask without leaving what you do | The shortcut is off at first, as it works in every app |
| Open at login | A switch in Settings → General | There after a restart, for schedules too | macOS keeps the setting |
| Health | Settings → Health: versions, agents, git, GitHub sign-in, sizes and what runs, with what to do. Copy report | Find out what is wrong | The report has no names, addresses or home folder |
| Log | What went wrong in the background, in a file of at most 1 MB and the one before it. Show log in Finder | Look into a crash later | Kinds of errors and places in the code, not messages, file contents or tokens |
| Restart after a crash | When the background process stops, the window says so and offers Restart. With the window closed it starts again by itself. A chat that was working says that it was cut off, and is unread | Never a dead page | What stopped with it should not go unnoticed; schedules should go on |
| First run | One page with whether each agent is signed in, Add project and New scratch chat | Know what is missing before the first chat | |

## Files

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| File tree | The folder of the open chat, with what git ignores dimmed. It follows the disk. Right-click to create, rename, reveal, copy the path or move to the Trash | See what is there, and what an agent just added | Loads a folder when you open it, so `node_modules` costs nothing. The Trash can be undone, so it doesn't ask |
| Editor | Tabs with highlighting, find and replace (⌘F), go to line (⌃G), several cursors, and indentation as the file has it. ⌘S saves, ⌘⌥W closes | Fix the small things yourself | Line endings, byte order mark, last line and file mode stay, so a diff only shows what you typed. ⌘W stays the window's |
| Unsaved text is safe | It is kept when you go to another chat or panel, and after a restart. Chats in the same folder share it | No lost thoughts | It belongs to the folder, because that is where it will be saved |
| Changed on disk | An untouched file follows the agent's edits at once. With unsaved text you choose Reload or Keep mine | Edit next to a working agent | Saving compares with the version you started from, so neither overwrites the other unnoticed. ⌘Z after Reload brings your text back |
| Preview | Markdown and SVG as they will look, and other images | Read docs where they are | |
| Quick open | ⌘P finds files by a few letters, recent ones first. `name:12` goes to line 12 | The fastest way to a file | Instant with 50,000 files |
| Search in files | ⌘⇧F, with case, whole word and regular expression. Starts with the selected text | Find every use | `git grep`: nothing to index, and it skips what git ignores. Stops at 2,000 matches |
| Paths are links | File names in an agent's messages and changes open the file, at the line if there is one | From "I changed `a.ts:12`" to line 12 in one click | A name without its folders is looked up; with several candidates, quick open lets you choose |
| Blame | A toggle that shows commit, author and age next to each line; click for the commit | Find out why a line is there | Read again by itself after a commit or save, and stays at its lines while you type |
| File history | The commits that changed one file, in the Changes panel | See how a file came to be | Follows renames, and opens each commit at that file |
| Problems as you type | Squiggles, dots at the line numbers and a count below the editor. F8 goes to the next one; Send to chat puts them in the message box with file and line | See what is wrong before a build says so, and let the agent fix it | From the language servers the project or you already have: TypeScript, Biome, Pyright, Ruff, gopls, rust-analyzer, Terraform, Kotlin. Nothing is ever installed |
| Types, docs and completions | Point at a name for its type and docs. Completions add their import, and a call shows its parameters | Write without looking things up | The same servers, so the answers are those of the project's own versions |
| Change code with the agent | ⌘I marks the selected lines, or that of the cursor. Say what should change; the agent of the chat writes them anew and the old ones stay above. ↵ keeps, Esc undoes, another wish goes on from there | A small change where you look, without a chat about it | The chat’s own model with its least effort, by your `AGENTS.md` and the project’s. It gets that file only, runs nothing and saves nothing. Files that may hold secrets are never sent |
| Go to definition, references | F12 or ⌘click opens where a name is defined, ⇧F12 lists where it is used. `@name` in ⌘P (or ⌘⇧O) finds symbols of the file, `#name` (or ⌘T) those of the project | Read code you, or an agent, wrote long ago | Packages open read-only. ⌥⌘click adds a cursor where ⌘click did |
| Rename, format, quick fixes | F2 renames everywhere and lists what changed; ⇧⌥F formats the file; ⌘. offers fixes for the problem at the cursor | Safe small changes without an agent | Unsaved text is changed in the editor and stays unsaved. A file that changed meanwhile is never overwritten |
| Send code to the chat | ⌘L in the editor puts the selected lines, with their file and numbers, into the message box | Ask about exactly this | Without a selection it is only the place, and of more than 60 lines too: the agent reads the file itself |
| Format on save | ⌘K “Format on save” turns it on. The project’s own formatter does it, such as Biome | Files as the project wants them, without thinking of it | Off until you want it: in a repo that was never formatted it would change far more than you did. A slow server never holds up the save |
| Language servers stay small | They start with the first file they are for, stop after 5 idle minutes, and only four run at once while others are idle. The bar says which run, and why one failed, with Restart | Dozens of worktrees on one laptop | The one unused for longest goes first; those of open files are never stopped |
| Change marks | What was added, changed or removed since the last commit, next to the lines. Click for the old lines and Put back; ⌥F5 and ⇧⌥F5 go through them | See and undo your own steps while you type | Compared in the editor, so unsaved text counts; follows commits made elsewhere. Files that git ignores have none |
| Replace in files | ⌘⇧H, with old and new for each match, `$1` for groups, and lines or files left out | One change everywhere | Unsaved text changes in the editor, the rest on disk. A file that changed since the search is left alone, and one Undo takes all of it back |
| Run tests | An icon next to each test or group: Vitest, Jest, Playwright, node:test, pytest and Go. ⌘⌥T runs the file, ⌘⌥R the last one again | From a line to its result in one click | Found with the editor’s syntax tree; runs with the project’s own runner in the terminal. Saves open files first, and runs nothing without a click |
| Folding and word wrap | Fold next to the line numbers, wrap with ⌘⌥Z | Long files and long lines | Wrap is remembered, for prose and code apart |
| Side by side | “Open Beside” in the menu of a tab or file, or ⌘\\ for the open one: two halves, each with its tabs. What opens next goes where you are; closing the last tab of a half ends it | Code next to its test, or a text next to its preview | Remembered. The same file twice has one text and one undo history |
| Compare | Right-click a tab or file, or ⌘K: with another file, the clipboard or the base branch. In a file's history, with the file as it is now | See what differs without committing or a terminal | Includes what you haven't saved, and follows changes to the files |
| Tables | CSV and TSV as a table: click a column to sort, type to filter. A button goes to the text | Read data as data | Only the rows in sight are drawn. To change something, use the text |
| Outline | A button, or `@` in ⌘P: the headings of a Markdown file, or the symbols of a code file | Find your way in a long file | Goes to the heading in the preview too. Code needs its language server |
| Open elsewhere | A PDF, office document, video or other file that isn't shown here opens in its own app | No dead ends | Only documents: a script or app would run. The window's rules leave no room for a PDF viewer |

## GitHub

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Pull request panel | The pull request of the open chat's branch: state, reviews, checks, open review comments, description and conversation | See what holds it up without a browser | On your own `gh`, so your login, single sign-on and Enterprise host apply |
| New pull request | A form filled in from the commits, the branch's ticket and the repo's template. It pushes first when needed. What you typed is kept while you look elsewhere | From commit to review in one step | Never forces a push. Starts as a draft until you say otherwise, per project |
| Merge, draft and checks | Merge the way the repo allows, mark ready or back to draft, run failed checks again, reply to and resolve comments | Finish where you started | Merging asks first, and stops if there are newer commits than you saw. Auto-merge only when GitHub offers it |
| Fix and Address | Put a failing check with the end of its log, or review comments with their place in the code, in the message box | The agent gets the facts, not your summary | You read it and send it; the text of others is marked as data |
| Pull requests (⌘⇧P) | Those that wait for your review, yours, and those assigned to you, with their checks | Start the day's reviews from the keyboard | Only what concerns you, only this repo |
| Keeps itself up to date | Asks GitHub every 30 seconds while checks run, else every 2 minutes, and when you come back to the window | No reload button to hammer | Only while you look at it, and less often when GitHub fails |
| Review in a new chat | From the list (⌘Enter) or the panel: a chat in a worktree at the pull request's latest commit, with the pull request next to it and a review request in the message box | Start a review with one key | You send it. A worktree that has the branch already is used again, and brought up to date unless it has work of its own. Works for forks too, but then no ignored files are copied, and neither the setup command nor git hooks run: that code is somebody else's |
| Title and description by an agent | A button in the form for a new pull request, also in ⌘K | A useful description without the typing | Follows the repo’s template and the branch’s commits, as commit messages do. Never opens the pull request |
| Look after a pull request | A switch per chat in the panel: the agent gets failed checks with the end of their log, new review comments and conflicts, and is asked to commit and push. You hear when all is well, or when it gave up | A pull request that gets itself ready while you do something else | Off by default, also shown below the message box, and works with the window closed. Only what people with write access say is passed on, as data, all at once and never twice. At most five messages until you write. The app itself never pushes, merges or answers |

## Terminal

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Terminals per chat | Your login shell in the chat's folder, in tabs named after what runs in them. ⌘J shows and hides them, ⌘⇧J opens another | Run things next to the agent | Same environment as your own terminal, without the app's variables |
| They keep going | Programs and their output stay while hidden, in other chats, with the window closed and after a reload; quitting the app, or deleting the chat, stops them all | Start a server and forget it | The last 2 MB are replayed at the width they were written for. Nothing is left running unseen |
| Floods don't matter | A program that prints faster than the window can show has to wait a little | `yes` or a huge log can't freeze the app | A hidden window never holds a build up |
| Asks before stopping | Closing a tab in which a program or script runs asks first | No lost work by a stray click | An idle shell closes at once |
| Project commands | ▷ lists package.json scripts, make targets and just recipes, then the scripts of every other package; searchable | Run without remembering names | Read from the files, and run with the package manager of the nearest lockfile |
| Command tabs | A command's tab shows if it runs, succeeded or failed, and has Run again | See the result at a glance | A second run takes the same tab; one that still runs is shown instead of started twice |
| Links | Web links open in the browser, those to this computer in the preview (with ⌘ in the browser too), and paths such as `src/app.ts:12` in the app | From an error to the line in a click | Only files that exist in the chat's folder become links |
| Send to chat | A selection goes to the message box as a code block | Show the agent what you see | Nothing is sent until you do |
| Send failure to chat | For a command that failed: the end of its output, marked as output | The agent sees what you see | You send it, after reading |

## Preview

| Feature | What it is | Purpose | Rationale |
|---|---|---|---|
| Preview panel (⌘⇧B) | The web app you are building, next to the chat, with back, forward, reload (⌘R), developer tools and "Open in the browser" | See what the agent made without leaving | Only pages of this computer: `localhost`, `127.0.0.1`, `[::1]`, `*.localhost` and `*.test`. All else opens in your browser, which is made for the internet |
| Finds your server | Opens the server that runs in the chat's terminals; with several, you choose. Each chat remembers its last address | No port to look up | Looks every two seconds, and only while the panel is visible |
| Comes back by itself | Loads again when the server was restarted. Without one it says that nothing is listening, and offers the project's commands | No reloading by hand | A new process on the same port is a restart, however quick |
| Tablet and phone | One button goes from full size to 768 and 390 pixels wide | Check a layout | Made smaller where the panel is narrower, so that the page still gets that width |
| Pick element | Click something in the page: its selector, HTML, React component with its file, and a picture go to the message box | "This button" without describing it | Marked as data for the agent. The file is only known in development builds |
| Screenshot | What the page shows, as an image in the message box | Show instead of describe | |
| Console | Errors, warnings and failed requests, with their count on the button; Send to chat | The agent gets the facts | Of the current page only, and the newest hundred |
