import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMcpHandler } from "../src/server.mjs";
import {
  buildTuiArgs,
  checkPtySupport,
  extractPtyError,
  findRolloutBySessionId,
  isOversizedCliPrompt,
  MAX_CLI_PROMPT_BYTES_POSIX,
  MAX_CLI_PROMPT_CHARS_WIN,
  parseRolloutContent,
  spawnInPty,
  stripAnsi,
} from "../src/tui.mjs";

test("parseRolloutContent extracts cumulative multi-step usage, task_complete.last_agent_message, model, and side effects", () => {
  const fixture = [
    JSON.stringify({
      type: "session_meta",
      payload: { id: "sess-001", model_provider: "agy_p1_k1_abc", cwd: "/tmp/proj" },
    }),
    JSON.stringify({
      type: "turn_context",
      payload: { model: "model-alpha", effort: "xhigh", cwd: "/tmp/proj" },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: { type: "item_completed", item: { type: "commandExecution", id: "cmd_1" } },
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "intermediate note" }] },
    }),
    JSON.stringify({
      type: "token_usage_record",
      payload: {
        model: "model-alpha",
        usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 50 },
        turn_token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 50 },
        thread_token_usage: { input_tokens: 4000, cached_input_tokens: 1000, output_tokens: 50 },
      },
    }),
    JSON.stringify({
      type: "token_usage_record",
      payload: {
        model: "model-alpha",
        usage: { input_tokens: 6000, cached_input_tokens: 3000, output_tokens: 120 },
        turn_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 170 },
        thread_token_usage: { input_tokens: 10000, cached_input_tokens: 4000, output_tokens: 170 },
      },
    }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        last_agent_message: "Final review: High severity bug in src/auth.js:12",
      },
    }),
  ].join("\n");

  const parsed = parseRolloutContent(fixture);
  assert.equal(parsed.sessionId, "sess-001");
  assert.equal(parsed.modelProvider, "agy_p1_k1_abc");
  assert.equal(parsed.model, "model-alpha");
  assert.equal(parsed.completed, true);
  assert.equal(parsed.hadSideEffects, true);
  assert.equal(parsed.lastAgentMessage, "Final review: High severity bug in src/auth.js:12");
  assert.deepEqual(parsed.tokenUsage, { inputTokens: 10000, cachedInputTokens: 4000, outputTokens: 170 });

  // Trailing newline must not cause off-by-one skip when resuming from prior.lineCount
  const turn1WithNewline = `${fixture}\n`;
  const p1 = parseRolloutContent(turn1WithNewline);
  const turn2Appended = `${turn1WithNewline}${JSON.stringify({
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "Turn 2 resumed cleanly" },
  })}\n`;
  const p2 = parseRolloutContent(turn2Appended, { fromLine: p1.lineCount, baseTotal: p1.cumulativeTotal });
  assert.equal(p2.completed, true);
  assert.equal(p2.lastAgentMessage, "Turn 2 resumed cleanly");
});

test("parseRolloutContent and extractPtyError surface real 403/404/429 provider errors", () => {
  const errFixture = [
    JSON.stringify({ type: "session_meta", payload: { id: "sess-403", model_provider: "agy_p1_k1_x" } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "unexpected status 403 Forbidden: interactive client version required",
          codex_error_info: { http_connection_failed: { http_status_code: 403 } },
        },
      },
    }),
  ].join("\n");

  const parsed = parseRolloutContent(errFixture);
  assert.equal(parsed.completed, true);
  assert.equal(parsed.taskError.statusCode, 403);
  assert.match(parsed.taskError.message, /403 Forbidden: interactive client version required/);

  const ptyErr = extractPtyError("\x1b[31mError: unexpected status 404 Not Found: model not supported\x1b[0m\r\n");
  assert.equal(ptyErr.statusCode, 404);
  assert.match(ptyErr.message, /404 Not Found: model not supported/);
});

