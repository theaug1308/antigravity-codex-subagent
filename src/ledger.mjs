// Role -> effort mapping and JSONL token cost ledger with baseline-aware cache diagnostics.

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

function normalizePricing(pricing) {
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) return null;
  const { inputPer1M, cachedInputPer1M, outputPer1M } = pricing;
  if (
    !Number.isFinite(inputPer1M) || inputPer1M < 0 ||
    !Number.isFinite(cachedInputPer1M) || cachedInputPer1M < 0 ||
    !Number.isFinite(outputPer1M) || outputPer1M < 0
  ) {
    return null;
  }
  return { inputPer1M, cachedInputPer1M, outputPer1M };
}

function round6(n) {
  return Number(n.toFixed(6));
}

export function resolveCacheWarnThreshold(env = process.env) {
  const raw = env.CODEX_CACHE_WARN_THRESHOLD;
  if (raw === undefined || raw === null || String(raw).trim() === "") return CACHE_HIT_WARN_THRESHOLD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) return CACHE_HIT_WARN_THRESHOLD;
  return n;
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

export function buildUsageRecord({
  provider,
  model,
  rotatedFrom = null,
  transport = "app-server",
  role,
  effort,
  tokenUsage,
  pricing = null,
  isBaseline = false,
  cacheWarnThreshold = CACHE_HIT_WARN_THRESHOLD,
  cacheHint = null,
}) {
  const isPlain = tokenUsage != null && typeof tokenUsage === "object" && !Array.isArray(tokenUsage);
  const hasInput = isPlain && tokenUsage.inputTokens !== undefined && tokenUsage.inputTokens !== null && Number.isFinite(Number(tokenUsage.inputTokens));
  const hasCached = isPlain && tokenUsage.cachedInputTokens !== undefined && tokenUsage.cachedInputTokens !== null && Number.isFinite(Number(tokenUsage.cachedInputTokens));
  const hasTelemetry = hasInput;
  const inputTokens = hasTelemetry ? toSafeTokenInt(tokenUsage.inputTokens) : 0;
  const cachedInputTokens = hasTelemetry && hasCached ? Math.min(inputTokens, toSafeTokenInt(tokenUsage.cachedInputTokens)) : 0;
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = isPlain ? toSafeTokenInt(tokenUsage.outputTokens) : 0;
  const cacheHitRate = hasTelemetry && hasCached && inputTokens > 0 ? cachedInputTokens / inputTokens : null;

  const threshold =
    Number.isFinite(cacheWarnThreshold) && cacheWarnThreshold >= 0 && cacheWarnThreshold <= 1
      ? cacheWarnThreshold
      : CACHE_HIT_WARN_THRESHOLD;
  const lowCacheWarning = !isBaseline && cacheHitRate !== null && cacheHitRate < threshold;

  const pricingSnapshot = normalizePricing(pricing);
  const estimatedCost =
    pricingSnapshot && hasTelemetry
      ? (uncachedInputTokens * pricingSnapshot.inputPer1M + cachedInputTokens * pricingSnapshot.cachedInputPer1M + outputTokens * pricingSnapshot.outputPer1M) / 1_000_000
      : null;
  const estimatedSavings =
    pricingSnapshot && hasTelemetry && hasCached
      ? (cachedInputTokens * Math.max(0, pricingSnapshot.inputPer1M - pricingSnapshot.cachedInputPer1M)) / 1_000_000
      : null;

  return {
    timestamp: new Date().toISOString(),
    provider: provider || "codex-default",
    model: model || "default",
    rotatedFrom: typeof rotatedFrom === "string" && rotatedFrom.trim() ? rotatedFrom.trim() : null,
    transport: transport === "tui" ? "tui" : "app-server",
    role: role || null,
    effort: effort || "default",
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheHitRate: cacheHitRate === null ? null : Number(cacheHitRate.toFixed(4)),
    isBaseline: Boolean(isBaseline),
    cacheWarnThreshold: threshold,
    cacheHint: cacheHint || null,
    lowCacheWarning,
    pricingSnapshot,
    estimatedCost,
    estimatedSavings,
  };
}

