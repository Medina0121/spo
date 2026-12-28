// server/lib/runner.js
//
// Cola de 1 en 1: solo un job del motor corre a la vez (el motor ya es
// pesado por sí mismo: spotdl + yt-dlp con concurrencia interna). Los
// demás esperan en `queued` con su posición.
//
// Por job se crea `server/data/jobs/<id>/` (salida + logs + estado) y se
// escribe un `config.json` propio: el `config.json` del repo fusionado
// con `paths.music` y `paths.log` apuntando al dir del job, Deezer
// deshabilitado y el proxy DEL SERVIDOR cuando responde (ver
// resolveServerProxy): el proxy es el de Arturo (Fedora + v2rayN en
// 20808) y beneficia a todos los usuarios del despliegue; sin proxy,
// las letras dependen de lrclib/netease. El motor NO se reescribe: se
// llama a `run([url], { config, onProgress })` tal cual.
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
// reporte parcial o total), `error` (el engine lanzó, o el servidor
// se apagó a mitad de run) y `cancelled` (el usuario lo canceló, ítem
// 8). Los cuatro permiten descargar lo que haya en disco; solo
// `queued`/`running` devuelven 409 en download/files.
//
// [#MEJORAS-4+16] Límites del job (ver server/lib/limits.js):
// max_playlist_tracks (default 300) se aplica en el preflight
// (camino A, routes/jobs.js) y aquí, cuando la metadata "ok" trae
// el conteo completo (camino B, antes de descargar nada): el job
// termina `failed` con PLAYLIST_TOO_LARGE. job_timeout_ms (default
// 360 min) es un deadline global: al vencer se aborta el engine y
// el job termina `failed` con JOB_TIMEOUT, y la cola se libera.
// [#MEJORAS-13] Tope de disco: mismo patrón en dos caminos (A en el
// preflight, B aquí con el conteo real): si el job estimado supera
// max_job_mb (default 2048) o el espacio libre no deja la reserva
// min_free_disk_mb (default 1024), el job termina `failed` con
// JOB_TOO_LARGE o DISK_SPACE_LOW antes de descargar nada.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Config, deepMerge } from "../../src/config.js";
import { listAudioFiles, sanitizeCollectionName } from "../../src/utils/files.js";
import { trackMatchesFile } from "../../src/spotify/YtDlpFallback.js";
import { killAllChildren } from "../../src/utils/Process.js";
import { isTerminal } from "./jobStore.js";
import { checkProxyHealth } from "../../src/utils/proxyHealth.js";
import { normalizeMetadataError } from "../../src/spotify/metadataErrors.js";
import { executeOperation } from "./operationRunner.js";
import { summarizeOperation } from "./apiV2.js";
import SpotifyMetadata from "../../src/spotify/SpotifyMetadata.js";
import LyricsFetcher from "../../src/utils/LyricsFetcher.js";
import PersistentCache from "../../src/utils/PersistentCache.js";
import ProcessFactory from "../../src/utils/ProcessFactory.js";
import { resolvePythonExecutable } from "../../src/utils/python.js";
import logger from "../../src/logger.js";
import {
  DEFAULT_DEEZER_ENRICH_TIMEOUT_MS,
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MAX_PLAYLIST_TRACKS,
  DEFAULT_MAX_TRACK_SEARCH_MS,
  DEFAULT_MIN_FREE_DISK_MB,
  DEFAULT_JOB_TIMEOUT_MS,
  MB_BYTES,
  checkDiskSpace,
  checkTrackCount,
  estimateJobBytes,
} from "./limits.js";

// [#MEJORAS-13] Espacio libre en el filesystem de `dir` (donde caen
// los jobs y la caché), en bytes. Usa bavail (disponible para el
// usuario sin privilegios), no bfree (incluye la reserva de root que
// el proceso no puede usar). `statfsFn` es inyectable para tests.
// Devuelve null si no se puede medir (statfsSync no existe en Node
// viejos o el path falla): quien llama decide fail open, nunca se
// bloquea un job por no poder medir.
export function getFreeDiskBytes(dir, statfsFn = fs.statfsSync) {
  try {
    if (typeof statfsFn !== "function") return null;
    const st = statfsFn(dir);
    const bavail = Number(st?.bavail);
    const bsize = Number(st?.bsize);
    if (!Number.isFinite(bavail) || !Number.isFinite(bsize)) return null;
    return bavail * bsize;
  } catch {
    return null;
  }
}

// Timeout del health-check TCP del proxy al arrancar cada job: el
// mismo que usa el motor en el CLI (3 s). Un proxy caído no debe
// retrasar el job más que eso.
export const PROXY_HEALTH_TIMEOUT_MS = 3000;

// Resuelve el proxy del servidor para los jobs web.
// Precedencia (la misma que Config.#applyEnvOverrides en el CLI):
//   1. SPOTIFY_PROXY_URL del entorno.
//   2. spotify.proxy del config.json del repo (enabled + url).
// Devuelve { url, source } o null si no hay proxy configurado.
export function resolveServerProxy({ env = process.env, repoConfig = {} } = {}) {
  const envUrl =
    typeof env.SPOTIFY_PROXY_URL === "string" ? env.SPOTIFY_PROXY_URL.trim() : "";
  if (envUrl) return { url: envUrl, source: "env" };
  const cfg = repoConfig.spotify?.proxy;
  if (cfg?.enabled && typeof cfg.url === "string" && cfg.url.trim()) {
    return { url: cfg.url.trim(), source: "config" };
  }
  return null;
}

// [#MEJORAS-19] Biblioteca local (Termux): la app S!Play solo
// escanea la carpeta compartida de musica y no puede leer la carpeta
// privada de Termux donde caen los jobs. Con `server.local_library_dir`
// en el config.json del repo, al terminar un job el servidor copia la
// musica terminada (audio + .lrc de cada pista ok) a esa carpeta,
// preservando las rutas relativas (p. ej. `Cumbia/Artista - Tema.opus`).
// Es copia, no se mueve nada: la carpeta del job queda intacta para la
// descarga por API y la limpieza de 7 dias. En el Debian no se
// configura y no cambia nada. La resolucion es pura (sin construir un
// Config: el servidor tolera que no exista config.json) y el copiador
// nunca lanza: un fallo de copia se registra y el job no se ve afectado.
export function resolveLocalLibraryDir({ repoConfig = {}, homedir = os.homedir() } = {}) {
  const raw = repoConfig?.server?.local_library_dir;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("~")) return path.join(homedir, trimmed.slice(1));
  return path.resolve(trimmed);
}

