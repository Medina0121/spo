// server/lib/jobStore.js
//
// Estado de los jobs persistido en disco: un `state.json` por job en
// `server/data/jobs/<id>/`. El estado sobrevive a un reinicio del
// servidor (los jobs que estaban en curso quedan como 'error', porque
// el motor no se puede reanudar a mitad de run).
//
// Cada job guarda además `terminalLines` (buffer con tope de 2000
// líneas) para el replay del SSE: un cliente que se conecta tarde ve
// lo que ya pasó, no solo lo que pasa a partir de ahí.
//
// El store también es el bus de eventos en vivo: el runner emite
// eventos (`line`, `track`, `status`, `done`) y el SSE los reenvía.
//
// Terminal cero emojis: `appendLine` y `normalizeTrack` pasan sus
// strings por `stripEmojis` (server/lib/sanitize.js). Es el único
// lugar donde se limpia: todo lo que sale por SSE pasa por aquí.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { stripEmojis } from "./sanitize.js";

export const TERMINAL_LINE_LIMIT = 2000;
export const MAX_JOBS = 20;
export const MAX_JOB_AGE_MS = 7 * 24 * 3600 * 1000;

// [#MEJORAS-8] `cancelled` es terminal como `failed`: un job
// cancelado sirve lo parcial por download/files, el SSE emite `done`
// y la limpieza lo poda como al resto de terminados.
const TERMINAL_STATUSES = new Set(["done", "failed", "error", "cancelled"]);
export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

function trackKey(track) {
  // API v2: la identidad es el songId de Spotify (dos pistas con el
  // mismo título/artista no se pisan). Sin songId, la clave clásica.
  if (track.songId) return `song:${track.songId}`;
  const artists = Array.isArray(track.artists)
    ? track.artists.join(",")
    : (track.artists ?? "");
  return `${String(artists).toLowerCase()}::${String(track.title ?? "").toLowerCase()}`;
}

// Los strings visibles de una pista pasan por el sanitizador de
// emojis: la terminal web es cero emojis (ver server/lib/sanitize.js).
// El log en disco del CLI no se toca.
function normalizeTrack(track) {
  const artists = Array.isArray(track.artists)
    ? track.artists
    : track.artists
      ? [track.artists]
      : [];
  const str = (v) => (typeof v === "string" && v ? stripEmojis(v) : null);
  const num = (v) =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const base = {
    title: stripEmojis(track.title ?? ""),
    artists: artists.map((a) => stripEmojis(a)),
    status: track.status ?? "pending",
    source: track.source ?? "unknown",
    lyrics: Boolean(track.lyrics),
    file: track.file ?? null,
    reason: track.reason ? stripEmojis(track.reason) : null,
    // Código estable del fallo (p. ej. YOUTUBE_BOT_CHECK) también
    // en jobs clásicos: API y SSE no obligan a parsear el texto.
    reasonCode: str(track.reasonCode),
    retryAfterSec: num(track.retryAfterSec), ...(track.nextAttemptAt?{nextAttemptAt:str(track.nextAttemptAt)}:{}), ...(track.egressId?{egressId:str(track.egressId)}:{}),
    // [#SPLAY-PROGRESO] Portada Spotify y % real cuando se conoce
    // (0 en espera, 100 lista, null indeterminado al descargar).
    // coverUrl solo https: nunca se refleja una URL rara del motor.
    coverUrl:
      typeof track.coverUrl === "string" && track.coverUrl.startsWith("https://")
        ? track.coverUrl
        : null,
    progress:
      typeof track.progress === "number" && Number.isFinite(track.progress)
        ? Math.min(100, Math.max(0, Math.round(track.progress)))
        : null,
  };
  // API v2: identidad y plan por pista. Solo aparecen si la pista
  // trae songId: un job clásico devuelve exactamente la forma de
  // siempre (compatibilidad con clientes y tests existentes).
  if (!track.songId) return base;
  return {
    ...base,
    songId: str(track.songId),
    album: str(track.album),
    durationSec: num(track.durationSec),
    action: str(track.action),
    diff: str(track.diff),
    localState: str(track.localState),
    lyricsState: str(track.lyricsState),
    // [#ORQUESTADOR-PARALELO] Reintentable en la siguiente ventana
    // de YouTube (null = sin dato; el cliente lo usa para mostrar
    // que la pista espera, no que falló).
    youtubeRetryable:
      typeof track.youtubeRetryable === "boolean" ? track.youtubeRetryable : null,
    // Archivos entregables de la pista (rutas relativas al job):
    // { audio, lyrics, plainLyrics } con null en lo que no aplica.
    files: track.files && typeof track.files === "object"
      ? {
          audio: track.files.audio ?? null,
          lyrics: track.files.lyrics ?? null,
          plainLyrics: track.files.plainLyrics ?? null,
        }
      : null,
    plain: Boolean(track.plain),
    // Alias planos de files.lyrics/files.plainLyrics: es la forma
    // que S!Play lee (track.lyricsFile / track.plainLyricsFile).
    // files{} sigue siendo la forma canónica completa.
    lyricsFile: track.files?.lyrics ?? track.lyricsFile ?? null,
    plainLyricsFile: track.files?.plainLyrics ?? track.plainLyricsFile ?? null,
    quality: track.quality && typeof track.quality === "object"
      ? {
          codec: str(track.quality.codec),
          bitrateKbps: num(track.quality.bitrateKbps),
          durationSec: num(track.quality.durationSec),
          ffprobeAvailable:
            typeof track.quality.ffprobeAvailable === "boolean"
              ? track.quality.ffprobeAvailable
              : null,
          reasonCode: str(track.quality.reasonCode),
        }
      : null,
  };
}