export function formatUsageLines(record) {
  const pct = record.cacheHitRate === null ? "N/A" : `${(record.cacheHitRate * 100).toFixed(1)}%`;
  const baselineTag = record.isBaseline ? " (baseline)" : "";
  const costTag =
    record.estimatedCost !== null
      ? ` est_cost=$${record.estimatedCost.toFixed(4)}${record.estimatedSavings > 0 ? ` saved=$${record.estimatedSavings.toFixed(4)}` : ""}`
      : "";
  const rotatedTag = record.rotatedFrom ? ` rotated_from=${record.rotatedFrom}` : "";
  const transportTag = ` transport=${record.transport || "app-server"}`;
  const lines = [
    `[Usage] provider=${record.provider} model=${record.model}${rotatedTag}${transportTag}${record.role ? ` role=${record.role}` : ""} effort=${record.effort} input=${record.inputTokens} (cached=${record.cachedInputTokens}, uncached=${record.uncachedInputTokens}, cache_hit=${pct})${baselineTag} output=${record.outputTokens}${costTag}`,
  ];
  if (record.lowCacheWarning) {
    const thrPct = `${((record.cacheWarnThreshold ?? CACHE_HIT_WARN_THRESHOLD) * 100).toFixed(0)}%`;
    const hint = record.cacheHint ? ` Hint: ${record.cacheHint}.` : "";
    lines.push(
      `[Cache Warning] Cache hit rate dropped to ${pct} (< ${thrPct}) — cached=${record.cachedInputTokens}, uncached=${record.uncachedInputTokens}, output=${record.outputTokens} (provider=${record.provider}, model=${record.model}, effort=${record.effort}).${hint}`,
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

function formatPoolHealthLines(poolHealth) {
  if (!Array.isArray(poolHealth) || !poolHealth.length) return [];
  const lines = ["Key pool health:"];
  for (const p of poolHealth) {
    const slotText = p.slots.length
      ? p.slots
          .map((s) => {
            const cd = s.cooldownRemainingMs > 0 ? ` ${Math.ceil(s.cooldownRemainingMs / 1000)}s` : "";
            return `${s.label}:${s.status}${cd}`;
          })
          .join(", ")
      : "no key set";
    const activeModel = p.activeModel || p.model;
    const transportPart = p.transport && p.transport !== "app-server" ? `, ${p.transport}` : "";
    const unavailPart =
      Array.isArray(p.unavailableModelsToday) && p.unavailableModelsToday.length
        ? ` [unavailable today: ${p.unavailableModelsToday.join(", ")}]`
        : "";
    lines.push(`- ${p.id} (${activeModel}, ${p.wireApi}${transportPart}): ${slotText}${unavailPart}`);
  }
  return lines;
}

export async function summarizeLedgerData(limit = 20, env = process.env, options = {}) {
  const poolHealth = Array.isArray(options.poolHealth) ? options.poolHealth : null;
  const filePath = resolveLedgerPath(env);

  let rows = [];
  let disabled = false;
  if (!filePath) {
    disabled = true;
  } else {
    try {
      const raw = await readFile(filePath, "utf8");
      rows = raw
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
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  const totals = rows.reduce(
    (acc, r) => {
      acc.runs += 1;
      acc.inputTokens += toSafeTokenInt(r.inputTokens);
      acc.cachedInputTokens += toSafeTokenInt(r.cachedInputTokens);
      acc.uncachedInputTokens += toSafeTokenInt(r.uncachedInputTokens);
      acc.outputTokens += toSafeTokenInt(r.outputTokens);
      if (r.lowCacheWarning) acc.lowCacheWarnings += 1;
      if (typeof r.estimatedCost === "number" && Number.isFinite(r.estimatedCost)) {
        acc.pricedRuns += 1;
        acc.totalEstimatedCost += r.estimatedCost;
        if (typeof r.estimatedSavings === "number" && Number.isFinite(r.estimatedSavings)) {
          acc.totalEstimatedSavings += r.estimatedSavings;
        }
      } else {
        acc.unpricedRuns += 1;
      }
      return acc;
    },
    {
      runs: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      lowCacheWarnings: 0,
      pricedRuns: 0,
      unpricedRuns: 0,
      totalEstimatedCost: 0,
      totalEstimatedSavings: 0,
    },
  );

  const avgCacheHitRate =
    totals.inputTokens > 0 ? Number((totals.cachedInputTokens / totals.inputTokens).toFixed(4)) : null;
  const totalCostOut = totals.pricedRuns > 0 ? round6(totals.totalEstimatedCost) : null;
  const totalSavingsOut = totals.pricedRuns > 0 ? round6(totals.totalEstimatedSavings) : null;

  const parsedLimit = typeof limit === "number" && Number.isFinite(limit) ? limit : 20;
  const count = parsedLimit === 0 ? 0 : parsedLimit < 0 ? 20 : Math.max(1, Math.min(100, Math.floor(parsedLimit)));
  const recent = count === 0 ? [] : rows.slice(-count);

  return {
    ledgerPath: filePath,
    disabled,
    cacheWarnThreshold: resolveCacheWarnThreshold(env),
    totals: {
      ...totals,
      avgCacheHitRate,
      totalEstimatedCost: totalCostOut,
      totalEstimatedSavings: totalSavingsOut,
    },
    poolHealth,
    recent,
  };
}

export function formatLedgerSummary(data, format = "text") {
  const { ledgerPath, disabled, totals, poolHealth, recent } = data;
  if (format === "json") {
    return JSON.stringify({ ledgerPath, disabled, totals, poolHealth, recent }, null, 2);
  }

  const poolLines = formatPoolHealthLines(poolHealth);
  if (disabled) {
    return ["Cost ledger is disabled (CODEX_LEDGER_FILE=off).", ...poolLines].join("\n");
  }
  if (!totals.runs) {
    return [`No ledger entries yet (${ledgerPath}).`, ...poolLines].join("\n");
  }

  const { avgCacheHitRate, totalEstimatedCost: totalCostOut, totalEstimatedSavings: totalSavingsOut } = totals;
  const avgHit = avgCacheHitRate !== null ? `${(avgCacheHitRate * 100).toFixed(1)}%` : "N/A";
  const costSummary =
    totalCostOut !== null
      ? ` | est_cost=$${totalCostOut.toFixed(4)} (saved=$${totalSavingsOut.toFixed(4)}, priced=${totals.pricedRuns}, unpriced=${totals.unpricedRuns})`
      : "";
  const recentLines = recent.map((r) => {
    const pct = r.cacheHitRate === null || r.cacheHitRate === undefined ? "N/A" : `${(r.cacheHitRate * 100).toFixed(1)}%`;
    const costBit = typeof r.estimatedCost === "number" && Number.isFinite(r.estimatedCost) ? ` cost=$${r.estimatedCost.toFixed(4)}` : "";
    const tag = r.isBaseline ? " [BASELINE]" : r.lowCacheWarning ? " [LOW CACHE]" : "";
    const rotBit = r.rotatedFrom ? ` (rotated_from=${r.rotatedFrom})` : "";
    const transportBit = r.transport && r.transport !== "app-server" ? ` [${r.transport}]` : "";
    return `- ${r.timestamp} | ${r.provider}/${r.model}${rotBit}${transportBit} | role=${r.role ?? "-"} effort=${r.effort} | in=${toSafeTokenInt(r.inputTokens)} (cached=${toSafeTokenInt(r.cachedInputTokens)}, uncached=${toSafeTokenInt(r.uncachedInputTokens)}, hit=${pct}) out=${toSafeTokenInt(r.outputTokens)}${costBit}${tag}`;
  });

  const out = [
    `Ledger: ${ledgerPath}`,
    `Total runs: ${totals.runs} | input=${totals.inputTokens} (cached=${totals.cachedInputTokens}, uncached=${totals.uncachedInputTokens}, avg_cache_hit=${avgHit}) | output=${totals.outputTokens} | low_cache_warnings=${totals.lowCacheWarnings}${costSummary}`,
  ];
  if (poolLines.length) out.push("", ...poolLines);
  if (recent.length) out.push("", `Recent ${recent.length} run(s):`, ...recentLines);
  return out.join("\n");
}

export async function summarizeLedger(limit = 20, env = process.env, options = {}) {
  const format = options.format === "json" ? "json" : "text";
  const data = await summarizeLedgerData(limit, env, options);
  return formatLedgerSummary(data, format);
}
