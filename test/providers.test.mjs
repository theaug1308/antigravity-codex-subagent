import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classifyError, ProviderRouter } from "../src/providers.mjs";
import { createMcpHandler } from "../src/server.mjs";

test("ProviderRouter enforces env-only secrets, rejects hardcoded keys, and fails on missing CODEX_PROVIDERS_FILE", () => {
  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            bad: {
              baseUrl: "https://api.example.com/v1",
              wireApi: "responses",
              model: "gpt-test",
              apiKey: "sk-hardcoded-secret-123456",
              keyEnv: "TEST_KEY",
            },
          },
        },
        {},
      ),
    /forbidden field "apiKey"/,
  );

  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            bad2: {
              baseUrl: "https://api.example.com/v1",
              wireApi: "chat",
              model: "deepseek-chat",
              keyEnv: "sk-1234567890abcdef",
            },
          },
        },
        {},
      ),
    (err) => {
      assert.match(err.message, /invalid env var name/);
      assert.ok(!err.message.includes("sk-1234567890abcdef"), "raw key in keyEnv must never be echoed in error");
      return true;
    },
  );

  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            badUrlCreds: {
              baseUrl: "https://user:secretpass@api.example.com/v1",
              wireApi: "chat",
              model: "m",
              keyEnv: "K",
            },
          },
        },
        { K: "val_123456" },
      ),
    /must not embed credentials in "baseUrl"/,
  );

  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            badUrlQuery: {
              baseUrl: "https://api.example.com/v1?api_key=sk-secret999",
              wireApi: "chat",
              model: "m",
              keyEnv: "K",
            },
          },
        },
        { K: "val_123456" },
      ),
    /must not embed credentials in "baseUrl" query/,
  );

  assert.throws(
    () => ProviderRouter.fromEnvironment({ CODEX_PROVIDERS_FILE: join(tmpdir(), "does-not-exist-987654.json") }),
    /CODEX_PROVIDERS_FILE does not exist/,
  );
});

test("redact scrubs secrets when providers.json is disabled, strips source keyEnv from childEnv, and scrubs baseUrl endpoints", () => {
  const noProviders = new ProviderRouter(null, { OPENAI_API_KEY: "sk-openai-default-secret-999" });
  const redactedDefault = noProviders.redact(
    "401 for sk-openai-default-secret-999 and Bearer tok_abc123456789 and sk-anotherkey12345678",
  );
  assert.ok(!redactedDefault.includes("sk-openai-default-secret-999"));
  assert.ok(!redactedDefault.includes("tok_abc123456789"));
  assert.ok(!redactedDefault.includes("sk-anotherkey12345678"));

  const router = new ProviderRouter(
    {
      providers: {
        corp: {
          baseUrl: "https://internal-gw.corp.local:8443/v1",
          wireApi: "responses",
          model: "m1",
          keyEnv: "CORP_LLM_AUTH",
        },
      },
    },
    { CORP_LLM_AUTH: "corp_secret_val_42" },
  );
  assert.equal(router.childEnv.CORP_LLM_AUTH, undefined, "source keyEnv must be removed from childEnv");
  const errMsg = router.redact("connect failed to https://internal-gw.corp.local:8443/v1/responses using corp_secret_val_42");
  assert.ok(!errMsg.includes("internal-gw.corp.local"));
  assert.ok(!errMsg.includes("corp_secret_val_42"));
  assert.match(errMsg, /\[endpoint:corp\]\/responses/);
});

