import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { clampTimeout, CodexAppServer, createMcpHandler, isDirectEntrypoint, runDoctor, TOOLS, validateExecArgs, validateReviewArgs } from "../src/server.mjs";
import { ProviderRouter, classifyError } from "../src/providers.mjs";

const SERVER_PATH = resolve(fileURLToPath(new URL(".", import.meta.url)), "../src/server.mjs");

test("validation guards boundaries, defaults, and git flag injection", () => {
  assert.equal(clampTimeout(10), 5_000);
  assert.equal(clampTimeout(999_999), 600_000);

  const execCfg = validateExecArgs({ prompt: "check auth", thread_id: "thr_1" }, {});
  assert.equal(execCfg.sandbox, "read-only");
  assert.equal(execCfg.threadId, "thr_1");
  assert.throws(() => validateExecArgs({ prompt: "x", sandbox: "danger-full-access" }, {}), /Invalid sandbox/);
  assert.throws(() => validateExecArgs({ prompt: "   " }, {}), /non-empty/);

  const revBase = validateReviewArgs({ cwd: process.cwd(), base: "main", mode: "diff" }, {});
  assert.deepEqual(revBase.target, { type: "baseBranch", branch: "main" });
  assert.equal(revBase.mode, "diff");
  assert.throws(() => validateReviewArgs({ cwd: process.cwd(), base: "main", commit: "abc" }, {}), /not both/);
  assert.throws(() => validateReviewArgs({ cwd: process.cwd(), base: "--output=/tmp/x" }, {}), /Invalid base/);
  assert.throws(() => validateReviewArgs({ cwd: process.cwd(), mode: "bogus" }, {}), /Invalid mode/);
});

