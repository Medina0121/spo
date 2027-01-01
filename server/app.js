// server/app.js
//
// Factoriza la app Express para que los tests puedan levantarla en un
// puerto efímero con un dataDir temporal y un engine falso, sin tocar
// el servidor real.
//
// En producción sirve `web/dist` (el frontend Vite) + la API. Si
// `web/dist` no existe (aún sin construir), sirve solo la API y un
// mensaje claro en `/`.

import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJobStore } from "./lib/jobStore.js";
import { createRunner } from "./lib/runner.js";
import { createAuthAttemptLimiter } from "./lib/rateLimit.js";
import {
  DEFAULT_DEEZER_ENRICH_TIMEOUT_MS,
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MAX_PLAYLIST_TRACKS,
  DEFAULT_MAX_TRACK_SEARCH_MS,
  DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
  DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
  DEFAULT_MIN_FREE_DISK_MB,
} from "./lib/limits.js";
import {
  JOBS_BODY_LIMIT,
  LOCAL_PRINCIPAL,
  buildCapabilities,
  principalForCode,
} from "./lib/apiV2.js";
import {
  DEFAULT_AUTH_BLOCK_MS,
  DEFAULT_AUTH_MAX_ATTEMPTS,
  DEFAULT_TRUST_PROXY,
  validateServerSecurity,
} from "./lib/serverSecurity.js";
import { createJobsRouter } from "./routes/jobs.js";
import {
  catalogAlbumTracks,
  catalogArtistTop,
  catalogChart,
  searchCatalog,
} from "./lib/catalogSearch.js";
import { createRateLimiter } from "./lib/rateLimit.js";
import { createCastRouter, DEFAULT_COVER_TIMEOUT_MS } from "./routes/cast.js";
import { getMediaTools } from "../src/utils/mediaTools.js";
import { sharedYoutubeEgressManager } from "../src/utils/youtubeEgress.js";
import { getSharedYoutubePoTokenProvider } from "../src/utils/youtubePoToken.js";
import { youtubeProxyStatus } from "../src/utils/youtubeProxy.js";
import { deezerStatus } from "../src/deezer/DeezerRescueDownloader.js";
import { resolvePythonExecutable } from "../src/utils/python.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

// CSP final (verificada contra el build de Vite en web/dist):
// - `script-src 'self'`: el build solo carga /assets/*.js; el
//   <script type="application/ld+json"> del index.html es un bloque
//   de datos, no se ejecuta, y CSP no lo bloquea.
// - `style-src 'self' 'unsafe-inline'`: el frontend usa atributos
//   `style` inline de React (JobRunner.jsx, TrackList.jsx) y no hay
//   bloques <style> inline; los scripts siguen estrictos.
// - `img-src 'self' data:`: favicon local; `connect-src 'self'`:
//   fetch + SSE al mismo origen. Sin fuentes ni imágenes externas.
// - Hosts de AdSense (`pagead2.googlesyndication.com`,
//   `*.googlesyndication.com`, `googleads.g.doubleclick.net`,
//   `tpc.googlesyndication.com`): solo se usan cuando los anuncios
//   están activados en `web/src/config/ads.js`. Con los anuncios
//   desactivados (valor por defecto) nada los pide, así que no
//   relajan nada en la práctica; si un día se quitan los anuncios,
//   estas entradas sobran y se pueden borrar.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://pagead2.googlesyndication.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https://*.googlesyndication.com https://googleads.g.doubleclick.net",
  "font-src 'self'",
  "connect-src 'self' https://pagead2.googlesyndication.com https://googleads.g.doubleclick.net",
  "frame-src https://googleads.g.doubleclick.net https://tpc.googlesyndication.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function securityHeaders(req, res, next) {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  next();
}

// Código de acceso opcional (SPO_ACCESS_CODE): si está definido,
// TODA ruta /api exige el header x-spo-access-code. Sin código, el
// comportamiento local de siempre (Termux en el mismo celular).
// Obligatorio antes de exponer el servidor fuera de casa: sin él,
// cualquiera lista jobs y descarga archivos ajenos.
export const ACCESS_CODE_HEADER = "x-spo-access-code";

