// Provider profiles, env-only key loading, 429 key rotation, and safe fallback routing.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WIRE_APIS = new Set(["responses", "chat"]);
const REVIEW_MODES = new Set(["native", "diff"]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_ENV_NAME_RE = /(?:^|_)(?:API_KEY|SECRET|TOKEN)$/i;
const SENSITIVE_QUERY_KEYS = new Set(["api_key", "apikey", "key", "token", "secret", "access_token", "auth"]);
const FORBIDDEN_SECRET_FIELDS = ["apiKey", "api_key", "key", "secret", "token", "bearer"];
const DEFAULT_CONFIG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../providers.json");

const RATE_LIMIT_CODEX_ERRORS = new Set([
  "rateLimitExceeded",
  "usageLimitExceeded",
  "apiKeySpendLimitExceeded",
]);
const PROVIDER_DOWN_CODEX_ERRORS = new Set([
  "serverOverloaded",
  "internalServerError",
  "flexUnavailable",
  "policyCapacityUnavailable",
]);
const TRANSPORT_CODEX_ERROR_KEYS = [
  "responseTooManyFailedAttempts",
  "responseStreamDisconnected",
  "responseStreamConnectionFailed",
  "httpConnectionFailed",
];

function classifyCodexErrorInfo(info) {
  if (!info) return null;
  if (typeof info === "string") {
    if (RATE_LIMIT_CODEX_ERRORS.has(info)) return "rate_limit";
    if (PROVIDER_DOWN_CODEX_ERRORS.has(info)) return "provider_down";
    return null;
  }
  if (typeof info !== "object" || Array.isArray(info)) return null;
  for (const key of TRANSPORT_CODEX_ERROR_KEYS) {
    const nested = info[key];
    if (!nested || typeof nested !== "object") continue;
    const status = Number(nested.httpStatusCode);
    if (status === 429) return "rate_limit";
    if (status === 500 || status === 502 || status === 503 || status === 504) return "provider_down";
    if (nested.httpStatusCode == null) return "provider_down";
  }
  for (const value of Object.values(info)) {
    if (!value || typeof value !== "object") continue;
    const status = Number(value.httpStatusCode);
    if (status === 429) return "rate_limit";
    if (status === 500 || status === 502 || status === 503 || status === 504) return "provider_down";
  }
  return null;
}

export function classifyError(errOrMessage = "") {
  const errObj = errOrMessage && typeof errOrMessage === "object" ? errOrMessage : null;
  const status = Number(errObj?.statusCode ?? errObj?.status ?? errObj?.httpStatusCode);
  if (status === 429) return "rate_limit";
  if (status === 500 || status === 502 || status === 503 || status === 504) return "provider_down";

  const codexKind = classifyCodexErrorInfo(errObj?.codexErrorInfo);
  if (codexKind) return codexKind;

  const code = typeof errObj?.code === "string" ? errObj.code.toUpperCase() : "";
  if (["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE"].includes(code)) {
    return "provider_down";
  }

  const message = typeof errOrMessage === "string" ? errOrMessage : errObj?.message || String(errOrMessage);
  if (
    /\b(?:status|http|code|error)[:\s]+429\b|\b429\s+too many requests\b|\brate[ _-]?limit(?:ed| exceeded)?\b|\btoo many requests\b|\bquota exceeded\b|\binsufficient[_ ]quota\b|\busage limit exceeded\b/i.test(
      message,
    )
  ) {
    return "rate_limit";
  }
  if (
    /\b(?:status|http|code|error)[:\s]+50[0234]\b|\b50[0234]\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)\b|\binternal server error\b|\bservice unavailable\b|\bbad gateway\b|\bgateway timeout\b|\brequest timed out\b|\bturn timed out\b|\boperation timed out\b|\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b|\bsocket hang up\b|\bfetch failed\b|\bserver overloaded\b|\boverloaded_error\b|\bCodex app-server closed\b/i.test(
      message,
    )
  ) {
    return "provider_down";
  }
  return "fatal";
}

