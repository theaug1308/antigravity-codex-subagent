// Provider profiles, env-only key loading, 429 key rotation, and safe fallback routing.

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WIRE_APIS = new Set(["responses", "chat"]);
const REVIEW_MODES = new Set(["native", "diff"]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_SECRET_FIELDS = ["apiKey", "api_key", "key", "secret", "token", "bearer"];
const DEFAULT_CONFIG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "../providers.json");

export function classifyError(errOrMessage = "") {
  const errObj = errOrMessage && typeof errOrMessage === "object" ? errOrMessage : null;
  const status = Number(errObj?.statusCode ?? errObj?.status ?? errObj?.httpStatusCode);
  if (status === 429) return "rate_limit";
  if (status === 500 || status === 502 || status === 503 || status === 504) return "provider_down";

  const code = typeof errObj?.code === "string" ? errObj.code.toUpperCase() : "";
  if (["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE"].includes(code)) {
    return "provider_down";
  }

  const message = typeof errOrMessage === "string" ? errOrMessage : errObj?.message || String(errOrMessage);
  if (
    /\b(?:status|http|code|error)[:\s]+429\b|\b429\s+too many requests\b|\brate[ _-]?limit(?:ed| exceeded)?\b|\btoo many requests\b|\bquota exceeded\b|\binsufficient[_ ]quota\b/i.test(
      message,
    )
  ) {
    return "rate_limit";
  }
  if (
    /\b(?:status|http|code|error)[:\s]+50[0234]\b|\b50[0234]\s+(?:internal server error|bad gateway|service unavailable|gateway timeout)\b|\bservice unavailable\b|\bbad gateway\b|\bgateway timeout\b|\brequest timed out\b|\bturn timed out\b|\boperation timed out\b|\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b|\bsocket hang up\b|\bfetch failed\b|\bserver overloaded\b|\boverloaded_error\b|\bCodex app-server closed\b/i.test(
      message,
    )
  ) {
    return "provider_down";
  }
  return "fatal";
}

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
  if (!/^https?:\/\/\S+$/i.test(baseUrl)) {
    throw new Error(`Provider "${id}" requires a valid http(s) "baseUrl".`);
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
        `Provider "${id}" has invalid env var name "${envName}" in "keyEnv". Pass an environment variable name, never a raw key.`,
      );
    }
    const rawVal = env[envName];
    if (typeof rawVal !== "string" || !rawVal.trim()) continue;

    const parts = rawVal.split(",").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;

    // Always bind normalized secret(s) to collision-free synthetic env vars (safe for Windows case-insensitivity and hyphen/underscore IDs).
    parts.forEach((secret, subIdx) => {
      secrets.add(secret);
      const syntheticEnv = `__AGY_CODEX_KEY_${nextEnvSeq()}`;
      childEnv[syntheticEnv] = secret;
      const suffix = parts.length > 1 ? `[${subIdx + 1}]` : "";
      slots.push({
        label: `#${slots.length + 1} (${envName}${suffix})`,
        codexEnvKey: syntheticEnv,
      });
    });
  }

  return { id, name, baseUrl, wireApi, reviewMode, model, envNames, slots };
}

export class ProviderRouter {
  constructor(rawConfig, env = process.env) {
    this.childEnv = { ...env };
    this.secrets = new Set();
    this.providers = new Map();
    this.activeKeyIdx = new Map();
    this.keyEpoch = new Map();
    this.enabled = Boolean(rawConfig);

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
      this.providers.set(id, parseProviderEntry(id, raw, env, this.childEnv, this.secrets, nextEnvSeq));
      this.activeKeyIdx.set(id, 0);
      this.keyEpoch.set(id, 0);
    }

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
      const explicitFile = resolve(env.CODEX_PROVIDERS_FILE.trim());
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
    return out;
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

    for (let pIdx = 0; pIdx < candidates.length; pIdx++) {
      const provider = candidates[pIdx];
      if (!provider.slots.length) {
        const msg = `Provider "${provider.name}" skipped: no non-empty API key found in ${provider.envNames.join(", ")}.`;
        failures.push(msg);
        if (pIdx < candidates.length - 1) {
          notices.push(`[Routing Notice] ${msg} Falling back to "${candidates[pIdx + 1].name}".`);
        }
        continue;
      }

      const startSlot = this.activeKeyIdx.get(provider.id) % provider.slots.length;
      for (let offset = 0; offset < provider.slots.length; offset++) {
        const slotIdx = (startSlot + offset) % provider.slots.length;
        const slot = provider.slots[slotIdx];
        const epochAtStart = this.keyEpoch.get(provider.id);
        const rotated = attemptCount > 0;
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
          // Only update activeKeyIdx if no concurrent request rotated it while we were in flight.
          if (this.keyEpoch.get(provider.id) === epochAtStart && this.activeKeyIdx.get(provider.id) !== slotIdx) {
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
          });
          failures.push(`${provider.name} ${slot.label}: ${safeMsg}`);

          // Do not automatically replay a turn with an ambiguous execution outcome (e.g., workspace-write timeout).
          if (rawErr?.ambiguous && !allowAmbiguousFallback) {
            throw new Error(
              `[Routing Notice] Aborted automatic fallback because execution outcome is ambiguous: ${safeMsg}`,
            );
          }

          if (kind === "rate_limit") {
            const hasMoreKeys = offset < provider.slots.length - 1;
            if (hasMoreKeys) {
              const nextSlotIdx = (startSlot + offset + 1) % provider.slots.length;
              this.activeKeyIdx.set(provider.id, nextSlotIdx);
              this.keyEpoch.set(provider.id, (this.keyEpoch.get(provider.id) || 0) + 1);
              notices.push(
                `[Routing Notice] Provider "${provider.name}" key ${slot.label} hit 429 rate limit -> rotated to key ${provider.slots[nextSlotIdx].label}.`,
              );
              continue;
            }
            const nextProv = candidates.slice(pIdx + 1).find((c) => c.slots.length > 0);
            if (nextProv) {
              notices.push(
                `[Routing Notice] Provider "${provider.name}" exhausted all ${provider.slots.length} key(s) with 429 -> switched to fallback provider "${nextProv.name}" (model: ${nextProv.model}).`,
              );
            }
            break;
          }

          if (kind === "provider_down") {
            const nextProv = candidates.slice(pIdx + 1).find((c) => c.slots.length > 0);
            if (nextProv) {
              notices.push(
                `[Routing Notice] Provider "${provider.name}" unavailable (${safeMsg}) -> switched to fallback provider "${nextProv.name}" (model: ${nextProv.model}).`,
              );
            }
            break;
          }

          throw new Error(safeMsg);
        }
      }
    }

    throw new Error(
      this.redact(`All configured providers/keys failed:\n- ${failures.join("\n- ")}`),
    );
  }
}
