# Spike (throwaway)
Results: `docs/research/spike.md` on `main`. Needs Node ≥24, macOS.

- `npm install`
- `npm run electron`: `node:sqlite`, Effect SQL and node-pty inside a `utilityProcess`.
- `npm run codex-wire`: Codex 0.179 against a fake local model API and an isolated `CODEX_HOME`. No account used. `CODEX_BIN=` tests another build.
- `CLAUDE_BIN=… CODEX_BIN=… npm run context`: live, uses your signed-in CLIs (8 short turns).

Fixtures go in `.run/`; your `~/.agents` and `~/.codex/config.toml` are not written.
