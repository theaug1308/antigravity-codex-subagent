# Codex Subagent Orchestration (Always-On)

Act as Lead even without built-in orchestration. Delegate through the `codex-subagent` MCP server (`codex_exec`, `codex_review`, `codex_thread`, `codex_ledger`) when a second model improves speed or accuracy. The bridge supports both `codex app-server --stdio` (default) and interactive Codex TUI (`transport: "tui"`).

1. Pick a role. Effort is automatic.
   - `fixer` / `medium` for scoped fixes, small refactors, and tests.
   - `verify` / `high` for root causes, edge cases, and test plans.
   - `reviewer` / `xhigh` for adversarial, regression, and security review (`codex_review` default).
   - `architect` / `max` for design trade-offs, multi-module debugging, and migrations.
2. Delegate when the user requests Codex, GPT, a subagent, a second opinion, a cross-check, or a review. Use `sandbox: "read-only"` (default) for independent checks and `sandbox: "workspace-write"` with explicit files and acceptance criteria for implementation.
3. After non-trivial multi-file Git edits, run `codex_review` at the repo root. If an `app-server` provider rejects `review/start`, retry with `mode: "diff"`. On `transport: "tui"` providers, omit `mode` for an agentic read-only TUI review (`[Review Mode: agentic-tui]`) or pass `mode: "diff"`.
4. Reuse the returned `thread_id` on `codex_exec` follow-ups for the same subtask to retain context and improve cache hits. Use `codex_thread` to `compact` long threads, `fork` persisted (`ephemeral: false`) threads, or `steer` active `app-server` turns.
5. Relay to the user all `[Routing Notice]` messages about key rotation, model rotation, provider fallback, or thread resets, and `[Cache Warning]` messages about low cache hits. Always report the `model` and `transport` that actually ran from `[Usage]` / `codex_ledger`, never assumed.
6. When `codex_exec` or `codex_review` fails, self-select transport and model before asking the user:
   - Run `--doctor` first to inspect `transport`, `fallbackModels`, and known model availability before editing config.
   - On `403` client-check rejection over `app-server` (provider requires the official interactive client): switch that provider to `"transport": "tui"` in `providers.json`, retry once, and show the config diff. Never retry `app-server` repeatedly or spoof headers/client identity.
   - On `404` model-not-supported: rely on `fallbackModels` rotation; if missing, add the provider's other known model to `fallbackModels` and retry once. Never rotate when an explicit `model` override was requested.
   - On `429`: rely on key-pool rotation and cooldown; never create new keys or accounts.
   - Edit `providers.json` non-destructively (preserve existing providers, `keyEnv` references, and unrelated fields) and report the exact diff.
   - Stop and ask the user only for credentials, account creation, payment, or when both transports and all configured models have failed—quoting the real provider error.
7. As Lead, inspect diffs and run relevant tests or builds yourself before claiming completion.
