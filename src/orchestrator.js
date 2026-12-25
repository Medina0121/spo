// src/orchestrator.js
import path from "node:path";
import fs from "node:fs";
import { spawn, spawnSync } from "node:child_process";

import { checkProxyHealth } from "./utils/proxyHealth.js";
import { getConfig } from "./config.js";
import logger from "./logger.js";
import AppError from "./errors/AppError.js";
import { classifyMetadataError } from "./spotify/metadataErrors.js";
import ProcessFactory from "./utils/ProcessFactory.js";
import { resolvePythonExecutable } from "./utils/python.js";
import DownloadQueue from "./queue/DownloadQueue.js";
import SpotifyUrl from "./spotify/SpotifyUrl.js";
import SpotifyMetadata from "./spotify/SpotifyMetadata.js";
import SpotifyDownloader from "./spotify/SpotifyDownloader.js";
import DeezerDownloader from "./deezer/DeezerDownloader.js";
import YtDlpFallback, {
  trackMatchesFile,
  splitArtistTitle,
  scoreCandidate,
  candidateRejectionReason,
} from "./spotify/YtDlpFallback.js";
import LyricsFetcher, {
  validateLrc,
  inspectExistingLrcVersion,
} from "./utils/LyricsFetcher.js";
import KnownFailedUrls, {
  classifyYtDlpFailure,
} from "./utils/KnownFailedUrls.js";
import {
  listAudioFiles,
  cleanOrphanThumbnails,
  cleanOrphanPartFiles,
  renameWithRetry,
  sanitizeFileName,
  sanitizeCollectionName,
  ensureDir,
} from "./utils/files.js";
import { attachLyrics } from "./utils/lyrics.js";
import {
  generateWhisperLrc,
  resolveWhisperPaths,
} from "./lyrics/whisperAlign.js";
import MetaSyncHealth from "./utils/MetaSyncHealth.js";
// [#MEJORA-CACHE] Caché persistente entre runs.
import PersistentCache from "./utils/PersistentCache.js";
import { createSourceReputation } from "./utils/sourceReputation.js";
// [#NEW-LYRICS-PROVIDERS] Persistencia del proveedor de letras por archivo.
import LyricsProviderStore from "./utils/LyricsProviderStore.js";
// [#FASE0-SIN-LETRA] Cache negativo de letras concluyentes sin .lrc.
import LyricsMissingCache, {
  audioFingerprint,
} from "./utils/LyricsMissingCache.js";
// [#FIX-DEEZER-VERIFY] Verificación del reemplazo antes de borrar el original.
import { verifyReplacementFile } from "./deezer/verifyReplacement.js";
import { effectiveQuality } from "./deezer/scoring.js";
import { enrichTracksWithDeezer } from "./deezer/enrichMetadata.js";
import {
  buildQualityReport,
  formatQualityReport,
  writeQualityReport,
} from "./report/qualityReport.js";
import { probeAudioFile } from "./audit/libraryAudit.js";
import {
  YOUTUBE_BOT_CHECK,
  botCheckMessage,
  isYoutubeBotCheckFailure,
} from "./utils/youtubeBotCheck.js";
import { getMediaTools } from "./utils/mediaTools.js";
import {
  createIdentityIndex,
  findReusable,
  copyReusable,
  destinationHasTrack,
} from "./library/localReuse.js";

// [#FASE5-C5] Sin config global mutable: antes `let config =
// getConfig()` a nivel de módulo y run() lo reasignaba con el override,
// así que dos run() seguidos (o un test y el run siguiente) compartían
// y sobrescribían la config. Ahora cada run() recibe su config por
// parámetro (o la crea dentro, con getConfig()) y las fases la reciben
// también por parámetro. La instancia de Config es de solo lectura tras
// construirse, así que compartirla entre runs es seguro; lo que se
// eliminó fue la reasignación del global.

const EMPTY_STATS = () => ({ downloaded: [], skipped: [], failed: [] });

// [#FASE5-B9] Una sola numeración de fases: antes los comentarios decían
// "Fase 8 = reporte" mientras run() hacía limpieza en "Fase 8", recálculo
// en "Fase 9" y resumen en "Fase 10", y los emits SSE solo cubrían 7
// fases. Cada fase tiene id, nombre (SSE) y etiqueta; comentarios y
// emits usan esta tabla.
export const PHASES = Object.freeze({
  DOWNLOAD: { id: 1, name: "download", label: "Descarga principal" },
  PRELIM_SUMMARY: { id: 2, name: "prelim-summary", label: "Resumen preliminar" },
  URL_FALLBACK: { id: 3, name: "url-fallback", label: "Fallback por URL" },
  SEARCH_FALLBACK: { id: 4, name: "search-fallback", label: "Fallback por búsqueda" },
  DEEZER_UPGRADE: { id: 5, name: "deezer", label: "Upgrade de calidad con Deezer" },
  LYRICS: { id: 6, name: "lyrics", label: "Letras" },
  METADATA_SYNC: { id: 7, name: "metadata-sync", label: "Sync de metadatos" },
  CLEANUP: { id: 8, name: "cleanup", label: "Limpieza" },
  RECALC: { id: 9, name: "recalc", label: "Recálculo final" },
  REPORT: { id: 10, name: "report", label: "Resumen y reporte" },
});

// [#FASE5-A8] Una sola forma de correr trabajo en cola: antes cada fase
// repetía `new DownloadQueue(n, { signal })` + map + allSettled (6
// veces). El task recibe (item, signal, index); timeoutMs es opcional
// (sin él, la cola usa su default).
// [#MEJORAS-17] El timeout de la cola es el techo por pista del
// servidor: "Task timeout 600000ms" no le dice nada a nadie. Se
// traduce al mismo motivo que lanza el fallback
// (TRACK_SEARCH_TIMEOUT). Sin match, devuelve el motivo tal cual.
export function trackTimeoutReason(reason, name) {
  const m = /^Task timeout (\d+)ms$/.exec(String(reason ?? ""));
  if (!m) return reason;
  const ms = Number(m[1]);
  const label =
    ms >= 60_000
      ? `${Math.round(ms / 60_000)} min`
      : ms >= 1000
        ? `${Math.round(ms / 1000)} s`
        : `${ms} ms`;
  return `Techo de búsqueda por pista agotado (${label}): "${name}" no se descargó a tiempo`;
}

export async function runInQueue(items, { concurrency, signal, timeoutMs, task }) {
  const queue = new DownloadQueue(concurrency, { signal });
  const tasks = items.map((item, index) =>
    queue.add((s) => task(item, s, index), { timeoutMs }),
  );
  return Promise.allSettled(tasks);
}

// [#FASE5-A8] Artistas como array para el evento de pista y el
// reporte: antes cada sitio repetía el ternario artists/artist/[].
export function artistsOf(track) {
  if (track?.artists?.length) return track.artists;
  if (track?.artist) return [track.artist];
  return [];
}

// [#FASE5-A8] Un solo constructor del evento de pista para el SSE:
// antes cada fase armaba el objeto a mano (4 sitios con fallbacks
// distintos). La fuente real la registra el emit wrapper de run()
// (trackSources); aquí solo se construye el evento.
export const trackEvent = ({ title, artists, status, source = "unknown", lyrics = false, file = null, reason = null, reasonCode = null, retryAfterSec = null, coverUrl = null, progress = null }) => {
  return {
    type: "track",
    // [#SPLAY-PROGRESO] coverUrl (portada Spotify) y progress (% real
    // cuando se conoce: 0 en espera, 100 lista; null = indeterminado,
    // p. ej. descargando: yt-dlp corre con --no-progress y su stdout
    // se captura, no se streamea, asi que no hay % honesto por pista).
    track: { title, artists, status, source, lyrics, file, reason, reasonCode, retryAfterSec, coverUrl, progress },
  };
};

// [#FASE3-A7/M1] Meta completa de Spotify para re-etiquetado: antes
// solo viajaban album/date/track/cover; ISRC, albumartist, disco,
// género y compositor se perdían aunque el .spotdl sí los trae.
const metaFromTrack = (track) => {
  const genres = (track.genres ?? []).filter((g) => g && String(g).trim());
  return {
    artist: track.artist || track.artists?.join(", ") || "",
    artists: track.artists || (track.artist ? [track.artist] : []),
    title: track.name,
    duration: track.duration || null,
    album: track.album_name || null,
    date: track.date || null,
    trackNumber: track.track_number || null,
    coverUrl: track.cover_url || null,
    isrc: track.isrc || null,
    albumArtist: track.album_artist || null,
    discNumber: track.disc_number || null,
    discTotal: track.disc_count || null,
    trackTotal: track.tracks_count || null,
    genre: genres[0] || null,
    composer: track.composer || track.composers?.join(", ") || null,
  };
};

// [#MEJORAS-20-A2] Carpeta destino de una pista, relativa a la
// biblioteca ("." = raíz, track suelto). Una copia en OTRA carpeta
// no cuenta como presente: es la candidata a reutilizar.
const targetRelDirOf = (track, destination) =>
  path.relative(destination, collectionFolder(destination, track.list_name)) || ".";

// [#MEJORAS-23] Clave estable de pista para el vigía y el filtro
// onlySongIds: song_id de Spotify, o artista::título si la ruta de
// metadata no lo trae. Una sola definición para que estado,
// filtro y reporte hablen de la misma pista.
export const trackKeyOf = (track) =>
  track.song_id ||
  `${(track.artist || (track.artists || []).join(",")).toLowerCase()}::${(track.name || track.title || "").toLowerCase()}`;

export const trackFileInDestination = (track, relativeFiles, destination) => {
  const relDir = targetRelDirOf(track, destination);
  return (
    relativeFiles.find(
      (f) => (path.dirname(f) || ".") === relDir && trackMatchesFile(track, f),
    ) ?? null
  );
};

// [#MEJORAS-20-A2] Reutilización local antes de descargar: por
// song_id exacto del índice o legacy seguro (ver localReuse.js).
// Solo corre con reuseEnabled (biblioteca local; el runner del
// servidor lo apaga). Copia fallida = se descarga normal.
const reuseTracksPhase = async (
  tracks,
  { destination, index, probeFile, fingerprintCache, fingerprintFileFn, copyFileFn, reusedTracks, emit },
) => {
  if (!tracks.length) return;
  const existing = listAudioFiles(destination);
  for (const track of tracks) {
    const targetDir = collectionFolder(destination, track.list_name);
    if (destinationHasTrack(track, existing, targetRelDirOf(track, destination)))
      continue;
    const found = await findReusable(track, {
      libraryDir: destination,
      targetDir,
      index,
      probeFile,
      fingerprintCache,
      fingerprintFileFn,
    }).catch(() => ({ source: null, reason: "error" }));
    if (!found.source) continue;
    const copied = await copyReusable(track, found, {
      libraryDir: destination,
      targetDir,
      index,
      ...(copyFileFn ? { copyFileFn } : {}),
    }).catch(() => null);
    if (!copied) {
      logger.warn(
        `  ⚠️ No se pudo reutilizar "${trackDisplayName(track)}" desde ${found.source}; se descarga normal.`,
      );
      continue;
    }
    existing.push(copied.relative);
    reusedTracks.push({
      name: trackDisplayName(track),
      file: copied.relative,
      source: copied.source,
      via: copied.via,
    });
    logger.info(
      `  ♻️ Reutilizada desde biblioteca local: ${trackDisplayName(track)} ← ${copied.source} (${copied.via})`,
    );
    emit({
      type: "line",
      text: `Reutilizada desde biblioteca local: ${trackDisplayName(track)}`,
      level: "info",
    });
    emit(trackEvent({
      title: track.name,
      artists: artistsOf(track),
      status: "ok",
      source: "local-reuse",
      lyrics: fs.existsSync(copied.file.replace(/\.[^.]+$/, ".lrc")),
      file: path.basename(copied.file),
      coverUrl: track.cover_url ?? null,
      progress: 100,
    }));
  }
};

// [#FASE3-M10] "kept" en retag.py significa "se conservó la portada
// que traía el archivo": en el flujo de descarga esa portada solo
// puede ser la miniatura de YouTube que embebió yt-dlp. En el reporte
// se distingue de la portada de Spotify.
const recordCover = (coverMap, filePath, cover) => {
  if (!filePath || !cover) return;
  coverMap.set(
    path.basename(filePath),
    cover === "kept" ? "kept-youtube-thumbnail" : cover,
  );
};

// [#FASE3-A7] La letra llega DESPUÉS del re-etiquetado inicial (se
// descarga tras el audio), así que se incrusta con una segunda pasada
// de retag solo cuando hay letra. coverUrl: null para no re-descargar
// la portada: la primera pasada ya la embebió y retag la conserva.
const embedLyricsInTags = (filePath, track, lyricsResult, fallback) => {
  if (!lyricsResult?.path || !track || !filePath) return;
  let lyricsText = null;
  try {
    lyricsText = fs.readFileSync(lyricsResult.path, "utf8");
  } catch {
    return;
  }
  if (!lyricsText?.trim()) return;
  fallback.retagAudio(filePath, {
    ...metaFromTrack(track),
    coverUrl: null,
    lyrics: lyricsText,
    lyricsSynced: !lyricsResult.plain,
  });
};

// [#FIX-QUEUE-TIMEOUT] Timeout explícito para las tareas de la fase de
// descarga. Antes usábamos el default de DownloadQueue (20 min), pero
// `metadata.fetch` (spotdl save) tiene timeout interno de 30 min. Para
// playlists grandes (120+ pistas), spotdl save tarda >20 min con
// facilidad → DownloadQueue mataba la tarea antes de que metadata.fetch
// terminara → la excepción no llevaba metadataTracks ni source →
// allTracks=[] → todas las fases posteriores quedaban sin datos → 0
// pistas reportadas (aunque los archivos sigan en disco).
//
// Nuevo timeout: 45 min = 30 (metadata.fetch) + 10 (downloader) + 5 (buffer).
// Con `use_spotdl_download=false`, el downloader no corre, así que en la
// práctica el techo real es 30 min (el de metadata.fetch). Si spotdl save
// tarda >30 min, metadata.fetch hace su propio timeout y la tarea termina
// con metadataTracks=[] sin romper el resto del pipeline.
const DOWNLOAD_TASK_TIMEOUT_MS = 45 * 60_000;

// [#MEJORAS-17] Techo por pista del fallback por búsqueda en el CLI
// (50 min = el peor caso de hoy: 3 queries × (60 s de búsqueda +
// 3 intentos yt-dlp × 5 min)). En el servidor el techo es menor
// (10 min por defecto, server.max_track_search_ms) y llega aquí
// como trackTimeoutMs; la cola mata el proceso al vencerlo, así
// que el peor caso por pista es el techo, no techo + intento.
const SEARCH_FALLBACK_TIMEOUT_MS = 50 * 60_000;

