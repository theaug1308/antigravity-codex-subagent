import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildUsageRecord,
  formatUsageLines,
  resolveCacheWarnThreshold,
  resolveLedgerPath,
  resolveRoleEffort,
  ROLE_EFFORT,
  summarizeLedger,
} from "../src/ledger.mjs";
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

test("buildUsageRecord handles baseline suppression, threshold override, missing telemetry, pricing snapshots, and sanitization", () => {
  const low = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    role: "architect",
    effort: "max",
    tokenUsage: { inputTokens: 10_000, cachedInputTokens: 4_000, outputTokens: 250 },
    pricing: { inputPer1M: 2, cachedInputPer1M: 0.5, outputPer1M: 10 },
    cacheHint: "provider/key rotated",
  });
  assert.equal(low.uncachedInputTokens, 6_000);
  assert.equal(low.cacheHitRate, 0.4);
  assert.equal(low.lowCacheWarning, true);
  // (6000*2 + 4000*0.5 + 250*10) / 1e6 = 0.0165; savings = 4000*(2-0.5)/1e6 = 0.006
  assert.equal(low.estimatedCost, 0.0165);
  assert.equal(low.estimatedSavings, 0.006);
  const lowText = formatUsageLines(low).join("\n");
  assert.match(lowText, /est_cost=\$0\.0165 saved=\$0\.0060/);
  assert.match(lowText, /\[Cache Warning\].*40\.0% \(< 55%\).*Hint: provider\/key rotated/);

  // Baseline first observation never warns even with 0% cache hit
  const baseline = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    role: "fixer",
    effort: "medium",
    isBaseline: true,
    tokenUsage: { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 100 },
  });
  assert.equal(baseline.lowCacheWarning, false);
  assert.equal(baseline.estimatedCost, null);
  assert.equal(baseline.estimatedSavings, null);
  assert.match(formatUsageLines(baseline).join("\n"), /\(baseline\)/);
  assert.doesNotMatch(formatUsageLines(baseline).join("\n"), /\[Cache Warning\]/);

  // Missing telemetry ({} or null or []) shows N/A, never warns, never reports $0
  const missing = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    tokenUsage: {},
    pricing: { inputPer1M: 2, cachedInputPer1M: 0.5, outputPer1M: 10 },
  });
  assert.equal(missing.cacheHitRate, null);
  assert.equal(missing.lowCacheWarning, false);
  assert.equal(missing.estimatedCost, null);
  assert.match(formatUsageLines(missing).join("\n"), /cache_hit=N\/A/);

  // Custom threshold
  assert.equal(resolveCacheWarnThreshold({ CODEX_CACHE_WARN_THRESHOLD: "0.75" }), 0.75);
  assert.equal(resolveCacheWarnThreshold({ CODEX_CACHE_WARN_THRESHOLD: "2.5" }), 0.55);

  const healthy = buildUsageRecord({
    provider: "OpenCompat",
    model: "gpt-test",
    role: "fixer",
    effort: "medium",
    tokenUsage: { inputTokens: 10_000, cachedInputTokens: 5_500, outputTokens: 120 },
  });
  assert.equal(healthy.lowCacheWarning, false);
  assert.doesNotMatch(formatUsageLines(healthy).join("\n"), /\[Cache Warning\]/);

  // NaN / Infinity / float token counts are sanitized to safe non-negative integers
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

  // Whitespace around disable sentinel still disables ledger
  assert.equal(resolveLedgerPath({ CODEX_LEDGER_FILE: " off " }), null);
});

