#!/usr/bin/env node
// antigravity-codex-subagent: zero-dep MCP stdio <-> `codex app-server --stdio` bridge.

import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  appendLedgerRecord,
  buildUsageRecord,
  formatLedgerSummary,
  formatUsageLines,
  resolveCacheWarnThreshold,
  resolveLedgerPath,
  resolveRoleEffort,
  ROLE_EFFORT,
  summarizeLedgerData,
} from "./ledger.mjs";
import { ProviderRouter } from "./providers.mjs";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "antigravity-codex-subagent";
const SERVER_VERSION = "0.3.1";
const USAGE_APP_URI = "ui://codex-subagent/usage.html";
const USAGE_APP_MIME = "text/html;profile=mcp-app";
const USAGE_APP_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "usage-app.html");
const SANDBOXES = new Set(["read-only", "workspace-write"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ROLES = Object.keys(ROLE_EFFORT);
const SIDE_EFFECT_ITEM_TYPES = new Set(["fileChange", "commandExecution", "mcpToolCall", "dynamicToolCall"]);
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;
const INIT_RPC_TIMEOUT_MS = 30_000;
const CONTROL_RPC_TIMEOUT_MS = 30_000;
const INTERRUPT_RPC_TIMEOUT_MS = 5_000;
const MAX_THREAD_META = 500;
const MAX_DIFF_BYTES = 200_000;
const MAX_OUTPUT_CHARS = 2_000_000;
const MAX_STDERR_CHARS = 4_096;

function findWindowsExecutable(bin, env) {
  const isFile = (p) => {
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const pathExtRaw = env.PATHEXT || env.PathExt || ".COM;.EXE;.BAT;.CMD";
  const exts = pathExtRaw
    .split(";")
    .map((e) => e.trim())
    .filter(Boolean);
  const hasExt = Boolean(extname(bin));

  if (bin.includes("\\") || bin.includes("/")) {
    if (isFile(bin)) return bin;
    if (!hasExt) {
      for (const ext of exts) {
        const candidate = `${bin}${ext}`;
        if (isFile(candidate)) return candidate;
      }
    }
    return null;
  }

  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path");
  const pathVal = pathKey ? env[pathKey] : "";
  if (!pathVal) return null;
  for (const rawDir of pathVal.split(delimiter)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    if (hasExt) {
      const candidate = join(dir, bin);
      if (isFile(candidate)) return candidate;
    } else {
      for (const ext of exts) {
        const lower = ext.toLowerCase();
        const candidateLower = join(dir, `${bin}${lower}`);
        if (isFile(candidateLower)) return candidateLower;
        if (ext !== lower) {
          const candidate = join(dir, `${bin}${ext}`);
          if (isFile(candidate)) return candidate;
        }
      }
    }
  }
  return null;
}

const UNSAFE_WIN_CMD_CHARS_RE = /[%"!&|<>^\r\n]/;

export function resolveCodexSpawn(codexBin, args, env = process.env, platform = process.platform) {
  if (platform !== "win32") {
    return { cmd: codexBin, args, spawnOptions: {} };
  }
  const resolved = findWindowsExecutable(codexBin, env);
  const target = resolved || codexBin;
  if (/\.(cmd|bat)$/i.test(target)) {
    if (!resolved && !existsSync(target)) {
      const err = new Error(`spawn ${codexBin} ENOENT`);
      err.code = "ENOENT";
      throw err;
    }
    if (UNSAFE_WIN_CMD_CHARS_RE.test(target)) {
      const err = new Error(
        `Refusing to execute Windows batch shim "${codexBin}" containing unsafe shell metacharacters.`,
      );
      err.code = "EINVAL";
      throw err;
    }
    const quoteArg = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const cmdLine = `"${[quoteArg(target), ...args.map((a) => (/[\s()]/.test(a) ? quoteArg(a) : a))].join(" ")}"`;
    return {
      cmd: env.ComSpec || env.COMSPEC || "cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", cmdLine],
      spawnOptions: { windowsVerbatimArguments: true },
    };
  }
  return { cmd: target, args, spawnOptions: {} };
}

export function clampTimeout(ms, fallback = 180_000) {
  return typeof ms === "number" && Number.isFinite(ms)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(ms)))
    : fallback;
}

export const TOOLS = [
  {
    name: "codex_exec",
    description:
      "Delegate a subagent task to `codex app-server` using any configured OpenAI-compatible provider. Specify `role` (fixer/verify/reviewer/architect) to auto-select reasoning effort (medium/high/xhigh/max). Supports multi-turn `thread_id`, rate-limit key rotation with cooldown, fallback routing, and cache-aware cost logging.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Self-contained instructions for the subagent." },
        role: {
          type: "string",
          enum: ROLES,
          description: "Subagent role: fixer (medium), verify (high), reviewer (xhigh), architect (max).",
        },
        provider: { type: "string", description: "Optional provider profile ID from providers.json." },
        thread_id: { type: "string", description: "Optional thread_id from a previous call to continue the same session." },
        cwd: { type: "string", description: "Working directory (used when starting a new thread)." },
        model: { type: "string", description: "Optional model override for the primary provider." },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description: "Sandbox mode (`read-only` default; `workspace-write` to let the subagent edit files).",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description: "Optional explicit reasoning effort (overrides role default).",
        },
        ephemeral: { type: "boolean", description: "Do not persist session files to disk (default true)." },
        timeout_ms: { type: "number", description: "Turn timeout in ms (5000..600000, default 180000)." },
      },
    },
  },
  {
    name: "codex_review",
    description:
      "Run an independent code review via `codex app-server` on a Git repository's uncommitted changes, branch diff, or commit. Defaults to role `reviewer` (`xhigh` effort). Uses `review/start` in `native` mode (default), or sends `git diff`/`git show` via `turn/start` in `diff` mode for providers that restrict `review/start`.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: { type: "string", description: "Path to the Git repository." },
        provider: { type: "string", description: "Optional provider profile ID from providers.json." },
        mode: {
          type: "string",
          enum: ["native", "diff"],
          description: "Review transport: `native` (`review/start`, default) or `diff` (`git diff`/`git show` via `turn/start`).",
        },
        prompt: { type: "string", description: "Custom review instructions." },
        uncommitted: { type: "boolean", description: "Review staged, unstaged, and untracked changes (default true)." },
        base: { type: "string", description: "Review diff against this base branch (mutually exclusive with `commit`)." },
        commit: { type: "string", description: "Review a specific commit SHA (mutually exclusive with `base`)." },
        model: { type: "string", description: "Optional model override." },
        timeout_ms: { type: "number", description: "Review timeout in ms (5000..600000, default 180000)." },
      },
    },
  },
  {
    name: "codex_ledger",
    _meta: {
      ui: { resourceUri: USAGE_APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex Usage" },
          { type: "global", title: "Codex Usage" },
        ],
      },
    },
    description:
      "Inspect the subagent token cost ledger, estimated spend/savings, cache warnings, and live key-pool health.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "number", description: "Number of recent runs to list (default 20, max 100, 0 for totals only)." },
        format: { type: "string", enum: ["text", "json"], description: "Output format (`text` default or `json`)." },
      },
    },
  },
];