function parsePricing(id, pricing) {
  if (pricing === undefined) return null;
  const fields = ["inputPer1M", "cachedInputPer1M", "outputPer1M"];
  const isObject = (value) => value && typeof value === "object" && !Array.isArray(value);
  const invalid = new Error(`Provider "${id}" requires pricing with finite non-negative rates.`);
  function rates(value) {
    if (!isObject(value) || fields.some((key) => !Number.isFinite(value[key]) || value[key] < 0)) throw invalid;
    return Object.fromEntries(fields.map((key) => [key, value[key]]));
  }
  if (!isObject(pricing)) throw invalid;
  const defaults = fields.some((key) => key in pricing) ? rates(pricing) : null;
  const models = new Map();
  if ("models" in pricing) {
    if (!isObject(pricing.models)) throw invalid;
    for (const [model, value] of Object.entries(pricing.models)) {
      if (!model.trim()) throw invalid;
      models.set(model, rates(value));
    }
  }
  if (!defaults && !models.size) throw invalid;
  return { defaults, models };
}

const healthySlot = { failures: 0, cooldownUntil: 0, cooldownGen: 0, lastErrorKind: null, lastStatus: "healthy" };

function parseProviderEntry(id, raw, env, childEnv, secrets, nextEnvSeq) {
  if (!raw || typeof raw !== "object") throw new Error(`Provider "${id}" must be an object.`);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new Error(`Provider id "${id}" may only contain letters, digits, "_" or "-".`);
  }
  for (const bad of FORBIDDEN_SECRET_FIELDS) {
    if (bad in raw) {
      throw new Error(
        `Provider "${id}" contains forbidden field "${bad}". Never put raw API keys in config; use "keyEnv" with environment variable name(s).`,
      );
    }
  }

  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new Error(`Provider "${id}" requires a valid http(s) "baseUrl".`);
  }
  if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || /\s/.test(baseUrl)) {
    throw new Error(`Provider "${id}" requires a valid http(s) "baseUrl".`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error(`Provider "${id}" must not embed credentials in "baseUrl". Use "keyEnv" instead.`);
  }
  for (const paramKey of parsedUrl.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEYS.has(paramKey.toLowerCase())) {
      throw new Error(`Provider "${id}" must not embed credentials in "baseUrl" query parameters. Use "keyEnv" instead.`);
    }
  }
  const wireApi = raw.wireApi ?? "responses";
  if (!WIRE_APIS.has(wireApi)) {
    throw new Error(`Provider "${id}" has invalid wireApi "${wireApi}". Allowed: responses, chat.`);
  }
  const reviewMode = raw.reviewMode ?? null;
  if (reviewMode !== null && !REVIEW_MODES.has(reviewMode)) {
    throw new Error(`Provider "${id}" has invalid reviewMode "${reviewMode}". Allowed: native, diff.`);
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!model) throw new Error(`Provider "${id}" requires a non-empty "model".`);

  const envNames = Array.isArray(raw.keyEnv) ? raw.keyEnv : [raw.keyEnv];
  if (!envNames.length || envNames.some((n) => typeof n !== "string" || !n.trim())) {
    throw new Error(`Provider "${id}" requires "keyEnv" (string or non-empty string array of env var names).`);
  }

  const slots = [];
  for (const rawEnvName of envNames) {
    const envName = rawEnvName.trim();
    if (!ENV_NAME_RE.test(envName) || /^sk-[A-Za-z0-9_-]{10,}/i.test(envName)) {
      throw new Error(
        `Provider "${id}" has an invalid env var name in "keyEnv". Pass an environment variable name, never a raw key.`,
      );
    }
    const rawVal = env[envName];
    if (typeof rawVal !== "string" || !rawVal.trim()) continue;

    const parts = rawVal.split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;

    // Remove source env var from childEnv so custom non-*KEY* names are never inherited by subagent shells.
    delete childEnv[envName];

    // Always bind normalized secret(s) to collision-free synthetic env vars (safe for Windows case-insensitivity and hyphen/underscore IDs).
    parts.forEach((secret, subIdx) => {
      secrets.add(secret);
      const syntheticEnv = `__AGY_CODEX_KEY_${nextEnvSeq()}`;
      childEnv[syntheticEnv] = secret;
      const suffix = parts.length > 1 ? `[${subIdx + 1}]` : "";
      slots.push({
        label: `#${slots.length + 1} (${envName}${suffix})`,
        codexEnvKey: syntheticEnv,
        ...healthySlot,
      });
    });
  }

  return {
    id,
    name,
    baseUrl,
    baseOrigin: parsedUrl.origin,
    wireApi,
    reviewMode,
    model,
    envNames,
    slots,
    pricing: parsePricing(id, raw.pricing),
  };
}