test("buildTuiArgs never puts oversized prompts in CLI argv on Windows or POSIX", () => {
  const bigWin = "x".repeat(MAX_CLI_PROMPT_CHARS_WIN + 500);
  assert.equal(isOversizedCliPrompt(bigWin, "win32"), true);
  const winBuilt = buildTuiArgs({
    model: "m1",
    sandbox: "read-only",
    cwd: "C:\\repo",
    effort: "xhigh",
    providerMeta: { id: "p1", name: "P1", baseUrl: "https://api.example.com/v1", wireApi: "responses", codexEnvKey: "__K1" },
    runtimeProviderId: "agy_p1_k1_1",
    prompt: bigWin,
    platform: "win32",
  });
  assert.equal(winBuilt.deliverViaStdin, true);
  assert.ok(!winBuilt.args.includes(bigWin), "oversized prompt must never appear in win32 argv");

  const bigPosix = "y".repeat(MAX_CLI_PROMPT_BYTES_POSIX + 1024);
  assert.equal(isOversizedCliPrompt(bigPosix, "linux"), true);
  const posixBuilt = buildTuiArgs({
    model: "m1",
    sandbox: "read-only",
    cwd: "/tmp/repo",
    effort: "xhigh",
    providerMeta: { id: "p1", name: "P1", baseUrl: "https://api.example.com/v1", wireApi: "responses", codexEnvKey: "__K1" },
    runtimeProviderId: "agy_p1_k1_1",
    prompt: bigPosix,
    platform: "linux",
  });
  assert.equal(posixBuilt.deliverViaStdin, true);
  assert.ok(!posixBuilt.args.includes(bigPosix), "oversized prompt must never appear in POSIX argv");

  // Leading-dash prompts (markdown bullets) must be preceded by `--` so clap never parses them as CLI flags
  const bulletPrompt = "- Fix edge case\n- Add regression test";
  const bulletBuilt = buildTuiArgs({
    model: "m1",
    sandbox: "read-only",
    cwd: "/tmp/repo",
    effort: "medium",
    providerMeta: null,
    runtimeProviderId: null,
    prompt: bulletPrompt,
    resumeThreadId: "01a2cb78-1111-2222-3333-444455556666",
    platform: "linux",
  });
  assert.equal(bulletBuilt.args[0], "resume");
  assert.equal(bulletBuilt.args.at(-3), "01a2cb78-1111-2222-3333-444455556666");
  assert.equal(bulletBuilt.args.at(-2), "--");
  assert.equal(bulletBuilt.args.at(-1), bulletPrompt);
});

test("TUI transport end-to-end: exec result/ledger, 429 key rotation, 404 model rotation, 403 error surfacing, timeout kill, and side-effect guard", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-tui-e2e-"));
  const codexHome = join(tempDir, "codex-home");
  const ledgerPath = join(tempDir, "ledger.jsonl");
  const rotPath = join(tempDir, "rotation.json");
  const mockTuiPath = join(tempDir, "mock-tui.mjs");

  const mockTuiScript = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
function getOpt(flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}
const configs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c" && args[i + 1]) configs.push(args[i + 1]);
}
const findCfg = (prefix) => {
  const hit = configs.find((c) => c.startsWith(prefix));
  return hit ? JSON.parse(hit.slice(prefix.length)) : null;
};
const model = getOpt("-m") || "default";
const sandbox = getOpt("-s") || "read-only";
const cwd = getOpt("-C") || process.cwd();
const effort = findCfg("model_reasoning_effort=") || "default";
const runtimeMp = findCfg("model_provider=");
const envKey = runtimeMp ? findCfg("model_providers." + runtimeMp + ".env_key=") : null;
const secret = envKey ? process.env[envKey] : "";

let prompt = "";
const flagsWithVal = new Set(["-m", "-s", "-a", "-C", "-c"]);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--") { prompt = args[i + 1] || ""; break; }
  if (flagsWithVal.has(args[i])) { i++; continue; }
  if (args[i].startsWith("-")) continue;
  if (args[i] === "resume") continue;
  prompt = args[i];
}

