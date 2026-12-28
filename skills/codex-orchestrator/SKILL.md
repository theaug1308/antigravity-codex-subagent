---
name: codex-orchestrator
description: Playbook for orchestrating third-party Codex subagents (`codex_exec`, `codex_review`, `codex_ledger`) from any Antigravity model using role-based effort, multi-turn threads, provider profiles, and cost tracking.
---

# Codex Subagent Orchestrator Playbook

Coordinate work between your primary Antigravity model (Lead) and third-party models running through `codex app-server`:

## Role-to-Effort Map

| Role | Effort | Typical Use |
| --- | --- | --- |
| `fixer` | `medium` | Scoped bug fixes, boilerplate updates, unit tests (`sandbox: "workspace-write"` when editing). |
| `verify` | `high` | Reproduce bugs, verify edge cases, cross-check fixes (`sandbox: "read-only"`). |
| `reviewer` | `xhigh` | Adversarial diff review via `codex_review` or `codex_exec`. |
| `architect` | `max` | Hard concurrency/design problems, multi-file refactor plans (`sandbox: "read-only"`). |

## Standard Bug-Fix Loop

1. **Plan (Lead):** Read the failing test or stack trace and pinpoint the candidate files.
2. **Fix (`fixer`):** Call `codex_exec({ role: "fixer", sandbox: "workspace-write", cwd, prompt })`.
3. **Verify (`verify`):** Run tests yourself; for subtle invariants, follow up on the same `thread_id` or start a `verify` pass (`sandbox: "read-only"`).
4. **Review (`reviewer`):** Run `codex_review({ cwd, uncommitted: true })` to catch regressions. If the provider does not support or restricts `review/start`, pass `mode: "diff"` (or configure `"reviewMode": "diff"` in `providers.json` / `CODEX_REVIEW_MODE=diff`) so the bridge sends `git diff` / `git show` through `turn/start`.
5. **Check spend (`codex_ledger`):** Call `codex_ledger({ limit: 10 })` when the user asks about token spend or cache hit efficiency.
