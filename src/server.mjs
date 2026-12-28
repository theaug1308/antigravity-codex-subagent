#!/usr/bin/env node
// antigravity-codex-subagent: zero-dep MCP stdio <-> `codex app-server --stdio` bridge.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

import {
  appendLedgerRecord,
  buildUsageRecord,
  formatUsageLines,
  resolveRoleEffort,
  ROLE_EFFORT,
  summarizeLedger,
} from "./ledger.mjs";
import { ProviderRouter } from "./providers.mjs";

const SERVER_NAME = "antigravity-codex-subagent";
const SERVER_VERSION = "2.0.0";
const SANDBOXES = new Set(["read-only", "workspace-write"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const ROLES = Object.keys(ROLE_EFFORT);
const MIN_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 600_000;

export function clampTimeout(ms, fallback = 180_000) {
  return typeof ms === "number" && Number.isFinite(ms)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(ms)))
    : fallback;
}

export const TOOLS = [
  {
    name: "codex_exec",
    description:
      "Delegate a subagent task to `codex app-server` using any configured OpenAI-compatible provider. Specify `role` (fixer/verify/reviewer/architect) to auto-select reasoning effort (medium/high/xhigh/max). Supports multi-turn `thread_id`, 429 key rotation, 503/timeout fallback, and token cost logging.",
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
      "Run an independent code review (`review/start`) via `codex app-server` on a Git repository's uncommitted changes, branch diff, or commit. Defaults to role `reviewer` (`xhigh` effort).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: { type: "string", description: "Path to the Git repository." },
        provider: { type: "string", description: "Optional provider profile ID from providers.json." },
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
    description:
      "Inspect the subagent token cost ledger (cached/uncached input tokens, output tokens, provider, model, effort, and cache-hit warnings).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "number", description: "Number of recent runs to list (default 20, max 100)." },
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

export function validateReviewArgs(args = {}, env = process.env) {
  const cwd = resolveDir(args?.cwd, true);
  if (args.base && args.commit) {
    throw new Error("Specify either `base` or `commit`, not both.");
  }
  let target;
  if (args.base) {
    target = { type: "baseBranch", branch: String(args.base) };
  } else if (args.commit) {
    target = { type: "commit", sha: String(args.commit) };
  } else if (typeof args.prompt === "string" && args.prompt.trim() && args.uncommitted === false) {
    target = { type: "custom", instructions: args.prompt.trim() };
  } else {
    target = { type: "uncommittedChanges" };
  }
  const defaultTimeout = clampTimeout(Number(env.CODEX_TIMEOUT_MS) || 180_000);
  return {
    cwd,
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

// ponytail: single shared `codex app-server --stdio` child per MCP host; pool per workspace only if heavy parallel load requires it.
export class CodexAppServer {
  constructor(env = process.env, router = ProviderRouter.fromEnvironment(env)) {
    this.env = env;
    this.router = router;
    this.child = null;
    this.ready = null;
    this.nextId = 1;
    this.pending = new Map();
    this.turns = new Map();
    this.threadMeta = new Map();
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

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.#onLine(line));
    child.stderr.on("data", () => {});

    const onExit = (reason) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = null;
      const err = new Error(`Codex app-server closed (${reason}).`);
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
      for (const [, t] of this.turns) t.reject(err);
      this.turns.clear();
    };
    child.on("error", (e) => onExit(e.message));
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

    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else waiter.resolve(msg.result);
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      if (msg.method.toLowerCase().includes("approval")) {
        this.#send({ id: msg.id, result: { decision: "decline" } });
      } else {
        this.#send({
          id: msg.id,
          error: { code: -32601, message: `Unsupported interactive request in MCP mode: ${msg.method}` },
        });
      }
      return;
    }

    const params = msg.params || {};
    const threadId = params.threadId || params.turn?.threadId;
    const tracker = threadId ? this.turns.get(threadId) : null;
    if (!tracker) return;

    if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
      tracker.deltas += params.delta;
    } else if (msg.method === "item/completed") {
      const text = formatItemText(params.item);
      if (text) tracker.items.push(text);
    } else if (msg.method === "thread/tokenUsage/updated" && params.tokenUsage?.last) {
      tracker.tokenUsage = params.tokenUsage.last;
    } else if (msg.method === "error") {
      tracker.lastError = params.error?.message || params.message || JSON.stringify(params);
    } else if (msg.method === "turn/completed") {
      this.turns.delete(threadId);
      const turn = params.turn || {};
      if (turn.status === "failed") {
        const detail = turn.error?.message || tracker.lastError || "Turn failed.";
        tracker.reject(new Error(detail));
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
      tracker.resolve({ text, tokenUsage: tracker.tokenUsage });
    }
  }

  async runTurn(threadId, startRpc, timeoutMs) {
    if (this.turns.has(threadId)) {
      throw new Error(`Thread ${threadId} already has an active turn.`);
    }
    let activeTurnId = null;
    let timer;
    const completion = new Promise((resolveTurn, rejectTurn) => {
      this.turns.set(threadId, {
        items: [],
        deltas: "",
        lastError: "",
        tokenUsage: null,
        resolve: resolveTurn,
        reject: rejectTurn,
      });
      timer = setTimeout(() => {
        this.turns.delete(threadId);
        if (activeTurnId) {
          this.rpc("turn/interrupt", { threadId, turnId: activeTurnId }).catch(() => {});
        }
        rejectTurn(new Error(`Codex turn timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
    });

    try {
      const started = await startRpc();
      activeTurnId = started?.turn?.id ?? null;
      return await completion;
    } catch (err) {
      this.turns.delete(threadId);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async #finalizeUsage({ providerMeta, role, effort, tokenUsage }) {
    if (!tokenUsage) return [];
    const record = buildUsageRecord({
      provider: providerMeta?.name,
      model: providerMeta?.model,
      role,
      effort,
      tokenUsage,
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

    const { threadId, text, tokenUsage, notices, resetNotice, providerMeta } = await this.router.execute(
      preferredProvider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta, rotated }) => {
        let activeThreadId = !rotated && cfg.threadId ? cfg.threadId : null;
        let threadResetNotice = null;
        if (rotated && cfg.threadId) {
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
          this.threadMeta.set(activeThreadId, { providerId: meta.id, cwd: cfg.cwd, sandbox: cfg.sandbox });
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
        return { threadId: activeThreadId, text: turnRes.text, tokenUsage: turnRes.tokenUsage, resetNotice: threadResetNotice };
      },
    );

    const usageLines = await this.#finalizeUsage({
      providerMeta,
      role: cfg.role,
      effort: cfg.effort,
      tokenUsage,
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

    const { text, tokenUsage, notices, providerMeta } = await this.router.execute(
      cfg.provider,
      effectiveModel,
      async ({ threadOverride }) => {
        const res = await this.rpc("thread/start", {
          cwd: cfg.cwd,
          sandbox: "read-only",
          approvalPolicy: "never",
          ephemeral: true,
          config: {
            ...(threadOverride.config || {}),
            model_reasoning_effort: cfg.effort,
          },
          ...(cfg.extraPrompt ? { developerInstructions: cfg.extraPrompt } : {}),
          ...(threadOverride.modelProvider ? { modelProvider: threadOverride.modelProvider } : {}),
          ...(threadOverride.model ? { model: threadOverride.model } : {}),
        });
        const threadId = res?.thread?.id;
        if (!threadId) throw new Error("Codex app-server did not return a thread id.");
        return this.runTurn(
          threadId,
          () => this.rpc("review/start", { threadId, target: cfg.target }),
          cfg.timeoutMs,
        );
      },
    );

    const usageLines = await this.#finalizeUsage({
      providerMeta,
      role: cfg.role,
      effort: cfg.effort,
      tokenUsage,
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
  }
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
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      try {
        let text;
        if (params?.name === "codex_exec") text = await backend.exec(params.arguments);
        else if (params?.name === "codex_review") text = await backend.review(params.arguments);
        else if (params?.name === "codex_ledger") text = await summarizeLedger(params.arguments?.limit, env);
        else return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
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

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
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
