# Open questions and risks

## Needs your decision
1. **OSS or closed / paid?** Codex ChatGPT login via app-server is OK for local/OSS apps only; paid/hosted needs SIWC interest form. Commercial distribution with Claude subscription login → ask Anthropic first. Affects licence choice.
2. **Provider strategy.** Native Claude + Codex drivers (proposed) vs ACP-only (less code, fewer features, adapter lag).
3. **Local models scope.** Codex `--oss` only (Ollama, LM Studio) in v1, or also ACP/OpenCode for llama.cpp/vLLM? Experimental Claude Code → local toggle (unsupported by Anthropic)?
4. **Platforms.** macOS-only v1? Linux needs node-pty source build; Windows signing and WSL unresearched; Windows symlinks (skills bridge) need Admin/Developer Mode.
5. **Name and branding.** No "Claude", "Claude Code", "Codex", "T3" marks in product name. Provider picker: "Claude Agent".
6. **Worktree default** on (proposed) or off (Claude desktop default)?
7. **Must shared context work in terminal CLIs too?** Proposal: no by default; opt-in bridge writes home config (v1 nice). Yes → bridge becomes must.
8. **Canonical store location.** `~/.agents/` (proposed; native Codex skills) vs app data (nothing outside app sees it).
9. **Memory concurrency.** Backend rebuilds `MEMORY.md` from topic files at turn end (proposed) vs file lock vs single-writer MCP tool.
10. **Codex implicit trust.** `thread/start` with `cwd` writes `trust_level = "trusted"` into `~/.codex/config.toml` at 0.179.0 (unless `read-only` sandbox or trust already set). Accept, or pre-set deliberately?

## To verify (spike)
- Claude reads AGENTS.md natively in `-p`/SDK (docs only; one-turn check).
- `settings.autoMemoryDirectory` per launch (probe output not kept).
- Codex writes to `~/.agents/memory/` via per-thread `sandbox_workspace_write.writable_roots` without prompts (config key exists at 0.179.0; per-thread effect unverified).
- Per-thread `features.omit_skill_descriptions=false` takes effect (docs say restart Codex).
- Claude 2.1.285–2.1.308: bridged vs native skill name clash behaviour (prefixing needs 2.1.309).
- Codex follows a memory protocol given only as instructions (eval).
- Agent SDK 0.3.x against older user `claude` (SDK pins `claudeCodeVersion`; skew behaviour unverified).
- SDK sessions counted as "background" (memory toggle can't re-enable) (unverified).
- SDK-injected `mcpServers` vs file-config precedence on same name (unverified).

## Risks
- **Security:** agents run as the user; approvals + vendor sandboxes are not a boundary. Container/VM isolation out of v1.
- **Protocol churn:** Codex app-server partly experimental (`experimentalApi`-gated methods, WS transport), ~2 minors/week, methods removed (`thread/rollback`). Agent SDK 0.3.x moving fast. Mitigation: pin ranges, version check, fixture replay tests.
- **Unverified runtime fit:** `node:sqlite` and node-pty in `utilityProcess`. Spike first.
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
