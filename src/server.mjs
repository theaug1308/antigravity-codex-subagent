#!/usr/bin/env node
// antigravity-codex-subagent: zero-dep MCP stdio <-> `codex app-server --stdio` bridge.

import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { lstat, open, readlink } from "node:fs/promises";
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
import { ProviderRouter, resolveRotationStatePath } from "./providers.mjs";
import { checkPtySupport, findRolloutBySessionId, resolveCodexSessionsRoot, runTuiTurn } from "./tui.mjs";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "antigravity-codex-subagent";
const SERVER_VERSION = "0.4.0";
const USAGE_APP_URI = "ui://codex-subagent/usage.html";
const USAGE_APP_MIME = "text/html;profile=mcp-app";
const USAGE_APP_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "usage-app.html");
const SANDBOXES = new Set(["read-only", "workspace-write"]);
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
const THREAD_ACTIONS = new Set(["compact", "fork", "steer"]);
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
const UNSAFE_WIN_CMD_ARG_CHARS_RE = /[\r\n%!]/;

function quoteWindowsCmdArg(raw) {
  const s = String(raw);
  if (UNSAFE_WIN_CMD_ARG_CHARS_RE.test(s)) {
    const err = new Error(
      "Refusing to pass unsafe Windows cmd.exe expansion or newline characters (%, !, CR, LF) in batch arguments.",
    );
    err.code = "EINVAL";
    throw err;
  }
  let crt = '"';
  let bs = 0;
  for (const ch of s) {
    if (ch === "\\") {
      bs += 1;
    } else if (ch === '"') {
      crt += `${"\\".repeat(bs * 2 + 1)}"`;
      bs = 0;
    } else {
      if (bs > 0) {
        crt += "\\".repeat(bs);
        bs = 0;
      }
      crt += ch;
    }
  }
  if (bs > 0) crt += "\\".repeat(bs * 2);
  crt += '"';

  // Escape shell metacharacters whenever cmd.exe's quote toggle is outside quotes (triple-caret survives both `cmd /c` and `.cmd` `%*` / `IF (...)`).
  let out = "";
  let inCmdQuote = false;
  for (const ch of crt) {
    if (ch === '"') {
      inCmdQuote = !inCmdQuote;
      out += ch;
    } else if (!inCmdQuote && /[&|<>()^]/.test(ch)) {
      out += `^^^${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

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
    const cmdLine = `"${[`"${target}"`, ...args.map(quoteWindowsCmdArg)].join(" ")}"`;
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
      "Execute a coding, debugging, verification, or architecture task in a Codex subagent over the configured `app-server` or interactive `tui` transport. Call this tool when delegating a new task, letting a subagent edit workspace files, or sending the next turn on a completed session `thread_id`; do not call it for standalone Git diff reviews, mid-turn steering, context compaction, or spend lookups. Use `codex_exec` for general prompts, file edits, and normal follow-up turns on a completed session `thread_id`; use `codex_review` instead when reviewing Git diffs or commits, and use `codex_thread` instead when compacting, forking, or steering an in-flight `app-server` turn. Returns text containing optional `[Routing Notice]` lines, `[thread_id: <id>]`, the redacted subagent reply, and `[Usage]` / `[Cache Warning]` lines. Common errors (`isError: true`): missing/invalid `prompt` or `cwd` (fix inputs); HTTP `403` client check on `app-server` (set provider `transport` to `\"tui\"`); HTTP `404` model error when `model` is explicitly set (omit `model` to allow `fallbackModels` rotation); all API keys in `429` cooldown (wait the reported retry ETA); ambiguous `workspace-write` timeout or post-edit failure (inspect workspace `git diff` before retrying).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description:
            "Required non-empty instructions for the Codex subagent (e.g., \"Fix null-header handling in src/auth.js and run unit tests\").",
        },
        role: {
          type: "string",
          enum: ROLES,
          description:
            "Optional preset that selects default reasoning effort when `effort` is omitted: `fixer` (`medium`), `verify` (`high`), `reviewer` (`xhigh`), or `architect` (`max`). Defaults to none (`CODEX_DEFAULT_EFFORT` or CLI default).",
        },
        provider: {
          type: "string",
          description:
            "Optional provider profile ID from `providers.json` (e.g., \"deepseek\"). Defaults to `CODEX_PROVIDER`, `defaultProvider`, or the pinned provider of `thread_id`.",
        },
        thread_id: {
          type: "string",
          description:
            "Optional session `thread_id` from a prior `codex_exec` or `codex_thread` `fork` call to continue conversation context (e.g., \"019c1a2b-...\"). Starts a fresh thread with a `[Routing Notice]` if the active provider, transport, or key slot changed.",
        },
        cwd: {
          type: "string",
          description:
            "Optional existing directory path for subagent execution (e.g., \"/repo/packages/api\"). Defaults to the pinned session directory when reusing `thread_id`, or the MCP server working directory.",
        },
        model: {
          type: "string",
          description:
            "Optional model name override for the primary provider profile (e.g., \"gpt-5-codex\"). Defaults to the provider profile active model (`CODEX_DEFAULT_MODEL` when `providers.json` is disabled); setting `model` disables automatic `fallbackModels` rotation on HTTP 404.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description:
            "Optional filesystem/command sandbox mode: `read-only` (default, or `CODEX_DEFAULT_SANDBOX`; safe for automatic retry/fallback) or `workspace-write` (allows file edits and commands; aborts automatic replay after side effects).",
        },
        effort: {
          type: "string",
          enum: ["low", "medium", "high", "xhigh", "max"],
          description:
            "Optional explicit reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`). Overrides the `role` default and `CODEX_DEFAULT_EFFORT`.",
        },
        ephemeral: {
          type: "boolean",
          description:
            "Optional session persistence flag (default `true`). Set `true` to discard `app-server` rollout files after completion; set `false` to persist rollouts on disk so the session `thread_id` can be branched via `codex_thread` (`action: \"fork\"`). Note: `tui` transport always writes local rollout files.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Optional turn timeout in milliseconds, clamped to `5000..600000` (default `180000`, or `CODEX_TIMEOUT_MS`, e.g., `300000` for large refactors).",
        },
      },
    },
  },
  {
    name: "codex_review",
    description:
      "Review uncommitted working-tree changes, a branch diff, a specific commit, or custom scope in `read-only` sandbox mode using a Codex subagent at `xhigh` reasoning effort. Call this tool for independent, single-turn code or security review of local changes; do not call it when the subagent needs to modify files or maintain a multi-turn session `thread_id`. Use `codex_review` for single-turn `read-only` Git or custom-scope reviews; use `codex_exec` instead when you need `workspace-write` edits, arbitrary shell workflows, or a reusable session `thread_id` for follow-up questions. Returns text with optional `[Routing Notice]` or `[Review Mode: agentic-tui]` header, redacted review findings, and `[Usage]` / `[Cache Warning]` lines (no `thread_id`). Common errors (`isError: true`): `cwd` is not a Git repository for Git targets (pass the repo root, or set `uncommitted: false` with `prompt` for non-Git review); both `base` and `commit` provided (pass only one); `review/start` unsupported by upstream on `app-server` or `mode: \"native\"` requested on `tui` (retry with `mode: \"diff\"`); all API keys in `429` cooldown (wait the reported retry ETA).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          description:
            "Required path to an existing directory to review (must be inside a Git repository unless `uncommitted` is `false` and `prompt` is non-empty, e.g., \"/workspace/my-repo\").",
        },
        provider: {
          type: "string",
          description:
            "Optional provider profile ID from `providers.json` (e.g., \"openrouter\"). Defaults to `CODEX_PROVIDER` or `defaultProvider`.",
        },
        mode: {
          type: "string",
          enum: ["native", "diff"],
          description:
            "Optional review execution mode: `native` (`review/start`, default on `app-server` unless overridden by `CODEX_REVIEW_MODE` or provider `reviewMode`; unsupported on `tui`) or `diff` (sends pre-collected `git diff`/`git show` capped at 200 KB). Omit on `tui` transport to run an agentic read-only TUI review.",
        },
        prompt: {
          type: "string",
          description:
            "Optional review instructions (e.g., \"Focus on race conditions and SQL injection\"). Appended as extra focus for Git targets, or used as the sole custom review scope when `uncommitted` is `false` and neither `base` nor `commit` is set.",
        },
        uncommitted: {
          type: "boolean",
          description:
            "Optional flag to review staged, unstaged, and untracked working-tree changes (default `true` when `base` and `commit` are omitted). Set `false` together with `prompt` (and without `base`/`commit`) to run a custom non-Git review.",
        },
        base: {
          type: "string",
          description:
            "Optional base branch or Git ref to diff `base...HEAD` against (e.g., \"main\" or \"origin/release\"). Must not start with `-`; mutually exclusive with `commit`.",
        },
        commit: {
          type: "string",
          description:
            "Optional single commit SHA or ref to inspect via `git show` (e.g., \"a1b2c3d\" or \"HEAD~1\"). Must not start with `-`; mutually exclusive with `base`.",
        },
        model: {
          type: "string",
          description:
            "Optional model name override for the primary provider profile (e.g., \"deepseek-reasoner\"). Defaults to the provider profile active model; setting `model` disables automatic `fallbackModels` rotation on HTTP 404.",
        },
        timeout_ms: {
          type: "number",
          description:
            "Optional review timeout in milliseconds, clamped to `5000..600000` (default `180000`, or `CODEX_TIMEOUT_MS`).",
        },
      },
    },
  },
  {
    name: "codex_thread",
    description:
      "Control an existing `app-server` session `thread_id` by compacting context in place (`compact`), branching a persisted session into a new `thread_id` (`fork`), or injecting guidance into a running turn (`steer`). Call this tool only to manage an existing `app-server` session `thread_id` returned by `codex_exec`; do not call it to start a new session, send a normal turn after a turn has already completed, or operate on `tui` transport sessions. Use `codex_thread` for in-place context compaction, non-destructive session branching, or mid-turn steering of an active turn; use `codex_exec` instead when starting a session or sending the next turn to an idle `thread_id`. Returns `[thread_id: <id>]` with `[Compaction]` before/after token counts (`compact`), `[thread_id: <new_id>]` leaving the original session intact (`fork`), or confirmation of the steered `turnId` (`steer`). Common errors (`isError: true`): provider uses `transport: \"tui\"` (supported on `app-server` only); thread not loaded in active `app-server` process on `compact` (continue via `codex_exec` instead); source thread started with `ephemeral: true` or missing rollout on `fork` (start forkable threads with `codex_exec` `ephemeral: false`); no in-flight turn on `steer` (send a normal follow-up turn via `codex_exec` with `thread_id`).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action", "thread_id"],
      properties: {
        action: {
          type: "string",
          enum: ["compact", "fork", "steer"],
          description:
            "Required lifecycle operation on `thread_id`: `compact` (summarize context in place), `fork` (clone a persisted `ephemeral: false` thread into a new `thread_id`), or `steer` (append `prompt` to an in-flight turn without cancelling it).",
        },
        thread_id: {
          type: "string",
          description:
            "Required target session `thread_id` from a prior `codex_exec` or `codex_thread` `fork` call (e.g., \"019c1a2b-...\").",
        },
        prompt: {
          type: "string",
          description:
            "Additional steering instruction injected into the running turn (required and non-empty when `action` is `steer`; ignored for `compact` and `fork`, e.g., \"Also verify Windows path quoting\").",
        },
        cwd: {
          type: "string",
          description:
            "Optional existing working directory override for the newly branched session (used only when `action` is `fork`; defaults to the source thread `cwd`).",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          description:
            "Optional sandbox mode override (`read-only` or `workspace-write`) for the newly branched session (used only when `action` is `fork`; defaults to the source thread sandbox mode).",
        },
        model: {
          type: "string",
          description:
            "Optional model name override for the newly branched session (used only when `action` is `fork`; defaults to the source thread model or provider profile active model).",
        },
        ephemeral: {
          type: "boolean",
          description:
            "Optional persistence flag for the newly branched session (used only when `action` is `fork`; defaults to the source thread `ephemeral` setting, typically `false`).",
        },
        timeout_ms: {
          type: "number",
          description:
            "Optional operation timeout in milliseconds, clamped to `5000..600000` (default `180000` or `CODEX_TIMEOUT_MS` for `compact`; default `30000` for `fork` and `steer`).",
        },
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
      "Read cumulative token totals, weighted cache-hit rates, estimated USD spend and savings, daily model-rotation state, recent run entries, and live API key-pool health from the local cost ledger without spawning a Codex subagent. Call this tool when the user asks about token usage, cost, cache efficiency, unavailable models today, or `429` key cooldowns; do not call it routinely after every subagent turn, because `codex_exec` and `codex_review` already append per-turn `[Usage]` and `[Cache Warning]` lines. Use `codex_ledger` for offline usage history and key-pool diagnostics; use `codex_exec` or `codex_review` instead when running tasks or code reviews. Returns human-readable summary text (or pretty-printed JSON when `format` is `\"json\"`) alongside `structuredContent` (`{ ledgerPath, disabled, cacheWarnThreshold, totals, poolHealth, recent }`), and renders the Codex Usage UI in MCP Apps hosts. Common errors (`isError: true`): ledger file cannot be read due to permissions or path type (fix `CODEX_LEDGER_FILE` permissions/path, or set `CODEX_LEDGER_FILE=off` to disable disk reads while still returning live `poolHealth`).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "number",
          description:
            "Optional number of most recent cost-ledger entries to return: `0` for aggregate totals and key-pool health only, or `1..100` (floored to integer, clamped to `100`, default `20`, e.g., `10`).",
        },
        format: {
          type: "string",
          enum: ["text", "json"],
          description:
            "Optional text content serialization format: `text` (default human-readable report) or `json` (machine-readable JSON matching `structuredContent`).",
        },
      },
    },
  },
];