// Probe de arranque de spotdl. Async a propósito: la versión
// spawnSync bloqueaba el event loop del servidor entero mientras
// Python importaba spotdl. En el Debian de Arturo importar tarda
// ~9 s en caliente y >10 s en frío (HDD viejo), así que el timeout
// duro de 10 s mataba jobs sanos: ahora es configurable
// (spotify.spotdl_probe_timeout_ms, default 30 s) y el éxito se
// cachea por proceso y ejecutable; el fallo no se cachea y el
// siguiente job reintenta.
const spotdlProbeOk = new Set();
export const __resetSpotdlProbeCacheForTests = () => spotdlProbeOk.clear();
export const ensureSpotdl = async (
  pythonExecutable,
  { timeoutMs = 30_000, spawnFn = spawn } = {},
) => {
  if (spotdlProbeOk.has(pythonExecutable)) return;
  const result = await new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(pythonExecutable, ["-m", "spotdl", "--version"], { stdio: "pipe" });
    } catch (error) {
      resolve({ error });
      return;
    }
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ya murió */ }
      done({ error: Object.assign(new Error("probe timeout"), { code: "ETIMEDOUT" }) });
    }, timeoutMs);
    child.on("error", (error) => done({ error }));
    child.on("close", (status) => done({ status }));
    child.stdout?.resume();
    child.stderr?.resume();
  });
  if (!result.error && result.status === 0) {
    spotdlProbeOk.add(pythonExecutable);
    return;
  }
  if (result.error?.code === "ETIMEDOUT") {
    throw new AppError(
      `spotdl tardó más de ${timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`} en responder. Revisa tu instalación de Python.`,
      "SPOTDL_TIMEOUT",
    );
  }
  throw new AppError(
    "SpotDL no está instalado o no responde. Instálalo con: pip install spotdl",
    "SPOTDL_NOT_FOUND",
  );
};

// El health-check TCP del proxy vive en src/utils/proxyHealth.js
// (lo comparte el servidor web, que lo usa al arrancar cada job).

function extractVideoId(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get("v") || u.pathname.split("/").pop() || url;
  } catch {
    return url;
  }
}

// [#FASE4-M7] Nombre canónico "Artistas - Título" para identificar
// una pista en logs y en el mapa de motivos de fallo. Antes, cada fase
// lo reconstruía a mano (y el orquestador registraba "?" cuando el
// resultado no traía el nombre).
export function trackDisplayName(track) {
  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  return `${artists} - ${track.name}`;
}

// ─────────────────────────────────────────────
// FASE 1: Descarga principal (spotdl + yt-dlp)
// ─────────────────────────────────────────────
async function downloadPhase(
  inputs,
  { downloader, metadata, refreshMetadata, destination, concurrency, onProgress, signal, config, reuseTracks = null, onlySongIds = null },
) {
  const emit = createProgressEmitter(onProgress);
  // [#NEW-SPOTDL-SKIP] Leemos el flag una sola vez por run. Si está en
  // false, saltamos por completo la invocación a spotdl download y
  // devolvemos stats vacíos. La fase 4 (fallback por búsqueda) verá
  // TODAS las pistas como "faltantes" y las resolverá vía yt-dlp.
  // Con onlySongIds, spotdl download bajaría la playlist entera
  // por source: se fuerza la vía por búsqueda pista a pista.
  const useSpotdl = !onlySongIds && config.get("spotify.use_spotdl_download", false);

  // [#FIX-URLS] `inputs` ya son SpotifyUrl validados en run()
  // (las inválidas se listaron y se ignoraron). La fuente es la URL
  // CANÓNICA (sin ?si=...): misma playlist, misma clave de caché.
  return runInQueue(inputs, {
    concurrency,
    signal,
    timeoutMs: DOWNLOAD_TASK_TIMEOUT_MS,
    task: async (spotify, signal) => {
      const source = spotify.canonical();

      // [#FIX-QUEUE-TIMEOUT] Pasamos timeout explícito por tarea para que
      // metadata.fetch (timeout interno 30 min) pueda terminar sin que el
      // DownloadQueue lo mate a los 20 min. Ver constante arriba.
      logger.info(`▶ Procesando ${spotify.type}`, {
        id: spotify.id,
        url: source,
      });
      emit({ type: "line", text: `▶ Procesando ${spotify.type}`, level: "info" });

      // Metadata ANTES del download (para tener la lista de pistas
      // aunque el download falle parcialmente). Esto sigue corriendo
      // incluso si saltamos spotdl download: la necesitamos para la
      // fase 4 y para el reporte final.
      let metadataTracks = [];
      let metadataOk = true;
      let metadataError = null;
      try {
        metadataTracks = await metadata.fetch(source, signal, {
        forceRefresh: refreshMetadata,
        // [#MEJORAS-1] El progreso de metadata (embed / página
        // Pathfinder / chunk spotdl) se reenvía tal cual por SSE.
        onProgress: (event) => emit(event),
      });
        logger.info(`  ${metadataTracks.length} pista(s) detectada(s).`);
        emit({ type: "line", text: `  ${metadataTracks.length} pista(s) detectada(s).`, level: "info" });
      } catch (err) {
        metadataOk = false;
        // [#MEJORAS-1] La causa estructurada viaja con el job en
        // vez de solo metadataOk:false: sin ella el job terminaba
        // en failed con error:null y nadie sabía por qué.
        metadataError = err?.metadataError ?? classifyMetadataError(err);
        logger.warn(`  No se pudieron leer metadatos: ${err.message}`);
        emit({ type: "metadata", step: "metadata", status: "failed", code: metadataError.code, detail: metadataError.detail });
        emit({ type: "line", text: `  No se pudieron leer metadatos: ${err.message}`, level: "warn" });
      }

      // [#PUBLICA-NOMBRE] Nombre real de la colección para la
      // subcarpeta (paso 3). Fuente 1: `list_name`, que spotdl save ya
      // trae en cada pista (verificado en spotdl/types/song.py).
      // Fuente 2: oEmbed de Spotify, solo si las pistas no lo traen.
      // Track suelto no lo necesita: queda plano en base.
      // fetchCollectionName nunca lanza (null si falla) y el typeof
      // cubre fakes viejos sin el método: un nombre ausente no bloquea
      // ninguna descarga.
      let collectionName = null;
      const named = metadataTracks.find(
        (t) => typeof t?.list_name === "string" && t.list_name.trim() !== "",
      );
      if (named) {
        collectionName = named.list_name.trim();
      } else if (
        !spotify.isSingle &&
        typeof metadata.fetchCollectionName === "function"
      ) {
        collectionName = await metadata.fetchCollectionName(source, signal);
      }
      if (collectionName) {
        logger.info(`  Colección: "${collectionName}" (${spotify.type}).`);
        emit({ type: "line", text: `  Colección: "${collectionName}" (${spotify.type}).`, level: "info" });
      }

      // [#PUBLICA-CARPETA] Subcarpeta por colección (paso 3) y relleno
      // de `list_name`: las fases de fallback derivan la carpeta de
      // cada pista de su propio list_name, así que cuando oEmbed dio
      // el nombre y las pistas no lo traen, se estampa aquí para que
      // todas las fases coincidan en la misma carpeta. Track suelto o
      // sin nombre → plano en base.
      if (collectionName) {
        for (const t of metadataTracks) {
          if (typeof t?.list_name !== "string" || t.list_name.trim() === "") {
            t.list_name = collectionName;
          }
        }
      }
      // [#MEJORAS-23] Vigía: solo las pistas pedidas entran al
      // pipeline (nuevas/faltantes/reintentos). El nombre de
      // colección ya se resolvió con la lista completa, así la
      // carpeta destino es la de la playlist. Sin esto, cada
      // reconciliación reprocesaría letras/quality de todo.
      if (onlySongIds) {
        metadataTracks = metadataTracks.filter((t) => onlySongIds.has(trackKeyOf(t)));
      }
      const runDestination = collectionFolder(destination, collectionName);
      if (runDestination !== destination) ensureDir(runDestination);

      // [#SPLAY-PROGRESO] Lista completa en espera + coleccion apenas
      // se conoce la metadata: la UI (S!Play/web) pinta todas las
      // pistas desde el inicio en vez de descubrirlas al terminar.
      // folder = nombre de subcarpeta real en disco (saneado), name =
      // nombre original de la playlist/album para mostrar.
      if (collectionName) {
        emit({
          type: "collection",
          collection: {
            name: collectionName,
            folder: sanitizeCollectionName(collectionName, "Sin nombre"),
            kind: spotify.type,
          },
        });
      }
      for (const t of metadataTracks) {
        emit(trackEvent({
          title: t.name,
          artists: artistsOf(t),
          status: "pending",
          coverUrl: t.cover_url ?? null,
          progress: 0,
        }));
      }

      // [#MEJORAS-20-A2] Antes de cualquier descarga: reutilizar la
      // misma grabación si ya vive en otra carpeta local.
      if (reuseTracks) await reuseTracks(metadataTracks, emit);

      // [#NEW-SPOTDL-SKIP] Camino rápido: no invocamos spotdl download.
      // Devolvemos la forma esperada por summarizeResults (source +
      // metadataTracks + stats) para no romper fases posteriores.
      if (!useSpotdl) {
        logger.info(
          "  ⏭ spotdl download deshabilitado " +
            "(spotify.use_spotdl_download=false). " +
            "Se resolverán todas las pistas vía fallback yt-dlp (búsqueda).",
        );
        emit({
          type: "line",
          text: "  ⏭ spotdl download deshabilitado (spotify.use_spotdl_download=false). Se resolverán todas las pistas vía fallback yt-dlp (búsqueda).",
          level: "info",
        });
        return {
          source,
          metadataTracks,
          metadataOk,
          metadataError,
          collectionName,
          stats: EMPTY_STATS(),
        };
      }

      // [#SPLAY-PROGRESO] spotdl descarga en bloque sin progreso por
      // pista: todas pasan a downloading (indeterminado) y el reporte
      // final las resuelve a ok/failed.
      for (const t of metadataTracks) {
        emit(trackEvent({
          title: t.name,
          artists: artistsOf(t),
          status: "downloading",
          coverUrl: t.cover_url ?? null,
          progress: null,
        }));
      }
      try {
        const result = await downloader.download(source, runDestination, signal);
        return { ...result, source, metadataTracks, metadataOk, metadataError, collectionName };
      } catch (err) {
        // [#FIX-CRITICAL] Antes, si downloader.download() lanzaba (timeout
        // de spotdl, crash, etc.), perdíamos metadataTracks y TODAS las
        // fases siguientes fallaban silenciosamente:
        //   - no había allTracks → fase 4 no recuperaba por búsqueda
        //   - recoveredFiles quedaba vacío → fase 7 no sincronizaba
        // Ahora adjuntamos metadataTracks al error para preservar el
        // pipeline. summarizeResults lo extrae de r.reason.
        err.metadataError = metadataError;
        err.metadataTracks = metadataTracks;
        err.metadataOk = metadataOk;
        err.source = source;
        err.collectionName = collectionName;
        throw err;
      }
    },
  });
}

// ─────────────────────────────────────────────
// [PHASES.PRELIM_SUMMARY] Resumen preliminar
// ─────────────────────────────────────────────
function summarizeResults(results) {
  let downloaded = 0;
  let skipped = 0;
  const perJob = [];
  const allFailedUrls = [];

  for (const r of results) {
    let stats,
      source = null,
      metadataTracks = [],
      collectionName = null;

    let metadataOk = true;
    let metadataError = null;
    if (r.status === "fulfilled") {
      stats = r.value.stats ?? EMPTY_STATS();
      source = r.value.source ?? null;
      metadataTracks = r.value.metadataTracks ?? [];
      metadataOk = r.value.metadataOk ?? true;
      metadataError = r.value.metadataError ?? null;
      collectionName = r.value.collectionName ?? null;
    } else {
      stats = r.reason?.stats ?? EMPTY_STATS();
      // [#FIX-CRITICAL] Recuperar source y metadataTracks del error
      // que ahora adjuntamos en downloadPhase. Sin esto, un timeout de
      // spotdl dejaba allTracks=[] → fases 3, 4, 5, 7 sin hacer nada.
      source = r.reason?.source ?? r.reason?.url ?? null;
      metadataTracks = r.reason?.metadataTracks ?? [];
      metadataOk = r.reason?.metadataOk ?? true;
      metadataError = r.reason?.metadataError ?? null;
      collectionName = r.reason?.collectionName ?? null;
      logger.error(`✖ ${r.reason?.message ?? r.reason}`);
    }

    if (stats.failedUrls?.length) allFailedUrls.push(...stats.failedUrls);
    downloaded += stats.downloaded.length;
    skipped += stats.skipped.length;

    // [#PUBLICA-CARPETA] El nombre resuelto viaja al reporte: sin esto
    // perJob.collectionName quedaba en null aunque el log mostrara
    // `Colección: "In"` (bug visto en el run 2026-11-28).
    perJob.push({ status: r.status, source, stats, metadataTracks, metadataOk, metadataError, collectionName });
  }

  const seenKeys = new Set();
  const allTracks = [];
  for (const job of perJob) {
    for (const t of job.metadataTracks ?? []) {
      const key = `${t.song_id || `${(t.artist || (t.artists || []).join(",")).toLowerCase()}::${(t.name || "").toLowerCase()}`}::${t.list_name || ""}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      allTracks.push(t);
    }
  }

  return { downloaded, skipped, perJob, allFailedUrls, allTracks };
}

// ─────────────────────────────────────────────
// [#FASE5-A8] Renombrado canónico ÚNICO. Antes había dos: renameForUrlFallback
// (con .lrc) y un rename inline en searchFallbackPhase (sin .lrc, con
// comportamiento distinto). El núcleo vive en renameFileTo (pista
// conocida); renameToCanonical busca la pista por nombre de archivo
// (fallback por URL) y delega en él.
// ─────────────────────────────────────────────
export async function renameFileTo(file, track, destination) {
  if (!file || !track || !fs.existsSync(file)) return file;

  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  const expectedBase = sanitizeFileName(`${artists} - ${track.name}`);
  const ext = path.extname(file);
  const expectedPath = path.join(destination, expectedBase + ext);

  if (path.basename(file) === expectedBase + ext) return file;
  if (fs.existsSync(expectedPath)) return file;

  try {
    await renameWithRetry(file, expectedPath);

    const oldLrc = file.replace(/\.[^.]+$/, ".lrc");
    const newLrc = expectedPath.replace(/\.[^.]+$/, ".lrc");
    if (fs.existsSync(oldLrc) && !fs.existsSync(newLrc)) {
      try {
        await renameWithRetry(oldLrc, newLrc);
      } catch {
        /* el .lrc se regenera luego si hace falta */
      }
    }

    logger.info(`  📁 Renombrado → ${expectedBase}${ext}`);
    return expectedPath;
  } catch (err) {
    logger.warn(`  ⚠️ No se pudo renombrar: ${err.message}`);
    return file;
  }
}

export async function renameToCanonical(file, allTracks, destination) {
  if (!file || !fs.existsSync(file)) return { file, track: null };

  const filename = path.basename(file);
  const match = allTracks.find((t) => trackMatchesFile(t, filename));
  if (!match) return { file, track: null };

  const renamed = await renameFileTo(file, match, destination);
  return { file: renamed, track: match };
}

// ─────────────────────────────────────────────
// [#PUBLICA-CARPETA] Subcarpetas por colección (paso 3).
// La carpeta de una pista sale de su propio `list_name` (spotdl save
// ya lo trae; downloadPhase lo rellena con el nombre oEmbed cuando las
// pistas no lo traen). Track suelto o sin nombre → plano en base, como
// antes. Los .lrc van junto a su audio (destination = dirname del
// archivo), y las claves de lyricsMap son rutas relativas a base
// ("Comunes/Artista - Título.opus") para que dos playlists con la
// misma canción no colisionen.
// ─────────────────────────────────────────────
const collectionFolder = (base, name) => {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) return base;
  return path.join(base, sanitizeCollectionName(trimmed, "Sin nombre"));
};

// Mueve un archivo (y su .lrc hermano, si existe) a la subcarpeta de
// su colección. No-op si no hay nombre, si ya está ahí o si el destino
// existe (no pisa). Devuelve la ruta final.
const moveIntoCollectionFolder = (file, track, base) => {
  if (!file || !track) return file;
  const folder = collectionFolder(base, track.list_name);
  if (folder === base) return file;
  ensureDir(folder);
  const target = path.join(folder, path.basename(file));
  if (path.resolve(target) === path.resolve(file)) return file;
  if (fs.existsSync(target)) return file;
  try {
    fs.renameSync(file, target);
    const oldLrc = file.replace(/\.[^.]+$/, ".lrc");
    const newLrc = target.replace(/\.[^.]+$/, ".lrc");
    if (fs.existsSync(oldLrc) && !fs.existsSync(newLrc)) {
      try {
        fs.renameSync(oldLrc, newLrc);
      } catch {
        /* el .lrc se regenera luego si hace falta */
      }
    }
    return target;
  } catch {
    return file;
  }
};

