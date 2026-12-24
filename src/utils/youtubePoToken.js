// src/utils/youtubePoToken.js
//
// Proveedor local de PO token (bgutil) para yt-dlp. spo nunca ve ni
// guarda el token: solo comprueba que el servidor local responde en
// /ping y que el plugin Python está en el mismo entorno que yt-dlp;
// el plugin pide el token por video dentro del proceso yt-dlp.
//
// Seguridad: solo URLs http de loopback. El proveedor no tiene auth,
// así que apuntarlo a otra máquina convertiría un helper local en un
// servicio de tokens para terceros. Sin provider/plugin se degrada al
// comportamiento anterior, sin cookies ni cuentas.

import { spawnSync } from "node:child_process";

export const DEFAULT_PO_TOKEN_URL = "http://127.0.0.1:4416";
export const PO_TOKEN_PROVIDER_VERSION = "2.0.2";
export const PO_TOKEN_MIN_YT_DLP_VERSION = "2025.05.22";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const normalizePoTokenConfig = (raw = {}) => {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  let provider = String(input.provider ?? "auto").trim().toLowerCase();
  let url = typeof input.url === "string" ? input.url.trim() : "";
  // Compatibilidad con la forma corta provider: "http://127.0.0.1:4416".
  if (/^https?:\/\//i.test(provider)) {
    url = provider;
    provider = "auto";
  }
  if (!["auto", "off", "http"].includes(provider)) provider = "auto";
  if (!url) url = DEFAULT_PO_TOKEN_URL;
  let parsed = null;
  let validUrl = false;
  try {
    parsed = new URL(url);
    validUrl =
      parsed.protocol === "http:" &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) &&
      !parsed.username &&
      !parsed.password;
    if (validUrl) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
      parsed.search = "";
      parsed.hash = "";
      url = parsed.toString().replace(/\/$/, "");
    }
  } catch {
    validUrl = false;
  }
  const timeoutRaw = Number(input.health_timeout_ms);
  const cacheRaw = Number(input.cache_ttl_ms);
  return {
    provider,
    enabled: provider !== "off",
    url,
    validUrl,
    healthTimeoutMs:
      Number.isFinite(timeoutRaw) && timeoutRaw > 0
        ? Math.min(Math.floor(timeoutRaw), 10_000)
        : 750,
    cacheTtlMs:
      Number.isFinite(cacheRaw) && cacheRaw >= 0
        ? Math.min(Math.floor(cacheRaw), 300_000)
        : 30_000,
  };
};

export const poTokenExtractorArgs = (statusOrConfig) => {
  const cfg = statusOrConfig?.url
    ? normalizePoTokenConfig(statusOrConfig)
    : null;
  const available =
    statusOrConfig?.available === true ||
    (cfg?.enabled && cfg.validUrl && statusOrConfig?.providerHealthy === true && statusOrConfig?.pluginAvailable === true);
  if (!available) return [];
  const url = statusOrConfig.url ?? cfg?.url ?? DEFAULT_PO_TOKEN_URL;
  return ["--extractor-args", `youtubepot-bgutilhttp:base_url=${url}`];
};

