# Contributing to antigravity-codex-subagent

Thanks for your interest in contributing. This project values minimal, dependency-free Node.js code that is easy to audit and maintain.

## Principles

- **Zero runtime dependencies:** Stick to the Node.js 20+ standard library.
- **Smallest complete diff:** Delete redundant code rather than adding layers or speculative abstractions.
- **Official protocols only:** Communicate strictly via the official `codex app-server --stdio` JSON-RPC protocol. Pull requests that spoof `User-Agent` headers or attempt to bypass provider rate limits/client restrictions will not be accepted.
- **Strict secret hygiene:** API keys must only ever be read from environment variables—never written to files, committed in configs, or echoed in logs/errors.

## Local Development

```sh
git clone https://github.com/theaug1308/antigravity-codex-subagent.git
cd antigravity-codex-subagent
npm test
```

All tests run against in-process mock `codex app-server` scripts and require **no real API keys** and **no network access**.

## Pull Request Checklist

- [ ] `npm test` passes locally.
- [ ] New behavior includes a focused test in `test/*.test.mjs`.
- [ ] No hardcoded secrets, API keys, or personal paths anywhere in the diff.
- [ ] `README.md` updated if configuration fields, environment variables, or tool parameters changed.