// Merge de un evento de pista sobre el estado previo. Reglas:
// - 'unknown' nunca pisa una fuente ya conocida (official/reupload).
// - `null`/`false` nunca pisan un valor real (file, reason, lyrics).
function mergeTrack(prev, next) {
  const merged = { ...prev, ...normalizeTrack(next) };
  if (next.source === "unknown" && prev.source && prev.source !== "unknown") {
    merged.source = prev.source;
  }
  if (next.file == null && prev.file != null) merged.file = prev.file;
  if (next.reason == null && prev.reason != null) merged.reason = prev.reason;
  // Resuelta ok/present: el fallo anterior ya no manda.
  if (["ok", "present"].includes(merged.status)) {
    merged.reason = null;
    merged.reasonCode = null;
    merged.retryAfterSec = null; merged.nextAttemptAt=null; merged.egressId=null; merged.youtubeRetryable=null;
  }
  if (next.lyrics === false && prev.lyrics === true) merged.lyrics = true;
  if (merged.coverUrl == null && prev.coverUrl != null) {
    merged.coverUrl = prev.coverUrl;
  }
  // El estado nunca retrocede: un pending/downloading tardío (replay,
  // fase que re-emite) no pisa una pista ya resuelta ok/failed.
  // API v2: un evento parcial del motor (sin songId/plan) no borra
  // la identidad ni el plan ya conocidos de la pista.
  for (const key of ["songId", "album", "durationSec", "action", "diff", "localState", "lyricsState", "files", "lyricsFile", "plainLyricsFile", "quality", "reasonCode", "retryAfterSec", "nextAttemptAt", "egressId", "youtubeRetryable"]) {
    if (
      ["reasonCode", "retryAfterSec", "nextAttemptAt", "egressId", "youtubeRetryable"].includes(key) &&
      ["ok", "present"].includes(merged.status)
    ) {
      continue;
    }
    if (merged[key] == null && prev[key] != null) merged[key] = prev[key];
  }
  if (next.plain === false && prev.plain === true && merged.files?.plainLyrics) {
    merged.plain = true;
  }
  const prevTerminal = ["ok", "failed", "present", "skipped"].includes(prev.status);
  const nextActive = ["pending", "downloading", "planned"].includes(merged.status);
  if (prevTerminal && nextActive) {
    merged.status = prev.status;
    merged.progress = prev.progress ?? merged.progress;
  }
  if (["ok", "present"].includes(merged.status)) {
    merged.reason = null;
    merged.reasonCode = null;
    merged.retryAfterSec = null;
  }
  if (merged.progress == null && merged.status !== "downloading") {
    // null solo es indeterminado al descargar; en el resto se conserva
    // el último % conocido (p. ej. failed tras pending queda en 0).
    merged.progress = prev.progress ?? null;
  }
  return merged;
}

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

// API v2: `_request` (knownTracks/actions) vive SOLO en memoria: ni
// se persiste en state.json ni sale por get/list. El manifiesto del
// cliente no se guarda completo en ningún sitio.
const cloneJob = (job) => {
  if (!job) return null;
  const { _request, _resumeRequest, ...rest } = job;
  return clone(rest);
};