test("summarizeLedger aggregates weighted cache rate, supports legacy JSONL rows, and emits JSON + poolHealth", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-ledger-json-"));
  const ledgerPath = join(tempDir, "ledger.jsonl");
  try {
    // Legacy row without pricing/baseline fields + priced row
    await appendFile(
      ledgerPath,
      JSON.stringify({
        timestamp: "2026-01-01T00:00:00.000Z",
        provider: "Legacy",
        model: "m1",
        role: "fixer",
        effort: "medium",
        inputTokens: 100,
        cachedInputTokens: 100,
        uncachedInputTokens: 0,
        outputTokens: 10,
        cacheHitRate: 1,
        lowCacheWarning: false,
      }) + "\n",
      "utf8",
    );
    await appendFile(
      ledgerPath,
      JSON.stringify(
        buildUsageRecord({
          provider: "Priced",
          model: "m2",
          role: "verify",
          effort: "high",
          tokenUsage: { inputTokens: 900, cachedInputTokens: 0, outputTokens: 100 },
          pricing: { inputPer1M: 10, cachedInputPer1M: 1, outputPer1M: 20 },
        }),
      ) + "\n",
      "utf8",
    );

    const poolHealth = [
      { id: "p1", model: "m2", wireApi: "responses", slots: [{ label: "#1 (KEY)", status: "healthy", cooldownRemainingMs: 0 }] },
    ];
    const jsonOut = JSON.parse(await summarizeLedger(10, { CODEX_LEDGER_FILE: ledgerPath }, { format: "json", poolHealth }));
    // Weighted cache rate = (100 + 0) / (100 + 900) = 0.1 (NOT average of 1.0 and 0.0 = 0.5!)
    assert.equal(jsonOut.totals.avgCacheHitRate, 0.1);
    assert.equal(jsonOut.totals.pricedRuns, 1);
    assert.equal(jsonOut.totals.unpricedRuns, 1);
    assert.equal(jsonOut.totals.totalEstimatedCost, 0.011);
    assert.deepEqual(jsonOut.poolHealth, poolHealth);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("end-to-end role effort forwarding, baseline suppression on turn 1, low-cache warning on turn 2, and codex_ledger summary", async () => {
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
    const turnId = "turn_" + (++seq);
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
          pricing: { inputPer1M: 2, cachedInputPer1M: 0.5, outputPer1M: 8 },
        },
      },
    }),
    DEMO_KEY: "demo-secret-value-123",
  });

  try {
    // 1. First observation on thread (even with 20% cache) is labeled (baseline) and does NOT warn
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "LOW_CACHE", role: "architect", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, false);
    const out1 = r1.result.content[0].text;
    assert.match(out1, /effort=max/);
    assert.match(out1, /\(baseline\)/);
    assert.doesNotMatch(out1, /\[Cache Warning\]/);

    const thrId = out1.match(/\[thread_id: ([^\]]+)\]/)[1];

    // 2. Second observation on the SAME thread with 20% cache DOES emit [Cache Warning]
    const r2 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "LOW_CACHE", role: "fixer", thread_id: thrId, cwd: tempDir } },
    });
    assert.equal(r2.result.isError, false);
    const out2 = r2.result.content[0].text;
    assert.match(out2, /effort=medium/);
    assert.match(out2, /\[Cache Warning\] Cache hit rate dropped to 20\.0% \(< 55%\)/);
    assert.match(out2, /est_cost=\$/);

    // 3. Verify JSONL ledger file has 2 records and zero secrets
    const rawLedger = await readFile(ledgerPath, "utf8");
    const lines = rawLedger.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].isBaseline, true);
    assert.equal(lines[0].lowCacheWarning, false);
    assert.equal(lines[1].isBaseline, false);
    assert.equal(lines[1].lowCacheWarning, true);
    assert.ok(!rawLedger.includes("demo-secret-value-123"), "ledger must never contain API keys");

    // 4. Verify codex_ledger tool summary includes pool health & pricing
    const summary = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_ledger", arguments: { limit: 5 } },
    });
    assert.equal(summary.result.isError, false);
    assert.match(summary.result.content[0].text, /Total runs: 2.*avg_cache_hit=20\.0%.*low_cache_warnings=1/);
    assert.match(summary.result.content[0].text, /Key pool health:/);

    // Invalid string limit defaults safely; 0 returns totals without recent lines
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

test("buildUsageRecord and formatUsageLines record transport and rotatedFrom model transparently", () => {
  const rec = buildUsageRecord({
    provider: "TuiDemo",
    model: "model-fallback",
    rotatedFrom: "model-primary",
    transport: "tui",
    role: "fixer",
    effort: "medium",
    tokenUsage: { inputTokens: 2000, cachedInputTokens: 1000, outputTokens: 100 },
  });
  assert.equal(rec.model, "model-fallback");
  assert.equal(rec.rotatedFrom, "model-primary");
  assert.equal(rec.transport, "tui");
  const text = formatUsageLines(rec).join("\n");
  assert.match(text, /model=model-fallback rotated_from=model-primary transport=tui/);
});
