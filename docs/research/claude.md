# Claude (Agent SDK)

As of 2026-12-21. `@anthropic-ai/claude-agent-sdk` **0.3.353** (2026-12-18). Docs: https://code.claude.com/docs/en/agent-sdk/typescript

## How it works
- SDK spawns the Claude Code native binary (optional dep `@anthropic-ai/claude-agent-sdk-<platform>-<arch>`, 8 platforms; darwin-arm64 **337 MB** unpacked). Override with `pathToClaudeCodeExecutable`.
- Peer deps: `zod ^4`, `@anthropic-ai/sdk >=0.93`, `@modelcontextprotocol/sdk ^1.29`. Node ≥18.14.
- Bundlers: import `/core` (≥0.3.282); never load root + `/core` in one process.
- `env` **replaces** child env: spread `process.env`.
- V2 `createSession()` preview removed in 0.3.142: use `query()`.

## API essentials
- `query({ prompt: AsyncIterable<SDKUserMessage>, options })` → `AsyncGenerator<SDKMessage>`. Streaming input needed for `interrupt()`, `setModel()`, `setPermissionMode()`, images.
- Sessions: `resume`, `resumeSessionAt`, `forkSession`, `sessionId`; helpers `listSessions`, `getSessionMessages`, `forkSession(id, {upToMessageId})`. Transcripts in `~/.claude/projects/…/*.jsonl` (internal format: use helpers).
- Warm-up: `startup()`; `prewarm()` alpha, ~230–260 MB per spare.
- Permissions: modes `default | acceptEdits | bypassPermissions | plan | dontAsk | auto`.
  - `canUseTool` → must resolve; returning `null` without own `control_response` hangs forever (no timeout).
  - Pre-approved calls skip `canUseTool`; use `PreToolUse` hook to see all.
  - Deny rules are text matches (`Bash(rm *)` misses `/bin/rm`).
- Messages: ~47 `SDK*` types. Key: `system/init` (feature-detect on `capabilities`), `assistant`, `stream_event` (`includePartialMessages`), `result` (`total_cost_usd`, `usage`, `modelUsage`).
- Cost: `total_cost_usd`/`modelUsage` = client-side estimates, running totals (read latest, don't sum); per-step `output_tokens` is a placeholder; dedupe assistant usage by message id; `maxBudgetUsd` caps spend. [cost docs](https://code.claude.com/docs/en/agent-sdk/cost-tracking)
- Bash sandbox (macOS/Linux/WSL2, off by default) is "not a security boundary"; Read/Edit tools, hooks and MCP run outside it. [docs](https://code.claude.com/docs/en/sandboxing)
- Interrupt: `interrupt()` returns `still_queued`; SIGTERM leaves turn unfinished (exit 143). It ends background subagents but not background shells, also without `perTaskStopAffordance` (tried with 2.1.354).
- `settingSources` default = user+project+local (same as CLI). `[]` = isolation. Project hooks/MCP load **without a trust prompt**: pass `[]` for untrusted repos.
- Direct `claude -p --output-format stream-json` is the same protocol; rebuilding permissions/interrupt is not worth it (opinion).

## Auth and terms (critical)
Source: https://code.claude.com/docs/en/legal-and-compliance, https://code.claude.com/docs/en/agent-sdk/overview
- Third parties **may not** offer claude.ai login, route requests through Free/Pro/Max/Ultra credentials, or "collect, store, or intermediate" tokens. Developers should use API keys.
- **Carve-out:** an end user signing in to the **unmodified** Claude Code binary with their own plan is allowed. Sign-in must go through Anthropic's flow (`claude auth login`).
- Conditions: Commercial Terms, unmodified binary, no auth methods removed, each user own credentials, no resale.
- Support article 15036540: 2026-06-15 planned Agent SDK usage changes **paused**; 2026-10-07 Max/Ultra/Team include monthly API credits (API-key use).
- Auth precedence: cloud provider env → `ANTHROPIC_AUTH_TOKEN` → `ANTHROPIC_API_KEY` → `apiKeyHelper` → `CLAUDE_CODE_OAUTH_TOKEN` → profile → `/login`. An API key outranks the subscription.
- Status: `claude auth status` (JSON, exit 0/1). Multi-account: one `CLAUDE_CONFIG_DIR` each. `--claudeai` flag (used by t3code) not in CLI reference (unverified).
- Branding: "Claude Agent" or "{X} Powered by Claude" OK; no "Claude Code"/Anthropic in product name or look.
- Licence: not OSS ("All rights reserved", Commercial Terms). Bundling unmodified binary looks allowed (reading, not ruling).

## Others
- t3code: SDK `^0.3.321`, `binaryPath` defaults to `"claude"`, sign-in via unmodified `claude auth login`.
- ACP: `@agentclientprotocol/claude-agent-acp` 0.118.1 (Apache-2.0) wraps SDK 0.3.347 (lags).

## Takeaways
- One streaming `Query` per thread; wrap as Effect `Stream`; `canUseTool` → `Deferred` awaiting UI, always resolves.
- Use the user's installed `claude` (`--omit=optional`, no 337 MB bundle); min-version check.
- Auth: API key in `safeStorage` **or** user's own `claude auth login` in a pty. Never read credential files. Superseded: CLI-owned login only ([ADR 7](../decisions.md)).
- Default `default` mode; `bypassPermissions` behind explicit setting; workspace-trust gate before first run.
- Store only thread → `session_id`; history via SDK helpers.
- Label cost "estimate"; on subscription, "plan usage".