const pluginCache = new Map();
export const detectPoTokenPlugin = ({
  pythonExecutable = "python3",
  spawnSyncFn = spawnSync,
  now = () => Date.now(),
  forceRefresh = false,
} = {}) => {
  const key = String(pythonExecutable || "python3");
  const hit = pluginCache.get(key);
  if (!forceRefresh && hit && now() - hit.atMs < 300_000) return hit.value;
  let value;
  try {
    const result = spawnSyncFn(
      key,
      [
        "-c",
        "import importlib.metadata as m,json; print(json.dumps({'plugin':m.version('bgutil-ytdlp-pot-provider'),'ytDlp':m.version('yt-dlp')}))",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    if (result?.status === 0) {
      const parsed = JSON.parse(String(result.stdout || "{}").trim());
      value = {
        available: Boolean(parsed.plugin),
        version: parsed.plugin ?? null,
        ytDlpVersion: parsed.ytDlp ?? null,
        reasonCode: null,
      };
    } else {
      value = {
        available: false,
        version: null,
        ytDlpVersion: null,
        reasonCode: "PO_TOKEN_PLUGIN_UNAVAILABLE",
      };
    }
  } catch {
    value = {
      available: false,
      version: null,
      ytDlpVersion: null,
      reasonCode: "PO_TOKEN_PLUGIN_UNAVAILABLE",
    };
  }
  pluginCache.set(key, { atMs: now(), value });
  return value;
};

export const createYoutubePoTokenProvider = ({
  config = {},
  fetchFn = globalThis.fetch,
  pluginFn = null,
  pythonExecutable = "python3",
  now = () => Date.now(),
} = {}) => {
  let cfg = normalizePoTokenConfig(config);
  let cached = null;
  let cachedAtMs = 0;
  let inFlight = null;
  let lastStateKey = null;

  const buildStatus = ({ healthy, version = null, reasonCode = null, plugin }) => {
    const available = Boolean(cfg.enabled && cfg.validUrl && healthy && plugin?.available);
    const stateKey = !cfg.enabled
      ? "off"
      : available
        ? `available:${cfg.url}:${version ?? plugin?.version ?? "unknown"}`
        : `unavailable:${cfg.url}:${reasonCode ?? plugin?.reasonCode ?? "unknown"}`;
    return {
      provider: cfg.provider,
      enabled: cfg.enabled,
      url: cfg.url,
      validUrl: cfg.validUrl,
      providerHealthy: Boolean(healthy),
      providerVersion: version,
      pluginAvailable: Boolean(plugin?.available),
      pluginVersion: plugin?.version ?? null,
      ytDlpVersion: plugin?.ytDlpVersion ?? null,
      available,
      stateKey,
      reasonCode: available
        ? null
        : !cfg.enabled
          ? "PO_TOKEN_DISABLED"
          : !cfg.validUrl
            ? "PO_TOKEN_URL_NOT_LOOPBACK"
            : reasonCode ?? plugin?.reasonCode ?? "PO_TOKEN_PROVIDER_UNAVAILABLE",
      extractorArgs: available ? poTokenExtractorArgs({ available: true, url: cfg.url }) : [],
      checkedAt: new Date(now()).toISOString(),
    };
  };

  const refresh = async ({ force = false } = {}) => {
    if (!cfg.enabled || !cfg.validUrl) {
      cached = buildStatus({
        healthy: false,
        plugin: { available: false, version: null, ytDlpVersion: null },
      });
      cachedAtMs = now();
      return cached;
    }
    if (!force && cached && now() - cachedAtMs < cfg.cacheTtlMs) return cached;
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const plugin = pluginFn
        ? await pluginFn()
        : detectPoTokenPlugin({ pythonExecutable, now });
      let healthy = false;
      let version = null;
      let reasonCode = null;
      try {
        const response = await fetchFn(`${cfg.url}/ping`, {
          method: "GET",
          signal: AbortSignal.timeout(cfg.healthTimeoutMs),
          headers: { accept: "application/json" },
        });
        healthy = response?.ok === true;
        if (healthy) {
          try {
            const body = await response.json();
            version =
              typeof body?.version === "string"
                ? body.version
                : typeof body?.serverVersion === "string"
                  ? body.serverVersion
                  : null;
          } catch {
            version = null;
          }
        } else {
          reasonCode = "PO_TOKEN_PROVIDER_UNHEALTHY";
        }
      } catch {
        reasonCode = "PO_TOKEN_PROVIDER_UNAVAILABLE";
      }
      cached = buildStatus({ healthy, version, reasonCode, plugin });
      cachedAtMs = now();
      return cached;
    })().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };

  return {
    configure: (nextConfig, nextPythonExecutable = null) => {
      const next = normalizePoTokenConfig(nextConfig);
      if (JSON.stringify(next) !== JSON.stringify(cfg)) {
        cfg = next;
        cached = null;
        cachedAtMs = 0;
      }
      if (nextPythonExecutable) pythonExecutable = nextPythonExecutable;
      return cfg;
    },
    status: async (opts = {}) => {
      const status = await refresh(opts);
      const changed = lastStateKey !== null && lastStateKey !== status.stateKey;
      const becameAvailable =
        changed && status.available && !String(lastStateKey).startsWith("available:");
      lastStateKey = status.stateKey;
      return { ...status, changed, becameAvailable };
    },
    cachedStatus: () =>
      cached ?? buildStatus({ healthy: false, plugin: { available: false } }),
  };
};

let shared = null;
export const getSharedYoutubePoTokenProvider = (opts = {}) => {
  if (!shared) shared = createYoutubePoTokenProvider(opts);
  else if (opts.config || opts.pythonExecutable) {
    shared.configure(opts.config ?? {}, opts.pythonExecutable ?? null);
  }
  return shared;
};