export function validateExecArgs(args = {}, env = process.env) {
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error("`prompt` must be a non-empty string.");
  }
  const cwd = resolveDir(args.cwd, false);
  const sandbox = args.sandbox ?? env.CODEX_DEFAULT_SANDBOX ?? "read-only";
  if (!SANDBOXES.has(sandbox)) {
    throw new Error(`Invalid sandbox "${sandbox}". Allowed: read-only, workspace-write.`);
  }
  if (args.effort && !EFFORTS.has(args.effort)) {
    throw new Error(`Invalid effort "${args.effort}". Allowed: low, medium, high, xhigh, max.`);
  }
  const { role, effort } = resolveRoleEffort(args.role, args.effort, env.CODEX_DEFAULT_EFFORT);
  if (effort && !EFFORTS.has(effort)) {
    throw new Error(`Invalid effort "${effort}". Allowed: low, medium, high, xhigh, max.`);
  }
  const defaultTimeout = clampTimeout(Number(env.CODEX_TIMEOUT_MS) || 180_000);
  return {
    prompt: args.prompt,
    role,
    provider: typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : null,
    threadId: typeof args.thread_id === "string" && args.thread_id.trim() ? args.thread_id.trim() : null,
    cwd,
    hasExplicitCwd: typeof args.cwd === "string" && Boolean(args.cwd.trim()),
    model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : null,
    sandbox,
    effort: effort || undefined,
    ephemeral: args.ephemeral !== false,
    timeoutMs: clampTimeout(args.timeout_ms, defaultTimeout),
  };
}

function validateGitRef(value, label) {
  const ref = String(value).trim();
  if (!ref || ref.startsWith("-")) {
    throw new Error(`Invalid ${label} "${ref}".`);
  }
  return ref;
}

export function validateReviewArgs(args = {}, env = process.env) {
  const cwd = resolveDir(args?.cwd, true);
  if (args.base && args.commit) {
    throw new Error("Specify either `base` or `commit`, not both.");
  }
  let target;
  if (args.base) {
    target = { type: "baseBranch", branch: validateGitRef(args.base, "base") };
  } else if (args.commit) {
    target = { type: "commit", sha: validateGitRef(args.commit, "commit") };
  } else if (typeof args.prompt === "string" && args.prompt.trim() && args.uncommitted === false) {
    target = { type: "custom", instructions: args.prompt.trim() };
  } else {
    target = { type: "uncommittedChanges" };
  }
  if (args.mode !== undefined && args.mode !== "native" && args.mode !== "diff") {
    throw new Error(`Invalid mode "${args.mode}". Allowed: native, diff.`);
  }
  const defaultTimeout = clampTimeout(Number(env.CODEX_TIMEOUT_MS) || 180_000);
  return {
    cwd,
    mode: args.mode ?? null,
    role: "reviewer",
    effort: ROLE_EFFORT.reviewer,
    provider: typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : null,
    target,
    extraPrompt:
      target.type !== "custom" && typeof args.prompt === "string" && args.prompt.trim()
        ? args.prompt.trim()
        : null,
    model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : null,
    timeoutMs: clampTimeout(args.timeout_ms, defaultTimeout),
  };
}

function decodeUtf8Clean(buf) {
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 4 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    cont += 1;
  }
  if (end > 0 && cont > 0) {
    const lead = buf[end - 1];
    const expected = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (cont + 1 < expected) end -= 1;
    else end += cont;
  } else if (end > 0 && (buf[end - 1] & 0xc0) === 0xc0) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

function runGitBounded(gitArgs, cwd, maxBytes = MAX_DIFF_BYTES) {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn("git", gitArgs, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      if (truncated) return;
      if (totalBytes + chunk.length > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        totalBytes = maxBytes;
        truncated = true;
        child.kill("SIGTERM");
      } else {
        chunks.push(chunk);
        totalBytes += chunk.length;
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", rejectGit);
    child.on("close", (code) => {
      if (!truncated && code !== 0) {
        const err = new Error(stderr.trim() || `git ${gitArgs[0]} exited with code ${code}`);
        err.code = code;
        rejectGit(err);
        return;
      }
      resolveGit({ stdout: decodeUtf8Clean(Buffer.concat(chunks, totalBytes)), bytes: totalBytes, truncated });
    });
  });
}

