#!/usr/bin/env node
// antigravity-codex-subagent: zero-dep MCP stdio <-> `codex app-server --stdio` bridge.

import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  appendLedgerRecord,
  buildUsageRecord,
  formatUsageLines,
  resolveCacheWarnThreshold,
  resolveLedgerPath,
  resolveRoleEffort,
  ROLE_EFFORT,
  summarizeLedger,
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
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_THREAD_META = 500;
const MAX_DIFF_BYTES = 200_000;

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

async function collectGitReviewPrompt(cwd, target, extraPrompt) {
  const runGit = (gitArgs) =>
    execFileAsync("git", gitArgs, { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true });

  let diffText = "";
  let label = "";
  if (target.type === "commit") {
    label = `commit ${target.sha}`;
    const { stdout } = await runGit(["show", "--no-color", target.sha]);
    diffText = stdout;
  } else if (target.type === "baseBranch") {
    label = `branch diff against ${target.branch}`;
    const { stdout } = await runGit(["diff", "--no-color", `${target.branch}...HEAD`]);
    diffText = stdout;
  } else if (target.type === "custom") {
    return `${target.instructions}\n\nDo not modify any files.`;
  } else {
    label = "uncommitted changes";
    const diffRes = await runGit(["diff", "--no-color", "HEAD"]).catch(() => runGit(["diff", "--no-color"]));
    const untrackedRes = await runGit(["ls-files", "--others", "--exclude-standard"]).catch(() => ({ stdout: "" }));
    const untracked = untrackedRes.stdout.trim();
    diffText = diffRes.stdout + (untracked ? `\n\nUntracked files:\n${untracked}\n` : "");
  }

  let truncatedNote = "";
  if (Buffer.byteLength(diffText, "utf8") > MAX_DIFF_BYTES) {
    diffText = Buffer.from(diffText, "utf8").subarray(0, MAX_DIFF_BYTES).toString("utf8");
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
    this.seenObservations = new Set();
  }

  #rememberThread(threadId, meta) {
    if (this.threadMeta.has(threadId)) this.threadMeta.delete(threadId);
    this.threadMeta.set(threadId, { ...meta, processGen: this.processGen });
    while (this.threadMeta.size > MAX_THREAD_META) {
      const oldest = this.threadMeta.keys().next().value;
      this.threadMeta.delete(oldest);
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
    const cmd = this.env.CODEX_NODE_SCRIPT ? process.execPath : this.env.CODEX_BIN || "codex";
    const args = this.env.CODEX_NODE_SCRIPT
      ? [this.env.CODEX_NODE_SCRIPT, "app-server", "--stdio"]
      : ["app-server", "--stdio"];

    const child = spawn(cmd, args, {
      env: this.router.childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.processGen += 1;

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.#onLine(line));
    child.stderr.on("data", () => {});

    const onExit = (errOrReason) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      this.threadMeta.clear();
      const err =
        errOrReason instanceof Error
          ? errOrReason
          : makeAmbiguousError(`Codex app-server closed (${errOrReason}).`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      for (const [, t] of this.turns) t.reject(err);
      this.turns.clear();
    };
    child.on("error", (e) => {
      if (e?.code === "ENOENT") {
        onExit(
          new Error(
            `Failed to start Codex CLI "${cmd}" (ENOENT). Ensure Codex CLI is installed, on PATH (or set CODEX_BIN to the executable path), and any interpreter/cwd exists.`,
            { cause: e },
          ),
        );
        return;
      }
      onExit(e.message);
    });
    child.on("close", (code) => onExit(`exit ${code}`));

    await this.rpc("initialize", {
      clientInfo: { name: SERVER_NAME, title: "Antigravity Codex Subagent", version: SERVER_VERSION },
    });
    this.#send({ method: "initialized", params: {} });
  }

  #send(payload) {
    if (!this.child?.stdin?.writable) throw new Error("Codex app-server stdin is not writable.");
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  rpc(method, params) {
    const id = this.nextId++;
    return new Promise((resolveRpc, rejectRpc) => {
      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc });
      try {
        this.#send({ id, method, params });
      } catch (err) {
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
        this.#send({ id: msg.id, error: { code: -32600, message: "Invalid request method." } });
      } else if (msg.method.toLowerCase().includes("approval")) {
        this.#send({ id: msg.id, result: { decision: "decline" } });
      } else {
        this.#send({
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
    if (tracker.turnId && eventTurnId && eventTurnId !== tracker.turnId) return;

    if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      tracker.deltas += params.delta;
    } else if (msg.method === "item/completed") {
      const text = formatItemText(params.item);
      if (text) tracker.items.push(text);
    } else if (msg.method === "thread/tokenUsage/updated" && params.tokenUsage?.last) {
      tracker.tokenUsage = params.tokenUsage.last;
    } else if (msg.method === "thread/compacted") {
      tracker.compacted = true;
    } else if (msg.method === "error") {
      tracker.lastError = params.error?.message || params.message || JSON.stringify(params);
      tracker.willRetry = Boolean(params.willRetry);
      const httpCode = params.error?.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode;
      if (httpCode) tracker.lastStatusCode = httpCode;
    } else if (msg.method === "turn/completed") {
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
        if (tracker.lastStatusCode) err.statusCode = tracker.lastStatusCode;
        if (tracker.willRetry) err.willRetry = true;
        if (turn.status === "interrupted") err.ambiguous = true;
        tracker.reject(err);
        return;
      }
      const fromTurn = Array.isArray(turn.items)
        ? turn.items.map(formatItemText).filter(Boolean).join("\n\n")
        : "";
      const text =
        tracker.items.join("\n\n").trim() ||
        fromTurn.trim() ||
        tracker.deltas.trim() ||
        "(Codex completed with empty output)";
      tracker.resolve({ text, tokenUsage: tracker.tokenUsage, compacted: tracker.compacted });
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
        deltas: "",
        lastError: "",
        lastStatusCode: null,
        willRetry: false,
        compacted: false,
        resolve: (value) => finish(true, value),
        reject: (err) => finish(false, err),
      };
      this.turns.set(threadId, tracker);

      const timer = setTimeout(() => {
        if (activeTurnId) {
          this.rpc("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
        }
        const err = new Error(`Codex turn timed out after ${timeoutMs}ms.`);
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
                this.rpc("turn/interrupt", { threadId, turnId }).catch(() => {});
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
    const effectiveModel = cfg.model ?? this.env.CODEX_DEFAULT_MODEL ?? null;

    const { threadId, text, tokenUsage, compacted, notices, resetNotice, providerMeta } = await this.router.execute(
      preferredProvider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta, rotated }) => {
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
          }
        } else if (rotated && cfg.threadId) {
          threadResetNotice = `[Routing Notice] Started new thread on "${meta.name}" because previous thread ${cfg.threadId} could not continue on its original key/provider.`;
        }

        if (!activeThreadId) {
          const res = await this.rpc("thread/start", {
            cwd: cfg.cwd,
            sandbox: cfg.sandbox,
            approvalPolicy: "never",
            ephemeral: cfg.ephemeral,
            ...threadOverride,
          });
          activeThreadId = res?.thread?.id;
          if (!activeThreadId) throw new Error("Codex app-server did not return a thread id.");
          this.#rememberThread(activeThreadId, {
            providerId: meta.id,
            slotIdx: meta.slotIdx,
            cwd: cfg.cwd,
            sandbox: cfg.sandbox,
          });
        }

        const turnRes = await this.runTurn(
          activeThreadId,
          () =>
            this.rpc("turn/start", {
              threadId: activeThreadId,
              approvalPolicy: "never",
              input: [{ type: "text", text: cfg.prompt }],
              ...(threadOverride.model ? { model: threadOverride.model } : {}),
              ...(cfg.effort ? { effort: cfg.effort } : {}),
            }),
          cfg.timeoutMs,
        );
        return {
          threadId: activeThreadId,
          text: turnRes.text,
          tokenUsage: turnRes.tokenUsage,
          compacted: turnRes.compacted,
          resetNotice: threadResetNotice,
        };
      },
      { allowAmbiguousFallback: cfg.sandbox === "read-only" },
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
    const effectiveModel = cfg.model ?? this.env.CODEX_DEFAULT_MODEL ?? null;
    let cachedDiffPrompt = null;

    const { text, tokenUsage, compacted, notices, providerMeta } = await this.router.execute(
      cfg.provider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta }) => {
        const reviewMode = this.router.resolveReviewMode(meta?.id ?? cfg.provider, cfg.mode, this.env);
        const diffPrompt =
          reviewMode === "diff"
            ? (cachedDiffPrompt ??= await collectGitReviewPrompt(cfg.cwd, cfg.target, cfg.extraPrompt))
            : null;
        const res = await this.rpc("thread/start", {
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
        });
        const threadId = res?.thread?.id;
        if (!threadId) throw new Error("Codex app-server did not return a thread id.");
        try {
          if (reviewMode === "diff") {
            return await this.runTurn(
              threadId,
              () =>
                this.rpc("turn/start", {
                  threadId,
                  approvalPolicy: "never",
                  effort: cfg.effort,
                  input: [{ type: "text", text: diffPrompt }],
                  ...(threadOverride.model ? { model: threadOverride.model } : {}),
                }),
              cfg.timeoutMs,
            );
          }
          return await this.runTurn(
            threadId,
            () => this.rpc("review/start", { threadId, target: cfg.target }),
            cfg.timeoutMs,
          );
        } finally {
          this.threadMeta.delete(threadId);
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
    this.child?.kill("SIGTERM");
    this.child = null;
    this.ready = null;
    this.threadMeta.clear();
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
    const { stdout } = await execFileAsync(codexBin, ["--version"], { windowsHide: true, timeout: 10_000 });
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
      } else {
        const parent = dirname(ledgerPath);
        mkdirSync(parent, { recursive: true });
        accessSync(parent, constants.W_OK);
      }
      checks.push({ name: "ledger", ok: true, detail: `writable (${ledgerPath})` });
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
      const html = readFileSync(USAGE_APP_PATH, "utf8");
      const contents = [{
        uri: USAGE_APP_URI,
        mimeType: USAGE_APP_MIME,
        text: html,
        _meta: { ui: { prefersBorder: false } },
      }];
      return { jsonrpc: "2.0", id, result: { contents } };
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
          text = await summarizeLedger(limit, env, { format: params.arguments?.format, poolHealth });
          const structuredContent = await summarizeLedgerData(limit, env, { poolHealth });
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
  antigravity-codex-subagent            Start the MCP stdio server
  antigravity-codex-subagent --doctor   Run offline configuration diagnostics
  antigravity-codex-subagent --version  Print server version
  antigravity-codex-subagent --help     Show this help message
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
  if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
    process.stdout.write(HELP_TEXT);
  } else if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
    process.stdout.write(`${SERVER_VERSION}\n`);
  } else if (cliArgs.includes("--doctor")) {
    const res = await runDoctor(process.env);
    process.stdout.write(`${res.output}\n`);
    process.exitCode = res.ok ? 0 : 1;
  } else {
    const { handle, close } = createMcpHandler();
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
      const res = await handle(msg);
      if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    });
    rl.on("close", close);
  }
}