function collectEnvSecrets(env, secrets) {
  if (!env || typeof env !== "object") return;
  for (const [k, v] of Object.entries(env)) {
    if (!SECRET_ENV_NAME_RE.test(k) || typeof v !== "string") continue;
    for (const part of v.split(",")) {
      const trimmed = part.trim();
      if (trimmed.length >= 8) secrets.add(trimmed);
    }
  }
}

export class ProviderRouter {
  constructor(rawConfig, env = process.env, options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.cooldownBaseMs = options.cooldownBaseMs ?? 30_000;
    this.cooldownMaxMs = options.cooldownMaxMs ?? 120_000;
    this.jitterRatio = options.jitterRatio ?? 0.1;
    this.childEnv = { ...env };
    this.secrets = new Set();
    this.endpoints = [];
    this.providers = new Map();
    this.activeKeyIdx = new Map();
    this.keyEpoch = new Map();
    this.enabled = Boolean(rawConfig);

    collectEnvSecrets(env, this.secrets);

    if (!rawConfig) {
      this.defaultProvider = null;
      this.fallbackOrder = [];
      return;
    }

    const entries = rawConfig.providers;
    if (!entries || typeof entries !== "object" || !Object.keys(entries).length) {
      throw new Error("Provider config requires a non-empty `providers` object.");
    }
    let envSeq = 1;
    const nextEnvSeq = () => envSeq++;
    for (const [id, raw] of Object.entries(entries)) {
      const parsed = parseProviderEntry(id, raw, env, this.childEnv, this.secrets, nextEnvSeq);
      this.providers.set(id, parsed);
      this.activeKeyIdx.set(id, 0);
      this.keyEpoch.set(id, 0);
      const trimmedUrl = parsed.baseUrl.replace(/\/+$/, "");
      if (trimmedUrl) this.endpoints.push({ match: trimmedUrl, label: `[endpoint:${id}]` });
      if (parsed.baseOrigin && parsed.baseOrigin !== trimmedUrl) {
        this.endpoints.push({ match: parsed.baseOrigin, label: `[endpoint:${id}]` });
      }
    }
    this.endpoints.sort((a, b) => b.match.length - a.match.length);

    const requestedDefault = env.CODEX_PROVIDER || rawConfig.defaultProvider || Object.keys(entries)[0];
    if (!this.providers.has(requestedDefault)) {
      throw new Error(`Default provider "${requestedDefault}" is not defined in providers.`);
    }
    this.defaultProvider = requestedDefault;

    const rawOrder = Array.isArray(rawConfig.fallbackOrder)
      ? rawConfig.fallbackOrder
      : Object.keys(entries);
    for (const id of rawOrder) {
      if (!this.providers.has(id)) {
        throw new Error(`fallbackOrder references unknown provider "${id}".`);
      }
    }
    this.fallbackOrder = rawOrder;
  }

  static fromEnvironment(env = process.env) {
    if (env.CODEX_PROVIDERS_JSON) {
      return new ProviderRouter(JSON.parse(env.CODEX_PROVIDERS_JSON), env);
    }
    if (env.CODEX_PROVIDERS_FILE && env.CODEX_PROVIDERS_FILE.trim()) {
      const rawFile = env.CODEX_PROVIDERS_FILE.trim();
      if (rawFile === "off" || rawFile === "none" || rawFile === "false") {
        return new ProviderRouter(null, env);
      }
      const explicitFile = resolve(rawFile);
      if (!existsSync(explicitFile)) {
        throw new Error(`CODEX_PROVIDERS_FILE does not exist: ${explicitFile}`);
      }
      return new ProviderRouter(JSON.parse(readFileSync(explicitFile, "utf8")), env);
    }
    const implicitCandidates = [
      env.PLUGIN_DATA ? resolve(env.PLUGIN_DATA, "providers.json") : null,
      DEFAULT_CONFIG_PATH,
    ].filter(Boolean);

    for (const file of implicitCandidates) {
      if (existsSync(file)) {
        return new ProviderRouter(JSON.parse(readFileSync(file, "utf8")), env);
      }
    }
    return new ProviderRouter(null, env);
  }

