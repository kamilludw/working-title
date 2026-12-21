# Codex

As of 2026-12-21. `@openai/codex` and `@openai/codex-sdk` **0.179.0** (2026-12-17). Apache-2.0 + NOTICE (no trademark grant). ~2 minor releases a week (11 minors in 34 days). Docs moved to https://learn.chatgpt.com/docs/app-server.

## Surfaces
| Surface | Interactive approvals | Verdict |
|---|---|---|
| **`codex app-server`** (JSON-RPC over stdio) | yes | use |
| `codex exec --json` | no: "immediately rejects approval requests" | no |
| `@openai/codex-sdk` (wraps exec) | no | no; docs steer custom clients to app-server |
| `codex mcp-server` | — | **removed** in 0.154.0 (2026-09-09) |

## app-server
- Transports: `stdio://` JSONL (default), `unix://`, `ws://` ("experimental and unsupported"). JSON-RPC 2.0 without `"jsonrpc"` field.
- Handshake: `initialize{clientInfo, capabilities}` → `initialized`. Gated methods need `capabilities.experimentalApi`. Response has `userAgent` (parse version), `codexHome`.
- Model: Thread → Turn → Item. ~150 methods: `thread/start|resume|fork|read|list|revert|compact/start`, `turn/start|steer|interrupt`, `model/list`.
- Notifications: `item/started`, `item/agentMessage/delta`, `item/completed`, `turn/completed`, `turn/diff/updated`, `thread/tokenUsage/updated`.
- `thread/start`: `model`, `modelProvider`, `cwd`, `approvalPolicy`, `sandbox`, `config`, `developerInstructions`… (`permissions`, `historyMode` etc. are experimental).
- Approvals (server → client): `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` → `accept | acceptForSession | decline | cancel`; also `item/permissions/requestApproval`, `item/tool/requestUserInput`; `serverRequest/resolved`.
- Policies: `AskForApproval` `untrusted | on-request | granular (experimental) | never`; `SandboxMode` `read-only | workspace-write | danger-full-access`.
- Types: `codex app-server generate-ts|generate-json-schema` (experimental; output matches binary version).
- **Stability:** WS transport "experimental and unsupported"; many methods gated behind `experimentalApi`. No semver. `thread/rollback` removed (use `thread/revert` or fork); `thread/compacted` deprecated.

## Auth
- API key, ChatGPT browser login, device code via `account/login/start`. CLI owns `$CODEX_HOME/auth.json` (or keyring).
- "App-server authentication has never been permitted for commercial or hosted services." Local/OSS apps "can continue using it"; SIWC recommended.
- SIWC (Sign in with ChatGPT): documented for OSS/local apps; paid/hosted → interest form. Preview limits: no hosted tools, no `tool_search`, token refresh = restart + `thread/resume`.

## Local models
- Built-in `ollama` (:11434, `gpt-oss:20b`) and `lmstudio` (:1234, `openai/gpt-oss-20b`). `--oss`, `--local-provider`, or `modelProvider` per thread.
- **Responses API only.** `wire_api="chat"` and `ollama-chat` removed. Ollama ≥0.13.4.

## t3code's integration
- Generates Effect Schema from pinned upstream schema; hand-patches closed enums to open strings (closed enum drift "leaves the turn running").
- Spawns `codex app-server`, `experimentalApi:true`; uses user's `codex` or a managed sha256-checked download (167–197 MiB per platform); never bundles.
- Auth via short-lived app-server `account/login/*`.

## Takeaways
- app-server over stdio only. Minimal surface: `initialize`, `thread/start|resume|list`, `turn/start|interrupt`, 2 approval requests, `item/*`, `turn/completed`, `account/read|login/start`.
- Keep `experimentalApi` off if possible.
- Pin one Codex version range per app release; version-check from `userAgent`; fixture contract tests per bump.
- Decode leniently: open enums, ignore unknown fields/methods.
- Use `codex` on PATH; optional managed download later.
- Rollback = `thread/revert` or fork; else mark unsupported.
- Local models via `modelProvider: "ollama" | "lmstudio"` costs zero extra code.
- Stay local/OSS-framed for ChatGPT login; SIWC later.