// ─────────────────────────────────────────────
// FASE 3: Fallback por URL (con blacklist manual + auto)
// ─────────────────────────────────────────────
async function urlFallbackPhase(
  allFailedUrls,
  {
    fallback,
    destination,
    allTracks,
    lyricsFetcher,
    recoveredFiles,
    lyricsMap,
    coverMap,
    plainLyricsMap,
    knownFailedUrls,
    onProgress,
    signal,
    config,
  },
) {
  const emit = createProgressEmitter(onProgress);
  let recovered = 0;
  const stillFailedUrls = [];
  const skippedByBlacklist = [];
  const autoBlacklisted = [];

  if (allFailedUrls.length === 0) {
    return {
      recovered,
      stillFailedUrls,
      skippedByBlacklist,
      autoBlacklisted,
    };
  }

  const configBlacklist = new Set(
    config
      .get("spotify.known_unavailable_urls", [])
      .map((u) => extractVideoId(u)),
  );

  const toRetry = [];
  for (const entry of allFailedUrls) {
    const url = typeof entry === "string" ? entry : entry.url;
    const videoId = extractVideoId(url);
    if (configBlacklist.has(videoId)) {
      skippedByBlacklist.push(url);
    } else if (knownFailedUrls.has(videoId)) {
      skippedByBlacklist.push(url);
    } else {
      toRetry.push(entry);
    }
  }

  if (skippedByBlacklist.length > 0) {
    logger.info(
      `⏭ Saltando ${skippedByBlacklist.length} URL(s) en blacklist (manual + auto-aprendida)`,
    );
    for (const u of skippedByBlacklist) logger.info(`  - ${u}`);
  }

  if (toRetry.length === 0) {
    return {
      recovered,
      stillFailedUrls,
      skippedByBlacklist,
      autoBlacklisted,
    };
  }

  logger.info(
    `↻ Reintentando ${toRetry.length} URL(s) con yt-dlp (concurrencia ${fallback.youtubeConcurrency?.() ?? 2})...`,
  );
  emit({ type: "line", text: `↻ Reintentando ${toRetry.length} URL(s) con yt-dlp (concurrencia ${fallback.youtubeConcurrency?.() ?? 2})...`, level: "info" });

  const retryResults = await runInQueue(toRetry, {
    concurrency: fallback.youtubeConcurrency?.() ?? 2,
    signal,
    // [#FIX-QUEUE-TIMEOUT] Timeout explícito: 1 descarga yt-dlp son
    // hasta 3 intentos × 5 min. Antes usaba el default de 20 min
    // sin cancelar el trabajo real.
    timeoutMs: 20 * 60_000,
    task: async (entry, signal) => {
        const { url } = typeof entry === "string" ? { url: entry } : entry;
        // [#FASE2-A3] Scoring previo: antes se descargaba la URL a
        // ciegas. Ahora se sondea (yt-dlp --dump-json) y el candidato
        // se puntúa contra TODAS las pistas de la playlist —
        // allFailedUrls son solo strings sin asociación a track —; si
        // no coincide con ninguna, se rechaza sin descargar (reason
        // "no-match": va a stillFailedUrls y a auto-blacklist con TTL
        // 30 días, como cualquier fallo de esta fase). Si el sondeo
        // falla (red/yt-dlp), fail-open: se descarga como antes.
        let probed = null;
        try {
          probed = await fallback.probeUrl(url, signal);
        } catch (err) {
          // Bot-check en probe NO es fail-open: descargar sería
          // pegarle otra vez al muro. Queda para reintentar luego,
          // sin blacklist (la URL no es irreparable).
          if (isYoutubeBotCheckFailure(err)) {
            return {
              url,
              ok: false,
              error: err.message,
              reason: null,
              reasonCode: YOUTUBE_BOT_CHECK,
              retryAfterSec: err.retryAfterSec ?? null,
            };
          }
          logger.debug(
            `  ℹ️ No se pudo sondear ${url} (${err.message}); se descarga como antes`,
          );
        }
        // [#MEJORAS-26/#SABR-ALTERNO] SABR predicho en probe NO se
        // descarta: SABR depende de cliente/red y el rescate con
        // tv_embedded/default está probado (PR #16). Se intenta
        // solo con clientes alternos; reputación registra el
        // resultado real (éxito si rescata, SABR si también fallan).
        if (probed) {
          const matchesAny = allTracks.some((t) => {
            const meta = {
              artist: t.artist,
              artists: t.artists,
              title: t.name,
              duration: t.duration,
            };
            const s = scoreCandidate(probed, meta);
            return candidateRejectionReason(probed, meta, s) === null;
          });
          if (!matchesAny) {
            return {
              url,
              ok: false,
              error: `URL rechazada por scoring previo: "${probed.title}" no coincide con ninguna pista de la playlist`,
              reason: "no-match",
            };
          }
        }
        try {
          const result = await fallback.download(url, destination, signal, {
            sabrPredicted: probed?.sabrOnly === true,
          });
          if (probed) {
            const kbps = result?.verification?.bitrateKbps;
            fallback.recordSourceOutcome?.(probed, "success", {
              poorQuality: typeof kbps === "number" && kbps < 128,
            });
          }
          return { url, ok: true, file: result.file };
        } catch (err) {
          const botCheck = isYoutubeBotCheckFailure(err);
          const reason = botCheck
            ? null
            : classifyYtDlpFailure(err.tail || err.message || "");
          // [#MEJORAS-26] recordSourceFailure clasifica: bot-check,
          // rate-limit y abort no castigan al canal.
          if (probed) fallback.recordSourceFailure?.(probed, err);
          return {
            url,
            ok: false,
            error: err.message,
            reason,
            reasonCode: botCheck ? YOUTUBE_BOT_CHECK : null,
            retryAfterSec: err.retryAfterSec ?? null,
          };
        }
    },
  });
  // [#FASE4-M7] Iterar con índice: si la tarea fue rechazada,
  // r.value no existe y antes se registraba "?" como URL fallida.
  // Ahora se usa la entrada original (toRetry[i]) como identidad.
  for (let i = 0; i < retryResults.length; i++) {
    const r = retryResults[i];
    if (r.status === "fulfilled" && r.value.ok) {
      recovered++;
      logger.info(`  ✔ Recuperada por URL: ${r.value.url}`);
      emit({ type: "line", text: `  ✔ Recuperada por URL: ${r.value.url}`, level: "info" });

      if (r.value.file && fs.existsSync(r.value.file)) {
        const { file: renamedFile, track: matchedTrack } =
          await renameToCanonical(r.value.file, allTracks, destination);
        // [#PUBLICA-CARPETA] La URL no trae pista asociada: se descarga
        // en base y se mueve a su subcarpeta una vez identificada.
        const finalFile = moveIntoCollectionFolder(
          renamedFile,
          matchedTrack,
          destination,
        );
        recoveredFiles.add(finalFile);
        // [#FIX2-METADATA] El fallback por URL descarga sin meta
        // (nombre y tags del video). Si se identificó la pista de
        // Spotify, re-etiquetar con sus datos.
        if (matchedTrack) {
          const retagResult = fallback.retagAudio(
            finalFile,
            metaFromTrack(matchedTrack),
          );
          recordCover(coverMap, finalFile, retagResult?.cover);
        }

        const attachResult = await attachLyrics({
          filePath: finalFile,
          tracks: allTracks,
          trackMatchesFile,
          lyricsFetcher,
          // [#PUBLICA-CARPETA] .lrc junto al audio (subcarpeta).
          destination: path.dirname(finalFile),
          splitArtistTitle,
        });
        if (attachResult?.provider) {
          if (attachResult.plain) {
            plainLyricsMap.set(path.relative(destination, finalFile), attachResult.provider);
          } else {
            lyricsMap.set(path.relative(destination, finalFile), attachResult.provider);
          }
          embedLyricsInTags(finalFile, matchedTrack, attachResult, fallback);
        }
        if (matchedTrack) {
          emit(trackEvent({
            title: matchedTrack.name,
            artists: artistsOf(matchedTrack),
            status: "ok",
            lyrics: Boolean(attachResult?.provider),
            file: path.basename(finalFile),
            coverUrl: matchedTrack.cover_url ?? null,
            progress: 100,
          }));
        }
      }
    } else {
      const url =
        r.value?.url ??
        (typeof toRetry[i] === "string" ? toRetry[i] : toRetry[i]?.url) ??
        "?";
      stillFailedUrls.push(url);
      logger.error(`  ✖ No recuperada por URL: ${url}`);
      emit({ type: "line", text: `  ✖ No recuperada por URL: ${url}`, level: "error" });

      if (r.value?.reason) {
        const videoId = extractVideoId(url);
        if (knownFailedUrls.add(videoId, r.value.reason)) {
          autoBlacklisted.push({ url, reason: r.value.reason });
          logger.warn(
            `  🚫 Añadida a blacklist auto: ${videoId} (${r.value.reason})`,
          );
        }
      }
    }
  }

  return { recovered, stillFailedUrls, skippedByBlacklist, autoBlacklisted };
}

// ─────────────────────────────────────────────
// [PHASES.SEARCH_FALLBACK] Fallback por búsqueda
// ─────────────────────────────────────────────
async function searchFallbackPhase(
  missingTracks,
  { fallback, destination, lyricsFetcher, lyricsMissingCache, recoveredFiles, lyricsMap, coverMap, plainLyricsMap, lyricsMissingReasons = null, onProgress, signal, trackTimeoutMs = SEARCH_FALLBACK_TIMEOUT_MS },
) {
  const emit = createProgressEmitter(onProgress);
  let recoveredBySearch = 0;
  const stillNotFoundTracks = [];
  // [#FASE5-M7] El mapa se declara ANTES del early return: antes vivía
  // después del allSettled y el return temprano lo referenciaba en TDZ
  // (ReferenceError) cuando no había pistas faltantes (p. ej. re-correr
  // una playlist ya descargada). Bug latente de Fase 4, nunca disparado
  // en vivo porque siempre había pistas faltantes.
  const notFoundReasons = new Map();
  // Código estable + espera por pista (YOUTUBE_BOT_CHECK): el texto
  // solo no basta para que API/SSE/reporte decidan sin parsear.
  const notFoundReasonCodes = new Map();

  if (missingTracks.length === 0) {
    return {
      recoveredBySearch,
      stillNotFoundTracks,
      notFoundReasons,
      notFoundReasonCodes,
    };
  }

  // [#MEJORAS-17] El techo por pista queda visible en el log del job.
  const trackTimeoutLabel =
    trackTimeoutMs >= 60_000
      ? `${Math.round(trackTimeoutMs / 60_000)} min`
      : trackTimeoutMs >= 1000
        ? `${Math.round(trackTimeoutMs / 1000)} s`
        : `${trackTimeoutMs} ms`;
  logger.info(
    `🔍 Buscando ${missingTracks.length} pista(s) faltante(s) en YouTube... (techo por pista: ${trackTimeoutLabel})`,
  );
  emit({ type: "line", text: `🔍 Buscando ${missingTracks.length} pista(s) faltante(s) en YouTube... (techo por pista: ${trackTimeoutLabel})`, level: "info" });

  const searchResults = await runInQueue(missingTracks, {
    // Con proxy WARP: de una en una (ver YtDlpFallback).
    concurrency: fallback.youtubeConcurrency?.() ?? 2,
    signal,
    // [#FIX-QUEUE-TIMEOUT] Timeout explícito de 50 min en el CLI:
    // una búsqueda puede tardar hasta ~48 min (3 queries ×
    // (búsqueda 60s + 3 intentos yt-dlp × 5 min)). Antes usaba el
    // default de 20 min y el orquestador registraba "?" como pista
    // no encontrada mientras el proceso fantasma seguía descargando.
    // [#MEJORAS-17] En el servidor el techo es trackTimeoutMs
    // (10 min por defecto): la cola aborta la señal y el hijo
    // yt-dlp muere de verdad, no solo se libera el slot.
    timeoutMs: trackTimeoutMs,
    task: async (track, signal) => {
      const artists = track.artists?.length
        ? track.artists.join(", ")
        : track.artist || "Unknown";
      const fullName = `${artists} - ${track.name}`;

      // [#SPLAY-PROGRESO] La pista entra a descarga de verdad (la cola
      // ya la tomo): pending -> downloading. Sin %: ver trackEvent.
      emit(trackEvent({
        title: track.name,
        artists: artistsOf(track),
        status: "downloading",
        coverUrl: track.cover_url ?? null,
        progress: null,
      }));

      try {
        // [#FIX-MULTIARTIST] Pasamos también el array completo de artists
        // a `meta`. El #buildArgs de YtDlpFallback lo usa para construir
        // el nombre de archivo final (matching el canónico que usa esta
        // misma fase para renombrar). Antes, sólo se pasaba `artist`
        // (primer artista) → tracks multi-artista nacían con nombre
        // corto y requerían rename posterior, generando thumbnails
        // huérfanos y ruido en el log. Con `artists` presente, el
        // archivo nace directamente como "A, B, C - Title.ext".
        // [#FIX2-METADATA] Meta completa de Spotify: viaja hasta el
        // re-etiquetado (YtDlpFallback#runOnce).
        // [#PUBLICA-CARPETA] Cada pista se descarga directo en la
        // subcarpeta de su colección (o en base si no tiene nombre).
        const trackFolder = collectionFolder(destination, track.list_name);
        if (trackFolder !== destination) ensureDir(trackFolder);
        const result = await fallback.searchAndDownload(
          fullName,
          trackFolder,
          metaFromTrack(track),
          signal,
        );

        if (result.file && fs.existsSync(result.file)) {
          result.file = await renameFileTo(result.file, track, trackFolder);
          recoveredFiles.add(result.file);
        }
        // [#WEB-PROGRESS] La autoridad del elegido viaja al evento de
        // pista: sin ella, sourceFromAuthority(undefined) = "unknown"
        // aunque el video fuera del canal oficial.
        return { fullName, ok: true, track, file: result.file, authority: result.authority, cover: result.cover ?? null };
      } catch (err) {
        return {
          fullName,
          ok: false,
          track,
          error: err.message,
          reasonCode: isYoutubeBotCheckFailure(err)
            ? YOUTUBE_BOT_CHECK
            : (err?.reasonCode ?? err?.code ?? null),
          retryAfterSec: err?.retryAfterSec ?? null,
        };
      }
    },
  });
  // [#FASE4-M7] Se itera con índice: si la tarea fue rechazada,
  // r.value no existe y antes se registraba "?" como pista.
  for (let i = 0; i < searchResults.length; i++) {
    const r = searchResults[i];
    if (r.status === "fulfilled" && r.value.ok) {
      recoveredBySearch++;
      logger.info(`  ✔ Encontrada y descargada: ${r.value.fullName}`);
      emit({ type: "line", text: `  ✔ Encontrada y descargada: ${r.value.fullName}`, level: "info" });
      const { artist, title } = splitArtistTitle(r.value.fullName);
      let lyricsOk = false;
      if (artist && title) {
        const base = path.basename(
          r.value.file ?? `${artist} - ${title}`,
          path.extname(r.value.file ?? ""),
        );
        recordCover(coverMap, r.value.file, r.value.cover);
        const attachResult = await lyricsFetcher
          .saveLrc(
            artist,
            title,
            // [#PUBLICA-CARPETA] .lrc junto al audio (subcarpeta).
            r.value.file ? path.dirname(r.value.file) : destination,
            base,
            { duration: r.value.track?.duration, album: r.value.track?.album_name ?? null, artists: r.value.track?.artists ?? null },
          )
          .catch(() => ({ provider: null, path: null }));
        // [#FASE0-SIN-LETRA] Si la busqueda concluyo sin .lrc, que
        // lyricsPhase no la repita en esta misma corrida.
        recordLyricsMissing(
          lyricsMissingCache,
          destination,
          r.value.file,
          attachResult,
        );
        // [#MEJORAS-18] El motivo de esta pista: lyricsPhase la
        // salta por el caché de sin-letra, así que si no se guarda
        // aquí, el resumen la contaría como motivo desconocido.
        if (!attachResult?.provider && r.value.file && lyricsMissingReasons) {
          lyricsMissingReasons.set(
            path.relative(destination, r.value.file),
            attachResult?.noLyricsReason ?? "unknown",
          );
        }
        if (attachResult?.provider && r.value.file) {
          if (attachResult.plain) {
            plainLyricsMap.set(path.relative(destination, r.value.file), attachResult.provider);
          } else {
            lyricsMap.set(path.relative(destination, r.value.file), attachResult.provider);
          }
          embedLyricsInTags(r.value.file, r.value.track, attachResult, fallback);
          lyricsOk = true;
        }
      }
      const st = r.value.track ?? null;
      emit(trackEvent({
        title: st?.name ?? title ?? r.value.fullName,
        artists: st?.artists?.length
          ? st.artists
          : st?.artist
            ? [st.artist]
            : artist
              ? [artist]
              : [],
        status: "ok",
        source: sourceFromAuthority(r.value.authority),
        lyrics: lyricsOk,
        file: r.value.file ? path.basename(r.value.file) : null,
        coverUrl: st?.cover_url ?? null,
        progress: 100,
      }));
    } else {
      const name = r.value?.fullName ?? trackDisplayName(missingTracks[i]);
      stillNotFoundTracks.push(name);
      logger.error(`  ✖ Aún no encontrada: ${name}`);
      emit({ type: "line", text: `  ✖ Aún no encontrada: ${name}`, level: "error" });
      const ft = r.value?.track ?? null;
      const reason =
        r.status === "rejected"
          ? String(r.reason?.message ?? r.reason ?? "").split("\n")[0]
          : String(r.value?.error ?? "").split("\n")[0];
      const displayReason =
        r.status === "rejected" ? trackTimeoutReason(reason, name) : reason;
      const reasonCode =
        r.value?.reasonCode ??
        (isYoutubeBotCheckFailure(r.reason) ? YOUTUBE_BOT_CHECK : null);
      const retryAfterSec =
        r.value?.retryAfterSec ?? r.reason?.retryAfterSec ?? null;
      notFoundReasons.set(name, displayReason || "sin match aceptable");
      if (reasonCode) {
        notFoundReasonCodes.set(name, { reasonCode, retryAfterSec });
      }
      emit(trackEvent({
        title: ft?.name ?? name,
        artists: artistsOf(ft),
        status: "failed",
        lyrics: false,
        file: null,
        reason: displayReason || "sin match aceptable",
        reasonCode,
        retryAfterSec,
        coverUrl: ft?.cover_url ?? null,
        progress: null,
      }));
    }
  }

  return {
    recoveredBySearch,
    stillNotFoundTracks,
    notFoundReasons,
    notFoundReasonCodes,
  };
}

