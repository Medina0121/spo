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

const TERMINAL_STATUSES = new Set(["done", "failed", "error"]);
export function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

function trackKey(track) {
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
  return {
    title: stripEmojis(track.title ?? ""),
    artists: artists.map((a) => stripEmojis(a)),
    status: track.status ?? "pending",
    source: track.source ?? "unknown",
    lyrics: Boolean(track.lyrics),
    file: track.file ?? null,
    reason: track.reason ? stripEmojis(track.reason) : null,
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
  if (next.lyrics === false && prev.lyrics === true) merged.lyrics = true;
  return merged;
}

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

export function createJobStore(dataDir) {
  const jobsDir = path.join(dataDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });

  const jobs = new Map(); // id -> job (sin `dir`; se deriva con dirFor)
  const listeners = new Map(); // id -> Set<fn(event)>

  function persist(job) {
    const tmpPath = path.join(jobsDir, job.id, `.state.${process.pid}.tmp`);
    const finalPath = path.join(jobsDir, job.id, "state.json");
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(job, null, 2));
      fs.renameSync(tmpPath, finalPath);
    } catch {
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
      if (job.status === "running" || job.status === "queued") {
        job.status = "error";
        job.finishedAt = new Date().toISOString();
        job.error =
          "El servidor se reinició antes de que el job terminara. Vuelve a crearlo.";
        persist(job);
      }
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

    create(url) {
      const now = new Date().toISOString();
      const job = {
        id: crypto.randomUUID(),
        url,
        status: "queued",
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        tracks: [],
        summary: null,
        error: null,
        terminalLines: [],
      };
      fs.mkdirSync(dirFor(job.id), { recursive: true });
      jobs.set(job.id, job);
      persist(job);
      return clone(job);
    },

    get(id) {
      const job = jobs.get(id);
      return job ? clone(job) : null;
    },

    list() {
      return [...jobs.values()]
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .map((job) => clone(job));
    },

    update(id, patch) {
      const job = jobs.get(id);
      if (!job) return null;
      Object.assign(job, patch);
      persist(job);
      const statusEvent = {
        type: "status",
        data: { status: job.status, summary: job.summary, error: job.error },
      };
      emit(id, statusEvent);
      if (patch.status && isTerminal(patch.status)) {
        emit(id, { type: "done", data: statusEvent.data });
      }
      return clone(job);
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
      const idx = job.tracks.findIndex((t) => trackKey(t) === key);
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

    setSummary(id, summary) {
      const job = jobs.get(id);
      if (!job) return;
      job.summary = summary;
      persist(job);
      emit(id, {
        type: "status",
        data: { status: job.status, summary: job.summary, error: job.error },
      });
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
        .filter((j) => j.status !== "queued" && j.status !== "running")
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
          .filter((j) => j.status !== "queued" && j.status !== "running")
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
