import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classifyError, ProviderRouter } from "../src/providers.mjs";
import { createMcpHandler } from "../src/server.mjs";

test("ProviderRouter enforces env-only secrets, rejects hardcoded keys, and fails on missing CODEX_PROVIDERS_FILE (M8)", () => {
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
    /invalid env var name/,
  );

  assert.throws(
    () => ProviderRouter.fromEnvironment({ CODEX_PROVIDERS_FILE: join(tmpdir(), "does-not-exist-987654.json") }),
    /CODEX_PROVIDERS_FILE does not exist/,
  );
});

test("classifyError avoids false positives on validation/config messages (M7)", () => {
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

test("single-value normalization and collision-free synthetic env names across hyphen/underscore IDs (M5/M6)", () => {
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

test("stale concurrent success does not overwrite newer key rotation (M4) and ambiguous workspace-write failure skips replay (H5)", async () => {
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

  // H5: ambiguous timeout with allowAmbiguousFallback=false must NOT hit fallback provider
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

test("429 rotates key, 503 switches fallback visibly, thread reuse rejects changed provider (H4), and secrets never leak", async () => {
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

    // H4: reusing thrId while explicitly switching provider to beta starts a fresh thread with notice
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
