# t3code

As of 2026-12-21. Source read only, never run. Repo: https://github.com/pingdotgg/t3code (MIT code; `TRADEMARK.md` reserves T3 marks).

## Snapshot
| | Mar 2026 (v0.0.10) | Dec 2026 (v0.1.17, 2026-12-19) |
|---|---|---|
| Layout | 4 apps + 2 packages | 7 apps + 35 packages |
| TS/TSX lines | ~95k | ~2.5M incl. tests + generated (~760k excl.) |
| Providers | Codex only | Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx + generic ACP |
| Electron | 40.6.0 | 44.12.2 (npm latest 45.8.2) |
| Effect | pre-release v4 (`pkg.pr.new`) | 4.2.0 catalog (latest 4.2.1) |

- 107.2k★, created 2026-02-08. Nightlies several times a day.
- `AGENTS.md`: "minimal GUI for coding agents". In practice not minimal (opinion).

## Architecture
- **Local Node server + web client, wrapped by Electron.** Main spawns `process.execPath` with `ELECTRON_RUN_AS_NODE=1`, bootstrap over fd 3; restart backoff `min(500·2^n, 10s)`. Not `utilityProcess`.
- Preload `desktopBridge`: `getWsUrl`, `pickFolder`, `confirm`, `setTheme`, `openExternal`. Domain traffic over WebSocket, not IPC.
- Why: one server serves desktop, browser (`npx t3`), mobile, remote.
- Data: `~/.t3/userdata/statev2.sqlite`.

## Effect usage
- RPC: early hand-rolled `ws` (~28 methods) → now Effect RPC, **281 `Rpc.make`** in `packages/contracts/src/rpc.ts` (3,061 lines); server `ws.ts` 5,283 lines.
- SQL: Effect `SqlClient` over own `node:sqlite` wrapper; 191 numbered migrations + 11 V2.
- Codex: `effect-codex-app-server` (private workspace pkg) generates Effect Schema from the app-server protocol (~61–62k generated lines).
- Conventions worth copying (`docs/internals/02_effect-services.md`): one `Context.Service` per module → `make` → `layer`; thin transport handlers; `Effect.fn("Svc.op")` spans; `Schema.TaggedError`; `ManagedRuntime` only at edges.
- Pain (opinion): custom oxlint plugin + `effect-tsgo`, 281 RPCs, life spent on pre-release Effect.

## Provider adapter
- Early contract (126 lines): `startSession`, `sendTurn`, `interruptTurn`, `respondToRequest`, `respondToUserInput`, `stopSession`, `readThread`, `rollbackThread(n)`, `streamEvents`. Events follow Codex thread → turn → item.
- Now: `ProviderAdapter.ts` 1,127 lines, snapshot events (`*.updated`, `turn.terminal`) + unpersisted deltas.
- Adapter sizes: `ClaudeAdapter.ts` 18,345 lines; `CodexAdapter.ts` 11,405.
- Codex rollback: `thread/rollback` removed upstream → t3code forks at `lastTurnId`.
- Claude: Agent SDK `^0.3.321`; sign-in runs unmodified `claude auth login` and forwards only the one-time code.
- Non-first-party agents: strict ACP, no vendor workarounds in the shared adapter.
- Local models: **none native**. FAQ: "T3 Code focuses on frontier coding agents". Reached indirectly via OpenCode/Pi/ACP or `ANTHROPIC_BASE_URL`; Ollama only for thread titles. Issue #1720 closed.

## Persistence, git, UI
- Event-sourced Orchestrator V2: events + projections + receipts + outbox in one transaction (outbox details unverified). V1→V2 migration dropped history.
- #26591: base64 images in event + projection rows = 1.4 GB in a week. **Keep blobs out of rows.**
- Checkpoints: temp `GIT_INDEX_FILE` → `write-tree` → `commit-tree` → `update-ref refs/t3/...`. Revert refused if provider cannot roll back.
- Worktree per thread; 8 forge packages.
- Terminal: `node-pty` `^1.2.0-beta.15` server-side; renderer now libghostty WASM (was xterm).
- Approvals: Supervised / Auto-accept edits / Auto / Full access. **Default is Full access.**
- Native deps: node-pty, koffi, ffi-rs, onnxruntime-node, sharp, playwright-core.

## Lessons from issues
- #695 slower than native Codex (20+ min vs ~3m24s).
- #26227 checkpoint capture hits 30 s git timeout on large repos.
- #6097 second backend on same DB; #10774 heap exhaustion on startup cleanup; #27443 empty thread view race.
- #51265 reads `.credentials.json` and spoofs `claude-cli` UA (`claudeResetCredits.ts`). Avoid.

## Takeaways
- Copy: service conventions, schema-generated Codex client approach (MIT, credit), hidden-ref checkpoints, fork-as-rollback, "refuse revert if provider can't roll back".
- Drop: mobile/web/remote, event sourcing + outbox, 281-RPC surface, forges, Ghostty, custom lint stack.
- One writer, small wire, blobs on disk.
- Default permission mode should not be Full access.
