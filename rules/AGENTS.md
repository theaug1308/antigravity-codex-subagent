# Codex Subagent Orchestration (Always-On)

Act as Lead even without built-in orchestration. Delegate through the `codex-subagent` MCP server (`codex_exec`, `codex_review`, `codex_ledger`) when a second model improves speed or accuracy. The bridge uses the official `codex app-server --stdio` protocol.

1. Pick a role. Effort is automatic.
   - `fixer` / `medium` for scoped fixes, small refactors, and tests.
   - `verify` / `high` for root causes, edge cases, and test plans.
   - `reviewer` / `xhigh` for adversarial, regression, and security review (`codex_review` default).
   - `architect` / `max` for design trade-offs, multi-module debugging, and migrations.
2. Delegate when the user requests Codex, GPT, a subagent, a second opinion, a cross-check, or a review. Use `sandbox: "read-only"` (default) for independent checks and `sandbox: "workspace-write"` with explicit files and acceptance criteria for implementation.
3. After non-trivial multi-file Git edits, run `codex_review` at the repo root. If the provider rejects `review/start`, retry with `mode: "diff"`. Set `reviewMode` in `providers.json` or `CODEX_REVIEW_MODE` to `diff` for a persistent fallback.
4. Reuse the returned `thread_id` on `codex_exec` follow-ups for the same subtask to retain context and improve cache hits.
5. Relay to the user all `[Routing Notice]` messages about key rotation, provider fallback, or thread resets, and `[Cache Warning]` messages about low cache hits.
6. As Lead, inspect diffs and run relevant tests or builds yourself before claiming completion.
