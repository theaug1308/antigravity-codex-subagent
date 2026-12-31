---
name: codex-orchestrator
description: Playbook for orchestrating third-party Codex subagents (`codex_exec`, `codex_review`, `codex_thread`, `codex_ledger`) from any Antigravity model using role-based effort, multi-turn threads, provider profiles, model rotation, TUI transport, and cost tracking.
---

# Codex Subagent Orchestrator Playbook

Coordinate work between your primary Antigravity model (Lead) and third-party models running through `codex app-server` or interactive Codex TUI (`transport: "tui"`):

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

## Reporting Bridge Bugs

Only for unexpected bugs in this bridge itself (protocol mismatch, `app-server` crash unrelated to provider/auth, or ledger calculation bug — **never** for provider `429`/`503`/`401`/`403`, missing API keys, or `ENOENT`):

1. Run `node src/server.mjs --doctor` (safe: prints env vars strictly as `set`/`missing`).
2. Draft a concise bug report matching `.github/ISSUE_TEMPLATE/bug_report.md` and remind the user to redact any personal paths or secrets.
3. Give the user the link to review and submit themselves (never submit automatically):
   `https://github.com/theaug1308/antigravity-codex-subagent/issues/new?template=bug_report.md`
