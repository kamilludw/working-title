# Open questions and risks

## Needs your decision
1. **Claude auth default.** API key only (safest, per stack report) vs also allowing the user's own `claude auth login` (policy carve-out, as t3code does)? Proposal: both, never touching tokens. Commercial distribution → ask Anthropic first.
2. **OSS or closed / paid?** Codex ChatGPT login via app-server is OK for local/OSS apps only; paid/hosted needs SIWC interest form. Affects licence choice.
3. **Effect 4 vs 3.** Proposal: 4.2.x (stable LTS, `latest`). Cost: docs still mix v3/v4; rpc/sql/process/Atom tagged unstable.
4. **Provider strategy.** Native Claude + Codex drivers (proposed) vs ACP-only (less code, fewer features, adapter lag).
5. **Local models scope.** Codex `--oss` only (Ollama, LM Studio) in v1, or also ACP/OpenCode for llama.cpp/vLLM? Experimental Claude Code → local toggle (unsupported by Anthropic)?
6. **Platforms.** macOS-only v1? Linux needs node-pty source build; Windows signing and WSL unresearched.
7. **Name and branding.** No "Claude", "Claude Code", "Codex", "T3" marks in product name. Provider picker: "Claude Agent".
8. **Worktree default** on (proposed) or off (Claude desktop default)?

## Risks
- **Security:** agents run as the user; approvals + vendor sandboxes are not a boundary. Container/VM isolation out of v1.
- **Protocol churn:** Codex app-server partly experimental (`experimentalApi`-gated methods, WS transport), ~2 minors/week, methods removed (`thread/rollback`). Agent SDK 0.3.x moving fast. Mitigation: pin ranges, version check, fixture replay tests.
- **Unverified runtime fit:** `node:sqlite` and node-pty in `utilityProcess`. Spike first.
- **`node:sqlite` stability:** Electron 45's Node 24.24 below RC tier; doc-only renames coming.
- **Policy enforcement:** Anthropic can act "without prior notice".
- **Memory:** ~230–260 MB per Claude process; Codex app-server per workspace. Cap concurrency.
- **Product risk:** first-party apps free; market churn (shutdowns, acquisitions). Case rests on multi-provider + local + minimal.
- **Worktree costs:** disk, gitignored files, monorepos, submodules, checkpoint time on large repos.
- **Auto-update from private repo:** needs public releases repo or S3.
- **Licence:** claude-agent-acp is Apache-2.0 (npm + repo); only the ACP registry lists "proprietary".
