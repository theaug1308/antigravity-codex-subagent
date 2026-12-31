# antigravity-codex-subagent

Four tools. Zero dependencies. Rate-limit-aware Codex execution with model rotation, interactive TUI transport, thread controls, and transparent cache and cost tracking.

[![CI](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml/badge.svg)](https://github.com/theaug1308/antigravity-codex-subagent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/antigravity-codex-subagent.svg)](https://www.npmjs.com/package/antigravity-codex-subagent)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-20%2B-339933)](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/package.json)
[![On MCP Radar](https://mcp.liqiwa.com/badge.svg)](https://mcp.liqiwa.com/s/theaug1308--antigravity-codex-subagent.html)

<p align="center">
  <img src="https://raw.githubusercontent.com/theaug1308/antigravity-codex-subagent/main/assets/demo.gif" alt="Demo: Gemini orchestrating a fixer subagent, running npm test, and reviewing the diff with codex_review" width="900">
</p>

*Recorded output replay from a real bug-fix run against an OpenAI-compatible provider (checkout location and provider endpoint redacted).*

## Why this exists

Delegate tasks and reviews from your existing Antigravity model through the official `codex app-server --stdio` protocol. Use your Codex configuration or configure an OpenAI-compatible provider. Reuse `thread_id` across follow-ups and inspect token usage, cache hits, and estimated costs in the JSONL ledger.

Multi-key rotation provides **rate-limit-aware failover for authorized key pools**. Providers may enforce shared quotas across keys or projects. Routing changes surface as `[Routing Notice]` messages.

```mermaid
flowchart LR
    Lead["Lead Model"] --> Bridge["MCP Bridge (4 tools)"]
    Bridge --> Pool["Key Pool + Daily Model Rotation"]
    Pool -->|when fallback is needed| Fallback["Fallback Provider"]
    Pool -->|transport=app-server| Server["codex app-server --stdio"]
    Pool -->|transport=tui| Tui["codex interactive TUI (PTY)"]
    Fallback --> Server
    Server --> Ledger["JSONL Cost Ledger"]
    Tui --> Ledger
```

## Quick Start

### Prerequisites
- **Node.js 20+**
- **OpenAI Codex CLI** installed (`codex --version`) — including global npm installs (`npm install -g @openai/codex` `.cmd` shims on Windows)
- Verified with **codex-cli 0.180.0** on Node.js 24 (CI covers Node 20 & 22 on Ubuntu, macOS Intel, and Windows with mocks). Note that `codex app-server` is currently marked experimental upstream, so future Codex CLI updates may change protocol details.

### Option A: Install as an Antigravity Plugin (Recommended)

Clone directly into your Antigravity plugins folder (`${PLUGIN_ROOT}` in [mcp_config.json](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/mcp_config.json) resolves automatically — no `npm install` or path editing required). This gives you the full plugin experience: always-on orchestration rule, orchestrator skill, and the interactive **Codex Usage** panel.

```sh
# macOS / Linux
git clone https://github.com/theaug1308/antigravity-codex-subagent.git ~/.gemini/config/plugins/antigravity-codex-subagent
```

```powershell
# Windows (PowerShell)
git clone https://github.com/theaug1308/antigravity-codex-subagent.git "$HOME\.gemini\config\plugins\antigravity-codex-subagent"
```

### Option B: Install via npm (`npx`) for Any MCP Host

Run a quick offline check:

```sh
npx -y antigravity-codex-subagent --doctor
```

Add the server to your MCP host config:

```json
{
  "mcpServers": {
    "codex-subagent": {
      "command": "npx",
      "args": ["-y", "antigravity-codex-subagent"]
    }
  }
}
```

The Codex CLI prerequisite still applies. Listed on the official MCP Registry as [`io.github.theaug1308/antigravity-codex-subagent`](https://registry.modelcontextprotocol.io/v0/servers?search=antigravity-codex-subagent).

<details>
<summary>Running from a local clone without <code>npx</code></summary>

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

</details>

### Configure Provider Profiles (Optional)

If you skip `providers.json`, the bridge uses your existing `~/.codex/config.toml`. To enable multi-provider profiles, key rotation, optional pricing, and fallback:

1. Copy [providers.example.json](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/providers.example.json) to `providers.json` in `${PLUGIN_DATA}` or the plugin folder (`${PLUGIN_DATA}/providers.json` takes precedence over the plugin root), or point `CODEX_PROVIDERS_FILE` to it.
2. Set your API keys **only as environment variables** (hardcoded keys in `providers.json`, credentials in `baseUrl`, and raw keys in `keyEnv` are rejected at startup without echoing secrets to logs or `--doctor`). A single `keyEnv` variable can also hold comma-separated keys (`KEY_1,KEY_2`):

```json
{
  "defaultProvider": "openai-compatible",
  "fallbackOrder": ["openai-compatible", "deepseek", "openrouter"],
  "providers": {
    "openai-compatible": {
      "name": "Primary OpenAI-Compatible",
      "baseUrl": "https://api.example.com/v1",
      "wireApi": "responses",
      "transport": "app-server",
      "reviewMode": "native",
      "model": "gpt-5-codex",
      "fallbackModels": ["gpt-5-codex-fallback"],
      "keyEnv": ["PRIMARY_API_KEY_1", "PRIMARY_API_KEY_2"]
    },
    "deepseek": {
      "name": "DeepSeek Official",
      "baseUrl": "https://api.deepseek.com/v1",
      "wireApi": "chat",
      "model": "deepseek-chat",
      "keyEnv": "DEEPSEEK_API_KEY",
      "pricing": {
        "inputPer1M": 0.27,
        "cachedInputPer1M": 0.07,
        "outputPer1M": 1.1
      }
    },
    "openrouter": {
      "name": "OpenRouter",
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
- **Daily 404 model rotation (`fallbackModels`):** Set an optional ordered `fallbackModels` array on a provider profile. On a definite `404` model-not-supported error, the router switches to the next model on the same healthy key (retried once per model), remembers the unavailable model for the rest of the local day, retries the primary model first the next day, and records the actual model and rotation in `[Routing Notice]`, `[Usage]`, and the cost ledger. Explicit `model` overrides on a call are respected without rotating, and `workspace-write` turns that already produced file or command side effects are never replayed.
- **Interactive TUI transport (`transport: "tui"`):** Providers default to `"transport": "app-server"`. For endpoints that reject headless `app-server` / `exec` clients with `403` and only accept interactive Codex TUI sessions, set `"transport": "tui"` on that provider profile:

```json
{
  "providers": {
    "interactive-provider": {
      "name": "Interactive Provider",
      "baseUrl": "https://api.example.com/v1",
      "wireApi": "responses",
      "transport": "tui",
      "model": "primary-model",
      "fallbackModels": ["secondary-model"],
      "keyEnv": ["PROVIDER_KEY_1", "PROVIDER_KEY_2"]
    }
  }
}
```

  In `tui` mode, the bridge spawns the real interactive `codex` TUI inside a zero-dependency PTY (POSIX `python3` `pty` with `script` fallback; Windows built-in ConPTY via `powershell.exe` + Job Object), reads the final message and cumulative token usage from the Codex rollout file, supports `read-only` / `workspace-write`, per-role effort, 429 key rotation, 404 model rotation, and timeout cleanup, and surfaces real provider errors (`403`, `404`, `429`).
- **503 / timeout fallback:** If the primary provider returns `503`, times out, or has all keys in cooldown, the router falls back down `fallbackOrder` and announces the exact provider and model switched to—never silently. Ambiguous timeouts or mid-turn failures after file/command side effects on `workspace-write` turns are **not** replayed automatically to avoid duplicate edits.
- **Review mode (`reviewMode`):** On `app-server` providers, `codex_review` defaults to `"native"` (official `review/start`); set `"reviewMode": "diff"`, `CODEX_REVIEW_MODE=diff`, or `mode: "diff"` to send pre-collected `git diff`/`git show` via `turn/start`. On `tui` providers, omitting `mode` runs an agentic read-only TUI review (labelled `[Review Mode: agentic-tui]`), `mode: "diff"` sends a pre-collected diff (delivered safely via PTY stdin when exceeding OS `argv` limits), and explicit `mode: "native"` returns an explicit unsupported error. Non-Git directories fail fast for Git targets (`custom` prompt targets with `uncommitted: false` still work without Git).
- **Thread management (`codex_thread`):** Manage existing `app-server` threads without starting over:
  - `action: "compact"` — compact context in place (`thread/compact/start`) and report before/after context token counts when available.
  - `action: "fork"` — fork a persisted thread (started with `ephemeral: false`) into a new `thread_id` while leaving the original thread unchanged and usable.
  - `action: "steer"` — send an additional instruction (`turn/steer`) into an active turn without cancelling it (requires an MCP host that supports concurrent tool calls; returns an explicit unsupported error on `tui` transport).

### Using with 9Router or CC Switch

- **9Router:** In `providers.json`, set `"baseUrl": "http://localhost:20128/v1"`, `"wireApi": "chat"`, `"reviewMode": "diff"`, and `"keyEnv": "NINEROUTER_API_KEY"`. Set `"model"` to your configured model or combo name.
- **CC Switch:** Omit `providers.json` to automatically inherit the provider CC Switch writes to `~/.codex/config.toml`. For multi-key 429 cooldown and fallback, point `providers.json` directly at your OpenAI-compatible endpoints.

Both setups still require the `codex` CLI as the agent runtime. Models must support tool or function calling for `workspace-write` tasks.

## Role-Based Effort & Cost Ledger

The primary Antigravity model only needs to specify a `role` on `codex_exec`:

| Role | Effort | Best For |
| --- | --- | --- |
| `fixer` | `medium` | Focused bug fixes, small refactors, unit tests |
| `verify` | `high` | Root-cause verification, edge-case checks |
| `reviewer` | `xhigh` | Adversarial diff review (`codex_review` default) |
| `architect` | `max` | Hard architecture trade-offs, multi-module debugging |

Every completed winning turn appends a secret-free JSONL entry (timestamp, provider, model, role, effort, cached/uncached input tokens, output tokens, cache hit rate) to `CODEX_LEDGER_FILE` (default: `${PLUGIN_DATA}/cost-ledger.jsonl` or `~/.gemini/antigravity/codex-cost-ledger.jsonl`). Failed or timed-out attempts are not logged; ephemeral `codex_review` turns are always recorded as `baseline`.

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_BIN` | `codex` | Path or executable name for Codex CLI (supports `.cmd`/`.bat` shims on Windows). |
| `CODEX_PROVIDERS_FILE` | `${PLUGIN_DATA}/providers.json` or `<plugin>/providers.json` | Path to `providers.json`, or `off`/`none`/`false` to use `~/.codex/config.toml`. |
| `CODEX_PROVIDERS_JSON` | *(unset)* | Inline JSON provider config (takes precedence over `CODEX_PROVIDERS_FILE`). |
| `CODEX_PROVIDER` | `defaultProvider` | Override the default provider profile ID. |
| `CODEX_REVIEW_MODE` | provider `reviewMode` or `native` | Force `native` or `diff` transport for `codex_review`. |
| `CODEX_DEFAULT_SANDBOX` | `read-only` | Default sandbox for `codex_exec` (`read-only` or `workspace-write`). |
| `CODEX_DEFAULT_EFFORT` | *(role default)* | Fallback reasoning effort when neither `effort` nor `role` is specified. |
| `CODEX_DEFAULT_MODEL` | *(unset)* | Default model when `providers.json` is not configured (ignored when `providers.json` is active, where each provider profile requires its own `"model"`). |
| `CODEX_TIMEOUT_MS` | `180000` | Default turn timeout in milliseconds (`5000`–`600000`). |
| `CODEX_LEDGER_FILE` | `${PLUGIN_DATA}/cost-ledger.jsonl` or `~/.gemini/antigravity/codex-cost-ledger.jsonl` | Path to JSONL ledger, or `off`/`none`/`false` to disable. |
| `CODEX_ROTATION_STATE_FILE` | `${PLUGIN_DATA}/model-rotation.json` or `~/.gemini/antigravity/codex-model-rotation.json` | Daily 404 model-availability state read offline by `--doctor`, or `off`/`none`/`false` for in-memory only. |
| `CODEX_CACHE_WARN_THRESHOLD` | `0.55` | Cache-hit threshold (`0`–`1`) below which non-baseline turns emit `[Cache Warning]`. |
| `PLUGIN_DATA` | *(unset)* | Plugin data directory used for implicit `providers.json` and `cost-ledger.jsonl` lookup. |

## Features

### Per-key cooldown

A key that returns HTTP 429 enters cooldown. The router skips it automatically and uses capped exponential backoff with jitter (30s -> 60s -> 120s base delays). If all available keys are cooling down, the error gives the earliest retry ETA.

### Model-aware pricing

Provider profiles can set optional `pricing` rates per million tokens with `inputPer1M`, `cachedInputPer1M`, and `outputPer1M`. Rates in `pricing.models` override the provider defaults for a matching model. The ledger records token usage and an unknown cost for unpriced calls, reserving `$0` for priced calls with a zero total.

### Cache diagnostics

Set `CODEX_CACHE_WARN_THRESHOLD` to tune the cache-hit threshold (default `0.55`). The first observation on a thread is labeled `baseline`. Subsequent observations below the threshold surface a `[Cache Warning]`.

### Ledger and key-pool health

Call `codex_ledger` for aggregate usage, recent runs, and key-pool health. Pass `format: "json"` for machine-readable output.

### Interactive Usage Dashboard

<p align="center">
  <img src="https://raw.githubusercontent.com/theaug1308/antigravity-codex-subagent/main/assets/usage-dashboard.png" alt="Live Codex Subagent Usage dashboard rendered inside Antigravity" width="900">
</p>

In Antigravity, `codex_ledger` also ships a zero-dependency **MCP App Usage Panel** at `ui://codex-subagent/usage.html`, available inline, in the side pane `+` menu as **Codex Usage**, or full-page from the sidebar.
It includes KPI cards, a stacked token bar chart, a cache-hit trend chart with threshold line, key-pool health chips, a recent runs table, a visibility-aware 5-second `Auto` refresh toggle, and a manual Refresh button.
Non-UI MCP hosts continue to receive plain text or JSON.

### Offline diagnostics & CLI flags

Run `npx -y antigravity-codex-subagent --doctor` (or `node src/server.mjs --doctor`) to check the configuration offline. It reports environment variables strictly as `set` or `missing`, shows known daily model availability from persisted rotation state without spending inference quota on probes, and verifies PTY support when any provider uses `transport: "tui"`. `--version` and `--help` are also supported.

## Demo: Gemini Orchestrating a Subagent Bug Fix

Below is a **real captured run** (checkout location redacted; run against an OpenAI-compatible provider via `codex app-server --stdio`; captured on v0.1.0 before v0.2.0 labeled first turns as `baseline` without `[Cache Warning]`):

> **User:** *"Fix the `TypeError` in `src/auth.js` when the Authorization header is missing, run tests, and review the diff."*

1. **Baseline `npm test` (reproduced by Lead):**
   ```text
   ✖ parseBearerToken returns null when header is missing (0.17ms)
     TypeError: Cannot read properties of undefined (reading 'trim')
         at parseBearerToken (src/auth.js:2:24)
   tests 3 | pass 2 | fail 1 | duration 56.4ms | exit code 1
   ```
2. **Gemini (Lead) delegates the patch to a `fixer` subagent (`effort: "medium"`):**
   ```json
   {
     "tool": "codex_exec",
     "arguments": {
       "role": "fixer",
       "sandbox": "workspace-write",
       "cwd": "<demo checkout>",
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
   No actionable findings in the supplied diff. The new guard returns `null` for non-string headers, preventing `.trim()` from throwing on missing or malformed input. String headers follow the existing parsing logic. src/auth.js:2

   [Usage] provider=<openai-compatible> role=reviewer effort=xhigh input=12695 (cached=1305, uncached=11390, cache_hit=10.3%) output=546
   [Cache Warning] Cache hit rate dropped to 10.3% (< 55%) — cached=1305, uncached=11390, output=546 (provider=<openai-compatible>, effort=xhigh).
   ```

## Verified 429 Rotation & 5-Turn Cache Benchmark

### Live 429 Credential Switching (local mock HTTP + real `codex app-server`)
Tested against a controlled loopback Responses API server returning HTTP `429` (`Retry-After: 12`) for key #1 and `200` SSE for key #2 (`codex-cli 0.180.0`, `Node v24.13.1`):
- Key #1 received **6 requests** (1 initial + 5 internal `codex app-server` retries) before the turn failed with `429`.
- The bridge rotated to key #2 on a new thread without restarting `app-server`; key #2 received **1 request** and returned `ROTATION_OK` with a visible `[Routing Notice]`.
- `codex_ledger` (`format: "json"`) showed key #1 in `cooldown` (`failures: 1`, ~27.5s remaining of the 30s backoff) and key #2 `healthy` (`activeSlotIdx: 1`), confirming `codex app-server` does not forward `Retry-After` headers to the bridge.

### 5-Turn Multi-Turn Cache Benchmark (3 repeated runs)
Environment: `codex-cli 0.180.0`, `Node v24.13.1`, Windows, `role: "fixer"` (`effort: "medium"`), `sandbox: "read-only"`, `responses` wire format on an OpenAI-compatible provider (no file reads or tool calls, 5 sequential turns reusing `thread_id`, repeated 3 times = 15 turns total):

| Turn | Runs (`n`) | Σ Input | Σ Cached | Weighted Hit (`Σcached / Σinput`) | Σ Output | Avg Latency |
| --- | --- | --- | --- | --- | --- | --- |
| 1 (baseline) | 3 | 37,463 | 9,753 | **26.0%** | 21 | 11.0s |
| 2 | 3 | 37,544 | 10,814 | **28.8%** | 21 | 8.4s |
| 3 | 3 | 37,619 | 11,058 | **29.4%** | 24 | 9.1s |
| 4 | 3 | 37,706 | 11,084 | **29.4%** | 15 | 7.4s |
| 5 | 3 | 37,787 | 11,108 | **29.4%** | 27 | 8.0s |

**Honest takeaway:** On this endpoint, every minimal turn carried ~12.5k input tokens of Codex prompt/tool overhead, and prompt caching plateaued at **29.4%** from turn 3 onward (still **+3.4 pp** higher and **~27% faster** than turn 1). Actual cache hit rates depend heavily on the provider's prefix-caching policy — tune `CODEX_CACHE_WARN_THRESHOLD` (default `0.55`) to match your endpoint.

## Troubleshooting

When a `codex_exec` or `codex_review` call fails, follow this order (the bundled orchestrator skill and rule guide your agent through the same steps automatically):

1. **Check status offline first:** Run `npx -y antigravity-codex-subagent --doctor` (or `node src/server.mjs --doctor`) to inspect each provider's `transport`, `fallbackModels`, and known daily model availability without spending quota.
2. **HTTP `403` requiring the interactive client:** If an endpoint rejects `app-server` or headless `exec` with a client check, set `"transport": "tui"` on that provider in `providers.json` and retry once. Do not retry `app-server` in a loop or spoof client headers/identity.
3. **HTTP `404` model not supported:** Add an ordered `"fallbackModels": ["..."]` list on the provider so the bridge rotates automatically and remembers unavailable models for the rest of the local day. Explicit `model` overrides on a call are never rotated.
4. **HTTP `429` rate limit:** Let the bridge's key pool rotate keys and wait out cooldown ETAs; do not create extra keys or accounts to work around limits.
5. **Verify what actually ran:** Check the `[Usage]` line or `codex_ledger` for the actual `model`, `rotated_from`, and `transport` rather than assuming defaults.
6. **Edit `providers.json` safely:** Only update the needed field (`transport` or `fallbackModels`), keeping existing providers, `keyEnv` references, and unrelated settings intact.
7. **Escalate only when stuck:** Stop and review credentials, account status, or billing—or inspect the exact quoted provider error—if both transports (`app-server` and `tui`) and all configured models fail.

## Tests & Verification

```sh
npm test
```

All tests run locally and in GitHub Actions (Windows, macOS, Linux on Node 20 & 22) using mock `codex app-server` scripts—no real API keys required.

**[Questions & Setup Help](https://github.com/theaug1308/antigravity-codex-subagent/discussions)**

## License

[Changelog](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/CHANGELOG.md) · [Contributing](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/CONTRIBUTING.md) · [Security policy](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/SECURITY.md)

[MIT](https://github.com/theaug1308/antigravity-codex-subagent/blob/main/LICENSE)