// ─────────────────────────────────────────────
// [PHASES.DEEZER_UPGRADE] Upgrade a Deezer
// ─────────────────────────────────────────────
async function deezerUpgradePhase(
  allTracks,
  { deezerDownloader, destination, lyricsMap, signal, config },
) {
  if (!config.get("deezer.enabled", false)) {
    logger.debug("  ⏭ Deezer deshabilitado, saltando upgrade.");
    return { upgraded: 0, skipped: 0, failed: 0, aborted: false };
  }

  // [#FIX-DEEZER-FREE] Calidad efectiva: FLAC (9) exige HiFi de
  // pago, así que nunca es la ruta. Ver src/deezer/scoring.js.
  const quality = effectiveQuality(config.get("deezer.quality", 3));
  const qualityName =
    { 1: "MP3_128", 3: "MP3_320", 9: "FLAC" }[quality] ?? quality;
  logger.info(`🎧 Upgrade de calidad con Deezer (${qualityName})...`);

  const audioFilesSnapshot = listAudioFiles(destination);

  let aborted = false;
  let upgraded = 0;
  let skipped = 0;
  let failed = 0;

  const results = await runInQueue(allTracks, {
    concurrency: 2,
    signal,
    task: async (track) => {
      if (aborted) return { kind: "aborted" };

      const artists = track.artists?.length
        ? track.artists.join(", ")
        : track.artist || "Unknown";
      const title = track.name;

      const existingFile = audioFilesSnapshot.find((f) =>
        trackMatchesFile(track, f),
      );
      if (!existingFile) return { kind: "no-base" };

      const existingPath = path.join(destination, existingFile);
      const baseName = path.basename(existingPath, path.extname(existingPath));

      try {
        const result = await deezerDownloader.searchAndDownload(
          artists,
          title,
          // [#PUBLICA-CARPETA] El reemplazo va en la misma carpeta
          // del archivo original (subcarpeta de la colección).
          path.dirname(existingPath),
          { overwrite: true, duration: track.duration ?? null },
        );

        if (!result?.success || !result?.file) {
          return { kind: "skip" };
        }
        if (!fs.existsSync(result.file)) {
          logger.warn(
            `  ⚠️ Deezer reportó éxito pero no hay archivo en disco: ${result.file}. Conservando original.`,
          );
          return { kind: "fail" };
        }

        // [#FIX-DEEZER-VERIFY] NO borrar el original hasta verificar
        // que el reemplazo es audio válido y no un downgrade. Antes
        // bastaba con que el archivo existiera: un FLAC mal etiquetado
        // como .mp3 o un MP3_128 (peor que el opus original) podían
        // destruir la pista buena. Si no pasa, se borra el reemplazo
        // y se conserva el original.
        const check = verifyReplacementFile(
          result.file,
          existingPath,
          quality,
          track.duration ?? null,
        );
        if (!check.ok) {
          logger.warn(
            `  ⚠️ Deezer: reemplazo inválido para "${artists} - ${title}": ${check.reason}. Conservando original.`,
          );
          try {
            fs.rmSync(result.file, { force: true });
          } catch {
            /* ignorar */
          }
          return { kind: "fail" };
        }

        if (
          path.resolve(result.file) !== path.resolve(existingPath) &&
          fs.existsSync(existingPath)
        ) {
          fs.rmSync(existingPath, { force: true });
          logger.info(
            `  🗑️  Reemplazado ${path.basename(existingPath)} por versión Deezer`,
          );
        }

        const oldLrc = path.join(path.dirname(existingPath), `${baseName}.lrc`);
        if (fs.existsSync(oldLrc)) {
          // [#PUBLICA-CARPETA] Clave relativa a base, como el resto del mapa.
          lyricsMap.set(path.relative(destination, result.file), "deezer");
        }

        return { kind: "ok" };
      } catch (err) {
        if (err.noRetry || err.code === "DEEZER_WRONG_LICENSE") {
          aborted = true;
          logger.warn(
            `⚠️ Deezer abortado: ${err.message}. Saltando resto del upgrade.`,
          );
          return { kind: "aborted" };
        }
        logger.debug(
          `  ⚠️ Deezer no pudo mejorar "${artists} - ${title}": ${err.message}`,
        );
        return { kind: "fail" };
      }
    },
  });
  for (const r of results) {
    if (r.status !== "fulfilled") {
      failed++;
      continue;
    }
    switch (r.value.kind) {
      case "ok":
        upgraded++;
        break;
      case "skip":
        skipped++;
        break;
      case "fail":
      case "aborted":
        failed++;
        break;
    }
  }

  logger.info(
    `✔ Deezer upgrade: ${upgraded} mejoradas, ${skipped} saltadas, ${failed} fallidas.`,
  );
  return { upgraded, skipped, failed, aborted };
}

// [#FASE0-SIN-LETRA] Registra en el cache negativo solo resultados
// concluyentes sin .lrc sincronizado (sin letra o solo plana). Con
// .lrc nuevo, la entrada se borra. Sin cache inyectado, no-op.
const recordLyricsMissing = (cache, destination, fileAbs, attachResult) => {
  if (!cache || !fileAbs || !attachResult) return;
  const rel = path.relative(destination, fileAbs);
  if (attachResult.provider && !attachResult.plain) {
    cache.remove(rel);
    return;
  }
  if (!attachResult.conclusive) return;
  let fingerprint = null;
  try {
    fingerprint = audioFingerprint(fs.statSync(fileAbs));
  } catch {
    /* sin huella: la clave relativa sigue sirviendo */
  }
  cache.record(rel, attachResult.plain ? "plain" : "missing", fingerprint);
};

// ─────────────────────────────────────────────
// [PHASES.LYRICS] Letras (PARALELIZADA)
// ─────────────────────────────────────────────
async function lyricsPhase(
  allTracks,
  { destination, lyricsFetcher, lyricsMissingCache, lyricsMap, plainLyricsMap, fallback, concurrency = 3, onProgress, signal, forceLyricsFiles = [], lyricsMissingReasons = null },
) {
  const emit = createProgressEmitter(onProgress);
  const allFiles = listAudioFiles(destination);
  const pending = [];
  for (const file of allFiles) {
    const lrcPath = path.join(destination, file.replace(/\.[^.]+$/, ".lrc"));
    if (!fs.existsSync(lrcPath)) {
      pending.push(file);
      continue;
    }
    // [#FASE3-A5] Un .lrc inválido en disco bloqueaba el reintento
    // para siempre (el archivo "tenía letra" aunque fuera basura).
    // Se revalida y, si no pasa, se vuelve a intentar.
    const matched = allTracks.find((t) => trackMatchesFile(t, file));
    let lrcText = "";
    try {
      lrcText = fs.readFileSync(lrcPath, "utf8");
    } catch {
      pending.push(file);
      continue;
    }
    if (!validateLrc(lrcText, matched?.duration ?? null).ok) {
      logger.info(`  ↻ .lrc inválido, reintentando letra: ${file}`);
      pending.push(file);
    } else if (matched) {
      // [#LETRA-VERSION] .lrc valido pero sospechoso de otra
      // version: solo se reporta, nunca se borra nada del usuario.
      // Si lo borra a mano, la re-descarga ya filtra por version.
      const suspicious = inspectExistingLrcVersion(lrcText, {
        title: matched.name,
        artist: matched.artist,
        artists: matched.artists,
        duration: matched.duration ?? null,
        album: matched.album_name ?? null,
      });
      if (suspicious)
        logger.warn(
          `  ⚠️ .lrc sospechoso de otra versión (${suspicious}): ${file}. Bórralo y corre de nuevo para re-descargar la letra de la versión pedida.`,
        );
    }
  }

  // [#FASE0-SIN-LETRA] Podar entradas con .lrc valido o sin audio, y
  // saltar las vigentes: cero peticiones para lo ya concluyente.
  lyricsMissingCache?.pruneTo(new Set(pending));
  const toSearch = [];
  const skippedByCache = [];
  for (const file of pending) {
    let fingerprint = null;
    try {
      fingerprint = audioFingerprint(
        fs.statSync(path.join(destination, file)),
      );
    } catch {
      /* sin huella: get() decide solo por TTL */
    }
    // --fix-lyrics explícito: esas pistas se re-buscan aunque la
    // caché de sin-letra las tenga marcadas; el resto la respeta.
    const forced = forceLyricsFiles.includes(file);
    const cached = forced ? null : lyricsMissingCache?.get(file, fingerprint);
    if (cached) skippedByCache.push({ file, expiresAt: cached.expiresAt });
    else toSearch.push(file);
  }
  if (skippedByCache.length > 0) {
    const nextRetry = skippedByCache
      .map((e) => e.expiresAt)
      .sort()[0]
      ?.slice(0, 10);
    const msg =
      `⏭ Letras: ${skippedByCache.length} pista(s) sin .lrc saltadas ` +
      `por caché de sin-letra (reintento desde ${nextRetry})`;
    logger.info(msg);
    emit({ type: "line", text: msg, level: "info" });
  }

  if (toSearch.length === 0) {
    logger.debug("  ⏭ Todas las pistas ya tienen .lrc o caché vigente");
    return;
  }

  logger.info(
    `🎵 Buscando letras para ${toSearch.length} archivo(s) sin .lrc (concurrencia ${concurrency})...`,
  );
  emit({ type: "line", text: `🎵 Buscando letras para ${toSearch.length} archivo(s) sin .lrc (concurrencia ${concurrency})...`, level: "info" });


  const results = await runInQueue(toSearch, {
    concurrency,
    signal,
    task: async (file) => {
      // [#FASE0-LRC] Sin early-return por existencia: pending ya
      // incluye los .lrc invalidos en disco, y este return hacia que
      // nunca se reintentaran. saveLrc sobrescribe el .lrc malo.

      const attachResult = await attachLyrics({
        filePath: path.join(destination, file),
        tracks: allTracks,
        trackMatchesFile,
        lyricsFetcher,
        // [#PUBLICA-CARPETA] .lrc junto al audio (subcarpeta).
        destination: path.dirname(path.join(destination, file)),
        splitArtistTitle,
      });
      return {
        file,
        provider: attachResult?.provider ?? null,
        plain: attachResult?.plain ?? false,
        conclusive: attachResult?.conclusive ?? false,
        lyricsPath: attachResult?.path ?? null,
        noLyricsReason: attachResult?.noLyricsReason ?? null,
      };
    },
  });
  for (const r of results) {
    if (r.status === "fulfilled") {
      recordLyricsMissing(
        lyricsMissingCache,
        destination,
        path.join(destination, r.value.file),
        r.value,
      );
    }
    if (r.status === "fulfilled" && r.value.provider) {
      if (r.value.plain) {
        plainLyricsMap.set(r.value.file, r.value.provider);
      } else {
        lyricsMap.set(r.value.file, r.value.provider);
      }
      const matched = allTracks.find((t) => trackMatchesFile(t, r.value.file));
      embedLyricsInTags(
        path.join(destination, r.value.file),
        matched,
        { path: r.value.lyricsPath, plain: r.value.plain },
        fallback,
      );
    }
  }

  // [#MEJORAS-18] Motivo de la falta de letra por archivo intentado
  // en esta corrida (archivo → "rate-limited" | "not-found" |
  // "unknown"). Solo archivos sin letra; con .lrc o plana no entran.
  // Se usa el mapa compartido de la corrida: los intentos de
  // searchFallbackPhase ya dejaron ahí sus motivos y este intento es
  // la última palabra para cada archivo. Sin intento en esta corrida
  // (p. ej. saltado por caché de sin-letra) no hay entrada: el
  // agregado lo cuenta como desconocido.
  const missingReasons = lyricsMissingReasons ?? new Map();
  for (const r of results) {
    if (r.status !== "fulfilled" || r.value.provider) continue;
    missingReasons.set(r.value.file, r.value.noLyricsReason ?? "unknown");
  }
  return { missingReasons };
}


