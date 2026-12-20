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
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MAX_TRACK_SEARCH_MS,
  DEFAULT_MIN_FREE_DISK_MB,
} from "./lib/limits.js";
import {
  DEFAULT_AUTH_BLOCK_MS,
  DEFAULT_AUTH_MAX_ATTEMPTS,
  DEFAULT_TRUST_PROXY,
  validateServerSecurity,
} from "./lib/serverSecurity.js";
import { createJobsRouter } from "./routes/jobs.js";
import { createCastRouter, DEFAULT_COVER_TIMEOUT_MS } from "./routes/cast.js";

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

export function createApp({ dataDir, engine, musicDir, accessCode, metadataFetchFn, localLibraryDir, maxPlaylistTracks, jobTimeoutMs, maxJobMb = DEFAULT_MAX_JOB_MB, minFreeDiskMb = DEFAULT_MIN_FREE_DISK_MB, maxTrackSearchMs = DEFAULT_MAX_TRACK_SEARCH_MS, deezerEnrichTimeoutMs = DEFAULT_DEEZER_ENRICH_TIMEOUT_MS, statfsFn, trustProxy = DEFAULT_TRUST_PROXY, authMaxAttempts = DEFAULT_AUTH_MAX_ATTEMPTS, authBlockMs = DEFAULT_AUTH_BLOCK_MS, requireAccessCode = false, coverTimeoutMs = DEFAULT_COVER_TIMEOUT_MS, coverSpawnFn } = {}) {
  const expectedCode = String(accessCode ?? process.env.SPO_ACCESS_CODE ?? "").trim();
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
  const runner = createRunner({ jobStore, engine, localLibraryDir, maxPlaylistTracks, jobTimeoutMs, maxJobMb, minFreeDiskMb, maxTrackSearchMs, deezerEnrichTimeoutMs, ...(statfsFn ? { statfsFn } : {}), sharedCacheDir: path.join(dataDir, "cache") });

  const app = express();
  // [#MEJORAS-10] Trust proxy acotado: solo los saltos de proxy de
  // confianza que diga la config (1 detrás de Funnel, 0 sin proxy).
  // Con él, `req.ip` es la IP real del cliente y el rate-limit de
  // 10 jobs/hora se aplica por cliente, no por proxy.
  if (Number(trustProxy) > 0) app.set("trust proxy", Math.floor(Number(trustProxy)));
  app.use(securityHeaders);
  // 10kb basta de sobra para { url }: un JSON mayor es abuso o un
  // cliente roto, no una playlist.
  app.use(express.json({ limit: "10kb" }));

  if (expectedCode) {
    // [#MEJORAS-11] Tras N fallos consecutivos desde una IP, esa IP
    // queda bloqueada (429 con Retry-After); un acierto limpia el
    // contador. La IP es `req.ip`: con trust proxy, la real del
    // cliente detrás de Funnel.
    const authLimiter = createAuthAttemptLimiter({ maxFailures: authMaxAttempts, blockMs: authBlockMs });
    app.use("/api", (req, res, next) => {
      const ip = req.ip ?? "unknown";
      const blocked = authLimiter.isBlocked(ip);
      if (blocked) {
        res.setHeader("Retry-After", String(blocked.retryAfterSec));
        return res.status(429).json({
          error: "Demasiados intentos fallidos con el código de acceso. Espera un rato.",
          retryAfterSec: blocked.retryAfterSec,
        });
      }
      if (codeMatches(req.get(ACCESS_CODE_HEADER), expectedCode)) {
        authLimiter.recordSuccess(ip);
        return next();
      }
      const failed = authLimiter.recordFailure(ip);
      if (failed.blocked) {
        res.setHeader("Retry-After", String(failed.retryAfterSec));
        return res.status(429).json({
          error: "Demasiados intentos fallidos con el código de acceso. Espera un rato.",
          retryAfterSec: failed.retryAfterSec,
        });
      }
      res.status(401).json({ error: "Código de acceso incorrecto o ausente." });
    });
  }
  app.use("/api/jobs", createJobsRouter({ jobStore, runner, metadataFetchFn, maxPlaylistTracks, jobTimeoutMs, maxJobMb, minFreeDiskMb, ...(statfsFn ? { statfsFn } : {}) }));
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
      return res.status(400).json({ error: "JSON inválido." });
    }
    if (err?.type === "entity.too.large") {
      return res.status(413).json({ error: "Cuerpo demasiado grande (máx. 10kb)." });
    }
    console.error(err);
    res.status(500).json({ error: "Error interno del servidor." });
  });

  return { app, jobStore, runner };
}