test("classifyError handles codex-cli 0.180.0 codexErrorInfo variants and cooldown-skipped fallback announces active provider", async () => {
  assert.equal(classifyError({ message: "Reached the retry limit for responses", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } }), "rate_limit");
  assert.equal(classifyError({ message: "Reached the retry limit for responses", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } }), "provider_down");
  assert.equal(classifyError({ message: "Stream connect error", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: null } } }), "provider_down");
  assert.equal(classifyError({ message: "Usage limit", codexErrorInfo: "rateLimitExceeded" }), "rate_limit");
  assert.equal(classifyError({ message: "Usage limit", codexErrorInfo: "usageLimitExceeded" }), "rate_limit");
  assert.equal(classifyError({ message: "Oops", codexErrorInfo: "internalServerError" }), "provider_down");
  assert.equal(classifyError({ message: "Oops", codexErrorInfo: "serverOverloaded" }), "provider_down");
  assert.equal(classifyError({ message: "Bad param", codexErrorInfo: "badRequest" }), "fatal");

  let clock = 1_000_000;
  const router = new ProviderRouter(
    {
      defaultProvider: "a",
      fallbackOrder: ["a", "b", "c"],
      providers: {
        a: { name: "ProvA", baseUrl: "https://a.example.com/v1", wireApi: "responses", model: "ma", keyEnv: "KA" },
        b: { name: "ProvB", baseUrl: "https://b.example.com/v1", wireApi: "responses", model: "mb", keyEnv: "KB" },
        c: { name: "ProvC", baseUrl: "https://c.example.com/v1", wireApi: "chat", model: "mc", keyEnv: "KC" },
      },
    },
    { KA: "key_a_111111", KB: "key_b_222222", KC: "key_c_333333" },
    { now: () => clock, random: () => 0.5 },
  );

  // Put both A and B into cooldown; C succeeds and must be announced (never claiming switch to cooling B)
  const r1 = await router.execute("a", null, async ({ providerMeta }) => {
    if (providerMeta.id === "a" || providerMeta.id === "b") throw new Error("429 Too Many Requests");
    return { who: providerMeta.id };
  });
  assert.equal(r1.who, "c");

  // On next call while A and B are both cooling, rotated must be true and notice must announce ProvC
  let sawRotated = false;
  const r2 = await router.execute("a", null, async ({ providerMeta, rotated }) => {
    sawRotated = rotated;
    return { who: providerMeta.id };
  });
  assert.equal(r2.who, "c");
  assert.equal(sawRotated, true);
  assert.ok(r2.notices.some((n) => /switched to fallback provider "ProvC" \(model: mc\)/.test(n)));
  assert.ok(!r2.notices.some((n) => /switched to fallback provider "ProvB"/.test(n)));
});

test("classifyError avoids false positives on validation/config messages", () => {
  assert.equal(classifyError("Invalid timeout configuration"), "fatal");
  assert.equal(classifyError("Unknown quota parameter"), "fatal");
  assert.equal(classifyError("Expected 500 characters"), "fatal");
  assert.equal(classifyError("Invalid reconnect setting"), "fatal");

  assert.equal(classifyError({ statusCode: 429, message: "limit" }), "rate_limit");
  assert.equal(classifyError("429 Too Many Requests"), "rate_limit");
  assert.equal(classifyError({ statusCode: 503, message: "down" }), "provider_down");
  assert.equal(classifyError("unexpected status 503 Service Unavailable"), "provider_down");
  assert.equal(classifyError("Codex turn timed out after 5000ms."), "provider_down");
  assert.equal(classifyError({ code: "ECONNRESET", message: "reset" }), "provider_down");
});

test("single-value normalization and collision-free synthetic env names across hyphen/underscore IDs", () => {
  const router = new ProviderRouter(
    {
      providers: {
        "my-api": { baseUrl: "https://a.example.com/v1", wireApi: "responses", model: "m1", keyEnv: "KEY_A" },
        my_api: { baseUrl: "https://b.example.com/v1", wireApi: "responses", model: "m2", keyEnv: "KEY_B" },
      },
    },
    { KEY_A: "  secret_alpha_val,  ", KEY_B: "secret_beta_val" },
  );

  const slotA = router.providers.get("my-api").slots[0].codexEnvKey;
  const slotB = router.providers.get("my_api").slots[0].codexEnvKey;
  assert.notEqual(slotA, slotB);
  assert.equal(router.childEnv[slotA], "secret_alpha_val");
  assert.equal(router.childEnv[slotB], "secret_beta_val");
});