async function collectGitReviewPrompt(cwd, target, extraPrompt) {
  let diffText = "";
  let label = "";
  let truncated = false;

  if (target.type === "commit") {
    label = `commit ${target.sha}`;
    const res = await runGitBounded(["show", "--no-color", target.sha], cwd, MAX_DIFF_BYTES);
    diffText = res.stdout;
    truncated = res.truncated;
  } else if (target.type === "baseBranch") {
    label = `branch diff against ${target.branch}`;
    const res = await runGitBounded(["diff", "--no-color", `${target.branch}...HEAD`], cwd, MAX_DIFF_BYTES);
    diffText = res.stdout;
    truncated = res.truncated;
  } else if (target.type === "custom") {
    return `${target.instructions}\n\nDo not modify any files.`;
  } else {
    label = "uncommitted changes";
    let diffRes;
    try {
      diffRes = await runGitBounded(["diff", "--no-color", "HEAD"], cwd, MAX_DIFF_BYTES);
    } catch {
      const staged = await runGitBounded(["diff", "--no-color", "--cached"], cwd, MAX_DIFF_BYTES).catch(() => ({
        stdout: "",
        bytes: 0,
        truncated: false,
      }));
      const rem = Math.max(0, MAX_DIFF_BYTES - staged.bytes);
      const unstaged = rem > 0
        ? await runGitBounded(["diff", "--no-color"], cwd, rem).catch(() => ({
            stdout: "",
            bytes: 0,
            truncated: false,
          }))
        : { stdout: "", bytes: 0, truncated: staged.truncated };
      diffRes = {
        stdout: [staged.stdout, unstaged.stdout].filter(Boolean).join("\n"),
        bytes: staged.bytes + unstaged.bytes,
        truncated: staged.truncated || unstaged.truncated,
      };
    }
    diffText = diffRes.stdout;
    truncated = diffRes.truncated;

    const untrackedRes = await runGitBounded(["ls-files", "--others", "--exclude-standard"], cwd, 64_000).catch(() => ({
      stdout: "",
    }));
    const untrackedFiles = untrackedRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (untrackedFiles.length && !truncated) {
      let budget = MAX_DIFF_BYTES - Buffer.byteLength(diffText, "utf8");
      const sections = [];
      for (const relPath of untrackedFiles) {
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const absPath = resolve(cwd, relPath);
        try {
          const buf = await readFile(absPath);
          const isBinary = buf.subarray(0, 8192).includes(0);
          let section;
          if (isBinary) {
            section = `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file ${relPath} not shown`;
          } else {
            const text = buf.toString("utf8");
            const lines = text.split(/\r?\n/);
            if (lines.length && lines[lines.length - 1] === "") lines.pop();
            const added = lines.map((l) => `+${l}`).join("\n");
            section = `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${added}`;
          }
          const secBytes = Buffer.byteLength(section, "utf8");
          if (secBytes > budget) {
            sections.push(decodeUtf8Clean(Buffer.from(section, "utf8").subarray(0, budget)));
            budget = 0;
            truncated = true;
            break;
          }
          sections.push(section);
          budget -= secBytes + 2;
        } catch {
          sections.push(`# Untracked file (unreadable): ${relPath}`);
        }
      }
      if (sections.length) {
        diffText = diffText ? `${diffText.trimEnd()}\n\n${sections.join("\n\n")}\n` : `${sections.join("\n\n")}\n`;
      }
    }
  }

  let truncatedNote = "";
  if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_BYTES) {
    diffText = decodeUtf8Clean(Buffer.from(diffText, "utf8").subarray(0, MAX_DIFF_BYTES));
    truncated = true;
  }
  if (truncated) {
    truncatedNote = `\n\n[Note: Diff truncated to ${MAX_DIFF_BYTES} bytes.]`;
  }

  const instructions =
    extraPrompt ||
    "Review the changes below for real bugs, security risks, race conditions, error-handling gaps, and regressions. Prioritize concrete, actionable findings with file paths and line numbers.";
  const body = diffText.trim() || "(No diff content found.)";
  return `${instructions}\nDo not run commands or modify files; review the provided diff directly.\n\nTarget: ${label}\n\n\`\`\`diff\n${body}\n\`\`\`${truncatedNote}`;
}

function resolveDir(raw, required) {
  if (!raw) {
    if (required) throw new Error("`cwd` is required.");
    return process.cwd();
  }
  if (typeof raw !== "string" || !raw.trim()) throw new Error("`cwd` must be a non-empty string.");
  const dir = resolve(raw);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`Directory does not exist: ${dir}`);
  }
  return dir;
}

function formatItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (item.type === "agentMessage" && typeof item.text === "string") return item.text;
  if (item.type === "exitedReviewMode" && item.review != null) {
    return typeof item.review === "string" ? item.review : JSON.stringify(item.review, null, 2);
  }
  return "";
}

function makeAmbiguousError(message) {
  const err = new Error(message);
  err.ambiguous = true;
  return err;
}

function extractCodexErrorMeta(errorObj) {
  const info = errorObj?.codexErrorInfo ?? null;
  let statusCode = null;
  if (info && typeof info === "object" && !Array.isArray(info)) {
    for (const value of Object.values(info)) {
      if (value && typeof value === "object" && Number.isFinite(Number(value.httpStatusCode))) {
        statusCode = Number(value.httpStatusCode);
        break;
      }
    }
  }
  return { statusCode, codexErrorInfo: info };
}

function addTokenUsage(acc, sample) {
  if (!sample || typeof sample !== "object" || Array.isArray(sample)) return acc;
  const hasInput = sample.inputTokens !== undefined && sample.inputTokens !== null && Number.isFinite(Number(sample.inputTokens));
  const hasCached = sample.cachedInputTokens !== undefined && sample.cachedInputTokens !== null && Number.isFinite(Number(sample.cachedInputTokens));
  const hasOutput = sample.outputTokens !== undefined && sample.outputTokens !== null && Number.isFinite(Number(sample.outputTokens));
  if (!hasInput && !hasOutput) return acc;
  const next = acc
    ? { ...acc }
    : {
        inputTokens: 0,
        cachedInputTokens: hasCached ? 0 : undefined,
        outputTokens: 0,
      };
  if (hasInput) next.inputTokens += Math.max(0, Math.floor(Number(sample.inputTokens)));
  if (hasCached) {
    next.cachedInputTokens = (next.cachedInputTokens ?? 0) + Math.max(0, Math.floor(Number(sample.cachedInputTokens)));
  }
  if (hasOutput) next.outputTokens += Math.max(0, Math.floor(Number(sample.outputTokens)));
  return next;
}

