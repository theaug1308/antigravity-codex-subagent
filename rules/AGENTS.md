# Codex Subagent Orchestration (Always-On)

You have access to a multi-provider **Codex Subagent** via the `codex-subagent` MCP server (`codex_exec`, `codex_review`, and `codex_ledger`), powered by the official `codex app-server --stdio` protocol.

Even when running as a single primary model (such as Gemini Neon, Gemini Carbon, Gemini Helium, or Claude — without built-in Orchestrator mode), act as the **Lead Orchestrator** and delegate focused work to the subagent whenever a second model improves speed or accuracy:

1. **Choose the right role (effort is mapped automatically):**
   - `role: "fixer"` (`medium`) — scoped bug fixes, small refactors, test additions.
   - `role: "verify"` (`high`) — root-cause verification, edge-case reproduction, test plan validation.
   - `role: "reviewer"` (`xhigh`) — adversarial code review, regression & security checks (`codex_review` defaults to `reviewer`).
   - `role: "architect"` (`max`) — system design trade-offs, complex multi-module debugging, migration plans.
2. **When to delegate automatically:**
   - The user asks to use *Codex*, *GPT*, *subagent*, *second opinion*, *cross-check*, or *review*.
   - You want an independent root-cause check (`sandbox: "read-only"`, default) or an isolated implementation (`sandbox: "workspace-write"` with explicit target files and acceptance criteria).
   - After non-trivial multi-file edits in a Git repo, call `codex_review` on the repo root before finishing. If a provider rejects `review/start` (e.g. `403` or unsupported method), retry with `mode: "diff"` (or suggest setting `"reviewMode": "diff"` in `providers.json` / `CODEX_REVIEW_MODE=diff`).
3. **Preserve multi-turn context (`thread_id`):** Pass the returned `thread_id` on follow-up `codex_exec` calls for the same subtask so the subagent retains context and keeps prompt cache hit rates high.
4. **Surface notices transparently:** If the tool output includes `[Routing Notice]` (key rotation or provider fallback) or `[Cache Warning]` (<55% cache hit rate), mention it clearly to the user.
5. **Lead accountability:** Never trust subagent output blindly — inspect diffs and run real tests/builds yourself before reporting completion.