test("stale concurrent success does not overwrite newer key rotation and ambiguous workspace-write failure skips replay", async () => {
  const router = new ProviderRouter(
    {
      defaultProvider: "p",
      fallbackOrder: ["p", "fb"],
      providers: {
        p: { baseUrl: "https://p.example.com/v1", wireApi: "responses", model: "m1", keyEnv: "KEYS" },
        fb: { baseUrl: "https://fb.example.com/v1", wireApi: "chat", model: "m2", keyEnv: "FB_KEY" },
      },
    },
    { KEYS: "key_one_1234,key_two_5678", FB_KEY: "key_fb_9999" },
  );

  let releaseSlow;
  const slowReq = router.execute("p", null, async ({ providerMeta }) => {
    if (providerMeta.slotIdx === 0) {
      await new Promise((r) => { releaseSlow = r; });
    }
    return { ok: true };
  });

  // While slowReq is still in flight on slot 0, rotate to slot 1 via 429
  await router.execute("p", null, async ({ providerMeta }) => {
    if (providerMeta.slotIdx === 0) throw new Error("429 Too Many Requests");
    return { ok: true };
  });
  assert.equal(router.getActiveSlotIdx("p"), 1);

  releaseSlow();
  await slowReq;
  assert.equal(router.getActiveSlotIdx("p"), 1, "stale slot-0 completion must not revert slot 1");

  // Ambiguous timeout with allowAmbiguousFallback=false must NOT hit fallback provider
  const seenProviders = [];
  await assert.rejects(
    () =>
      router.execute(
        "p",
        null,
        async ({ providerMeta }) => {
          seenProviders.push(providerMeta.id);
          const err = new Error("Codex turn timed out after 5000ms.");
          err.ambiguous = true;
          throw err;
        },
        { allowAmbiguousFallback: false },
      ),
    /ambiguous/,
  );
  assert.deepEqual(seenProviders, ["p"]);
});

