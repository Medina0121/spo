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
import { sanitizeCollectionName, sanitizeFileName } from "../../src/utils/files.js";
import { attachJobStream } from "../lib/sse.js";
import { isTerminal } from "../lib/jobStore.js";
import {
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MAX_PLAYLIST_TRACKS,
  DEFAULT_MIN_FREE_DISK_MB,
  DEFAULT_JOB_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
  DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
  MB_BYTES,
  checkActiveJobLimits,
  checkDiskSpace,
  checkTrackCount,
  estimateEtaMs,
  estimateJobBytes,
  deadlineAtIso,
} from "../lib/limits.js";
import { getFreeDiskBytes } from "../lib/runner.js";
import { validateSearchTrack } from "../lib/catalogSearch.js";
import SpotifyMetadata from "../../src/spotify/SpotifyMetadata.js";
import {
  LOCAL_PRINCIPAL,
  jobVisibleTo,
  validateOperationBody,
} from "../lib/apiV2.js";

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
// API v2: la letra plana viaja como `<base>.lyrics.txt`. Solo ese
// sufijo exacto es servible: un .txt genérico (state, logs) no.
const isServableName = (name) => {
  const lower = String(name ?? "").toLowerCase();
  return lower.endsWith(".lyrics.txt") || SERVABLE_EXTS.has(path.extname(lower));
};
const contentTypeFor = (name) =>
  String(name).toLowerCase().endsWith(".lyrics.txt")
    ? "text/plain; charset=utf-8"
    : (CONTENT_TYPES[path.extname(name).toLowerCase()] ?? "application/octet-stream");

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
    apiVersion: job.apiVersion ?? 1,
    operation: job.operation ?? null,
    collection: job.collection ?? null,
    // [#MEJORAS-1] Campos nuevos, junto al `error` de siempre (que
    // S!Play ya lee y no se quita).
    errorCode: job.errorCode ?? null, nextAttemptAt: job.nextAttemptAt ?? null, egressId: job.egressId ?? null, attempt: job.attempt ?? 0,
    errorDetail: job.errorDetail ?? null,
  };
}