function diffTokenUsageTotals(latest, base) {
  if (!latest || typeof latest !== "object" || Array.isArray(latest)) return null;
  const inLatest = Number(latest.inputTokens);
  const outLatest = Number(latest.outputTokens ?? 0);
  if (!Number.isFinite(inLatest)) return null;
  const inBase = base && Number.isFinite(Number(base.inputTokens)) ? Number(base.inputTokens) : 0;
  const outBase = base && Number.isFinite(Number(base.outputTokens)) ? Number(base.outputTokens) : 0;
  if (inLatest < inBase || outLatest < outBase) return null;

  const hasCached = latest.cachedInputTokens !== undefined && latest.cachedInputTokens !== null && Number.isFinite(Number(latest.cachedInputTokens));
  const cachedBase = base && Number.isFinite(Number(base.cachedInputTokens)) ? Number(base.cachedInputTokens) : 0;
  const cachedDelta = hasCached ? Math.max(0, Math.floor(Number(latest.cachedInputTokens) - cachedBase)) : undefined;
  return {
    inputTokens: Math.max(0, Math.floor(inLatest - inBase)),
    ...(cachedDelta !== undefined ? { cachedInputTokens: cachedDelta } : {}),
    outputTokens: Math.max(0, Math.floor(outLatest - outBase)),
  };
}

function sandboxPolicyFor(sandbox) {
  return sandbox === "workspace-write" ? { type: "workspaceWrite" } : { type: "readOnly" };
}

// Single shared `codex app-server --stdio` child per MCP host.
export class CodexAppServer {
  constructor(env = process.env, router = ProviderRouter.fromEnvironment(env)) {
    this.env = env;
    this.router = router;
    this.cacheWarnThreshold = resolveCacheWarnThreshold(env);
    this.child = null;
    this.ready = null;
    this.processGen = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.turns = new Map();
    this.threadMeta = new Map();
    this.threadTokenTotals = new Map();
    this.retiredTurnIds = new Set();
    this.seenObservations = new Set();
    this.stderrTail = "";
  }