test("429 rotates key, 503 switches fallback visibly, thread reuse rejects changed provider, and secrets never leak", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-prov-test-"));
  const mockPath = join(tempDir, "mock-provider-server.mjs");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let tSeq = 0;
const threadEnvKey = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/2.0" } });
  } else if (msg.method === "thread/start") {
    const id = "thr_" + (++tSeq);
    const mp = msg.params.modelProvider;
    const cfg = msg.params.config?.model_providers?.[mp];
    threadEnvKey.set(id, { envKey: cfg?.env_key, wireApi: cfg?.wire_api, model: msg.params.model });
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "turn/start") {
    const { threadId, input } = msg.params;
    const prompt = input[0].text;
    const info = threadEnvKey.get(threadId);
    const secretVal = process.env[info.envKey] || "";
    const turnId = "turn_" + tSeq;
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });

    if (secretVal === "SECRET_ALPHA_KEY_1") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "429 Too Many Requests for " + secretVal } } } });
      return;
    }
    if (prompt === "SIMULATE_PRIMARY_503" && info.wireApi === "responses") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "503 Service Unavailable" } } } });
      return;
    }
    if (prompt === "FATAL_400") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "400 Invalid parameter with key " + secretVal } } } });
      return;
    }
    const text = "handled_by=" + info.model + "|wire=" + info.wireApi + "|thr=" + threadId;
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const providersConfig = {
    defaultProvider: "alpha",
    fallbackOrder: ["alpha", "beta"],
    providers: {
      alpha: {
        name: "AlphaResponses",
        baseUrl: "https://alpha.example.com/v1",
        wireApi: "responses",
        model: "gpt-alpha",
        keyEnv: ["ALPHA_KEY_1", "ALPHA_KEY_2"],
      },
      beta: {
        name: "BetaChat",
        baseUrl: "https://beta.example.com/v1",
        wireApi: "chat",
        model: "deepseek-beta",
        keyEnv: "BETA_KEY",
      },
    },
  };

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify(providersConfig),
    ALPHA_KEY_1: "SECRET_ALPHA_KEY_1",
    ALPHA_KEY_2: "SECRET_ALPHA_KEY_2",
    BETA_KEY: "SECRET_BETA_KEY_9",
  });

  try {
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "hello", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, false);
    const out1 = r1.result.content[0].text;
    assert.match(out1, /\[Routing Notice\].*hit 429 rate limit -> rotated to key #2 \(ALPHA_KEY_2\)/);
    assert.match(out1, /handled_by=gpt-alpha\|wire=responses/);
    assert.ok(!out1.includes("SECRET_ALPHA_KEY_1"));
    assert.ok(!out1.includes("SECRET_ALPHA_KEY_2"));

    const thrId = out1.match(/\[thread_id: ([^\]]+)\]/)[1];

    // Reusing thrId while explicitly switching provider to beta starts a fresh thread with notice
    const switched = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "switch", thread_id: thrId, provider: "beta", cwd: tempDir } },
    });
    assert.equal(switched.result.isError, false);
    assert.match(switched.result.content[0].text, /provider changed \(alpha -> beta\)/);
    assert.match(switched.result.content[0].text, /handled_by=deepseek-beta\|wire=chat/);

    const r2 = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SIMULATE_PRIMARY_503", cwd: tempDir } },
    });
    assert.equal(r2.result.isError, false);
    assert.match(r2.result.content[0].text, /switched to fallback provider "BetaChat" \(model: deepseek-beta\)/);
    assert.match(r2.result.content[0].text, /handled_by=deepseek-beta\|wire=chat/);

    const r3 = await handler.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "FATAL_400", cwd: tempDir } },
    });
    assert.equal(r3.result.isError, true);
    assert.match(r3.result.content[0].text, /\[REDACTED_KEY\]/);
    assert.ok(!r3.result.content[0].text.includes("SECRET_ALPHA_KEY_2"));
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("per-key cooldown uses 30s->60s->120s capped backoff, skips cooling slots, reports ETA, resets on success, and exposes secret-free pool health", async () => {
  let clock = 1_000_000;
  const router = new ProviderRouter(
    {
      defaultProvider: "pool",
      fallbackOrder: ["pool"],
      providers: {
        pool: {
          name: "KeyPool",
          baseUrl: "https://pool.example.com/v1",
          wireApi: "responses",
          model: "gpt-pool",
          keyEnv: "POOL_KEYS",
        },
      },
    },
    { POOL_KEYS: "secret_pool_one,secret_pool_two" },
    { now: () => clock, random: () => 0.5, cooldownBaseMs: 30_000, cooldownMaxMs: 120_000, jitterRatio: 0.1 },
  );

  // 1st 429 on slot 0 -> 30s cooldown, rotates to slot 1 and succeeds
  const r1 = await router.execute("pool", null, async ({ providerMeta }) => {
    if (providerMeta.slotIdx === 0) throw new Error("429 Too Many Requests");
    return { ok: true };
  });
  assert.equal(r1.providerMeta.slotIdx, 1);
  assert.equal(router.getPoolHealth()[0].slots[0].cooldownRemainingMs, 30_000);
  assert.equal(router.getPoolHealth()[0].slots[0].status, "cooldown");

  // 2nd 429 on slot 1 -> all slots cooling, error includes earliest ETA (30s)
  await assert.rejects(
    () => router.execute("pool", null, async () => { throw new Error("429 Too Many Requests"); }),
    /Earliest retry in 30s/,
  );

  // Calling while both slots are cooling skips provider completely (0 calls)
  let called = 0;
  await assert.rejects(
    () => router.execute("pool", null, async () => { called += 1; return { ok: true }; }),
    /Earliest retry in 30s/,
  );
  assert.equal(called, 0);

  // Advance 30s: slot 0 expires, hits 2nd consecutive 429 -> 60s cooldown (slot 1 also expires -> hits 60s)
  clock += 30_000;
  await assert.rejects(
    () => router.execute("pool", null, async () => { throw new Error("429 Too Many Requests"); }),
    /Earliest retry in 60s/,
  );
  assert.equal(router.getPoolHealth()[0].slots[0].failures, 2);
  assert.equal(router.getPoolHealth()[0].slots[0].cooldownRemainingMs, 60_000);

  // Advance 60s: 3rd consecutive 429 -> 120s cap
  clock += 60_000;
  await assert.rejects(
    () => router.execute("pool", null, async () => { throw new Error("429 Too Many Requests"); }),
    /Earliest retry in 120s/,
  );
  assert.equal(router.getPoolHealth()[0].slots[0].cooldownRemainingMs, 120_000);

  // Advance 120s: 4th consecutive 429 stays capped at 120s
  clock += 120_000;
  await assert.rejects(
    () => router.execute("pool", null, async () => { throw new Error("429 Too Many Requests"); }),
    /Earliest retry in 120s/,
  );
  assert.equal(router.getPoolHealth()[0].slots[0].cooldownRemainingMs, 120_000);

  // Advance 120s: expired cooldown shows "recovering" until a request actually succeeds
  clock += 120_000;
  assert.equal(router.getPoolHealth()[0].slots[0].status, "recovering");
  await router.execute("pool", null, async () => ({ ok: true }));
  const health = router.getPoolHealth();
  assert.equal(health[0].slots[0].failures, 0);
  assert.equal(health[0].slots[0].status, "healthy");
  const healthJson = JSON.stringify(health);
  assert.ok(!healthJson.includes("secret_pool_one"));
  assert.ok(!healthJson.includes("secret_pool_two"));
});