async function run(finalPrompt) {
  const sessDir = join(process.env.CODEX_HOME, "sessions", "2026", "12", "31");
  mkdirSync(sessDir, { recursive: true });
  const sid = "tui-sess-" + process.pid + "-" + Math.random().toString(36).slice(2, 6);
  const file = join(sessDir, "rollout-" + sid + ".jsonl");

  if (finalPrompt === "HANG_FOREVER") {
    writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { id: sid, model_provider: runtimeMp, cwd } }) + "\\n", "utf8");
    setInterval(() => {}, 1000);
    return;
  }

  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: sid, model_provider: runtimeMp, cwd } }),
    JSON.stringify({ type: "turn_context", payload: { model, effort, cwd } }),
  ];

  if (secret === "TUI_KEY_1_RATE_LIMITED") {
    lines.push(JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "unexpected status 429 Too Many Requests for " + secret,
          codex_error_info: { http_connection_failed: { http_status_code: 429 } },
        },
      },
    }));
    writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
    setInterval(() => {}, 1000);
    return;
  }

  if (finalPrompt === "ERR_403_REAL") {
    lines.push(JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "unexpected status 403 Forbidden: custom policy denied request",
          codex_error_info: { http_connection_failed: { http_status_code: 403 } },
        },
      },
    }));
    writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
    setInterval(() => {}, 1000);
    return;
  }

  if (finalPrompt === "SIDE_EFFECT_404") {
    lines.push(JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { type: "fileChange", id: "fc1" } } }));
    lines.push(JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "unexpected status 404 Not Found: model " + model + " is not supported",
          codex_error_info: { http_connection_failed: { http_status_code: 404 } },
        },
      },
    }));
    writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
    setInterval(() => {}, 1000);
    return;
  }

  if (model === "model-primary" && finalPrompt === "ROTATE_MODEL_404") {
    lines.push(JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        error: {
          message: "unexpected status 404 Not Found: model model-primary is not supported",
          codex_error_info: { http_connection_failed: { http_status_code: 404 } },
        },
      },
    }));
    writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
    setInterval(() => {}, 1000);
    return;
  }

  lines.push(JSON.stringify({
    type: "token_usage_record",
    payload: {
      model,
      usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 40 },
      turn_token_usage: { input_tokens: 1500, cached_input_tokens: 500, output_tokens: 60 },
      thread_token_usage: { input_tokens: 1500, cached_input_tokens: 500, output_tokens: 60 },
    },
  }));
  const reply = "tui_ok|model=" + model + "|sandbox=" + sandbox + "|effort=" + effort + "|len=" + finalPrompt.length + "|secret_echo=" + (finalPrompt.includes("LEAK_SECRET") ? secret : "clean");
  lines.push(JSON.stringify({
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: reply },
  }));
  writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
  // Real Codex TUI stays open after completing a turn until terminated by parent.
  setInterval(() => {}, 1000);
}