  #rememberThread(threadId, meta) {
    if (this.threadMeta.has(threadId)) this.threadMeta.delete(threadId);
    this.threadMeta.set(threadId, { ...meta, processGen: this.processGen });
    while (this.threadMeta.size > MAX_THREAD_META) {
      const oldest = this.threadMeta.keys().next().value;
      this.threadMeta.delete(oldest);
      this.threadTokenTotals.delete(oldest);
    }
  }

  #rememberTokenTotal(threadId, total) {
    if (!threadId || !total || typeof total !== "object") return;
    if (this.threadTokenTotals.has(threadId)) this.threadTokenTotals.delete(threadId);
    this.threadTokenTotals.set(threadId, total);
    while (this.threadTokenTotals.size > MAX_THREAD_META) {
      this.threadTokenTotals.delete(this.threadTokenTotals.keys().next().value);
    }
  }

  #retireTurnId(turnId) {
    if (!turnId) return;
    if (this.retiredTurnIds.has(turnId)) this.retiredTurnIds.delete(turnId);
    this.retiredTurnIds.add(turnId);
    while (this.retiredTurnIds.size > MAX_THREAD_META) {
      this.retiredTurnIds.delete(this.retiredTurnIds.values().next().value);
    }
  }

  async ensureStarted() {
    if (this.ready) return this.ready;
    this.ready = this.#spawnAndInit().catch((err) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  async #spawnAndInit() {
    const rawBin = this.env.CODEX_BIN || "codex";
    let child;
    try {
      const resolved = this.env.CODEX_NODE_SCRIPT
        ? { cmd: process.execPath, args: [this.env.CODEX_NODE_SCRIPT, "app-server", "--stdio"], spawnOptions: {} }
        : resolveCodexSpawn(rawBin, ["app-server", "--stdio"], this.router.childEnv);
      child = spawn(resolved.cmd, resolved.args, {
        env: this.router.childEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...resolved.spawnOptions,
      });
    } catch (e) {
      if (e?.code === "ENOENT") {
        throw new Error(
          `Failed to start Codex CLI "${rawBin}" (ENOENT). Ensure Codex CLI is installed, on PATH (or set CODEX_BIN to the executable path), and any interpreter/cwd exists.`,
          { cause: e },
        );
      }
      throw e;
    }
    this.child = child;
    this.processGen += 1;
    this.stderrTail = "";

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.#onLine(line));
    child.stderr.on("data", (chunk) => {
      this.stderrTail += chunk.toString("utf8");
      if (this.stderrTail.length > MAX_STDERR_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_CHARS);
      }
    });

    const onExit = (errOrReason) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.threadMeta.clear();
      this.threadTokenTotals.clear();
      this.retiredTurnIds.clear();
      const stderrSnippet = this.router.redact(this.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | "));
      const err =
        errOrReason instanceof Error
          ? errOrReason
          : makeAmbiguousError(
              `Codex app-server closed (${errOrReason})${stderrSnippet ? `: ${stderrSnippet}` : "."}`,
            );
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      for (const [, t] of this.turns) t.reject(err);
      this.turns.clear();
    };
    child.on("error", (e) => {
      if (e?.code === "ENOENT") {
        onExit(
          new Error(
            `Failed to start Codex CLI "${rawBin}" (ENOENT). Ensure Codex CLI is installed, on PATH (or set CODEX_BIN to the executable path), and any interpreter/cwd exists.`,
            { cause: e },
          ),
        );
        return;
      }
      onExit(e.message);
    });
    child.on("close", (code) => onExit(`exit ${code}`));

    const initTimeoutMs = clampTimeout(Number(this.env.CODEX_INIT_TIMEOUT_MS) || INIT_RPC_TIMEOUT_MS, INIT_RPC_TIMEOUT_MS);
    try {
      await this.rpc(
        "initialize",
        {
          clientInfo: { name: SERVER_NAME, title: "Antigravity Codex Subagent", version: SERVER_VERSION },
        },
        initTimeoutMs,
      );
      this.#send({ method: "initialized", params: {} });
    } catch (err) {
      if (this.child === child) {
        this.child = null;
        this.ready = null;
        this.threadMeta.clear();
        this.threadTokenTotals.clear();
        this.retiredTurnIds.clear();
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(err);
        }
        this.pending.clear();
      }
      try {
        child.kill("SIGTERM");
      } catch {}
      throw err;
    }
  }

  #send(payload) {
    if (!this.child?.stdin?.writable) throw new Error("Codex app-server stdin is not writable.");
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #safeSend(payload) {
    try {
      if (!this.child?.stdin?.writable) return false;
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  rpc(method, params, timeoutMs = CONTROL_RPC_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolveRpc, rejectRpc) => {
      const waiter = { resolve: resolveRpc, reject: rejectRpc, timer: null };
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.pending.get(id) !== waiter) return;
          this.pending.delete(id);
          const err = new Error(`Codex RPC "${method}" timed out after ${timeoutMs}ms.`);
          err.timedOut = true;
          rejectRpc(err);
        }, timeoutMs);
      }
      this.pending.set(id, waiter);
      try {
        this.#send({ id, method, params });
      } catch (err) {
        clearTimeout(waiter.timer);
        this.pending.delete(id);
        rejectRpc(err);
      }
    });
  }

  #onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!msg || typeof msg !== "object") return;

    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        if (msg.error.code !== undefined) err.code = msg.error.code;
        waiter.reject(err);
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      if (typeof msg.method !== "string") {
        this.#safeSend({ id: msg.id, error: { code: -32600, message: "Invalid request method." } });
      } else if (msg.method === "item/permissions/requestApproval") {
        this.#safeSend({ id: msg.id, result: { permissions: {} } });
      } else if (msg.method === "applyPatchApproval" || msg.method === "execCommandApproval") {
        this.#safeSend({ id: msg.id, result: { decision: "abort" } });
      } else if (msg.method.toLowerCase().includes("approval")) {
        this.#safeSend({ id: msg.id, result: { decision: "decline" } });
      } else {
        this.#safeSend({
          id: msg.id,
          error: { code: -32601, message: `Unsupported interactive request in MCP mode: ${msg.method}` },
        });
      }
      return;
    }

    if (typeof msg.method !== "string") return;

    const params = msg.params || {};
    const threadId = params.threadId || params.turn?.threadId;
    const tracker = threadId ? this.turns.get(threadId) : null;
    if (!tracker) return;

    const eventTurnId = params.turnId || params.turn?.id;
    if (eventTurnId && this.retiredTurnIds.has(eventTurnId)) return;
    if (tracker.turnId && eventTurnId && eventTurnId !== tracker.turnId) return;

    if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      if (tracker.deltas.length < MAX_OUTPUT_CHARS) {
        tracker.deltas += params.delta.slice(0, MAX_OUTPUT_CHARS - tracker.deltas.length);
      }
    } else if (msg.method === "item/started") {
      if (SIDE_EFFECT_ITEM_TYPES.has(params.item?.type)) {
        tracker.hadSideEffects = true;
      }
    } else if (msg.method === "item/completed") {
      if (params.item?.type === "contextCompaction") {
        tracker.compacted = true;
      }
      if (SIDE_EFFECT_ITEM_TYPES.has(params.item?.type)) {
        tracker.hadSideEffects = true;
      }
      const text = formatItemText(params.item);
      if (text && tracker.itemChars < MAX_OUTPUT_CHARS) {
        const chunk = text.slice(0, MAX_OUTPUT_CHARS - tracker.itemChars);
        tracker.items.push(chunk);
        tracker.itemChars += chunk.length;
      }
    } else if (msg.method === "thread/tokenUsage/updated" && params.tokenUsage) {
      if (params.tokenUsage.total && typeof params.tokenUsage.total === "object") {
        tracker.latestTotal = params.tokenUsage.total;
      }
      if (params.tokenUsage.last && typeof params.tokenUsage.last === "object") {
        tracker.accumulatedLast = addTokenUsage(tracker.accumulatedLast, params.tokenUsage.last);
      }
    } else if (msg.method === "thread/compacted") {
      tracker.compacted = true;
    } else if (msg.method === "error") {
      tracker.lastError = params.error?.message || params.message || JSON.stringify(params);
      tracker.willRetry = Boolean(params.willRetry);
      const { statusCode, codexErrorInfo } = extractCodexErrorMeta(params.error);
      if (statusCode) tracker.lastStatusCode = statusCode;
      if (codexErrorInfo !== null) tracker.lastCodexErrorInfo = codexErrorInfo;
    } else if (msg.method === "turn/completed") {
      this.#retireTurnId(eventTurnId || tracker.turnId);
      if (this.turns.get(threadId) === tracker) {
        this.turns.delete(threadId);
      }
      const turn = params.turn || {};
      if (turn.status !== "completed") {
        const detail =
          turn.error?.message ||
          tracker.lastError ||
          (turn.status === "interrupted" ? "Codex turn was interrupted." : `Turn ended with status "${turn.status ?? "unknown"}".`);
        const err = new Error(detail);
        const turnMeta = extractCodexErrorMeta(turn.error);
        const statusCode = turnMeta.statusCode ?? tracker.lastStatusCode;
        const codexErrorInfo = turnMeta.codexErrorInfo ?? tracker.lastCodexErrorInfo;
        if (statusCode) err.statusCode = statusCode;
        if (codexErrorInfo !== null) err.codexErrorInfo = codexErrorInfo;
        if (tracker.willRetry) err.willRetry = true;
        if (turn.status === "interrupted" || tracker.hadSideEffects) err.ambiguous = true;
        tracker.reject(err);
        return;
      }
      let tokenUsage = null;
      if (tracker.latestTotal) {
        tokenUsage = diffTokenUsageTotals(tracker.latestTotal, tracker.baseTotal) ?? tracker.accumulatedLast;
        this.#rememberTokenTotal(threadId, tracker.latestTotal);
      } else {
        tokenUsage = tracker.accumulatedLast;
      }
      const fromTurn = Array.isArray(turn.items)
        ? turn.items.map(formatItemText).filter(Boolean).join("\n\n")
        : "";
      const text =
        tracker.items.join("\n\n").trim() ||
        fromTurn.trim() ||
        tracker.deltas.trim() ||
        "(Codex completed with empty output)";
      tracker.resolve({ text, tokenUsage, compacted: tracker.compacted });
    }
  }

  runTurn(threadId, startRpc, timeoutMs) {
    if (this.turns.has(threadId)) {
      return Promise.reject(new Error(`Thread ${threadId} already has an active turn.`));
    }

    return new Promise((resolveTurn, rejectTurn) => {
      let settled = false;
      let startSent = false;
      let activeTurnId = null;

      const cleanup = () => {
        clearTimeout(timer);
        if (this.turns.get(threadId) === tracker) {
          this.turns.delete(threadId);
        }
      };

      const finish = (ok, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (ok) resolveTurn(value);
        else rejectTurn(value);
      };

      const tracker = {
        turnId: null,
        items: [],
        itemChars: 0,
        deltas: "",
        baseTotal: this.threadTokenTotals.get(threadId) || null,
        latestTotal: null,
        accumulatedLast: null,
        hadSideEffects: false,
        lastError: "",
        lastStatusCode: null,
        lastCodexErrorInfo: null,
        willRetry: false,
        compacted: false,
        resolve: (value) => finish(true, value),
        reject: (err) => finish(false, err),
      };
      this.turns.set(threadId, tracker);

      const timer = setTimeout(() => {
        if (activeTurnId) {
          this.#retireTurnId(activeTurnId);
          this.rpc("turn/interrupt", { threadId, turnId: activeTurnId }, INTERRUPT_RPC_TIMEOUT_MS).catch(() => {});
        }
        const err = new Error(`Codex turn timed out after ${timeoutMs}ms.`);
        err.timedOut = true;
        if (startSent) err.ambiguous = true;
        finish(false, err);
      }, timeoutMs);

      startSent = true;
      Promise.resolve()
        .then(() => startRpc())
        .then(
          (started) => {
            const turnId = started?.turn?.id ?? null;
            if (settled) {
              if (turnId) {
                this.#retireTurnId(turnId);
                this.rpc("turn/interrupt", { threadId, turnId }, INTERRUPT_RPC_TIMEOUT_MS).catch(() => {});
              }
              return;
            }
            activeTurnId = turnId;
            tracker.turnId = turnId;
          },
          (err) => {
            finish(false, err);
          },
        );
    });
  }

  async #finalizeUsage({ providerMeta, role, effort, tokenUsage, threadId, compacted, resetOrRotated }) {
    let isBaseline = true;
    if (threadId) {
      const key = `${providerMeta?.id || "codex-default"}|${providerMeta?.model || "default"}|${threadId}`;
      isBaseline = !this.seenObservations.has(key);
      if (this.seenObservations.has(key)) this.seenObservations.delete(key);
      this.seenObservations.add(key);
      if (this.seenObservations.size > MAX_THREAD_META) {
        this.seenObservations.delete(this.seenObservations.values().next().value);
      }
    }

    const hints = [];
    if (resetOrRotated) hints.push("provider/key rotated or thread reset");
    if (compacted) hints.push("context compacted");

    const pricing = this.router.getPricing(providerMeta?.id, providerMeta?.model);
    const record = buildUsageRecord({
      provider: providerMeta?.name,
      model: providerMeta?.model,
      role,
      effort,
      tokenUsage,
      pricing,
      isBaseline,
      cacheWarnThreshold: this.cacheWarnThreshold,
      cacheHint: hints.length ? hints.join("; ") : null,
    });
    await appendLedgerRecord(record, this.env).catch(() => {});
    return formatUsageLines(record);
  }

  async exec(rawArgs) {
    const cfg = validateExecArgs(rawArgs, this.env);
    await this.ensureStarted();

    const pinnedMeta = cfg.threadId ? this.threadMeta.get(cfg.threadId) : null;
    const preferredProvider = cfg.provider || pinnedMeta?.providerId || null;
    const effectiveModel = cfg.model ?? (this.router.enabled ? null : this.env.CODEX_DEFAULT_MODEL ?? null);
    const preferredSlotIdx =
      pinnedMeta && (!cfg.provider || cfg.provider === pinnedMeta.providerId) ? pinnedMeta.slotIdx : null;
    const allowAmbiguousFallback =
      cfg.sandbox === "read-only" && (!pinnedMeta || pinnedMeta.sandbox === "read-only");

    const { threadId, text, tokenUsage, compacted, notices, resetNotice, providerMeta } = await this.router.execute(
      preferredProvider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta, rotated }) => {
        await this.ensureStarted();
        let activeThreadId = null;
        let threadResetNotice = null;

        if (cfg.threadId && !rotated) {
          const sameProcess = pinnedMeta && pinnedMeta.processGen === this.processGen;
          const sameProvider = sameProcess && pinnedMeta.providerId === meta.id;
          const sameSlot = sameProcess && pinnedMeta.slotIdx === meta.slotIdx;
          if (!sameProcess || !sameProvider || !sameSlot) {
            const reason = !sameProcess
              ? "previous session is no longer loaded in app-server"
              : !sameProvider
                ? `provider changed (${pinnedMeta.providerId} -> ${meta.id})`
                : `active API key slot changed`;
            threadResetNotice = `[Routing Notice] Started new thread on "${meta.name}" because thread ${cfg.threadId} could not be reused (${reason}).`;
          } else {
            activeThreadId = cfg.threadId;
            this.#rememberThread(activeThreadId, {
              providerId: meta.id,
              slotIdx: meta.slotIdx,
              cwd: cfg.hasExplicitCwd ? cfg.cwd : pinnedMeta.cwd,
              sandbox: cfg.sandbox,
            });
          }
        } else if (rotated && cfg.threadId) {
          threadResetNotice = `[Routing Notice] Started new thread on "${meta.name}" because previous thread ${cfg.threadId} could not continue on its original key/provider.`;
        }

        if (!activeThreadId) {
          const res = await this.rpc(
            "thread/start",
            {
              cwd: cfg.cwd,
              sandbox: cfg.sandbox,
              approvalPolicy: "never",
              ephemeral: cfg.ephemeral,
              ...threadOverride,
            },
            Math.min(CONTROL_RPC_TIMEOUT_MS, cfg.timeoutMs),
          );
          activeThreadId = res?.thread?.id;
          if (!activeThreadId) throw new Error("Codex app-server did not return a thread id.");
          this.#rememberThread(activeThreadId, {
            providerId: meta.id,
            slotIdx: meta.slotIdx,
            cwd: cfg.cwd,
            sandbox: cfg.sandbox,
          });
        }

        let turnRes;
        try {
          turnRes = await this.runTurn(
            activeThreadId,
            () =>
              this.rpc(
                "turn/start",
                {
                  threadId: activeThreadId,
                  approvalPolicy: "never",
                  sandboxPolicy: sandboxPolicyFor(cfg.sandbox),
                  ...(cfg.hasExplicitCwd ? { cwd: cfg.cwd } : {}),
                  input: [{ type: "text", text: cfg.prompt }],
                  ...(threadOverride.model ? { model: threadOverride.model } : {}),
                  ...(cfg.effort ? { effort: cfg.effort } : {}),
                },
                cfg.timeoutMs,
              ),
            cfg.timeoutMs,
          );
        } catch (err) {
          if (err?.timedOut) {
            this.threadMeta.delete(activeThreadId);
            this.threadTokenTotals.delete(activeThreadId);
          }
          throw err;
        }
        return {
          threadId: activeThreadId,
          text: turnRes.text,
          tokenUsage: turnRes.tokenUsage,
          compacted: turnRes.compacted,
          resetNotice: threadResetNotice,
        };
      },
      { allowAmbiguousFallback, preferredSlotIdx },
    );

    const usageLines = await this.#finalizeUsage({
      providerMeta,
      role: cfg.role,
      effort: cfg.effort,
      tokenUsage,
      threadId,
      compacted,
      resetOrRotated: Boolean(resetNotice || notices.length),
    });
    const headerLines = [...notices, ...(resetNotice ? [resetNotice] : [])];
    const parts = [];
    if (headerLines.length) parts.push(headerLines.join("\n"));
    parts.push(`[thread_id: ${threadId}]`);
    parts.push(text);
    if (usageLines.length) parts.push(usageLines.join("\n"));
    return parts.join("\n\n");
  }

  async review(rawArgs) {
    const cfg = validateReviewArgs(rawArgs, this.env);
    await this.ensureStarted();
    const effectiveModel = cfg.model ?? (this.router.enabled ? null : this.env.CODEX_DEFAULT_MODEL ?? null);
    let cachedDiffPrompt = null;

    const { text, tokenUsage, compacted, notices, providerMeta } = await this.router.execute(
      cfg.provider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta }) => {
        await this.ensureStarted();
        const reviewMode = this.router.resolveReviewMode(meta?.id ?? cfg.provider, cfg.mode, this.env);
        const diffPrompt =
          reviewMode === "diff"
            ? (cachedDiffPrompt ??= await collectGitReviewPrompt(cfg.cwd, cfg.target, cfg.extraPrompt))
            : null;
        const res = await this.rpc(
          "thread/start",
          {
            cwd: cfg.cwd,
            sandbox: "read-only",
            approvalPolicy: "never",
            ephemeral: true,
            config: {
              ...(threadOverride.config || {}),
              model_reasoning_effort: cfg.effort,
            },
            ...(reviewMode === "native" && cfg.extraPrompt ? { developerInstructions: cfg.extraPrompt } : {}),
            ...(threadOverride.modelProvider ? { modelProvider: threadOverride.modelProvider } : {}),
            ...(threadOverride.model ? { model: threadOverride.model } : {}),
          },
          Math.min(CONTROL_RPC_TIMEOUT_MS, cfg.timeoutMs),
        );
        const threadId = res?.thread?.id;
        if (!threadId) throw new Error("Codex app-server did not return a thread id.");
        try {
          if (reviewMode === "diff") {
            return await this.runTurn(
              threadId,
              () =>
                this.rpc(
                  "turn/start",
                  {
                    threadId,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                    effort: cfg.effort,
                    input: [{ type: "text", text: diffPrompt }],
                    ...(threadOverride.model ? { model: threadOverride.model } : {}),
                  },
                  cfg.timeoutMs,
                ),
              cfg.timeoutMs,
            );
          }
          return await this.runTurn(
            threadId,
            () => this.rpc("review/start", { threadId, target: cfg.target }, cfg.timeoutMs),
            cfg.timeoutMs,
          );
        } finally {
          this.threadMeta.delete(threadId);
          this.threadTokenTotals.delete(threadId);
        }
      },
      { allowAmbiguousFallback: true },
    );

    const usageLines = await this.#finalizeUsage({
      providerMeta,
      role: cfg.role,
      effort: cfg.effort,
      tokenUsage,
      threadId: null,
      compacted,
      resetOrRotated: notices.length > 0,
    });
    const parts = [];
    if (notices.length) parts.push(notices.join("\n"));
    parts.push(text);
    if (usageLines.length) parts.push(usageLines.join("\n"));
    return parts.join("\n\n");
  }

  close() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    this.child?.kill("SIGTERM");
    this.child = null;
    this.ready = null;
    this.threadMeta.clear();
    this.threadTokenTotals.clear();
    this.retiredTurnIds.clear();
  }
}

