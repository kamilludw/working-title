# Architecture (proposed)

Minimal by construction: one backend writer, small typed wire, thin per-provider drivers, no event sourcing.

## Process model
```mermaid
flowchart LR
  R[Renderer<br/>React + atom-react] -- MessagePort<br/>Effect RPC --> B
  M[Main<br/>windows, menus, updater,<br/>safeStorage, dialogs] -- forks + hands port --> B
  R -. tiny preload bridge .- M
  subgraph B[Backend utilityProcess]
    S[Thread service] --> DB[(SQLite<br/>node:sqlite)]
    S --> G[Git: worktrees,<br/>checkpoints]
    S --> P[PTY: node-pty]
    S --> D{ProviderDriver}
  end
  D -- stdio JSON-RPC --> CX[codex app-server]
  D -- Agent SDK query --> CL[claude binary]
  D -- stdio ACP v1 --> AC[ACP agent<br/>e.g. opencode acp]
  CX -. modelProvider .-> LM[Ollama / LM Studio]
  AC -. local discovery .-> LM
```

| Process | Owns | Why |
|---|---|---|
| Main | windows, menus, updater, `safeStorage`, native dialogs | thin; crash-free; no native modules on startup path |
| Renderer | UI only, sandboxed, CSP | standard Electron security baseline |
| Backend (`utilityProcess`) | threads, SQLite, git, PTYs, driver lifecycles | single writer; crash isolated from UI; no open port; `runAsNode` fuse stays off |
| Agent processes | `codex app-server`, `claude`, ACP agents | spawned per workspace/thread, owned by an Effect `Scope` |

Fallback if the spike fails (`node:sqlite`/node-pty in `utilityProcess` is unverified): `ELECTRON_RUN_AS_NODE` child as t3code does, with the same RPC group carried over stdio/IPC instead of MessagePort.

## Provider abstraction
Normalised session/turn/item model (Codex-shaped; Claude and ACP map onto it). Capabilities gate UI. Sketch only: v4 Schema names to verify while building.

```ts
import { Schema } from "effect"

export const ThreadId = Schema.String.pipe(Schema.brand("ThreadId"))
export const TurnId = Schema.String.pipe(Schema.brand("TurnId"))
export const ItemId = Schema.String.pipe(Schema.brand("ItemId"))
export const RequestId = Schema.String.pipe(Schema.brand("RequestId"))

export const ProviderKind = Schema.Literals(["claude", "codex", "acp"])

export const Capabilities = Schema.Struct({
  rollback: Schema.Boolean,   // codex: revert/fork; claude: resumeSessionAt/forkSession
  steer: Schema.Boolean,
  modelSwitch: Schema.Boolean,
  permissionModes: Schema.Array(Schema.Literals(["ask", "acceptEdits", "plan", "auto", "full"])),
})

export const SessionState = Schema.Union([
  Schema.TaggedStruct("Starting", {}),
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Running", { turnId: TurnId }),
  Schema.TaggedStruct("AwaitingApproval", { turnId: TurnId, requestId: RequestId }),
  Schema.TaggedStruct("Failed", { reason: Schema.String }),
  Schema.TaggedStruct("Stopped", {}),
])

export const ItemKind = Schema.Literals(["message", "reasoning", "command", "fileChange", "tool", "plan"])

export const ApprovalRequest = Schema.Struct({
  requestId: RequestId,
  kind: Schema.Literals(["command", "fileChange", "permission", "userInput"]),
  summary: Schema.String,
  options: Schema.Array(Schema.Literals(["accept", "acceptForSession", "decline", "cancel"])),
})

export const ProviderEvent = Schema.Union([
  Schema.TaggedStruct("SessionState", { state: SessionState }),
  Schema.TaggedStruct("TurnStarted", { turnId: TurnId }),
  Schema.TaggedStruct("TurnEnded", {
    turnId: TurnId,
    outcome: Schema.Literals(["completed", "failed", "interrupted"]),
  }),
  Schema.TaggedStruct("ItemStarted", { itemId: ItemId, kind: ItemKind }),
  Schema.TaggedStruct("ItemDelta", { itemId: ItemId, text: Schema.String }),
  Schema.TaggedStruct("ItemCompleted", { itemId: ItemId, payload: Schema.Unknown }),
  Schema.TaggedStruct("ApprovalRequested", { request: ApprovalRequest }),
  Schema.TaggedStruct("ApprovalResolved", { requestId: RequestId }),
  Schema.TaggedStruct("Usage", {
    inputTokens: Schema.Number,
    outputTokens: Schema.Number,
    costUsd: Schema.optional(Schema.Number), // estimate; absent for subscription/local
  }),
])
```