function jobDetailView(job, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS) {
  // [#MEJORAS-16] ETA honesta (ms restantes o null) y deadline del
  // job en curso. El total es lo mayor entre las pistas ya vistas y
  // el conteo de metadata (que conoce el total antes de que empiecen
  // las descargas); `done` son las pistas en estado terminal. En un
  // job que no está corriendo la ETA no tiene sentido: null.
  const running = ["running","downloading"].includes(job.status);
  const total = Math.max(
    (job.tracks ?? []).length,
    job.metadataProgress?.count ?? 0,
  );
  const done = (job.tracks ?? []).filter((t) =>
    ["ok", "failed", "present", "skipped"].includes(t.status),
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
    errorCode: job.errorCode ?? null, nextAttemptAt: job.nextAttemptAt ?? null, egressId: job.egressId ?? null, attempt: job.attempt ?? 0,
    errorDetail: job.errorDetail ?? null,
    metadataProgress: job.metadataProgress ?? null,
    // [#SPLAY-PROGRESO] { name, folder, kind } | null (track suelto).
    // API v2 suma { spotifyId, url } a la colección.
    collection: job.collection ?? null,
    apiVersion: job.apiVersion ?? 1,
    clientOperationId: job.clientOperationId ?? null,
    operation: job.operation ?? null,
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
  maxActiveJobsPerPrincipal = DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
  maxActiveJobsGlobal = DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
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

  // API v2: un job de otro principal es indistinguible de uno
  // inexistente (404, sin filtrar que existe).
  function loadJob(req, res) {
    const job = jobStore.get(req.params.id);
    if (
      !job ||
      !jobVisibleTo(job, req.principal ?? LOCAL_PRINCIPAL, Boolean(req.authConfigured))
    ) {
      res.status(404).json({ error: "Job no encontrado.", errorCode: "JOB_NOT_FOUND" });
      return null;
    }
    return job;
  }

  router.post("/", async (req, res) => {
    const principal = req.principal ?? LOCAL_PRINCIPAL;
    const body = req.body ?? {};
    // Pista de Buscar: metadata de catálogo validada, sin URL de
    // Spotify. Mismo cupo de activos y misma cola que el resto.
    if (body.searchTrack !== undefined) {
      const validated = validateSearchTrack(body.searchTrack);
      if (!validated.ok) {
        return res.status(400).json({
          error: validated.error,
          errorCode: validated.errorCode,
          errorDetail: validated.error,
        });
      }
      const { searchTrack, clientOperationId } = validated;
      if (clientOperationId) {
        const existing = jobStore.list().find(
          (j) =>
            j.clientOperationId === clientOperationId &&
            (j.ownerPrincipal ?? LOCAL_PRINCIPAL) === principal,
        );
        if (existing) {
          return res.status(200).json({
            id: existing.id, status: existing.status, url: existing.url,
            createdAt: existing.createdAt, position: runner.position(existing.id),
            deduplicated: true,
          });
        }
      }
      const activeSame = jobStore.list().find(
        (j) =>
          j.searchTrack?.deezerId === searchTrack.deezerId &&
          ["queued", "running", "downloading", "waiting_window", "egress_limited"].includes(j.status) &&
          (j.ownerPrincipal ?? LOCAL_PRINCIPAL) === principal,
      );
      if (activeSame) {
        return res.status(200).json({
          id: activeSame.id, status: activeSame.status, url: activeSame.url,
          createdAt: activeSame.createdAt, position: runner.position(activeSame.id),
          deduplicated: true,
        });
      }
      const activeCheck = checkActiveJobLimits({
        jobs: jobStore.list(),
        principal,
        maxPerPrincipal: maxActiveJobsPerPrincipal,
        maxGlobal: maxActiveJobsGlobal,
      });
      if (!activeCheck.ok) {
        return res.status(429).json({
          error: activeCheck.detail,
          errorCode: activeCheck.code,
          errorDetail: activeCheck.detail,
          activeMine: activeCheck.activeMine,
          activeGlobal: activeCheck.activeGlobal,
        });
      }
      const job = jobStore.create(
        `https://www.deezer.com/track/${searchTrack.deezerId}`,
        { ownerPrincipal: principal, apiVersion: 1, clientOperationId, searchTrack },
      );
      const position = runner.enqueue(job.id);
      return res.status(201).json({
        id: job.id, status: "queued", url: job.url,
        createdAt: job.createdAt, position, deduplicated: false,
      });
    }
    // API v2 si trae apiVersion/operation; si no, job clásico {url}
    // de siempre (compatibilidad total con S!Play/web actuales).
    const isV2 = body.apiVersion !== undefined || body.operation !== undefined;
    let operation = null;
    if (isV2) {
      const validated = validateOperationBody(body);
      if (!validated.ok) {
        return res.status(400).json({
          error: validated.error,
          errorCode: validated.errorCode,
          errorDetail: validated.error,
        });
      }
      operation = validated.operation;
    }
    const url = body.url;
    if (typeof url !== "string" || !url.trim()) {
      return res.status(400).json({
        error: "Falta 'url' (string).",
        errorCode: "INVALID_URL",
      });
    }
    let canonical;
    let sourceType;
    let sourceId;
    try {
      const parsed = parseAllowedSpotifyUrl(url.trim());
      if (!["playlist", "album", "track"].includes(parsed.type)) {
        return res.status(400).json({
          error: `Solo se aceptan playlists, álbumes y tracks de Spotify (recibido: ${parsed.type}).`,
          errorCode: "UNSUPPORTED_SPOTIFY_TYPE",
        });
      }
      canonical = parsed.canonical;
      sourceType = parsed.type;
      sourceId = parsed.id;
    } catch (err) {
      return res.status(400).json({
        error: err?.message ?? "URL de Spotify inválida.",
        errorCode: "INVALID_URL",
      });
    }

    // Huella del payload de la operación para idempotencia/dedupe:
    // mismo kind+url con otras actions/knownTracks NO es la misma
    // operación. El request vive en memoria (_request); si ya no
    // está (reinicio, job terminal viejo) no se puede comparar y
    // manda url+kind, como antes.
    const operationFingerprint = (op) =>
      JSON.stringify({
        kind: op.kind,
        knownTracks: op.knownTracks ?? [],
        actions: op.actions ?? [],
        options: op.options ?? {},
      });
    const sameOperationPayload = (job) => {
      const prev = jobStore.peekRequest(job.id);
      return !prev || operationFingerprint(prev) === operationFingerprint(operation);
    };

    // API v2 idempotencia: mismo principal + clientOperationId
    // devuelve el job ya creado (200, deduplicated:true) sin crear
    // otro ni consumir rate-limit. La clave vive mientras el job
    // exista en el store (máx. 20 jobs / 7 días, poda existente).
    if (operation?.clientOperationId) {
      const existing = jobStore
        .list()
        .find(
          (j) =>
            j.clientOperationId === operation.clientOperationId &&
            jobVisibleTo(j, principal, Boolean(req.authConfigured)) &&
            (j.ownerPrincipal ?? LOCAL_PRINCIPAL) === principal,
        );
      if (existing) {
        if (
          existing.url !== canonical ||
          existing.operation?.kind !== operation.kind ||
          !sameOperationPayload(existing)
        ) {
          return res.status(409).json({
            error: "clientOperationId ya se usó para otra operación.",
            errorCode: "IDEMPOTENCY_KEY_REUSED",
          });
        }
        return res.status(200).json({
          id: existing.id,
          status: existing.status,
          url: existing.url,
          createdAt: existing.createdAt,
          position: runner.position(existing.id),
          apiVersion: 2,
          clientOperationId: operation.clientOperationId,
          operation: existing.operation ?? { kind: operation.kind, phase: "queued" },
          deduplicated: true,
        });
      }
    }
    // API v2 dedupe activa: misma fuente + mismo principal + misma
    // operación en curso → se devuelve esa en vez de encolar otra
    // idéntica detrás (la cola es de 1 en 1; duplicar solo retrasa).
    if (operation) {
      const active = jobStore
        .list()
        .find(
          (j) =>
            j.apiVersion === 2 &&
            j.url === canonical &&
            j.operation?.kind === operation.kind &&
            sameOperationPayload(j) &&
            ["queued","running","downloading","waiting_window","egress_limited"].includes(j.status) &&
            (j.ownerPrincipal ?? LOCAL_PRINCIPAL) === principal,
        );
      if (active) {
        return res.status(200).json({
          id: active.id,
          status: active.status,
          url: active.url,
          createdAt: active.createdAt,
          position: runner.position(active.id),
          apiVersion: 2,
          clientOperationId: active.clientOperationId ?? operation.clientOperationId,
          operation: active.operation,
          deduplicated: true,
        });
      }
    }

    // Rate-limit de creación (10/hora/IP): tras idempotencia, para
    // que un reintento legítimo no consuma cuota.
    const rate = jobCreationLimiter.check(req.ip ?? "unknown");
    if (!rate.allowed) {
      res.setHeader("Retry-After", String(rate.retryAfterSec));
      return res.status(429).json({
        error: "Demasiados jobs creados. Espera una hora o reintenta más tarde.",
        errorCode: "RATE_LIMITED",
        retryAfterSec: rate.retryAfterSec,
      });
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

    // [#MEJORAS-4] Camino A del límite de tamaño (ver limits.js).
    // En check/refresh/repair el conteo fresco manda en el runner;
    // aquí solo se rechaza lo que el preflight ya sabe exacto.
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

    // [#MEJORAS-13] Camino A del tope de disco. check no descarga:
    // no estima disco. refresh/repair estiman en el runner según el
    // plan real; aquí el piso clásico solo aplica a download.
    if (!operation || operation.kind === "download") {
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
    }

    // Tope de activos+cola por principal y global. Va justo antes
    // de crear, en el tramo síncrono tras el preflight: dos POST en
    // paralelo no pueden pasar ambos el chequeo y crear de más.
    // La idempotencia/dedupe de arriba ya devolvió el job existente
    // sin consumir cupo. check también cuenta: ocupa la cola igual.
    const activeCheck = checkActiveJobLimits({
      jobs: jobStore.list(),
      principal,
      maxPerPrincipal: maxActiveJobsPerPrincipal,
      maxGlobal: maxActiveJobsGlobal,
    });
    if (!activeCheck.ok) {
      return res.status(429).json({
        error: activeCheck.detail,
        errorCode: activeCheck.code,
        errorDetail: activeCheck.detail,
        activeMine: activeCheck.activeMine,
        activeGlobal: activeCheck.activeGlobal,
      });
    }

    const job = jobStore.create(canonical, {
      ownerPrincipal: principal,
      apiVersion: operation ? 2 : 1,
      clientOperationId: operation?.clientOperationId ?? null,
      operation: operation
        ? { kind: operation.kind, phase: "queued", plan: null, result: null }
        : null,
    });
    if (operation) {
      // En memoria, nunca persistido ni logueado (ver jobStore).
      jobStore.attachRequest(job.id, operation);
      jobStore.setCollection(job.id, {
        name: check.name ?? sourceId,
        // folder = subcarpeta real del job (saneada, igual que en
        // operationRunner): el nombre crudo puede no calzar con
        // las rutas de files{} y el cliente importa a otra carpeta.
        folder: sanitizeCollectionName(check.name ?? sourceId, "Sin nombre"),
        kind: sourceType,
        spotifyId: sourceId,
        url: canonical,
      });
    }
    const position = runner.enqueue(job.id);
    return res.status(201).json({
      id: job.id,
      status: "queued",
      url: job.url,
      createdAt: job.createdAt,
      position,
      ...(operation
        ? {
            apiVersion: 2,
            clientOperationId: operation.clientOperationId,
            operation: { kind: operation.kind, phase: "queued", plan: null, result: null },
            deduplicated: false,
          }
        : {}),
    });
  });

  router.get("/", (req, res) => {
    const principal = req.principal ?? LOCAL_PRINCIPAL;
    res.json(
      jobStore
        .list()
        .filter((job) =>
          jobVisibleTo(job, principal, Boolean(req.authConfigured)),
        )
        .map(jobSummaryView),
    );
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
        errorCode: "JOB_ALREADY_FINISHED",
        status: job.status,
      });
    }
    if (!runner.cancel(job.id)) {
      const current = jobStore.get(job.id);
      if (current && isTerminal(current.status)) {
        return res.status(409).json({
          error: `El job ya terminó (status: ${current.status}).`,
          errorCode: "JOB_ALREADY_FINISHED",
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
        errorCode: "JOB_NOT_FINISHED",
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
        else if (entry.isFile() && isServableName(entry.name)) {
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
      errorCode: job.errorCode ?? null, nextAttemptAt: job.nextAttemptAt ?? null, egressId: job.egressId ?? null, attempt: job.attempt ?? 0,
      errorDetail: job.errorDetail ?? null,
      metadataProgress: job.metadataProgress ?? null,
      collection: job.collection ?? null,
      apiVersion: job.apiVersion ?? 1,
      operation: job.operation ?? null,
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
        errorCode: "JOB_NOT_FINISHED",
        status: job.status,
      });
    }
    // [#SPLAY-PROGRESO] `name` puede ser ruta relativa con subcarpeta
    // ("Mi Playlist/Artista - Título.opus", llega %2F-codificada):
    // playlist/álbum viven ahí y antes files/ los rechazaba (404 al
    // importar). Segmentos validados uno a uno + resolve dentro del
    // job: sin "..", sin absolutos, sin backslash, solo audio/.lrc.
    const name = req.params.name;
    const segments = typeof name === "string" ? name.split("/") : [];
    if (
      !name ||
      name.includes("\\") ||
      name.includes("\0") ||
      segments.length === 0 ||
      segments.length > 3 ||
      segments.some((seg) => !seg || seg === "." || seg === "..") ||
      !isServableName(name)
    ) {
      return res.status(404).json({ error: "Archivo no encontrado.", errorCode: "FILE_NOT_FOUND" });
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
      return res.status(404).json({ error: "Archivo no encontrado.", errorCode: "FILE_NOT_FOUND" });
    }
    // Un symlink dentro del job no puede sacar el archivo servido
    // fuera de su carpeta.
    const realFull = fs.realpathSync(full);
    const realJobDir = fs.realpathSync(jobDir);
    if (!realFull.startsWith(realJobDir + path.sep)) {
      return res.status(404).json({ error: "Archivo no encontrado.", errorCode: "FILE_NOT_FOUND" });
    }
    res.setHeader("Content-Type", contentTypeFor(name));
    res.setHeader("Content-Disposition", "attachment");
    return res.sendFile(full);
  });

  return router;
}
