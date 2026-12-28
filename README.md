# antigravity-codex-subagent

[![CI](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-20%2B-339933)](package.json)

An **Antigravity Plugin & zero-dependency MCP bridge** over the official `codex app-server --stdio` JSON-RPC protocol. It lets any Antigravity model (Gemini Neon, Carbon, Helium, Claude — *without* switching to built-in Orchestrator mode) delegate subagent tasks and code reviews to **third-party models on any OpenAI-compatible provider**.

## Why this exists

Most Codex MCP bridges only work with official Codex login and single-shot `codex exec` calls. `antigravity-codex-subagent` targets developers who want to bring **any OpenAI-compatible provider** (official APIs or third-party endpoints supporting `responses` or `chat` wire formats) into Antigravity while keeping their native Antigravity models intact.

| Capability | Typical `codex exec` / login-only bridges | `antigravity-codex-subagent` |
| --- | --- | --- |
| Third-party OpenAI-compatible providers (`responses` / `chat`) | Official login only or manual `config.toml` edits | Per-provider profiles (`providers.json`), switch in one field |
| Transport | Spawns `codex exec` per call (no multi-turn) | Persistent official `codex app-server --stdio` with `thread_id` |
| Key rotation & fallback | Fails immediately on 429 / 503 | Automatic 429 key rotation & 503/timeout fallback with explicit `[Routing Notice]` |
| Reasoning effort | Manual flag every call | Role-based (`fixer` / `verify` / `reviewer` / `architect`) |
| Token & cache visibility | None | JSONL cost ledger + `< 55%` cache-hit warning |
| Antigravity Orchestration | Manual prompting | Always-on plugin rule (`rules/AGENTS.md`) + `codex-orchestrator` skill |
| Runtime dependencies | Often heavy SDKs | **Zero** (pure Node.js 20+ stdlib) |

> **Protocol & Terms Notice:** This bridge communicates strictly through the official `codex app-server --stdio` binary installed on your machine. It does **not** spoof `User-Agent` headers or bypass provider restrictions. You are responsible for managing your own API keys and complying with the terms of service of any provider you configure.

## 30-Second Install

### Prerequisites
- **Node.js 20+**
- **OpenAI Codex CLI** installed (`codex --version`)

### 1. Install as an Antigravity Plugin (Recommended)

Clone directly into your Antigravity plugins folder (`${PLUGIN_ROOT}` in [mcp_config.json](mcp_config.json) resolves automatically — no `npm install` or path editing required):

```sh
# macOS / Linux
git clone https://github.com/theaug1308/antigravity-codex-subagent.git ~/.gemini/config/plugins/antigravity-codex-subagent
```

```powershell
# Windows (PowerShell)
git clone https://github.com/theaug1308/antigravity-codex-subagent.git "$HOME\.gemini\config\plugins\antigravity-codex-subagent"
```

### 2. Configure Provider Profiles (Optional)

If you skip `providers.json`, the bridge uses your existing `~/.codex/config.toml`. To enable multi-provider profiles, key rotation, and fallback:

1. Copy [providers.example.json](providers.example.json) to `providers.json` in the plugin folder (or point `CODEX_PROVIDERS_FILE` to it).
2. Set your API keys **only as environment variables** (hardcoded keys in `providers.json` are rejected at startup and never written to logs or files):

```json
{
  "defaultProvider": "openai-responses",
  "fallbackOrder": ["openai-responses", "deepseek", "openrouter-claude"],
  "providers": {
    "openai-responses": {
      "name": "Primary Responses Provider",
      "baseUrl": "https://api.example.com/v1",
      "wireApi": "responses",
      "model": "gpt-5-codex",
      "keyEnv": ["PRIMARY_API_KEY_1", "PRIMARY_API_KEY_2"]
    },
    "deepseek": {
      "name": "DeepSeek",
      "baseUrl": "https://api.deepseek.com/v1",
      "wireApi": "chat",
      "model": "deepseek-chat",
      "keyEnv": "DEEPSEEK_API_KEY"
    },
    "openrouter-claude": {
      "name": "OpenRouter (Claude)",
      "baseUrl": "https://openrouter.ai/api/v1",
      "wireApi": "chat",
      "model": "anthropic/claude-sonnet-4",
      "keyEnv": "OPENROUTER_API_KEY"
    }
  }
}
```

