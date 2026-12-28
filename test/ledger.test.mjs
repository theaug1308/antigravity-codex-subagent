import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildUsageRecord, formatUsageLines, resolveLedgerPath, resolveRoleEffort, ROLE_EFFORT, summarizeLedger } from "../src/ledger.mjs";
import { createMcpHandler } from "../src/server.mjs";

test("role-to-effort maps fixer/verify/reviewer/architect and respects overrides", () => {
  assert.deepEqual(ROLE_EFFORT, {
    fixer: "medium",
    verify: "high",
    reviewer: "xhigh",
    architect: "max",
  });
  assert.deepEqual(resolveRoleEffort("fixer"), { role: "fixer", effort: "medium" });
  assert.deepEqual(resolveRoleEffort("verify"), { role: "verify", effort: "high" });
  assert.deepEqual(resolveRoleEffort("reviewer"), { role: "reviewer", effort: "xhigh" });
  assert.deepEqual(resolveRoleEffort("architect"), { role: "architect", effort: "max" });
  assert.deepEqual(resolveRoleEffort("fixer", "xhigh"), { role: "fixer", effort: "xhigh" });
  assert.throws(() => resolveRoleEffort("unknown"), /Invalid role/);
});

test("buildUsageRecord computes uncached tokens and warns strictly below 55% cache hit", () => {
  const low = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    role: "architect",
    effort: "max",
    tokenUsage: { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 250 },
  });
  assert.equal(low.uncachedInputTokens, 6_000);
  assert.equal(low.cacheHitRate, 0.4);
  assert.equal(low.lowCacheWarning, true);
  assert.match(formatUsageLines(low).join("\n"), /\[Cache Warning\].*40\.0% \(< 55%\)/);

  const healthy = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    role: "fixer",
    effort: "medium",
    tokenUsage: { inputTokens: 10_000, cachedInputTokens: 5_500, outputTokens: 120 },
  });
  assert.equal(healthy.lowCacheWarning, false);
  assert.doesNotMatch(formatUsageLines(healthy).join("\n"), /\[Cache Warning\]/);

  // M9: NaN / Infinity / float token counts are sanitized to safe non-negative integers
  const sanitized = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    tokenUsage: { inputTokens: "invalid", cachedInputTokens: 50, outputTokens: 12.9 },
  });
  assert.equal(sanitized.inputTokens, 0);
  assert.equal(sanitized.cachedInputTokens, 0);
  assert.equal(sanitized.uncachedInputTokens, 0);
  assert.equal(sanitized.outputTokens, 12);
  assert.equal(sanitized.cacheHitRate, null);

  // L1: whitespace around disable sentinel still disables ledger
  assert.equal(resolveLedgerPath({ CODEX_LEDGER_FILE: " off " }), null);
});

test("end-to-end role effort forwarding, JSONL ledger persistence, low-cache warning, and codex_ledger summary", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-ledger-test-"));
  const mockPath = join(tempDir, "mock-ledger-server.mjs");
  const ledgerPath = join(tempDir, "ledger.jsonl");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/2.0" } });
  } else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_" + (++seq) } } });
  } else if (msg.method === "turn/start") {
    const { threadId, effort, input } = msg.params;
    const turnId = "turn_" + seq;
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    const cached = input[0].text === "LOW_CACHE" ? 2000 : 8000;
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 10000, cachedInputTokens: cached, outputTokens: 300, reasoningOutputTokens: 50, totalTokens: 10300 },
        },
      },
    });
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: "effort=" + effort } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: ledgerPath,
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      providers: {
        p1: {
          name: "DemoProvider",
          baseUrl: "https://demo.example.com/v1",
          wireApi: "responses",
          model: "demo-model",
          keyEnv: "DEMO_KEY",
        },
      },
    }),
    DEMO_KEY: "demo-secret-value-123",
  });

  try {
    // 1. Role "architect" -> effort "max", low cache (20%) triggers warning
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "LOW_CACHE", role: "architect", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, false);
    const out1 = r1.result.content[0].text;
    assert.match(out1, /effort=max/);
    assert.match(out1, /\[Usage\] provider=DemoProvider model=demo-model role=architect effort=max input=10000 \(cached=2000, uncached=8000, cache_hit=20\.0%\) output=300/);
    assert.match(out1, /\[Cache Warning\] Cache hit rate dropped to 20\.0% \(< 55%\)/);

    // 2. Role "fixer" -> effort "medium", high cache (80%) has no warning
    const r2 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "HIGH_CACHE", role: "fixer", cwd: tempDir } },
    });
    assert.equal(r2.result.isError, false);
    const out2 = r2.result.content[0].text;
    assert.match(out2, /effort=medium/);
    assert.doesNotMatch(out2, /\[Cache Warning\]/);

    // 3. Verify JSONL ledger file has 2 records and zero secrets
    const rawLedger = await readFile(ledgerPath, "utf8");
    const lines = rawLedger.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].role, "architect");
    assert.equal(lines[0].effort, "max");
    assert.equal(lines[0].lowCacheWarning, true);
    assert.equal(lines[1].role, "fixer");
    assert.equal(lines[1].effort, "medium");
    assert.equal(lines[1].lowCacheWarning, false);
    assert.ok(!rawLedger.includes("demo-secret-value-123"), "ledger must never contain API keys");

    // 4. Verify codex_ledger tool summary
    const summary = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_ledger", arguments: { limit: 5 } },
    });
    assert.equal(summary.result.isError, false);
    assert.match(summary.result.content[0].text, /Total runs: 2.*avg_cache_hit=50\.0%.*low_cache_warnings=1/);

    // L2: invalid string limit defaults safely; 0 returns totals without recent lines
    const badLimit = await summarizeLedger("invalid", { CODEX_LEDGER_FILE: ledgerPath });
    assert.match(badLimit, /Recent 2 run\(s\):/);
    const zeroLimit = await summarizeLedger(0, { CODEX_LEDGER_FILE: ledgerPath });
    assert.match(zeroLimit, /Total runs: 2/);
    assert.doesNotMatch(zeroLimit, /Recent /);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
