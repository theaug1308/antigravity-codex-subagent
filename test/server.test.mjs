import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { clampTimeout, CodexAppServer, createMcpHandler, isDirectEntrypoint, resolveCodexSpawn, runDoctor, TOOLS, validateExecArgs, validateReviewArgs } from "../src/server.mjs";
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
    assert.equal(init.result.serverInfo.version, "0.4.0");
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
  assert.match(usageHtml, /Content-Security-Policy/);
  assert.match(usageHtml, /REFRESH_TIMEOUT_MS/);
});

test("mid-turn app-server crash respawns cleanly on read-only fallback and aborts fallback on workspace-write", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-crash-respawn-"));
  const mockPath = join(tempDir, "mock-crash.mjs");
  const flagPath = join(tempDir, "crashed-once");

  const mockScript = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thr_" + (++seq) } } });
  else if (msg.method === "turn/start") {
    const turnId = "turn_" + (++seq);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    if (msg.params.input[0].text === "CRASH_ONCE" && !existsSync(${JSON.stringify(flagPath)})) {
      writeFileSync(${JSON.stringify(flagPath)}, "1");
      process.stderr.write("fatal panic: simulated upstream crash\\n");
      process.exit(1);
    }
    send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", text: "recovered:" + msg.params.model } } });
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
      defaultProvider: "p1",
      fallbackOrder: ["p1", "p2"],
      providers: {
        p1: { name: "Primary", baseUrl: "https://p1.example.com/v1", wireApi: "responses", model: "m1", keyEnv: "K1" },
        p2: { name: "Fallback", baseUrl: "https://p2.example.com/v1", wireApi: "chat", model: "m2", keyEnv: "K2" },
      },
    }),
    K1: "secret_k1_aaa",
    K2: "secret_k2_bbb",
  });

  try {
    const res = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "CRASH_ONCE", sandbox: "read-only", cwd: tempDir } },
    });
    assert.equal(res.result.isError, false);
    assert.match(res.result.content[0].text, /recovered:m2/);
    assert.match(res.result.content[0].text, /simulated upstream crash/);
    assert.match(res.result.content[0].text, /switched to fallback provider "Fallback"/);

    // Reset flag and verify workspace-write does NOT replay after crash, then next call still respawns cleanly
    await rm(flagPath, { force: true });
    const ww = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "CRASH_ONCE", sandbox: "workspace-write", cwd: tempDir } },
    });
    assert.equal(ww.result.isError, true);
    assert.match(ww.result.content[0].text, /ambiguous/i);

    const next = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "OK_NOW", sandbox: "read-only", cwd: tempDir } },
    });
    assert.equal(next.result.isError, false);
    assert.match(next.result.content[0].text, /recovered:m1/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("thread_id reuse enforces sandboxPolicy on turn/start, ignores stale post-timeout events, and pins recovered key slots", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-sandbox-reuse-"));
  const mockPath = join(tempDir, "mock-sandbox.mjs");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") {
    send({ id: msg.id, result: { thread: { id: "thr_" + (++seq) } } });
  } else if (msg.method === "turn/start") {
    const turnId = "turn_" + (++seq);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    const policy = msg.params.sandboxPolicy?.type || "none";
    const model = msg.params.model || "none";
    send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId, item: { type: "agentMessage", text: "policy=" + policy + "|model=" + model + "|thr=" + msg.params.threadId } } });
    send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_DEFAULT_MODEL: "should-not-override-profile",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      providers: {
        p1: { name: "P1", baseUrl: "https://p1.example.com/v1", wireApi: "responses", model: "profile-model", keyEnv: "K1" },
      },
    }),
    K1: "secret_k1_1234",
  });

  try {
    const t1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "edit", sandbox: "workspace-write", cwd: tempDir } },
    });
    assert.equal(t1.result.isError, false);
    assert.match(t1.result.content[0].text, /policy=workspaceWrite\|model=profile-model\|thr=thr_1/);

    // Reuse thr_1 with default sandbox ("read-only") -> must send sandboxPolicy: { type: "readOnly" }
    const t2 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "verify", thread_id: "thr_1" } },
    });
    assert.equal(t2.result.isError, false);
    assert.match(t2.result.content[0].text, /policy=readOnly\|model=profile-model\|thr=thr_1/);

    // End-to-end test: stale turn/completed(interrupted) from timed-out turn_1 must NOT reject turn_2 while turn_2.turnId is null
    const staleMockPath = join(tempDir, "mock-stale.mjs");
    await writeFile(
      staleMockPath,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let turnSeq = 0;
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thr_s1" } } });
  else if (msg.method === "turn/start") {
    const t = "turn_" + (++turnSeq);
    if (turnSeq === 1) {
      send({ id: msg.id, result: { turn: { id: t, status: "inProgress" } } });
    } else {
      // Delay turn_2 start response while emitting late interrupted event from turn_1 first!
      send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: "turn_1", status: "interrupted", items: [] } } });
      setTimeout(() => {
        send({ id: msg.id, result: { turn: { id: t, status: "inProgress" } } });
        send({ method: "item/completed", params: { threadId: msg.params.threadId, turnId: t, item: { type: "agentMessage", text: "turn2_clean" } } });
        send({ method: "turn/completed", params: { threadId: msg.params.threadId, turn: { id: t, status: "completed", items: [] } } });
      }, 20);
    }
  } else if (msg.method === "turn/interrupt") {
    send({ id: msg.id, result: {} });
  }
});`,
      "utf8",
    );
    const server = new CodexAppServer({ CODEX_NODE_SCRIPT: staleMockPath, CODEX_LEDGER_FILE: "off", CODEX_PROVIDERS_FILE: "off" });
    try {
      await server.ensureStarted();
      const { thread } = await server.rpc("thread/start", { cwd: tempDir, sandbox: "read-only" });
      await assert.rejects(
        server.runTurn(thread.id, () => server.rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text: "t1" }] }), 40),
        /timed out/,
      );
      const t2Res = await server.runTurn(
        thread.id,
        () => server.rpc("turn/start", { threadId: thread.id, input: [{ type: "text", text: "t2" }] }),
        1000,
      );
      assert.equal(t2Res.text, "turn2_clean");
      assert.ok(server.retiredTurnIds.has("turn_1"));
    } finally {
      server.close();
    }
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("multi-step workspace-write aborts replay after fileChange, handles permissions approval, contextCompaction, and codexErrorInfo", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-multistep-"));
  const mockPath = join(tempDir, "mock-multistep.mjs");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
let permReply = null;
let permCtx = null;
let fallbackHits = 0;
const threadModel = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  } else if (msg.method === "thread/start") {
    const id = "thr_" + (++seq);
    threadModel.set(id, msg.params.model);
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "turn/start") {
    const { threadId, input } = msg.params;
    const text = input[0].text;
    const model = threadModel.get(threadId);
    const turnId = "turn_" + (++seq);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });

    if (text === "SIDE_EFFECT_THEN_503") {
      if (model === "m2") fallbackHits += 1;
      send({ method: "item/completed", params: { threadId, turnId, item: { id: "fc_1", type: "fileChange" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "Reached the retry limit for responses", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } } } } });
      return;
    }
    if (text === "CODEX_ERR_429_FB" && model === "m1") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "Reached the retry limit for responses", codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } } } });
      return;
    }
    if (text === "PERM_AND_COMPACT") {
      permCtx = { threadId, turnId };
      send({ id: 7001, method: "item/permissions/requestApproval", params: { threadId, turnId, itemId: "p1", permissions: {} } });
      return;
    }
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: "ok:" + model + "|fbHits=" + fallbackHits } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.id === 7001) {
    permReply = msg.result;
    const { threadId, turnId } = permCtx;
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "cc_1", type: "contextCompaction" } } });
    send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50 }, total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 50 } } } });
    send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: { inputTokens: 1500, cachedInputTokens: 300, outputTokens: 80 }, total: { inputTokens: 2500, cachedInputTokens: 500, outputTokens: 130 } } } });
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: "perm_keys=" + Object.keys(permReply || {}).join(",") } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      fallbackOrder: ["p1", "p2"],
      providers: {
        p1: { name: "P1", baseUrl: "https://p1.example.com/v1", wireApi: "responses", model: "m1", keyEnv: "K1" },
        p2: { name: "P2", baseUrl: "https://p2.example.com/v1", wireApi: "chat", model: "m2", keyEnv: "K2" },
      },
    }),
    K1: "secret_ms_111",
    K2: "secret_ms_222",
  });

  try {
    // 1. workspace-write with fileChange before 503 must abort automatic fallback replay
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SIDE_EFFECT_THEN_503", sandbox: "workspace-write", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, true);
    assert.match(r1.result.content[0].text, /ambiguous/i);

    // 2. read-only with codexErrorInfo 429 switches to fallback P2 (and proves P2 wasn't hit in step 1)
    const r2 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "CODEX_ERR_429_FB", sandbox: "read-only", cwd: tempDir } },
    });
    assert.equal(r2.result.isError, false);
    assert.match(r2.result.content[0].text, /ok:m2\|fbHits=0/);

    // 3. item/permissions/requestApproval gets { permissions: {} } and multi-step total tokens sum to 2500/500/130
    const r3 = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "PERM_AND_COMPACT", provider: "p2", cwd: tempDir } },
    });
    assert.equal(r3.result.isError, false);
    assert.match(r3.result.content[0].text, /perm_keys=permissions/);
    assert.match(r3.result.content[0].text, /input=2500 \(cached=500, uncached=2000, cache_hit=20\.0%\).*output=130/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("codex_review mode=diff includes untracked file contents and staged changes in unborn repos", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-unborn-diff-"));
  const mockPath = join(tempDir, "mock-unborn.mjs");
  execFileSync("git", ["init", "-b", "main"], { cwd: tempDir });
  await writeFile(join(tempDir, "staged.js"), "export const stagedSecretFix = 1;\n", "utf8");
  execFileSync("git", ["add", "staged.js"], { cwd: tempDir });
  await writeFile(join(tempDir, "brandnew.js"), "export const untrackedBody = 42;\n", "utf8");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thr_u" } } });
  else if (msg.method === "turn/start") {
    const prompt = msg.params.input[0].text;
    const ok = prompt.includes("stagedSecretFix = 1") && prompt.includes("untrackedBody = 42");
    send({ id: msg.id, result: { turn: { id: "turn_u", status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId: "thr_u", turnId: "turn_u", item: { type: "agentMessage", text: "both=" + ok } } });
    send({ method: "turn/completed", params: { threadId: "thr_u", turn: { id: "turn_u", status: "completed", items: [] } } });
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
    assert.match(res.result.content[0].text, /^both=true/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("Windows .cmd shim resolution, unknown CLI flags, non-mutating --doctor, and piped stdin EOF wait for in-flight RPCs", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-cli-edge-"));
  try {
    // 1. resolveCodexSpawn wraps .cmd shims on win32 and leaves missing bins untouched for ENOENT
    const fakeCmd = join(tempDir, "codex.cmd");
    await writeFile(fakeCmd, "@echo off\r\n", "utf8");
    const resolved = resolveCodexSpawn("codex", ["app-server", "--stdio"], { PATH: tempDir, PATHEXT: ".EXE;.CMD", ComSpec: "cmd.exe" }, "win32");
    assert.equal(resolved.cmd, "cmd.exe");
    assert.equal(resolved.spawnOptions.windowsVerbatimArguments, true);
    assert.match(resolved.args[4], /codex\.cmd/i);

    const missing = resolveCodexSpawn("definitely-not-there-bin", ["--version"], { PATH: tempDir, PATHEXT: ".EXE;.CMD" }, "win32");
    assert.equal(missing.cmd, "definitely-not-there-bin");

    assert.throws(
      () => resolveCodexSpawn(join(tempDir, "missing.cmd"), ["--version"], { PATH: tempDir }, "win32"),
      (err) => err?.code === "ENOENT",
    );
    const unsafeDir = join(tempDir, "a&%EVIL%^b");
    await writeFile(join(tempDir, "safe.cmd"), "@echo off\r\n", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(unsafeDir, { recursive: true });
    await writeFile(join(unsafeDir, "codex.cmd"), "@echo off\r\n", "utf8");
    assert.throws(
      () => resolveCodexSpawn(join(unsafeDir, "codex.cmd"), ["--version"], { PATH: tempDir }, "win32"),
      /unsafe shell metacharacters/,
    );

    // 2. Unknown CLI flags exit with code 2 instead of hanging on stdin
    let exitStatus = 0;
    try {
      execFileSync(process.execPath, [SERVER_PATH, "--docter"], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      exitStatus = err.status;
      assert.match(err.stderr.toString(), /Unknown argument/);
    }
    assert.equal(exitStatus, 2);

    // 3. --doctor does not create nonexistent ledger parent directories and never leaks raw sk- in keyEnv
    const nonexistentParent = join(tempDir, "never-created-dir", "ledger.jsonl");
    const doc = await runDoctor({
      CODEX_BIN: "missing-cli-9999",
      CODEX_LEDGER_FILE: nonexistentParent,
      CODEX_PROVIDERS_JSON: JSON.stringify({
        providers: { bad: { baseUrl: "https://a.example.com/v1", model: "m", keyEnv: "sk-leaked-secret-999999" } },
      }),
    });
    assert.ok(!doc.output.includes("sk-leaked-secret-999999"));
    assert.match(doc.output, /\[OK\] ledger:/);
    await assert.rejects(() => readFile(join(tempDir, "never-created-dir")));

    // 4. Piped stdin EOF waits for in-flight async tool call instead of killing app-server early
    const mockPath = join(tempDir, "mock-delay.mjs");
    await writeFile(
      mockPath,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/1.0" } });
  else if (msg.method === "thread/start") send({ id: msg.id, result: { thread: { id: "thr_d" } } });
  else if (msg.method === "turn/start") {
    send({ id: msg.id, result: { turn: { id: "turn_d", status: "inProgress" } } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId: "thr_d", turnId: "turn_d", item: { type: "agentMessage", text: "finished_after_eof" } } });
      send({ method: "turn/completed", params: { threadId: "thr_d", turn: { id: "turn_d", status: "completed", items: [] } } });
    }, 60);
  }
});`,
      "utf8",
    );
    const out = execFileSync(process.execPath, [SERVER_PATH], {
      input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "codex_exec", arguments: { prompt: "hi", cwd: tempDir } } })}\n`,
      env: { ...process.env, CODEX_NODE_SCRIPT: mockPath, CODEX_LEDGER_FILE: "off", CODEX_PROVIDERS_FILE: "off" },
      encoding: "utf8",
    });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.result.isError, false);
    assert.match(parsed.result.content[0].text, /finished_after_eof/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runDoctor reports offline model availability from persisted rotation state without probing or mutating disk", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-doc-rot-"));
  const rotPath = join(tempDir, "model-rotation.json");
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  await writeFile(
    rotPath,
    JSON.stringify({
      p1: { "model-a": { date: today, reason: "404 model not supported" } },
    }),
    "utf8",
  );
  try {
    const doc = await runDoctor({
      ...process.env,
      CODEX_LEDGER_FILE: "off",
      CODEX_ROTATION_STATE_FILE: rotPath,
      CODEX_PROVIDERS_JSON: JSON.stringify({
        defaultProvider: "p1",
        providers: {
          p1: {
            baseUrl: "https://a.example.com/v1",
            wireApi: "responses",
            transport: "tui",
            model: "model-a",
            fallbackModels: ["model-b", "model-c"],
            keyEnv: "DOC_K",
          },
        },
      }),
      DOC_K: "doc_secret_12345",
    });
    assert.match(doc.output, /transport=tui/);
    assert.match(doc.output, /models=\[model-a \(unavailable today\), model-b \(active\), model-c \(standby\)\]/);
    assert.match(doc.output, /reviewMode=agentic-tui/);
    assert.match(doc.output, /\[OK\] pty:/);
    assert.ok(!doc.output.includes("doc_secret_12345"));
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("codex_thread supports compact (before/after tokens), fork (keeps original intact), steer (mid-turn without cancel), and rejects tui unsupported paths", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-thread-ops-"));
  const mockPath = join(tempDir, "mock-thread-ops.mjs");

  const mockScript = `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const histories = new Map();
