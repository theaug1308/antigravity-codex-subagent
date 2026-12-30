# Changelog

All notable changes to this project are documented here.
This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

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