export async function runDoctor(env = process.env) {
  const checks = [];
  let hasError = false;

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    ok: nodeMajor >= 20,
    detail: `v${process.versions.node}${nodeMajor >= 20 ? "" : " (requires >= 20)"}`,
  });
  if (nodeMajor < 20) hasError = true;

  const codexBin = env.CODEX_BIN || "codex";
  try {
    const resolved = resolveCodexSpawn(codexBin, ["--version"], env);
    const { stdout } = await execFileAsync(resolved.cmd, resolved.args, {
      env,
      windowsHide: true,
      timeout: 10_000,
      ...resolved.spawnOptions,
    });
    checks.push({ name: "codex_cli", ok: true, detail: stdout.trim() || codexBin });
  } catch (err) {
    hasError = true;
    checks.push({
      name: "codex_cli",
      ok: false,
      detail: `failed to run "${codexBin}" (${err.code || err.message})`,
    });
  }

  let router = null;
  try {
    router = ProviderRouter.fromEnvironment(env);
    if (!router.enabled) {
      checks.push({ name: "providers", ok: true, detail: "not configured (using ~/.codex/config.toml)" });
    } else {
      checks.push({
        name: "providers",
        ok: true,
        detail: `default=${router.defaultProvider} fallback=[${router.fallbackOrder.join(", ")}]`,
      });
      for (const [id, p] of router.providers) {
        const envStatus = p.envNames
          .map((n) => `${n}=${typeof env[n] === "string" && env[n].trim() ? "set" : "missing"}`)
          .join(", ");
        const reviewMode = router.resolveReviewMode(id, null, env);
        const ok = p.slots.length > 0;
        if (!ok) hasError = true;
        checks.push({
          name: `provider:${id}`,
          ok,
          detail: `model=${p.model} wire=${p.wireApi} reviewMode=${reviewMode} pricing=${p.pricing ? "configured" : "none"} env=[${envStatus}]`,
        });
      }
    }
  } catch (err) {
    hasError = true;
    checks.push({ name: "providers", ok: false, detail: err.message });
  }

  const ledgerPath = resolveLedgerPath(env);
  if (!ledgerPath) {
    checks.push({ name: "ledger", ok: true, detail: "disabled (CODEX_LEDGER_FILE=off)" });
  } else {
    try {
      if (existsSync(ledgerPath)) {
        if (statSync(ledgerPath).isDirectory()) {
          throw new Error("path is a directory");
        }
        accessSync(ledgerPath, constants.W_OK);
        checks.push({ name: "ledger", ok: true, detail: `writable (${ledgerPath})` });
      } else {
        let ancestor = dirname(ledgerPath);
        while (!existsSync(ancestor)) {
          const parent = dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
        }
        if (!existsSync(ancestor) || !statSync(ancestor).isDirectory()) {
          throw new Error(`parent directory cannot be created under ${ancestor}`);
        }
        accessSync(ancestor, constants.W_OK);
        const note = ancestor === dirname(ledgerPath) ? "" : "; parent will be created on first run";
        checks.push({ name: "ledger", ok: true, detail: `writable (${ledgerPath}${note})` });
      }
    } catch (err) {
      hasError = true;
      checks.push({ name: "ledger", ok: false, detail: `not writable: ${ledgerPath} (${err.code || err.message})` });
    }
  }

  const threshold = resolveCacheWarnThreshold(env);
  checks.push({ name: "cache_warn_threshold", ok: true, detail: String(threshold) });

  const lines = checks.map((c) => `[${c.ok ? "OK" : "FAIL"}] ${c.name}: ${c.detail}`);
  return { ok: !hasError, output: lines.join("\n"), checks };
}