if (prompt) {
  run(prompt);
} else {
  process.stdout.write("TUI READY\\n");
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    if (buf.includes("\\x1b[201~") && buf.includes("\\r")) {
      const cleaned = buf.replace(/^.*\\x1b\\[200~/s, "").replace(/\\x1b\\[201~\\r.*$/s, "");
      run(cleaned);
    }
  });
}
`;
  await writeFile(mockTuiPath, mockTuiScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_TUI_SCRIPT: mockTuiPath,
    CODEX_LEDGER_FILE: ledgerPath,
    CODEX_ROTATION_STATE_FILE: rotPath,
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "tui-prov",
      providers: {
        "tui-prov": {
          name: "TuiProvider",
          baseUrl: "https://tui.example.com/v1",
          wireApi: "responses",
          transport: "tui",
          model: "model-primary",
          fallbackModels: ["model-fallback"],
          keyEnv: ["TUI_K1", "TUI_K2"],
        },
      },
    }),
    TUI_K1: "TUI_KEY_1_RATE_LIMITED",
    TUI_K2: "TUI_KEY_2_HEALTHY_SECRET",
  });

  try {
    // 1. 429 on key #1 rotates to key #2, then 404 on model-primary rotates to model-fallback, logs actual model + transport=tui
    const r1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "ROTATE_MODEL_404", role: "verify", sandbox: "workspace-write", cwd: tempDir } },
    });
    assert.equal(r1.result.isError, false);
    const out1 = r1.result.content[0].text;
    assert.match(out1, /hit 429 rate limit -> rotated to key #2 \(TUI_K2\)/);
    assert.match(out1, /model "model-primary" unavailable \(404\) -> rotated to fallback model "model-fallback"/);
    assert.match(out1, /tui_ok\|model=model-fallback\|sandbox=workspace-write\|effort=high/);
    assert.match(out1, /\[Usage\] provider=TuiProvider model=model-fallback rotated_from=model-primary transport=tui/);
    assert.ok(!out1.includes("TUI_KEY_1_RATE_LIMITED"));
    assert.ok(!out1.includes("TUI_KEY_2_HEALTHY_SECRET"));

    const ledgerRows = (await readFile(ledgerPath, "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0].model, "model-fallback");
    assert.equal(ledgerRows[0].rotatedFrom, "model-primary");
    assert.equal(ledgerRows[0].transport, "tui");
    assert.equal(ledgerRows[0].inputTokens, 1500);
    assert.equal(ledgerRows[0].cachedInputTokens, 500);
    assert.equal(ledgerRows[0].outputTokens, 60);

    // 2. Real 403 surfaces its exact upstream message (not generic failure)
    const r403 = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "ERR_403_REAL", cwd: tempDir } },
    });
    assert.equal(r403.result.isError, true);
    assert.match(r403.result.content[0].text, /403 Forbidden: custom policy denied request/);

    // 3. workspace-write turn with fileChange side effect before 404 aborts replay
    const rAmb = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SIDE_EFFECT_404", sandbox: "workspace-write", cwd: tempDir } },
    });
    assert.equal(rAmb.result.isError, true);
    assert.match(rAmb.result.content[0].text, /ambiguous/i);

    // 4. Timeout cleanly kills TUI process
    const rTimeout = await handler.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "HANG_FOREVER", timeout_ms: 5_000, cwd: tempDir } },
    });
    assert.equal(rTimeout.result.isError, true);
    assert.match(rTimeout.result.content[0].text, /timed out/i);

    // 5. Normal codex_exec output redacts secrets and findRolloutBySessionId never matches date folders
    const rLeak = await handler.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "- LEAK_SECRET bullet prompt", cwd: tempDir } },
    });
    assert.equal(rLeak.result.isError, false);
    assert.match(rLeak.result.content[0].text, /secret_echo=\[REDACTED_KEY\]/);
    assert.ok(!rLeak.result.content[0].text.includes("TUI_KEY_2_HEALTHY_SECRET"));

    const sessRoot = join(codexHome, "sessions");
    assert.equal(findRolloutBySessionId(sessRoot, "2026"), null);
    assert.equal(findRolloutBySessionId(sessRoot, "12"), null);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("codex_review hybrid rule on transport=tui: agentic default, explicit diff with oversized stdin delivery, native error, non-git fail-fast, custom without git, and reply redaction", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-tui-rev-"));
  const gitDir = join(tempDir, "repo");
  const nonGitDir = join(tempDir, "plain");
  const codexHome = join(tempDir, "codex-home");
  const mockTuiPath = join(tempDir, "mock-rev-tui.mjs");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(gitDir, { recursive: true });
  await mkdir(nonGitDir, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: gitDir });
  // Create a large untracked file (> 20 KB) so diff mode triggers oversized stdin delivery on win32
  await writeFile(join(gitDir, "large.txt"), `${"A".repeat(22_000)}\x1b[201~\nSECOND_LINE_AFTER_PASTE_MARKER\n`, "utf8");

  const mockScript = `
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const getOpt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const configs = [];
for (let i = 0; i < args.length; i++) if (args[i] === "-c" && args[i + 1]) configs.push(args[i + 1]);
const findCfg = (p) => { const h = configs.find((c) => c.startsWith(p)); return h ? JSON.parse(h.slice(p.length)) : null; };
const runtimeMp = findCfg("model_provider=");
const envKey = runtimeMp ? findCfg("model_providers." + runtimeMp + ".env_key=") : null;
const secret = envKey ? process.env[envKey] : "";
const cwd = getOpt("-C") || process.cwd();
const model = getOpt("-m") || "m";

let promptArg = "";
const fv = new Set(["-m", "-s", "-a", "-C", "-c"]);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--") { promptArg = args[i + 1] || ""; break; }
  if (fv.has(args[i])) { i++; continue; }
  if (args[i].startsWith("-")) continue;
  promptArg = args[i];
}