// Copia audio + .lrc de las pistas ok de un job terminado. Devuelve
// { copied: [rel, ...], errors: [{ file, message }, ...] }. Nunca
// lanza: cada fallo de copia queda en `errors` y se sigue con el resto.
// El .lrc ausente no es error (pista sin letra); el audio ausente de
// una pista marcada ok si se registra.
export function copyFinishedTracksToLocalLibrary({ jobDir, tracks, localLibraryDir } = {}) {
  const copied = [];
  const errors = [];
  if (!localLibraryDir || typeof localLibraryDir !== "string") return { copied, errors };
  for (const track of tracks ?? []) {
    if (track?.status !== "ok" || !track.file) continue;
    const rel = String(track.file);
    if (path.isAbsolute(rel) || rel.split(path.sep).includes("..")) continue;
    const siblings = [rel, rel.replace(/\.[^.]+$/, ".lrc"), rel.replace(/\.[^.]+$/, ".lyrics.txt")];
    for (const [i, sibling] of siblings.entries()) {
      const src = path.join(jobDir, sibling);
      if (!fs.existsSync(src)) {
        if (i === 0) errors.push({ file: sibling, message: "audio no encontrado en la carpeta del job" });
        continue;
      }
      const dest = path.join(localLibraryDir, sibling);
      try {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        copied.push(sibling);
      } catch (err) {
        errors.push({ file: sibling, message: err?.message ?? String(err) });
      }
    }
  }
  return { copied, errors };
}

// Config de proxy que lleva el config.json del job. `providers` sale
// del config.json del repo o, si no lo define, ["qqmusic"] (el único
// proveedor que usa proxy hoy; ver LyricsFetcher). Si el proxy no está
// activo, enabled=false y url vacía: el motor ni lo intenta.
export function buildJobProxyConfig({ repoConfig = {}, proxyUrl, proxyActive }) {
  const configured = repoConfig.spotify?.proxy?.providers;
  const providers =
    Array.isArray(configured) && configured.length > 0 ? configured : ["qqmusic"];
  if (proxyActive && proxyUrl) {
    return { enabled: true, url: proxyUrl, providers };
  }
  return { enabled: false, url: "", providers: [] };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

// [#MEJORAS-7] Carpeta compartida de caché de metadata/search entre
// jobs: server/data/cache/ (o SPO_DATA_DIR/cache si se configuró).
// Los chunks ya leídos viven ahí, no en la carpeta del job, así un
// reintento de la misma playlist los reutiliza sin volver a leerlos.
export function resolveSharedCacheDir({ dataDir = null } = {}) {
  const base =
    dataDir ??
    process.env.SPO_DATA_DIR ??
    path.join(REPO_ROOT, "server", "data");
  return path.join(base, "cache");
}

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

// [#MEJORAS-18] Desglose de las pistas sin letra por motivo. Sin el
// campo, todo a 0 (resumen viejo o evento sin desglose).
const normalizeLyricsMissingByReason = (value) => {
  const v = value ?? {};
  const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
  return {
    rateLimited: num(v.rateLimited),
    notFound: num(v.notFound),
    unknown: num(v.unknown),
  };
};

// [#MEJORAS-18] El motor lo escribe en last-run.json como
// summary.lyricsMissingByReason; si falta (reporte viejo), se deriva
// del desglose del reporte de calidad (summary.quality.run.lyrics).
const resolveLyricsMissingByReason = (report) => {
  const top = report?.summary?.lyricsMissingByReason;
  if (top) return normalizeLyricsMissingByReason(top);
  const q = report?.summary?.quality?.run?.lyrics;
  if (!q) return { rateLimited: 0, notFound: 0, unknown: 0 };
  return normalizeLyricsMissingByReason({
    rateLimited: q.ausentePorRateLimit,
    notFound: q.ausenteSinLetra,
    unknown: q.ausenteMotivoDesconocido,
  });
};

function normalizeSummary(summary) {
  const s = summary ?? {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const normalized = {
    total: num(s.total),
    ok: num(s.ok),
    failed: num(s.failed),
    withLyrics: num(s.withLyrics),
    lyricsMissingByReason: normalizeLyricsMissingByReason(
      s.lyricsMissingByReason,
    ),
    official: num(s.official),
    reuploads: num(s.reuploads),
  };
  // Aditivos: solo aparecen si el motor los reportó, para no
  // cambiar la forma clásica en corridas sin bot-check.
  if (s.youtubeBotCheck) normalized.youtubeBotCheck = s.youtubeBotCheck;
  if (s.mediaTools) normalized.mediaTools = s.mediaTools;
  // [#RESCATE-SOUNDCLOUD] Conteo de rescatadas por SoundCloud.
  // Solo si el motor lo reportó (0 cuenta, null/ausente no): con
  // `?? null` del llamador, Number(null) es 0 y un chequeo numérico
  // solo lo añadiría siempre, cambiando la forma clásica.
  if (s.soundcloudRescued != null)
    normalized.soundcloudRescued = num(s.soundcloudRescued);
  // [#RESCATE-DEEZER] Conteo de rescatadas por Deezer (mismo
  // patrón: solo si el motor lo reportó, 0 cuenta).
  if (s.deezerRescued != null)
    normalized.deezerRescued = num(s.deezerRescued);
  // [#ORQUESTADOR-PARALELO] Decisiones del orquestador y pendientes
  // reintentables (mismo patrón: solo si el motor lo reportó).
  if (s.orchestrator != null) normalized.orchestrator = s.orchestrator;
  if (s.youtubeRetryable != null)
    normalized.youtubeRetryable = num(s.youtubeRetryable);
  return normalized;
}

// [#ORQUESTADOR-PARALELO] Decisión waiting_window (DESIGN §2.5):
// solo si alguna pista pendiente tiene youtubeRetryable === true Y
// el egress está limitado (su reasonCode). Si ninguna pista trae el
// campo (jobs viejos / camino legacy), se conserva la conducta
// actual: cualquier código de egress en el summary, el error o
// alguna pista. Exportada para tests.
export const shouldWaitForEgress = ({ tracks = [], egressWait = null, thrown = null } = {}) => {
  const egressCodes = ["YOUTUBE_EGRESS_LIMITED", "YOUTUBE_BOT_CHECK"];
  const egressLimitedByState =
    egressCodes.includes(egressWait?.reasonCode) ||
    egressCodes.includes(thrown?.code) ||
    egressCodes.includes(thrown?.reasonCode);
  const hasRetryableInfo = tracks.some(
    (t) => t.youtubeRetryable === true || t.youtubeRetryable === false,
  );
  if (hasRetryableInfo) {
    return tracks.some(
      (t) => t.youtubeRetryable === true && egressCodes.includes(t.reasonCode),
    );
  }
  return (
    egressLimitedByState ||
    tracks.some((t) => egressCodes.includes(t.reasonCode))
  );
};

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
  const missingByName = new Map(
    (report?.missingTracks ?? []).map((m) => [
      trackKey(m.name, m.artists ?? []),
      m,
    ]),
  );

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
      metaTracks.push({ name: t.name, artists, coverUrl: t.cover_url ?? null });
    }
  }

  const tracks = [];
  for (const t of metaTracks) {
    const file =
      audioFiles.find((f) => trackMatchesFile(t, f)) ?? null;
    const prev = progressByKey.get(trackKey(t.name, t.artists));
    const missing = missingByName.get(trackKey(t.name, t.artists));
    tracks.push({
      title: t.name,
      artists: t.artists,
      status: file ? "ok" : "failed",
      source: prev?.source ?? "unknown",
      lyrics: file ? Boolean(lyricsByFile[file]) : false,
      file,
      // last-run.json manda (trae reasonCode); progreso de respaldo.
      reason: file
        ? null
        : (missing?.reason ?? prev?.reason ?? "sin archivo"),
      reasonCode: file
        ? null
        : (missing?.reasonCode ?? prev?.reasonCode ?? null),
      retryAfterSec: file
        ? null
        : (missing?.retryAfterSec ?? prev?.retryAfterSec ?? null),
      nextAttemptAt: file ? null : (missing?.nextAttemptAt ?? prev?.nextAttemptAt ?? null),
      egressId: file ? null : (missing?.egressId ?? prev?.egressId ?? null),
      // [#ORQUESTADOR-PARALELO] Reintentable en la siguiente ventana
      // de YouTube (last-run.json manda; progreso de respaldo).
      youtubeRetryable: file
        ? null
        : (missing?.youtubeRetryable ?? prev?.youtubeRetryable ?? null),
      // [#SPLAY-PROGRESO] Portada del progreso en vivo; el reporte en
      // disco no la guarda. % final: 100 si hay archivo, null si no.
      coverUrl: prev?.coverUrl ?? t.coverUrl ?? null,
      progress: file ? 100 : null,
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
      reasonCode: t.reasonCode ?? null,
      retryAfterSec: t.retryAfterSec ?? null,
      nextAttemptAt: t.nextAttemptAt ?? null,
      egressId: t.egressId ?? null,
      youtubeRetryable: t.youtubeRetryable ?? null,
      coverUrl: t.coverUrl ?? null,
      progress: t.progress ?? null,
    });
  }

  const summary = normalizeSummary({
    total: tracks.length,
    ok: tracks.filter((t) => t.status === "ok").length,
    failed: tracks.filter((t) => t.status === "failed").length,
    withLyrics: tracks.filter((t) => t.lyrics).length,
    // [#MEJORAS-18] El desglose no sale de las pistas (que solo saben
    // si tienen letra): sale del last-run.json del motor.
    lyricsMissingByReason: resolveLyricsMissingByReason(report),
    official: tracks.filter((t) => t.source === "official").length,
    reuploads: tracks.filter((t) => t.source === "reupload").length,
    youtubeBotCheck:
      report?.youtubeBotCheck ?? report?.summary?.youtubeBotCheck ?? null,
    mediaTools: report?.mediaTools ?? report?.summary?.mediaTools ?? null,
    // [#RESCATE-SOUNDCLOUD] Conteo del motor (last-run.json).
    soundcloudRescued: report?.summary?.soundcloudRescued ?? null,
    // [#RESCATE-DEEZER] Conteo del motor (last-run.json).
    deezerRescued: report?.summary?.deezerRescued ?? null,
    // [#ORQUESTADOR-PARALELO] Decisiones y pendientes reintentables
    // del motor (last-run.json).
    orchestrator: report?.summary?.orchestrator ?? null,
    youtubeRetryable: report?.summary?.youtubeRetryable ?? null,
  });

  // [#SPLAY-PROGRESO] Colección desde el reporte (respaldo si el
  // evento en vivo se perdió): nombre original + carpeta saneada
  // real en disco + tipo desde la URL fuente del perJob.
  const reportJob = (report?.perJob ?? []).find((j) => j.collectionName);
  const kindMatch = /\/(playlist|album|track)\//.exec(reportJob?.source ?? "");
  const collection = reportJob
    ? {
        name: reportJob.collectionName,
        folder: sanitizeCollectionName(reportJob.collectionName, "Sin nombre"),
        kind: kindMatch?.[1] ?? "playlist",
      }
    : null;

  // [#MEJORAS-1] Causa estructurada de metadata desde last-run.json:
  // el reporte del motor ya trae metadataError/errorCode/errorDetail.
  const metadataError =
    report?.metadataError ??
    (report?.perJob ?? []).find((j) => j.metadataError)?.metadataError ??
    null;

  return {
    tracks,
    summary,
    report,
    collection,
    metadataError,
    errorCode: report?.errorCode ?? metadataError?.code ?? null,
    errorDetail: report?.errorDetail ?? metadataError?.detail ?? null,
  };
}