const EXEC_ALLOWED_KEYS = new Set(Object.keys(TOOLS[0].inputSchema.properties));
const REVIEW_ALLOWED_KEYS = new Set(Object.keys(TOOLS[1].inputSchema.properties));
const THREAD_ALLOWED_KEYS = new Set(Object.keys(TOOLS[2].inputSchema.properties));
const LEDGER_ALLOWED_KEYS = new Set(Object.keys(TOOLS[3].inputSchema.properties));

function normalizeToolArgsObject(rawArgs, allowedKeys, toolName) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`Invalid arguments for ${toolName}: expected a JSON object.`);
  }
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Unknown argument "${key}" for ${toolName}. Allowed: ${[...allowedKeys].join(", ")}.`);
    }
  }
  return args;
}

function validateOptionalTimeout(rawTimeout) {
  if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    throw new Error("`timeout_ms` must be a positive finite number.");
  }
}

export function validateExecArgs(rawArgs = {}, env = process.env) {
  const args = normalizeToolArgsObject(rawArgs, EXEC_ALLOWED_KEYS, "codex_exec");
  if (typeof args.prompt !== "string" || !args.prompt.trim()) {
    throw new Error("`prompt` must be a non-empty string.");
  }
  if (args.ephemeral !== undefined && typeof args.ephemeral !== "boolean") {
    throw new Error("`ephemeral` must be a boolean.");
  }
  if (args.provider !== undefined && typeof args.provider !== "string") {
    throw new Error("`provider` must be a string.");
  }
  if (args.thread_id !== undefined && typeof args.thread_id !== "string") {
    throw new Error("`thread_id` must be a string.");
  }
  if (args.model !== undefined && typeof args.model !== "string") {
    throw new Error("`model` must be a string.");
  }
  validateOptionalTimeout(args.timeout_ms);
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
  if (typeof value !== "string") {
    throw new Error(`Invalid ${label}: expected a string.`);
  }
  const ref = value.trim();
  if (!ref || ref.startsWith("-")) {
    throw new Error(`Invalid ${label} "${ref}".`);
  }
  return ref;
}

export function validateReviewArgs(rawArgs = {}, env = process.env) {
  const args = normalizeToolArgsObject(rawArgs, REVIEW_ALLOWED_KEYS, "codex_review");
  const cwd = resolveDir(args?.cwd, true);
  if (args.uncommitted !== undefined && typeof args.uncommitted !== "boolean") {
    throw new Error("`uncommitted` must be a boolean.");
  }
  if (args.provider !== undefined && typeof args.provider !== "string") {
    throw new Error("`provider` must be a string.");
  }
  if (args.prompt !== undefined && typeof args.prompt !== "string") {
    throw new Error("`prompt` must be a string.");
  }
  if (args.model !== undefined && typeof args.model !== "string") {
    throw new Error("`model` must be a string.");
  }
  validateOptionalTimeout(args.timeout_ms);
  if (args.base !== undefined && args.commit !== undefined && args.base !== "" && args.commit !== "") {
    throw new Error("Specify either `base` or `commit`, not both.");
  }
  let target;
  if (args.base !== undefined && args.base !== "") {
    target = { type: "baseBranch", branch: validateGitRef(args.base, "base") };
  } else if (args.commit !== undefined && args.commit !== "") {
    target = { type: "commit", sha: validateGitRef(args.commit, "commit") };
  } else if (args.uncommitted === false) {
    if (typeof args.prompt === "string" && args.prompt.trim()) {
      target = { type: "custom", instructions: args.prompt.trim() };
    } else {
      throw new Error("When `uncommitted` is false, specify `base`, `commit`, or a non-empty `prompt`.");
    }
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

export function validateLedgerArgs(rawArgs = {}) {
  const args = normalizeToolArgsObject(rawArgs, LEDGER_ALLOWED_KEYS, "codex_ledger");
  if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isFinite(args.limit) || args.limit < 0)) {
    throw new Error("`limit` must be a non-negative finite number.");
  }
  if (args.format !== undefined && args.format !== "text" && args.format !== "json") {
    throw new Error(`Invalid format "${args.format}". Allowed: text, json.`);
  }
  return {
    limit: args.limit,
    format: args.format === "json" ? "json" : "text",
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

function runGitBounded(gitArgs, cwd, maxBytes = MAX_DIFF_BYTES, timeoutMs = 15_000) {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn("git", gitArgs, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;
    let stderr = "";
    const timer =
      typeof timeoutMs === "number" && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {}
          }, timeoutMs)
        : null;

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
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectGit(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const err = new Error(`git ${gitArgs[0]} timed out after ${timeoutMs}ms`);
        err.timedOut = true;
        rejectGit(err);
        return;
      }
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

    const untrackedRes = await runGitBounded(["ls-files", "-z", "--others", "--exclude-standard"], cwd, 64_000).catch(() => ({
      stdout: "",
    }));
    const untrackedFiles = untrackedRes.stdout.split("\0").filter(Boolean);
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
          const st = await lstat(absPath);
          let section;
          if (st.isSymbolicLink()) {
            const linkTarget = await readlink(absPath);
            section = `diff --git a/${relPath} b/${relPath}\nnew file mode 120000\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+${linkTarget}`;
          } else if (!st.isFile()) {
            section = `# Untracked special file skipped: ${relPath}`;
          } else {
            const readCap = Math.min(st.size, Math.max(budget + 64, 8_192));
            const buf = Buffer.alloc(readCap);
            const fh = await open(absPath, "r");
            let bytesRead = 0;
            try {
              const readRes = await fh.read(buf, 0, readCap, 0);
              bytesRead = readRes.bytesRead;
            } finally {
              await fh.close();
            }
            const slice = buf.subarray(0, bytesRead);
            const isBinary = slice.subarray(0, 8192).includes(0);
            if (isBinary) {
              section = `diff --git a/${relPath} b/${relPath}\nnew file\nBinary file ${relPath} not shown`;
            } else {
              if (st.size > bytesRead) truncated = true;
              const text = decodeUtf8Clean(slice);
              const lines = text.split(/\r?\n/);
              if (lines.length && lines[lines.length - 1] === "") lines.pop();
              const added = lines.map((l) => `+${l}`).join("\n");
              section = `diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${added}`;
            }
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

export function validateThreadArgs(rawArgs = {}, env = process.env) {
  const args = normalizeToolArgsObject(rawArgs, THREAD_ALLOWED_KEYS, "codex_thread");
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (!THREAD_ACTIONS.has(action)) {
    throw new Error(`Invalid thread action "${action}". Allowed: compact, fork, steer.`);
  }
  const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
  if (!threadId) {
    throw new Error("`thread_id` must be a non-empty string.");
  }
  if (args.ephemeral !== undefined && typeof args.ephemeral !== "boolean") {
    throw new Error("`ephemeral` must be a boolean.");
  }
  if (args.model !== undefined && typeof args.model !== "string") {
    throw new Error("`model` must be a string.");
  }
  validateOptionalTimeout(args.timeout_ms);
  let prompt = null;
  if (action === "steer") {
    if (typeof args.prompt !== "string" || !args.prompt.trim()) {
      throw new Error("`prompt` must be a non-empty string when action is `steer`.");
    }
    prompt = args.prompt;
  } else if (args.prompt !== undefined && typeof args.prompt !== "string") {
    throw new Error("`prompt` must be a string.");
  }
  let cwd = null;
  if (args.cwd !== undefined) {
    cwd = resolveDir(args.cwd, true);
  }
  let sandbox = null;
  if (args.sandbox !== undefined) {
    if (!SANDBOXES.has(args.sandbox)) {
      throw new Error(`Invalid sandbox "${args.sandbox}". Allowed: read-only, workspace-write.`);
    }
    sandbox = args.sandbox;
  }
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : null;
  const ephemeral = typeof args.ephemeral === "boolean" ? args.ephemeral : undefined;
  const defaultTimeout =
    action === "compact"
      ? clampTimeout(Number(env.CODEX_TIMEOUT_MS) || 180_000)
      : CONTROL_RPC_TIMEOUT_MS;
  return {
    action,
    threadId,
    prompt,
    cwd,
    sandbox,
    model,
    ephemeral,
    timeoutMs: clampTimeout(args.timeout_ms, defaultTimeout),
  };
}

async function assertGitRepo(cwd) {
  try {
    const res = await runGitBounded(["rev-parse", "--is-inside-work-tree"], cwd, 1024);
    if (res.stdout.trim() === "true") return;
  } catch {
    // Fall through to unified error below.
  }
  throw new Error(`Directory is not a Git repository: ${cwd}`);
}

export function buildAgenticTuiReviewPrompt(target, extraPrompt) {
  if (target.type === "custom") {
    return `${target.instructions}\n\nWork strictly read-only. Do not modify any files. Report concrete findings with severity, file paths, and line numbers.`;
  }
  let scope;
  if (target.type === "commit") {
    scope = `Inspect commit ${JSON.stringify(target.sha)} using \`git show --no-color ${JSON.stringify(target.sha)}\`.`;
  } else if (target.type === "baseBranch") {
    scope = `Inspect the branch diff against ${JSON.stringify(target.branch)} using \`git diff --no-color ${JSON.stringify(`${target.branch}...HEAD`)}\`.`;
  } else {
    scope =
      "Inspect all uncommitted changes in the working tree: run `git status --short`, `git diff --no-color`, `git diff --no-color --cached`, and list/read untracked files via `git ls-files --others --exclude-standard`.";
  }
  const lines = [
    "Perform an independent read-only code review of the repository.",
    scope,
    "Open related files beyond the diff hunks as needed to check callers, types, invariants, error handling, security, and tests.",
    "Do not modify any files.",
    "Report concrete, actionable findings ordered by severity (High / Medium / Low) with file paths and line numbers, or state clearly if no actionable issues were found.",
  ];
  if (extraPrompt) lines.push(`Additional focus: ${extraPrompt}`);
  return lines.join("\n");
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
    this.activeTuiThreads = new Set();
    this.compactedThreads = new Set();
    this.threadMeta = new Map();
    this.threadTokenTotals = new Map();
    this.threadLastUsage = new Map();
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
      this.threadLastUsage.delete(oldest);
      this.compactedThreads.delete(oldest);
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

  #rememberLastUsage(threadId, last) {
    if (!threadId || !last || typeof last !== "object") return;
    if (this.threadLastUsage.has(threadId)) this.threadLastUsage.delete(threadId);
    this.threadLastUsage.set(threadId, last);
    while (this.threadLastUsage.size > MAX_THREAD_META) {
      this.threadLastUsage.delete(this.threadLastUsage.keys().next().value);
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
      this.threadLastUsage.clear();
      this.retiredTurnIds.clear();
      this.compactedThreads.clear();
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
        this.threadLastUsage.clear();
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

  #resetWedgedChild(targetChild) {
    if (!targetChild || this.child !== targetChild || this.turns.size > 0) return;
    this.child = null;
    this.ready = null;
    this.threadMeta.clear();
    this.threadTokenTotals.clear();
    this.threadLastUsage.clear();
    this.retiredTurnIds.clear();
    this.compactedThreads.clear();
    try {
      targetChild.kill("SIGTERM");
    } catch {}
  }

  rpc(method, params, timeoutMs = CONTROL_RPC_TIMEOUT_MS) {
    const id = this.nextId++;
    const childAtSend = this.child;
    return new Promise((resolveRpc, rejectRpc) => {
      const waiter = { resolve: resolveRpc, reject: rejectRpc, timer: null };
      if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          if (this.pending.get(id) !== waiter) return;
          this.pending.delete(id);
          if (method === "thread/start" || method === "thread/fork") {
            this.#resetWedgedChild(childAtSend);
          }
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

    if (msg.method === "turn/started") {
      tracker.sawTurnStarted = true;
      if (!tracker.turnId && eventTurnId) tracker.setTurnId(eventTurnId);
    } else if (msg.method === "item/agentMessage/delta" && typeof params.delta === "string") {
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
        tracker.latestLast = params.tokenUsage.last;
        tracker.accumulatedLast = addTokenUsage(tracker.accumulatedLast, params.tokenUsage.last);
      }
    } else if (msg.method === "thread/compacted") {
      tracker.compacted = true;
      if (tracker.resolveOnCompacted && !tracker.sawTurnStarted) {
        setTimeout(() => {
          if (this.turns.get(threadId) !== tracker || tracker.sawTurnStarted) return;
          if (tracker.turnId) this.#retireTurnId(tracker.turnId);
          if (tracker.latestTotal) this.#rememberTokenTotal(threadId, tracker.latestTotal);
          if (tracker.latestLast) this.#rememberLastUsage(threadId, tracker.latestLast);
          tracker.resolve({
            text: "",
            tokenUsage: tracker.accumulatedLast,
            lastUsage: tracker.latestLast,
            totalUsage: tracker.latestTotal,
            compacted: true,
          });
        }, 50).unref();
      }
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
      if (tracker.latestLast) {
        this.#rememberLastUsage(threadId, tracker.latestLast);
      }
      const fromTurn = Array.isArray(turn.items)
        ? turn.items.map(formatItemText).filter(Boolean).join("\n\n")
        : "";
      const text =
        tracker.items.join("\n\n").trim() ||
        fromTurn.trim() ||
        tracker.deltas.trim() ||
        "(Codex completed with empty output)";
      tracker.resolve({
        text,
        tokenUsage,
        lastUsage: tracker.latestLast,
        totalUsage: tracker.latestTotal,
        compacted: tracker.compacted,
      });
    }
  }

  runTurn(threadId, startRpc, timeoutMs, options = {}) {
    if (this.turns.has(threadId)) {
      return Promise.reject(new Error(`Thread ${threadId} already has an active turn.`));
    }
    const signal = options.signal || null;
    if (signal?.aborted) {
      const err = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "Codex turn cancelled."));
      err.cancelled = true;
      return Promise.reject(err);
    }

    return new Promise((resolveTurn, rejectTurn) => {
      let settled = false;
      let startSent = false;
      let activeTurnId = null;
      let resolveTurnIdWaiter = null;
      const turnIdReady = new Promise((res) => {
        resolveTurnIdWaiter = res;
      });

      const onAbort = () => {
        if (activeTurnId) {
          this.#retireTurnId(activeTurnId);
          this.rpc("turn/interrupt", { threadId, turnId: activeTurnId }, INTERRUPT_RPC_TIMEOUT_MS).catch(() => {});
        }
        const err = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || "Codex turn cancelled."));
        err.cancelled = true;
        if (startSent) err.ambiguous = true;
        finish(false, err);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (this.turns.get(threadId) === tracker) {
          this.turns.delete(threadId);
        }
        resolveTurnIdWaiter?.(null);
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
        turnIdReady,
        setTurnId: (id) => {
          if (!id) return;
          activeTurnId = id;
          tracker.turnId = id;
          resolveTurnIdWaiter?.(id);
        },
        sawTurnStarted: false,
        resolveOnCompacted: Boolean(options.resolveOnCompacted),
        items: [],
        itemChars: 0,
        deltas: "",
        baseTotal: this.threadTokenTotals.get(threadId) || null,
        latestTotal: null,
        latestLast: null,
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
            if (turnId) tracker.setTurnId(turnId);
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
      rotatedFrom: providerMeta?.rotatedFromModel ?? null,
      transport: providerMeta?.transport ?? "app-server",
      role,
      effort,
      tokenUsage,
      pricing,
      isBaseline,
      cacheWarnThreshold: this.cacheWarnThreshold,
      cacheHint: hints.length ? hints.join("; ") : null,
    });
    await appendLedgerRecord(record, this.env).catch((err) => {
      process.stderr.write(
        `[${SERVER_NAME}] Failed to append cost ledger: ${this.router.redact(err?.message || String(err))}\n`,
      );
    });
    return formatUsageLines(record);
  }

  async exec(rawArgs, options = {}) {
    const cfg = validateExecArgs(rawArgs, this.env);
    const signal = options.signal || null;

    const pinnedMeta = cfg.threadId ? this.threadMeta.get(cfg.threadId) : null;
    const priorManualCompact = cfg.threadId ? this.compactedThreads.delete(cfg.threadId) : false;
    const preferredProvider = cfg.provider || pinnedMeta?.providerId || null;
    if (this.router.getTransport(preferredProvider) !== "tui") {
      await this.ensureStarted();
    }
    const effectiveModel = cfg.model ?? (this.router.enabled ? null : this.env.CODEX_DEFAULT_MODEL ?? null);
    const preferredSlotIdx =
      pinnedMeta && (!cfg.provider || cfg.provider === pinnedMeta.providerId) ? pinnedMeta.slotIdx : null;
    const allowAmbiguousFallback =
      cfg.sandbox === "read-only" && (!pinnedMeta || pinnedMeta.sandbox === "read-only");

    const { threadId, text, tokenUsage, compacted, notices, resetNotice, providerMeta, attemptRotated } =
      await this.router.execute(
      preferredProvider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta, credentialRotated = false }) => {
        if (meta.transport === "tui") {
          let resumeThreadId = null;
          let threadResetNotice = null;
          if (cfg.threadId && !credentialRotated) {
            const sameTransport = pinnedMeta && pinnedMeta.transport === "tui";
            const sameProvider = sameTransport && pinnedMeta.providerId === meta.id;
            const sameSlot = sameTransport && pinnedMeta.slotIdx === meta.slotIdx;
            const hasRollout =
              sameSlot && Boolean(findRolloutBySessionId(resolveCodexSessionsRoot(this.env), cfg.threadId));
            if (!sameTransport || !sameProvider || !sameSlot || !hasRollout) {
              const reason = !sameTransport
                ? "previous session used a different transport or is not tracked"
                : !sameProvider
                  ? `provider changed (${pinnedMeta.providerId} -> ${meta.id})`
                  : !sameSlot
                    ? "active API key slot changed"
                    : "previous session rollout is no longer on disk";
              threadResetNotice = `[Routing Notice] Started new TUI session on "${meta.name}" because thread ${cfg.threadId} could not be reused (${reason}).`;
            } else {
              resumeThreadId = cfg.threadId;
            }
          } else if (credentialRotated && cfg.threadId) {
            threadResetNotice = `[Routing Notice] Started new TUI session on "${meta.name}" because previous thread ${cfg.threadId} could not continue on its original key/provider.`;
          }

          if (resumeThreadId && this.activeTuiThreads.has(resumeThreadId)) {
            throw new Error(`Thread ${resumeThreadId} already has an active turn.`);
          }
          if (resumeThreadId) this.activeTuiThreads.add(resumeThreadId);
          let tuiRes;
          try {
            tuiRes = await runTuiTurn({
              prompt: cfg.prompt,
              cwd: cfg.hasExplicitCwd ? cfg.cwd : pinnedMeta?.cwd || cfg.cwd,
              sandbox: cfg.sandbox,
              effort: cfg.effort,
              model: threadOverride.model || meta.model,
              providerMeta: meta,
              resumeThreadId,
              timeoutMs: cfg.timeoutMs,
              env: this.env,
              childEnv: this.router.getScopedChildEnv(meta.codexEnvKey),
              resolveSpawn: resolveCodexSpawn,
              signal,
            });
          } finally {
            if (resumeThreadId) this.activeTuiThreads.delete(resumeThreadId);
          }
          if (tuiRes.model) meta.model = tuiRes.model;
          const activeThreadId = tuiRes.threadId || resumeThreadId || `tui_${Date.now()}`;
          this.#rememberThread(activeThreadId, {
            providerId: meta.id,
            slotIdx: meta.slotIdx,
            model: meta.model,
            cwd: cfg.hasExplicitCwd ? cfg.cwd : pinnedMeta?.cwd || cfg.cwd,
            sandbox: cfg.sandbox,
            ephemeral: false,
            transport: "tui",
          });
          return {
            threadId: activeThreadId,
            text: tuiRes.text,
            tokenUsage: tuiRes.tokenUsage,
            compacted: false,
            resetNotice: threadResetNotice,
          };
        }

        await this.ensureStarted();
        let activeThreadId = null;
        let threadResetNotice = null;

        if (cfg.threadId && !credentialRotated) {
          const sameProcess = pinnedMeta && pinnedMeta.transport !== "tui" && pinnedMeta.processGen === this.processGen;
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
              model: meta.model,
              cwd: cfg.hasExplicitCwd ? cfg.cwd : pinnedMeta.cwd,
              sandbox: cfg.sandbox,
              ephemeral: pinnedMeta.ephemeral,
              transport: "app-server",
            });
          }
        } else if (credentialRotated && cfg.threadId) {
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
            model: meta.model,
            cwd: cfg.cwd,
            sandbox: cfg.sandbox,
            ephemeral: cfg.ephemeral,
            transport: "app-server",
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
            { signal },
          );
        } catch (err) {
          if (err?.timedOut) {
            this.threadMeta.delete(activeThreadId);
            this.threadTokenTotals.delete(activeThreadId);
            this.threadLastUsage.delete(activeThreadId);
            this.compactedThreads.delete(activeThreadId);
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
      { allowAmbiguousFallback, preferredSlotIdx, signal },
    );

    const usageLines = await this.#finalizeUsage({
      providerMeta,
      role: cfg.role,
      effort: cfg.effort,
      tokenUsage,
      threadId,
      compacted: Boolean(compacted || priorManualCompact),
      resetOrRotated: Boolean(resetNotice || attemptRotated),
    });
    const safeText = this.router.redact(text);
    const headerLines = [...notices, ...(resetNotice ? [resetNotice] : [])];
    const parts = [];
    if (headerLines.length) parts.push(headerLines.join("\n"));
    parts.push(`[thread_id: ${threadId}]`);
    parts.push(safeText);
    if (usageLines.length) parts.push(usageLines.join("\n"));
    return parts.join("\n\n");
  }

  async review(rawArgs, options = {}) {
    const cfg = validateReviewArgs(rawArgs, this.env);
    const signal = options.signal || null;
    if (this.router.getTransport(cfg.provider) !== "tui") {
      await this.ensureStarted();
    }
    const effectiveModel = cfg.model ?? (this.router.enabled ? null : this.env.CODEX_DEFAULT_MODEL ?? null);
    let cachedDiffPrompt = null;

    const { text, tokenUsage, compacted, notices, providerMeta, reviewLabel } = await this.router.execute(
      cfg.provider,
      effectiveModel,
      async ({ threadOverride, providerMeta: meta }) => {
        const modeInfo = this.router.resolveReviewModeInfo(meta?.id ?? cfg.provider, cfg.mode, this.env);

        if (meta.transport === "tui") {
          if (modeInfo.explicit && modeInfo.mode === "native") {
            throw new Error(
              `Review mode "native" (review/start) is not supported for transport "tui". Omit mode for agentic TUI review, pass mode "diff", or use transport "app-server".`,
            );
          }
          if (cfg.target.type !== "custom") {
            await assertGitRepo(cfg.cwd);
          }
          const isDiff = modeInfo.mode === "diff";
          const reviewPrompt = isDiff
            ? (cachedDiffPrompt ??= await collectGitReviewPrompt(cfg.cwd, cfg.target, cfg.extraPrompt))
            : buildAgenticTuiReviewPrompt(cfg.target, cfg.extraPrompt);

          const tuiRes = await runTuiTurn({
            prompt: reviewPrompt,
            cwd: cfg.cwd,
            sandbox: "read-only",
            effort: cfg.effort,
            model: threadOverride.model || meta.model,
            providerMeta: meta,
            timeoutMs: cfg.timeoutMs,
            env: this.env,
            childEnv: this.router.getScopedChildEnv(meta.codexEnvKey),
            resolveSpawn: resolveCodexSpawn,
            signal,
          });
          if (tuiRes.model) meta.model = tuiRes.model;
          return {
            text: tuiRes.text,
            tokenUsage: tuiRes.tokenUsage,
            compacted: false,
            reviewLabel: isDiff ? null : "[Review Mode: agentic-tui]",
          };
        }

        await this.ensureStarted();
        const reviewMode = modeInfo.mode;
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
            const turnRes = await this.runTurn(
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
              { signal },
            );
            return { ...turnRes, reviewLabel: null };
          }
          const turnRes = await this.runTurn(
            threadId,
            () => this.rpc("review/start", { threadId, target: cfg.target }, cfg.timeoutMs),
            cfg.timeoutMs,
            { signal },
          );
          return { ...turnRes, reviewLabel: null };
        } finally {
          this.threadMeta.delete(threadId);
          this.threadTokenTotals.delete(threadId);
          this.threadLastUsage.delete(threadId);
        }
      },
      { allowAmbiguousFallback: true, signal },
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
    const safeText = this.router.redact(text);
    const headerLines = [...notices, ...(reviewLabel ? [reviewLabel] : [])];
    const parts = [];
    if (headerLines.length) parts.push(headerLines.join("\n"));
    parts.push(safeText);
    if (usageLines.length) parts.push(usageLines.join("\n"));
    return parts.join("\n\n");
  }

  async threadAction(rawArgs, options = {}) {
    const cfg = validateThreadArgs(rawArgs, this.env);
    const signal = options.signal || null;
    const meta = this.threadMeta.get(cfg.threadId) || null;
    const inferredTransport =
      meta?.transport ??
      (!this.turns.has(cfg.threadId) && this.router.enabled ? this.router.getTransport(null) : "app-server");

    if (cfg.action === "compact") {
      if (meta?.transport === "tui" || (!meta && inferredTransport === "tui")) {
        throw new Error(
          `Thread compaction is not supported for transport "tui". Use transport "app-server" to compact threads.`,
        );
      }
      if (!meta || meta.processGen !== this.processGen || !this.child) {
        throw new Error(`Thread "${cfg.threadId}" is not loaded in the active app-server process and cannot be compacted.`);
      }
      const beforeLast = this.threadLastUsage.get(cfg.threadId) || null;
      const beforeTotal = this.threadTokenTotals.get(cfg.threadId) || null;
      const turnRes = await this.runTurn(
        cfg.threadId,
        () => this.rpc("thread/compact/start", { threadId: cfg.threadId }, cfg.timeoutMs),
        cfg.timeoutMs,
        { resolveOnCompacted: true, signal },
      );
      if (this.compactedThreads.has(cfg.threadId)) this.compactedThreads.delete(cfg.threadId);
      this.compactedThreads.add(cfg.threadId);
      while (this.compactedThreads.size > MAX_THREAD_META) {
        this.compactedThreads.delete(this.compactedThreads.values().next().value);
      }
      const afterLast = turnRes.lastUsage ?? null;
      const afterTotal = turnRes.totalUsage ?? null;
      const lines = [`[thread_id: ${cfg.threadId}]`, "Thread compacted in place."];
      if (beforeLast || afterLast) {
        const b = beforeLast?.inputTokens ?? "N/A";
        const a = afterLast?.inputTokens ?? "N/A";
        lines.push(`[Compaction] context_input_tokens: before=${b} -> after=${a}`);
      } else if (beforeTotal || afterTotal) {
        const b = beforeTotal?.inputTokens ?? "N/A";
        const a = afterTotal?.inputTokens ?? "N/A";
        lines.push(`[Compaction] total_input_tokens: before=${b} -> after=${a}`);
      } else {
        lines.push("[Compaction] token usage before/after: unavailable");
      }
      if (turnRes.tokenUsage) {
        const providerEntry = meta.providerId ? this.router.providers.get(meta.providerId) : null;
        const usageLines = await this.#finalizeUsage({
          providerMeta: {
            id: meta.providerId || "codex-default",
            name: providerEntry?.name || meta.providerId || "codex-default",
            model: meta.model || providerEntry?.model || "default",
            transport: "app-server",
          },
          role: null,
          effort: "compact",
          tokenUsage: turnRes.tokenUsage,
          threadId: cfg.threadId,
          compacted: true,
          resetOrRotated: false,
        });
        if (usageLines.length) lines.push("", ...usageLines);
      }
      return lines.join("\n");
    }

    if (cfg.action === "fork") {
      if (meta?.transport === "tui" || (!meta && inferredTransport === "tui")) {
        throw new Error(
          `Thread fork is not supported for transport "tui". Use transport "app-server" to fork threads.`,
        );
      }
      if (this.turns.has(cfg.threadId) || this.activeTuiThreads.has(cfg.threadId)) {
        throw new Error(`Cannot fork thread "${cfg.threadId}" while a turn is in flight.`);
      }
      if (meta?.ephemeral === true) {
        throw new Error(
          `Cannot fork ephemeral thread "${cfg.threadId}" (no persisted rollout on disk). Start forkable threads with codex_exec({ ephemeral: false, ... }).`,
        );
      }
      await this.ensureStarted();
      const resolvedEphemeral = cfg.ephemeral ?? meta?.ephemeral ?? false;
      const forkParams = {
        threadId: cfg.threadId,
        approvalPolicy: "never",
        ephemeral: resolvedEphemeral,
        ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
        ...(cfg.sandbox ? { sandbox: cfg.sandbox } : {}),
      };
      const targetProviderId =
        meta?.providerId && this.router.providers.has(meta.providerId)
          ? meta.providerId
          : this.router.enabled
            ? this.router.defaultProvider
            : null;
      let resolvedSlotIdx = meta?.slotIdx ?? 0;
      let resolvedModel = cfg.model || meta?.model || null;
      if (targetProviderId && this.router.enabled && this.router.providers.has(targetProviderId)) {
        const provider = this.router.providers.get(targetProviderId);
        if (provider.slots.length) {
          const now = this.router.now();
          const metaSlotHealthy =
            meta &&
            Number.isInteger(meta.slotIdx) &&
            meta.slotIdx >= 0 &&
            meta.slotIdx < provider.slots.length &&
            provider.slots[meta.slotIdx].cooldownUntil <= now;
          resolvedSlotIdx = metaSlotHealthy ? meta.slotIdx : this.router.getActiveSlotIdx(targetProviderId);
          resolvedModel = cfg.model || meta?.model || this.router.getActiveModel(targetProviderId);
          Object.assign(forkParams, this.router.buildThreadOverride(provider, resolvedSlotIdx, resolvedModel));
        }
      } else if (cfg.model) {
        forkParams.model = cfg.model;
      }

      let res;
      try {
        res = await this.rpc("thread/fork", forkParams, cfg.timeoutMs);
      } catch (err) {
        if (/no rollout found/i.test(err?.message || "")) {
          throw new Error(
            `Cannot fork thread "${cfg.threadId}": no persisted rollout on disk. Start forkable threads with codex_exec({ ephemeral: false, ... }).`,
            { cause: err },
          );
        }
        throw err;
      }
      const newThreadId = res?.thread?.id;
      if (!newThreadId) throw new Error("Codex app-server did not return a forked thread id.");
      this.#rememberThread(newThreadId, {
        providerId: targetProviderId ?? "codex-default",
        slotIdx: resolvedSlotIdx,
        model: resolvedModel,
        cwd: cfg.cwd || meta?.cwd || process.cwd(),
        sandbox: cfg.sandbox || meta?.sandbox || "read-only",
        ephemeral: resolvedEphemeral,
        transport: "app-server",
      });
      const prevTotal = this.threadTokenTotals.get(cfg.threadId);
      if (prevTotal) this.#rememberTokenTotal(newThreadId, { ...prevTotal });
      const prevLast = this.threadLastUsage.get(cfg.threadId);
      if (prevLast) this.#rememberLastUsage(newThreadId, { ...prevLast });
      return `[thread_id: ${newThreadId}]\n\nForked from thread ${cfg.threadId}. Original thread remains unchanged and usable.`;
    }

    // action === "steer"
    if (meta?.transport === "tui" || (!meta && !this.turns.has(cfg.threadId) && inferredTransport === "tui")) {
      throw new Error(
        `Mid-turn steering is not supported for transport "tui". Use transport "app-server" to steer a running turn.`,
      );
    }
    const tracker = this.turns.get(cfg.threadId);
    if (!tracker) {
      throw new Error(`No active turn on thread "${cfg.threadId}" to steer.`);
    }
    let expectedTurnId = tracker.turnId;
    if (!expectedTurnId) {
      expectedTurnId = await Promise.race([
        tracker.turnIdReady,
        new Promise((res) => setTimeout(() => res(null), Math.min(2_000, cfg.timeoutMs))),
      ]);
    }
    if (!expectedTurnId) {
      throw new Error(`Active turn on thread "${cfg.threadId}" is not ready to steer yet.`);
    }
    const res = await this.rpc(
      "turn/steer",
      {
        threadId: cfg.threadId,
        expectedTurnId,
        input: [{ type: "text", text: cfg.prompt }],
      },
      cfg.timeoutMs,
    );
    const steeredTurnId = res?.turnId || expectedTurnId;
    return `[thread_id: ${cfg.threadId}]\n\nSteered active turn ${steeredTurnId} without cancelling it.`;
  }

  close() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    this.child?.kill("SIGTERM");
    this.child = null;
    this.ready = null;
    this.threadMeta.clear();
    this.threadTokenTotals.clear();
    this.threadLastUsage.clear();
    this.retiredTurnIds.clear();
    this.activeTuiThreads.clear();
    this.compactedThreads.clear();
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
      let usesTui = false;
      for (const [id, p] of router.providers) {
        if (p.transport === "tui") usesTui = true;
        const envStatus = p.envNames
          .map((n) => `${n}=${typeof env[n] === "string" && env[n].trim() ? "set" : "missing"}`)
          .join(", ");
        const modeInfo = router.resolveReviewModeInfo(id, null, env);
        const reviewMode = p.transport === "tui" && !modeInfo.explicit ? "agentic-tui" : modeInfo.mode;
        const avail = router.getModelAvailability(id);
        const modelsSummary = avail
          ? avail.models
              .map((m) => {
                if (!m.available) return `${m.model} (unavailable today)`;
                if (m.model === avail.activeModel) return `${m.model} (active)`;
                return `${m.model} (standby)`;
              })
              .join(", ")
          : p.model;
        const ok = p.slots.length > 0;
        if (!ok) hasError = true;
        checks.push({
          name: `provider:${id}`,
          ok,
          detail: `transport=${p.transport} models=[${modelsSummary}] wire=${p.wireApi} reviewMode=${reviewMode} pricing=${p.pricing ? "configured" : "none"} env=[${envStatus}]`,
        });
      }
      if (usesTui) {
        const ptyCheck = checkPtySupport(env);
        if (!ptyCheck.ok) hasError = true;
        checks.push({ name: "pty", ok: ptyCheck.ok, detail: ptyCheck.detail });
      }
      const rotPath = resolveRotationStatePath(env);
      if (rotPath) {
        checks.push({
          name: "rotation_state",
          ok: true,
          detail: existsSync(rotPath) ? `loaded (${rotPath})` : `none (${rotPath})`,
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
  const inFlightRequests = new Map();

  async function handle(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      const validId =
        msg &&
        typeof msg === "object" &&
        !Array.isArray(msg) &&
        (typeof msg.id === "string" || typeof msg.id === "number" || msg.id === null)
          ? msg.id
          : null;
      return { jsonrpc: "2.0", id: validId, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." } };
    }
    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    const { id, method, params } = msg;
    if (hasId && typeof id !== "string" && typeof id !== "number" && id !== null) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request id." } };
    }
    if (method === "notifications/cancelled") {
      const reqId = params?.requestId;
      if (reqId !== undefined && reqId !== null) {
        inFlightRequests.get(reqId)?.abort(new Error(params?.reason || "MCP request cancelled by client."));
      }
      return null;
    }
    // JSON-RPC 2.0 §4.1: Servers MUST NOT reply to any Notification (a request object without an `id` member).
    if (!hasId || method === "notifications/initialized") return null;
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
        return { jsonrpc: "2.0", id, error: { code: -32603, message: `Failed to read usage app resource: ${router.redact(err.message)}` } };
      }
    }
    if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      const rawToolArgs = params?.arguments === undefined ? {} : params.arguments;
      if (!rawToolArgs || typeof rawToolArgs !== "object" || Array.isArray(rawToolArgs)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: `arguments` must be a JSON object." },
        };
      }
      const ac = new AbortController();
      if (id !== null) inFlightRequests.set(id, ac);
      try {
        let text;
        if (params?.name === "codex_exec") text = await backend.exec(rawToolArgs, { signal: ac.signal });
        else if (params?.name === "codex_review") text = await backend.review(rawToolArgs, { signal: ac.signal });
        else if (params?.name === "codex_thread") text = await backend.threadAction(rawToolArgs, { signal: ac.signal });
        else if (params?.name === "codex_ledger") {
          const ledgerCfg = validateLedgerArgs(rawToolArgs);
          const poolHealth = router.enabled ? router.getPoolHealth() : [];
          const structuredContent = await summarizeLedgerData(ledgerCfg.limit, env, { poolHealth });
          text = formatLedgerSummary(structuredContent, ledgerCfg.format);
          if (ac.signal.aborted) return null;
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent, isError: false } };
        } else {
          return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
        }
        if (ac.signal.aborted) return null;
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: false } };
      } catch (err) {
        if (ac.signal.aborted) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `Error: ${router.redact(err?.message || String(err))}` }], isError: true },
        };
      } finally {
        if (id !== null) inFlightRequests.delete(id);
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return {
    handle,
    redact: (s) => router.redact(s),
    close: () => {
      for (const [, ac] of inFlightRequests) ac.abort(new Error("MCP server closing."));
      inFlightRequests.clear();
      backend.close();
    },
  };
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
    const { handle, redact, close } = createMcpHandler();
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
        process.stdout.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: redact(err?.message || "Parse error") } })}\n`,
        );
        return;
      }
      inFlight += 1;
      try {
        const res = await handle(msg);
        if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
      } catch (err) {
        if (msg?.id !== undefined) {
          process.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: redact(err?.message || "Internal error") } })}\n`,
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