export function createMcpHandler(env = process.env) {
  const router = ProviderRouter.fromEnvironment(env);
  const backend = new CodexAppServer(env, router);

  async function handle(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } };
    }
    const { id, method, params } = msg;
    if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-03-26",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "resources/list") {
      const resources = [{
        uri: USAGE_APP_URI,
        name: "Codex Subagent Usage",
        description: "Interactive token, cache hit, cost, and key-pool health dashboard.",
        mimeType: USAGE_APP_MIME,
        _meta: { ui: { prefersBorder: false } },
      }];
      return { jsonrpc: "2.0", id, result: { resources } };
    }
    if (method === "resources/read") {
      if (params?.uri !== USAGE_APP_URI) {
        return { jsonrpc: "2.0", id, error: { code: -32002, message: `Resource not found: ${params?.uri}` } };
      }
      try {
        const html = readFileSync(USAGE_APP_PATH, "utf8");
        const contents = [{
          uri: USAGE_APP_URI,
          mimeType: USAGE_APP_MIME,
          text: html,
          _meta: { ui: { prefersBorder: false } },
        }];
        return { jsonrpc: "2.0", id, result: { contents } };
      } catch (err) {
        return { jsonrpc: "2.0", id, error: { code: -32603, message: `Failed to read usage app resource: ${err.message}` } };
      }
    }
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      try {
        let text;
        if (params?.name === "codex_exec") text = await backend.exec(params.arguments);
        else if (params?.name === "codex_review") text = await backend.review(params.arguments);
        else if (params?.name === "codex_ledger") {
          const poolHealth = router.enabled ? router.getPoolHealth() : [];
          const limit = params.arguments?.limit;
          const structuredContent = await summarizeLedgerData(limit, env, { poolHealth });
          text = formatLedgerSummary(structuredContent, params.arguments?.format === "json" ? "json" : "text");
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent, isError: false } };
        } else {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
        }
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Error: ${router.redact(err.message)}` }], isError: true },
        };
      }
    }
    if (id === undefined) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { handle, close: () => backend.close() };
}

const HELP_TEXT = `${SERVER_NAME} v${SERVER_VERSION}
Zero-dependency MCP stdio bridge over \`codex app-server --stdio\`.

Usage:
  antigravity-codex-subagent              Start the MCP stdio server
  antigravity-codex-subagent --doctor     Run offline configuration diagnostics
  antigravity-codex-subagent --version    Print server version (-v)
  antigravity-codex-subagent --help       Show this help message (-h)
`;

