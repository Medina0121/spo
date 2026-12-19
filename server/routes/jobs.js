// server/routes/jobs.js
//
// Endpoints de jobs (el frontend los consume tal cual):
//   POST   /api/jobs                  → 201 { id, status: 'queued', url, createdAt, position }
//                                       o 400 { error, errorCode, errorDetail } si el preflight
//                                       rechaza el link (no existe, no público, sin pistas)
//   GET    /api/jobs                  → [{ id, url, status, createdAt, summary|null }]
//   GET    /api/jobs/:id              → detalle con tracks[] y summary
//   POST   /api/jobs/:id/cancel       → cancela el job (200 con el detalle;
//                                       404 si no existe, 409 si ya es terminal)
//   GET    /api/jobs/:id/events       → SSE (line/track/status/done/error)
//   GET    /api/jobs/:id/download     → ZIP con audio + .lrc + report.json
//   GET    /api/jobs/:id/files/:name  → archivo individual
//
// Decisiones:
// - Solo se aceptan URLs de playlist, album o track de Spotify
//   (artist → 400): son los tipos que el motor descarga; playlist y
//   album caen en subcarpeta con su nombre (job.collection). La URL pasa por
//   el allowlist estricto de server/lib/spotifyAllowlist.js (hosts y
//   charset de ID acotados), no por el parser permisivo del CLI.
// - [#MEJORAS-3] Preflight del link antes de encolar: tras validar la
//   forma, una sola petición al embed público de Spotify decide si el
//   link existe, es público y trae al menos una pista. Si no, 400 con
//   motivo estructurado (errorCode/errorDetail del ítem 1), sin crear
//   el job (ni su carpeta) y sin ocupar la cola de 1 en 1. Si Spotify
//   no se puede verificar (caído, 429, página sin entidad), fail open:
//   se encola igual y el fallo —si lo hay— llega con el error
//   estructurado del ítem 1. El fetch es inyectable para tests
//   (metadataFetchFn); en producción es el node-fetch de siempre.
// - [#MEJORAS-4] Límite de tamaño (camino A): si el preflight conoce
//   el conteo exacto y supera server.max_playlist_tracks (default
//   300), 400 con PLAYLIST_TOO_LARGE antes de encolar. El embed
//   trunca a 100 pistas, así que con el default el conteo exacto
//   nunca supera el límite: el rechazo real vive en el runner
//   (camino B, server/lib/runner.js) cuando la metadata ya leyó la
//   lista completa. Si el conteo es null, fail open como el resto.
// - [#MEJORAS-13] Tope de disco (camino A): antes de encolar se
//   comprueba que el job estimado cabe en server.max_job_mb (default
//   2048) y que tras él quedan server.min_free_disk_mb libres
//   (default 1024): si no, 400 con JOB_TOO_LARGE o DISK_SPACE_LOW,
//   sin crear el job. La estimación es 5 MB/pista (ver limits.js);
//   con conteo null se estima con el piso de 100 pistas y el camino
//   B decide con el conteo real. Sin medición de espacio, fail open.
// - [#MEJORAS-16] GET /api/jobs/:id expone etaMs (ms restantes o
//   null, solo en curso, estimada con progreso real) y deadlineAt
//   (startedAt + server.job_timeout_ms). Sin progreso no hay ETA:
//   null, nunca un número inventado.
// - El `:id` de las rutas es un UUID v4 (lo que genera jobStore con
//   crypto.randomUUID()): cualquier otra forma → 400 antes de tocar
//   el store o el filesystem.
// - POST /api/jobs con rate-limit por IP (10 creaciones/hora; 429 con
//   Retry-After) y SSE con tope de 5 conexiones simultáneas por IP
//   (50 global). Ver server/lib/rateLimit.js.
// - download/files con el job en queued/running → 409. Con el job en
//   done/failed/error se sirve lo que haya en disco (parcial si el job
//   falló a medias); el ZIP siempre incluye report.json con el estado.
// - files/ solo sirve audio y .lrc. state.json, config.json y el resto
//   de archivos internos nunca se exponen (404). El nombre debe
//   resolver dentro del dir del job (sin path traversal).
// - Los nombres de entrada del ZIP se sanean (sin separadores de ruta
//   ni caracteres de control) con sanitizeFileName.

