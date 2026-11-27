// src/orchestrator.js
import path from "node:path";
import fs from "node:fs";
// [#MEJORA-3] importamos spawnSync para reemplazar execSync sin timeout.
import { spawnSync } from "node:child_process";

import { checkProxyHealth } from "./utils/proxyHealth.js";
import { getConfig } from "./config.js";
import logger from "./logger.js";
import AppError from "./errors/AppError.js";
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
import LyricsFetcher, { validateLrc } from "./utils/LyricsFetcher.js";
import KnownFailedUrls, {
  classifyYtDlpFailure,
} from "./utils/KnownFailedUrls.js";
import {
  listAudioFiles,
  cleanOrphanThumbnails,
  cleanOrphanPartFiles,
  renameWithRetry,
  sanitizeFileName,
} from "./utils/files.js";
import { attachLyrics } from "./utils/lyrics.js";
import MetaSyncHealth from "./utils/MetaSyncHealth.js";
// [#MEJORA-CACHE] Caché persistente entre runs.
import PersistentCache from "./utils/PersistentCache.js";
// [#NEW-LYRICS-PROVIDERS] Persistencia del proveedor de letras por archivo.
import LyricsProviderStore from "./utils/LyricsProviderStore.js";
// [#FIX-DEEZER-VERIFY] Verificación del reemplazo antes de borrar el original.
import { verifyReplacementFile } from "./deezer/verifyReplacement.js";
import { effectiveQuality } from "./deezer/scoring.js";

// [#FIX-TESTS] La config se instancia bajo demanda (getConfig) y
// run() puede inyectar otra: antes el import eager de config.js
// impedía testear cualquier módulo que la importara.
let config = getConfig();

const EMPTY_STATS = () => ({ downloaded: [], skipped: [], failed: [] });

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

// [#MEJORA-3] Antes usaba execSync (sin timeout) → si python estaba
// corrupto o "python -m spotdl --version" se colgaba, bloqueaba el event
// loop entero. Ahora spawnSync con timeout duro de 10s y mensaje claro.
//
// [#NEW-SPOTDL-SKIP] Seguimos necesitando spotdl aunque saltemos la fase
// de download: SpotifyMetadata usa `spotdl save` y syncMetadataPhase usa
// `spotdl meta`. Si en el futuro se independiza la metadata, revisar esto.
function ensureSpotdl(pythonExecutable) {
  const result = spawnSync(pythonExecutable, ["-m", "spotdl", "--version"], {
    stdio: "pipe",
    timeout: 10_000,
  });

  const ok = !result.error && result.status === 0;
  if (ok) return;

  if (result.error?.code === "ETIMEDOUT") {
    throw new AppError(
      "spotdl tardó más de 10s en responder. Revisa tu instalación de Python.",
      "SPOTDL_TIMEOUT",
    );
  }
  throw new AppError(
    "SpotDL no está instalado o no responde. Instálalo con: pip install spotdl",
    "SPOTDL_NOT_FOUND",
  );
}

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
  { downloader, metadata, destination, concurrency, onProgress, signal },
) {
  const emit = createProgressEmitter(onProgress);
  // [#NEW-SPOTDL-SKIP] Leemos el flag una sola vez por run. Si está en
  // false, saltamos por completo la invocación a spotdl download y
  // devolvemos stats vacíos. La fase 4 (fallback por búsqueda) verá
  // TODAS las pistas como "faltantes" y las resolverá vía yt-dlp.
  const useSpotdl = config.get("spotify.use_spotdl_download", false);
  const queue = new DownloadQueue(concurrency, { signal });

  // [#FIX-URLS] `inputs` ya son SpotifyUrl validados en run()
  // (las inválidas se listaron y se ignoraron). La fuente es la URL
  // CANÓNICA (sin ?si=...): misma playlist, misma clave de caché.
  const tasks = inputs.map((spotify) => {
    const source = spotify.canonical();

    // [#FIX-QUEUE-TIMEOUT] Pasamos timeout explícito por tarea para que
    // metadata.fetch (timeout interno 30 min) pueda terminar sin que el
    // DownloadQueue lo mate a los 20 min. Ver constante arriba.
    return queue.add(
      async (signal) => {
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
        try {
          metadataTracks = await metadata.fetch(source, signal);
          logger.info(`  ${metadataTracks.length} pista(s) detectada(s).`);
          emit({ type: "line", text: `  ${metadataTracks.length} pista(s) detectada(s).`, level: "info" });
        } catch (err) {
          metadataOk = false;
          logger.warn(`  No se pudieron leer metadatos: ${err.message}`);
          emit({ type: "line", text: `  No se pudieron leer metadatos: ${err.message}`, level: "warn" });
        }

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
            stats: EMPTY_STATS(),
          };
        }

        try {
          const result = await downloader.download(source, destination, signal);
          return { ...result, source, metadataTracks, metadataOk };
        } catch (err) {
          // [#FIX-CRITICAL] Antes, si downloader.download() lanzaba (timeout
          // de spotdl, crash, etc.), perdíamos metadataTracks y TODAS las
          // fases siguientes fallaban silenciosamente:
          //   - no había allTracks → fase 4 no recuperaba por búsqueda
          //   - recoveredFiles quedaba vacío → fase 7 no sincronizaba
          // Ahora adjuntamos metadataTracks al error para preservar el
          // pipeline. summarizeResults lo extrae de r.reason.
          err.metadataTracks = metadataTracks;
          err.metadataOk = metadataOk;
          err.source = source;
          throw err;
        }
      },
      { timeoutMs: DOWNLOAD_TASK_TIMEOUT_MS },
    );
  });

  return Promise.allSettled(tasks);
}

