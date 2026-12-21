# Local models and ACP

As of 2026-12-21. F = sourced fact, O = opinion.

## Agent Client Protocol (ACP)
- JSON-RPC 2.0 over stdio; remote transport WIP. https://agentclientprotocol.com
- v1 stable, still gaining features (resume, usage, cancellation, elicitation, subagents, auth status… through 2026-12-15).
- v2 **Preview since 2026-11-20**, not frozen, no stable date.
- TS SDK `@agentclientprotocol/sdk` 2.15.0 (Apache-2.0); v2 at `/experimental/v2`, router picks per connection.
- Registry: 46 agents (claude-acp 0.118.1, codex-acp 2.16.1, gemini, opencode 2.6.6, goose, qwen-code, pi-acp…).
- Official adapters:
  - `@agentclientprotocol/claude-agent-acp` 0.118.1, pins SDK 0.3.347. npm + repo: Apache-2.0; ACP registry lists "proprietary". Avoid unscoped `claude-agent-acp` (third-party fork).
  - `@agentclientprotocol/codex-acp` 2.16.1, drives app-server, `MODEL_PROVIDER`, `providers/set`.
- `providers/set` RFD still Draft but implemented by both. Claude adapter narrows to gateway models; setup fails if none match.
- Richer features sit in JetBrains "AIR" `_meta` extensions.
- O: ACP-only is viable for v1 but costs features, an extra process hop and adapter lag.

## Runtimes
| Runtime | OpenAI Chat | Responses (Codex) | Anthropic `/v1/messages` (Claude Code) | Notes |
|---|---|---|---|---|
| Ollama 0.40.25 | yes | yes, stateless | yes (no `count_tokens`, `tool_choice`, caching) | default ctx 4k/32k/256k by VRAM; agents need ≥64k (`OLLAMA_CONTEXT_LENGTH`) |
| LM Studio | yes | yes | yes (since 0.4.1) | tool-call regression report unverified |
| llama.cpp `llama-server` | yes | yes | yes | Codex compatibility unverified (compliance PRs open) |
| vLLM 0.35.0 | yes | yes | yes | official Claude Code guide |
| MLX `mlx_lm.server` 0.32.2 | yes | no | experimental `server_v2` | not for production |

## Ways to run an agent loop locally
| Option | How | Status |
|---|---|---|
| A. Claude Code | `ANTHROPIC_BASE_URL=http://localhost:11434` / `ollama launch claude` | works; Anthropic: routing to non-Claude models **unsupported** |
| B. Codex | `--oss` / `modelProvider` / `model_providers` with `wire_api="responses"` | works with Ollama, LM Studio |
| C. OpenCode v2 | `opencode acp` / `opencode serve`; `@opencode/cli` 2.6.6 (MIT) | auto-discovers Ollama, LM Studio, vLLM |
| D. Own loop | `effect/ai` `Chat` + `maxSteps` + `@effect/ai-openai-compat` (unstable); or Vercel `ai` 7.1.16 `ToolLoopAgent` | months of work (tools, diffs, permissions, compaction) |

## Models (vendor-reported)
| Model | Licence | Q4 size | Fit |
|---|---|---|---|
| Qwen3.8-27B (2026-08) | Apache-2.0 | 16.6 GB | 24 GB GPU / 32 GB Mac; SWE-bench Pro 61.7 (Claude Code harness) |
| Qwen4-35B-A3B (2026-12) | Apache-2.0 | 35.2 GB | 48–64 GB Mac; beats 3.8-27B on Qwen's chart; Ollama support unverified |
| gpt-oss-20b/120b | Apache-2.0 | — | Codex `--oss` default |
| GLM-5.3-Flash, DeepSeek-V4.1-Flash, Kimi-K3.1-Pro | MIT / MIT / custom | — | 200 GB+ or cloud |
- <16 GB: unreliable for agentic tool use (O). Benchmarks across harnesses/versions not comparable.

## Takeaways
- Local = runtime detection (probe `:11434`, `:1234`, `:8000` `/v1/models`) + config injection into an existing harness. No own loop in v1.
- Cheapest first step: Codex driver with `modelProvider: ollama|lmstudio`.
- Next: generic ACP driver (OpenCode v2) for runtimes or users wanting non-Codex harness.
- Claude Code → local: offer only as "unsupported by Anthropic" experiment.
- Warn when context < 64k.
- Default model suggestion by RAM: Qwen3.8-27B (24–32 GB), Qwen4-35B-A3B (48 GB+).
