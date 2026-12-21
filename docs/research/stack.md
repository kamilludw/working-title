# Stack: Electron + TS + Effect

As of 2026-12-21.

## Effect
- **v4 is stable; use it.** `effect@4.2.1` latest (2026-12-06); 4.0 LTS (bug fixes to Sep 2029 or +1 y after 5.0). 3.22.6 on `prev`. [release post](https://effect.website/blog/releases/effect/40)
- v4 merged `platform`, `rpc`, `sql`, `ai`, `cli`, `process`, `reactivity` into `effect/<subpath>`. **Don't install** v3-era `@effect/platform@0.97`, `@effect/rpc`, `@effect/sql`, `@effect/ai@0.37`, `@effect/cli`.
- Still separate (lockstep 4.2.1): `@effect/platform-node`, `@effect/sql-sqlite-node`, `@effect/ai-*`, `@effect/atom-react`, `@effect/vitest`.
- Requires TS ≥5.9, Node ≥22.19, `strict` (not in release post or npm `engines`; unverified).
- **Unstable tags** (minor can break): `RpcServer`, `SqlClient`, `LanguageModel`, `ChildProcess`, `Atom`, and every non-`effect` package. Pin exactly.
- RPC transports: WS, HTTP, socket, stdio, worker. **No Electron IPC/MessagePort protocol** → custom `Protocol` needed.
- `ChildProcess` + `Scope`: closing scope kills process (`killSignal`, `forceKillAfter`).

## Versions
| Package | Version |
|---|---|
| electron | 45.8.2 (Chromium 156, Node 24.24) |
| electron-vite / vite | 6.0.0 / 8.4.5 |
| electron-builder / electron-updater | 26.18.0 / 6.8.11 |
| typescript / @effect/tsgo | 7.1.2 / 0.79.0 |
| react / tailwindcss | 19.3.1 / 4.3.5 |
| node-pty | 1.1.0 (beta 1.2.0-beta.19) |
| @xterm/xterm | 6.0.0 |
| @pierre/diffs | 1.7.3 (Apache-2.0) |
| @electron/fuses | 2.1.3 |

## Process / IPC options
| Option | Pros | Cons |
|---|---|---|
| A. Loopback WS + Effect RPC (t3code) | built-in protocol; browser client free | open port; needs token + Origin check |
| B. `utilityProcess` + MessagePort + custom Protocol | no port, no network surface; `runAsNode` fuse can stay off | ~150 LoC protocol (estimate); desktop only |
| C. `ipcMain.handle` + Schema | simplest | poor for streams; all via main |
- `utilityProcess.fork`: after `ready`; parent posts `MessagePortMain`; stdin must be `ignore`; `kill()` = SIGTERM.
- **Unverified:** `node:sqlite` and node-pty inside `utilityProcess`. Spike first; fallback `ELECTRON_RUN_AS_NODE` child (t3code, needs `runAsNode` fuse on).

## Security baseline
- Defaults: `contextIsolation`, `sandbox`, no `nodeIntegration`. Add CSP, sender validation, `protocol.handle` (no `file://`), fuses.
- Electron 45: sandboxed preloads lose `events`, `timers`, `url`, `Buffer`, `setImmediate`. Keep preload tiny.

## Storage
- `node:sqlite` via `@effect/sql-sqlite-node` (no native build; includes `SqliteMigrator`). RC since Node 25.7; Electron 45 has Node 24.24 (lower tier). Works under t3code's RAN mode.
- better-sqlite3 13.2: prebuilds, but no Effect v4 driver. libsql: YAGNI.

## Native / tooling
- node-pty 1.1.0: prebuilds macOS + Windows only; **Linux builds from source**; asar-unpack (unverified, standard).
- electron-vite 6 + electron-builder (Forge+Vite still experimental).
- Notarise via `APPLE_API_KEY*`; keep `allow-jit` in custom entitlements. Windows signing not researched.
- Auto-update needs signed mac build; private repo → public releases repo or S3, never a baked token.

## Renderer
- React 19 + `@effect/atom-react` (skip zustand) + Tailwind 4 + `@pierre/diffs` + xterm 6 (fit, webgl).

## References
- [AdiRishi/electron-effect-starter](https://github.com/AdiRishi/electron-effect-starter): Effect 4.2.1 + Electron 45 + TS 7; 2★, reference only.
- [electron-effect-rpc](https://github.com/joaoeira/electron-effect-rpc) 1.0.1: unvetted.

## Takeaways
- Effect 4.2.x pinned exactly, all `@effect/*` in lockstep.
- Backend in `utilityProcess` if spike passes; otherwise RAN child.
- pnpm monorepo, electron-vite + electron-builder.
- `node:sqlite` + WAL + migrator; plain tables.
- First spike: `utilityProcess` × `node:sqlite` × node-pty × MessagePort RPC.