import express from "express";
import fs from "node:fs";
import path from "node:path";
import { ZipArchive } from "archiver";
import { parseAllowedSpotifyUrl } from "../lib/spotifyAllowlist.js";
import { createRateLimiter, createSseLimiter } from "../lib/rateLimit.js";
import { sanitizeFileName } from "../../src/utils/files.js";
import { attachJobStream } from "../lib/sse.js";
import { isTerminal } from "../lib/jobStore.js";
import {
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MAX_PLAYLIST_TRACKS,
  DEFAULT_MIN_FREE_DISK_MB,
  DEFAULT_JOB_TIMEOUT_MS,
  MB_BYTES,
  checkDiskSpace,
  checkTrackCount,
  estimateEtaMs,
  estimateJobBytes,
  deadlineAtIso,
} from "../lib/limits.js";
import { getFreeDiskBytes } from "../lib/runner.js";
import SpotifyMetadata from "../../src/spotify/SpotifyMetadata.js";

// [#MEJORAS-3] Lector solo para el preflight: una petición al embed,
// sin spotdl (el preflight nunca lo llama) así que el processFactory
// es un stub que revienta si alguien lo usa. Sin logger ruidoso: el
// preflight no escribe al log del motor.
const SILENT_LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const NO_SPOTDL_FACTORY = {
  create: () => {
    throw new Error("El preflight no usa spotdl.");
  },
};

// Formato real de los ids que genera jobStore.create():
// crypto.randomUUID() → 8-4-4-4-12 hex con guiones, 36 caracteres.
const JOB_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AUDIO_EXTS = new Set([".opus", ".mp3", ".m4a", ".ogg", ".flac"]);
const SERVABLE_EXTS = new Set([...AUDIO_EXTS, ".lrc"]);

const CONTENT_TYPES = {
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".lrc": "text/plain; charset=utf-8",
};

function jobSummaryView(job) {
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    createdAt: job.createdAt,
    summary: job.summary ?? null,
    // [#MEJORAS-1] Campos nuevos, junto al `error` de siempre (que
    // S!Play ya lee y no se quita).
    errorCode: job.errorCode ?? null,
    errorDetail: job.errorDetail ?? null,
  };
}

function jobDetailView(job, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS) {
  // [#MEJORAS-16] ETA honesta (ms restantes o null) y deadline del
  // job en curso. El total es lo mayor entre las pistas ya vistas y
  // el conteo de metadata (que conoce el total antes de que empiecen
  // las descargas); `done` son las pistas en estado terminal. En un
  // job que no está corriendo la ETA no tiene sentido: null.
  const running = job.status === "running";
  const total = Math.max(
    (job.tracks ?? []).length,
    job.metadataProgress?.count ?? 0,
  );
  const done = (job.tracks ?? []).filter(
    (t) => t.status === "ok" || t.status === "failed",
  ).length;
  return {
    id: job.id,
    url: job.url,
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    tracks: job.tracks ?? [],
    summary: job.summary ?? null,
    error: job.error ?? null,
    // [#MEJORAS-1] Causa estructurada + último progreso de metadata.
    errorCode: job.errorCode ?? null,
    errorDetail: job.errorDetail ?? null,
    metadataProgress: job.metadataProgress ?? null,
    // [#SPLAY-PROGRESO] { name, folder, kind } | null (track suelto).
    collection: job.collection ?? null,
    etaMs: running
      ? estimateEtaMs({ startedAt: job.startedAt, done, total })
      : null,
    deadlineAt:
      running && job.startedAt
        ? deadlineAtIso({ startedAt: job.startedAt, timeoutMs: jobTimeoutMs })
        : null,
  };
}

