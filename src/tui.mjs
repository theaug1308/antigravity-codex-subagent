// Zero-dependency interactive Codex TUI transport over PTY + rollout JSONL parser.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PTY_WIN_SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "pty-win.ps1");
const MAX_PTY_OUTPUT_CHARS = 8_192;
const POLL_INTERVAL_MS = 100;
const SIDE_EFFECT_TYPES = new Set([
  "fileChange",
  "commandExecution",
  "mcpToolCall",
  "dynamicToolCall",
  "function_call",
  "local_shell_call",
  "custom_tool_call",
  "apply_patch",
]);

// Stay well below OS argv ceilings: Windows CreateProcessW (32,767 chars total) and Linux MAX_ARG_STRLEN (128 KiB single arg).
export const MAX_CLI_PROMPT_CHARS_WIN = 16_000;
export const MAX_CLI_PROMPT_BYTES_POSIX = 64_000;

const POSIX_PTY_PY = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
argv = json.loads(os.environ.pop("AGY_PTY_ARGV_JSON"))
cwd = os.environ.pop("AGY_PTY_CWD", None) or None
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, preexec_fn=os.setsid, close_fds=True)
os.close(slave)
def forward_term(sig, _frame):
    try: os.killpg(proc.pid, signal.SIGTERM)
    except Exception: pass
    for _ in range(6):
        if proc.poll() is not None: break
        time.sleep(0.1)
    if proc.poll() is None:
        try: os.killpg(proc.pid, signal.SIGKILL)
        except Exception: pass
signal.signal(signal.SIGTERM, forward_term)
signal.signal(signal.SIGINT, forward_term)
stdin_fd = sys.stdin.fileno()
stdin_open = True
dsr_tail = b""
while True:
    rfds = [master] + ([stdin_fd] if stdin_open else [])
    try: r, _, _ = select.select(rfds, [], [], 0.1)
    except InterruptedError: continue
    if master in r:
        try: data = os.read(master, 4096)
        except OSError: data = b""
        if not data: break
        os.write(sys.stdout.fileno(), data)
        combined = dsr_tail + data
        if b"\\x1b[6n" in combined:
            dsr_tail = b""
            try: os.write(master, b"\\x1b[1;1R")
            except OSError: pass
        else:
            dsr_tail = combined[-3:]
    if stdin_open and stdin_fd in r:
        try: inp = os.read(stdin_fd, 4096)
        except OSError: inp = b""
        if not inp: stdin_open = False
        else:
            try: os.write(master, inp)
            except OSError: pass
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2: break
            try: tail = os.read(master, 4096)
            except OSError: break
            if not tail: break
            os.write(sys.stdout.fileno(), tail)
        break