// Texto legible de un evento de progreso de metadata para la terminal
// (líneas que el SSE reenvía y el replay conserva).
const metadataProgressText = (progress) => {
  const base = `Metadata: ${progress.step ?? "metadata"} ${progress.status ?? ""}`.trim();
  if (progress.status === "page" && progress.total != null)
    return `${base} ${progress.offset}/${progress.total}`;
  if (progress.status === "chunk" && progress.chunks != null)
    return `${base} ${progress.chunk}/${progress.chunks}${progress.cached ? " (caché)" : ""}`;
  if (progress.status === "failed" && progress.detail)
    return `${base} (${progress.code ?? "METADATA_UNKNOWN"}): ${progress.detail}`;
  if (progress.status === "ok" && progress.count != null)
    return `${base}: ${progress.count} pista(s)`;
  return base;
};

// Engine real: prepara la config del job y llama al orquestador.
// El import de orchestrator es dinámico para que importar el runner
// no instancie la config global del CLI ni toque ~/Music.
// `_run` es solo para tests: sustituye a `run()` del orchestrator.
//
// Proxy del servidor: al arrancar cada job se hace el mismo
// health-check TCP que hace el motor en el CLI. Si el proxy responde,
// el job lo usa (las letras intentan qqmusic además de lrclib) y se
// emite una línea en la terminal; si no responde o no hay proxy
// configurado, el job sigue sin proxy y también se avisa. Sin UI de
// proxy: el visitante no configura nada.
export async function realEngine({ url, searchTrack = null, jobDir, onProgress, signal, _run, sharedCacheDir = null, maxTrackSearchMs = DEFAULT_MAX_TRACK_SEARCH_MS, deezerEnrichTimeoutMs = DEFAULT_DEEZER_ENRICH_TIMEOUT_MS, onlySongIds = null, refreshMetadata = false, lyricsEnabled = true } = {}) {
  // [#MEJORAS-7] La caché del motor vive en la carpeta compartida,
  // no en la del job: sin esto cada job estrenaba cachés vacíos.
  const cacheDir = sharedCacheDir ?? resolveSharedCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const repoConfig = readJsonIfExists(path.join(REPO_ROOT, "config.json")) ?? {};
  const proxy = resolveServerProxy({ env: process.env, repoConfig });
  let proxyActive = false;
  if (proxy) {
    const health = await checkProxyHealth(proxy.url, {
      timeoutMs: PROXY_HEALTH_TIMEOUT_MS,
    });
    proxyActive = health.ok;
  }
  const jobConfig = deepMerge(repoConfig, {
    paths: { music: jobDir, log: jobDir, cache: cacheDir },
    spotify: {
      // API v2 options.lyrics=false: sin proveedores no se busca
      // letra en la descarga (el cliente ya la tiene o no la quiere).
      ...(lyricsEnabled === false ? { lyrics_providers: [] } : {}),
      proxy: buildJobProxyConfig({
        repoConfig,
        proxyUrl: proxy?.url,
        proxyActive,
      }),
    },
    deezer: { enabled: false },
    // [#MEJORAS-20-A2] Gate servidor: un job nunca reutiliza audio
    // de otra carpeta/job/usuario ni registra rutas temporales en
    // el índice de identidad. La reutilización es solo biblioteca
    // local del CLI, aunque el config del repo la traiga encendida.
    library: { reuse_local: false },
    // [#MEJORAS-17] Techo por pista y timeout de enriquecimiento
    // Deezer, solo servidor (resueltos en server/index.js desde el
    // config.json del repo o env; el CLI no los inyecta y su default
    // en src/config.js es null = sin techo).
    server: {
      max_track_search_ms: maxTrackSearchMs,
      deezer_enrich_timeout_ms: deezerEnrichTimeoutMs,
    },
  });
  fs.mkdirSync(jobDir, { recursive: true });
  const jobConfigPath = path.join(jobDir, "config.json");
  // [#FASE4-M14] Escritura atómica del config del job (tmp + rename),
  // como el resto de JSON de estado: antes un writeFileSync directo
  // podía dejar un config.json truncado si el proceso moría a mitad.
  const tmpConfigPath = path.join(jobDir, `.config.${process.pid}.tmp`);
  fs.writeFileSync(tmpConfigPath, JSON.stringify(jobConfig, null, 2));
  fs.renameSync(tmpConfigPath, jobConfigPath);

  // SPOTIFY_PROXY_URL en el entorno re-habilitaría el proxy dentro de
  // Config (#applyEnvOverrides) aunque el job lo lleve apagado: solo
  // se conserva cuando el health-check dijo que responde.
  const env = { ...process.env };
  if (!proxyActive) delete env.SPOTIFY_PROXY_URL;

  // Sin emoji: la línea pasa por el sanitizador de jobStore igual que
  // todas, pero se escribe limpia desde aquí. También va al log del
  // motor para que el archivo del job la tenga (el runner no la
  // re-loguea: esta línea solo se emite aquí).
  const proxyLine = proxyActive
    ? "Proxy activo: las letras usan qqmusic y lrclib"
    : "Sin proxy: las letras usan lrclib";
  logger.info(proxyLine);
  onProgress?.({
    type: "line",
    text: proxyLine,
    level: "info",
  });

  const orchestrator = _run ? null : await import("../../src/orchestrator.js");
  const run = _run ?? orchestrator.run;
  const config = new Config({ configPath: jobConfigPath, env });
  // Pista de Buscar: sin URL de Spotify; misma config de job y
  // misma fase paralela (YouTube+Deezer, letra .lrc).
  if (searchTrack) {
    return orchestrator.downloadSingleTrack(searchTrack, {
      config,
      onProgress,
      signal,
    });
  }
  // API v2: onlySongIds acota el pipeline al subconjunto planeado
  // (refresh/repair) y refreshMetadata fuerza metadata fresca.
  return run([url], {
    config,
    onProgress,
    signal,
    refreshMetadata,
    onlySongIds: onlySongIds ? new Set(onlySongIds) : null,
  });
}

