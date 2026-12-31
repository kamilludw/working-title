# Open questions and risks

## Needs your decision
1. **OSS or closed / paid?** Codex ChatGPT login via app-server is OK for local/OSS apps only; paid/hosted needs SIWC interest form. Commercial distribution with Claude subscription login → ask Anthropic first. Affects licence choice.
2. **Local models scope.** Codex `--oss` with Ollama and LM Studio is built. Also ACP/OpenCode for llama.cpp/vLLM?
3. **Platforms.** macOS only so far. Linux needs node-pty source build; Windows signing and WSL unresearched; Windows symlinks (skills bridge) need Admin/Developer Mode.
4. **Worktree default.** Off now, as in the Claude desktop app.
5. **Notarised build.** Needs a paid Apple developer account. Without one the app only opens on the Mac that built it.

## To verify (spike)
- Codex saves memories unprompted (it does when asked: [spike](research/spike.md)).
- Concurrent `MEMORY.md` writes: tried once, two Claude and two Codex chats within 7 seconds, and nothing was lost. Nothing guards it, though.
- Claude's own “cloud memory” (texts of 2.1.358): once it moves the notes of a folder to the account, a project that shares that folder (ADR 427) would find it empty. Not tried, as it needs an account; Claude says that it keeps the old copies.
- Agent SDK 0.3.354 against a `claude` older or newer than 2.1.354, the only one tested.
- SDK sessions counted as "background" (memory toggle can't re-enable) (unverified).
- SDK-injected `mcpServers` vs file-config precedence on same name (unverified).

## Risks
- **Desktop-app CLIs:** undocumented paths can move, and those apps choose the version. Mitigation: `PATH` first, version check, clear error.
- **Security:** agents run as the user; approvals + vendor sandboxes are not a boundary. Container/VM isolation out of v1.
- **Protocol churn:** Codex app-server partly experimental (`experimentalApi`-gated methods, WS transport), ~2 minors/week, methods removed (`thread/rollback`). Agent SDK 0.3.x moving fast. Mitigation: pin ranges, version check, fixture replay tests.
- **`node:sqlite` stability:** Electron 45's Node 24.24 below RC tier; doc-only renames coming.
- **Policy enforcement:** Anthropic can act "without prior notice".
- **Memory:** ~230–260 MB per Claude process; one Codex app-server per session. Cap concurrency.
- **Shared-context churn:** Claude AGENTS.md plugin ID renamed at 2.1.285; user can disable it (`managed-only`) silently; `.agents/skills` support ([#31005](https://github.com/anthropics/claude-code/issues/31005)) would double-load bridged skills (dedupe); `--bare` may become `-p` default (no OAuth, no discovery).
- **Managed settings** (`disableSideloadFlags`, `strictPluginOnlyCustomization`, `allowManagedMcpServersOnly`) can block injection: detect from `system/init` / exit error.
- **Token cost:** injected instructions + memory on every thread; up to 1 MB of project docs.
- **Prompt injection** via memory or repo AGENTS.md: treat as data; trust gate.
- **Product risk:** first-party apps free; market churn (shutdowns, acquisitions). Case rests on multi-provider + local + minimal.
- **Worktree costs:** disk, gitignored files, monorepos, submodules, checkpoint time on large repos.
- **Auto-update from private repo:** needs public releases repo or S3.
- **Licence:** claude-agent-acp is Apache-2.0 (npm + repo); only the ACP registry lists "proprietary".
