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

## Failure Recovery & Transport Self-Selection

When `codex_exec` or `codex_review` fails, resolve the working transport and model yourself in this order instead of stopping to ask the user:

1. **Diagnose first (`--doctor`):** Run `node src/server.mjs --doctor` (or `npx -y antigravity-codex-subagent --doctor`) and read the reported `transport`, `fallbackModels`, and known daily model availability before changing anything.
2. **`403` client-check rejection on `app-server`:** If the provider rejects headless `app-server` / `exec` traffic and only accepts the official interactive client, update that provider in `providers.json` to `"transport": "tui"`, retry once, and report what changed. Do not retry `app-server` repeatedly, and never spoof headers or client identity.
3. **`404` model-not-supported:** Rely on automatic `fallbackModels` rotation if configured. If `fallbackModels` is missing, add the provider's other known model to `fallbackModels` and retry once. Never rotate when the caller explicitly passed a `model` override.
4. **`429` rate limit:** Rely on built-in key-pool rotation and cooldown backoff; never create new keys or accounts.
5. **Report what actually ran:** Always state the `model` and `transport` reported in the tool's `[Usage]` line and `codex_ledger`, never assumed from config.
6. **Non-destructive config edits:** When updating `providers.json`, preserve all existing providers, `keyEnv` references, and unrelated fields, and show the diff of what changed in your report to the user.
7. **When to stop and ask the user:** Ask the user only for credentials, account creation, payment/billing, or when both transports (`app-server` and `tui`) and all configured models have failed. Always quote the real provider error when asking.

## Reporting Bridge Bugs

Only for unexpected bugs in this bridge itself (protocol mismatch, `app-server` crash unrelated to provider/auth, or ledger calculation bug — **never** for provider `429`/`503`/`401`/`403`, missing API keys, or `ENOENT`):

1. Run `node src/server.mjs --doctor` (safe: prints env vars strictly as `set`/`missing`).
2. Draft a concise bug report matching `.github/ISSUE_TEMPLATE/bug_report.md` and remind the user to redact any personal paths or secrets.
3. Give the user the link to review and submit themselves (never submit automatically):
   `https://github.com/theaug1308/antigravity-codex-subagent/issues/new?template=bug_report.md`