// API v2: metadata fresca sin pasar por el pipeline de descarga.
// Misma SpotifyMetadata y misma caché compartida que el motor, con
// forceRefresh: check/refresh/repair nunca deciden con metadata
// vieja. El fallback spotdl save usa el mismo ProcessFactory.
const defaultFetchMetadata = ({ sharedCacheDir, metadataFetchFn }) => {
  const repoConfig = readJsonIfExists(path.join(REPO_ROOT, "config.json")) ?? {};
  const cacheDir = sharedCacheDir ?? resolveSharedCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const metadata = new SpotifyMetadata({
    processFactory: new ProcessFactory(
      resolvePythonExecutable(repoConfig.spotify?.python_executable, { logger }),
      ["-m", "spotdl"],
    ),
    logger,
    diskCache: new PersistentCache({
      filePath: path.join(cacheDir, "metadata-cache.json"),
      logger,
      ttlMs: repoConfig.spotify?.metadata_cache_ttl_ms ?? 24 * 3600 * 1000,
      maxEntries: 200,
    }),
    fetchFn: metadataFetchFn ?? null,
    pathfinderHash:
      process.env.SPO_PATHFINDER_HASH ??
      repoConfig.spotify?.pathfinder_hash ??
      null,
  });
  return {
    fetchMetadata: (url, { signal, onProgress } = {}) =>
      metadata.fetch(url, signal, { forceRefresh: true, onProgress }),
    fetchCollectionName: (url, signal) => metadata.fetchCollectionName(url, signal),
  };
};