// ─────────────────────────────────────────────
// [#MEJORAS-21] .lrc generado con Whisper (opcional, CPU)
// ─────────────────────────────────────────────
// Alcance "run" (default): solo pistas descargadas, recuperadas o
// reutilizadas EN esta corrida sin .lrc pero con letra plana
// hermana. Las existentes intactas se cuentan y se omiten: una
// corrida de relleno en Termux quemó ~7 min en 2 viejas (20 dic).
// Alcance "library" solo explícito (--whisper-library o
// --audit --fix-lyrics, o whisper.scope="library" en config).
// Concurrencia 1 (CPU) y tope por corrida: a 0.62×
// tiempo real medido en Termux, una playlist entera serían horas.
// Sin binario/modelo degrada con un log y la corrida sigue igual.
// Nunca pisa un .lrc de proveedor (generateWhisperLrc escribe con
// flag exclusivo y se salta si ya existe).
const whisperPhase = async (
  allTracks,
  { destination, config, lyricsMap, plainLyricsMap, lyricsMissingCache, fallback, onProgress, signal, generateFn = null, runFiles = null, scopeOverride = null },
) => {
  const emit = createProgressEmitter(onProgress);
  const whisperConfig = config.get("whisper", {}) ?? {};
  const scope =
    scopeOverride === "library" || whisperConfig.scope === "library"
      ? "library"
      : "run";
  const stats = {
    enabled: whisperConfig.enabled !== false,
    available: false,
    scope,
    candidates: 0,
    skippedExisting: 0,
    attempted: 0,
    generated: 0,
    rejected: 0,
    skippedByLimit: 0,
    generatedFiles: [],
  };
  if (!stats.enabled) return stats;
  const audioFiles = listAudioFiles(destination);
  const byFile = new Map();
  for (const track of allTracks) {
    const file = trackFileInDestination(track, audioFiles, destination);
    if (file) byFile.set(file, track);
  }
  for (const file of plainLyricsMap.keys()) {
    if (!byFile.has(file)) byFile.set(file, null);
  }
  const plainCandidates = [...byFile.entries()].filter(([file]) => {
    const full = path.join(destination, file);
    const base = full.replace(/\.[^.]+$/, "");
    return !fs.existsSync(`${base}.lrc`) && fs.existsSync(`${base}.lyrics.txt`);
  });
  const runFileSet = new Set(runFiles ?? []);
  const candidates =
    scope === "library"
      ? plainCandidates
      : plainCandidates.filter(([file]) => runFileSet.has(file));
  stats.skippedExisting = plainCandidates.length - candidates.length;
  if (stats.skippedExisting > 0) {
    logger.info(
      `⏭ Whisper: ${stats.skippedExisting} pista(s) existente(s) con letra plana ` +
        `omitida(s) (alcance corrida; biblioteca solo con --whisper-library o --audit --fix-lyrics).`,
    );
  }
  stats.candidates = candidates.length;
  if (candidates.length === 0) return stats;
  if (!generateFn && !resolveWhisperPaths(whisperConfig)) {
    logger.info(
      `⏭ Whisper: ${candidates.length} pista(s) con letra plana sin .lrc, ` +
        `pero no hay whisper-cli/modelo (~/whisper.cpp o whisper.binary/model en config.json).`,
    );
    return stats;
  }
  stats.available = true;
  const maxTracks = whisperConfig.max_tracks_per_run ?? 3;
  const todo = candidates.slice(0, Math.max(0, maxTracks));
  stats.skippedByLimit = candidates.length - todo.length;
  if (stats.skippedByLimit > 0) {
    logger.info(
      `⏭ Whisper: límite de ${maxTracks} pista(s) por corrida ` +
        `(whisper.max_tracks_per_run); ${stats.skippedByLimit} quedan para otra corrida.`,
    );
  }
  for (const [file, track] of todo) {
    if (signal?.aborted) break;
    stats.attempted++;
    const full = path.join(destination, file);
    const msg = `🎙️ Whisper: generando .lrc para ${file} (puede tardar ~0.6× la duración)…`;
    logger.info(msg);
    emit({ type: "line", text: msg, level: "info" });
    const result = generateFn
      ? await generateFn({ audioPath: full, whisperConfig, duration: track?.duration ?? null, signal })
      : await generateWhisperLrc({
          audioPath: full,
          whisperConfig,
          duration: track?.duration ?? null,
          signal,
        });
    if (result.generated) {
      stats.generated++;
      stats.generatedFiles.push(file);
      lyricsMap.set(file, "whisper");
      plainLyricsMap.delete(file);
      lyricsMissingCache?.remove(file);
      embedLyricsInTags(full, track, { path: result.path, plain: false }, fallback);
      logger.info(
        `  ✔ .lrc generado con Whisper: ${file} ` +
          `(cobertura ${Math.round((result.coverage ?? 0) * 100)}%)`,
      );
    } else {
      stats.rejected++;
      logger.warn(`  ⚠️ Whisper no generó .lrc para ${file}: ${result.reason}`);
    }
  }
  return stats;
};

// ─────────────────────────────────────────────
// [PHASES.METADATA_SYNC] Sync metadatos
// ─────────────────────────────────────────────
// [#FIX-CREDS] `spotdl meta` corre SIN --client-id/--client-secret.
// Motivo: spotdl tiene un bug interno y NO pasa las credenciales al
// invocar su librería (lo confirmó Arturo: "no se pasaban por un bug
// interno de la librería de spotdl"), así que pasarlas era inútil Y
// peligroso: el secret quedaba visible con `ps` para cualquier proceso
// local. Las variables SPOTIFY_CLIENT_ID/SECRET se mantienen en config
// por si la librería lo corrige, pero el proyecto no las usa.
async function syncMetadataPhase(recoveredFiles, { processFactory, health, signal, config }) {
  const useOfficial = config.get("spotify.use_official_api");
  // [#FIX] Flag para habilitar/deshabilitar el sync completo.
  const syncEnabled = config.get("spotify.sync_metadata", false);

  if (recoveredFiles.size === 0) return { ok: 0, failed: 0, skipped: 0 };

  if (!syncEnabled) {
    logger.info(
      `  ⏭ Sync de metadata deshabilitado (spotify.sync_metadata=false). Los tags se escriben desde Spotify en la descarga (re-etiquetado); ver README, sección "Metadatos".`,
    );
    return { ok: 0, failed: 0, skipped: recoveredFiles.size };
  }

  // [#FIX-META-HEALTH] Si está deshabilitado por fallos previos, skip.
  const healthCheck = health.shouldSkip();
  if (healthCheck.skip) {
    logger.info(
      `⏭ Omitiendo sync de metadata: ${healthCheck.reason}. ` +
        "Borrá logs/meta-sync-failures.json para reintentar.",
    );
    return { ok: 0, failed: 0, skipped: recoveredFiles.size };
  }

  logger.info(
    `🔄 Sincronizando metadatos con Spotify para ${recoveredFiles.size} archivo(s)...`,
  );

  let okMeta = 0;
  let failMeta = 0;
  // [#FASE4-M15] Tareas saltadas por bailOut (timeout) o por archivo
  // que ya no existe: antes no se contaban en ningún lado.
  let skippedMeta = 0;
  let bailOut = false;
  let sawTimeout = false;

  await runInQueue([...recoveredFiles], {
    concurrency: 3,
    signal,
    task: async (filePath, signal) => {
      if (bailOut) {
        skippedMeta++;
        return;
      }
      if (!fs.existsSync(filePath)) {
        skippedMeta++;
        return;
      }

      // [#FIX-CREDS] Sin --client-id/--client-secret (ver comentario
      // arriba de esta función): spotdl los ignora y el secret quedaba
      // expuesto en la línea de comandos.
      const metaArgs = ["meta", filePath, "--log-level", "ERROR"];
      if (useOfficial) metaArgs.push("--use-official-api");

      const proc = processFactory.create(metaArgs);
      try {
        await proc.run({ timeoutMs: 20_000, signal });
        okMeta++;
      } catch (err) {
        failMeta++;
        if (err.code === "PROCESS_TIMEOUT" && !bailOut) {
          bailOut = true;
          sawTimeout = true;
          logger.warn(
            `  ⚠️ spotdl meta se colgó (timeout 20s). ` +
              `Saltando resto del batch (${recoveredFiles.size - okMeta - failMeta} pendientes).`,
          );
        } else {
          logger.warn(
            `  ⚠️ No se pudo sincronizar ${path.basename(filePath)}: ${err.message}`,
          );
        }
      }
    },
  });
  logger.info(`✔ Metadatos: ${okMeta} OK, ${failMeta} con error, ${skippedMeta} saltados.`);

  if (okMeta > 0) {
    health.recordSuccess();
  } else if (sawTimeout && failMeta > 0) {
    health.recordFailure();
  }
  return { ok: okMeta, failed: failMeta, skipped: skippedMeta };
}