os.close(master)
rc = proc.wait()
sys.exit(rc if rc >= 0 else 128 - rc)
`.trim();

export function isOversizedCliPrompt(prompt, platform = process.platform) {
  const str = String(prompt ?? "");
  if (platform === "win32") return str.length > MAX_CLI_PROMPT_CHARS_WIN;
  return Buffer.byteLength(str, "utf8") > MAX_CLI_PROMPT_BYTES_POSIX;
}

export function stripAnsi(text = "") {
  return String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

function normalizeUsageObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rawIn = obj.inputTokens ?? obj.input_tokens;
  const rawCached = obj.cachedInputTokens ?? obj.cached_input_tokens;
  const rawOut = obj.outputTokens ?? obj.output_tokens;
  const hasIn = rawIn !== undefined && rawIn !== null && Number.isFinite(Number(rawIn));
  const hasCached = rawCached !== undefined && rawCached !== null && Number.isFinite(Number(rawCached));
  const hasOut = rawOut !== undefined && rawOut !== null && Number.isFinite(Number(rawOut));
  if (!hasIn && !hasOut) return null;
  return {
    inputTokens: hasIn ? Math.max(0, Math.floor(Number(rawIn))) : 0,
    ...(hasCached ? { cachedInputTokens: Math.max(0, Math.floor(Number(rawCached))) } : {}),
    outputTokens: hasOut ? Math.max(0, Math.floor(Number(rawOut))) : 0,
  };
}

function sumUsage(acc, sample) {
  if (!sample) return acc;
  if (!acc) return { ...sample };
  const next = {
    inputTokens: acc.inputTokens + sample.inputTokens,
    outputTokens: acc.outputTokens + sample.outputTokens,
  };
  if (acc.cachedInputTokens !== undefined || sample.cachedInputTokens !== undefined) {
    next.cachedInputTokens = (acc.cachedInputTokens ?? 0) + (sample.cachedInputTokens ?? 0);
  }
  return next;
}

function diffUsage(latest, base) {
  if (!latest) return null;
  if (!base) return latest;
  if (latest.inputTokens < base.inputTokens || latest.outputTokens < base.outputTokens) return null;
  const hasCached = latest.cachedInputTokens !== undefined;
  return {
    inputTokens: Math.max(0, latest.inputTokens - base.inputTokens),
    ...(hasCached ? { cachedInputTokens: Math.max(0, latest.cachedInputTokens - (base.cachedInputTokens ?? 0)) } : {}),
    outputTokens: Math.max(0, latest.outputTokens - base.outputTokens),
  };
}

function extractRolloutErrorMeta(errObj) {
  if (!errObj || typeof errObj !== "object") return { message: String(errObj || ""), statusCode: null, codexErrorInfo: null };
  const message = typeof errObj.message === "string" ? errObj.message : JSON.stringify(errObj);
  const info = errObj.codexErrorInfo ?? errObj.codex_error_info ?? null;
  let statusCode = null;
  const direct = errObj.statusCode ?? errObj.status ?? errObj.httpStatusCode ?? errObj.http_status_code;
  if (direct != null && Number.isFinite(Number(direct))) statusCode = Number(direct);
  if (statusCode == null && info && typeof info === "object" && !Array.isArray(info)) {
    for (const value of Object.values(info)) {
      if (!value || typeof value !== "object") continue;
      const raw = value.httpStatusCode ?? value.http_status_code;
      if (raw != null && Number.isFinite(Number(raw))) {
        statusCode = Number(raw);
        break;
      }
    }
  }
  return { message, statusCode, codexErrorInfo: info };
}

function extractAssistantTextFromResponseItem(payload) {
  if (!payload || payload.type !== "message" || payload.role !== "assistant") return "";
  if (typeof payload.content === "string") return payload.content;
  if (!Array.isArray(payload.content)) return "";
  return payload.content
    .map((part) => (part && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

export function parseRolloutContent(content, options = {}) {
  const fromLine = Number.isInteger(options.fromLine) && options.fromLine > 0 ? options.fromLine : 0;
  const baseTotal = options.baseTotal || null;
  const rawLines = String(content || "").split(/\r?\n/);
  const lines = rawLines.length && rawLines[rawLines.length - 1] === "" ? rawLines.slice(0, -1) : rawLines;

  let sessionId = null;
  let modelProvider = null;
  let cwd = null;
  let model = null;
  let completed = false;
  let aborted = null;
  let taskError = null;
  let lastError = null;
  let lastAgentMessage = "";
  let fallbackAssistantMessage = "";
  let hadSideEffects = false;
  let latestThreadUsage = null;
  let latestTurnUsage = null;
  let summedStepUsage = null;
  let latestTokenCountTotal = null;
  let latestTokenCountLast = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const type = entry?.type;
    const payload = entry?.payload;
    if (!type || !payload || typeof payload !== "object") continue;

    if (type === "session_meta") {
      sessionId = payload.id || payload.session_id || sessionId;
      modelProvider = payload.model_provider || payload.modelProvider || modelProvider;
      cwd = payload.cwd || cwd;
      continue;
    }

    if (i < fromLine) continue;

    if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model.trim()) model = payload.model.trim();
      if (payload.cwd) cwd = payload.cwd;
    } else if (type === "token_usage_record") {
      if (typeof payload.model === "string" && payload.model.trim()) model = payload.model.trim();
      const threadU = normalizeUsageObject(payload.thread_token_usage ?? payload.threadTokenUsage);
      const turnU = normalizeUsageObject(payload.turn_token_usage ?? payload.turnTokenUsage);
      const stepU = normalizeUsageObject(payload.usage);
      if (threadU) latestThreadUsage = threadU;
      if (turnU) latestTurnUsage = turnU;
      if (stepU) summedStepUsage = sumUsage(summedStepUsage, stepU);
    } else if (type === "response_item") {
      if (SIDE_EFFECT_TYPES.has(payload.type)) hadSideEffects = true;
      const msgText = extractAssistantTextFromResponseItem(payload);
      if (msgText) fallbackAssistantMessage = msgText;
    } else if (type === "event_msg") {
      const evType = payload.type;
      if (evType === "token_count" && payload.info && typeof payload.info === "object") {
        const tot = normalizeUsageObject(payload.info.total_token_usage ?? payload.info.totalTokenUsage);
        const last = normalizeUsageObject(payload.info.last_token_usage ?? payload.info.lastTokenUsage);
        if (tot) latestTokenCountTotal = tot;
        if (last) latestTokenCountLast = last;
      } else if (evType === "item_completed" || evType === "item_started") {
        if (SIDE_EFFECT_TYPES.has(payload.item?.type)) hadSideEffects = true;
        if (payload.item?.type === "agentMessage" && typeof payload.item.text === "string" && payload.item.text) {
          fallbackAssistantMessage = payload.item.text;
        }
      } else if (evType === "error") {
        lastError = extractRolloutErrorMeta(payload.error ?? payload);
      } else if (evType === "turn_aborted") {
        aborted = { reason: typeof payload.reason === "string" ? payload.reason : "Turn aborted." };
      } else if (evType === "task_complete") {
        completed = true;
        if (typeof payload.last_agent_message === "string" && payload.last_agent_message.trim()) {
          lastAgentMessage = payload.last_agent_message;
        }
        if (payload.error) {
          taskError = extractRolloutErrorMeta(payload.error);
        }
      }
    }
  }

  // Prefer cumulative turn/thread usage across all tool steps over single-step usage.
  const cumulativeTotal = latestThreadUsage || latestTokenCountTotal;
  const tokenUsage =
    (baseTotal && cumulativeTotal ? diffUsage(cumulativeTotal, baseTotal) : null) ||
    latestTurnUsage ||
    (!baseTotal ? cumulativeTotal : null) ||
    summedStepUsage ||
    latestTokenCountLast ||
    null;

  return {
    lineCount: lines.length,
    sessionId,
    modelProvider,
    cwd,
    model,
    completed,
    aborted,
    taskError,
    lastError,
    hadSideEffects,
    lastAgentMessage: lastAgentMessage || fallbackAssistantMessage,
    tokenUsage,
    cumulativeTotal,
  };
}

export function parseRolloutFile(filePath, options = {}) {
  const content = readFileSync(filePath, "utf8");
  return parseRolloutContent(content, options);
}

export function extractPtyError(rawOutput = "") {
  const clean = stripAnsi(rawOutput);
  const lines = clean
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const matchLine = [...lines]
    .reverse()
    .find((l) =>
      /\b(?:401|403|404|429|500|502|503|504)\b|unexpected status|forbidden|unauthorized|not found|not supported|rate limit|error:/i.test(
        l,
      ),
    );
  const message = matchLine || lines.slice(-4).join(" | ");
  if (!message) return null;
  const statusMatch = message.match(/\b(?:unexpected status|status|http(?:\/[\d.]+)?|error)[:\s]+(40[0134]|429|50[0234])\b/i);
  const statusCode = statusMatch ? Number(statusMatch[1]) : null;
  return { message, statusCode };
}

export function buildTuiArgs({
  model,
  sandbox,
  cwd,
  effort,
  providerMeta,
  runtimeProviderId,
  prompt,
  resumeThreadId = null,
  platform = process.platform,
  forceStdin = false,
}) {
  const args = [];
  if (resumeThreadId) args.push("resume");
  args.push("--no-daemon", "--no-alt-screen");
  if (model && model !== "default") args.push("-m", model);
  args.push("-s", sandbox, "-a", "never", "-C", cwd);
  args.push("-c", "check_for_update_on_startup=false");
  // Use a TOML inline table value so dotted directory paths (e.g. ~/.gemini/..., github.com/...) are never split by `-c` dotted-key parsing.
  args.push("-c", `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`);
  if (providerMeta && providerMeta.id !== "codex-default" && runtimeProviderId) {
    args.push("-c", `model_provider=${JSON.stringify(runtimeProviderId)}`);
    args.push("-c", `model_providers.${runtimeProviderId}.name=${JSON.stringify(providerMeta.name)}`);
    args.push("-c", `model_providers.${runtimeProviderId}.base_url=${JSON.stringify(providerMeta.baseUrl)}`);
    args.push("-c", `model_providers.${runtimeProviderId}.wire_api=${JSON.stringify(providerMeta.wireApi)}`);
    args.push("-c", `model_providers.${runtimeProviderId}.env_key=${JSON.stringify(providerMeta.codexEnvKey)}`);
  }
  if (effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
  if (resumeThreadId) args.push(resumeThreadId);

  const deliverViaStdin = Boolean(prompt) && (Boolean(forceStdin) || isOversizedCliPrompt(prompt, platform));
  if (!deliverViaStdin && prompt) {
    // Prefix `--` so leading-dash prompts (e.g. markdown bullets `- Fix X`) are never parsed as CLI flags.
    args.push("--", prompt);
  }
  return { args, deliverViaStdin };
}

function hasCommand(cmd, args, env) {
  try {
    execFileSync(cmd, args, { env, stdio: "ignore", windowsHide: true, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export function checkPtySupport(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    if (!existsSync(PTY_WIN_SCRIPT)) {
      return { ok: false, detail: `missing Windows ConPTY helper (${PTY_WIN_SCRIPT})` };
    }
    const ps = env.SystemRoot
      ? join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    const ok = hasCommand(ps, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], env);
    return ok ? { ok: true, detail: "Windows ConPTY via powershell.exe" } : { ok: false, detail: "powershell.exe unavailable for ConPTY" };
  }
  if (hasCommand("python3", ["-c", "import pty"], env)) {
    return { ok: true, detail: "POSIX PTY via python3" };
  }
  if (hasCommand("script", ["-V"], env) || existsSync("/usr/bin/script")) {
    return { ok: true, detail: "POSIX PTY via script fallback" };
  }
  return { ok: false, detail: "neither python3 nor script found for POSIX PTY" };
}

export function spawnInPty(cmd, args, options = {}) {
  const platform = options.platform || process.platform;
  const env = { ...(options.env || process.env), TERM: "xterm-256color", COLORTERM: "truecolor" };
  const cwd = options.cwd || process.cwd();

  if (platform === "win32") {
    const ps = env.SystemRoot
      ? join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    const ptyEnv = {
      ...env,
      AGY_PTY_ARGV_JSON: JSON.stringify([cmd, ...args]),
      AGY_PTY_CWD: cwd,
    };
    if (options.windowsVerbatimArguments) {
      const qCmd = /[\s"]/.test(cmd) ? `"${cmd.replace(/"/g, '\\"')}"` : cmd;
      ptyEnv.AGY_PTY_CMDLINE = `${qCmd} ${args.join(" ")}`;
    }
    return spawn(ps, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PTY_WIN_SCRIPT], {
      cwd,
      env: ptyEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }

  if (options.preferScript !== true && hasCommand("python3", ["-c", "import pty"], env)) {
    return spawn("python3", ["-c", POSIX_PTY_PY], {
      cwd,
      env: {
        ...env,
        AGY_PTY_ARGV_JSON: JSON.stringify([cmd, ...args]),
        AGY_PTY_CWD: cwd,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  // Fallback to POSIX `script` when python3 is unavailable; run in its own session/process group for clean teardown.
  const quoteSh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const scriptChild =
    platform === "darwin"
      ? spawn("script", ["-q", "/dev/null", cmd, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true })
      : spawn("script", ["-q", "-e", "-c", [cmd, ...args].map(quoteSh).join(" "), "/dev/null"], {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        });
  scriptChild.__agyProcessGroup = true;
  return scriptChild;
}

function listRolloutFiles(sessionsRoot) {
  const files = [];
  if (!existsSync(sessionsRoot)) return files;
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(sessionsRoot, 0);
  return files;
}

export function resolveCodexSessionsRoot(env = process.env) {
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(homedir(), ".codex");
  return join(codexHome, "sessions");
}

export function findRolloutBySessionId(sessionsRoot, sessionId) {
  if (!sessionId || /[\\/]/.test(sessionId)) return null;
  const exactName = `${sessionId}.jsonl`;
  const suffix = `-${sessionId}.jsonl`;
  const files = listRolloutFiles(sessionsRoot);
  return (
    files.find((f) => {
      const base = basename(f);
      return base === exactName || base.endsWith(suffix);
    }) || null
  );
}

function findNewMatchingRollout(sessionsRoot, priorFiles, runtimeProviderId, startedAtMs) {
  const current = listRolloutFiles(sessionsRoot);
  const candidates = current.filter((f) => !priorFiles.has(f));
  for (const file of candidates) {
    try {
      if (statSync(file).mtimeMs + 2_000 < startedAtMs) continue;
      // session_meta can exceed 8 KB due to base_instructions; read the full first line.
      const content = readFileSync(file, "utf8");
      const nl = content.indexOf("\n");
      const firstLine = (nl >= 0 ? content.slice(0, nl) : content).trim();
      if (!firstLine) continue;
      const meta = JSON.parse(firstLine);
      if (meta?.type === "session_meta") {
        const mp = meta.payload?.model_provider || meta.payload?.modelProvider;
        if (!runtimeProviderId || mp === runtimeProviderId) return file;
      }
    } catch {
      // File may still be flushing its first line.
    }
  }
  return null;
}

function terminateChild(child) {
  if (!child || child.killed) return;
  try {
    if (child.stdin?.writable) child.stdin.write("\x03\x03");
  } catch {}
  if (child.__agyProcessGroup && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {}
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  // Allow POSIX python3 wrapper up to ~600ms to escalate SIGKILL to the child process group first.
  setTimeout(() => {
    if (child.__agyProcessGroup && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        if (child.exitCode === null) process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
  }, 1_400).unref();
}

export async function runTuiTurn({
  prompt,
  cwd,
  sandbox,
  effort,
  model,
  providerMeta,
  resumeThreadId = null,
  timeoutMs = 180_000,
  env = process.env,
  childEnv = env,
  resolveSpawn = null,
  platform = process.platform,
  signal = null,
}) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || "Codex TUI turn cancelled."));
  }
  const codexHome = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(homedir(), ".codex");
  const sessionsRoot = join(codexHome, "sessions");
  const startedAtMs = Date.now();

  const priorFiles = new Set(listRolloutFiles(sessionsRoot));
  let trackedRollout = resumeThreadId ? findRolloutBySessionId(sessionsRoot, resumeThreadId) : null;
  let initialLineCount = 0;
  let baseTotal = null;
  let priorModelProvider = null;
  if (trackedRollout) {
    try {
      const prior = parseRolloutFile(trackedRollout);
      initialLineCount = prior.lineCount;
      baseTotal = prior.cumulativeTotal;
      if (typeof prior.modelProvider === "string" && /^[A-Za-z0-9_-]+$/.test(prior.modelProvider)) {
        priorModelProvider = prior.modelProvider;
      }
    } catch {}
  }

  const nonce = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const runtimeProviderId =
    providerMeta && providerMeta.id !== "codex-default"
      ? priorModelProvider || `agy_${providerMeta.id}_k${(providerMeta.slotIdx ?? 0) + 1}_${nonce}`
      : null;

  const rawBin = env.CODEX_BIN || "codex";
  const mockScript = env.CODEX_TUI_SCRIPT || env.CODEX_NODE_SCRIPT;
  // Never pass prompt through cmd.exe argv on Windows .cmd/.bat shims (prevents command injection, %VAR% leaks, and \n truncation).
  let isWindowsCmdShim = false;
  if (!mockScript && platform === "win32") {
    if (resolveSpawn) {
      const probe = resolveSpawn(rawBin, [], childEnv, platform);
      isWindowsCmdShim = Boolean(probe.spawnOptions?.windowsVerbatimArguments);
    } else {
      isWindowsCmdShim = /\.(cmd|bat)$/i.test(rawBin);
    }
  }

  const { args, deliverViaStdin } = buildTuiArgs({
    model,
    sandbox,
    cwd,
    effort,
    providerMeta,
    runtimeProviderId,
    prompt,
    resumeThreadId,
    platform,
    forceStdin: isWindowsCmdShim,
  });

  let child;
  if (mockScript) {
    child = spawn(process.execPath, [mockScript, ...args], {
      cwd,
      env: { ...childEnv, CODEX_HOME: codexHome },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  } else {
    const resolved = resolveSpawn
      ? resolveSpawn(rawBin, args, childEnv, platform)
      : { cmd: rawBin, args, spawnOptions: {} };
    child = spawnInPty(resolved.cmd, resolved.args, {
      cwd,
      env: { ...childEnv, CODEX_HOME: codexHome },
      platform,
      windowsVerbatimArguments: Boolean(resolved.spawnOptions?.windowsVerbatimArguments),
    });
  }

  return await new Promise((resolveTurn, rejectTurn) => {
    let settled = false;
    let ptyTail = "";
    let sawPtyOutput = false;
    let sawComposerPrompt = false;
    let stdinDelivered = false;
    let stdinDebounceTimer = null;
    let stdinMaxTimer = null;
    let stdinSubmitTimer = null;
    let pollTimer = null;
    let timeoutTimer = null;
    let childExited = false;
    let childExitCode = null;

    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason || "Codex TUI turn cancelled."));
      err.cancelled = true;
      err.ambiguous = true;
      finish(false, err);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(stdinDebounceTimer);
      clearTimeout(stdinMaxTimer);
      clearTimeout(stdinSubmitTimer);
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      terminateChild(child);
      const settle = () => {
        if (ok) resolveTurn(val);
        else rejectTurn(val);
      };
      if (childExited || child.exitCode !== null) {
        settle();
        return;
      }
      const waitTimer = setTimeout(settle, 1_600);
      waitTimer.unref?.();
      child.once("close", () => {
        clearTimeout(waitTimer);
        settle();
      });
    };

    const deliverPromptIfNeeded = () => {
      if (!deliverViaStdin || stdinDelivered || settled) return;
      stdinDelivered = true;
      clearTimeout(stdinDebounceTimer);
      clearTimeout(stdinMaxTimer);
      try {
        if (child.stdin?.writable) {
          // Strip embedded bracketed-paste delimiters so diff content cannot close paste mode early.
          const safePaste = String(prompt).replace(/\x1b\[20[01]~/g, "");
          const payload = `\x1b[200~${safePaste}\x1b[201~`;
          const CHUNK_SIZE = 4_096;
          for (let i = 0; i < payload.length; i += CHUNK_SIZE) {
            child.stdin.write(payload.slice(i, i + CHUNK_SIZE));
          }
          // Send Enter after ConPTY key-event drain + codex-rs paste-burst suppression window so multiline pastes always submit.
          const submitDelayMs = 550 + Math.min(950, Math.ceil(payload.length / 250));
          stdinSubmitTimer = setTimeout(() => {
            try {
              if (!settled && child.stdin?.writable) child.stdin.write("\r");
            } catch {}
          }, submitDelayMs);
        }
      } catch {}
    };

    const appendPty = (chunk) => {
      const textChunk = chunk.toString("utf8");
      ptyTail += textChunk;
      if (ptyTail.length > MAX_PTY_OUTPUT_CHARS) ptyTail = ptyTail.slice(-MAX_PTY_OUTPUT_CHARS);
      if (deliverViaStdin && !stdinDelivered) {
        // Real Codex TUI renders the composer prompt glyph `›` (\u203a) once the input pane is mounted and listening.
        if (!sawComposerPrompt && ptyTail.includes("\u203a")) {
          sawComposerPrompt = true;
          clearTimeout(stdinDebounceTimer);
          clearTimeout(stdinMaxTimer);
          stdinDebounceTimer = setTimeout(deliverPromptIfNeeded, 250);
          return;
        }
        if (sawComposerPrompt) return;
        if (!sawPtyOutput) {
          sawPtyOutput = true;
          // Real ConPTY emits init escape bytes before codex.exe mounts its composer; wait for `›` first with a safe ceiling,
          // while keeping fast 250ms/1200ms timers for lightweight mock scripts.
          clearTimeout(stdinMaxTimer);
          stdinMaxTimer = setTimeout(deliverPromptIfNeeded, mockScript ? 1_200 : 4_500);
        }
        clearTimeout(stdinDebounceTimer);
        stdinDebounceTimer = setTimeout(deliverPromptIfNeeded, mockScript ? 250 : 2_500);
      }
    };

    child.stdout?.on("data", appendPty);
    child.stderr?.on("data", appendPty);

    if (deliverViaStdin) {
      // Allow cold-start wrapper startup (e.g. Windows PowerShell Add-Type compilation) before first PTY output arrives.
      const coldCeilingMs = Math.min(10_000, Math.max(1_200, Math.floor(timeoutMs * 0.5)));
      stdinMaxTimer = setTimeout(deliverPromptIfNeeded, coldCeilingMs);
    }

    const inspectRollout = (allowExitFallback) => {
      if (settled) return;
      if (!trackedRollout) {
        trackedRollout = findNewMatchingRollout(sessionsRoot, priorFiles, runtimeProviderId, startedAtMs);
      }
      let parsed = null;
      if (trackedRollout) {
        try {
          parsed = parseRolloutFile(trackedRollout, { fromLine: initialLineCount, baseTotal });
        } catch {
          parsed = null;
        }
      }

      if (parsed?.completed) {
        if (parsed.taskError) {
          const err = new Error(parsed.taskError.message || "Codex TUI turn failed.");
          if (parsed.taskError.statusCode) err.statusCode = parsed.taskError.statusCode;
          if (parsed.taskError.codexErrorInfo != null) err.codexErrorInfo = parsed.taskError.codexErrorInfo;
          if (parsed.hadSideEffects) err.ambiguous = true;
          finish(false, err);
          return;
        }
        finish(true, {
          threadId: parsed.sessionId || resumeThreadId || null,
          text: parsed.lastAgentMessage.trim() || "(Codex completed with empty output)",
          tokenUsage: parsed.tokenUsage,
          model: parsed.model || model,
          compacted: false,
        });
        return;
      }

      if (parsed?.aborted) {
        const err = new Error(parsed.aborted.reason || "Codex TUI turn was aborted.");
        err.ambiguous = true;
        finish(false, err);
        return;
      }

      if (allowExitFallback) {
        if (parsed?.lastError) {
          const err = new Error(parsed.lastError.message || "Codex TUI turn failed.");
          if (parsed.lastError.statusCode) err.statusCode = parsed.lastError.statusCode;
          if (parsed.lastError.codexErrorInfo != null) err.codexErrorInfo = parsed.lastError.codexErrorInfo;
          if (parsed.hadSideEffects) err.ambiguous = true;
          finish(false, err);
          return;
        }
        const ptyErr = extractPtyError(ptyTail);
        const detail = ptyErr?.message || `Codex TUI exited with code ${childExitCode} before completing the turn.`;
        const err = new Error(detail);
        if (ptyErr?.statusCode) err.statusCode = ptyErr.statusCode;
        if (parsed?.hadSideEffects) err.ambiguous = true;
        finish(false, err);
      }
    };

    pollTimer = setInterval(() => inspectRollout(false), POLL_INTERVAL_MS);

    timeoutTimer = setTimeout(() => {
      const err = new Error(`Codex TUI turn timed out after ${timeoutMs}ms.`);
      err.timedOut = true;
      err.ambiguous = true;
      finish(false, err);
    }, timeoutMs);

    child.on("error", (e) => {
      if (e?.code === "ENOENT") {
        finish(
          false,
          new Error(
            `Failed to start Codex CLI "${rawBin}" (ENOENT). Ensure Codex CLI is installed, on PATH (or set CODEX_BIN to the executable path), and any interpreter/cwd exists.`,
            { cause: e },
          ),
        );
        return;
      }
      finish(false, e);
    });

    child.on("close", (code) => {
      childExited = true;
      childExitCode = code;
      // Give the OS a brief moment to flush the final rollout line before fallback inspection.
      setTimeout(() => {
        if (!settled && childExited) inspectRollout(true);
      }, 100);
    });
  });
}