export function isDirectEntrypoint(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const toReal = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return pathToFileURL(toReal(fileURLToPath(metaUrl))).href === pathToFileURL(toReal(argv1)).href;
}

if (isDirectEntrypoint()) {
  const cliArgs = process.argv.slice(2);
  const KNOWN_FLAGS = new Set(["--help", "-h", "--version", "-v", "--doctor"]);
  const unknownArgs = cliArgs.filter((arg) => !KNOWN_FLAGS.has(arg));
  if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
    process.stdout.write(HELP_TEXT);
  } else if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
  } else if (unknownArgs.length > 0) {
    process.stderr.write(`Unknown argument(s): ${unknownArgs.join(" ")}\n\n${HELP_TEXT}`);
    process.exitCode = 2;
  } else if (cliArgs.includes("--doctor")) {
    const res = await runDoctor(process.env);
    process.stdout.write(`${res.output}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } else {
    const { handle, close } = createMcpHandler();
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let inFlight = 0;
    let stdinClosed = false;
    const maybeClose = () => {
      if (stdinClosed && inFlight === 0) close();
    };
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } })}\n`);
        return;
      }
      inFlight += 1;
      try {
        const res = await handle(msg);
        if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch (err) {
        if (msg?.id !== undefined) {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: err?.message || "Internal error" } })}\n`,
          );
        }
      } finally {
        inFlight -= 1;
        maybeClose();
      }
    });
    rl.on("close", () => {
      stdinClosed = true;
      maybeClose();
    });
  }
}