// ─────────────────────────────────────────────
// FASE 2: Resumen preliminar
// ─────────────────────────────────────────────
function summarizeResults(results) {
  let downloaded = 0;
  let skipped = 0;
  const perJob = [];
  const allFailedUrls = [];

  for (const r of results) {
    let stats,
      source = null,
      metadataTracks = [];

    let metadataOk = true;
    if (r.status === "fulfilled") {
      stats = r.value.stats ?? EMPTY_STATS();
      source = r.value.source ?? null;
      metadataTracks = r.value.metadataTracks ?? [];
      metadataOk = r.value.metadataOk ?? true;
    } else {
      stats = r.reason?.stats ?? EMPTY_STATS();
      // [#FIX-CRITICAL] Recuperar source y metadataTracks del error
      // que ahora adjuntamos en downloadPhase. Sin esto, un timeout de
      // spotdl dejaba allTracks=[] → fases 3, 4, 5, 7 sin hacer nada.
      source = r.reason?.source ?? r.reason?.url ?? null;
      metadataTracks = r.reason?.metadataTracks ?? [];
      metadataOk = r.reason?.metadataOk ?? true;
      logger.error(`✖ ${r.reason?.message ?? r.reason}`);
    }

    if (stats.failedUrls?.length) allFailedUrls.push(...stats.failedUrls);
    downloaded += stats.downloaded.length;
    skipped += stats.skipped.length;

    perJob.push({ status: r.status, source, stats, metadataTracks, metadataOk });
  }

  const seenKeys = new Set();
  const allTracks = [];
  for (const job of perJob) {
    for (const t of job.metadataTracks ?? []) {
      const key = `${(t.artist || (t.artists || []).join(",")).toLowerCase()}::${(
        t.name || ""
      ).toLowerCase()}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      allTracks.push(t);
    }
  }

  return { downloaded, skipped, perJob, allFailedUrls, allTracks };
}

// ─────────────────────────────────────────────
// Helper: renombrado consistente para fallback por URL
// ─────────────────────────────────────────────
async function renameForUrlFallback(file, allTracks, destination) {
  if (!file || !fs.existsSync(file)) return { file, track: null };

  const filename = path.basename(file);
  const match = allTracks.find((t) => trackMatchesFile(t, filename));
  if (!match) return { file, track: null };

  const artists = match.artists?.length
    ? match.artists.join(", ")
    : match.artist || "Unknown";
  const expectedBase = sanitizeFileName(`${artists} - ${match.name}`);
  const ext = path.extname(file);
  const expectedPath = path.join(destination, expectedBase + ext);

  if (path.basename(file) === expectedBase + ext)
    return { file, track: match };
  if (fs.existsSync(expectedPath)) return { file, track: match };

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
    return { file: expectedPath, track: match };
  } catch (err) {
    logger.warn(`  ⚠️ No se pudo renombrar: ${err.message}`);
    return { file, track: match };
  }
}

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
    `↻ Reintentando ${toRetry.length} URL(s) con yt-dlp (concurrencia 2)...`,
  );
  emit({ type: "line", text: `↻ Reintentando ${toRetry.length} URL(s) con yt-dlp (concurrencia 2)...`, level: "info" });
  const queue = new DownloadQueue(2, { signal });

  const retryTasks = toRetry.map((entry) =>
    queue.add(
      async (signal) => {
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
          logger.debug(
            `  ℹ️ No se pudo sondear ${url} (${err.message}); se descarga como antes`,
          );
        }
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
          const result = await fallback.download(url, destination, signal);
          return { url, ok: true, file: result.file };
        } catch (err) {
          const reason = classifyYtDlpFailure(err.tail || err.message || "");
          return { url, ok: false, error: err.message, reason };
        }
      },
      // [#FIX-QUEUE-TIMEOUT] Timeout explícito: 1 descarga yt-dlp son
      // hasta 3 intentos × 5 min. Antes usaba el default de 20 min
      // sin cancelar el trabajo real.
      { timeoutMs: 20 * 60_000 },
    ),
  );

  const retryResults = await Promise.allSettled(retryTasks);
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
        const { file: finalFile, track: matchedTrack } =
          await renameForUrlFallback(r.value.file, allTracks, destination);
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
          destination,
          splitArtistTitle,
        });
        if (attachResult?.provider) {
          if (attachResult.plain) {
            plainLyricsMap.set(path.basename(finalFile), attachResult.provider);
          } else {
            lyricsMap.set(path.basename(finalFile), attachResult.provider);
          }
          embedLyricsInTags(finalFile, matchedTrack, attachResult, fallback);
        }
        if (matchedTrack) {
          emit({
            type: "track",
            track: {
              title: matchedTrack.name,
              artists: matchedTrack.artists?.length
                ? matchedTrack.artists
                : matchedTrack.artist
                  ? [matchedTrack.artist]
                  : [],
              status: "ok",
              source: "unknown",
              lyrics: Boolean(attachResult?.provider),
              file: path.basename(finalFile),
              reason: null,
            },
          });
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
// FASE 4: Fallback por búsqueda
// ─────────────────────────────────────────────
async function searchFallbackPhase(
  missingTracks,
  { fallback, destination, lyricsFetcher, recoveredFiles, lyricsMap, coverMap, plainLyricsMap, onProgress, signal },
) {
  const emit = createProgressEmitter(onProgress);
  let recoveredBySearch = 0;
  const stillNotFoundTracks = [];

  if (missingTracks.length === 0) {
    return { recoveredBySearch, stillNotFoundTracks, notFoundReasons };
  }

  logger.info(
    `🔍 Buscando ${missingTracks.length} pista(s) faltante(s) en YouTube...`,
  );
  emit({ type: "line", text: `🔍 Buscando ${missingTracks.length} pista(s) faltante(s) en YouTube...`, level: "info" });
  const queue = new DownloadQueue(2, { signal });

  const searchTasks = missingTracks.map((track) => {
    const artists = track.artists?.length
      ? track.artists.join(", ")
      : track.artist || "Unknown";
    const fullName = `${artists} - ${track.name}`;

    // [#FIX-QUEUE-TIMEOUT] Timeout explícito de 50 min: una
    // búsqueda puede tardar hasta ~48 min (3 queries × (búsqueda 60s +
    // 3 intentos yt-dlp × 5 min)). Antes usaba el default de 20 min y
    // el orquestador registraba "?" como pista no encontrada mientras
    // el proceso fantasma seguía descargando.
    return queue.add(async (signal) => {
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
        const result = await fallback.searchAndDownload(
          fullName,
          destination,
          metaFromTrack(track),
          signal,
        );

        if (result.file && fs.existsSync(result.file)) {
          const ext = path.extname(result.file);
          const expectedBase = sanitizeFileName(`${artists} - ${track.name}`);
          const expectedPath = path.join(destination, expectedBase + ext);
          const currentBase = path.basename(result.file, ext);

          if (currentBase !== expectedBase && !fs.existsSync(expectedPath)) {
            try {
              await renameWithRetry(result.file, expectedPath);
              result.file = expectedPath;
              logger.info(`  📁 Renombrado → ${expectedBase}${ext}`);
            } catch (err) {
              logger.warn(`  ⚠️ No se pudo renombrar: ${err.message}`);
            }
          }
          recoveredFiles.add(result.file);
        }
        // [#WEB-PROGRESS] La autoridad del elegido viaja al evento de
        // pista: sin ella, sourceFromAuthority(undefined) = "unknown"
        // aunque el video fuera del canal oficial.
        return { fullName, ok: true, track, file: result.file, authority: result.authority, cover: result.cover ?? null };
      } catch (err) {
        return { fullName, ok: false, track, error: err.message };
      }
    }, { timeoutMs: 50 * 60_000 });
  });

  const searchResults = await Promise.allSettled(searchTasks);
  // [#FASE4-M7] Mapa fullName → motivo de fallo, para el reporte
  // (missingTracks[].reason). Y se itera con índice: si la tarea fue
  // rechazada, r.value no existe y antes se registraba "?" como pista.
  const notFoundReasons = new Map();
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
          .saveLrc(artist, title, destination, base, {
            duration: r.value.track?.duration,
          })
          .catch(() => ({ provider: null, path: null }));
        if (attachResult?.provider && r.value.file) {
          if (attachResult.plain) {
            plainLyricsMap.set(path.basename(r.value.file), attachResult.provider);
          } else {
            lyricsMap.set(path.basename(r.value.file), attachResult.provider);
          }
          embedLyricsInTags(r.value.file, r.value.track, attachResult, fallback);
          lyricsOk = true;
        }
      }
      const st = r.value.track ?? null;
      emit({
        type: "track",
        track: {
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
          reason: null,
        },
      });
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
      notFoundReasons.set(name, reason || "sin match aceptable");
      emit({
        type: "track",
        track: {
          title: ft?.name ?? name,
          artists: ft?.artists?.length
            ? ft.artists
            : ft?.artist
              ? [ft.artist]
              : [],
          status: "failed",
          source: "unknown",
          lyrics: false,
          file: null,
          reason: reason || "sin match aceptable",
        },
      });
    }
  }

  return { recoveredBySearch, stillNotFoundTracks };
}

// ─────────────────────────────────────────────
// FASE 5: Upgrade a Deezer
// ─────────────────────────────────────────────
async function deezerUpgradePhase(
  allTracks,
  { deezerDownloader, destination, lyricsMap, signal },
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

  const queue = new DownloadQueue(2, { signal });
  let aborted = false;
  let upgraded = 0;
  let skipped = 0;
  let failed = 0;

  const tasks = allTracks.map((track) =>
    queue.add(async () => {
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
          destination,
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

        const oldLrc = path.join(destination, `${baseName}.lrc`);
        if (fs.existsSync(oldLrc)) {
          lyricsMap.set(path.basename(result.file), "deezer");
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
    }),
  );

  const results = await Promise.allSettled(tasks);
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

// ─────────────────────────────────────────────
// FASE 6: Letras (PARALELIZADA)
// ─────────────────────────────────────────────
async function lyricsPhase(
  allTracks,
  { destination, lyricsFetcher, lyricsMap, plainLyricsMap, fallback, concurrency = 3, onProgress, signal },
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
    }
  }

  if (pending.length === 0) {
    logger.debug("  ⏭ Todas las pistas ya tienen .lrc");
    return;
  }

  logger.info(
    `🎵 Buscando letras para ${pending.length} archivo(s) sin .lrc (concurrencia ${concurrency})...`,
  );
  emit({ type: "line", text: `🎵 Buscando letras para ${pending.length} archivo(s) sin .lrc (concurrencia ${concurrency})...`, level: "info" });

  const queue = new DownloadQueue(concurrency, { signal });

  const tasks = pending.map((file) =>
    queue.add(async () => {
      const lrcPath = path.join(destination, file.replace(/\.[^.]+$/, ".lrc"));
      if (fs.existsSync(lrcPath)) return { file, provider: null };

      const attachResult = await attachLyrics({
        filePath: path.join(destination, file),
        tracks: allTracks,
        trackMatchesFile,
        lyricsFetcher,
        destination,
        splitArtistTitle,
      });
      return {
        file,
        provider: attachResult?.provider ?? null,
        plain: attachResult?.plain ?? false,
        lyricsPath: attachResult?.path ?? null,
      };
    }),
  );

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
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
}

// ─────────────────────────────────────────────
// FASE 7: Sync metadatos
// ─────────────────────────────────────────────
// [#FIX-CREDS] `spotdl meta` corre SIN --client-id/--client-secret.
// Motivo: spotdl tiene un bug interno y NO pasa las credenciales al
// invocar su librería (lo confirmó Arturo: "no se pasaban por un bug
// interno de la librería de spotdl"), así que pasarlas era inútil Y
// peligroso: el secret quedaba visible con `ps` para cualquier proceso
// local. Las variables SPOTIFY_CLIENT_ID/SECRET se mantienen en config
// por si la librería lo corrige, pero el proyecto no las usa.
async function syncMetadataPhase(recoveredFiles, { processFactory, health, signal }) {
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

  const queue = new DownloadQueue(3, { signal });
  let okMeta = 0;
  let failMeta = 0;
  // [#FASE4-M15] Tareas saltadas por bailOut (timeout) o por archivo
  // que ya no existe: antes no se contaban en ningún lado.
  let skippedMeta = 0;
  let bailOut = false;
  let sawTimeout = false;

  const tasks = [...recoveredFiles].map((filePath) =>
    queue.add(async (signal) => {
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
    }),
  );

  await Promise.allSettled(tasks);
  logger.info(`✔ Metadatos: ${okMeta} OK, ${failMeta} con error, ${skippedMeta} saltados.`);

  if (okMeta > 0) {
    health.recordSuccess();
  } else if (sawTimeout && failMeta > 0) {
    health.recordFailure();
  }
  return { ok: okMeta, failed: failMeta, skipped: skippedMeta };
}

// ─────────────────────────────────────────────
// FASE 8: Reporte
// ─────────────────────────────────────────────
// [#MEJORA-1] Escritura atómica: antes writeFileSync truncaba el archivo
// y si el proceso moría a mitad (SIGKILL, disco lleno), last-run.json
// quedaba corrupto y el siguiente run crasheaba al parsear.
function writeReport(payload) {
  const logDir = config.get("paths.log");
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
// Recorre destination y arma el mapa basename(.mp3) → provider para TODOS
// los archivos que tienen .lrc en disco, sin importar en qué run se
// generaron. Fuentes del provider, en orden de prioridad:
//   1) lyricsMap   → el run actual acaba de escribirla (dato fresco)
//   2) lyricsStore → mapping persistido de runs anteriores
//   3) "unknown"   → el .lrc existe pero no sabemos de dónde salió
//
// Devuelve además el set de basenames "vigentes" (con .mp3 + .lrc), que
// el store usa para podarse.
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

  return { snapshot, validKeys, count: Object.keys(snapshot).length };
}

// ─────────────────────────────────────────────
// [#WEB-PROGRESS] Progreso para la web (SSE).
//
// `run()` acepta un `onProgress` opcional. Sin él, el comportamiento es
// idéntico al CLI: el emisor es un no-op. El callback nunca tumba el
// run: si lanza, se traga el error. Formas de evento:
//   { type: 'line', text, level } — línea de terminal (mismo texto que
//                                   el CLI loguea)
//   { type: 'track', track }      — resultado por pista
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
export async function run(
  inputs,
  { config: configOverride, onProgress, signal } = {},
) {
  // [#FIX-TESTS] Config inyectable (tests y futuros callers).
  if (configOverride) config = configOverride;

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
  ensureSpotdl(pythonExecutable);

  // [#FASE3-A18] Chequeo de mutagen al arrancar: sin él no hay
  // re-etiquetado (los tags quedan con los del video de YouTube).
  // El run sigue, pero el reporte lo dice explícitamente (no un
  // warn-once por instancia que se pierde en el log).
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

  const processFactory = new ProcessFactory(pythonExecutable, ["-m", "spotdl"]);

  // [#MEJORA-CACHE] Cachés persistentes entre runs. Se crean ANTES de
  // instanciar SpotifyMetadata y YtDlpFallback para inyectarlos.
  const logDir = config.get("paths.log");
  const metadataCache = new PersistentCache({
    filePath: path.join(logDir, "metadata-cache.json"),
    logger,
    ttlMs: config.get("spotify.metadata_cache_ttl_ms", 24 * 3600 * 1000),
    maxEntries: 200,
  });
  const searchCache = new PersistentCache({
    filePath: path.join(logDir, "search-cache.json"),
    logger,
    ttlMs: config.get("spotify.search_cache_ttl_ms", 7 * 24 * 3600 * 1000),
    maxEntries: 500,
  });
  if (metadataCache.size > 0 || searchCache.size > 0) {
    logger.info(
      `💾 Cachés cargados: metadata=${metadataCache.size}, search=${searchCache.size}`,
    );
  }

  const metadata = new SpotifyMetadata({
    processFactory,
    logger,
    diskCache: metadataCache,
  });
  const downloader = new SpotifyDownloader({ processFactory, config, logger });
  const deezerDownloader = new DeezerDownloader({ config, logger });
  const fallback = new YtDlpFallback({
    config,
    logger,
    diskCache: searchCache,
    pythonExecutable,
  });
  const lyricsFetcher = new LyricsFetcher(logger, config);

  const knownFailedUrls = new KnownFailedUrls({
    logDir: config.get("paths.log"),
    logger,
    ttlMs: config.get(
      "spotify.known_failed_urls_ttl_ms",
      30 * 24 * 3600 * 1000,
    ),
    maxEntries: config.get("spotify.known_failed_urls_max", 500),
  });
  // [#FIX-META-HEALTH] Estado persistente de salud de `spotdl meta`.
  const metaSyncHealth = new MetaSyncHealth({
    logDir: config.get("paths.log"),
    logger,
  });
  // [#NEW-LYRICS-PROVIDERS] Mapping persistente basename → provider de letra.
  const lyricsStore = new LyricsProviderStore({
    logDir: config.get("paths.log"),
    logger,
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
      ["knownFailedUrls", knownFailedUrls],
      ["lyricsStore", lyricsStore],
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

  let exitCode = 1;
  try {
    // Fase 1: descarga principal (con las URLs ya validadas)
    emit({ type: "phase", name: "download" });
    const results = await downloadPhase(validInputs, {
      downloader,
      metadata,
      destination,
      concurrency,
      onProgress: emit,
      signal,
    });

    // Fase 2: resumen preliminar
    const { downloaded, skipped, perJob, allFailedUrls, allTracks } =
      summarizeResults(results);

    const recoveredFiles = new Set();

    // Fase 3: fallback por URL (con auto-blacklist)
    emit({ type: "phase", name: "url-fallback" });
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
      });

    // Fase 4: fallback por búsqueda
    const audioFilesAfterUrl = listAudioFiles(destination);
    const missingTracks = allTracks.filter(
      (t) => !audioFilesAfterUrl.some((f) => trackMatchesFile(t, f)),
    );
    emit({ type: "phase", name: "search-fallback" });
    const { recoveredBySearch, stillNotFoundTracks, notFoundReasons } =
      await searchFallbackPhase(missingTracks, {
        fallback,
        destination,
        lyricsFetcher,
        recoveredFiles,
        lyricsMap,
        coverMap,
        plainLyricsMap,
        onProgress: emit,
        signal,
      });

    // Fase 5: upgrade de calidad con Deezer
    emit({ type: "phase", name: "deezer" });
    const deezerStats = await deezerUpgradePhase(allTracks, {
      deezerDownloader,
      destination,
      lyricsMap,
      signal,
    });

    // Fase 6: letras (PARALELIZADA)
    emit({ type: "phase", name: "lyrics" });
    await lyricsPhase(allTracks, {
      destination,
      lyricsFetcher,
      lyricsMap,
      plainLyricsMap,
      fallback,
      concurrency: 3,
      onProgress: emit,
      signal,
    });

    // Fase 7: sync metadatos (async)
    emit({ type: "phase", name: "metadata-sync" });
    const metaSyncStats = await syncMetadataPhase(recoveredFiles, {
      processFactory,
      health: metaSyncHealth,
      signal,
    });

    // Fase 8: limpieza AL FINAL
    const cleaned = cleanOrphanThumbnails(destination);
    if (cleaned > 0)
      logger.info(`🧹 ${cleaned} miniatura(s) huérfana(s) eliminada(s)`);
    // [#FASE4-M14] .part huérfanos de runs interrumpidos (los audios
    // no son atómicos: spotdl/yt-dlp escriben directo en destino).
    const cleanedParts = cleanOrphanPartFiles(destination);
    if (cleanedParts > 0)
      logger.info(`🧹 ${cleanedParts} archivo(s) .part huérfano(s) eliminado(s)`);

    // Fase 9: recálculo final
    const finalAudioFiles = listAudioFiles(destination);
    const finalMissingTracks = allTracks.filter(
      (t) => !finalAudioFiles.some((f) => trackMatchesFile(t, f)),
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

    // [#FASE4-A8] La persistencia de los 5 archivos de estado vive en
    // el finally de run(): aunque una fase lance, los cachés y la
    // blacklist no pierden las actualizaciones de este run.

    // [#WEB-PROGRESS] Estado final por pista + resumen. El reporte en
    // disco (last-run.json) se escribe después de este emit y el runner
    // lo lee cuando run() resuelve; los stores se persisten en el
    // finally. La fuente es 'unknown' aquí: el runner conserva la
    // fuente real que ya llegó por los eventos de búsqueda.
    emit({ type: "phase", name: "report" });
    for (const t of allTracks) {
      const artists = t.artists?.length
        ? t.artists
        : t.artist
          ? [t.artist]
          : [];
      const file = finalAudioFiles.find((f) => trackMatchesFile(t, f)) ?? null;
      const ok = file !== null;
      emit({
        type: "track",
        track: {
          title: t.name,
          artists,
          status: ok ? "ok" : "failed",
          source: "unknown",
          lyrics: file ? Boolean(lyricsSnapshot.snapshot[file]) : false,
          file,
          // reason null: si una fase anterior ya explicó el fallo (p. ej.
          // "Sin match aceptable"), esa razón sobrevive en el runner; si
          // no hay ninguna, el runner pone "sin archivo".
          reason: null,
        },
      });
    }
    const official = [...trackSources.values()].filter(
      (s) => s === "official",
    ).length;
    const reuploads = [...trackSources.values()].filter(
      (s) => s === "reupload",
    ).length;
    emit({
      type: "summary",
      summary: {
        total: totalPistas,
        ok: totalOk,
        failed: totalFail,
        withLyrics: lyricsSnapshot.count,
        official,
        reuploads,
      },
    });
    emit({ type: "line", text: `Pistas totales:              ${totalPistas}`, level: "info" });
    emit({ type: "line", text: `Pistas con archivo:          ${totalOk}`, level: "info" });
    emit({ type: "line", text: `Pistas sin archivo:          ${totalFail}`, level: "info" });
    emit({ type: "line", text: `Letras en disco (.lrc):      ${lyricsSnapshot.count}/${totalOk}`, level: "info" });

    // Fase 10: resumen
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
    logger.info(
      `Letras en disco (.lrc):      ${lyricsSnapshot.count}/${totalOk}`,
    );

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
    exitCode = decideExitCode({
      validInputs,
      totalPistas,
      totalFail,
      metadataFailedEverywhere,
    });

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
        lyricsWithProvider: lyricsSnapshot.count,
        // [#FASE3-M9] Letras planas (sin sincronizar): no cuentan como
        // .lrc y van en su propio mapa (plainLyricsByFile).
        plainLyrics: plainLyricsMap.size,
        // [#FASE3-A18] Si mutagen falta, el reporte lo dice: el run
        // siguió, pero sin re-etiquetado.
        mutagenAvailable,
        // [#NEW-SPOTDL-SKIP] Marca explícita para que quien lea el JSON
        // entienda por qué `downloaded=0` y `recoveredBySearch` es alto.
        spotdlDownloadSkipped: !useSpotdlDownload,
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
        name: t.name,
        artists: t.artists,
        // [#FASE4-M7] Motivo del último intento (búsqueda); null si la
        // pista no llegó a la fase de búsqueda.
        reason: notFoundReasons.get(trackDisplayName(t)) ?? null,
      })),
      perJob,
    });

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
  } catch (err) {
    // [#FASE4-A8] Reporte parcial aunque el run lance: el runner web
    // reconcilia contra last-run.json y sin reporte no sabe qué pasó.
    // Best-effort: si ni el parcial se puede escribir, se ignora.
    persistStateStores();
    try {
      writeReport({
        version: 1,
        partial: true,
        startedAt: startedAtIso,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        exitCode: 1,
        timestamp: new Date().toISOString(),
        error: err.message ?? String(err),
      });
    } catch {
      /* ignorar */
    }
    throw err;
  } finally {
    persistStateStores();
  }
  return { exitCode };
}