export function createJobsRouter({
  jobStore,
  runner,
  metadataFetchFn = null,
  maxPlaylistTracks = DEFAULT_MAX_PLAYLIST_TRACKS,
  jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
  // [#MEJORAS-13] Tope de disco (defaults en server/lib/limits.js).
  // `statfsFn` es inyectable para tests: getFreeDiskBytes atrapa sus
  // errores y devuelve null (fail open). Por defecto mide el disco
  // del dataDir.
  maxJobMb = DEFAULT_MAX_JOB_MB,
  minFreeDiskMb = DEFAULT_MIN_FREE_DISK_MB,
  statfsFn = fs.statfsSync,
}) {
  const router = express.Router();
  const metadata = new SpotifyMetadata({
    processFactory: NO_SPOTDL_FACTORY,
    logger: SILENT_LOGGER,
    fetchFn: metadataFetchFn,
  });

  // 10 creaciones de job por hora y por IP: un job tarda minutos y
  // la cola es de 1 en 1, así que 10/hora ya es generoso; por encima
  // es abuso o un bucle roto del cliente.
  const jobCreationLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    max: 10,
    message: "Demasiados jobs creados. Espera una hora o reintenta más tarde.",
  });
  const sseLimiter = createSseLimiter({ maxPerIp: 5, maxTotal: 50 });

  // El id nunca llega al store ni al filesystem si no es un UUID
  // con el formato exacto que genera jobStore.
  router.param("id", (req, res, next, id) => {
    if (!JOB_ID_RE.test(id)) {
      return res.status(400).json({ error: "ID de job inválido." });
    }
    next();
  });

  function loadJob(req, res) {
    const job = jobStore.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: "Job no encontrado." });
      return null;
    }
    return job;
  }

  router.post("/", jobCreationLimiter.middleware, async (req, res) => {
    const url = req.body?.url;
    if (typeof url !== "string" || !url.trim()) {
      return res.status(400).json({ error: "Falta 'url' (string)." });
    }
    let canonical;
    try {
      const parsed = parseAllowedSpotifyUrl(url.trim());
      if (!["playlist", "album", "track"].includes(parsed.type)) {
        return res.status(400).json({
          error: `Solo se aceptan playlists, álbumes y tracks de Spotify (recibido: ${parsed.type}).`,
        });
      }
      canonical = parsed.canonical;
    } catch (err) {
      return res.status(400).json({ error: err?.message ?? "URL de Spotify inválida." });
    }

    // [#MEJORAS-3] Preflight antes de encolar: un link inexistente,
    // no público o sin pistas se rechaza en ≤10 s con su motivo, sin
    // crear el job (ni su carpeta) y sin ocupar la cola de 1 en 1.
    // Un fallo inesperado del preflight nunca tumba la creación del
    // job: se encola sin verificar (fail open) y el error
    // estructurado del ítem 1 decide si el link vale.
    let check;
    try {
      check = await metadata.preflight(canonical);
    } catch (err) {
      console.warn("Preflight falló, se encola sin verificar:", err?.message ?? err);
      check = { ok: true, unverified: true };
    }
    if (!check.ok) {
      return res.status(400).json({
        error: check.detail,
        errorCode: check.code,
        errorDetail: check.detail,
      });
    }

    // [#MEJORAS-4] Camino A del límite de tamaño: si el preflight
    // conoce el conteo exacto y supera el límite, 400 con
    // PLAYLIST_TOO_LARGE sin crear el job (ni su carpeta) y sin
    // ocupar la cola. Si el conteo es null (embed truncado a 100
    // pistas: el preflight no puede saber si son 100 o 900), fail
    // open: se encola igual y el runner aplica el límite en el
    // camino B, cuando la metadata completa ya leyó la lista.
    if (typeof check.trackCount === "number") {
      const sizeCheck = checkTrackCount(check.trackCount, maxPlaylistTracks);
      if (!sizeCheck.ok) {
        return res.status(400).json({
          error: sizeCheck.detail,
          errorCode: sizeCheck.code,
          errorDetail: sizeCheck.detail,
        });
      }
    }

    // [#MEJORAS-13] Camino A del tope de disco: antes de encolar se
    // comprueba que el job estimado cabe (tope por job) y que tras
    // él queda la reserva mínima libre. La estimación es por nº de
    // pistas (5 MB/pista, ver limits.js); con conteo null (≥100
    // pistas) se estima con el piso de 100 y el camino B decide con
    // el conteo real. Si el espacio no se puede medir, fail open con
    // aviso, como el preflight: sin medición no se bloquea nada.
    const diskCheck = checkDiskSpace({
      freeBytes: getFreeDiskBytes(jobStore.dataDir, statfsFn),
      estimatedBytes: estimateJobBytes(check.trackCount),
      maxJobBytes: maxJobMb * MB_BYTES,
      minFreeBytes: minFreeDiskMb * MB_BYTES,
    });
    if (!diskCheck.ok) {
      return res.status(400).json({
        error: diskCheck.detail,
        errorCode: diskCheck.code,
        errorDetail: diskCheck.detail,
      });
    }
    if (diskCheck.unverified) {
      console.warn(
        "Tope de disco: no se pudo medir el espacio libre, se encola sin verificar.",
      );
    }

    const job = jobStore.create(canonical);
    const position = runner.enqueue(job.id);
    return res.status(201).json({
      id: job.id,
      status: "queued",
      url: job.url,
      createdAt: job.createdAt,
      position,
    });
  });

  router.get("/", (req, res) => {
    res.json(jobStore.list().map(jobSummaryView));
  });

  router.get("/:id", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    res.json(jobDetailView(job, jobTimeoutMs));
  });

  // [#MEJORAS-8] Cancelar un job. Es POST y no DELETE a propósito:
  // DELETE sugiere borrar el recurso, y el criterio prohíbe borrar la
  // carpeta del job y sus archivos (lo parcial se descarga como en un
  // job failed, y el log queda para diagnosticar). 404 si no existe;
  // 409 si ya es terminal (done/failed/error/cancelled). En curso:
  // se pide el aborto (signal + matar hijos spotdl/yt-dlp) y el job
  // queda `cancelled` con JOB_CANCELLED al finalizar; la respuesta NO
  // espera a la finalización: la app sigue con GET /:id hasta ver el
  // estado terminal (el status de la respuesta puede ser todavía
  // `running`). En cola: se finaliza en el acto y la respuesta ya
  // trae `cancelled`. La cola se libera para el siguiente job.
  router.post("/:id/cancel", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    if (isTerminal(job.status)) {
      return res.status(409).json({
        error: `El job ya terminó (status: ${job.status}).`,
        status: job.status,
      });
    }
    if (!runner.cancel(job.id)) {
      const current = jobStore.get(job.id);
      if (current && isTerminal(current.status)) {
        return res.status(409).json({
          error: `El job ya terminó (status: ${current.status}).`,
          status: current.status,
        });
      }
      return res.status(500).json({ error: "No se pudo cancelar el job." });
    }
    return res.json(jobDetailView(jobStore.get(job.id), jobTimeoutMs));
  });

  router.get("/:id/events", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    const release = sseLimiter.tryAcquire(req.ip ?? "unknown");
    if (!release) {
      res.setHeader("Retry-After", "30");
      return res.status(429).json({
        error: "Demasiadas conexiones en vivo simultáneas. Cierra una pestaña y reintenta.",
      });
    }
    // Se libera al cerrar la conexión (también cuando el job termina
    // y el stream se cierra solo).
    res.on("close", release);
    attachJobStream(req, res, jobStore, job);
  });

  router.get("/:id/download", async (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    if (!isTerminal(job.status)) {
      return res.status(409).json({
        error: `El job aún no terminó (status: ${job.status}).`,
        status: job.status,
      });
    }
    const jobDir = jobStore.dirFor(job.id);
    let entries;
    try {
      entries = fs.readdirSync(jobDir, { withFileTypes: true });
    } catch {
      return res.status(500).json({ error: "No se pudo leer el directorio del job." });
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="spo-${job.id}.zip"`,
    );
    // archiver 8 no tiene export default ni `create()`: se instancia
    // la clase del formato.
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on("error", (err) => {
      // Sin detalle interno en la respuesta: el error va al log del
      // servidor y el cliente recibe un mensaje genérico.
      console.error("Error creando el ZIP:", err);
      if (!res.headersSent) {
        res.status(500).json({ error: "No se pudo crear el ZIP." });
      } else {
        res.end();
      }
    });
    archive.pipe(res);
    // [#SPLAY-PROGRESO] Recursivo: playlist/álbum viven en subcarpeta
    // con su nombre dentro del job; antes el ZIP solo incluía el
    // nivel raíz y esas pistas quedaban fuera. Cada segmento del
    // nombre visible se sanea (sin traversal al descomprimir).
    const servable = [];
    const walk = (dir, prefix) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
        else if (
          entry.isFile() &&
          SERVABLE_EXTS.has(path.extname(entry.name).toLowerCase())
        ) {
          servable.push(rel);
        }
      }
    };
    walk(jobDir, "");
    for (const rel of servable) {
      archive.file(path.join(jobDir, rel), {
        name: rel.split("/").map((seg) => sanitizeFileName(seg)).join("/"),
      });
    }
    const report = {
      id: job.id,
      url: job.url,
      status: job.status,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      summary: job.summary ?? null,
      tracks: job.tracks ?? [],
      error: job.error ?? null,
      errorCode: job.errorCode ?? null,
      errorDetail: job.errorDetail ?? null,
      metadataProgress: job.metadataProgress ?? null,
      collection: job.collection ?? null,
    };
    archive.append(JSON.stringify(report, null, 2), { name: "report.json" });
    await archive.finalize();
  });

  router.get("/:id/files/:name", (req, res) => {
    const job = loadJob(req, res);
    if (!job) return;
    if (!isTerminal(job.status)) {
      return res.status(409).json({
        error: `El job aún no terminó (status: ${job.status}).`,
        status: job.status,
      });
    }
    // [#SPLAY-PROGRESO] `name` puede ser ruta relativa con subcarpeta
    // ("Mi Playlist/Artista - Título.opus", llega %2F-codificada):
    // playlist/álbum viven ahí y antes files/ los rechazaba (404 al
    // importar). Segmentos validados uno a uno + resolve dentro del
    // job: sin "..", sin absolutos, sin backslash, solo audio/.lrc.
    const name = req.params.name;
    const ext = path.extname(name ?? "").toLowerCase();
    const segments = typeof name === "string" ? name.split("/") : [];
    if (
      !name ||
      name.includes("\\") ||
      name.includes("\0") ||
      segments.length === 0 ||
      segments.length > 3 ||
      segments.some((seg) => !seg || seg === "." || seg === "..") ||
      !SERVABLE_EXTS.has(ext)
    ) {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    const jobDir = jobStore.dirFor(job.id);
    const full = path.resolve(jobDir, ...segments);
    if (!full.startsWith(jobDir + path.sep)) {
      return res.status(400).json({ error: "Nombre de archivo inválido." });
    }
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    if (!stat.isFile()) {
      return res.status(404).json({ error: "Archivo no encontrado." });
    }
    res.setHeader("Content-Type", CONTENT_TYPES[ext] ?? "application/octet-stream");
    return res.sendFile(full);
  });

  return router;
}