function finish(promptText, viaStdin) {
  const dir = join(process.env.CODEX_HOME, "sessions", "2026", "12", "31");
  mkdirSync(dir, { recursive: true });
  const sid = "rev-" + process.pid + "-" + Math.random().toString(36).slice(2, 6);
  const file = join(dir, "rollout-" + sid + ".jsonl");
  const hasGitDiffAsk = promptText.includes("git diff");
  const hasUntrackedAsk = promptText.includes("git ls-files --others");
  const hasSecondLine = promptText.includes("SECOND_LINE_AFTER_PASTE_MARKER");
  const lines = [
    JSON.stringify({ type: "session_meta", payload: { id: sid, model_provider: runtimeMp, cwd } }),
    JSON.stringify({ type: "token_usage_record", payload: { model, turn_token_usage: { input_tokens: 900, cached_input_tokens: 100, output_tokens: 30 } } }),
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "task_complete",
        last_agent_message: "viaStdin=" + viaStdin + "|gitDiff=" + hasGitDiffAsk + "|untracked=" + hasUntrackedAsk + "|afterMarker=" + hasSecondLine + "|len=" + promptText.length + "|secret=" + secret,
      },
    }),
  ];
  writeFileSync(file, lines.join("\\n") + "\\n", "utf8");
  setInterval(() => {}, 1000);
}