test("getPricing resolves model-specific overrides, returns null when unpriced, and rejects invalid rates", () => {
  const router = new ProviderRouter(
    {
      providers: {
        priced: {
          baseUrl: "https://p.example.com/v1",
          wireApi: "responses",
          model: "default-m",
          keyEnv: "PK",
          pricing: {
            inputPer1M: 2,
            cachedInputPer1M: 0.5,
            outputPer1M: 8,
            models: {
              "fast-m": { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
            },
          },
        },
        unpriced: {
          baseUrl: "https://u.example.com/v1",
          wireApi: "chat",
          model: "free-ish",
          keyEnv: "PK",
        },
      },
    },
    { PK: "secret_pricing_key" },
  );

  assert.deepEqual(router.getPricing("priced", "default-m"), { inputPer1M: 2, cachedInputPer1M: 0.5, outputPer1M: 8 });
  assert.deepEqual(router.getPricing("priced", "fast-m"), { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 });
  assert.equal(router.getPricing("unpriced", "free-ish"), null);

  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            bad: {
              baseUrl: "https://b.example.com/v1",
              wireApi: "responses",
              model: "m",
              keyEnv: "PK",
              pricing: { inputPer1M: -1, cachedInputPer1M: 0.1, outputPer1M: 2 },
            },
          },
        },
        { PK: "k" },
      ),
    /pricing/,
  );
  assert.throws(
    () =>
      new ProviderRouter(
        {
          providers: {
            bad2: {
              baseUrl: "https://b.example.com/v1",
              wireApi: "responses",
              model: "m",
              keyEnv: "PK",
              pricing: { inputPer1M: Number.NaN, cachedInputPer1M: 0.1, outputPer1M: 2 },
            },
          },
        },
        { PK: "k" },
      ),
    /pricing/,
  );
});

