// server/lib/runner.js
//
// Cola de 1 en 1: solo un job del motor corre a la vez (el motor ya es
// pesado por sí mismo: spotdl + yt-dlp con concurrencia interna). Los
// demás esperan en `queued` con su posición.
//
// Por job se crea `server/data/jobs/<id>/` (salida + logs + estado) y se
// escribe un `config.json` propio: el `config.json` del repo fusionado
// con `paths.music` y `paths.log` apuntando al dir del job, proxy
// deshabilitado (deferido en v1) y Deezer deshabilitado. El motor NO se
// reescribe: se llama a `run([url], { config, onProgress })` tal cual.
//
// El engine es inyectable (`createRunner({ engine })`): los tests usan
// un fake engine que emite eventos y escribe archivos falsos, sin
// descargas reales. El engine real vive en `realEngine`.
//
// Al terminar, el reporte se reconstruye desde el `last-run.json` del
// job (fuente de verdad en disco) y se mezcla con las pistas que
// llegaron por `onProgress` (que son las únicas que conocen la fuente
// oficial/re-upload). Si no hay reporte (el engine lanzó), se usan
// solo las pistas de progreso.
//
// Estados finales: `done` (exitCode 0), `failed` (exitCode != 0 con
// reporte parcial o total) y `error` (el engine lanzó, o el servidor
// se apagó a mitad de run). Los tres permiten descargar lo que haya
// en disco; solo `queued`/`running` devuelven 409 en download/files.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Config, deepMerge } from "../../src/config.js";
import { listAudioFiles } from "../../src/utils/files.js";
import { trackMatchesFile } from "../../src/spotify/YtDlpFallback.js";
import { killAllChildren } from "../../src/utils/Process.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function trackKey(title, artists) {
  return `${(artists ?? []).join(",").toLowerCase()}::${String(title ?? "").toLowerCase()}`;
}

function normalizeSummary(summary) {
  const s = summary ?? {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    total: num(s.total),
    ok: num(s.ok),
    failed: num(s.failed),
    withLyrics: num(s.withLyrics),
    official: num(s.official),
    reuploads: num(s.reuploads),
  };
}

// Reconstruye { tracks, summary } desde el last-run.json del job.
// `progressTracks` aporta la fuente (official/reupload) que el reporte
// no guarda. Exportada para tests.
export function buildJobReport(jobDir, progressTracks = []) {
  const report = readJsonIfExists(path.join(jobDir, "last-run.json"));
  const progressByKey = new Map();
  for (const t of progressTracks ?? []) {
    progressByKey.set(trackKey(t.title, t.artists), t);
  }

  let audioFiles = [];
  try {
    audioFiles = listAudioFiles(jobDir);
  } catch {
    audioFiles = [];
  }
  const lyricsByFile = report?.lyricsByFile ?? {};

  const metaTracks = [];
  const seen = new Set();
  for (const job of report?.perJob ?? []) {
    for (const t of job.metadataTracks ?? []) {
      const artists = t.artists?.length
        ? t.artists
        : t.artist
          ? [t.artist]
          : [];
      const key = trackKey(t.name, artists);
      if (seen.has(key)) continue;
      seen.add(key);
      metaTracks.push({ name: t.name, artists });
    }
  }

  const tracks = [];
  for (const t of metaTracks) {
    const file =
      audioFiles.find((f) => trackMatchesFile(t, f)) ?? null;
    const prev = progressByKey.get(trackKey(t.name, t.artists));
    tracks.push({
      title: t.name,
      artists: t.artists,
      status: file ? "ok" : "failed",
      source: prev?.source ?? "unknown",
      lyrics: file ? Boolean(lyricsByFile[file]) : false,
      file,
      // Si el progreso ya explicó el fallo, se conserva esa razón.
      reason: file ? null : (prev?.reason ?? "sin archivo"),
    });
  }
  // Pistas que solo existen en progreso (engine sin last-run.json, o
  // fake engine): se conservan tal cual.
  for (const t of progressTracks ?? []) {
    const key = trackKey(t.title, t.artists);
    if (tracks.some((x) => trackKey(x.title, x.artists) === key)) continue;
    tracks.push({
      title: t.title,
      artists: Array.isArray(t.artists) ? t.artists : [],
      status: t.status ?? "pending",
      source: t.source ?? "unknown",
      lyrics: Boolean(t.lyrics),
      file: t.file ?? null,
      reason: t.reason ?? null,
    });
  }

  const summary = normalizeSummary({
    total: tracks.length,
    ok: tracks.filter((t) => t.status === "ok").length,
    failed: tracks.filter((t) => t.status === "failed").length,
    withLyrics: tracks.filter((t) => t.lyrics).length,
    official: tracks.filter((t) => t.source === "official").length,
    reuploads: tracks.filter((t) => t.source === "reupload").length,
  });

  return { tracks, summary, report };
}