const activeTurns = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/4.0" } });
  } else if (msg.method === "thread/start") {
    const id = "thr_" + (++seq);
    histories.set(id, []);
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "thread/fork") {
    const src = msg.params.threadId;
    const id = "thr_fork_" + (++seq);
    histories.set(id, [...(histories.get(src) || [])]);
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "thread/compact/start") {
    const { threadId } = msg.params;
    const turnId = "compact_turn_" + (++seq);
    send({ id: msg.id, result: {} });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 1500, cachedInputTokens: 200, outputTokens: 80 },
          total: { inputTokens: 9500, cachedInputTokens: 1200, outputTokens: 280 },
        },
      },
    });
    send({ method: "item/completed", params: { threadId, turnId, item: { id: "cc1", type: "contextCompaction" } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.method === "turn/start") {
    const { threadId, input } = msg.params;
    const text = input[0].text;
    const turnId = "turn_" + (++seq);
    histories.get(threadId).push(text);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });

    if (text === "SLOW_STEERABLE") {
      const steered = [];
      const timer = setTimeout(() => {
        activeTurns.delete(threadId);
        send({
          method: "item/completed",
          params: { threadId, turnId, item: { type: "agentMessage", text: "finished_steered=" + steered.join("+") } },
        });
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
      }, 250);
      activeTurns.set(threadId, { turnId, steered, timer });
      return;
    }

    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 8000, cachedInputTokens: 1000, outputTokens: 200 },
          total: { inputTokens: 8000, cachedInputTokens: 1000, outputTokens: 200 },
        },
      },
    });
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { type: "agentMessage", text: "hist=" + histories.get(threadId).join("|") } },
    });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.method === "turn/steer") {
    const { threadId, expectedTurnId, input } = msg.params;
    const active = activeTurns.get(threadId);
    if (!active || active.turnId !== expectedTurnId) {
      send({ id: msg.id, error: { code: -32600, message: "turn mismatch" } });
      return;
    }
    active.steered.push(input[0].text);
    send({ id: msg.id, result: { turnId: active.turnId } });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_FILE: "off",
  });

  try {
    // 1. Start a persisted thread (ephemeral: false)
    const t1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "seed", ephemeral: false, cwd: tempDir } },
    });
    assert.equal(t1.result.isError, false);
    const origId = t1.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];

    // 2. Compact reports before (8000) -> after (1500) context input tokens
    const comp = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "compact", thread_id: origId } },
    });
    assert.equal(comp.result.isError, false);
    assert.match(comp.result.content[0].text, /before=8000 -> after=1500/);

    // 3. Fork creates a new thread inheriting history while original stays unchanged and usable
    const forked = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "fork", thread_id: origId } },
    });
    assert.equal(forked.result.isError, false);
    const forkId = forked.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    assert.notEqual(forkId, origId);

    const onFork = await handler.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "fork-branch", thread_id: forkId, cwd: tempDir } },
    });
    assert.match(onFork.result.content[0].text, /hist=seed\|fork-branch/);

    const onOrig = await handler.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "orig-branch", thread_id: origId, cwd: tempDir } },
    });
    assert.match(onOrig.result.content[0].text, /hist=seed\|orig-branch/);

    // 4. Mid-turn steering sends extra instruction without cancelling the running turn
    const slowPromise = handler.handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SLOW_STEERABLE", thread_id: origId, cwd: tempDir } },
    });
    await new Promise((r) => setTimeout(r, 40));
    const steerRes = await handler.handle({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "steer", thread_id: origId, prompt: "also check edge cases" } },
    });
    assert.equal(steerRes.result.isError, false);
    assert.match(steerRes.result.content[0].text, /Steered active turn/);

    const slowDone = await slowPromise;
    assert.equal(slowDone.result.isError, false);
    assert.match(slowDone.result.content[0].text, /finished_steered=also check edge cases/);

    // 5. Steering when no turn is active fails clearly
    const idleSteer = await handler.handle({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "steer", thread_id: origId, prompt: "too late" } },
    });
    assert.equal(idleSteer.result.isError, true);
    assert.match(idleSteer.result.content[0].text, /No active turn/);

    // 6. Forking an ephemeral thread gives actionable guidance
    const eph = await handler.handle({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "ephemeral-turn", cwd: tempDir } },
    });
    const ephId = eph.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    const ephFork = await handler.handle({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "fork", thread_id: ephId } },
    });
    assert.equal(ephFork.result.isError, true);
    assert.match(ephFork.result.content[0].text, /ephemeral: false/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }

  // 8. Multi-turn thread_id reuse stays intact across follow-ups when running on a daily fallback model
  const fbDir = await mkdtemp(join(tmpdir(), "codex-fb-reuse-"));
  const fbMock = join(fbDir, "mock-fb-reuse.mjs");
  const fbRot = join(fbDir, "rot.json");
  await writeFile(
    fbMock,
    `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const turnsByThread = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ id: msg.id, result: { userAgent: "mock/4.0" } });
  else if (msg.method === "thread/start") {
    const id = "thr_fb_" + (++seq);
    turnsByThread.set(id, { model: msg.params.model, count: 0 });
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "turn/start") {
    const { threadId } = msg.params;
    const entry = turnsByThread.get(threadId);
    const model = msg.params.model || entry.model;
    if (model === "m-primary") {
      const turnId = "t_" + (++seq);
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "404 Not Found: model m-primary is not supported" } } } });
      return;
    }
    entry.count += 1;
    const turnId = "t_" + (++seq);
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text: "model=" + model + "|turn=" + entry.count } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  }
});`,
    "utf8",
  );
  const fbHandler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: fbMock,
    CODEX_LEDGER_FILE: "off",
    CODEX_ROTATION_STATE_FILE: fbRot,
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p",
      providers: {
        p: {
          name: "DailyRotProv",
          baseUrl: "https://p.example.com/v1",
          wireApi: "responses",
          model: "m-primary",
          fallbackModels: ["m-fallback"],
          keyEnv: "FB_K",
        },
      },
    }),
    FB_K: "fb_secret_key_777",
  });
  try {
    const first = await fbHandler.handle({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "turn1", cwd: fbDir } },
    });
    assert.equal(first.result.isError, false);
    const fbThreadId = first.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    assert.match(first.result.content[0].text, /model=m-fallback\|turn=1/);

    const second = await fbHandler.handle({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "turn2", thread_id: fbThreadId, cwd: fbDir } },
    });
    assert.equal(second.result.isError, false);
    const secondThreadId = second.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    assert.equal(secondThreadId, fbThreadId, "reused thread_id must not reset when daily fallback model is steady");
    assert.match(second.result.content[0].text, /model=m-fallback\|turn=2/);
  } finally {
    fbHandler.close();
    await rm(fbDir, { recursive: true, force: true });
  }

  // 7. transport="tui" returns explicit unsupported errors for steer, compact, and fork (never faking them)
  const tuiHandler = createMcpHandler({
    ...process.env,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "t",
      providers: {
        t: { baseUrl: "https://t.example.com/v1", wireApi: "responses", transport: "tui", model: "m1", keyEnv: "TK" },
      },
    }),
    TK: "tui_only_secret_123",
  });
  try {
    for (const [action, extra] of [
      ["steer", { prompt: "adjust" }],
      ["compact", {}],
      ["fork", {}],
    ]) {
      const res = await tuiHandler.handle({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "codex_thread", arguments: { action, thread_id: "tui-sess-1", ...extra } },
      });
      assert.equal(res.result.isError, true);
      assert.match(res.result.content[0].text, /not supported for transport "tui"/);
    }
  } finally {
    tuiHandler.close();
  }
});

