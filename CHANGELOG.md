# Changelog

All notable changes to this project are documented here.
This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.4.1] - 2027-01-02

### Security

- Harden Windows `.cmd`/`.bat` shims in TUI mode: always deliver prompts via PTY `stdin` to block `cmd.exe` command injection, `%VAR%` secret expansion, and multiline truncation; quote/escape batch arguments and reject unsafe expansion/newline characters.
- Strip case-mismatched `keyEnv` variants from child environments on Windows, scope TUI `childEnv` to the active key slot only, sort secrets longest-first before redaction, and redact top-level JSON-RPC stdio errors.

### Fixed

- Preserve `session_meta.model_provider` across TUI `codex resume` turns, serialize concurrent TUI turns per `thread_id`, wait for composer readiness before bracketed-paste submission, and handle split ANSI DSR queries / POSIX `script` process-group cleanup.
- Normalize `snake_case` `codex_error_info` values so 404 model rotation and 429 key rotation trigger accurately on rollout errors, and preserve `thread_id` across same-slot 404 model rotations.
- Record `codex_thread` `compact` token usage in the cost ledger, guard the compaction 50ms timer race and `before=after` reporting, block mid-turn `fork`, and inject provider overrides when forking uncached persisted threads.
- Harden `codex_review` diff collection with `git ls-files -z` (UTF-8 paths), `lstat` symlink non-dereference, bounded reads for untracked files, and Git command timeouts.
- Enforce JSON-RPC 2.0 notification/envelope compliance, wire `notifications/cancelled` to abort active turns, reset wedged `app-server` control RPCs on timeout, enforce strict tool argument validation (`additionalProperties: false`), reject negative ledger limits, and warn on `stderr` when ledger appends fail.

### Changed

- Rewrite all four MCP tool and parameter descriptions (`codex_exec`, `codex_review`, `codex_thread`, `codex_ledger`) for TDQS clarity: consistent terminology, sibling disambiguation, when to call / not call, defaults and constraints, return formats, and error recovery guidance.

## [0.4.0] - 2026-12-31

### Added

- Per-provider `fallbackModels` with daily 404 model rotation: automatically rotates to the next configured model on definite model-not-supported 404 errors without cooling healthy API keys, persists daily unavailability so `--doctor` shows known model availability offline without spending inference quota, retries the primary model first on the next local day, respects explicit `model` overrides, and blocks replay after `workspace-write` side effects.
- Per-provider interactive TUI transport (`"transport": "tui"` alongside default `"app-server"`): spawns the real interactive Codex TUI inside a zero-dependency cross-platform PTY (POSIX `python3` `pty` with `script` fallback; Windows ConPTY with Kill-On-Job-Close Job Object), reads final replies and cumulative turn/thread token usage from Codex rollout files, supports `read-only` / `workspace-write`, role effort, 429 key rotation, 404 model rotation, timeout cleanup, oversized prompt delivery via PTY stdin, and real 403/404/429 error surfacing.
- Hybrid `codex_review` support for `transport: "tui"` providers: omitting `mode` runs an agentic read-only TUI review labelled `[Review Mode: agentic-tui]`, explicit `mode: "diff"` sends a pre-collected diff safely, explicit `mode: "native"` returns an explicit unsupported error, non-Git directories fail fast for Git targets while allowing custom prompt targets, and assistant review replies redact secrets.
- New `codex_thread` MCP tool for `app-server` threads supporting in-place context compaction (`action: "compact"` with before/after context token reporting), thread forking (`action: "fork"` for persisted `ephemeral: false` threads without altering the original), and mid-turn steering (`action: "steer"` via `turn/steer` without cancelling the running turn; explicit unsupported error on `tui` transport).
- Actual model, `rotated_from`, and `transport` reporting in tool `[Usage]` output and the JSONL cost ledger, plus `CODEX_ROTATION_STATE_FILE` configuration.

## [0.3.2] - 2026-12-31

### Fixed