test("model rotation on definite 404 model-not-supported: rotates once per model, keeps healthy key, ignores non-model errors, respects explicit override, and blocks side-effect replay", async () => {
  // Classification precision
  assert.equal(classifyError("unexpected status 404 Not Found: The model 'm-a' does not exist"), "model_unavailable");
  assert.equal(
    classifyError({ statusCode: 404, message: "model_not_supported: model m-a is not available" }),
    "model_unavailable",
  );
  assert.equal(
    classifyError({
      message: "unexpected status 404 Not Found: model m-a not supported",
      codexErrorInfo: { http_connection_failed: { http_status_code: 404 } },
    }),
    "model_unavailable",
  );
  assert.equal(
    classifyError({
      message: "model_not_found: The model 'm-a' does not exist",
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
    }),
    "model_unavailable",
  );
  // Must NOT rotate on generic endpoint 404, 403, 400, 401
  assert.equal(classifyError("unexpected status 404 Not Found: Cannot POST /v1/responses"), "fatal");
  assert.equal(classifyError("unexpected status 403 Forbidden: model m-a requires interactive client"), "fatal");
  assert.equal(classifyError("401 Unauthorized: invalid key"), "fatal");
  assert.equal(classifyError("400 Bad Request: invalid model parameter"), "fatal");

  // Config validation for transport and fallbackModels
  assert.throws(
    () =>
      new ProviderRouter(
        { providers: { bad: { baseUrl: "https://a.example.com/v1", model: "m", transport: "bogus", keyEnv: "K" } } },
        { K: "k123456" },
      ),
    /invalid transport/,
  );
  assert.throws(
    () =>
      new ProviderRouter(
        { providers: { bad: { baseUrl: "https://a.example.com/v1", model: "m", fallbackModels: [""], keyEnv: "K" } } },
        { K: "k123456" },
      ),
    /invalid "fallbackModels"/,
  );

  let clock = new Date(2026, 11, 31, 10, 0, 0).getTime();
  const tempDir = await mkdtemp(join(tmpdir(), "codex-rot-test-"));
  const statePath = join(tempDir, "model-rotation.json");
  const rawCfg = {
    defaultProvider: "p1",
    providers: {
      p1: {
        name: "RotatingProvider",
        baseUrl: "https://rot.example.com/v1",
        wireApi: "responses",
        model: "model-a",
        fallbackModels: ["model-b", "model-c"],
        keyEnv: "RK",
      },
    },
  };

  try {
    const router = new ProviderRouter(rawCfg, { RK: "rot_secret_key_123" }, { now: () => clock, rotationStatePath: statePath });

    // 1. Explicit model override does NOT rotate to fallbackModels
    const explicitTried = [];
    await assert.rejects(
      () =>
        router.execute("p1", "custom-pinned-model", async ({ providerMeta }) => {
          explicitTried.push(providerMeta.model);
          throw new Error("404 Not Found: model custom-pinned-model not supported");
        }),
      /404 Not Found/,
    );
    assert.deepEqual(explicitTried, ["custom-pinned-model"]);

    // 2. Ambiguous failure (after side effects) does NOT rotate model
    const ambTried = [];
    await assert.rejects(
      () =>
        router.execute(
          "p1",
          null,
          async ({ providerMeta }) => {
            ambTried.push(providerMeta.model);
            const err = new Error("404 Not Found: model model-a is not supported");
            err.ambiguous = true;
            throw err;
          },
          { allowAmbiguousFallback: false },
        ),
      /ambiguous/,
    );
    assert.deepEqual(ambTried, ["model-a"]);

    // 3. Definite 404 rotates model-a -> model-b without penalizing the healthy API key
    const tried = [];
    const res = await router.execute("p1", null, async ({ providerMeta }) => {
      tried.push(providerMeta.model);
      if (providerMeta.model === "model-a") {
        throw new Error("unexpected status 404 Not Found: model model-a is not supported");
      }
      return { ran: providerMeta.model };
    });
    assert.deepEqual(tried, ["model-a", "model-b"]);
    assert.equal(res.ran, "model-b");
    assert.equal(res.providerMeta.model, "model-b");
    assert.equal(res.providerMeta.rotatedFromModel, "model-a");
    assert.ok(res.notices.some((n) => /model "model-a" unavailable \(404\) -> rotated to fallback model "model-b"/.test(n)));
    const slotHealth = router.getPoolHealth()[0].slots[0];
    assert.equal(slotHealth.status, "healthy");
    assert.equal(slotHealth.failures, 0);

    // 4. New router instance on the SAME local day loads persisted rotation state and skips model-a directly
    const routerSameDay = new ProviderRouter(rawCfg, { RK: "rot_secret_key_123" }, { now: () => clock, rotationStatePath: statePath });
    const sameDayTried = [];
    const res2 = await routerSameDay.execute("p1", null, async ({ providerMeta }) => {
      sameDayTried.push(providerMeta.model);
      return { ran: providerMeta.model };
    });
    assert.deepEqual(sameDayTried, ["model-b"]);
    assert.equal(res2.providerMeta.rotatedFromModel, "model-a");
    assert.equal(res2.attemptRotated, false, "steady daily fallback model must not flag in-call rotation");
    assert.ok(res2.notices.some((n) => /primary model "model-a" is marked unavailable for 2026-12-31 -> using fallback model "model-b"/.test(n)));

    // 5. Next local day expires rotation state and retries primary model-a first
    clock = new Date(2027, 0, 1, 0, 5, 0).getTime();
    const routerNextDay = new ProviderRouter(rawCfg, { RK: "rot_secret_key_123" }, { now: () => clock, rotationStatePath: statePath });
    const nextDayTried = [];
    const res3 = await routerNextDay.execute("p1", null, async ({ providerMeta }) => {
      nextDayTried.push(providerMeta.model);
      return { ran: providerMeta.model };
    });
    assert.deepEqual(nextDayTried, ["model-a"]);
    assert.equal(res3.providerMeta.rotatedFromModel, null);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("snake_case codex_error_info classification, longest-first secret redaction, Windows case-insensitive keyEnv stripping, scoped TUI childEnv, and AbortSignal cancellation", async () => {
  // 1. Real codex-cli 0.180.0 rollout snake_case codex_error_info variants
  assert.equal(
    classifyError({ message: "The model 'bad-primary' does not exist", codexErrorInfo: "model_not_found" }),
    "model_unavailable",
  );
  assert.equal(
    classifyError({ message: "Model disabled", codexErrorInfo: "model_not_supported" }),
    "model_unavailable",
  );
  assert.equal(
    classifyError({ message: "Quota hit", codexErrorInfo: "usage_limit_exceeded" }),
    "rate_limit",
  );
  assert.equal(
    classifyError({ message: "Spend limit", codexErrorInfo: "api_key_spend_limit_exceeded" }),
    "rate_limit",
  );
  assert.equal(
    classifyError({ message: "Upstream busy", codexErrorInfo: "server_overloaded" }),
    "provider_down",
  );
  // HTTP 400/403 must still remain fatal even if codexErrorInfo mentions model
  assert.equal(
    classifyError({ statusCode: 403, message: "403 Forbidden", codexErrorInfo: "model_not_found" }),
    "fatal",
  );

  // 2. Prefix secret must never leave suffix of longer secret unredacted
  const router = new ProviderRouter(
    {
      defaultProvider: "p1",
      fallbackOrder: ["p1", "p2", "p2"],
      providers: {
        p1: {
          baseUrl: "https://p1.example.com/v1",
          wireApi: "responses",
          model: "m1",
          keyEnv: "PREFIX_POOL",
        },
        p2: {
          baseUrl: "https://p2.example.com/v1",
          wireApi: "chat",
          model: "m2",
          keyEnv: "other_corp_auth",
        },
      },
    },
    {
      PREFIX_POOL: "tok_abc123,tok_abc123_SUPER_SECRET_SUFFIX",
      OTHER_CORP_AUTH: "corp_upper_secret_value_999",
      other_corp_auth: process.platform === "win32" ? undefined : "corp_upper_secret_value_999",
    },
  );
  const redacted = router.redact("Auth failed for tok_abc123_SUPER_SECRET_SUFFIX and tok_abc123");
  assert.ok(!redacted.includes("SUPER_SECRET_SUFFIX"), "longer secret suffix must be redacted before shorter prefix");
  assert.equal(redacted, "Auth failed for [REDACTED_KEY] and [REDACTED_KEY]");

  if (process.platform === "win32") {
    assert.equal(router.childEnv.OTHER_CORP_AUTH, undefined, "case-mismatched source env var must be stripped on win32");
  }

  // 3. Scoped TUI childEnv keeps only the active slot's synthetic env var
  const slot1Key = router.providers.get("p1").slots[0].codexEnvKey;
  const slot2Key = router.providers.get("p1").slots[1].codexEnvKey;
  const scoped = router.getScopedChildEnv(slot1Key);
  assert.equal(scoped[slot1Key], "tok_abc123");
  assert.equal(scoped[slot2Key], undefined, "inactive key slots must not be exposed in scoped TUI childEnv");

  // 4. Duplicate fallbackOrder entries are deduplicated and AbortSignal stops fallback retries
  assert.equal(router.buildCandidateSequence("p1").length, 2);
  const ac = new AbortController();
  let attempts = 0;
  await assert.rejects(
    () =>
      router.execute(
        "p1",
        null,
        async () => {
          attempts += 1;
          ac.abort(new Error("user cancelled"));
          throw new Error("503 Service Unavailable");
        },
        { signal: ac.signal },
      ),
    /user cancelled/,
  );
  assert.equal(attempts, 1, "cancelled request must not retry fallback providers");
});
