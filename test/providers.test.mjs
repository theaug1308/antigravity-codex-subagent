import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProviderRouter } from "../src/providers.mjs";
import { createMcpHandler } from "../src/server.mjs";

test("ProviderRouter enforces env-only secrets and rejects hardcoded keys", () => {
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
});

test("429 rotates key within provider, 503 switches fallback provider visibly, and secrets never leak", async () => {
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
    const text = "handled_by=" + info.model + "|wire=" + info.wireApi + "|env=" + info.envKey;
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
    CODEX_PROVIDERS_JSON: JSON.stringify(providersConfig),
    ALPHA_KEY_1: "SECRET_ALPHA_KEY_1",
    ALPHA_KEY_2: "SECRET_ALPHA_KEY_2",
    BETA_KEY: "SECRET_BETA_KEY_9",
  });

  try {
    // 1. Key #1 hits 429 -> rotates to Key #2 on AlphaResponses with explicit notice
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "hello", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, false);
    const out1 = r1.result.content[0].text;
    assert.match(out1, /\[Routing Notice\].*hit 429 rate limit -> rotated to key #2 \(ALPHA_KEY_2\)/);
    assert.match(out1, /handled_by=gpt-alpha\|wire=responses\|env=ALPHA_KEY_2/);
    assert.ok(!out1.includes("SECRET_ALPHA_KEY_1"), "must never leak secret 1");
    assert.ok(!out1.includes("SECRET_ALPHA_KEY_2"), "must never leak secret 2");

    // 2. Primary Alpha hits 503 -> switches to fallback BetaChat (wireApi=chat, model=deepseek-beta) with explicit notice
    const r2 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SIMULATE_PRIMARY_503", cwd: tempDir } },
    });
    assert.equal(r2.result.isError, false);
    const out2 = r2.result.content[0].text;
    assert.match(out2, /\[Routing Notice\].*AlphaResponses.*unavailable \(503 Service Unavailable\) -> switched to fallback provider "BetaChat" \(model: deepseek-beta\)/);
    assert.match(out2, /handled_by=deepseek-beta\|wire=chat\|env=BETA_KEY/);

    // 3. Fatal 400 fails immediately and redacts any echoed secret
    const r3 = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "FATAL_400", cwd: tempDir } },
    });
    assert.equal(r3.result.isError, true);
    const errText = r3.result.content[0].text;
    assert.match(errText, /\[REDACTED_KEY\]/);
    assert.ok(!errText.includes("SECRET_ALPHA_KEY_2"), "must redact secret in error");
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
