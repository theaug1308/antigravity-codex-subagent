# Security Policy

## Supported versions

| Version | Support |
| --- | --- |
| 0.3.x | Supported |
| < 0.3.0 | Please upgrade |

Please upgrade to a supported version before reporting a vulnerability.

## Security model

- API keys are read strictly from environment variables. Raw keys in
  `providers.json` are rejected at startup.
- Keys are never written to `cost-ledger.jsonl` or `--doctor` output.
  Diagnostics report key availability as `set` / `missing` only.
- MCP App HTML (`src/usage-app.html`) runs offline with zero external CDNs
  and builds dynamic DOM nodes without `innerHTML`.

## Reporting a vulnerability

Do **not** open a public GitHub issue containing secrets or exploit details.
Use GitHub private vulnerability reporting / Security Advisories:

[Report a vulnerability privately](https://github.com/theaug1308/antigravity-codex-subagent/security/advisories/new).

Describe the affected version, impact, and steps to reproduce privately.
Redact API keys and other secrets from logs, screenshots, and attachments.