const codeMatches = (given, expected) => {
  if (typeof given !== "string" || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

// API v2: varios códigos, uno por persona (SPO_ACCESS_CODES
// separados por coma o salto de línea), sin romper el único
// SPO_ACCESS_CODE de siempre: ambos se suman y se deduplican. Cada
// código deriva su principal dueño de jobs (apiV2.principalForCode);
// el valor del código nunca se guarda ni se loguea.
export const parseAccessCodes = ({ accessCode, accessCodes, env = process.env } = {}) => {
  const raw = [
    accessCode ?? env.SPO_ACCESS_CODE ?? "",
    ...(Array.isArray(accessCodes)
      ? accessCodes
      : String(accessCodes ?? env.SPO_ACCESS_CODES ?? "").split(/[\n,]/)),
  ];
  return [...new Set(raw.map((c) => String(c ?? "").trim()).filter(Boolean))];
};

export const createApp = ({ dataDir, engine, musicDir, accessCode, accessCodes, operationDeps, metadataFetchFn, localLibraryDir, maxPlaylistTracks, jobTimeoutMs, maxJobMb = DEFAULT_MAX_JOB_MB, minFreeDiskMb = DEFAULT_MIN_FREE_DISK_MB, maxTrackSearchMs = DEFAULT_MAX_TRACK_SEARCH_MS, deezerEnrichTimeoutMs = DEFAULT_DEEZER_ENRICH_TIMEOUT_MS, statfsFn, trustProxy = DEFAULT_TRUST_PROXY, authMaxAttempts = DEFAULT_AUTH_MAX_ATTEMPTS, authBlockMs = DEFAULT_AUTH_BLOCK_MS, requireAccessCode = false, coverTimeoutMs = DEFAULT_COVER_TIMEOUT_MS, coverSpawnFn, mediaToolsFn = null, botCheckStatusFn = null, poTokenStatusFn = null, poTokenConfig = {}, youtubeProxyUrl = "", youtubeProxyHealthTimeoutMs = 750, youtubeEgressConfig = {}, soundcloudConfig = {}, deezerRescueConfig = {}, orchestratorConfig = {}, deezerStatusFn = null, catalogFetchFn = null, pythonExecutable = null, ytDlpExecutable = "", maxActiveJobsPerPrincipal = DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL, maxActiveJobsGlobal = DEFAULT_MAX_ACTIVE_JOBS_GLOBAL } = {}) => {
  const expectedCodes = parseAccessCodes({ accessCode, accessCodes });
  const expectedCode = expectedCodes[0] ?? "";
  // [#MEJORAS-12] Despliegue marcado como expuesto sin código: no
  // arrancar. La validación completa (con host y avisos) vive en
  // server/index.js; aquí el freno mínimo para no depender de ella.
  validateServerSecurity({ host: "0.0.0.0", accessCode: expectedCode, requireAccessCode });
  const resolvedDataDir = dataDir ?? path.join(__dirname, "data");
  fs.mkdirSync(resolvedDataDir, { recursive: true });

  const jobStore = createJobStore(resolvedDataDir);
  // [#MEJORAS-4+16] Los límites viajan al runner y al router; si no
  // se pasan, cada uno usa su default (ver server/lib/limits.js).
  // [#MEJORAS-13] El tope de disco también viaja a ambos (camino A
  // en el router, camino B en el runner); `statfsFn` solo se pasa en
  // tests, en producción mide el disco real.
  // [#MEJORAS-7] Caché compartida de metadata/search entre jobs:
  // <dataDir>/cache (en producción, server/data/cache).
  const runner = createRunner({ jobStore, engine, localLibraryDir, maxPlaylistTracks, jobTimeoutMs, maxJobMb, minFreeDiskMb, maxTrackSearchMs, deezerEnrichTimeoutMs, ...(statfsFn ? { statfsFn } : {}), sharedCacheDir: path.join(resolvedDataDir, "cache"), operationDeps: operationDeps ?? {}, metadataFetchFn: metadataFetchFn ?? null });

  const app = express();
  // [#MEJORAS-10] Trust proxy acotado: solo los saltos de proxy de
  // confianza que diga la config (1 detrás de Funnel, 0 sin proxy).
  // Con él, `req.ip` es la IP real del cliente y el rate-limit de
  // 10 jobs/hora se aplica por cliente, no por proxy.
  if (Number(trustProxy) > 0) app.set("trust proxy", Math.floor(Number(trustProxy)));
  app.use(securityHeaders);

  // Auth de /api SIEMPRE (también sin código, para fijar el
  // principal local): con códigos, cada uno deriva su principal y
  // los jobs se filtran por dueño; sin códigos, comportamiento
  // local de siempre. La auth va ANTES de parsear el cuerpo: un
  // cliente sin código no hace que el servidor parsee 256 KB.
  const authLimiter = createAuthAttemptLimiter({ maxFailures: authMaxAttempts, blockMs: authBlockMs });
  app.use("/api", (req, res, next) => {
    req.authConfigured = expectedCodes.length > 0;
    if (!req.authConfigured) {
      req.principal = LOCAL_PRINCIPAL;
      return next();
    }
    const ip = req.ip ?? "unknown";
    const blocked = authLimiter.isBlocked(ip);
    if (blocked) {
      res.setHeader("Retry-After", String(blocked.retryAfterSec));
      return res.status(429).json({
        error: "Demasiados intentos fallidos con el código de acceso. Espera un rato.",
        errorCode: "AUTH_RATE_LIMITED",
        retryAfterSec: blocked.retryAfterSec,
      });
    }
    const given = req.get(ACCESS_CODE_HEADER);
    const matched = expectedCodes.find((code) => codeMatches(given, code));
    if (matched) {
      authLimiter.recordSuccess(ip);
      req.principal = principalForCode(matched);
      return next();
    }
    const failed = authLimiter.recordFailure(ip);
    if (failed.blocked) {
      res.setHeader("Retry-After", String(failed.retryAfterSec));
      return res.status(429).json({
        error: "Demasiados intentos fallidos con el código de acceso. Espera un rato.",
        errorCode: "AUTH_RATE_LIMITED",
        retryAfterSec: failed.retryAfterSec,
      });
    }
    res.status(401).json({
      error: "Código de acceso incorrecto o ausente.",
      errorCode: "UNAUTHORIZED",
    });
  });

  // Cuerpo: /api/jobs admite 256 KB (manifiesto v2 de hasta 1000
  // pistas mínimas); el resto de la API sigue en 10 KB. El límite
  // grande NO es global.
  app.use("/api/jobs", express.json({ limit: JOBS_BODY_LIMIT }));
  app.use("/api", express.json({ limit: "10kb" }));

  // API v2: capacidades reales (autenticado como toda /api).
  app.get("/api/capabilities", async (req, res) => {
    let youtubePoToken = null;
    try {
      youtubePoToken = poTokenStatusFn
        ? await poTokenStatusFn()
        : await getSharedYoutubePoTokenProvider({
            config: poTokenConfig,
            pythonExecutable:
              pythonExecutable ??
              (() => {
                try { return resolvePythonExecutable(null); } catch { return "python3"; }
              })(),
            ytDlpExecutable,
          }).status();
    } catch {
      youtubePoToken = null;
    }
    res.json(
      buildCapabilities({
        maxPlaylistTracks: maxPlaylistTracks ?? DEFAULT_MAX_PLAYLIST_TRACKS,
        jobTimeoutMs: jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS,
        maxJobMb,
        minFreeDiskMb,
        authConfigured: expectedCodes.length > 0,
        multiplePrincipals: expectedCodes.length > 1,
        mediaTools: mediaToolsFn ? mediaToolsFn() : getMediaTools(),
        youtubeBotCheck: botCheckStatusFn
          ? botCheckStatusFn()
          : (sharedYoutubeEgressManager.configure({ proxyUrl: youtubeProxyUrl, statePath: youtubeEgressConfig.statePath ?? "", cooldownMs: youtubeEgressConfig.cooldownMs, minIntervalMs: youtubeEgressConfig.minIntervalMs, budgetPerHour: youtubeEgressConfig.budgetPerHour }), sharedYoutubeEgressManager.status({ poAvailable: youtubePoToken?.available ?? null })),
        youtubePoToken,
        youtubeProxy: await youtubeProxyStatus(youtubeProxyUrl, { timeoutMs: youtubeProxyHealthTimeoutMs }),
        soundcloud: soundcloudConfig ?? {},
        // [#RESCATE-DEEZER] Estado del contenedor Deemix (docker
        // inspect + caché 30 s, sin red ni ARL); inyectable en tests
        // con deezerStatusFn. Sin contenedor corriendo, available
        // es false y el cliente lo muestra tal cual.
        deezerRescue: deezerRescueConfig ?? {},
        deezerStatus: deezerStatusFn
          ? await deezerStatusFn()
          : await deezerStatus(deezerRescueConfig?.container ?? "deemix"),
        orchestrator: orchestratorConfig ?? {},
        maxActiveJobsPerPrincipal,
        maxActiveJobsGlobal,
      }),
    );
  });

  // Catálogo de Buscar (Deezer público, sin credenciales): tras la
  // misma auth de /api y con tope por IP para no gastar la cuota
  // pública con un bucle del cliente.
  const catalogLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 60,
    message: "Demasiadas búsquedas seguidas. Se espera un minuto y se reintenta.",
  });
  const catalogHandler = (fn) => async (req, res) => {
    const rate = catalogLimiter.check(req.ip ?? "unknown");
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSec));
      return res.status(429).json({
        error: "Demasiadas búsquedas seguidas. Se espera un minuto y se reintenta.",
        errorCode: "RATE_LIMITED",
        retryAfterSec: rate.retryAfterSec,
      });
    }
    try {
      const out = await fn(req);
      return res.json(out);
    } catch (err) {
      const code = err?.code === "INVALID_SEARCH" ? "INVALID_SEARCH" : "CATALOG_SEARCH_FAILED";
      return res.status(code === "INVALID_SEARCH" ? 400 : 502).json({
        error:
          code === "INVALID_SEARCH"
            ? err.message
            : "No se pudo consultar el catálogo de música. Se reintenta en unos minutos.",
        errorCode: code,
        errorDetail: err?.message ?? null,
      });
    }
  };
  const catalogDeps = catalogFetchFn ? { fetchFn: catalogFetchFn } : {};
  // Antes de /api/search a secas no hace falta orden (rutas distintas),
  // pero queda junto: chart para Buscar vacío, misma auth y tope.
  app.get("/api/search/chart", catalogHandler((req) =>
    catalogChart({ limit: req.query.limit, ...catalogDeps }),
  ));
  app.get("/api/search", catalogHandler((req) =>
    searchCatalog({ q: req.query.q, type: req.query.type ?? "track", limit: req.query.limit, ...catalogDeps }),
  ));
  app.get("/api/search/album/:id", catalogHandler((req) =>
    catalogAlbumTracks({ albumId: req.params.id, ...catalogDeps }),
  ));
  app.get("/api/search/artist/:id/top", catalogHandler((req) =>
    catalogArtistTop({ artistId: req.params.id, ...catalogDeps }),
  ));

  app.use("/api/jobs", createJobsRouter({ jobStore, runner, metadataFetchFn, maxPlaylistTracks, jobTimeoutMs, maxJobMb, minFreeDiskMb, maxActiveJobsPerPrincipal, maxActiveJobsGlobal, ...(statfsFn ? { statfsFn } : {}) }));
  // [#MEJORAS-14] Timeout duro del ffmpeg de la portada y caché en
  // memoria (ver server/routes/cast.js); `coverSpawnFn` solo se pasa
  // en tests, en producción es el spawn real.
  app.use("/api/cast", createCastRouter({ musicDir, coverTimeoutMs, ...(coverSpawnFn ? { spawnFn: coverSpawnFn } : {}) }));

  const distDir = path.join(REPO_ROOT, "web", "dist");
  if (fs.existsSync(path.join(distDir, "index.html"))) {
    app.use(express.static(distDir));
    // SPA fallback: todo lo que no sea API ni asset sirve index.html.
    app.get("/{*splat}", (req, res, next) => {
      if (req.path.startsWith("/api/")) return next();
      res.sendFile(path.join(distDir, "index.html"));
    });
  } else {
    app.get("/", (req, res) =>
      res.json({
        message:
          "spo web API — el frontend (web/dist) aún no está construido. Ejecuta `pnpm web:build`.",
        api: "/api/jobs",
      }),
    );
  }

  app.use((req, res) => res.status(404).json({ error: "Ruta no encontrada." }));

  // Middleware de errores real: sin stack traces en las respuestas.
  // El detalle va solo al log del servidor.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === "entity.parse.failed") {
      return res.status(400).json({ error: "JSON inválido.", errorCode: "INVALID_JSON" });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({
        error: "Cuerpo demasiado grande.",
        errorCode: "BODY_TOO_LARGE",
      });
    }
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  });

  return { app, jobStore, runner };
};