// API v2 repair lyrics: LyricsFetcher con la misma config de proxy
// del servidor que un job normal, sin descargar audio. Escribe
// .lrc o .lyrics.txt en la carpeta del job.
const defaultFetchLyrics = async ({ track, outputDir, basename, jobDir, sharedCacheDir }) => {
  const cacheDir = sharedCacheDir ?? resolveSharedCacheDir();
  fs.mkdirSync(cacheDir, { recursive: true });
  const repoConfig = readJsonIfExists(path.join(REPO_ROOT, "config.json")) ?? {};
  const proxy = resolveServerProxy({ env: process.env, repoConfig });
  let proxyActive = false;
  if (proxy) {
    const health = await checkProxyHealth(proxy.url, {
      timeoutMs: PROXY_HEALTH_TIMEOUT_MS,
    });
    proxyActive = health.ok;
  }
  const jobConfig = deepMerge(repoConfig, {
    paths: { music: jobDir, log: jobDir, cache: cacheDir },
    spotify: {
      proxy: buildJobProxyConfig({
        repoConfig,
        proxyUrl: proxy?.url,
        proxyActive,
      }),
    },
    deezer: { enabled: false },
    library: { reuse_local: false },
  });
  const configPath = path.join(jobDir, "config.json");
  if (!fs.existsSync(configPath)) {
    const tmpPath = path.join(jobDir, `.config.${process.pid}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(jobConfig, null, 2));
    fs.renameSync(tmpPath, configPath);
  }
  const env = { ...process.env };
  if (!proxyActive) delete env.SPOTIFY_PROXY_URL;
  const config = new Config({ configPath, env });
  const fetcher = new LyricsFetcher(logger, config);
  const artists = track.artists?.length ? track.artists : [track.artist].filter(Boolean);
  return fetcher.saveLrc(artists[0] ?? "", track.name ?? "", outputDir, basename, {
    duration: track.duration ?? null,
    album: track.album_name ?? null,
    artists,
  });
};

export function createRunner({
  jobStore,
  engine = realEngine,
  localLibraryDir = null,
  // [#MEJORAS-7] Carpeta compartida de caché; null = la default
  // (server/data/cache). createApp la fija a <dataDir>/cache.
  sharedCacheDir = null,
  // [#MEJORAS-4+16] Límites del job (defaults en server/lib/limits.js;
  // server/index.js los resuelve desde el config.json del repo).
  maxPlaylistTracks = DEFAULT_MAX_PLAYLIST_TRACKS,
  jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
  // [#MEJORAS-13] Tope de disco (defaults en server/lib/limits.js).
  // `statfsFn` es inyectable para tests (misma idea que
  // metadataFetchFn en el router): getFreeDiskBytes atrapa sus
  // errores y devuelve null, así una medición rota nunca tumba el
  // job — fail open. Por defecto mide el disco del job (mismo
  // filesystem que el dataDir).
  maxJobMb = DEFAULT_MAX_JOB_MB,
  minFreeDiskMb = DEFAULT_MIN_FREE_DISK_MB,
  // [#MEJORAS-17] Techo por pista y timeout de enriquecimiento Deezer
  // (defaults en server/lib/limits.js; server/index.js los resuelve
  // desde el config.json del repo). processJob los pasa al engine, que
  // los inyecta en el config del job (ver realEngine).
  maxTrackSearchMs = DEFAULT_MAX_TRACK_SEARCH_MS,
  deezerEnrichTimeoutMs = DEFAULT_DEEZER_ENRICH_TIMEOUT_MS,
  statfsFn = fs.statfsSync,
  // API v2: deps inyectables de la operación (tests). Sin ellas se
  // usan metadata fresca real y LyricsFetcher real.
  operationDeps = {},
  metadataFetchFn = null,
} = {}) {
  const queue = []; // ids en espera
  let currentId = null;
  let currentController = null;
  let processing = false;
  let aborted = false;
  // [#MEJORAS-8] Jobs en curso cuya cancelación pidió el usuario:
  // `cancel()` los anota aquí y `processJob` los deja `cancelled`
  // con JOB_CANCELLED al finalizar (el apagado del servidor sigue
  // mandando: `aborted` se comprueba antes).
  const cancelledIds = new Set();
  const waitTimers = new Map();
  const scheduleWait = (job) => {
    clearTimeout(waitTimers.get(job.id));
    const delay = Math.max(0, Date.parse(job.nextAttemptAt || "") - Date.now());
    const timer = setTimeout(() => { waitTimers.delete(job.id); const cur=jobStore.get(job.id); if(cur && ["waiting_window","egress_limited"].includes(cur.status)){ jobStore.update(job.id,{status:"queued",nextAttemptAt:null}); if(!queue.includes(job.id)) queue.push(job.id); pump(); } }, Math.min(delay, 2_147_000_000));
    timer.unref?.(); waitTimers.set(job.id,timer);
  };

  function position(jobId) {
    if (currentId === jobId) return 1;
    const idx = queue.indexOf(jobId);
    if (idx === -1) return null;
    return (currentId ? 1 : 0) + idx + 1;
  }

  function pump() {
    if (processing || aborted) return;
    const id = queue.shift();
    if (!id) return;
    processing = true;
    currentId = id;
    processJob(id)
      .catch(() => {
        /* processJob ya deja el job en estado terminal */
      })
      .finally(() => {
        // [#MEJORAS-5] El archivo de log del job se cierra aquí, no
        // en processJob: este finally corre siempre, también si
        // processJob lanzara algo inesperado.
        logger.clearJobLogFile();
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
    // [#MEJORAS-5] Log del job en su carpeta (server/data/jobs/<id>/
    // spotify-dl.log): el logger del motor escribe ahí además del log
    // compartido, y se cierra en el finally de pump. Se lee sin
    // journalctl y está completo al terminar (escritura síncrona).
    logger.setJobLogFile(path.join(jobDir, "spotify-dl.log"));
    currentController = new AbortController();
    jobStore.update(id, {
      status: "running",
      startedAt: new Date().toISOString(),
    });

    // [#MEJORAS-1] Última causa estructurada de metadata que llegó
    // por SSE (la usa el estado final si el reporte no la trae).
    let lastMetadataError = null;
    // [#MEJORAS-4+16] Causas de aborto propias del runner: timeout
    // global y playlist demasiado grande. El apagado del servidor
    // sigue usando el flag `aborted` de fuera (manda sobre estas).
    let timedOut = false;
    let tooLarge = null;
    // [#MEJORAS-13] Disco insuficiente para el job estimado (tope
    // por job o espacio libre): mismo patrón que tooLarge.
    let diskFail = null;

    const handleProgress = (event) => {
      if (!event || typeof event !== "object") return;
      switch (event.type) {
        case "operation":
          if (event.operation) jobStore.setOperation(id, event.operation);
          break;
        case "plan":
          // setOperation ya emite `plan` al guardar el plan; aquí
          // solo se registra si llega suelto sin operation.
          break;
        case "metadata": {
          const progress = {
            step: event.step ?? "metadata",
            status: event.status ?? null,
            code: event.code ?? event.metadataError?.code ?? null,
            detail: event.detail ?? event.metadataError?.detail ?? null,
            offset: event.offset ?? null,
            total: event.total ?? null,
            chunk: event.chunk ?? null,
            chunks: event.chunks ?? null,
            cached: Boolean(event.cached),
            count: event.count ?? null,
            elapsedMs: event.elapsedMs ?? null,
          };
          if (progress.code || progress.detail) {
            lastMetadataError = normalizeMetadataError({
              code: progress.code,
              detail: progress.detail,
            });
          }
          jobStore.setMetadataProgress(id, progress);
          jobStore.appendLine(
            id,
            metadataProgressText(progress),
            progress.status === "failed" ? "error" : "info",
          );
          // [#MEJORAS-4] Camino B del límite de tamaño: la metadata
          // ya leyó la lista completa (el preflight no puede saberlo:
          // el embed trunca a 100 pistas). Si supera el límite, se
          // aborta el engine ANTES de descargar la primera pista.
          // Llega antes que cualquier descarga porque fetch() emite
          // el "ok" con el conteo al final de la lectura de metadata.
          if (
            job.apiVersion !== 2 &&
            progress.status === "ok" &&
            typeof progress.count === "number" &&
            !tooLarge
          ) {
            const sizeCheck = checkTrackCount(progress.count, maxPlaylistTracks);
            if (!sizeCheck.ok) {
              tooLarge = {
                count: progress.count,
                limit: maxPlaylistTracks,
                detail: sizeCheck.detail,
              };
              currentController?.abort();
              killAllChildren("SIGTERM");
              // [#MEJORAS-5] Línea propia del runner: también va al
              // log del job (las del motor ya las loguea el motor).
              logger.error(sizeCheck.detail);
              jobStore.appendLine(id, `✖ ${sizeCheck.detail}`, "error");
            }
          }
          // [#MEJORAS-13] Camino B del tope de disco: con el conteo
          // real se repite el chequeo del camino A (preflight) antes
          // de descargar la primera pista. Si el disco no da, se
          // aborta el engine igual que con tooLarge.
          if (
            job.apiVersion !== 2 &&
            progress.status === "ok" &&
            typeof progress.count === "number" &&
            !tooLarge &&
            !diskFail
          ) {
            const diskCheck = checkDiskSpace({
              freeBytes: getFreeDiskBytes(jobDir, statfsFn),
              estimatedBytes: estimateJobBytes(progress.count),
              maxJobBytes: maxJobMb * MB_BYTES,
              minFreeBytes: minFreeDiskMb * MB_BYTES,
            });
            if (!diskCheck.ok) {
              diskFail = { code: diskCheck.code, detail: diskCheck.detail };
              currentController?.abort();
              killAllChildren("SIGTERM");
              // [#MEJORAS-5] Línea propia del runner: también va al
              // log del job.
              logger.error(diskCheck.detail);
              jobStore.appendLine(id, `✖ ${diskCheck.detail}`, "error");
            }
          }
          break;
        }
        case "line":
          jobStore.appendLine(id, event.text, event.level ?? "info");
          break;
        case "track":
          if (event.track) jobStore.upsertTrack(id, event.track);
          break;
        case "collection":
          if (event.collection) jobStore.setCollection(id, event.collection);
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

    // [#MEJORAS-16] Deadline global del job: al vencer se aborta el
    // engine y se matan sus hijos (como en el apagado). Es un tope de
    // seguridad contra un job atorado, no un fallo rápido: un job
    // legítimo grande tiene horas por delante (ver limits.js). El
    // timer no retiene el proceso (unref) y se limpia al terminar el
    // engine: a partir de ahí todo es síncrono y no puede dispararse.
    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      currentController?.abort();
      killAllChildren("SIGTERM");
      // [#MEJORAS-5] Línea propia del runner: también va al log del job.
      logger.error(
        `Tiempo máximo del job superado (${Math.round(jobTimeoutMs / 60000)} min).`,
      );
      jobStore.appendLine(
        id,
        `Tiempo máximo del job superado (${Math.round(jobTimeoutMs / 60000)} min).`,
        "error",
      );
    }, jobTimeoutMs);
    deadlineTimer.unref?.();

    let result = null;
    let thrown = null;
    try {
      if (job.searchTrack) {
        result = await engine({
          searchTrack: job.searchTrack,
          url: job.url,
          jobDir,
          onProgress: handleProgress,
          signal: currentController.signal,
          sharedCacheDir,
          maxTrackSearchMs,
          deezerEnrichTimeoutMs,
        });
      } else if (job.apiVersion === 2) {
        const defaults = operationDeps.fetchMetadata
          ? {}
          : defaultFetchMetadata({ sharedCacheDir, metadataFetchFn });
        result = await executeOperation({
          job: { ...job, _request: jobStore.peekRequest(id) ?? {} },
          jobDir,
          onProgress: handleProgress,
          signal: currentController.signal,
          maxPlaylistTracks,
          checkTrackCountFn: checkTrackCount,
          diskCheckFn: (trackCount) =>
            checkDiskSpace({
              freeBytes: getFreeDiskBytes(jobDir, statfsFn),
              estimatedBytes: estimateJobBytes(trackCount),
              maxJobBytes: maxJobMb * MB_BYTES,
              minFreeBytes: minFreeDiskMb * MB_BYTES,
            }),
          fetchMetadata: operationDeps.fetchMetadata ?? defaults.fetchMetadata,
          fetchCollectionName:
            operationDeps.fetchCollectionName ?? defaults.fetchCollectionName ?? null,
          fetchLyrics:
            operationDeps.fetchLyrics ??
            ((args) => defaultFetchLyrics({ ...args, jobDir, sharedCacheDir })),
          engine: (args) =>
            engine({
              ...args,
              sharedCacheDir,
              maxTrackSearchMs,
              deezerEnrichTimeoutMs,
              lyricsEnabled: jobStore.peekRequest(id)?.options?.lyrics !== false,
            }),
        });
      } else {
        result = await engine({
          url: job.url,
          jobDir,
          onProgress: handleProgress,
          signal: currentController.signal,
          sharedCacheDir,
          // [#MEJORAS-17] El engine real los inyecta en el config del
          // job; un engine inyectado en tests los ignora sin romperse.
          maxTrackSearchMs,
          deezerEnrichTimeoutMs,
        });
      }
    } catch (err) {
      thrown = err;
    }
    clearTimeout(deadlineTimer);

    // Reconciliación final contra el disco (last-run.json). El reporte
    // manda sobre el progreso parcial: si el engine escribió el
    // reporte, las pistas y el resumen salen de ahí.
    const current = jobStore.get(id);
    // API v2: la operación ya reconcilia sus tracks (plan + disco);
    // buildJobReport las pisaría con la forma clásica sin songId.
    const v2Result = job.apiVersion === 2 && result?.tracks ? result : null;
    const {
      tracks,
      summary,
      collection,
      metadataError: reportMetadataError,
      errorCode: reportErrorCode,
      errorDetail: reportErrorDetail,
    } = v2Result
      ? {
          tracks: v2Result.tracks,
          summary: v2Result.summary,
          collection: v2Result.collection,
          metadataError: null,
          errorCode: null,
          errorDetail: null,
        }
      : buildJobReport(jobDir, current?.tracks ?? []);
    if (tracks.length > 0) jobStore.replaceTracks(id, tracks);
    if (
      collection &&
      (!current?.collection ||
        current.collection.name === current.collection.spotifyId)
    ) {
      jobStore.setCollection(id, collection);
    }
    if (v2Result?.operation) jobStore.setOperation(id, v2Result.operation);

    // [#MEJORAS-8] La cancelación pedida por el usuario se consume
    // aquí (una sola vez): si el apagado del servidor también llegó,
    // manda `aborted` (se comprueba antes en la cadena).
    const wasCancelled = cancelledIds.delete(id);

    // [#MEJORAS-1] Nunca más error:null en un job failed: siempre hay
    // errorCode + errorDetail. La causa de metadata manda (evento SSE
    // o last-run.json); si no hay causa específica, JOB_FAILED.
    let status;
    let error = null;
    let errorCode = null;
    let errorDetail = null;
    if (aborted) {
      // Apagado limpio (systemctl restart, SIGTERM): el job NO muere,
      // vuelve a la cola persistente y el próximo arranque lo reanuda
      // solo, igual que tras un apagón (jobStore). Antes quedaba
      // 'error' terminal y había que pedirlo de nuevo a mano.
      status = "queued";
      error = null;
      errorCode = "SERVER_RESTARTED";
      errorDetail = "El servidor se reinició a mitad de la operación; quedó en cola y sigue sola.";
    } else if (wasCancelled) {
      // [#MEJORAS-8] Cancelación del usuario: manda sobre el timeout
      // y sobre lo que devuelva o lance el engine al abortar (puede
      // ser exitCode 0 o un error de aborto: el job no terminó, se
      // canceló). La cola se libera en el finally de pump, como
      // siempre; la copia a la biblioteca local sigue como en un
      // failed (lo ya descargado se aprovecha).
      status = "cancelled";
      error = "El job fue cancelado.";
      errorCode = "JOB_CANCELLED";
      errorDetail = error;
    } else if (timedOut) {
      // [#MEJORAS-16] El deadline manda sobre el resultado del
      // engine (que puede haber devuelto exitCode 0 al abortar): el
      // job no terminó a tiempo y la cola debe liberarse.
      status = "failed";
      error = `El job superó el tiempo máximo de ${Math.round(jobTimeoutMs / 60000)} minutos sin terminar.`;
      errorCode = "JOB_TIMEOUT";
      errorDetail = error;
    } else if (tooLarge) {
      // [#MEJORAS-4] Camino B: la metadata leyó más pistas que el
      // límite; el engine se abortó antes de descargar la primera.
      status = "failed";
      error = tooLarge.detail;
      errorCode = "PLAYLIST_TOO_LARGE";
      errorDetail = tooLarge.detail;
    } else if (diskFail) {
      // [#MEJORAS-13] Camino B: el disco no da para el job estimado
      // (tope por job o espacio libre); el engine se abortó antes de
      // descargar la primera pista.
      status = "failed";
      error = diskFail.detail;
      errorCode = diskFail.code;
      errorDetail = diskFail.detail;
    } else if (thrown) {
      status = "error";
      error = thrown?.message ?? String(thrown);
      const classified = thrown?.metadataError
        ? normalizeMetadataError(thrown.metadataError)
        : typeof thrown?.code === "string" && thrown.code
          ? { code: thrown.code, detail: error }
          : { code: "JOB_FAILED", detail: error };
      errorCode = classified.code;
      errorDetail = classified.detail;
    } else if (result?.exitCode === 0) {
      status = "done";
    } else if (job.apiVersion === 2 && v2Result) {
      // Parcial honesto: algo salió y algo falló (o todo lo
      // planeado falló). El detalle por pista va en tracks[].
      const failedCount = tracks.filter((t) => t.status === "failed").length;
      const okCount = tracks.filter(
        (t) => t.status === "ok" || t.status === "present",
      ).length;
      status = "failed";
      const botCheck = v2Result.operation?.youtubeBotCheck ?? null;
      // Parcial con algo entregado: OPERATION_PARTIAL manda y el
      // bot-check va en operation.reasonCode/tracks. Sin nada
      // entregado y bot-check explicándolo, el código específico
      // es el que el cliente necesita para esperar y reintentar.
      errorCode =
        okCount > 0
          ? "OPERATION_PARTIAL"
          : botCheck
            ? "YOUTUBE_EGRESS_LIMITED"
            : "OPERATION_FAILED";
      errorDetail = botCheck
        ? `${failedCount} pista(s) fallaron en la operación ${job.operation?.kind ?? ""}; ${botCheck.tracks} por bot-check de YouTube. ${botCheck.message}`.trim()
        : `${failedCount} pista(s) fallaron en la operación ${job.operation?.kind ?? ""}.`.trim();
      error = errorDetail;
    } else {
      status = "failed";
      const metaErr =
        lastMetadataError ??
        reportMetadataError ??
        (reportErrorCode
          ? { code: reportErrorCode, detail: reportErrorDetail }
          : null);
      if (metaErr) {
        const normalized = normalizeMetadataError(metaErr);
        errorCode = normalized.code;
        errorDetail = normalized.detail;
      } else if (reportErrorCode === "PLAYLIST_EMPTY" || result?.exitCode === 2) {
        // Solo exitCode 2 (metadata OK, 0 pistas) es playlist vacía:
        // un job sin pistas por otro motivo es JOB_FAILED, no vacía.
        errorCode = "PLAYLIST_EMPTY";
        errorDetail = "La playlist se leyó bien pero no trae pistas.";
      } else {
        errorCode = "JOB_FAILED";
        errorDetail = `El job terminó con código ${result?.exitCode ?? "?"} sin completar las pistas.`;
      }
      error = errorDetail;
    }
    const egressWait = v2Result?.operation?.youtubeBotCheck ?? summary?.youtubeBotCheck ?? null;
    const egressLimited = shouldWaitForEgress({ tracks, egressWait, thrown });
    const waitTrack = tracks
      .filter((t) => t.nextAttemptAt)
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0] ?? null;
    const retryAfterSec =
      egressWait?.retryAfterSec ?? thrown?.retryAfterSec ?? waitTrack?.retryAfterSec ?? null;
    let nextAttemptAt =
      egressWait?.nextAttemptAt ?? egressWait?.retryAt ??
      thrown?.nextAttemptAt ?? thrown?.retryAt ??
      waitTrack?.nextAttemptAt ?? null;
    if (egressLimited && !nextAttemptAt && retryAfterSec > 0) {
      nextAttemptAt = new Date(Date.now() + retryAfterSec * 1000).toISOString();
    }
    // Solo-egress-limited (o parcial explicado por egress) espera y
    // reanuda solo: nunca failed, sin tope de intentos que lo mate
    // en silencio. Cancelar un waiting_window sigue disponible.
    if (!aborted && !wasCancelled && !timedOut && !tooLarge && !diskFail && egressLimited && nextAttemptAt && status !== "done") {
      if (Date.parse(nextAttemptAt) <= Date.now()) {
        nextAttemptAt = new Date(Date.now() + 1000).toISOString();
      }
      status = "waiting_window"; error = null; errorCode = "YOUTUBE_EGRESS_LIMITED"; errorDetail = "YouTube está limitando las salidas disponibles; spo reintentará solo en la siguiente ventana.";
    }
    if (error) {
      logger.error(error);
      jobStore.appendLine(id, `✖ ${error}`, "error");
    }
    const waiting = status === "waiting_window";
    const requeued = status === "queued";
    jobStore.update(id, {
      status,
      finishedAt: waiting || requeued ? null : new Date().toISOString(),
      summary, error, errorCode, errorDetail,
      nextAttemptAt: waiting ? nextAttemptAt : null,
      egressId: egressWait?.egressId ?? waitTrack?.egressId ?? thrown?.egressId ?? tracks.find(t=>t.egressId)?.egressId ?? null,
      attempt: (job.attempt ?? 0) + (waiting || requeued ? 1 : 0),
    });
    if (waiting) scheduleWait(jobStore.get(id));

    // [#MEJORAS-19] Biblioteca local: solo cuando el job ya quedo
    // terminal y el servidor no se esta apagando. Un fallo de copia
    // no cambia el estado del job: solo se avisa en el log.
    if (!aborted && localLibraryDir) {
      const { copied, errors: copyErrors } = copyFinishedTracksToLocalLibrary({
        jobDir,
        tracks,
        localLibraryDir,
      });
      if (copied.length > 0) {
        // [#MEJORAS-5] Línea propia del runner: también va al log del job.
        logger.info(
          `Biblioteca local: ${copied.length} archivo(s) copiados a ${localLibraryDir}`,
        );
        jobStore.appendLine(
          id,
          `Biblioteca local: ${copied.length} archivo(s) copiados a ${localLibraryDir}`,
          "info",
        );
      }
      if (copyErrors.length > 0) {
        const first = copyErrors[0];
        const detail = `Biblioteca local: no se pudieron copiar ${copyErrors.length} archivo(s) (${first.file}: ${first.message})`;
        // [#MEJORAS-5] Línea propia del runner: también va al log del job.
        logger.warn(detail);
        jobStore.appendLine(id, detail, "warn");
        console.warn(`[runner] job ${id}: ${detail}`);
      }
    }

    // [#MEJORAS-5] Línea de cierre del job: marca el final del log
    // (prueba de que está completo) y resume el resultado.
    logger.info(
      `Job terminado: ${status}${summary ? ` (${summary.ok ?? 0}/${summary.total ?? 0} pistas)` : ""}`,
    );

    // [#MEJORAS-5] Flush del log compartido al terminar el job: la
    // cola del transporte pino ya no puede faltar en disco. El archivo
    // del job no lo necesita (escritura síncrona) y se cierra en el
    // finally de pump.
    await logger.flush();
  }

  for (const job of jobStore.list()) {
    if (job.status === "queued" && !queue.includes(job.id)) queue.push(job.id);
    if (["waiting_window","egress_limited"].includes(job.status)) scheduleWait(job);
  }
  queueMicrotask(pump);
  return {
    // Encola un job ya creado en el store. Devuelve su posición
    // (1 = se está procesando o es el siguiente).
    enqueue(jobId) {
      if (!queue.includes(jobId) && currentId !== jobId) queue.push(jobId);
      const pos = position(jobId);
      pump();
      return pos;
    },

    position,
    isBusy: () => processing,
    queueLength: () => queue.length,
    currentId: () => currentId,

    // Apagado: marca el flag para que el job en curso termine como
    // 'error', aborta el signal (el motor deja de crear trabajo y las
    // colas abortan las tareas en curso, [#FASE4-C2]) y mata los hijos
    // spotdl/yt-dlp que el motor tenga vivos (con escalado a SIGKILL
    // interno, [#FASE4-M20]).
    abortCurrent() {
      aborted = true;
      currentController?.abort();
      killAllChildren("SIGTERM");
    },

    // [#MEJORAS-8] Cancelar un job (POST /:id/cancel). Devuelve true
    // si la cancelación quedó aceptada, false si el job ya no está
    // en curso ni en cola (el router re-lee el estado y devuelve 409
    // si ya es terminal: el job pudo terminar entre la lectura del
    // router y esta llamada).
    // - En curso: misma vía que el timeout (signal + killAllChildren);
    //   processJob lo deja `cancelled` con JOB_CANCELLED al finalizar
    //   y la cola se libera en el finally de pump. La respuesta del
    //   endpoint NO espera a la finalización: la app sigue con GET
    //   /:id hasta ver el estado terminal.
    // - En cola (nunca arrancó): se saca de la cola y se finaliza en
    //   el acto, sin tocar el logger singleton (el job en curso —si lo
    //   hay— sigue escribiendo su propio log): la línea de cierre se
    //   escribe directa al archivo del job. Un job cancelado en cola
    //   nunca corrió: sus conteos reales son 0/0.
    // La carpeta del job y sus archivos nunca se borran: lo parcial
    // se descarga como en un job failed.
    cancel(jobId) {
      const job = jobStore.get(jobId);
      if (!job || isTerminal(job.status)) return false;
      if (jobId === currentId && ["running","downloading"].includes(job.status)) {
        cancelledIds.add(jobId);
        currentController?.abort();
        killAllChildren("SIGTERM");
        return true;
      }
      const idx = queue.indexOf(jobId);
      if ((idx !== -1 && job.status === "queued") || ["waiting_window","egress_limited"].includes(job.status)) {
        if(idx!==-1) queue.splice(idx, 1); clearTimeout(waitTimers.get(jobId)); waitTimers.delete(jobId);
        const jobDir = jobStore.dirFor(jobId);
        fs.mkdirSync(jobDir, { recursive: true });
        const { summary } =
          job.apiVersion === 2
            ? {
                summary: {
                  total: (job.tracks ?? []).length,
                  ok: 0,
                  failed: 0,
                  withLyrics: 0,
                  lyricsMissingByReason: { rateLimited: 0, notFound: 0, unknown: 0 },
                  official: 0,
                  reuploads: 0,
                  operation: summarizeOperation(job.tracks ?? []),
                },
              }
            : buildJobReport(jobDir, job.tracks ?? []);
        const now = new Date().toISOString();
        jobStore.appendLine(jobId, "✖ El job fue cancelado.", "error");
        jobStore.update(jobId, {
          status: "cancelled",
          finishedAt: now,
          summary,
          error: "El job fue cancelado.",
          errorCode: "JOB_CANCELLED",
          errorDetail: "El job fue cancelado.",
        });
        const line = (level, text) => `${now} [${level}] ${text}\n`;
        fs.appendFileSync(
          path.join(jobDir, "spotify-dl.log"),
          line("ERROR", "El job fue cancelado.") +
            line(
              "INFO",
              `Job terminado: cancelled (${summary.ok ?? 0}/${summary.total ?? 0} pistas)`,
            ),
        );
        return true;
      }
      return false;
    },
  };
}