test("orchestrator skill, always-on rule, and README document the failure self-selection steps", async () => {
  const root = resolve(SERVER_PATH, "../..");
  const skill = await readFile(join(root, "skills/codex-orchestrator/SKILL.md"), "utf8");
  const rule = await readFile(join(root, "rules/AGENTS.md"), "utf8");
  const readme = await readFile(join(root, "README.md"), "utf8");

  for (const [label, doc] of [
    ["SKILL.md", skill],
    ["AGENTS.md", rule],
    ["README.md", readme],
  ]) {
    assert.match(doc, /--doctor/, `${label} must instruct running --doctor first`);
    assert.match(doc, /403[\s\S]{0,260}"tui"/i, `${label} must map 403 client checks to transport "tui"`);
    assert.match(doc, /spoof/i, `${label} must forbid spoofing headers or client identity`);
    assert.match(doc, /404[\s\S]{0,200}fallbackModels/i, `${label} must document 404 fallbackModels rotation`);
    assert.match(doc, /explicit[\s\S]{0,80}model[\s\S]{0,80}(?:never|not)[\s\S]{0,40}rotat|never rotate[\s\S]{0,80}explicit[\s\S]{0,40}model/i, `${label} must forbid rotating explicit model overrides`);
    assert.match(doc, /429[\s\S]{0,160}cooldown/i, `${label} must rely on 429 key-pool cooldown`);
    assert.match(doc, /actual[\s\S]{0,60}model[\s\S]{0,60}transport|model[\s\S]{0,30}transport[\s\S]{0,60}actually ran/i, `${label} must require reporting actual model and transport`);
    assert.match(doc, /credentials/i, `${label} must limit user escalation to credentials/account/payment or total failure`);
    assert.match(doc, /both transports[\s\S]{0,80}all configured models/i, `${label} must specify total-failure escalation`);
    assert.match(doc, /providers\.json[\s\S]{0,120}(?:preserve|keep|intact|non-destructive)/i, `${label} must require non-destructive providers.json edits`);
  }
});