if (promptArg) {
  finish(promptArg, false);
} else {
  // Emit continuous spinner ticks every 80ms to verify max-wait timer prevents infinite debounce starvation.
  const spinner = setInterval(() => process.stdout.write("."), 80);
  let buf = "";
  process.stdin.on("data", (c) => {
    buf += c.toString("utf8");
    if (buf.includes("\\x1b[201~") && buf.includes("\\r")) {
      clearInterval(spinner);
      const cleaned = buf.replace(/^.*\\x1b\\[200~/s, "").replace(/\\x1b\\[201~\\r.*$/s, "");
      finish(cleaned, true);
    }
  });
}
`;
  await writeFile(mockTuiPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_TUI_SCRIPT: mockTuiPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "tui-rev",
      providers: {
        "tui-rev": {
          name: "TuiRev",
          baseUrl: "https://rev.example.com/v1",
          wireApi: "responses",
          transport: "tui",
          model: "rev-model",
          keyEnv: "REV_KEY",
        },
      },
    }),
    REV_KEY: "REV_SECRET_VALUE_999",
  });

  try {
    // 1. mode omitted -> agentic TUI review, labelled [Review Mode: agentic-tui], redacts secret from reply text
    const agentic = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: gitDir } },
    });
    assert.equal(agentic.result.isError, false);
    const out1 = agentic.result.content[0].text;
    assert.match(out1, /^\[Review Mode: agentic-tui\]/);
    assert.match(out1, /viaStdin=false\|gitDiff=true\|untracked=true/);
    assert.match(out1, /secret=\[REDACTED_KEY\]/);
    assert.ok(!out1.includes("REV_SECRET_VALUE_999"), "review reply must redact secrets");

    // 2. explicit mode="native" -> explicit unsupported error
    const nativeErr = await handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: gitDir, mode: "native" } },
    });
    assert.equal(nativeErr.result.isError, true);
    assert.match(nativeErr.result.content[0].text, /not supported for transport "tui"/);

    // 3. explicit mode="diff" -> pre-collected diff (and on win32 > 16KB delivered via stdin, never argv)
    const diffRes = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: gitDir, mode: "diff" } },
    });
    assert.equal(diffRes.result.isError, false);
    const outDiff = diffRes.result.content[0].text;
    assert.doesNotMatch(outDiff, /\[Review Mode: agentic-tui\]/);
    if (process.platform === "win32") {
      assert.match(outDiff, /viaStdin=true/);
      assert.match(outDiff, /afterMarker=true/);
    }
    assert.ok(!outDiff.includes("REV_SECRET_VALUE_999"));

    // 4. non-git cwd fails fast for uncommittedChanges, baseBranch, commit
    for (const extra of [{}, { base: "main" }, { commit: "HEAD" }]) {
      const nonGit = await handler.handle({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "codex_review", arguments: { cwd: nonGitDir, ...extra } },
      });
      assert.equal(nonGit.result.isError, true);
      assert.match(nonGit.result.content[0].text, /Directory is not a Git repository/);
    }

    // 5. custom target with prompt still runs agentically on non-git cwd
    const customRes = await handler.handle({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "codex_review", arguments: { cwd: nonGitDir, uncommitted: false, prompt: "Audit config files" } },
    });
    assert.equal(customRes.result.isError, false);
    assert.match(customRes.result.content[0].text, /^\[Review Mode: agentic-tui\]/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("spawnInPty live smoke check provides a real TTY on the current OS", async () => {
  const support = checkPtySupport();
  assert.equal(support.ok, true, `PTY helper should be available: ${support.detail}`);

  const child = spawnInPty(process.execPath, [
    "-e",
    "console.log('PTY_IS_TTY=' + Boolean(process.stdout.isTTY) + ' STRIPPED=' + String(process.env.AGY_PTY_ARGV_JSON)); process.exit(0);",
  ]);
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString("utf8"); });
  const code = await new Promise((res) => child.on("close", res));
  assert.equal(code, 0);
  const clean = stripAnsi(out);
  assert.match(clean, /PTY_IS_TTY=true/);
  assert.match(clean, /STRIPPED=undefined/);
});

test("TUI multi-turn resume preserves session_meta.model_provider, blocks concurrent turns on the same thread_id, and Windows .cmd shim forces stdin + CRT quoting", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-tui-resume-"));
  const codexHome = join(tempDir, "codex-home");
  const mockTuiPath = join(tempDir, "mock-resume-tui.mjs");
  const { resolveCodexSpawn } = await import("../src/server.mjs");

  const mockScript = `
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const isResume = args[0] === "resume";
const configs = [];
for (let i = 0; i < args.length; i++) if (args[i] === "-c" && args[i + 1]) configs.push(args[i + 1]);
const findCfg = (p) => { const h = configs.find((c) => c.startsWith(p)); return h ? JSON.parse(h.slice(p.length)) : null; };
const runtimeMp = findCfg("model_provider=");
const envKey = runtimeMp ? findCfg("model_providers." + runtimeMp + ".env_key=") : null;
const otherKeys = Object.keys(process.env).filter((k) => k.startsWith("__AGY_CODEX_KEY_") && k !== envKey);

let prompt = "";
let resumeId = null;
const fv = new Set(["-m", "-s", "-a", "-C", "-c"]);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--") { prompt = args[i + 1] || ""; break; }
  if (fv.has(args[i])) { i++; continue; }
  if (args[i].startsWith("-")) continue;
  if (args[i] === "resume") continue;
  if (isResume && !resumeId) { resumeId = args[i]; continue; }
  prompt = args[i];
}

const sessDir = join(process.env.CODEX_HOME, "sessions", "2027", "01", "02");
mkdirSync(sessDir, { recursive: true });
const sid = isResume ? resumeId : "019c0000-1111-2222-3333-444455556666";
const file = join(sessDir, "rollout-" + sid + ".jsonl");

if (isResume) {
  const firstLine = JSON.parse(readFileSync(file, "utf8").split(/\\r?\\n/)[0]);
  const expectedMp = firstLine.payload.model_provider;
  if (runtimeMp !== expectedMp) {
    // Real codex-cli 0.180.0 blocks on "Model provider unavailable" when runtimeProviderId changes!
    appendFileSync(file, JSON.stringify({
      type: "event_msg",
      payload: { type: "task_complete", error: { message: "Model provider unavailable: expected " + expectedMp + " got " + runtimeMp } },
    }) + "\\n", "utf8");
    setInterval(() => {}, 1000);
  } else {
    const delay = prompt === "SLOW_RESUME" ? 250 : 10;
    setTimeout(() => {
      appendFileSync(file, [
        JSON.stringify({ type: "token_usage_record", payload: { model: "m1", turn_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 50 } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "resumed_ok|otherKeys=" + otherKeys.length + "|prompt=" + prompt } }),
      ].join("\\n") + "\\n", "utf8");
    }, delay);
    setInterval(() => {}, 1000);
  }
} else {
  writeFileSync(file, [
    JSON.stringify({ type: "session_meta", payload: { id: sid, model_provider: runtimeMp, cwd: process.cwd() } }),
    JSON.stringify({ type: "token_usage_record", payload: { model: "m1", turn_token_usage: { input_tokens: 1200, cached_input_tokens: 0, output_tokens: 40 } } }),
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete", last_agent_message: "turn1_ok|otherKeys=" + otherKeys.length } }),
  ].join("\\n") + "\\n", "utf8");
  setInterval(() => {}, 1000);
}
`;
  await writeFile(mockTuiPath, mockScript, "utf8");

  const handler = createMcpHandler({
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_TUI_SCRIPT: mockTuiPath,
    CODEX_LEDGER_FILE: "off",
    CODEX_PROVIDERS_JSON: JSON.stringify({
      defaultProvider: "tp",
      providers: {
        tp: {
          name: "TuiMulti",
          baseUrl: "https://tp.example.com/v1",
          wireApi: "responses",
          transport: "tui",
          model: "m1",
          keyEnv: ["TK_A", "TK_B"],
        },
      },
    }),
    TK_A: "secret_tui_slot_a",
    TK_B: "secret_tui_slot_b",
  });

  try {
    const t1 = await handler.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "seed", cwd: tempDir } },
    });
    assert.equal(t1.result.isError, false);
    assert.match(t1.result.content[0].text, /turn1_ok\|otherKeys=0/);
    const tid = t1.result.content[0].text.match(/\[thread_id: ([^\]]+)\]/)[1];

    // Turn 2 reuses exact session_meta.model_provider and blocks overlapping Turn 3 on the same thread_id
    const slowTurn2 = handler.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "SLOW_RESUME", thread_id: tid, cwd: tempDir } },
    });
    await new Promise((r) => setTimeout(r, 40));
    const overlap = await handler.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codex_exec", arguments: { prompt: "CONCURRENT", thread_id: tid, cwd: tempDir } },
    });
    assert.equal(overlap.result.isError, true);
    assert.match(overlap.result.content[0].text, /already has an active turn/);

    const t2 = await slowTurn2;
    assert.equal(t2.result.isError, false);
    assert.match(t2.result.content[0].text, /resumed_ok\|otherKeys=0\|prompt=SLOW_RESUME/);

    // Windows .cmd shim quoting & metacharacter defense
    const fakeShim = join(tempDir, "codex.cmd");
    await writeFile(fakeShim, "@echo off\r\n", "utf8");
    assert.throws(
      () => resolveCodexSpawn(fakeShim, ["-m", "%__AGY_CODEX_KEY_1%"], { PATH: tempDir }, "win32"),
      /unsafe Windows cmd\.exe expansion/,
    );
    assert.throws(
      () => resolveCodexSpawn(fakeShim, ["--", "line1\nline2"], { PATH: tempDir }, "win32"),
      /unsafe Windows cmd\.exe expansion/,
    );
    const forceBuilt = buildTuiArgs({
      model: "m1",
      sandbox: "read-only",
      cwd: "C:\\My App (x86) .gemini",
      effort: "high",
      providerMeta: { id: "p", name: "Corp (Prod) & Co", baseUrl: "https://a.example.com/v1", wireApi: "responses", codexEnvKey: "__K1" },
      runtimeProviderId: "agy_p_k1_1",
      prompt: "hello&calc.exe %__AGY_CODEX_KEY_1%\nline2",
      platform: "win32",
      forceStdin: true,
    });
    assert.equal(forceBuilt.deliverViaStdin, true);
    assert.ok(!forceBuilt.args.some((a) => a.includes("calc.exe")), "forceStdin must keep prompt out of .cmd argv");
    assert.ok(forceBuilt.args.includes(`projects={${JSON.stringify("C:\\My App (x86) .gemini")}={trust_level="trusted"}}`));
    const safeCmdResolved = resolveCodexSpawn(fakeShim, forceBuilt.args, { PATH: tempDir }, "win32");
    assert.match(safeCmdResolved.args[4], /projects=\{/);
  } finally {
    handler.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