  redact(text = "") {
    let out = String(text);
    for (const secret of this.secrets) {
      if (secret && secret.length >= 6 && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED_KEY]");
      }
    }
    out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED_KEY]");
    out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_KEY]");
    for (const { match, label } of this.endpoints) {
      if (match && out.includes(match)) {
        out = out.split(match).join(label);
      }
    }
    return out;
  }

  getPricing(providerId, model) {
    const provider = this.providers.get(providerId);
    const pricing = provider?.pricing;
    if (!pricing) return null;
    const rates = pricing.models.get(model ?? provider.model) ?? pricing.defaults;
    return rates ? { ...rates } : null;
  }

  getPoolHealth() {
    const now = this.now();
    return Array.from(this.providers.values(), ({ id, name, model, wireApi, reviewMode, slots }) => ({
      id, name, model, wireApi, reviewMode, activeSlotIdx: this.getActiveSlotIdx(id),
      slots: slots.map(({ label, failures, cooldownUntil, lastErrorKind, lastStatus }) => ({
        label, failures, lastErrorKind,
        status: lastStatus === "cooldown" && cooldownUntil <= now ? "recovering" : lastStatus,
        cooldownRemainingMs: Math.max(0, cooldownUntil - now),
      })),
    }));
  }

  getActiveSlotIdx(providerId) {
    if (!this.enabled) return 0;
    const provider = this.providers.get(providerId || this.defaultProvider);
    if (!provider || !provider.slots.length) return 0;
    return this.activeKeyIdx.get(provider.id) % provider.slots.length;
  }

  resolveReviewMode(preferredProviderId, explicitMode, env = process.env) {
    if (explicitMode != null && explicitMode !== "") {
      if (!REVIEW_MODES.has(explicitMode)) {
        throw new Error(`Invalid review mode "${explicitMode}". Allowed: native, diff.`);
      }
      return explicitMode;
    }
    const envMode = typeof env.CODEX_REVIEW_MODE === "string" ? env.CODEX_REVIEW_MODE.trim() : "";
    if (envMode) {
      if (!REVIEW_MODES.has(envMode)) {
        throw new Error(`Invalid CODEX_REVIEW_MODE "${envMode}". Allowed: native, diff.`);
      }
      return envMode;
    }
    if (this.enabled) {
      const target = this.providers.get(preferredProviderId || this.defaultProvider);
      if (target?.reviewMode) return target.reviewMode;
    }
    return "native";
  }

  buildCandidateSequence(preferredId) {
    if (!this.enabled) return [];
    const startId = preferredId || this.defaultProvider;
    const provider = this.providers.get(startId);
    if (!provider) {
      throw new Error(
        `Unknown provider "${startId}". Available: ${[...this.providers.keys()].join(", ")}.`,
      );
    }
    const order = [startId, ...this.fallbackOrder.filter((id) => id !== startId)];
    return order.map((id) => this.providers.get(id));
  }

  buildThreadOverride(provider, slotIdx, modelOverride) {
    const slot = provider.slots[slotIdx];
    const runtimeProviderId = `agy_${provider.id}_k${slotIdx + 1}`;
    return {
      modelProvider: runtimeProviderId,
      model: modelOverride || provider.model,
      config: {
        model_providers: {
          [runtimeProviderId]: {
            name: provider.name,
            base_url: provider.baseUrl,
            wire_api: provider.wireApi,
            env_key: slot.codexEnvKey,
          },
        },
      },
    };
  }

  async execute(preferredProviderId, modelOverride, runAttempt, options = {}) {
    const allowAmbiguousFallback = options.allowAmbiguousFallback !== false;
    const preferredSlotIdx = Number.isInteger(options.preferredSlotIdx) ? options.preferredSlotIdx : null;

    if (!this.enabled) {
      const meta = {
        id: "codex-default",
        name: "codex-default",
        model: modelOverride || "default",
        slotIdx: 0,
        keyLabel: "codex-config",
      };
      const res = await runAttempt({
        threadOverride: modelOverride ? { model: modelOverride } : {},
        providerMeta: meta,
        rotated: false,
      });
      return { ...res, notices: [], providerMeta: meta };
    }

    const candidates = this.buildCandidateSequence(preferredProviderId);
    const notices = [];
    const failures = [];
    let attemptCount = 0;
    let switchedFromPrior = false;
    let announcedTargetId = null;

    const findNextReadyProvider = (afterIdx) => {
      const now = this.now();
      return candidates.slice(afterIdx + 1).find((c) => c.slots.some((s) => s.cooldownUntil <= now)) || null;
    };

    for (let pIdx = 0; pIdx < candidates.length; pIdx++) {
      const provider = candidates[pIdx];
      if (!provider.slots.length) {
        const msg = `Provider "${provider.name}" skipped: no non-empty API key found in ${provider.envNames.join(", ")}.`;
        failures.push(msg);
        switchedFromPrior = true;
        const nextReady = findNextReadyProvider(pIdx);
        if (nextReady && announcedTargetId !== nextReady.id) {
          announcedTargetId = nextReady.id;
          notices.push(`[Routing Notice] ${msg} Falling back to "${nextReady.name}" (model: ${nextReady.model}).`);
        }
        continue;
      }

      const activeSlot = this.activeKeyIdx.get(provider.id) % provider.slots.length;
      const canPinSlot =
        pIdx === 0 &&
        preferredSlotIdx !== null &&
        preferredSlotIdx >= 0 &&
        preferredSlotIdx < provider.slots.length &&
        provider.slots[preferredSlotIdx].cooldownUntil <= this.now();
      const startSlot = canPinSlot ? preferredSlotIdx : activeSlot;
      let triedAnySlot = false;
      for (let offset = 0; offset < provider.slots.length; offset++) {
        const slotIdx = (startSlot + offset) % provider.slots.length;
        const slot = provider.slots[slotIdx];
        if (slot.cooldownUntil > this.now()) continue;
        triedAnySlot = true;
        const epochAtStart = this.keyEpoch.get(provider.id);
        const cooldownGenAtStart = slot.cooldownGen;
        const rotated = attemptCount > 0 || switchedFromPrior;
        attemptCount++;

        const effectiveModel = pIdx === 0 && modelOverride ? modelOverride : provider.model;
        const threadOverride = this.buildThreadOverride(provider, slotIdx, effectiveModel);

        const providerMeta = {
          id: provider.id,
          name: provider.name,
          model: effectiveModel,
          wireApi: provider.wireApi,
          slotIdx,
          keyLabel: slot.label,
        };

        try {
          const result = await runAttempt({ threadOverride, providerMeta, rotated });
          // Guard against a stale concurrent success clearing a newer 429 cooldown (M1).
          if (slot.cooldownGen === cooldownGenAtStart) {
            slot.failures = 0;
            slot.cooldownUntil = 0;
            slot.lastErrorKind = null;
            slot.lastStatus = "healthy";
          }
          // Only update activeKeyIdx if no concurrent request rotated it while we were in flight,
          // and don't overwrite activeKeyIdx merely because an existing thread pinned an older healthy slot.
          const isPinnedReuse = canPinSlot && slotIdx === preferredSlotIdx && preferredSlotIdx !== activeSlot;
          if (!isPinnedReuse && this.keyEpoch.get(provider.id) === epochAtStart && this.activeKeyIdx.get(provider.id) !== slotIdx) {
            this.activeKeyIdx.set(provider.id, slotIdx);
            this.keyEpoch.set(provider.id, epochAtStart + 1);
          }
          return { ...result, notices, providerMeta };
        } catch (rawErr) {
          const safeMsg = this.redact(rawErr?.message || String(rawErr));
          const kind = classifyError({
            message: safeMsg,
            code: rawErr?.code,
            statusCode: rawErr?.statusCode ?? rawErr?.status ?? rawErr?.httpStatusCode,
            codexErrorInfo: rawErr?.codexErrorInfo,
          });
          failures.push(`${provider.name} ${slot.label}: ${safeMsg}`);
          slot.lastErrorKind = kind;
          slot.lastStatus = "error";
          if (kind === "rate_limit") {
            slot.failures++;
            slot.cooldownGen++;
            slot.lastStatus = "cooldown";
            const retry = rawErr?.retryAfterMs;
            const base = Math.min(this.cooldownMaxMs, this.cooldownBaseMs * 2 ** (slot.failures - 1));
            const delay = Number.isFinite(retry) && retry > 0
              ? Math.min(300_000, retry)
              : Math.min(this.cooldownMaxMs, Math.max(0, base * (1 + (this.random() * 2 - 1) * this.jitterRatio)));
            slot.cooldownUntil = Math.max(slot.cooldownUntil, this.now() + delay);
          }

          // Do not automatically replay a turn with an ambiguous execution outcome (e.g., workspace-write timeout or post-side-effect failure).
          if (rawErr?.ambiguous && !allowAmbiguousFallback) {
            throw new Error(
              `[Routing Notice] Aborted automatic fallback because execution outcome is ambiguous: ${safeMsg}`,
            );
          }

          if (kind === "rate_limit") {
            while (offset + 1 < provider.slots.length) {
              const nextSlotIdx = (startSlot + offset + 1) % provider.slots.length;
              if (provider.slots[nextSlotIdx].cooldownUntil > this.now()) {
                offset++;
                continue;
              }
              this.activeKeyIdx.set(provider.id, nextSlotIdx);
              this.keyEpoch.set(provider.id, (this.keyEpoch.get(provider.id) || 0) + 1);
              notices.push(
                `[Routing Notice] Provider "${provider.name}" key ${slot.label} hit 429 rate limit -> rotated to key ${provider.slots[nextSlotIdx].label}.`,
              );
              break;
            }
            if (offset + 1 < provider.slots.length) continue;
            switchedFromPrior = true;
            const nextReady = findNextReadyProvider(pIdx);
            if (nextReady) {
              announcedTargetId = nextReady.id;
              notices.push(
                `[Routing Notice] Provider "${provider.name}" exhausted all ${provider.slots.length} key(s) with 429 -> switched to fallback provider "${nextReady.name}" (model: ${nextReady.model}).`,
              );
            }
            break;
          }

          if (kind === "provider_down") {
            switchedFromPrior = true;
            const nextReady = findNextReadyProvider(pIdx);
            if (nextReady) {
              announcedTargetId = nextReady.id;
              notices.push(
                `[Routing Notice] Provider "${provider.name}" unavailable (${safeMsg}) -> switched to fallback provider "${nextReady.name}" (model: ${nextReady.model}).`,
              );
            }
            break;
          }

          throw new Error(safeMsg);
        }
      }
      if (!triedAnySlot) {
        switchedFromPrior = true;
        const remaining = Math.min(...provider.slots.map((slot) => slot.cooldownUntil)) - this.now();
        if (remaining > 0) {
          const etaSec = Math.ceil(remaining / 1000);
          failures.push(`${provider.name}: all ${provider.slots.length} key(s) cooling down (retry in ${etaSec}s).`);
          const nextReady = findNextReadyProvider(pIdx);
          if (nextReady && announcedTargetId !== nextReady.id) {
            announcedTargetId = nextReady.id;
            notices.push(
              `[Routing Notice] Provider "${provider.name}" has all keys cooling down (retry in ${etaSec}s) -> switched to fallback provider "${nextReady.name}" (model: ${nextReady.model}).`,
            );
          } else if (!nextReady) {
            notices.push(`[Routing Notice] Provider "${provider.name}" has all keys cooling down. Retry in ${etaSec}s.`);
          }
        }
      }
    }

    const now = this.now();
    let earliest = Infinity;
    for (const { slots } of candidates) {
      for (const { cooldownUntil } of slots) {
        if (cooldownUntil > now) earliest = Math.min(earliest, cooldownUntil);
      }
    }
    if (earliest < Infinity) failures.push(`Earliest retry in ${Math.ceil((earliest - now) / 1000)}s.`);
    throw new Error(
      this.redact(`All configured providers/keys failed:\n- ${failures.join("\n- ")}`),
    );
  }
}