test("JSON-RPC 2.0 notification compliance, null/unknown arguments rejection, MCP cancellation, wedged RPC recovery, UTF-8/bounded/symlink diff, compact ledger, uncached fork, and TDQS descriptions", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-audit-reg-"));
  const ledgerPath = join(tempDir, "ledger.jsonl");
  const mockPath = join(tempDir, "mock-audit.mjs");

  const mockScript = `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const threadInfo = new Map();
const activeTimers = new Map();
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "mock/audit" } });
  } else if (msg.method === "thread/start") {
    if (process.env.WEDGE_ONCE_FILE && !existsSync(process.env.WEDGE_ONCE_FILE)) {
      writeFileSync(process.env.WEDGE_ONCE_FILE, "1");
      // Intentionally never reply to thread/start to simulate a wedged app-server!
      return;
    }
    const id = "thr_aud_" + (++seq);
    const mp = msg.params.modelProvider;
    threadInfo.set(id, { mp, cfg: msg.params.config?.model_providers?.[mp] || null, turns: 0 });
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "thread/fork") {
    const id = "thr_forked_" + (++seq);
    const mp = msg.params.modelProvider;
    threadInfo.set(id, { mp, cfg: msg.params.config?.model_providers?.[mp] || null, turns: 0 });
    send({ id: msg.id, result: { thread: { id } } });
  } else if (msg.method === "thread/compact/start") {
    const { threadId } = msg.params;
    const turnId = "tc_" + (++seq);
    send({ id: msg.id, result: {} });
    send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 60 },
          total: { inputTokens: 6200, cachedInputTokens: 1200, outputTokens: 160 },
        },
      },
    });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.method === "turn/start") {
    const { threadId, input, model } = msg.params;
    const text = input[0].text;
    const turnId = "tu_" + (++seq);
    const info = threadInfo.get(threadId) || { mp: "missing", cfg: null, turns: 0 };

    if (text === "HANG_CANCEL") {
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
      const tm = setTimeout(() => {
        send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
      }, 10_000);
      activeTimers.set(turnId, { threadId, tm });
      return;
    }

    if (text === "ROTATE_404_KEEP_THREAD" && model === "m-old") {
      send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "404 Not Found: model m-old does not exist" } } } });
      return;
    }

    info.turns += 1;
    send({ id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({
      method: "thread/tokenUsage/updated",
      params: {
        threadId,
        turnId,
        tokenUsage: {
          last: { inputTokens: 5000, cachedInputTokens: 1000, outputTokens: 100 },
          total: { inputTokens: 5000 * info.turns, cachedInputTokens: 1000 * info.turns, outputTokens: 100 * info.turns },
        },
      },
    });
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          type: "agentMessage",
          text:
            "mp=" +
            Boolean(info.cfg?.env_key) +
            "|model=" +
            model +
            "|turns=" +
            info.turns +
            "|utf8=" +
            text.includes("UTF8_VIETNAMESE_OK") +
            "|trunc=" +
            text.includes("Diff truncated") +
            "|leakedSym=" +
            text.includes("SYMLINK_EXTERNAL_SECRET_PAYLOAD"),
        },
      },
    });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
  } else if (msg.method === "turn/interrupt") {
    const entry = activeTimers.get(msg.params.turnId);
    if (entry) {
      clearTimeout(entry.tm);
      activeTimers.delete(msg.params.turnId);
      send({ method: "turn/completed", params: { threadId: entry.threadId, turn: { id: msg.params.turnId, status: "interrupted", items: [] } } });
    }
    send({ id: msg.id, result: {} });
  }
});
`;
  await writeFile(mockPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    CODEX_LEDGER_FILE: ledgerPath,
    CODEX_ROTATION_STATE_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "p1",
      providers: {
        p1: {
          name: "AuditProv",
          baseUrl: "https://audit.example.com/v1",
          wireApi: "responses",
          reviewMode: "diff",
          model: "m-old",
          fallbackModels: ["m-new"],
          keyEnv: "AUD_KEY",
        },
      },
    }),
    AUD_KEY: "audit_secret_key_val_123",
  });

  try {
    // 1. JSON-RPC 2.0 notifications never receive responses; invalid envelopes & non-object arguments return proper codes
    assert.equal(await handler.handle({ jsonrpc: "2.0", method: "ping" }), null);
    assert.equal(await handler.handle({ jsonrpc: "2.0", method: "tools/list" }), null);
    const batchErr = await handler.handle([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    assert.equal(batchErr.error.code, -32600);
    const noMethodErr = await handler.handle({ jsonrpc: "2.0", id: 2 });
    assert.equal(noMethodErr.error.code, -32600);
    const badIdErr = await handler.handle({ jsonrpc: "2.0", id: { bad: true }, method: "ping" });
    assert.equal(badIdErr.error.code, -32600);
    assert.equal(badIdErr.id, null);
    const nullArgsErr = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: null },
    });
    assert.equal(nullArgsErr.error.code, -32602);

    // 2. Runtime additionalProperties: false and strict boolean/number checks
    assert.throws(() => validateExecArgs({ prompt: "hi", threadId: "typo" }, {}), /Unknown argument "threadId"/);
    assert.throws(() => validateExecArgs({ prompt: "hi", ephemeral: "false" }, {}), /`ephemeral` must be a boolean/);
    assert.throws(() => validateReviewArgs({ cwd: tempDir, uncommitted: false }, {}), /When `uncommitted` is false/);
    const badLedger = await handler.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "codex_ledger", arguments: { limit: -1 } },
    });
    assert.equal(badLedger.result.isError, true);
    assert.match(badLedger.result.content[0].text, /non-negative/);

    // 3. Same-slot in-call 404 model rotation preserves existing thread_id and multi-turn count
    const seed = await handler.handle({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "seed-turn", model: "m-old", ephemeral: false, cwd: tempDir } },
    });
    const tid = seed.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    assert.match(seed.result.content[0].text, /turns=1/);

    const rotatedKeep = await handler.handle({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "ROTATE_404_KEEP_THREAD", thread_id: tid, cwd: tempDir } },
    });
    assert.equal(rotatedKeep.result.isError, false);
    const tidAfter = rotatedKeep.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    assert.equal(tidAfter, tid, "same-slot 404 model rotation must preserve thread_id");
    assert.match(rotatedKeep.result.content[0].text, /model=m-new\|turns=2/);

    // 4. Compaction logs token spend to cost-ledger.jsonl
    const comp = await handler.handle({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "compact", thread_id: tid } },
    });
    assert.equal(comp.result.isError, false);
    const ledgerEntries = (await readFile(ledgerPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.ok(ledgerEntries.some((r) => r.effort === "compact" && r.outputTokens === 60), "compaction tokens must be recorded in ledger");

    // 5. Forking an uncached persisted thread (meta === null) still injects provider override
    const uncachedFork = await handler.handle({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "fork", thread_id: "persisted_from_disk_99" } },
    });
    assert.equal(uncachedFork.result.isError, false);
    const forkedId = uncachedFork.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];
    const runOnFork = await handler.handle({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "after-uncached-fork", thread_id: forkedId, cwd: tempDir } },
    });
    assert.equal(runOnFork.result.isError, false);
    assert.match(runOnFork.result.content[0].text, /mp=true/);

    // 6. MCP notifications/cancelled aborts in-flight turn immediately, suppresses response, and unlocks thread_id
    const cancelPromise = handler.handle({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "HANG_CANCEL", thread_id: tid, cwd: tempDir } },
    });
    await new Promise((r) => setTimeout(r, 40));
    // Mid-turn fork on active thread must be rejected before cancellation
    const midFork = await handler.handle({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "codex_thread", arguments: { action: "fork", thread_id: tid } },
    });
    assert.equal(midFork.result.isError, true);
    assert.match(midFork.result.content[0].text, /while a turn is in flight/);

    await handler.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 15 } });
    const cancelledRes = await cancelPromise;
    assert.equal(cancelledRes, null, "cancelled request must not emit a response");

    const afterCancel = await handler.handle({
      jsonrpc: "2.0",
      id: 17,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "unlocked-after-cancel", thread_id: tid, cwd: tempDir } },
    });
    assert.equal(afterCancel.result.isError, false);

    // 7. UTF-8 untracked filename, symlink non-dereference, & bounded oversized untracked file in codex_review diff mode
    const gitDir = join(tempDir, "utf8-repo");
    const outsideSecretFile = join(tempDir, "outside-secret.txt");
    await writeFile(outsideSecretFile, "SYMLINK_EXTERNAL_SECRET_PAYLOAD\n", "utf8");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(gitDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: gitDir });
    await writeFile(join(gitDir, "báo_cáo.txt"), "UTF8_VIETNAMESE_OK\n", "utf8");
    try {
      await symlink(outsideSecretFile, join(gitDir, "aaa_symlink.txt"));
    } catch (err) {
      if (process.platform !== "win32" || err?.code !== "EPERM") throw err;
    }
    await writeFile(join(gitDir, "zzz_huge.txt"), `${"H".repeat(350_000)}\n`, "utf8");
    const utf8Rev = await handler.handle({
      jsonrpc: "2.0",
      id: 18,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: gitDir, mode: "diff" } },
    });
    assert.equal(utf8Rev.result.isError, false);
    assert.match(utf8Rev.result.content[0].text, /utf8=true\|trunc=true\|leakedSym=false/);

    // 8. TDQS completeness invariants across all 4 tool definitions
    for (const tool of TOOLS) {
      assert.match(tool.description, /^(?:Execute|Review|Control|Read)\b/, `${tool.name} must start with imperative verb`);
      assert.match(tool.description, /Call this tool/i, `${tool.name} must state when to call`);
      assert.match(tool.description, /do not call it/i, `${tool.name} must state when not to call`);
      assert.match(
        tool.description,
        /Use `codex_[a-z]+` for[\s\S]+use `codex_[a-z]+`(?: or `codex_[a-z]+`)? instead when/i,
        `${tool.name} must disambiguate siblings`,
      );
      assert.match(tool.description, /Returns /i, `${tool.name} must describe return format`);
      assert.match(tool.description, /Common errors/i, `${tool.name} must describe common errors`);
    }
  } finally {
    handler.close();
  }

  // 9. Wedged thread/start timeout resets app-server child so the next call respawns and succeeds
  const wedgeFlag = join(tempDir, "wedged-once");
  const wedgeServer = new CodexAppServer({
    ...process.env,
    CODEX_NODE_SCRIPT: mockPath,
    WEDGE_ONCE_FILE: wedgeFlag,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_FILE: "off",
  });
  try {
    await assert.rejects(
      () => wedgeServer.exec({ prompt: "first", timeout_ms: 5_000, cwd: tempDir }),
      /timed out/,
    );
    const recovered = await wedgeServer.exec({ prompt: "second", timeout_ms: 5_000, cwd: tempDir });
    assert.match(recovered, /turns=1/);
  } finally {
    wedgeServer.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