// Engine real: prepara la config del job y llama al orquestador.
// El import de orchestrator es dinámico para que importar el runner
// no instancie la config global del CLI ni toque ~/Music.
export async function realEngine({ url, jobDir, onProgress }) {
  const repoConfig = readJsonIfExists(path.join(REPO_ROOT, "config.json")) ?? {};
  const jobConfig = deepMerge(repoConfig, {
    paths: { music: jobDir, log: jobDir },
    spotify: { proxy: { enabled: false, url: "", providers: [] } },
    deezer: { enabled: false },
  });
  fs.mkdirSync(jobDir, { recursive: true });
  const jobConfigPath = path.join(jobDir, "config.json");
  fs.writeFileSync(jobConfigPath, JSON.stringify(jobConfig, null, 2));

  // SPOTIFY_PROXY_URL en el entorno re-habilitaría el proxy dentro de
  // Config (#applyEnvOverrides): se quita para este job. El proxy está
  // deferido en v1.
  const env = { ...process.env };
  delete env.SPOTIFY_PROXY_URL;

  const { run } = await import("../../src/orchestrator.js");
  const config = new Config({ configPath: jobConfigPath, env });
  return run([url], { config, onProgress });
}

export function createRunner({ jobStore, engine = realEngine } = {}) {
  const queue = []; // ids en espera
  let currentId = null;
  let currentController = null;
  let processing = false;
  let aborted = false;

  function position(jobId) {
    if (currentId === jobId) return 1;
    const idx = queue.indexOf(jobId);
    if (idx === -1) return null;
    return (currentId ? 1 : 0) + idx + 1;
  }

  function pump() {
    if (processing) return;
    const id = queue.shift();
    if (!id) return;
    processing = true;
    currentId = id;
    processJob(id)
      .catch(() => {
        /* processJob ya deja el job en estado terminal */
      })
      .finally(() => {
        processing = false;
        currentId = null;
        currentController = null;
        jobStore.prune();
        pump();
      });
  }

  async function processJob(id) {
    const job = jobStore.get(id);
    if (!job) return;
    const jobDir = jobStore.dirFor(id);
    fs.mkdirSync(jobDir, { recursive: true });
    currentController = new AbortController();
    jobStore.update(id, {
      status: "running",
      startedAt: new Date().toISOString(),
    });

    const handleProgress = (event) => {
      if (!event || typeof event !== "object") return;
      switch (event.type) {
        case "line":
          jobStore.appendLine(id, event.text, event.level ?? "info");
          break;
        case "track":
          if (event.track) jobStore.upsertTrack(id, event.track);
          break;
        case "phase":
          jobStore.appendLine(id, `── ${event.name} ──`, "info");
          break;
        case "summary":
          if (event.summary) jobStore.setSummary(id, normalizeSummary(event.summary));
          break;
        default:
          break;
      }
    };

    let result = null;
    let thrown = null;
    try {
      result = await engine({
        url: job.url,
        jobDir,
        onProgress: handleProgress,
        signal: currentController.signal,
      });
    } catch (err) {
      thrown = err;
    }

    // Reconciliación final contra el disco (last-run.json). El reporte
    // manda sobre el progreso parcial: si el engine escribió el
    // reporte, las pistas y el resumen salen de ahí.
    const current = jobStore.get(id);
    const { tracks, summary } = buildJobReport(jobDir, current?.tracks ?? []);
    if (tracks.length > 0) jobStore.replaceTracks(id, tracks);

    let status;
    let error = null;
    if (aborted) {
      status = "error";
      error = "Cancelado: el servidor se está apagando.";
    } else if (thrown) {
      status = "error";
      error = thrown?.message ?? String(thrown);
    } else if (result?.exitCode === 0) {
      status = "done";
    } else {
      status = "failed";
    }
    if (error) jobStore.appendLine(id, `✖ ${error}`, "error");
    jobStore.update(id, {
      status,
      finishedAt: new Date().toISOString(),
      summary,
      error,
    });
  }

  return {
    // Encola un job ya creado en el store. Devuelve su posición
    // (1 = se está procesando o es el siguiente).
    enqueue(jobId) {
      queue.push(jobId);
      const pos = position(jobId);
      pump();
      return pos;
    },

    position,
    isBusy: () => processing,
    queueLength: () => queue.length,
    currentId: () => currentId,

    // Apagado: marca el flag para que el job en curso termine como
    // 'error' y mata los hijos spotdl/yt-dlp que el motor tenga vivos.
    // El motor no acepta un AbortSignal externo (sus colas crean los
    // suyos), así que el signal que recibe el engine es informativo:
    // lo que realmente para el trabajo son los hijos muertos.
    abortCurrent() {
      aborted = true;
      currentController?.abort();
      killAllChildren("SIGTERM");
    },
  };
}