```ts
// Driver contract: one per provider, implemented as an Effect service.
export interface ProviderDriver {
  readonly kind: ProviderKind
  readonly capabilities: Effect.Effect<Capabilities>
  readonly start: (cfg: SessionConfig) => Effect.Effect<Session, ProviderError, Scope.Scope>
}
export interface Session {
  readonly events: Stream.Stream<ProviderEvent, ProviderError>
  readonly sendTurn: (input: TurnInput) => Effect.Effect<TurnId, ProviderError>
  readonly interrupt: Effect.Effect<void, ProviderError>
  readonly respond: (id: RequestId, decision: Decision) => Effect.Effect<void, ProviderError>
  readonly rollbackTo: (turn: TurnId) => Effect.Effect<void, ProviderError | Unsupported>
}
```
- Session lifetime = `Scope`: closing it interrupts, then kills (`forceKillAfter`).
- Drivers: Codex (app-server, generated + leniently-decoded schemas), Claude (Agent SDK `query()` streaming input, `canUseTool` → `Deferred`), ACP v1 (`@agentclientprotocol/sdk`). Local models ride Codex (`modelProvider`) or ACP.
- Each driver decodes provider payloads at its edge; core sees only `ProviderEvent`.

## IPC
- Contracts package: one Effect `RpcGroup`, target **≤30 methods** (t3code: 281). Streams for thread events and PTY output.
- Custom Effect RPC `Protocol` over `MessagePort` (~150 LoC estimate; no built-in).
- Preload exposes only: port handshake, `pickFolder`, `openExternal`, theme.
- Why: typed end to end, streaming, no port/token/Origin handling.

## Persistence
- `node:sqlite` via `@effect/sql-sqlite-node`, WAL, `SqliteMigrator`.
- Tables: `projects`, `threads` (provider, provider session/thread id, worktree, status), `turns`, `items` (rendered transcript cache), `settings`.
- Blobs (images, large outputs) as files under app data, referenced by path.
- Provider remains source of truth for conversation history; we store a resumable id + display cache.
- Why: plain CRUD is enough for one writer; event sourcing cost t3code a migration that dropped history.

