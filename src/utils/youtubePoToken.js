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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
    playerClient: ["auto", "default", "mweb"].includes(String(input.player_client ?? "auto").trim().toLowerCase())
      ? String(input.player_client ?? "auto").trim().toLowerCase()
      : "auto",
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

// yt-dlp standalone (zipapp/ELF) no tiene importlib.metadata del plugin:
// el wheel se deja como archivo en un plugin-dir soportado
// (~/.config/yt-dlp/plugins/*.whl) y se detecta por nombre/versión.
export const poTokenPluginDirs = ({
  homeDir = os.homedir(),
  xdgConfigHome = process.env.XDG_CONFIG_HOME || "",
  ytDlpExecutable = "",
} = {}) => {
  const dirs = [];
  const add = (dir) => { if (dir && !dirs.includes(dir)) dirs.push(dir); };
  if (xdgConfigHome) {
    add(path.join(xdgConfigHome, "yt-dlp", "plugins"));
    add(path.join(xdgConfigHome, "yt-dlp-plugins"));
  }
  add(path.join(homeDir, ".config", "yt-dlp", "plugins"));
  add(path.join(homeDir, ".yt-dlp", "plugins"));
  add(path.join(homeDir, "yt-dlp-plugins"));
  add("/etc/yt-dlp/plugins");
  add("/etc/yt-dlp-plugins");
  if (ytDlpExecutable) add(path.join(path.dirname(ytDlpExecutable), "yt-dlp-plugins"));
  return dirs;
};

export const detectPoTokenPluginArchive = ({
  homeDir,
  xdgConfigHome,
  ytDlpExecutable = "",
  fsFn = fs,
} = {}) => {
  for (const dir of poTokenPluginDirs({ homeDir, xdgConfigHome, ytDlpExecutable })) {
    let entries = [];
    try { entries = fsFn.readdirSync(dir); } catch { continue; }
    for (const entry of entries) {
      const archive = /^bgutil-ytdlp-pot-provider-(\d+\.\d+\.\d+)\.(?:whl|zip|egg)$/i.exec(entry);
      if (archive) return { available: true, version: archive[1], pluginDir: dir };
      if (/^bgutil-ytdlp-pot-provider$/i.test(entry)) {
        const extractorDir = path.join(dir, entry, "yt_dlp_plugins", "extractor");
        try {
          const files = fsFn.readdirSync(extractorDir);
          if (files.some((file) => /bgutil/i.test(file))) {
            let version = null;
            try {
              version = fsFn.readFileSync(path.join(dir, entry, ".spo-version"), "utf8").trim() || null;
            } catch {}
            return { available: true, version, pluginDir: dir };
          }
        } catch {}
      }
    }
  }
  return { available: false, version: null, pluginDir: null };
};

export const detectPoTokenPlugin = ({
  pythonExecutable = "python3",
  ytDlpExecutable = "",
  spawnSyncFn = spawnSync,
  now = () => Date.now(),
  forceRefresh = false,
  homeDir,
  xdgConfigHome,
  fsFn,
} = {}) => {
  const key = `${String(pythonExecutable || "python3")}\n${String(ytDlpExecutable || "")}`;
  const hit = pluginCache.get(key);
  if (!forceRefresh && hit && now() - hit.atMs < 300_000) return hit.value;
  let value;
  try {
    if (ytDlpExecutable) {
      const versionResult = spawnSyncFn(ytDlpExecutable, ["--version"], {
        encoding: "utf8",
        timeout: 10_000,
      });
      const archive = detectPoTokenPluginArchive({
        homeDir, xdgConfigHome, ytDlpExecutable, fsFn,
      });
      value = versionResult?.status === 0 && archive.available
        ? {
            available: true,
            version: archive.version,
            ytDlpVersion: String(versionResult.stdout || "").trim().split(/\s+/)[0] || null,
            reasonCode: null,
          }
        : {
            available: false,
            version: null,
            ytDlpVersion: null,
            reasonCode: "PO_TOKEN_PLUGIN_UNAVAILABLE",
          };
      pluginCache.set(key, { atMs: now(), value });
      return value;
    }
    const result = spawnSyncFn(
      String(pythonExecutable || "python3"),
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
  ytDlpExecutable = "",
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
      playerClient: cfg.playerClient,
      // Provider sano + plugin presente NO prueba que yt-dlp haya
      // pedido token: el cliente default puede no necesitarlo.
      generationConfirmed: false,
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
        : detectPoTokenPlugin({ pythonExecutable, ytDlpExecutable, now });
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
    configure: (nextConfig, nextPythonExecutable = null, nextYtDlpExecutable = null) => {
      const next = normalizePoTokenConfig(nextConfig);
      if (JSON.stringify(next) !== JSON.stringify(cfg)) {
        cfg = next;
        cached = null;
        cachedAtMs = 0;
      }
      if (nextPythonExecutable) pythonExecutable = nextPythonExecutable;
      if (nextYtDlpExecutable !== null) ytDlpExecutable = nextYtDlpExecutable;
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
  else if (opts.config || opts.pythonExecutable || opts.ytDlpExecutable) {
    shared.configure(opts.config ?? {}, opts.pythonExecutable ?? null, opts.ytDlpExecutable ?? null);
  }
  return shared;
};

// Deno/EJS: desde yt-dlp 2025.11 el soporte YouTube completo pide
// runtime JS externo + EJS; sin él faltan formatos y el fallo se
// disfraza. Solo detección segura (versiones), sin ejecutar descargas.
let jsRuntimeCache = null;
export const detectJsRuntime = ({ spawnSyncFn = spawnSync, pythonExecutable = "python3", now = () => Date.now(), forceRefresh = false } = {}) => {
  if (!forceRefresh && jsRuntimeCache && now() - jsRuntimeCache.atMs < 300_000) return jsRuntimeCache.value;
  const probe = (cmd, args) => {
    try {
      const r = spawnSyncFn(cmd, args, { encoding: "utf8", timeout: 10_000 });
      return r?.status === 0 ? String(r.stdout || "").trim().split("\n")[0] || null : null;
    } catch { return null; }
  };
  const deno = probe("deno", ["--version"]);
  const node = probe("node", ["--version"]);
  let ejsVersion = null;
  try {
    const r = spawnSyncFn(String(pythonExecutable || "python3"), ["-c", "import importlib.metadata as m; print(m.version('yt-dlp-ejs'))"], { encoding: "utf8", timeout: 10_000 });
    if (r?.status === 0) ejsVersion = String(r.stdout || "").trim() || null;
  } catch {}
  const value = {
    denoAvailable: Boolean(deno),
    denoVersion: deno ? (deno.match(/deno\s+(\S+)/i)?.[1] ?? deno) : null,
    nodeAvailable: Boolean(node),
    nodeVersion: node,
    ejsAvailable: Boolean(ejsVersion),
    ejsVersion,
    // yt-dlp usa Deno por defecto; Node exige --js-runtimes node.
    preferred: deno ? "deno" : node ? "node" : null,
    warning: !deno && !node
      ? "sin runtime JS (Deno/Node): yt-dlp puede perder formatos YouTube"
      : !ejsVersion
        ? "EJS (yt-dlp-ejs) no detectado en el Python de yt-dlp"
        : null,
  };
  jsRuntimeCache = { atMs: now(), value };
  return value;
};
