# Open questions and risks

## Needs your decision
1. **OSS or closed / paid?** Codex ChatGPT login via app-server is OK for local/OSS apps only; paid/hosted needs SIWC interest form. Commercial distribution with Claude subscription login → ask Anthropic first. Affects licence choice.
2. **Provider strategy.** Native Claude + Codex drivers (proposed) vs ACP-only (less code, fewer features, adapter lag).
3. **Local models scope.** Codex `--oss` only (Ollama, LM Studio) in v1, or also ACP/OpenCode for llama.cpp/vLLM? Experimental Claude Code → local toggle (unsupported by Anthropic)?
4. **Platforms.** macOS-only v1? Linux needs node-pty source build; Windows signing and WSL unresearched; Windows symlinks (skills bridge) need Admin/Developer Mode.
5. **Name and branding.** No "Claude", "Claude Code", "Codex", "T3" marks in product name. Provider picker: "Claude Agent".
6. **Worktree default** on (proposed) or off (Claude desktop default)?
7. **Memory concurrency.** Backend rebuilds `MEMORY.md` from topic files at turn end (proposed) vs file lock vs single-writer MCP tool.
8. **Finding the CLIs.** `PATH` only (ADR 16) misses installs that exist only inside Claude.app / ChatGPT.app, as on the dev Mac ([spike](research/spike.md)). Also look there (works; undocumented paths, version set by those apps), or require a CLI install? Codex minimum 0.179.0 would reject ChatGPT.app's 0.171.0-alpha.13, though it passed every check.

## To verify (spike)
- Claude 2.1.285–2.1.308: bridged vs native skill name clash behaviour (prefixing needs 2.1.309).
- Codex saves memories unprompted (it does when asked: [spike](research/spike.md)); concurrent `MEMORY.md` writes.
- Agent SDK 0.3.x against older user `claude` (SDK pins `claudeCodeVersion`; skew behaviour unverified).
- SDK sessions counted as "background" (memory toggle can't re-enable) (unverified).
- SDK-injected `mcpServers` vs file-config precedence on same name (unverified).

## Risks
- **Security:** agents run as the user; approvals + vendor sandboxes are not a boundary. Container/VM isolation out of v1.
- **Protocol churn:** Codex app-server partly experimental (`experimentalApi`-gated methods, WS transport), ~2 minors/week, methods removed (`thread/rollback`). Agent SDK 0.3.x moving fast. Mitigation: pin ranges, version check, fixture replay tests.
- **`node:sqlite` stability:** Electron 45's Node 24.24 below RC tier; doc-only renames coming.
- **Policy enforcement:** Anthropic can act "without prior notice".
- **Memory:** ~230–260 MB per Claude process; Codex app-server per workspace. Cap concurrency.
- **Shared-context churn:** Claude AGENTS.md plugin ID renamed at 2.1.285; user can disable it (`managed-only`) silently; `.agents/skills` support ([#31005](https://github.com/anthropics/claude-code/issues/31005)) would double-load bridged skills (dedupe); `--bare` may become `-p` default (no OAuth, no discovery).
- **Managed settings** (`disableSideloadFlags`, `strictPluginOnlyCustomization`, `allowManagedMcpServersOnly`) can block injection: detect from `system/init` / exit error.
- **Stale instructions:** Claude system-prompt snapshot freezes appended text until compaction.
- **Token cost:** injected instructions + memory on every thread; Codex 32 KiB project-doc budget.
- **Prompt injection** via memory or repo AGENTS.md: treat as data; trust gate.
- **Product risk:** first-party apps free; market churn (shutdowns, acquisitions). Case rests on multi-provider + local + minimal.
- **Worktree costs:** disk, gitignored files, monorepos, submodules, checkpoint time on large repos.
- **Auto-update from private repo:** needs public releases repo or S3.
- **Licence:** claude-agent-acp is Apache-2.0 (npm + repo); only the ACP registry lists "proprietary".
