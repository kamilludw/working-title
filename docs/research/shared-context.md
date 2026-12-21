# Shared context: Claude Code + Codex

As of 2026-12-21. Claude Code CLI **2.1.353** / Agent SDK **0.3.353**; Codex **0.179.0** (source at tag `rust-v0.179.0`, main `6d54857`). Tags: **[V]** seen in a probe; rest from docs/source; **(unverified)** = no primary source.

Sources: Claude [memory](https://code.claude.com/docs/en/memory) · [skills](https://code.claude.com/docs/en/skills) · [settings](https://code.claude.com/docs/en/settings) · [cli-reference](https://code.claude.com/docs/en/cli-reference) · [plugins-reference](https://code.claude.com/docs/en/plugins-reference) · [headless](https://code.claude.com/docs/en/headless) · [CHANGELOG](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md). Codex [agents-md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) · [skills](https://developers.openai.com/codex/skills) · [mcp](https://developers.openai.com/codex/mcp) · [memories](https://developers.openai.com/codex/memories) (old URLs 308 → learn.chatgpt.com) · [source](https://github.com/openai/codex/tree/rust-v0.179.0/codex-rs). Standards [agents.md](https://agents.md) · [agentskills.io](https://agentskills.io).

## Bottom line
- Instructions: **shareable**. AGENTS.md read natively by both (Claude ≥2.1.277, with caveats).
- Skills: **shareable**. Same SKILL.md format; different folders (`.claude/skills` vs `.agents/skills`). Bridge needed.
- MCP: **shareable** per launch (Claude `--mcp-config`/SDK `mcpServers`; Codex `thread/start.config.mcp_servers.*`).
- Memory: **no standard**. App must own it.

## How each CLI loads context
| Area | Claude Code | Codex |
|---|---|---|
| User instructions | `~/.claude/CLAUDE.md` (+ `~/.claude/rules/`); no global AGENTS.md (inferred from docs) | `$CODEX_HOME/AGENTS.override.md` else `AGENTS.md` (first non-empty); no fallback names globally |
| Project instructions | `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md` cwd → up to fs root, all joined; subfolders lazy (on Read); file >4 MiB skipped | root marker (`.git`) → cwd, **one file per dir**: `AGENTS.override.md` → `AGENTS.md` → `project_doc_fallback_filenames`; 32 KiB total (`project_doc_max_bytes`) |
| AGENTS.md | native since 2.1.277 (`cc-plugin-agents-md@builtin`). Default `claude-md-or-agents-md`: read **only if no CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md** cwd-up. Modes: `claude-md-and-agents-md`, `claude-md`, `managed-only`. Reads `AGENTS.md` + `.claude/AGENTS.md` cwd → fs root, subfolder AGENTS.md lazily; never `AGENTS.override.md`, `.agents/` | native; root → cwd only, never below cwd |
| `@path` imports | yes (also inside AGENTS.md), ≤4 hops; outside cwd needs approval given only in an interactive terminal session (SDK `updateSettings` accepts just `outputStyle`/`effortLevel`); `@~/…` in `~/.claude/CLAUDE.md` exempt | **no**: `@path` reaches the model as literal text |
| How injected | CLAUDE.md as user message after system prompt; re-read after `/compact` | global + project docs joined (`--- project-doc ---`) |
| Skills: user | `~/.claude/skills/<n>/` | `~/.agents/skills`, `$CODEX_HOME/skills` (deprecated) |
| Skills: project | `.claude/skills` cwd → repo root; worktree falls back to main checkout (2.1.277); nested lazy; `--add-dir` dirs; plugins | `.agents/skills` cwd → root (no trust check); `.codex/skills` (even untrusted layers) |
| Skills: other's folder | **no** `.agents/skills` [V] ([#31005](https://github.com/anthropics/claude-code/issues/31005) open) | **no** `.claude/skills` |
| Skill clashes | enterprise > personal > project; add-dir skill prefixed `<folder>:<name>` (2.1.309+) | both listed, not merged |
| Memory | auto memory `~/.claude/projects/<repo>/memory/`, keyed by git repo (worktrees share); `MEMORY.md` first 200 lines/25 KB at start; topic files on demand; **on** in `-p` [V] | `[features] memories` **off** by default; `$CODEX_HOME/memories_v2/` (global, generated; don't hand-edit); `memory_summary.md` injected; no setting to relocate |
| Memory relocation | `autoMemoryDirectory` (abs or `~/`), any scope incl. `--settings` / SDK `settings` | none |
| MCP | local > project > user > plugin > connectors (connectors > plugins in `-p`/SDK); whole entry wins on dup name; `.mcp.json` auto-loads in `-p` | `[mcp_servers.<n>]` any layer incl. `-c`, `thread/start.config`; repo `.mcp.json` **not** read (plugins only) |
| Plugins | `.claude-plugin/plugin.json`; `--plugin-dir` | also accepts `.claude-plugin/plugin.json` + marketplace; install persistent only (`codex plugin marketplace add`), no `--plugin-dir` |
| Hooks | settings files, plugins, frontmatter, SDK callbacks | `hooks.json` / `[hooks]` / plugins; non-managed hooks need trust (`[hooks.state.<id>]`) |
| Trust | `-p` skips trust dialog: project hooks + `.mcp.json` run unprompted | project docs skipped only if explicitly `untrusted`; `.codex/` config needs trusted; `thread/start` with cwd **persists `trusted`** to `~/.codex/config.toml` when no trust level is set and the sandbox can write cwd (not `read-only`) |
| Config home | `CLAUDE_CONFIG_DIR`: forces re-login; since 2.1.347 `~/.claude` instructions stop loading | `CODEX_HOME` (default `~/.codex`): auth, config, memories |

## Per-launch levers (no repo writes)
| Need | Claude (CLI flag / SDK option) | Codex (app-server) |
|---|---|---|
| Instructions | `--append-system-prompt[-file]` / `systemPrompt.append`; SessionStart hook `additionalContext` (>10k chars → file + 2k preview) | `thread/start.developerInstructions` (not experimental) |
| AGENTS.md mode | `--settings` / SDK `settings`: `pluginConfigs["cc-plugin-agents-md@builtin"].options.instructionFiles` (ignored in project/local settings) | n/a |
| CLAUDE.md-only repos | n/a | `config.project_doc_fallback_filenames=["CLAUDE.md"]` |
| Skills | `--add-dir` / `additionalDirectories` with per-skill symlinks in `.claude/skills/` [V] (needs `project` setting source; still loads under `--bare`); `--plugin-dir` [V, symlink out of plugin contradicts docs]; `reloadSkills()` | `skills/extraRoots/set` (abs paths, not experimental, **process-wide**); `config.features.omit_skill_descriptions=false` to list descriptions like Claude (per-thread effect unverified; docs say restart) |
| Memory | `settings.autoMemoryDirectory` [V per author; output not kept] | `developerInstructions` + `config.sandbox_workspace_write.writable_roots` (abs path) so writes outside cwd don't prompt (unverified at runtime) |
| MCP | `--mcp-config` / `mcpServers`, `--strict-mcp-config`, `setMcpServers()` | `config.mcp_servers.*` (SessionFlags layer beats user/project) |
| Show what loaded | `system/init` (`mcp_server_errors`), `getContextUsage().memoryFiles` | `instructionSources` in `thread/start` response, `mcpServerStatus/list`, `skills/list` |

## Gotchas
- Claude: `--bare` drops discovery, auto memory **and OAuth** (`--safe-mode` keeps auth, drops customisations). headless docs: `--bare` "will become the default for `-p`" later.
- Claude: system-prompt snapshot (`on` by default) → appended text frozen until compaction; `off` costs cache reuse.
- Claude: `claudeMd` setting works only in managed settings.
- Claude: whole `~/.claude/skills` as symlink loads skills twice ([#109687](https://github.com/anthropics/claude-code/issues/109687)); link per skill. Edit/Write refuse to write through symlinks. Windows symlinks need Admin/Developer Mode + `core.symlinks`.
- Claude: managed `disableSideloadFlags` rejects `--plugin-dir`, `--plugin-url`, `--agents`, `--mcp-config`.
- Claude: strip inherited `CLAUDE_CODE_*` / `CLAUDECODE` env; nested sessions can't re-enable auto memory.
- Claude: AGENTS.md can be missing on first session after upgrade from ≤2.1.276; plugin ID was `agents-md@builtin` before 2.1.285.
- Both dirs have AGENTS.md + CLAUDE.md → Codex reads AGENTS.md, Claude (default mode) CLAUDE.md only: divergent instructions.
- Codex: `omit_skill_descriptions` on by default since 0.176.0 (names + paths only), so description-only triggers that work in Claude don't fire in Codex. List budget 2% of context (8,000 chars if unknown); Claude truncates description + `when_to_use` at 1,536 chars.
- Skill frontmatter: Codex parses only `name` (≤64 chars), `description` (**required**; Claude falls back to first line) and `metadata.short-description`, plus optional `agents/openai.yaml`. Claude-only features (`allowed-tools`, `disable-model-invocation`, `context: fork`, `paths`, `$ARGUMENTS`, `${CLAUDE_SKILL_DIR}`, `` !`cmd` ``) silently do nothing in Codex. Codex ignores a symlinked `SKILL.md` file (dir symlinks fine).
- Instructions: Codex caps project docs at 32 KiB (truncates); Claude reads above repo root and lazily below cwd, Codex neither; `AGENTS.override.md` is Codex-only. Same repo → different instruction sets.
- MCP: Codex supports stdio + streamable HTTP only (no SSE); headers → `http_headers`/`env_http_headers`; MCP OAuth stored per CLI (sign in twice).
- Codex: experimental, avoid: `additionalContext`, `selectedCapabilityRoots`, `disableImplicitProjectTrust` (main only), all `memory/*`, `thread/memory*`.
- Codex: `memories.disable_on_external_context` (default off) would keep MCP-using threads out of its memory.

## Existing standards and tools
- [AGENTS.md](https://agents.md): Linux Foundation (Agentic AI Foundation). [Agent Skills](https://agentskills.io/client-implementation/adding-skills-support.md): format only; suggests `.agents/skills` + `~/.agents/skills`, trust-gate project skills.
- Sync generators: [ruler](https://github.com/intellectronica/ruler) 0.3.46, [rulesync](https://github.com/dyoshikawa/rulesync) 52.0.0. Both write files (dirty repos).
- One-shot imports: Claude `/import`, `claude import codex` (2.1.213+); Codex `externalAgentConfig/detect|import` (incl. MEMORY → `extensions/external_agent_import/resources`). Copies, not live sharing.
- Memory MCP: `@modelcontextprotocol/server-memory` 2.2.4 (knowledge graph; fits neither native format).
- Other GUIs: t3code injects MCP per launch; Emdash merges/writes native files and links skills; Superset writes `~/.claude/skills/paradev/`, `~/.agents/skills/`; Conductor: one MCP list "work with every agent". [OpenCode](https://opencode.ai/docs/rules/) falls back AGENTS.md → CLAUDE.md → `~/.claude/CLAUDE.md`.

## Designs considered
| Design | What | Pro | Con |
|---|---|---|---|
| **A. Home bridge** | canonical `~/.agents/`; `@~/.agents/AGENTS.md` in `~/.claude/CLAUDE.md`; symlink `~/.codex/AGENTS.md` (follow unverified); per-skill links in `~/.claude/skills`; `claude mcp add -s user` + `codex mcp add` | works in terminal too | writes user config (consent); drift; symlink fragility; Claude memory can't be per-repo via user settings |
| **B. Per-launch injection** | SDK `settings` + `additionalDirectories` bridge + `mcpServers` + `systemPrompt.append`; Codex `developerInstructions` + `config` | no repo/home writes; per-thread control | in-app only; fast-moving APIs |
| **C. Context MCP server** | app serves `memory.*`, `handoff.*`, `skills.list` | one searchable store | model must choose to call it; lifecycle + approvals |

Report recommendation: B default, A opt-in listing every file written, C later.

## Handoff between agents
- Into Codex: `thread/inject_items` (raw Responses items, not experimental) or `developerInstructions`.
- Into Claude: no history injection; `systemPrompt.append` or first message.