- Enforce `sandboxPolicy` (`readOnly` / `workspaceWrite`) and explicit `cwd` overrides on `turn/start` when reusing an existing `thread_id`, and keep `allowAmbiguousFallback` disabled whenever the reused thread had write access (closes #1).
- Resolve and launch Windows `.cmd`/`.bat` shims cleanly (including paths with spaces) when Codex CLI is installed via `npm install -g @openai/codex`, reject `.cmd` paths containing unsafe `cmd.exe` metacharacters (`%`, `&`, `^`, quotes, etc.) without executing a shell, and report `ENOENT` for missing `.cmd` paths (closes #2).
- Stop `CODEX_DEFAULT_MODEL` from overriding per-provider `model` entries when `providers.json` is configured (closes #3).
- Additional reliability, protocol, and security hardening:
  - Abort automatic key rotation and fallback replay on `workspace-write` turns that fail after starting file or command side effects.
  - Respawn `codex app-server` inside retry/fallback attempts after a mid-turn child crash instead of failing with `stdin is not writable`, and retain a redacted `stderr` tail for crash diagnostics.
  - Extract `httpStatusCode` and error codes from all `codexErrorInfo` variants (`responseTooManyFailedAttempts`, `responseStreamConnectionFailed`, `httpConnectionFailed`, `rateLimitExceeded`, `usageLimitExceeded`, `internalServerError`, `serverOverloaded`), handle `item/permissions/requestApproval` with `{ permissions: {} }`, recognize `contextCompaction` items, sum multi-step turn token totals, and ignore stale notifications from timed-out turns.
  - Add bounded RPC timeouts (`initialize`, `thread/start`, `turn/interrupt`) with orphaned child cleanup, wait for in-flight stdio requests before closing on stdin EOF, exit with code `2` on unknown CLI flags, avoid creating directories during `--doctor`, and read `cost-ledger.jsonl` once per `codex_ledger` call.
  - Never echo raw invalid `keyEnv` values in startup or `--doctor` errors, reject embedded credentials in `baseUrl`, remove source `keyEnv` variables from child process environments after synthetic key binding, redact secrets even when `providers.json` is disabled, and scrub configured endpoint URLs from error strings.
  - Include untracked file contents and staged files in unborn Git repositories during `codex_review` `diff` mode with streaming byte-capped truncation, announce the actual ready fallback provider when skipping cooling providers, pin recovered key slots for reused threads, and add inline CSP + refresh timeout handling to `src/usage-app.html`.

### Changed

- Document all supported environment variables in `README.md` and `server.json`.

## [0.3.1] - 2026-12-30

### Added

- CLI `--version` (`-v`) and `--help` (`-h`) flags.
- Official npm package (`antigravity-codex-subagent`) and MCP Registry manifest (`server.json` for `io.github.theaug1308/antigravity-codex-subagent`).
- Visibility-aware 5-second auto-refresh with an `Auto` toggle in `src/usage-app.html`.
- Live usage dashboard screenshot (`assets/usage-dashboard.png`), 9Router and CC Switch setup recipes, GitHub Discussions link, `SECURITY.md`, `CHANGELOG.md`, `.gitattributes`, and npm / MCP Radar README badges.
- README compatibility note for `codex-cli 0.180.0` and the upstream experimental status of `codex app-server`.
- Regression tests for symlink CLI execution, fallback `reviewMode` resolution, and manifest version parity.

### Fixed

- Resolve symlinks via `realpathSync` in direct entrypoint detection so `npx` and global npm bin symlinks work on macOS and Linux.
- Resolve `reviewMode` per active provider during `codex_review` fallback so a fallback provider's `"reviewMode": "diff"` profile setting is respected.
- Configure `server.json` npm package with `runtimeHint: "npx"` and `-y` runtime argument.
- Add `author`, `repository`, `homepage`, and `bugs` metadata to `package.json`, and use absolute GitHub URLs for images and repository links in `README.md` so the npm package page renders cleanly.

## [0.3.0] - 2026-12-28

### Added

- Interactive, zero-dependency MCP App Usage Panel (`ui://codex-subagent/usage.html` / `src/usage-app.html`) with KPI cards, a stacked token bar chart, a cache-hit trend chart, key-pool health chips, a recent runs table, and a live Refresh button.
- `summarizeLedgerData()` and `structuredContent` on `codex_ledger`.
- Live 429 rotation verification and a 5-turn × 3 cache benchmark.
- Bridge bug-report hint in `SKILL.md`.

## [0.2.0] - 2026-12-28

### Added

- Per-key cooldown with capped `30s -> 60s -> 120s` backoff and jitter, a `cooldownGen` guard, `Math.max` expiry preservation, `recovering` status, and earliest ETA.
- Model-aware optional `pricing` snapshots (`null` for unpriced models) and weighted cache-hit aggregation (`Σcached / Σinput`).
- Baseline-aware cache diagnostics and configurable `CODEX_CACHE_WARN_THRESHOLD`.
- `codex_ledger` support for `format: "json"` and pool health.
- Offline `node src/server.mjs --doctor` diagnostics (`set` / `missing` only).
- `CODEX_PROVIDERS_FILE=off` test isolation.

### Changed

- Slimmed `rules/AGENTS.md`.

## [0.1.0] - 2026-12-28

### Added

- Initial tagged release over official `codex app-server --stdio`.
- Three MCP tools: `codex_exec`, `codex_review`, and `codex_ledger`.
- Provider profiles with environment-only keys, 429 rotation and fallback with `[Routing Notice]`, and role-based effort defaults.
- JSONL cost ledger and `reviewMode` (`native` / `diff`).
- Actionable `ENOENT` errors and hardened turn lifecycle.
- GitHub Actions CI across Ubuntu, macOS, and Windows with Node 20 and 22.
- Real demo metrics and replay GIF.
