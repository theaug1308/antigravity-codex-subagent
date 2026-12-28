import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { clampTimeout, TOOLS, validateExecArgs, validateReviewArgs } from "../src/server.mjs";

const SERVER_PATH = resolve(fileURLToPath(new URL(".", import.meta.url)), "../src/server.mjs");

test("validation guards boundaries and defaults", () => {
  assert.equal(clampTimeout(10), 5_000);
  assert.equal(clampTimeout(999_999), 600_000);

  const execCfg = validateExecArgs({ prompt: "check auth", thread_id: "thr_1" }, {});
  assert.equal(execCfg.sandbox, "read-only");
  assert.equal(execCfg.threadId, "thr_1");
  assert.throws(() => validateExecArgs({ prompt: "x", sandbox: "danger-full-access" }, {}), /Invalid sandbox/);
  assert.throws(() => validateExecArgs({ prompt: "   " }, {}), /non-empty/);

  const revBase = validateReviewArgs({ cwd: process.cwd(), base: "main" }, {});
  assert.deepEqual(revBase.target, { type: "baseBranch", branch: "main" });
  assert.throws(() => validateReviewArgs({ cwd: process.cwd(), base: "main", commit: "abc" }, {}), /not both/);
});

test("MCP stdio <-> mock codex app-server handles multi-turn, approval decline, review, and errors", async () => {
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
    // Bridge declined approval -> finish turn cleanly instead of hanging
    const threadId = "thread_1";
    send({ method: "item/completed", params: { threadId, turnId: "turn_2", item: { type: "agentMessage", text: "decision=" + msg.result?.decision } } });
    send({ method: "turn/completed", params: { threadId, turn: { id: "turn_2", status: "completed", items: [] } } });
  }
});
`;
  await writeFile(mockPath, mockAppServer, "utf8");

  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, CODEX_NODE_SCRIPT: mockPath },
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
    assert.equal(init.result.serverInfo.version, "2.0.0");

    const list = await rpc(2, "tools/list");
    assert.equal(list.result.tools.length, TOOLS.length);

    // Turn 1 starts thread_1
    const t1 = await rpc(3, "tools/call", {
      name: "codex_exec",
      arguments: { prompt: "first", cwd: tempDir },
    });
    assert.equal(t1.result.isError, false);
    assert.match(t1.result.content[0].text, /\[thread_id: thread_1\]/);
    assert.match(t1.result.content[0].text, /turns=1:first/);

    // Turn 2 reuses thread_1 AND triggers approval auto-decline without hanging
    const t2 = await rpc(4, "tools/call", {
      name: "codex_exec",
      arguments: { prompt: "ASK_APPROVAL", thread_id: "thread_1" },
    });
    assert.equal(t2.result.isError, false);
    assert.match(t2.result.content[0].text, /decision=decline/);

    // Turn 3 proves multi-turn state stayed alive in the same app-server process
    const t3 = await rpc(5, "tools/call", {
      name: "codex_exec",
      arguments: { prompt: "third", thread_id: "thread_1" },
    });
    assert.match(t3.result.content[0].text, /turns=3:first\|ASK_APPROVAL\|third/);

    // Review via review/start + exitedReviewMode
    const rev = await rpc(6, "tools/call", {
      name: "codex_review",
      arguments: { cwd: tempDir, base: "main" },
    });
    assert.equal(rev.result.isError, false);
    assert.equal(rev.result.content[0].text, "Reviewed baseBranch");

    // Failed turn surfaces upstream error
    const fail = await rpc(7, "tools/call", {
      name: "codex_exec",
      arguments: { prompt: "FAIL_TURN", cwd: tempDir },
    });
    assert.equal(fail.result.isError, true);
    assert.match(fail.result.content[0].text, /upstream boom/);
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await rm(tempDir, { recursive: true, force: true });
  }
});