Switching your active provider is a single-field change (`"defaultProvider"` or `CODEX_PROVIDER=deepseek`).

- **429 rate-limit rotation:** If `PRIMARY_API_KEY_1` returns `429`, the router automatically rotates to `PRIMARY_API_KEY_2` and prints a visible `[Routing Notice]`.
- **503 / timeout fallback:** If the primary provider returns `503` or times out, the router falls back down `fallbackOrder` and announces the exact provider and model switched to—never silently. Ambiguous timeouts on `workspace-write` turns are **not** replayed automatically to avoid duplicate edits.
- **Review mode (`reviewMode`):** `codex_review` defaults to `"native"` (official `review/start`). If your provider restricts or does not support `review/start`, set `"reviewMode": "diff"` in that provider profile, set `CODEX_REVIEW_MODE=diff`, or pass `mode: "diff"` to `codex_review` to send `git diff`/`git show` directly via `turn/start`.

### Standalone MCP Configuration (Non-Plugin Hosts)

```json
{
  "mcpServers": {
    "codex-subagent": {
      "command": "node",
      "args": ["/absolute/path/to/antigravity-codex-subagent/src/server.mjs"],
      "env": {
        "CODEX_BIN": "codex",
        "CODEX_PROVIDERS_FILE": "/absolute/path/to/providers.json"
      }
    }
  }
}
```

## Role-Based Effort & Cost Ledger

The primary Antigravity model only needs to specify a `role` on `codex_exec`:

| Role | Effort | Best For |
| --- | --- | --- |
| `fixer` | `medium` | Focused bug fixes, small refactors, unit tests |
| `verify` | `high` | Root-cause verification, edge-case checks |
| `reviewer` | `xhigh` | Adversarial diff review (`codex_review` default) |
| `architect` | `max` | Hard architecture trade-offs, multi-module debugging |

Every completed turn appends a secret-free JSONL entry (timestamp, provider, model, role, effort, cached/uncached input tokens, output tokens, cache hit rate) to `CODEX_LEDGER_FILE` (default: `${PLUGIN_DATA}/cost-ledger.jsonl` or `~/.gemini/antigravity/codex-cost-ledger.jsonl`).

- Whenever `cachedInputTokens / inputTokens < 55%`, the response includes an explicit `[Cache Warning]`.
- Call `codex_ledger` anytime to inspect aggregate usage and recent runs.

## Demo: Gemini Orchestrating a Subagent Bug Fix

With the plugin enabled, simply select **Gemini Neon** (or any model) in Antigravity and ask:

> **User:** *"Users get an unhandled TypeError in `src/auth.js` when the JWT header is missing. Fix it and review the diff."*

1. **Gemini (Lead)** inspects `src/auth.js` and delegates the patch to a `fixer` subagent:
   ```json
   {
     "tool": "codex_exec",
     "arguments": {
       "role": "fixer",
       "sandbox": "workspace-write",
       "cwd": "/repo/app",
       "prompt": "Guard missing Authorization header in parseBearerToken (src/auth.js) so it returns null instead of throwing, and add a unit test in test/auth.test.js."
     }
   }
   ```
2. **Subagent** patches the file and returns:
   ```text
   [thread_id: 01a2bbbb-1ca3-71d1-94d5-2cdf28182502]

   Added null guard in parseBearerToken and regression test in test/auth.test.js.

   [Usage] provider=DeepSeek model=deepseek-chat role=fixer effort=medium input=8420 (cached=5600, uncached=2820, cache_hit=66.5%) output=194
   ```
3. **Gemini (Lead)** runs `npm test` locally, then calls `codex_review({ cwd: "/repo/app", uncommitted: true })` (`reviewer` / `xhigh`) to check for edge cases before reporting the verified fix.

## Tests & Verification

```sh
npm test
```

All tests run locally and in GitHub Actions (Windows, macOS, Linux on Node 20 & 22) using mock `codex app-server` scripts—no real API keys required.

## License

[MIT](LICENSE)