export function createJobStore(dataDir) {
  const jobsDir = path.join(dataDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const jobs = new Map(); // id -> job (sin `dir`; se deriva con dirFor)
  const listeners = new Map(); // id -> Set<fn(event)>

  function persist(job) {
    const tmpPath = path.join(jobsDir, job.id, `.state.${process.pid}.tmp`);
    const finalPath = path.join(jobsDir, job.id, "state.json");
    try {
      const { _request, ...persisted } = job;
      fs.writeFileSync(tmpPath, JSON.stringify(persisted, null, 2));
      fs.renameSync(tmpPath, finalPath);
    } catch (err) {
      // [#MEJORAS-1] Un fallo al persistir ya no es silencioso: si el
      // estado no se guarda, el errorCode/errorDetail del job se pierde
      // y el cliente vuelve a ver error:null. Se avisa en el log del
      // servidor (el job sigue en memoria).
      console.error(
        `[jobStore] No se pudo persistir el job ${job.id}: ${err?.message ?? err}`,
      );
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignorar */
      }
    }
  }

  function emit(id, event) {
    const set = listeners.get(id);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch {
        /* un listener roto no tumba el job */
      }
    }
  }

  // Carga inicial: los jobs en curso al apagar el servidor no se pueden
  // reanudar (el motor no tiene checkpoint), así que quedan como 'error'
  // con el motivo explicado, en vez de quedarse colgados en 'running'.
  for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const statePath = path.join(jobsDir, entry.name, "state.json");
    if (!fs.existsSync(statePath)) continue;
    try {
      const job = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (!job?.id || job.id !== entry.name) continue;
      // [#MEJORAS-1] Estados viejos sin los campos nuevos: se normalizan
      // para que GET /api/jobs/:id siempre los devuelva (null, no undefined).
      if (job.errorCode === undefined) job.errorCode = null;
      if (job.errorDetail === undefined) job.errorDetail = null;
      if (job.metadataProgress === undefined) job.metadataProgress = null;
      if (job.ownerPrincipal === undefined) job.ownerPrincipal = null;
      if (job.apiVersion === undefined) job.apiVersion = 1;
      if (job.clientOperationId === undefined) job.clientOperationId = null;
      if (job.operation === undefined) job.operation = null;
      if (job.searchTrack === undefined) job.searchTrack = null;
      job.nextAttemptAt ??= null; job.egressId ??= null; job.attempt ??= 0;
      if (["running","downloading"].includes(job.status)) {
        // Apagón/reinicio a mitad de job: vuelve a la cola y el
        // runner lo reanuda solo al arrancar. attempt+1 y causa
        // real visibles; lo ya descargado queda en su carpeta y el
        // motor reusa lo presente, sin duplicar en la biblioteca
        // (la importación del cliente es idempotente por ruta).
        job.status = "queued";
        job.nextAttemptAt = null;
        job.attempt = (job.attempt ?? 0) + 1;
        job.error = null;
        job.errorCode = "SERVER_RESTARTED";
        job.errorDetail = "El servidor se reinició a mitad de la operación; quedó en cola y sigue sola.";
        persist(job);
      }
      // queued/waiting_window/egress_limited sobreviven: runner los reanuda.
      jobs.set(job.id, job);
    } catch {
      /* state.json corrupto: el job se ignora y su carpeta se poda luego */
    }
  }

  function dirFor(id) {
    return path.join(jobsDir, id);
  }

  return {
    dirFor,

    // [#MEJORAS-13] Carpeta raíz de datos del servidor (los jobs
    // viven en <dataDir>/jobs): el router la necesita para medir el
    // espacio libre del disco antes de encolar (camino A).
    dataDir,

    create(url, extras = {}) {
      const now = new Date().toISOString();
      const job = {
        id: crypto.randomUUID(),
        url,
        // API v2: dueño (principal derivado del código, nunca el
        // código), versión y operación pedida SIN el manifiesto
        // completo: knownTracks/actions no se persisten, solo el
        // plan resultante vive en tracks/operation.
        ownerPrincipal: extras.ownerPrincipal ?? null,
        apiVersion: extras.apiVersion ?? 1,
        clientOperationId: extras.clientOperationId ?? null,
        operation: extras.operation ?? null,
        // Pista de Buscar (metadata de catálogo, sin preview firmado).
        searchTrack: extras.searchTrack ?? null,
        status: "queued", nextAttemptAt:null, egressId:null, attempt:0,
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        tracks: [],
        summary: null,
        error: null,
        // [#MEJORAS-1] Causa estructurada del fallo (null en done o al
        // inicio): errorCode p. ej. METADATA_PATHFINDER_429 y su detalle.
        errorCode: null,
        errorDetail: null,
        // [#MEJORAS-1] Último evento de progreso de metadata
        // { step, status, code, detail, offset, total, chunk, chunks }.
        metadataProgress: null,
        // [#SPLAY-PROGRESO] { name, folder, kind } de la playlist/álbum
        // cuando el motor la conoce; null en track suelto o al inicio.
        collection: null,
        terminalLines: [],
      };
      fs.mkdirSync(dirFor(job.id), { recursive: true });
      jobs.set(job.id, job);
      persist(job);
      return cloneJob(job);
    },

    get(id) {
      return cloneJob(jobs.get(id) ?? null);
    },

    // API v2: adjunta la petición en memoria (sin persistir) y la
    // lee el runner al procesar. get() la oculta a propósito; el
    // runner usa peekRequest.
    attachRequest(id, request) {
      const job = jobs.get(id);
      if (job) { job._request = request; job._resumeRequest = request ? { kind:request.kind??null, known:(request.knownTracks??[]).map(t=>({songId:t.songId,audio:t.audio===true,lyrics:["synced","plain","none"].includes(t.lyrics)?t.lyrics:"none"})), actions:(request.actions??[]).map(a=>({songId:a.songId,type:a.type})), options:request.options??{} } : null; persist(job); }
    },

    peekRequest(id) {
      const r=jobs.get(id)?._request ?? jobs.get(id)?._resumeRequest ?? null; return r ? {...r, knownTracks:(r.knownTracks??r.known??[]).map(t=>({songId:t.songId,audio:t.audio===true,lyrics:["synced","plain","none"].includes(t.lyrics)?t.lyrics:"none"}))} : null;
    },

    list() {
      return [...jobs.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((job) => cloneJob(job));
    },

    update(id, patch) {
      const job = jobs.get(id);
      if (!job) return null;
      Object.assign(job, patch);
      persist(job);
      const statusEvent = {
        type: "status",
        data: {
          status: job.status,
          summary: job.summary,
          error: job.error,
          errorCode: job.errorCode ?? null,
          errorDetail: job.errorDetail ?? null,
          operation: job.operation ?? null, nextAttemptAt: job.nextAttemptAt ?? null, egressId: job.egressId ?? null, attempt: job.attempt ?? 0,
        },
      };
      emit(id, statusEvent);
      if (patch.status && isTerminal(patch.status)) {
        emit(id, { type: "done", data: statusEvent.data });
      }
      return cloneJob(job);
    },

    appendLine(id, text, level = "info") {
      const job = jobs.get(id);
      if (!job) return;
      // ÚNICO punto por el que sale una línea de terminal hacia el
      // SSE (y hacia terminalLines del replay): aquí se quitan los
      // emojis del motor. El log en disco del CLI queda intacto.
      const clean = stripEmojis(text);
      job.terminalLines.push({ text: clean, level, at: new Date().toISOString() });
      if (job.terminalLines.length > TERMINAL_LINE_LIMIT) {
        job.terminalLines = job.terminalLines.slice(-TERMINAL_LINE_LIMIT);
      }
      persist(job);
      emit(id, { type: "line", data: { text: clean, level } });
    },

    upsertTrack(id, track) {
      const job = jobs.get(id);
      if (!job) return;
      const normalized = normalizeTrack(track);
      const key = trackKey(normalized);
      // Un evento del motor sin songId calza con su pista v2 por
      // artista::título en vez de duplicarla.
      const idx = job.tracks.findIndex(
        (t) =>
          trackKey(t) === key ||
          (!normalized.songId &&
            t.songId &&
            t.title.toLowerCase() === normalized.title.toLowerCase() &&
            t.artists.join(",").toLowerCase() ===
              normalized.artists.join(",").toLowerCase()),
      );
      const merged =
        idx === -1 ? normalized : mergeTrack(job.tracks[idx], normalized);
      if (idx === -1) job.tracks.push(merged);
      else job.tracks[idx] = merged;
      persist(job);
      emit(id, { type: "track", data: { track: clone(merged) } });
    },

    // Reemplazo completo de la lista de pistas (reconciliación final del
    // runner contra last-run.json). Emite un evento 'tracks' para que
    // los clientes SSE ya conectados resincronicen.
    replaceTracks(id, tracks) {
      const job = jobs.get(id);
      if (!job) return;
      job.tracks = (tracks ?? []).map(normalizeTrack);
      persist(job);
      emit(id, { type: "tracks", data: { tracks: clone(job.tracks) } });
    },

    // [#SPLAY-PROGRESO] Colección del job (playlist/álbum): nombre
    // original para mostrar y folder saneado = subcarpeta real en
    // disco del job, para que el cliente importe a una carpeta con
    // ese nombre. Strings saneados de emojis como el resto.
    setCollection(id, collection) {
      const job = jobs.get(id);
      if (!job || !collection?.name) return;
      job.collection = {
        name: stripEmojis(String(collection.name)),
        folder: stripEmojis(String(collection.folder ?? collection.name)),
        kind: ["playlist", "album", "track"].includes(collection.kind)
          ? collection.kind
          : "playlist",
        // API v2: identidad de la colección en Spotify (solo si
        // se conoce; el job clásico conserva su forma exacta).
        ...((collection.spotifyId ?? job.collection?.spotifyId)
          ? { spotifyId: collection.spotifyId ?? job.collection.spotifyId }
          : {}),
        ...((collection.url ?? job.collection?.url)
          ? { url: collection.url ?? job.collection.url }
          : {}),
      };
      persist(job);
      emit(id, { type: "collection", data: { collection: clone(job.collection) } });
    },

    // API v2: estado de la operación {kind, phase, plan, result}.
    // Emite `operation` siempre y `plan` cuando el plan se conoce;
    // el SSE los reenvía y el replay los reconstruye desde el job.
    setOperation(id, operation) {
      const job = jobs.get(id);
      if (!job || !operation || typeof operation !== "object") return;
      job.operation = { ...(job.operation ?? {}), ...operation };
      persist(job);
      emit(id, { type: "operation", data: { operation: clone(job.operation) } });
      if (operation.plan) {
        emit(id, { type: "plan", data: { plan: clone(operation.plan), operation: clone(job.operation) } });
      }
    },

    setSummary(id, summary) {
      const job = jobs.get(id);
      if (!job) return;
      job.summary = summary;
      persist(job);
      emit(id, {
        type: "status",
        data: {
          status: job.status,
          summary: job.summary,
          error: job.error,
          errorCode: job.errorCode ?? null,
          errorDetail: job.errorDetail ?? null,
          operation: job.operation ?? null, nextAttemptAt: job.nextAttemptAt ?? null, egressId: job.egressId ?? null,
        },
      });
    },

    // [#MEJORAS-1] Último progreso de metadata del job: se guarda en
    // el estado (para el replay del SSE) y se emite en vivo como
    // evento `metadata`. Solo campos conocidos; el detalle se sanea
    // por si trajera un token.
    setMetadataProgress(id, progress) {
      const job = jobs.get(id);
      if (!job || !progress || typeof progress !== "object") return;
      const cleanDetail =
        typeof progress.detail === "string"
          ? progress.detail
              .replace(/Bearer\s+[^\s]+/gi, "Bearer [oculto]")
              .slice(0, 300)
          : null;
      job.metadataProgress = {
        step: progress.step ?? "metadata",
        status: progress.status ?? null,
        code: progress.code ?? null,
        detail: cleanDetail,
        offset: progress.offset ?? null,
        total: progress.total ?? null,
        chunk: progress.chunk ?? null,
        chunks: progress.chunks ?? null,
        cached: Boolean(progress.cached),
        count: progress.count ?? null,
        elapsedMs: progress.elapsedMs ?? null,
        at: new Date().toISOString(),
      };
      persist(job);
      emit(id, { type: "metadata", data: clone(job.metadataProgress) });
    },

    subscribe(id, fn) {
      if (!listeners.has(id)) listeners.set(id, new Set());
      listeners.get(id).add(fn);
    },

    unsubscribe(id, fn) {
      listeners.get(id)?.delete(fn);
    },

    // Limpieza: como máximo MAX_JOBS jobs y 7 días de antigüedad.
    // Nunca borra un job en curso (queued/running). Se llama al
    // arrancar el servidor y tras cada job.
    prune({ maxJobs = MAX_JOBS, maxAgeMs = MAX_JOB_AGE_MS } = {}) {
      const now = Date.now();
      const finished = [...jobs.values()]
        .filter((j) => !["queued","running","downloading","waiting_window","egress_limited"].includes(j.status))
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)); // más viejo primero
      const deleted = [];
      const remove = (job) => {
        jobs.delete(job.id);
        listeners.delete(job.id);
        try {
          fs.rmSync(dirFor(job.id), { recursive: true, force: true });
        } catch {
          /* ignorar */
        }
        deleted.push(job.id);
      };
      for (const job of finished) {
        if (now - Date.parse(job.createdAt) > maxAgeMs) remove(job);
      }
      const total = jobs.size;
      let excess = total - maxJobs;
      if (excess > 0) {
        const sorted = [...jobs.values()]
          .filter((j) => !["queued","running","downloading","waiting_window","egress_limited"].includes(j.status))
          .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
        for (const job of sorted) {
          if (excess <= 0) break;
          remove(job);
          excess--;
        }
      }
      return deleted;
    },
  };
}