test("MCP stdio <-> mock codex app-server handles multi-turn, approval decline, review, malformed method, and errors", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-appserver-test-"));
  const mockPath = join(tempDir, "mock-app-server.mjs");

  const mockAppServer = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadSeq = 0;
let turnSeq = 0;
const history = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  } else if (msg.method === "thread/start") {
    const id = "thread_" + (++threadSeq);
    history.set(id, []);
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "turn/start") {
    const { threadId, input } = msg.params;
    const text = input[0].text;
    history.get(threadId).push(text);
    const turnId = "turn_" + (++turnSeq);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });

    if (text === "ASK_APPROVAL") {
      send({ id: 9001, method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
      return;
    }
    if (text === "MALFORMED_REQ") {
      // Non-string method must not crash bridge
      send({ id: 9002, method: 12345, params: {} });
      send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: "survived" } } });
      send({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", items: [] } } });
      return;
    }
    if (text === "INTERRUPTED") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted", items: [] } } });
      return;
    }
    if (text === "FAIL_TURN") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "upstream boom" } } } });
      return;
    }
    const reply = "turns=" + history.get(threadId).length + ":" + history.get(threadId).join("|");
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: reply } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.method === "review/start") {
    const { threadId, target } = msg.params;
    const turnId = "turn_" + (++turnSeq);
    send({ id: msg.id, result: { reviewThreadId: threadId, turn: { id: turnId, status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "exitedReviewMode", review: "Reviewed " + target.type } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.id === 9001) {
    const threadId = "thread_1";
    send({ method: "item/completed", params: { threadId, turnId: "turn_2", item: { type: "agentMessage", text: "decision=" + msg.result?.decision } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn_2", status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockAppServer, "utf8");

  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, CODEX_NODE_SCRIPT: mockPath, CODEX_LEDGER_FILE: "off", CODEX_PROVIDERS_FILE: "off" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) {
      pending.delete(msg.id);
      fn(msg);
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((res) => {
      pending.set(id, res);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, "initialize", { protocolVersion: "2025-03-26" });
    assert.equal(init.result.serverInfo.version, "0.3.1");
    assert.deepEqual(init.result.capabilities.resources, {});

    const list = await rpc(2, "tools/list");
    assert.equal(list.result.tools.length, TOOLS.length);
    const usageUri = "ui://codex-subagent/usage.html";
    const ledgerTool = list.result.tools.find((tool) => tool.name === "codex_ledger");
    assert.equal(ledgerTool._meta.ui.resourceUri, usageUri);
    const entrypointTypes = ledgerTool._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type);
    assert.ok(entrypointTypes.includes("aux_pane"));
    assert.ok(entrypointTypes.includes("global"));

    const t1 = await rpc(3, "tools/call", { name: "codex_exec", arguments: { prompt: "first", cwd: tempDir } });
    assert.equal(t1.result.isError, false);
    assert.match(t1.result.content[0].text, /\[thread_id: thread_1\]/);
    assert.match(t1.result.content[0].text, /turns=1:first/);

    const t2 = await rpc(4, "tools/call", { name: "codex_exec", arguments: { prompt: "ASK_APPROVAL", thread_id: "thread_1" } });
    assert.equal(t2.result.isError, false);
    assert.match(t2.result.content[0].text, /decision=decline/);

    const t3 = await rpc(5, "tools/call", { name: "codex_exec", arguments: { prompt: "third", thread_id: "thread_1" } });
    assert.match(t3.result.content[0].text, /turns=3:first\|ASK_APPROVAL\|third/);

    // Non-string server request method does not crash bridge
    const t4 = await rpc(6, "tools/call", { name: "codex_exec", arguments: { prompt: "MALFORMED_REQ", thread_id: "thread_1" } });
    assert.equal(t4.result.isError, false);
    assert.match(t4.result.content[0].text, /survived/);

    // Interrupted status must reject as error
    const intr = await rpc(7, "tools/call", { name: "codex_exec", arguments: { prompt: "INTERRUPTED", cwd: tempDir } });
    assert.equal(intr.result.isError, true);
    assert.match(intr.result.content[0].text, /interrupted/i);

    // Native review/start
    const rev = await rpc(8, "tools/call", { name: "codex_review", arguments: { cwd: tempDir, base: "main" } });
    assert.equal(rev.result.isError, false);
    assert.match(rev.result.content[0].text, /^Reviewed baseBranch\n\n\[Usage\].*cache_hit=N\/A/);

    // Failed turn surfaces upstream error
    const fail = await rpc(9, "tools/call", { name: "codex_exec", arguments: { prompt: "FAIL_TURN", cwd: tempDir } });
    assert.equal(fail.result.isError, true);
    assert.match(fail.result.content[0].text, /upstream boom/);

    const resources = await rpc(10, "resources/list");
    const usage = resources.result.resources.find((resource) => resource.uri === usageUri);
    assert.equal(usage?.mimeType, "text/html;profile=mcp-app");

    const page = await rpc(11, "resources/read", { uri: usageUri });
    const html = page.result.contents[0].text;
    assert.match(html, /ui\/initialize/);
    assert.match(html, /<svg\b|createElementNS/);
    assert.doesNotMatch(html, /<script\b[^>]*\ssrc\s*=|<link\b[^>]*\shref\s*=/i);

    const missing = await rpc(12, "resources/read", { uri: "ui://codex-subagent/unknown.html" });
    assert.equal(missing.error.code, -32002);

    const ledger = await rpc(13, "tools/call", { name: "codex_ledger", arguments: {} });
    assert.match(ledger.result.content[0].text, /\S/);
    assert.ok(ledger.result.structuredContent.totals);
    assert.ok(ledger.result.structuredContent.poolHealth);
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runTurn bounds slow startRpc timeout, interrupts late turn, avoids unhandled rejection, and rejects overlapping turns", async () => {
  const server = new CodexAppServer({ CODEX_LEDGER_FILE: "off" });
  const interrupts = [];
  server.rpc = async (method, params) => {
    if (method === "turn/interrupt") interrupts.push(params);
    return {};
  };

  let resolveStart;
  const timedOutPromise = server.runTurn(
    "thr_slow",
    () => new Promise((r) => { resolveStart = r; }),
    40,
  );

  // Overlapping turn on same thread must reject without clobbering tracker
  await assert.rejects(
    () => server.runTurn("thr_slow", async () => ({ turn: { id: "t_dup" } }), 100),
    /already has an active turn/,
  );

  // Timeout fires even while startRpc is still pending
  await assert.rejects(timedOutPromise, (err) => {
    assert.match(err.message, /timed out after 40ms/);
    assert.equal(err.ambiguous, true);
    return true;
  });

  // Late startRpc resolves -> must send turn/interrupt for late turn id
  resolveStart({ turn: { id: "turn_late" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(interrupts, [{ threadId: "thr_slow", turnId: "turn_late" }]);
  assert.equal(server.turns.size, 0);
});

test("codex_review mode=diff sends git diff via turn/start and cleans up ephemeral threadMeta", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-diff-review-"));
  const mockPath = join(tempDir, "mock-diff-server.mjs");

  // Initialize tiny git repo with one modified file
  execFileSync("git", ["init", "-b", "main"], { cwd: tempDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
  await writeFile(join(tempDir, "app.js"), "export const a = 1;\n", "utf8");
  execFileSync("git", ["add", "app.js"], { cwd: tempDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: tempDir });
  await writeFile(join(tempDir, "app.js"), "export const a = 2;\n", "utf8");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thr_diff" } } });
  else if (msg.method === "review/start") {
    send({ id: msg.id, error: { message: "review/start should not be called in diff mode" } });
  } else if (msg.method === "turn/start") {
    const prompt = msg.params.input[0].text;
    const hasDiff = prompt.includes("export const a = 2;");
    send({ id: msg.id, result: { turn: { id: "turn_diff", status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId: "turn_diff", item: { type: "agentMessage", text: "diff_ok=" + hasDiff + "|effort=" + msg.params.effort } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn_diff", status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_FILE: "off",
    CODEX_REVIEW_MODE: "diff",
  });

  try {
    const res = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: tempDir, uncommitted: true } },
    });
    assert.equal(res.result.isError, false);
    assert.match(res.result.content[0].text, /^diff_ok=true\|effort=xhigh\n\n\[Usage\].*cache_hit=N\/A/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("missing codex binary (ENOENT) returns actionable error and never invokes fallback providers", async () => {
  const seenProviders = [];
  const env = {
    ...process.env,
    CODEX_NODE_SCRIPT: "",
    CODEX_BIN: "definitely-missing-codex-bin-99999",
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      fallbackOrder: ["p1", "p2"],
      providers: {
        p1: { baseUrl: "https://p1.example.com/v1", wireApi: "responses", model: "m1", keyEnv: "K1" },
        p2: { baseUrl: "https://p2.example.com/v1", wireApi: "chat", model: "m2", keyEnv: "K2" },
      },
    }),
    K1: "secret_k1_12345",
    K2: "secret_k2_67890",
  };
  const router = ProviderRouter.fromEnvironment(env);
  const origExec = router.execute.bind(router);
  router.execute = (pref, model, fn, opts) =>
    origExec(
      pref,
      model,
      (ctx) => {
        seenProviders.push(ctx.providerMeta.id);
        return fn(ctx);
      },
      opts,
    );

  const server = new CodexAppServer(env, router);
  try {
    await assert.rejects(
      () => server.exec({ prompt: "hi", cwd: process.cwd() }),
      (err) => {
        assert.match(err.message, /Failed to start Codex CLI.*\(ENOENT\)/);
        assert.match(err.message, /CODEX_BIN/);
        assert.equal(err.cause?.code, "ENOENT");
        assert.equal(classifyError(err), "fatal");
        return true;
      },
    );
    assert.deepEqual(seenProviders, []);
  } finally {
    server.close();
  }
});

test("runDoctor reports env vars strictly as set/missing (never values or lengths) and flags missing CLI", async () => {
  const secretVal = "sk-super-secret-value-999999";
  const res = await runDoctor({
    CODEX_BIN: "missing-codex-doctor-9999",
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      providers: {
        p1: { baseUrl: "https://p1.example.com/v1", wireApi: "responses", model: "m1", keyEnv: ["PRESENT_KEY", "ABSENT_KEY"] },
      },
    }),
    PRESENT_KEY: secretVal,
  });
  assert.equal(res.ok, false);
  assert.match(res.output, /\[FAIL\] codex_cli:/);
  assert.match(res.output, /PRESENT_KEY=set/);
  assert.match(res.output, /ABSENT_KEY=missing/);
  assert.ok(!res.output.includes(secretVal), "doctor must never leak secret values");
  assert.ok(!res.output.includes(`len=${secretVal.length}`), "doctor must not print key length");
});

test("codex_review resolves reviewMode per fallback provider when primary fails with 503", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-review-fb-"));
  const mockPath = join(tempDir, "mock-review-fb.mjs");

  execFileSync("git", ["init", "-b", "main"], { cwd: tempDir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
  await writeFile(join(tempDir, "mod.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "mod.js"], { cwd: tempDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: tempDir });
  await writeFile(join(tempDir, "mod.js"), "export const v = 2;\n", "utf8");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const providers = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  } else if (msg.method === "thread/start") {
    const id = "thr_" + (++seq);
    providers.set(id, msg.params.model);
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "review/start") {
    const turnId = "turn_" + (++seq);
    send({ id: msg.id, result: { reviewThreadId: msg.params.threadId, turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "failed", error: { message: "503 Service Unavailable" } } } });
  } else if (msg.method === "turn/start") {
    const turnId = "turn_" + (++seq);
    const hasDiff = msg.params.input[0].text.includes("export const v = 2;");
    const model = providers.get(msg.params.threadId);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", text: "fb_diff=" + hasDiff + "|model=" + model } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "primary",
      fallbackOrder: ["primary", "fallback"],
      providers: {
        primary: {
          name: "PrimaryNative",
          baseUrl: "https://p.example.com/v1",
          wireApi: "responses",
          reviewMode: "native",
          model: "m-native",
          keyEnv: "P_KEY",
        },
        fallback: {
          name: "FallbackDiff",
          baseUrl: "https://f.example.com/v1",
          wireApi: "chat",
          reviewMode: "diff",
          model: "m-diff",
          keyEnv: "F_KEY",
        },
      },
    }),
    P_KEY: "secret_p_123",
    F_KEY: "secret_f_456",
  });

  try {
    const res = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: tempDir, uncommitted: true } },
    });
    assert.equal(res.result.isError, false);
    const text = res.result.content[0].text;
    assert.match(text, /\[Routing Notice\].*FallbackDiff/);
    assert.match(text, /fb_diff=true\|model=m-diff/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("CLI supports --version, --help, and symlinked bin execution", async () => {
  const pkg = JSON.parse(await readFile(resolve(SERVER_PATH, "../../package.json"), "utf8"));

  const verOut = execFileSync(process.execPath, [SERVER_PATH, "--version"], { encoding: "utf8" });
  assert.equal(verOut.trim(), pkg.version);

  const helpOut = execFileSync(process.execPath, [SERVER_PATH, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /--doctor/);
  assert.match(helpOut, /--version/);

  assert.equal(isDirectEntrypoint(pathToFileURL(SERVER_PATH).href, SERVER_PATH), true);
  assert.equal(isDirectEntrypoint(pathToFileURL(SERVER_PATH).href, undefined), false);

  const tempDir = await mkdtemp(join(tmpdir(), "codex-symlink-"));
  const linkPath = join(tempDir, "antigravity-codex-subagent");
  try {
    await symlink(SERVER_PATH, linkPath);
    assert.equal(isDirectEntrypoint(pathToFileURL(SERVER_PATH).href, linkPath), true);
    const symOut = execFileSync(process.execPath, [linkPath, "--version"], { encoding: "utf8" });
    assert.equal(symOut.trim(), pkg.version);
  } catch (err) {
    // Unprivileged Windows environments disallow file symlinks (EPERM); Linux/macOS CI exercises the real symlink.
    if (process.platform !== "win32" || err?.code !== "EPERM") throw err;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("version and package metadata stay synchronized across manifests and source", async () => {
  const root = resolve(SERVER_PATH, "../..");
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const plugin = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
  const serverJson = JSON.parse(await readFile(join(root, "server.json"), "utf8"));
  const serverSrc = await readFile(join(root, "src/server.mjs"), "utf8");
  const usageHtml = await readFile(join(root, "src/usage-app.html"), "utf8");

  assert.equal(plugin.version, pkg.version);
  assert.equal(serverJson.version, pkg.version);
  assert.equal(serverJson.name, pkg.mcpName);
  assert.equal(serverJson.packages[0].version, pkg.version);
  assert.equal(serverJson.packages[0].runtimeHint, "npx");
  assert.match(serverSrc, new RegExp(`const SERVER_VERSION = "${pkg.version.replaceAll(".", "\\.")}";`));
  assert.match(usageHtml, new RegExp(`version: "${pkg.version.replaceAll(".", "\\.")}"`));
});
