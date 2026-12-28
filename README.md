# antigravity-codex-subagent

[![CI](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-20%2B-339933)](package.json)

An **Antigravity Plugin & zero-dependency MCP bridge** over the official `codex app-server --stdio` JSON-RPC protocol. It lets any Antigravity model (Gemini Neon, Carbon, Helium, Claude — *without* switching to built-in Orchestrator mode) delegate subagent tasks and code reviews to **third-party models on any OpenAI-compatible provider**.

<p align="center">
  <img src="assets/demo.gif" alt="Demo: Gemini orchestrating a fixer subagent, running npm test, and reviewing the diff with codex_review" width="900">
</p>

*Recorded output replay from a real bug-fix run against an OpenAI-compatible provider (personal paths and provider endpoint redacted).*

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

Below is a **real captured run** (personal paths redacted to `/repo/demo-auth-app`; run against an OpenAI-compatible provider via `codex app-server --stdio`):

> **User:** *"Fix the `TypeError` in `src/auth.js` when the Authorization header is missing, run tests, and review the diff."*

1. **Baseline `npm test` (reproduced by Lead):**
   ```text
   ✖ parseBearerToken returns null when header is missing (0.17ms)
     TypeError: Cannot read properties of undefined (reading 'trim')
         at parseBearerToken (/repo/demo-auth-app/src/auth.js:2:24)
   tests 3 | pass 2 | fail 1 | duration 56.4ms | exit code 1
   ```
2. **Gemini (Lead) delegates the patch to a `fixer` subagent (`effort: "medium"`):**
   ```json
   {
     "tool": "codex_exec",
     "arguments": {
       "role": "fixer",
       "sandbox": "workspace-write",
       "cwd": "/repo/demo-auth-app",
       "prompt": "Fix the bug in src/auth.js: parseBearerToken(header) throws TypeError when header is missing/null/non-string. Return null unless typeof header === \"string\". Edit only src/auth.js directly and report concisely what you changed."
     }
   }
   ```
   **Actual output (`1m06s`):**
   ```text
   Updated only `src/auth.js`. `parseBearerToken` now returns `null` before calling `.trim()` when `header` is missing, `null`, or any other non-string value.

   [Usage] provider=<openai-compatible> role=fixer effort=medium input=13482 (cached=3456, uncached=10026, cache_hit=25.6%) output=57
   [Cache Warning] Cache hit rate dropped to 25.6% (< 55%) — cached=3456, uncached=10026, output=57 (provider=<openai-compatible>, effort=medium).
   ```
3. **Gemini (Lead) inspects `git diff` and verifies `npm test`:**
   ```diff
   diff --git a/src/auth.js b/src/auth.js
   --- a/src/auth.js
   +++ b/src/auth.js
   @@ -1,4 +1,7 @@
    export function parseBearerToken(header) {
   +  if (typeof header !== "string") {
   +    return null;
   +  }
      const parts = header.trim().split(/\s+/);
   ```
   ```text
   tests 3 | pass 3 | fail 0 | duration 64.2ms | exit code 0
   ```
4. **Gemini (Lead) runs independent diff review via `codex_review` (`mode: "diff"`, `effort: "xhigh"`):**
   **Actual output (`16s`):**
   ```text
   No actionable findings in the supplied diff. The new guard returns `null` for non-string headers, preventing `.trim()` from throwing on missing or malformed input. String headers follow the existing parsing logic. [src/auth.js:2](/repo/demo-auth-app/src/auth.js:2)

   [Usage] provider=<openai-compatible> role=reviewer effort=xhigh input=12695 (cached=1305, uncached=11390, cache_hit=10.3%) output=546
   [Cache Warning] Cache hit rate dropped to 10.3% (< 55%) — cached=1305, uncached=11390, output=546 (provider=<openai-compatible>, effort=xhigh).
   ```

## Tests & Verification

```sh
npm test
```

All tests run locally and in GitHub Actions (Windows, macOS, Linux on Node 20 & 22) using mock `codex app-server` scripts—no real API keys required.

## License

[MIT](LICENSE)