// ─────────────────────────────────────────────
// [PHASES.REPORT] Reporte
// ─────────────────────────────────────────────
// [#MEJORA-1] Escritura atómica: antes writeFileSync truncaba el archivo
// y si el proceso moría a mitad (SIGKILL, disco lleno), last-run.json
// quedaba corrupto y el siguiente run crasheaba al parsear.
function writeReport(payload, logDir) {
  const reportPath = path.join(logDir, "last-run.json");
  const tmpPath = path.join(logDir, `.last-run.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
    fs.renameSync(tmpPath, reportPath);
    logger.info(`Reporte guardado en: ${reportPath}`);
  } catch (err) {
    logger.warn(`No se pudo guardar el reporte: ${err.message}`);
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignorar */
    }
  }
}

// ─────────────────────────────────────────────
// [#NEW-LYRICS-PROVIDERS] Snapshot post-run de lyricsByFile
// ─────────────────────────────────────────────
//
// Recorre destination y arma el mapa ruta-relativa → provider para TODOS
// los archivos que tienen .lrc en disco, sin importar en qué run se
// generaron (con subcarpetas, la clave es "Comunes/Artista - Título.opus";
// en plano, el basename). Fuentes del provider, en orden de prioridad:
//   1) lyricsMap   → el run actual acaba de escribirla (dato fresco)
//   2) lyricsStore → mapping persistido de runs anteriores
//   3) "unknown"   → el .lrc existe pero no sabemos de dónde salió
//
// Devuelve además el set de basenames "vigentes" (con .mp3 + .lrc), que
// el store usa para podarse.
// [#MEJORAS-18] Cuenta las pistas de la corrida sin letra, por
// motivo. Solo cuentan las ausentes de verdad (sin .lrc en disco):
// una pista con .lrc no entra aunque no tenga motivo registrado.
// Misma fuente (el mapa de lyricsPhase) y mismo ámbito (runFiles)
// que el desglose del reporte de calidad, para que los números
// cuadren entre el resumen, last-run.json y quality-report.json.
const countLyricsMissingByReason = (missingReasons, runFiles, musicDir) => {
  const counts = { rateLimited: 0, notFound: 0, unknown: 0 };
  for (const file of runFiles ?? []) {
    const lrcPath = path.join(musicDir, file.replace(/\.[^.]+$/, ".lrc"));
    if (fs.existsSync(lrcPath)) continue;
    const reason = missingReasons?.get?.(file) ?? null;
    if (reason === "rate-limited") counts.rateLimited++;
    else if (reason === "not-found") counts.notFound++;
    else counts.unknown++;
  }
  return counts;
};

function buildLyricsSnapshot(destination, lyricsMap, lyricsStore) {
  const snapshot = {};
  const validKeys = new Set();
  const audioFiles = listAudioFiles(destination);

  for (const audio of audioFiles) {
    const lrcPath = path.join(destination, audio.replace(/\.[^.]+$/, ".lrc"));
    if (!fs.existsSync(lrcPath)) continue;
    validKeys.add(audio);

    const fromRun = lyricsMap.get(audio);
    if (fromRun) {
      snapshot[audio] = fromRun;
      continue;
    }
    const fromStore = lyricsStore.get(audio);
    snapshot[audio] = fromStore || "unknown";
  }

  return {
    snapshot,
    validKeys,
    count: Object.keys(snapshot).length,
    // [#FASE0-REPORTE] Total de audios en biblioteca: el denominador
    // honesto de count (antes se dividia entre totalOk de la corrida
    // y salia "278/57").
    libraryAudioFiles: audioFiles.length,
  };
}

// ─────────────────────────────────────────────
// [#WEB-PROGRESS] Progreso para la web (SSE).
//
// `run()` acepta un `onProgress` opcional. Sin él, el comportamiento es
// idéntico al CLI: el emisor es un no-op. El callback nunca tumba el
// run: si lanza, se traga el error. Formas de evento:
//   { type: 'line', text, level } — línea de terminal (mismo texto que
//                                   el CLI loguea)
//   { type: 'track', track }      — pista: pending/downloading/ok/failed
//                                   con coverUrl y progress (0/100/null)
//   { type: 'collection', collection } — { name, folder, kind } de la
//                                   playlist/album apenas se conoce
//   { type: 'phase', name }       — cambio de fase
//   { type: 'summary', summary }  — resumen final
// `sourceFromAuthority` traduce la autoridad del uploader (0-3) a la
// clasificación que consume la web: >=2 oficial, 0 re-upload, 1
// desconocido (menciona a un artista sin ser su canal).
// ─────────────────────────────────────────────
export function createProgressEmitter(onProgress) {
  if (typeof onProgress !== "function") return () => {};
  return (event) => {
    try {
      onProgress(event);
    } catch {
      /* el progreso nunca tumba el run */
    }
  };
}

export function sourceFromAuthority(authority) {
  if (typeof authority !== "number") return "unknown";
  if (authority >= 2) return "official";
  if (authority === 0) return "reupload";
  return "unknown";
}

// [#FASE4-A13] Decisión de exit code, pura y testeable:
//   - metadata falló en TODAS las entradas → 1 (nada que descargar)
//   - playlist con metadata OK pero 0 pistas → 2 (vacía, no es éxito)
//   - alguna pista sin archivo → 1
//   - todo OK → 0
export function decideExitCode({
  validInputs,
  totalPistas,
  totalFail,
  metadataFailedEverywhere,
}) {
  if (metadataFailedEverywhere) return 1;
  if (validInputs.length > 0 && totalPistas === 0) return 2;
  if (totalFail > 0) return 1;
  return 0;
}

// ─────────────────────────────────────────────
// ORQUESTADOR PRINCIPAL
// ─────────────────────────────────────────────

// [#FASE5-A8] Chequeo de mutagen al arrancar: sin él no hay
// re-etiquetado (los tags quedan con los del video de YouTube).
// El run sigue, pero el reporte lo dice explícitamente (no un
// warn-once por instancia que se pierde en el log).
function checkMutagen(pythonExecutable) {
  const mutagenCheck = spawnSync(
    pythonExecutable,
    ["-c", "import mutagen"],
    { timeout: 10_000, stdio: "ignore" },
  );
  const mutagenAvailable = mutagenCheck.status === 0;
  if (!mutagenAvailable) {
    logger.warn(
      "  ⚠️ mutagen NO disponible en Python: las descargas no se re-etiquetarán " +
        "con los metadatos de Spotify (los tags quedarán con los del video). " +
        "Instalalo con `pip install mutagen` (viene con spotdl/yt-dlp).",
    );
  }
  return mutagenAvailable;
}

// [#FASE5-A8] run() ya no es un monolito: buildPipeline (wiring) ->
// executePhases (Fase 1-9) -> finalize (reporte y exit code). La
// persistencia en finally (Fase 4, A8) y el reporte parcial del
// catch siguen aquí, porque son responsabilidad del run, no de
// las fases.
export async function run(
  inputs,
  { config: configOverride, onProgress, signal, deps, refreshMetadata = false, forceLyricsFiles = [], onlySongIds = null, whisperScope = null } = {},
) {
  const ctx = await buildPipeline(inputs, {
    config: configOverride,
    onProgress,
    signal,
    deps,
    refreshMetadata,
    forceLyricsFiles,
    onlySongIds,
    whisperScope,
  });
  let exitCode = 1;
  let summary = null;
  try {
    const outcome = await executePhases(ctx);
    ({ exitCode, summary } = finalize(ctx, outcome));
  } catch (err) {
    // [#FASE4-A8] Reporte parcial aunque el run lance: el runner web
    // reconcilia contra last-run.json y sin reporte no sabe qué pasó.
    // Best-effort: si ni el parcial se puede escribir, se ignora.
    ctx.persistStateStores();
    try {
      writeReport({
        version: 1,
        partial: true,
        startedAt: ctx.startedAtIso,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - ctx.startedAt,
        exitCode: 1,
        timestamp: new Date().toISOString(),
        error: err.message ?? String(err),
        errorCode: err?.metadataError?.code ?? (typeof err?.code === "string" && err.code ? err.code : "JOB_FAILED"),
        errorDetail: err?.metadataError?.detail ?? (err?.message ?? String(err)),
      }, ctx.logDir);
    } catch {
      /* ignorar */
    }
    throw err;
  } finally {
    ctx.persistStateStores();
  }
  return { exitCode, summary };
}

// [#FASE5-A8] Pipeline de un run: wiring y validaciones previas a
// las fases. Antes todo esto vivía dentro de run() (monolito de
// ~580 líneas). buildPipeline devuelve el ctx que consumen
// executePhases y finalize; `deps` permite inyectar fakes en tests
// (sin red ni procesos externos).
async function buildPipeline(
  inputs,
  { config: configOverride, onProgress, signal, deps = {}, refreshMetadata = false, forceLyricsFiles = [], onlySongIds = null, whisperScope = null },
) {
  // [#FASE5-C5] La config se crea aquí (o se inyecta): nunca más un
  // global mutable. getConfig() es singleton de solo lectura, así que
  // compartir la instancia entre runs es seguro.
  const config = configOverride ?? getConfig();

  // [#FASE4-C2] El signal llega de fuera (CLI: Ctrl+C; web: cancelar
  // job). Si ya viene abortado, no arrancar nada.
  if (signal?.aborted) {
    throw new AppError("Run cancelado antes de arrancar", "PROCESS_ABORTED");
  }
  // [#FASE4-A8] Inicio del run, para durationMs del reporte.
  const startedAt = Date.now();
  const startedAtIso = new Date(startedAt).toISOString();

  // [#FASE4-M13] Avisos de claves desconocidas en config.json (ver
  // Config#getWarnings; Config no puede importar el logger).
  for (const warning of config.getWarnings?.() ?? []) {
    logger.warn(`  ⚠️ ${warning}`);
  }

  // [#WEB-PROGRESS] Emisor con registro de fuentes por pista (para el
  // resumen final: cuántas vinieron de canal oficial y cuántas de
  // re-upload). La emisión final por pista usa source 'unknown' y el
  // runner no deja que 'unknown' pise una fuente ya conocida.
  const trackSources = new Map();
  const emitRaw = createProgressEmitter(onProgress);
  const emit = (event) => {
    if (event?.type === "track" && event.track?.title) {
      const key =
        `${(event.track.artists ?? []).join(",").toLowerCase()}::${event.track.title.toLowerCase()}`;
      if (event.track.source && event.track.source !== "unknown") {
        trackSources.set(key, event.track.source);
      } else if (!trackSources.has(key)) {
        trackSources.set(key, "unknown");
      }
    }
    emitRaw(event);
  };

  // [#FIX-URLS] Validar TODAS las URLs upfront. Antes, una sola URL
  // inválida lanzaba dentro de inputs.map() en downloadPhase y abortaba
  // el batch entero aunque las demás fueran válidas. Ahora se listan
  // las inválidas, se sigue con las válidas y se deduplica por URL
  // canónica (misma playlist con distinto ?si= es la misma).
  const validInputs = [];
  const invalidInputs = [];
  const seenCanonical = new Set();
  for (const input of inputs) {
    try {
      const spotify = new SpotifyUrl(input);
      const canonical = spotify.canonical();
      if (seenCanonical.has(canonical)) {
        logger.info(`  ⏭ Duplicado, saltando: ${input}`);
        continue;
      }
      seenCanonical.add(canonical);
      validInputs.push(spotify);
    } catch (err) {
      invalidInputs.push({ input, error: err.message });
    }
  }
  for (const { input, error } of invalidInputs) {
    logger.error(`  ✖ URL inválida, se ignora: ${input} (${error})`);
  }
  if (validInputs.length === 0) {
    throw new AppError(
      "Ninguna URL válida. Revisa las URLs de Spotify e inténtalo de nuevo.",
      "NO_VALID_INPUTS",
    );
  }

  // [#FASE1-A11] El ejecutable de Python se resuelve una sola vez por run
  // (config spotify.python_executable + fallback python3 → python → py)
  // y se inyecta en spotdl, yt-dlp y retag: en Fedora `python` no existe.
  const pythonExecutable = resolvePythonExecutable(
    config.get("spotify.python_executable"),
    { logger },
  );
  // [#FASE5-A8] En tests con deps inyectados no hay spotdl real:
  // se saltan los chequeos de dependencias externas.
  if (!deps.skipDependencyChecks) {
    await ensureSpotdl(pythonExecutable, {
      timeoutMs: config.get("spotify.spotdl_probe_timeout_ms", 30_000),
    });
  }

  const mutagenAvailable = deps.skipDependencyChecks
    ? true
    : checkMutagen(pythonExecutable);

  // ffmpeg/ffprobe: aviso claro al arrancar, degradación explícita
  // en capabilities/reporte. Sin ffprobe se descarga igual, pero
  // sin verificación ni calidad medida; sin ffmpeg la extracción
  // de yt-dlp/spotdl va a fallar. En tests se inyecta o se salta.
  const mediaTools =
    deps.mediaTools ??
    (deps.skipDependencyChecks
      ? {
          ffmpegAvailable: true,
          ffprobeAvailable: true,
          degraded: [],
          warnings: [],
          installHint: null,
        }
      : getMediaTools());
  for (const warning of mediaTools.warnings ?? []) {
    logger.warn(`  ⚠️ ${warning}`);
    emit({ type: "line", text: warning, level: "warn" });
  }

  // [#FIX-PROXY-HEALTH] Health-check del proxy local de letras antes
  // de arrancar: si no responde, QQMusic fallará en cada petición.
  const proxyCfg = config.get("spotify.proxy", {});
  if (proxyCfg.enabled && proxyCfg.url) {
    const proxyHealth = await checkProxyHealth(proxyCfg.url);
    if (!proxyHealth.ok) {
      logger.warn(
        `  ⚠️ Proxy local ${proxyCfg.url} no responde (${proxyHealth.reason}). ` +
          "Las letras de QQMusic probablemente fallarán. Levanta tu proxy " +
          "o desactívalo en config.json (spotify.proxy.enabled=false).",
      );
    } else {
      logger.info(`  🔀 Proxy de letras OK: ${proxyCfg.url}`);
    }
  }

  const processFactory =
    deps.processFactory ??
    new ProcessFactory(pythonExecutable, ["-m", "spotdl"]);

  // [#MEJORA-CACHE] Cachés persistentes entre runs. Se crean ANTES de
  // instanciar SpotifyMetadata y YtDlpFallback para inyectarlos.
  const logDir = config.get("paths.log");
  // [#MEJORAS-7] Caché compartida entre jobs del servidor: el runner
  // fija paths.cache a server/data/cache/ en el config del job; en el
  // CLI no se configura y cae a paths.log (comportamiento de hoy).
  // Sin esto, cada job creaba sus cachés dentro de su propia carpeta
  // y un reintento volvía a leer toda la metadata desde cero.
  const cacheDir = config.get("paths.cache") || logDir;
  const metadataCache =
    deps.metadataCache ??
    new PersistentCache({
    filePath: path.join(cacheDir, "metadata-cache.json"),
    logger,
    ttlMs: config.get("spotify.metadata_cache_ttl_ms", 24 * 3600 * 1000),
    maxEntries: 200,
  });
  const searchCache =
    deps.searchCache ??
    new PersistentCache({
    filePath: path.join(cacheDir, "search-cache.json"),
    logger,
    ttlMs: config.get("spotify.search_cache_ttl_ms", 7 * 24 * 3600 * 1000),
    maxEntries: 500,
  });
  const enrichCache =
    deps.enrichCache ??
    new PersistentCache({
      filePath: path.join(cacheDir, "deezer-enrich-cache.json"),
      logger,
      ttlMs: 365 * 24 * 3600 * 1000,
      maxEntries: 2000,
    });
  // [#MEJORAS-20-A2] Índice de identidad local (song_id -> archivo)
  // en logs, junto al resto del estado de la biblioteca; NUNCA en
  // paths.cache compartido del servidor. Gate: library.reuse_local
  // (default true en CLI; el runner lo fuerza false en cada job).
  // Con el gate apagado no se crea índice ni se registra nada.
  const reuseEnabled = config.get("library.reuse_local", true) !== false;
  const identityCache = reuseEnabled
    ? (deps.identityCache ??
      new PersistentCache({
        filePath: path.join(logDir, "identity-index.json"),
        logger,
        ttlMs: 10 * 365 * 24 * 3600 * 1000,
        maxEntries: 10000,
      }))
    : null;
  const identityIndex = identityCache
    ? createIdentityIndex({ cache: identityCache })
    : null;
  const fingerprintCache = reuseEnabled
    ? (deps.fingerprintCache ??
      new PersistentCache({
        filePath: path.join(cacheDir, "fingerprint-cache.json"),
        logger,
        ttlMs: 365 * 24 * 3600 * 1000,
        maxEntries: 5000,
      }))
    : null;
  const reusedTracks = [];
  if (metadataCache.size > 0 || searchCache.size > 0) {
    logger.info(
      `💾 Cachés cargados: metadata=${metadataCache.size}, search=${searchCache.size}`,
    );
  }

  const metadata =
    deps.metadata ??
    new SpotifyMetadata({
    processFactory,
    logger,
    diskCache: metadataCache,
    pathfinderHash: config.get("spotify.pathfinder_hash"),
  });
  const downloader =
    deps.downloader ??
    new SpotifyDownloader({ processFactory, config, logger });
  const deezerDownloader =
    deps.deezerDownloader ??
    new DeezerDownloader({ config, logger });
  // [#MEJORAS-26] Reputación de canales: en logs en el CLI; en el
  // servidor paths.log es la carpeta del job (se perdería), así que
  // va a paths.cache compartido como metadata/search. Solo conteos
  // por canal, sin rutas ni datos de usuario. Apagada = ni archivo
  // ni ajuste.
  const reputationEnabled =
    config.get("source_reputation.enabled", true) !== false;
  const reputationCache = reputationEnabled
    ? (deps.reputationCache ??
      new PersistentCache({
        filePath: path.join(cacheDir, "source-reputation.json"),
        logger,
        ttlMs: 2 * 365 * 24 * 3600 * 1000,
        maxEntries: 5000,
      }))
    : null;
  const sourceReputation = reputationCache
    ? createSourceReputation({ cache: reputationCache })
    : null;
  const fallback =
    deps.fallback ??
    new YtDlpFallback({
    config,
    logger,
    diskCache: searchCache,
    pythonExecutable,
    reputation: sourceReputation,
  });
  const lyricsFetcher = deps.lyricsFetcher ?? new LyricsFetcher(logger, config);

  const knownFailedUrls =
    deps.knownFailedUrls ??
    new KnownFailedUrls({
    logDir: config.get("paths.log"),
    logger,
    ttlMs: config.get(
      "spotify.known_failed_urls_ttl_ms",
      30 * 24 * 3600 * 1000,
    ),
    maxEntries: config.get("spotify.known_failed_urls_max", 500),
  });
  // [#FIX-META-HEALTH] Estado persistente de salud de `spotdl meta`.
  const metaSyncHealth =
    deps.metaSyncHealth ??
    new MetaSyncHealth({
    logDir: config.get("paths.log"),
    logger,
  });
  // [#NEW-LYRICS-PROVIDERS] Mapping persistente basename → provider de letra.
  const lyricsStore =
    deps.lyricsStore ??
    new LyricsProviderStore({
    logDir: config.get("paths.log"),
    logger,
  });
  // [#FASE0-SIN-LETRA] Cache negativo persistente (TTL config, 0=off).
  const lyricsMissingCache =
    deps.lyricsMissingCache ??
    new LyricsMissingCache({
      logDir: config.get("paths.log"),
      logger,
      ttlMs: config.get(
        "spotify.lyrics_missing_cache_ttl_ms",
        30 * 24 * 3600 * 1000,
      ),
    });

  // [#FASE4-A8] Persistir los 5 archivos de estado. Antes solo se
  // guardaban al final del run: si una fase lanzaba, los cachés y la
  // blacklist perdían las actualizaciones del run. Ahora van en el
  // finally de run() (y se reintentan en el catch). Cada save es
  // independiente: que falle uno no bloquea los demás.
  const persistStateStores = () => {
    for (const [name, store] of [
      ["metaSyncHealth", metaSyncHealth],
      ["metadataCache", metadataCache],
      ["searchCache", searchCache],
      ["enrichCache", enrichCache],
      ["knownFailedUrls", knownFailedUrls],
      ["lyricsStore", lyricsStore],
      ["lyricsMissingCache", lyricsMissingCache],
      ...(identityCache ? [["identityIndex", identityCache]] : []),
      ...(fingerprintCache ? [["fingerprintCache", fingerprintCache]] : []),
      ...(reputationCache ? [["sourceReputation", reputationCache]] : []),
    ]) {
      try {
        store.save();
      } catch (err) {
        logger.warn(`  ⚠️ No se pudo persistir ${name}: ${err.message}`);
      }
    }
  };

  const destination = config.get("paths.music");
  const concurrency = config.get("concurrency", 1);
  // [#FIX-CONCURRENCY-HONESTA] La concurrencia real es mayor que el
  // número de config: cada tarea de la fase 1 corre spotdl con N
  // threads y yt-dlp usa sus propios fragmentos (-N 4 en yt_dlp_args).
  // Se loguea el número real para no creer que "concurrency: 4" son
  // 4 descargas. Ver README, sección "Concurrencia real".
  logger.info(
    `Concurrencia efectiva: ${concurrency} tareas × ${config.get("spotify.threads", 4)} threads spotdl (las fases yt-dlp usan colas de 2).`,
  );
  // [#NEW-SPOTDL-SKIP] Leemos el flag una vez para reusarlo en el resumen
  // y el reporte final (evita lecturas repetidas del config).
  const useSpotdlDownload = config.get("spotify.use_spotdl_download", false);

  logger.info(`Directorio de música: ${destination}`);
  logger.info(`Concurrencia: ${concurrency}`);
  if (!useSpotdlDownload) {
    logger.info(
      `⏭ spotdl download: DESHABILITADO (spotify.use_spotdl_download=false). ` +
        `Se usará yt-dlp vía búsqueda para todas las pistas.`,
    );
  }
  if (knownFailedUrls.size > 0) {
    logger.info(
      `📚 Auto-blacklist: ${knownFailedUrls.size} URL(s) conocida(s) como irreparables`,
    );
  }

  const lyricsMap = new Map();
  const coverMap = new Map();
  const plainLyricsMap = new Map();
  // [#MEJORAS-18] Motivo de la falta de letra por archivo (archivo →
  // "rate-limited" | "not-found" | "unknown"). Lo escriben las
  // fases que intentan la letra (searchFallbackPhase, lyricsPhase);
  // lo lee el resumen. Mismo patrón que lyricsMap/plainLyricsMap.
  const lyricsMissingReasons = new Map();


  return {
    config,
    signal,
    emit,
    trackSources,
    validInputs,
    startedAt,
    startedAtIso,
    logDir,
    destination,
    concurrency,
    useSpotdlDownload,
    refreshMetadata,
    forceLyricsFiles,
    onlySongIds,
    mutagenAvailable,
    mediaTools,
    processFactory,
    metadata,
    downloader,
    deezerDownloader,
    fallback,
    lyricsFetcher,
    knownFailedUrls,
    metaSyncHealth,
    lyricsStore,
    lyricsMissingCache,
    metadataCache,
    searchCache,
    enrichCache,
    probeFile: deps.probeFile ?? probeAudioFile,
    reuseEnabled,
    identityIndex,
    fingerprintCache,
    fingerprintFileFn: deps.fingerprintFileFn ?? undefined,
    copyFileFn: deps.copyFileFn ?? null,
    whisperGenerateFn: deps.whisperGenerateFn ?? null,
    whisperScope,
    reusedTracks,
    persistStateStores,
    lyricsMap,
    coverMap,
    plainLyricsMap,
    lyricsMissingReasons,
  };
}

async function executePhases(ctx) {
  const {
    config,
    signal,
    emit,
    validInputs,
    destination,
    concurrency,
    downloader,
    metadata,
    refreshMetadata,
    deezerDownloader,
    fallback,
    lyricsFetcher,
    knownFailedUrls,
    metaSyncHealth,
    lyricsStore,
    lyricsMissingCache,
    forceLyricsFiles,
    processFactory,
    lyricsMap,
    coverMap,
    plainLyricsMap,
    lyricsMissingReasons,
    reuseEnabled,
    identityIndex,
    fingerprintCache,
    fingerprintFileFn,
    copyFileFn,
    reusedTracks,
    onlySongIds,
  } = ctx;

  // [#PASO3-CALIDAD] Foto inicial: lo nuevo en disco al final es lo
  // descargado en esta corrida (spotdl incluido).
  const initialAudioFiles = new Set(listAudioFiles(destination));

  // [PHASES.DOWNLOAD] Descarga principal
  emit({ type: "phase", name: PHASES.DOWNLOAD.name });
  const results = await downloadPhase(validInputs, {
    downloader,
    metadata,
    refreshMetadata,
    destination,
    concurrency,
    onProgress: emit,
    signal,
    config,
    onlySongIds,
    reuseTracks: reuseEnabled
      ? (tracks, emitFn) =>
          reuseTracksPhase(tracks, {
            destination,
            index: identityIndex,
            probeFile: ctx.probeFile,
            fingerprintCache,
            fingerprintFileFn,
            copyFileFn,
            reusedTracks,
            emit: emitFn,
          })
      : null,
  });

  // [PHASES.PRELIM_SUMMARY] Resumen preliminar
  const { downloaded, skipped, perJob, allFailedUrls, allTracks } =
    summarizeResults(results);

  const recoveredFiles = new Set();

  // [PHASES.URL_FALLBACK] Fallback por URL (con auto-blacklist)
  emit({ type: "phase", name: PHASES.URL_FALLBACK.name });
  const { recovered, stillFailedUrls, skippedByBlacklist, autoBlacklisted } =
    await urlFallbackPhase(allFailedUrls, {
      fallback,
      destination,
      allTracks,
      lyricsFetcher,
      recoveredFiles,
      lyricsMap,
      coverMap,
      plainLyricsMap,
      knownFailedUrls,
      onProgress: emit,
      signal,
      config,
    });

  // [PHASES.SEARCH_FALLBACK] Fallback por búsqueda
  const audioFilesAfterUrl = listAudioFiles(destination);
  // [#MEJORAS-20-A2] Faltante = sin archivo EN su carpeta destino.
  // Una copia en otra playlist ya se reutilizó arriba si era seguro;
  // si no lo era (versión/ambiguo), se descarga para esta carpeta.
  const missingTracks = allTracks.filter(
    (t) => !trackFileInDestination(t, audioFilesAfterUrl, destination),
  );
  // [#ENRIQUECIMIENTO-DEEZER] Solo pistas a descargar en esta
  // corrida y solo campos faltantes; nunca bloquea la descarga.
  let enrichedStats = null;
  if (config.get("spotify.enrich_metadata_deezer", true)) {
    enrichedStats = await enrichTracksWithDeezer(missingTracks, {
      cache: ctx.enrichCache ?? null,
      logger,
      signal,
      concurrency: 2,
      // [#MEJORAS-17] Timeout propio de la fase (solo servidor:
      // 180 s por defecto, server.deezer_enrich_timeout_ms); null
      // en el CLI = sin tope, como hoy.
      timeoutMs: config.get("server.deezer_enrich_timeout_ms", null),
    }).catch((err) => {
      logger.debug(`  ℹ️ Enriquecimiento Deezer omitido: ${err.message}`);
      return null;
    });
  }
  emit({ type: "phase", name: PHASES.SEARCH_FALLBACK.name });
  const {
    recoveredBySearch,
    stillNotFoundTracks,
    notFoundReasons,
    notFoundReasonCodes = new Map(),
  } =
    await searchFallbackPhase(missingTracks, {
      fallback,
      destination,
      lyricsFetcher,
      lyricsMissingCache,
      recoveredFiles,
      lyricsMap,
      coverMap,
      plainLyricsMap,
      lyricsMissingReasons,
      onProgress: emit,
      signal,
      // [#MEJORAS-17] Techo por pista del servidor (10 min por
      // defecto, server.max_track_search_ms); null en el CLI =
      // el default de 50 min de searchFallbackPhase, sin cambio.
      trackTimeoutMs:
        config.get("server.max_track_search_ms", null) ??
        SEARCH_FALLBACK_TIMEOUT_MS,
    });

  // [PHASES.DEEZER_UPGRADE] Upgrade de calidad con Deezer
  emit({ type: "phase", name: PHASES.DEEZER_UPGRADE.name });
  const deezerStats = await deezerUpgradePhase(allTracks, {
    deezerDownloader,
    destination,
    lyricsMap,
    signal,
    config,
  });

  // [PHASES.LYRICS] Letras (PARALELIZADA)
  emit({ type: "phase", name: PHASES.LYRICS.name });
  await lyricsPhase(allTracks, {
    destination,
    lyricsFetcher,
    lyricsMissingCache,
    lyricsMap,
    plainLyricsMap,
    fallback,
    lyricsMissingReasons,
    // [#FASE0-TERMUX] Concurrencia modesta de letras: 3 en paralelo
    // disparaba HTTP 429 de lrclib en el celular.
    concurrency: Math.min(concurrency || 2, 2),
    onProgress: emit,
    signal,
    forceLyricsFiles,
  });

  // [#MEJORAS-21] .lrc con Whisper para las que quedaron con solo
  // letra plana. Después de proveedores: su .lrc siempre manda.
  // Alcance corrida: nuevo en disco (descargada/reutilizada) o
  // recuperado por fallback aunque pisara un nombre existente.
  // En jobs del servidor destination es la carpeta del job: solo
  // entra lo descargado en ese job, nunca biblioteca ajena.
  const audioFilesBeforeWhisper = listAudioFiles(destination);
  const whisperRunFiles = [
    ...new Set([
      ...audioFilesBeforeWhisper.filter((f) => !initialAudioFiles.has(f)),
      ...[...recoveredFiles]
        .map((f) => path.relative(destination, f))
        .filter((f) => audioFilesBeforeWhisper.includes(f)),
      ...reusedTracks.map((t) => t.file),
    ]),
  ];
  const whisperStats = await whisperPhase(allTracks, {
    destination,
    config,
    lyricsMap,
    plainLyricsMap,
    lyricsMissingCache,
    fallback,
    onProgress: emit,
    signal,
    generateFn: ctx.whisperGenerateFn,
    runFiles: whisperRunFiles,
    scopeOverride: ctx.whisperScope,
  });

  // [PHASES.METADATA_SYNC] Sync metadatos (async)
  emit({ type: "phase", name: PHASES.METADATA_SYNC.name });
  const metaSyncStats = await syncMetadataPhase(recoveredFiles, {
    processFactory,
    health: metaSyncHealth,
    signal,
    config,
  });

  // [PHASES.CLEANUP] Limpieza AL FINAL
  emit({ type: "phase", name: PHASES.CLEANUP.name });
  const cleaned = cleanOrphanThumbnails(destination);
  if (cleaned > 0)
    logger.info(`🧹 ${cleaned} miniatura(s) huérfana(s) eliminada(s)`);
  // [#FASE4-M14] .part huérfanos de runs interrumpidos (los audios
  // no son atómicos: spotdl/yt-dlp escriben directo en destino).
  const cleanedParts = cleanOrphanPartFiles(destination);
  if (cleanedParts > 0)
    logger.info(`🧹 ${cleanedParts} archivo(s) .part huérfano(s) eliminado(s)`);

  // [PHASES.RECALC] Recálculo final
  emit({ type: "phase", name: PHASES.RECALC.name });
  const finalAudioFiles = listAudioFiles(destination);
  const finalMissingTracks = allTracks.filter(
    (t) => !trackFileInDestination(t, finalAudioFiles, destination),
  );

  const stillMissing = finalMissingTracks.length > 0;
  const criticalFailedUrls = stillMissing ? stillFailedUrls : [];
  const redundantFailedUrls = stillMissing ? [] : stillFailedUrls;

  const totalPistas = allTracks.length;
  const totalOk = totalPistas - finalMissingTracks.length;
  const totalFail = finalMissingTracks.length;

  // [#NEW-LYRICS-PROVIDERS] Snapshot post-run de letras + persistencia.
  //   1) Construimos el snapshot desde el disco (no solo del run actual).
  //   2) Podamos el store a los basenames vigentes (con .mp3 + .lrc).
  //   3) Mergeamos los providers frescos de este run.
  //   4) Guardamos.
  const lyricsSnapshot = buildLyricsSnapshot(
    destination,
    lyricsMap,
    lyricsStore,
  );
  lyricsStore.pruneTo(lyricsSnapshot.validKeys);
  lyricsStore.setMany(lyricsMap);

  // [#PASO3-CALIDAD] Reporte de calidad medido con ffprobe: lo
  // descargado en esta corrida (nuevo en disco o recuperado por
  // fallback) y la biblioteca completa. Nunca tumba la corrida.
  const runFiles = [
    ...new Set([
      ...finalAudioFiles.filter((f) => !initialAudioFiles.has(f)),
      ...[...recoveredFiles]
        .map((f) => path.relative(destination, f))
        .filter((f) => finalAudioFiles.includes(f)),
    ]),
  ];
  // [#MEJORAS-20-A2] Registrar en el índice lo descargado o
  // reutilizado EN esta corrida (runFiles). Lo preexistente no se
  // registra: podría ser una versión equivocada con nombre correcto
  // (El Clavo remix) y el índice la cementaría como song_id bueno.
  if (reuseEnabled && identityIndex) {
    for (const t of allTracks) {
      const file = trackFileInDestination(t, finalAudioFiles, destination);
      if (file && runFiles.includes(file)) {
        identityIndex.register(t, { file });
      }
    }
  }
  // [#MEJORAS-18] Desglose de las sin letra de esta corrida, por
  // motivo. Se calcula aquí (runFiles ya existe) y se usa en el
  // resumen SSE, en last-run.json y en las líneas de log.
  const lyricsMissingByReason = countLyricsMissingByReason(
    lyricsMissingReasons,
    runFiles,
    destination,
  );
  const lyricsMissingTotal =
    lyricsMissingByReason.rateLimited +
    lyricsMissingByReason.notFound +
    lyricsMissingByReason.unknown;
  const lyricsMissingLine =
    `Sin letra: ${lyricsMissingByReason.rateLimited} por rate-limit · ` +
    `${lyricsMissingByReason.notFound} sin letra en proveedores · ` +
    `${lyricsMissingByReason.unknown} motivo desconocido`;
  let qualityReport = null;
  try {
    qualityReport = await buildQualityReport({
      musicDir: destination,
      runFiles,
      reusedFiles: reusedTracks.map((t) => t.file),
      libraryFiles: finalAudioFiles,
      ...(ctx.probeFile ? { probeFile: ctx.probeFile } : {}),
      enriched: enrichedStats,
      lyricsMissingReasons,
      mediaTools: ctx.mediaTools ?? null,
      failed: finalMissingTracks.map((t) => ({
        name: trackDisplayName(t),
        reason: notFoundReasons.get(trackDisplayName(t)) ?? null,
        reasonCode:
          notFoundReasonCodes.get(trackDisplayName(t))?.reasonCode ?? null,
        retryAfterSec:
          notFoundReasonCodes.get(trackDisplayName(t))?.retryAfterSec ??
          null,
      })),
    });
  } catch (err) {
    logger.warn(`  ⚠️ Reporte de calidad omitido: ${err.message}`);
  }

  // [#FASE4-A8] La persistencia de los 5 archivos de estado vive en
  // el finally de run(): aunque una fase lance, los cachés y la
  // blacklist no pierden las actualizaciones de este run.

  // [#WEB-PROGRESS] Estado final por pista + resumen. El reporte en
  // disco (last-run.json) se escribe después de este emit y el runner
  // lo lee cuando run() resuelve; los stores se persisten en el
  // finally. La fuente es 'unknown' aquí: el runner conserva la
  // fuente real que ya llegó por los eventos de búsqueda.

// [#FIX-EXIT-CODE] Si la metadata falló en TODAS las entradas,
// allTracks queda vacío y totalFail es 0: antes el run reportaba
// éxito con "✔ Todas las pistas tienen archivo" y exit code 0,
// aunque no se descargó nada (spotdl save falló para todo). Ahora
// es un error explícito con exit code 1.
// [#FASE4-A13] Playlist con metadata OK pero 0 pistas → exit 2
// (vacía, no es éxito). La decisión vive en decideExitCode().
const metadataFailedEverywhere =
  validInputs.length > 0 &&
  totalPistas === 0 &&
  perJob.every((j) => j.metadataOk === false);

return {
  downloaded,
  skipped,
  perJob,
  allTracks,
  recovered,
  stillFailedUrls,
  skippedByBlacklist,
  autoBlacklisted,
  recoveredBySearch,
  stillNotFoundTracks,
  notFoundReasons,
  notFoundReasonCodes,
  deezerStats,
  metaSyncStats,
  finalMissingTracks,
  finalAudioFiles,
  lyricsSnapshot,
  totalPistas,
  totalOk,
  totalFail,
  metadataFailedEverywhere,
  stillMissing,
  criticalFailedUrls,
  redundantFailedUrls,
  qualityReport,
  // [#MEJORAS-18] Desglose de las sin letra, por motivo.
  lyricsMissingByReason,
  lyricsMissingTotal,
  lyricsMissingLine,
  reusedTracks,
  whisperStats,
};
}

function finalize(ctx, outcome) {
  const {
    config,
    emit,
    trackSources,
    validInputs,
    startedAt,
    startedAtIso,
    logDir,
    useSpotdlDownload,
    mutagenAvailable,
    coverMap,
    plainLyricsMap,
    destination,
  } = ctx;
  const {
    downloaded,
    skipped,
    perJob,
    allTracks,
    recovered,
    stillFailedUrls,
    skippedByBlacklist,
    autoBlacklisted,
    recoveredBySearch,
    stillNotFoundTracks,
    notFoundReasons,
    notFoundReasonCodes = new Map(),
    deezerStats,
    metaSyncStats,
    finalMissingTracks,
    finalAudioFiles,
    lyricsSnapshot,
    totalPistas,
    totalOk,
    totalFail,
    metadataFailedEverywhere,
    stillMissing,
    criticalFailedUrls,
    redundantFailedUrls,
    qualityReport,
    lyricsMissingByReason,
    lyricsMissingTotal,
    lyricsMissingLine,
    reusedTracks = [],
    whisperStats = null,
  } = outcome;

  // Bot-check de la corrida: conteo por pista final sin archivo +
  // estado del circuito. Va en summary SSE, last-run.json y como
  // errorCode de la operación cuando explica el fallo.
  const botCheckTracks = finalMissingTracks.filter(
    (t) =>
      notFoundReasonCodes.get(trackDisplayName(t))?.reasonCode ===
      YOUTUBE_BOT_CHECK,
  );
  const botCheckStatus = ctx.fallback?.botCheckStatus?.() ?? null;
  const youtubeBotCheck =
    botCheckTracks.length > 0 || botCheckStatus?.open
      ? {
          reasonCode: YOUTUBE_BOT_CHECK,
          tracks: botCheckTracks.length,
          retryAfterSec:
            botCheckStatus?.retryAfterSec ??
            Math.max(
              0,
              ...botCheckTracks.map(
                (t) =>
                  notFoundReasonCodes.get(trackDisplayName(t))
                    ?.retryAfterSec ?? 0,
              ),
            ),
          retryAt: botCheckStatus?.retryAt ?? null,
          circuitOpen: Boolean(botCheckStatus?.open),
          cooldownMs: botCheckStatus?.cooldownMs ?? null,
          message: botCheckMessage({
            retryAfterSec: botCheckStatus?.retryAfterSec ?? null,
          }),
        }
      : null;

  emit({ type: "phase", name: PHASES.REPORT.name });
  for (const t of allTracks) {
    const file = trackFileInDestination(t, finalAudioFiles, destination);
    const ok = file !== null;
    const failure = ok
      ? null
      : notFoundReasonCodes.get(trackDisplayName(t));
    emit(trackEvent({
      title: t.name,
      artists: artistsOf(t),
      status: ok ? "ok" : "failed",
      // Sin archivo: razón/código de la fase de búsqueda si los
      // hay; si no, reason null y el runner pone "sin archivo".
      reason: ok
        ? null
        : (notFoundReasons.get(trackDisplayName(t)) ?? null),
      reasonCode: failure?.reasonCode ?? null,
      retryAfterSec: failure?.retryAfterSec ?? null,
      lyrics: file ? Boolean(lyricsSnapshot.snapshot[file]) : false,
      file,
      coverUrl: t.cover_url ?? null,
      progress: ok ? 100 : null,
    }));
  }
  const official = [...trackSources.values()].filter(
    (s) => s === "official",
  ).length;
  const reuploads = [...trackSources.values()].filter(
    (s) => s === "reupload",
  ).length;
  // [#FASE0-REPORTE] Letras de ESTA corrida (pistas del run con
  // .lrc) vs biblioteca completa: antes un solo numero mezclaba
  // ambas y el log decia "278/57".
  const lyricsThisRun = allTracks.filter((t) => {
    const file = trackFileInDestination(t, finalAudioFiles, destination);
    return file && lyricsSnapshot.snapshot[file];
  }).length;
  const lyricsLibraryLine =
    `Letras en biblioteca (.lrc): ${lyricsSnapshot.count}/${lyricsSnapshot.libraryAudioFiles ?? lyricsSnapshot.count}`;
  emit({
    type: "summary",
    summary: {
      total: totalPistas,
      ok: totalOk,
      failed: totalFail,
      withLyrics: lyricsThisRun,
      lyricsMissingByReason,
      official,
      reuploads,
      youtubeBotCheck,
      mediaTools: ctx.mediaTools ?? null,
    },
  });
  emit({ type: "line", text: `Pistas totales:              ${totalPistas}`, level: "info" });
  emit({ type: "line", text: `Pistas con archivo:          ${totalOk}`, level: "info" });
  emit({ type: "line", text: `Pistas sin archivo:          ${totalFail}`, level: "info" });
  emit({ type: "line", text: `Letras de esta corrida (.lrc): ${lyricsThisRun}/${totalOk}`, level: "info" });
  if (lyricsMissingTotal > 0)
    emit({ type: "line", text: lyricsMissingLine, level: "info" });
  emit({ type: "line", text: lyricsLibraryLine, level: "info" });

  // [PHASES.REPORT] Resumen
  logger.info("─────────── OPERACIONES ───────────");
  // [#NEW-SPOTDL-SKIP] Si spotdl download está deshabilitado, mostrarlo
  // explícitamente en lugar de "Descargadas (spotdl): 0" (que induce a
  // error: parece que spotdl falló, cuando en realidad se saltó).
  if (useSpotdlDownload) {
    logger.info(`✔ Descargadas (spotdl):      ${downloaded}`);
    logger.info(`⏭ Ya existían:               ${skipped}`);
  } else {
    logger.info(
      `⏭ Descargadas (spotdl):      deshabilitado (use_spotdl_download=false)`,
    );
  }
  if (reusedTracks.length > 0)
    logger.info(`♻️ Reutilizadas (biblioteca local): ${reusedTracks.length}`);
  logger.info(`↻ Recuperadas por URL:       ${recovered}`);
  logger.info(`🔍 Recuperadas por búsqueda: ${recoveredBySearch}`);
  if (config.get("deezer.enabled", false)) {
    logger.info(
      `🎧 Upgrade Deezer:           ${deezerStats.upgraded} mejoradas`,
    );
    if (deezerStats.aborted)
      logger.warn(`⚠️ Deezer abortado por licencia insuficiente`);
  }
  logger.info(`✖ URLs fallidas con yt-dlp:  ${stillFailedUrls.length}`);
  if (skippedByBlacklist.length > 0)
    logger.info(`⏭ URLs saltadas (blacklist): ${skippedByBlacklist.length}`);
  if (autoBlacklisted.length > 0) {
    logger.info(`🚫 Auto-blacklisteadas este run: ${autoBlacklisted.length}`);
    for (const { url, reason } of autoBlacklisted)
      logger.info(`  - ${extractVideoId(url)} (${reason})`);
  }

  logger.info("──────── ESTADO POR PISTA ────────");
  logger.info(`Pistas totales:              ${totalPistas}`);
  logger.info(`Pistas con archivo:          ${totalOk}`);
  logger.info(`Pistas sin archivo:          ${totalFail}`);
  // [#NEW-LYRICS-PROVIDERS] Visibilidad explícita del estado de letras
  // (post-run, no "descargadas este run").
  logger.info(`Letras de esta corrida (.lrc): ${lyricsThisRun}/${totalOk}`);
  if (lyricsMissingTotal > 0) logger.info(lyricsMissingLine);
  logger.info(lyricsLibraryLine);

  if (redundantFailedUrls.length > 0) {
    logger.info(
      `ℹ️ ${redundantFailedUrls.length} URL(s) fallaron pero su pista ya se recuperó por otra vía:`,
    );
    for (const u of redundantFailedUrls) logger.info(`  - ${u}`);
  }
  if (criticalFailedUrls.length > 0) {
    logger.warn("URLs irrecuperables (pista sin archivo):");
    for (const u of criticalFailedUrls) logger.warn(`  - ${u}`);
  }
  if (stillNotFoundTracks.length > 0) {
    logger.warn("Pistas sin encontrar:");
    for (const t of stillNotFoundTracks) logger.warn(`  - ${t}`);
  }

  const exitCode = decideExitCode({
    validInputs,
    totalPistas,
    totalFail,
    metadataFailedEverywhere,
  });

  // [#PASO3-CALIDAD] Resumen en consola + logs/quality-report.json.
  if (qualityReport) {
    logger.info(formatQualityReport(qualityReport));
    try {
      const qualityFile = writeQualityReport(qualityReport, logDir);
      logger.info(`Reporte de calidad guardado en: ${qualityFile}`);
    } catch (err) {
      logger.warn(`No se pudo guardar el reporte de calidad: ${err.message}`);
    }
  }

  // [#MEJORAS-1] Error estructurado en last-run.json: si la metadata
  // falló en todas las entradas, el código es el de metadata; si la
  // playlist salió vacía, PLAYLIST_EMPTY. Nunca error sin código.
  const metadataError = perJob.find((job) => job.metadataError)?.metadataError ?? null;
  const errorCode = metadataFailedEverywhere
    ? (metadataError?.code ?? "METADATA_UNKNOWN")
    : exitCode === 2
      ? "PLAYLIST_EMPTY"
      : youtubeBotCheck && totalFail > 0
        ? YOUTUBE_BOT_CHECK
        : null;
  const errorDetail = metadataFailedEverywhere
    ? (metadataError?.detail ?? "No se pudo leer la metadata de ninguna entrada.")
    : exitCode === 2
      ? "La playlist se leyó bien pero no trae pistas."
      : youtubeBotCheck && totalFail > 0
        ? `${youtubeBotCheck.tracks} pista(s) quedaron sin descargar por bot-check de YouTube. ${youtubeBotCheck.message}`
        : null;

  writeReport({
    version: 1,
    partial: false,
    startedAt: startedAtIso,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    exitCode,
    timestamp: new Date().toISOString(),
    summary: {
      downloaded,
      skipped,
      reused: reusedTracks.length,
      reusedTracks,
      // [#MEJORAS-26] Reputación de canales de esta corrida
      // (null si está apagada). Aditivo: nadie depende de su forma.
      sourceReputation: ctx.fallback?.reputationReport?.() ?? null,
      youtubeBotCheck,
      mediaTools: ctx.mediaTools ?? null,
      // [#MEJORAS-21] .lrc generados con Whisper en esta corrida.
      whisper: whisperStats,
      recovered,
      recoveredBySearch,
      deezerUpgraded: deezerStats.upgraded,
      deezerFailed: deezerStats.failed,
      deezerAborted: deezerStats.aborted,
      // [#FASE4-M15] Sync de metadata (spotdl meta): ok/failed/skipped.
      metaSync: metaSyncStats,
      totalPistas,
      totalOk,
      totalFail,
      failedUrls: stillFailedUrls.length,
      redundantFailedUrls: redundantFailedUrls.length,
      skippedByBlacklist: skippedByBlacklist.length,
      autoBlacklisted: autoBlacklisted.length,
      // [#NEW-LYRICS-PROVIDERS] Ahora refleja "archivos con .lrc en disco"
      // (snapshot post-run), no "letras descargadas este run".
      lyricsWithProvider: lyricsThisRun,
      lyricsInLibrary: lyricsSnapshot.count,
      libraryAudioFiles: lyricsSnapshot.libraryAudioFiles ?? null,
      // [#FASE3-M9] Letras planas (sin sincronizar): no cuentan como
      // .lrc y van en su propio mapa (plainLyricsByFile).
      plainLyrics: plainLyricsMap.size,
      // [#MEJORAS-18] Sin letra de esta corrida, por motivo (misma
      // fuente que el desglose del reporte de calidad).
      lyricsMissingByReason,
      // [#FASE3-A18] Si mutagen falta, el reporte lo dice: el run
      // siguió, pero sin re-etiquetado.
      mutagenAvailable,
      // [#NEW-SPOTDL-SKIP] Marca explícita para que quien lea el JSON
      // entienda por qué `downloaded=0` y `recoveredBySearch` es alto.
      spotdlDownloadSkipped: !useSpotdlDownload,
      // [#PASO3-CALIDAD] Resumen compacto; detalle en quality-report.json.
      quality: qualityReport
        ? {
            ffprobeAvailable: qualityReport.ffprobeAvailable,
            ffmpegAvailable: qualityReport.ffmpegAvailable ?? null,
            mediaTools: qualityReport.mediaTools ?? ctx.mediaTools ?? null,
            run: {
              tracks: qualityReport.run.tracks,
              downloaded: qualityReport.run.downloaded ?? qualityReport.run.tracks,
              reused: qualityReport.run.reused ?? 0,
              measured: qualityReport.run.measured,
              averageKbps: qualityReport.run.averageKbps,
              medianKbps: qualityReport.run.medianKbps,
              distribution: qualityReport.run.distribution,
              codecs: qualityReport.run.codecs,
              worst: qualityReport.run.worst,
              lyrics: qualityReport.run.lyrics,
              enriched: qualityReport.run.enriched,
            },
            library: {
              tracks: qualityReport.library.tracks,
              measured: qualityReport.library.measured,
              averageKbps: qualityReport.library.averageKbps,
              medianKbps: qualityReport.library.medianKbps,
              distribution: qualityReport.library.distribution,
              codecs: qualityReport.library.codecs,
            },
          }
        : null,
    },
    stillFailedUrls,
    criticalFailedUrls,
    skippedByBlacklist,
    autoBlacklisted: autoBlacklisted.map(({ url, reason }) => ({
      url,
      videoId: extractVideoId(url),
      reason,
    })),
    stillNotFoundTracks,
    // [#NEW-LYRICS-PROVIDERS] Snapshot completo (run actual + persistidos).
    lyricsByFile: lyricsSnapshot.snapshot,
    // [#FASE3-M9] Letras planas por archivo (basename -> proveedor).
    plainLyricsByFile: Object.fromEntries(plainLyricsMap),
    // [#FASE3-M10] Estado de la portada por archivo: "spotify",
    // "kept-youtube-thumbnail" o "none".
    coverByFile: Object.fromEntries(coverMap),
    missingTracks: finalMissingTracks.map((t) => ({
      key: trackKeyOf(t),
      song_id: t.song_id ?? null,
      name: t.name,
      artists: t.artists,
      // [#FASE4-M7] Motivo del último intento (búsqueda); null si la
      // pista no llegó a la fase de búsqueda.
      reason: notFoundReasons.get(trackDisplayName(t)) ?? null,
      reasonCode:
        notFoundReasonCodes.get(trackDisplayName(t))?.reasonCode ?? null,
      retryAfterSec:
        notFoundReasonCodes.get(trackDisplayName(t))?.retryAfterSec ?? null,
    })),
    youtubeBotCheck,
    mediaTools: ctx.mediaTools ?? null,
    perJob,
    metadataError,
    errorCode,
    errorDetail,
  }, logDir);

  if (metadataFailedEverywhere) {
    logger.error(
      "No se pudo leer la metadata de ninguna entrada (spotdl save falló para todas). Nada que descargar.",
    );
    emit({ type: "line", text: "No se pudo leer la metadata de ninguna entrada (spotdl save falló para todas). Nada que descargar.", level: "error" });
  } else if (totalFail > 0) {
    logger.error(`Terminado con ${totalFail} pista(s) sin archivo.`);
    emit({ type: "line", text: `Terminado con ${totalFail} pista(s) sin archivo.`, level: "error" });
  } else if (exitCode === 2) {
    logger.error("Playlist vacía: la metadata se leyó bien pero no trae pistas. Nada que descargar.");
    emit({ type: "line", text: "Playlist vacía: la metadata se leyó bien pero no trae pistas. Nada que descargar.", level: "error" });
  } else {
    logger.info("✔ Todas las pistas tienen archivo.");
    emit({ type: "line", text: "✔ Todas las pistas tienen archivo.", level: "info" });
  }
  // [#MEJORAS-23] Resumen por pista para el vigía (backoff por
  // song_id) sin obligarlo a releer last-run.json.
  return {
    exitCode,
    summary: {
      totalPistas,
      totalOk,
      totalFail,
      reused: reusedTracks.length,
      reusedTracks,
      youtubeBotCheck,
      mediaTools: ctx.mediaTools ?? null,
      missingTracks: finalMissingTracks.map((t) => ({
        key: trackKeyOf(t),
        song_id: t.song_id ?? null,
        name: t.name,
        reason: notFoundReasons.get(trackDisplayName(t)) ?? null,
        reasonCode:
          notFoundReasonCodes.get(trackDisplayName(t))?.reasonCode ?? null,
        retryAfterSec:
          notFoundReasonCodes.get(trackDisplayName(t))?.retryAfterSec ??
          null,
      })),
    },
  };
}
