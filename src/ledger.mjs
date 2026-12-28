// Role -> effort mapping and JSONL token cost ledger with <55% cache-hit warning.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const CACHE_HIT_WARN_THRESHOLD = 0.55;

export const ROLE_EFFORT = Object.freeze({
  fixer: "medium",
  verify: "high",
  reviewer: "xhigh",
  architect: "max",
});

function toSafeTokenInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
}

export function resolveRoleEffort(role, explicitEffort, fallbackEffort) {
  if (role != null && role !== "") {
    if (typeof role !== "string" || !(role in ROLE_EFFORT)) {
      throw new Error(`Invalid role "${role}". Allowed: ${Object.keys(ROLE_EFFORT).join(", ")}.`);
    }
  }
  const normalizedRole = role || null;
  const effort = explicitEffort || (normalizedRole ? ROLE_EFFORT[normalizedRole] : fallbackEffort || undefined);
  return { role: normalizedRole, effort };
}

export function resolveLedgerPath(env = process.env) {
  const configured = typeof env.CODEX_LEDGER_FILE === "string" ? env.CODEX_LEDGER_FILE.trim() : "";
  if (configured === "off" || configured === "none" || configured === "false") return null;
  if (configured) return resolve(configured);
  if (env.PLUGIN_DATA) return join(resolve(env.PLUGIN_DATA), "cost-ledger.jsonl");
  return join(homedir(), ".gemini", "antigravity", "codex-cost-ledger.jsonl");
}

export function buildUsageRecord({ provider, model, role, effort, tokenUsage }) {
  const inputTokens = toSafeTokenInt(tokenUsage?.inputTokens);
  const cachedInputTokens = Math.min(inputTokens, toSafeTokenInt(tokenUsage?.cachedInputTokens));
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = toSafeTokenInt(tokenUsage?.outputTokens);
  const cacheHitRate = inputTokens > 0 ? cachedInputTokens / inputTokens : null;
  const lowCacheWarning = cacheHitRate !== null && cacheHitRate < CACHE_HIT_WARN_THRESHOLD;

  return {
    timestamp: new Date().toISOString(),
    provider: provider || "codex-default",
    model: model || "default",
    role: role || null,
    effort: effort || "default",
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheHitRate: cacheHitRate === null ? null : Number(cacheHitRate.toFixed(4)),
    lowCacheWarning,
  };
}

export function formatUsageLines(record) {
  const pct = record.cacheHitRate === null ? "n/a" : `${(record.cacheHitRate * 100).toFixed(1)}%`;
  const lines = [
    `[Usage] provider=${record.provider} model=${record.model}${record.role ? ` role=${record.role}` : ""} effort=${record.effort} input=${record.inputTokens} (cached=${record.cachedInputTokens}, uncached=${record.uncachedInputTokens}, cache_hit=${pct}) output=${record.outputTokens}`,
  ];
  if (record.lowCacheWarning) {
    lines.push(
      `[Cache Warning] Cache hit rate dropped to ${pct} (< 55%) — cached=${record.cachedInputTokens}, uncached=${record.uncachedInputTokens}, output=${record.outputTokens} (provider=${record.provider}, model=${record.model}, effort=${record.effort}).`,
    );
  }
  return lines;
}

// ponytail: append-only JSONL ledger without file locking; switch to SQLite only if concurrent multi-process writes collide.
export async function appendLedgerRecord(record, env = process.env) {
  const filePath = resolveLedgerPath(env);
  if (!filePath) return null;
  await mkdir(dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return filePath;
}

export async function summarizeLedger(limit = 20, env = process.env) {
  const filePath = resolveLedgerPath(env);
  if (!filePath) return "Cost ledger is disabled (CODEX_LEDGER_FILE=off).";

  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return `No ledger entries yet (${filePath}).`;
    throw err;
  }

  const rows = raw
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

  if (!rows.length) return `No ledger entries yet (${filePath}).`;

  const totals = rows.reduce(
    (acc, r) => {
      acc.input += toSafeTokenInt(r.inputTokens);
      acc.cached += toSafeTokenInt(r.cachedInputTokens);
      acc.uncached += toSafeTokenInt(r.uncachedInputTokens);
      acc.output += toSafeTokenInt(r.outputTokens);
      if (r.lowCacheWarning) acc.warnings += 1;
      return acc;
    },
    { input: 0, cached: 0, uncached: 0, output: 0, warnings: 0 },
  );

  const avgHit = totals.input > 0 ? `${((totals.cached / totals.input) * 100).toFixed(1)}%` : "n/a";
  const parsedLimit = typeof limit === "number" && Number.isFinite(limit) ? Math.floor(limit) : 20;
  const count = parsedLimit === 0 ? 0 : Math.max(1, Math.min(100, parsedLimit));
  const recent = count === 0 ? [] : rows.slice(-count);
  const recentLines = recent.map((r) => {
    const pct = r.cacheHitRate === null ? "n/a" : `${(r.cacheHitRate * 100).toFixed(1)}%`;
    return `- ${r.timestamp} | ${r.provider}/${r.model} | role=${r.role ?? "-"} effort=${r.effort} | in=${toSafeTokenInt(r.inputTokens)} (cached=${toSafeTokenInt(r.cachedInputTokens)}, uncached=${toSafeTokenInt(r.uncachedInputTokens)}, hit=${pct}) out=${toSafeTokenInt(r.outputTokens)}${r.lowCacheWarning ? " [LOW CACHE]" : ""}`;
  });

  const out = [
    `Ledger: ${filePath}`,
    `Total runs: ${rows.length} | input=${totals.input} (cached=${totals.cached}, uncached=${totals.uncached}, avg_cache_hit=${avgHit}) | output=${totals.output} | low_cache_warnings=${totals.warnings}`,
  ];
  if (recent.length) {
    out.push("", `Recent ${recent.length} run(s):`, ...recentLines);
  }
  return out.join("\n");
}
