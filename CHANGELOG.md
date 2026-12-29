# Changelog

All notable changes to this project are documented here.
This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Live usage dashboard screenshot (`assets/usage-dashboard.png`).
- 9Router and CC Switch setup recipes.
- GitHub Discussions link for questions and setup help.
- `SECURITY.md` and `CHANGELOG.md`.
- README compatibility note for `codex-cli 0.180.0` and the upstream experimental status of `codex app-server`.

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