## Worktrees and checkpoints
- Worktree per thread, default on: branch from fresh `origin/<base>`, copy `.worktreeinclude` files, optional setup script, remove on archive.
- Checkpoint per turn: temp `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `update-ref refs/<app>/<thread>/<turn>`. Async, bounded timeout, cancellable.
- Undo = restore files from ref **and** provider rollback; refuse if provider lacks `rollback`.
- Diffs: per turn (ref↔ref) and cumulative (base↔worktree), `@pierre/diffs`.

## Permissions and approvals
- App modes mapped to provider-native modes; expose only what the provider enforces.
- Default **ask** (never full access). Full access behind an explicit per-project setting.
- Approval flow: driver emits `ApprovalRequested` → thread state `AwaitingApproval` → UI decision → `respond`. Every request resolves (cancel on scope close) so nothing hangs.
- Workspace trust gate before first run in a folder (Claude project hooks/MCP load without prompt; untrusted → `settingSources: []`).
- Credentials: API keys in `safeStorage`, passed via child env; subscription logins via the vendor CLI's own flow in a pty. Never read vendor credential files.

## Agent lifecycle and cancellation
- Spawn via Effect `ChildProcess` in the session `Scope`; own process group (`detached`) so close kills the tree (agents spawn shells, MCP servers, dev servers).
- Stop button = `interrupt` (Codex `turn/interrupt`, Claude `interrupt()`, ACP `session/cancel`), then SIGTERM, then SIGKILL after timeout.
- PID file per agent; sweep orphans on startup (backend crash, force quit).
- Concurrency cap per provider (memory: ~230–260 MB per Claude process).

## Security of running agents
- Agents run as the user: approvals are UX, not a boundary. Claude Bash sandbox (Seatbelt/bubblewrap, opt-in) is "not a security boundary" per Anthropic; Codex `workspace-write` sandbox is OS-enforced but still user-level.
- Real isolation (container/VM) is a non-goal for v1; say so in README.
- Child env: allowlist, not `process.env` wholesale; never pass other providers' keys.
- Untrusted repo → trust gate (above); Codex `exec` already disables project config in untrusted dirs, app-server equivalent unverified.

## MCP
- v1: no MCP UI. Each harness loads its own MCP config (Claude `settingSources`, Codex `config.toml`, ACP `mcpServers`). Show which servers loaded (Claude `system/init`), nothing more.
- Later: one app-level MCP list injected per provider.

## Cost and usage
- Claude: `result.total_cost_usd` / `modelUsage` are client-side estimates and running totals: read latest, don't sum; `maxBudgetUsd` for caps.
- Codex: `thread/tokenUsage/updated` tokens only; no $ (subscription or unknown price).
- Local: $0. Subscription: label "plan usage", never $.

## Cross-platform
- macOS first. GUI-launched apps don't inherit shell `PATH`: resolve login-shell env once at startup to find `claude`/`codex`/`ollama`.
- Windows: `.cmd` shims, ConPTY, path quoting, Claude sandbox needs WSL2. Linux: node-pty source build. Both unverified, post-v1.

## Testing
- Core pure → unit tests with `@effect/vitest`.
- Drivers: recorded JSONL fixtures per pinned provider version, replayed through a fake child process; re-record on bump.
- Fake `ProviderDriver` for UI and thread-service tests.
- One smoke E2E (Playwright `_electron`) launching app + fake driver; real-provider runs manual.

## Error handling (Effect)
- `Schema.TaggedError` per domain: `ProviderUnavailable`, `ProviderProtocolError`, `AuthRequired`, `GitError`, `Unsupported`, `PersistenceError`.
- Parse at the edge (driver decode, RPC decode); core trusts types.
- Supervision: driver fibres forked in session `Scope`; crash → `Failed` state + user retry, with capped exponential backoff for app-server restarts.
- Timeouts on every external call (git, binary detection, handshake).
- `ManagedRuntime` only in backend entry and renderer root.
- Services: `Context.Service` → `make` → `layer`; `Effect.fn("Svc.op")` spans.

## Rejected alternatives
| Alternative | Why not |
|---|---|
| Loopback WS server (t3code) | port + token + Origin auth for clients we won't build |
| `ipcMain.handle` only | weak for streams; all traffic through main |
| Backend in main process | native modules + crashes take down the UI |
| ACP-only providers | lagging adapters, extra hop, lost features; kept as one driver instead |
| Codex SDK / `exec --json` | no interactive approvals |
| Own agent loop | months of work; `effect/ai` unstable |
| Event sourcing + outbox | complexity and migrations; no replay need |
| better-sqlite3 | native addon, no Effect v4 driver |
| Electron Forge | Vite plugin experimental |
| zustand alongside atoms | two state systems |
| Bundling `claude` / `codex` binaries | 170–337 MB per platform; use user's install |
