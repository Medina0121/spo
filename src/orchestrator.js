// src/orchestrator.js
import path from "node:path";
import fs from "node:fs";
// [#MEJORA-3] importamos spawnSync para reemplazar execSync sin timeout.
import { spawnSync } from "node:child_process";

import config from "./config.js";
import logger from "./logger.js";
import AppError from "./errors/AppError.js";
import ProcessFactory from "./utils/ProcessFactory.js";
import DownloadQueue from "./queue/DownloadQueue.js";
import SpotifyUrl from "./spotify/SpotifyUrl.js";
import SpotifyMetadata from "./spotify/SpotifyMetadata.js";
import SpotifyDownloader from "./spotify/SpotifyDownloader.js";
import DeezerDownloader from "./deezer/DeezerDownloader.js";
import YtDlpFallback, {
  trackMatchesFile,
  splitArtistTitle,
} from "./spotify/YtDlpFallback.js";
import LyricsFetcher from "./utils/LyricsFetcher.js";
import KnownFailedUrls, {
  classifyYtDlpFailure,
} from "./utils/KnownFailedUrls.js";
import {
  listAudioFiles,
  cleanOrphanThumbnails,
  renameWithRetry,
  sanitizeFileName,
} from "./utils/files.js";
import { attachLyrics } from "./utils/lyrics.js";
import MetaSyncHealth from "./utils/MetaSyncHealth.js";
// [#MEJORA-CACHE] Caché persistente entre runs.
import PersistentCache from "./utils/PersistentCache.js";
// [#NEW-LYRICS-PROVIDERS] Persistencia del proveedor de letras por archivo.
import LyricsProviderStore from "./utils/LyricsProviderStore.js";

const EMPTY_STATS = () => ({ downloaded: [], skipped: [], failed: [] });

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
function ensureSpotdl() {
  const result = spawnSync("python", ["-m", "spotdl", "--version"], {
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

function extractVideoId(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get("v") || u.pathname.split("/").pop() || url;
  } catch {
    return url;
  }
}

// ─────────────────────────────────────────────
// FASE 1: Descarga principal (spotdl + yt-dlp)
// ─────────────────────────────────────────────
async function downloadPhase(
  inputs,
  { downloader, metadata, destination, concurrency },
) {
  // [#NEW-SPOTDL-SKIP] Leemos el flag una sola vez por run. Si está en
  // false, saltamos por completo la invocación a spotdl download y
  // devolvemos stats vacíos. La fase 4 (fallback por búsqueda) verá
  // TODAS las pistas como "faltantes" y las resolverá vía yt-dlp.
  const useSpotdl = config.get("spotify.use_spotdl_download", false);
  const queue = new DownloadQueue(concurrency);

  const tasks = inputs.map((input) => {
    const spotify = new SpotifyUrl(input);
    const source = spotify.toString();

    // [#FIX-QUEUE-TIMEOUT] Pasamos timeout explícito por tarea para que
    // metadata.fetch (timeout interno 30 min) pueda terminar sin que el
    // DownloadQueue lo mate a los 20 min. Ver constante arriba.
    return queue.add(
      async () => {
        logger.info(`▶ Procesando ${spotify.type}`, {
          id: spotify.id,
          url: source,
        });

        // Metadata ANTES del download (para tener la lista de pistas
        // aunque el download falle parcialmente). Esto sigue corriendo
        // incluso si saltamos spotdl download: la necesitamos para la
        // fase 4 y para el reporte final.
        let metadataTracks = [];
        try {
          metadataTracks = await metadata.fetch(source);
          logger.info(`  ${metadataTracks.length} pista(s) detectada(s).`);
        } catch (err) {
          logger.warn(`  No se pudieron leer metadatos: ${err.message}`);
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
          return {
            source,
            metadataTracks,
            stats: EMPTY_STATS(),
          };
        }

        try {
          const result = await downloader.download(source, destination);
          return { ...result, source, metadataTracks };
        } catch (err) {
          // [#FIX-CRITICAL] Antes, si downloader.download() lanzaba (timeout
          // de spotdl, crash, etc.), perdíamos metadataTracks y TODAS las
          // fases siguientes fallaban silenciosamente:
          //   - no había allTracks → fase 4 no recuperaba por búsqueda
          //   - recoveredFiles quedaba vacío → fase 7 no sincronizaba
          // Ahora adjuntamos metadataTracks al error para preservar el
          // pipeline. summarizeResults lo extrae de r.reason.
          err.metadataTracks = metadataTracks;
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

    if (r.status === "fulfilled") {
      stats = r.value.stats ?? EMPTY_STATS();
      source = r.value.source ?? null;
      metadataTracks = r.value.metadataTracks ?? [];
    } else {
      stats = r.reason?.stats ?? EMPTY_STATS();
      // [#FIX-CRITICAL] Recuperar source y metadataTracks del error
      // que ahora adjuntamos en downloadPhase. Sin esto, un timeout de
      // spotdl dejaba allTracks=[] → fases 3, 4, 5, 7 sin hacer nada.
      source = r.reason?.source ?? r.reason?.url ?? null;
      metadataTracks = r.reason?.metadataTracks ?? [];
      logger.error(`✖ ${r.reason?.message ?? r.reason}`);
    }

    if (stats.failedUrls?.length) allFailedUrls.push(...stats.failedUrls);
    downloaded += stats.downloaded.length;
    skipped += stats.skipped.length;

    perJob.push({ status: r.status, source, stats, metadataTracks });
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
  if (!file || !fs.existsSync(file)) return file;

  const filename = path.basename(file);
  const match = allTracks.find((t) => trackMatchesFile(t, filename));
  if (!match) return file;

  const artists = match.artists?.length
    ? match.artists.join(", ")
    : match.artist || "Unknown";
  const expectedBase = sanitizeFileName(`${artists} - ${match.name}`);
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
    knownFailedUrls,
  },
) {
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
  const queue = new DownloadQueue(2);

  const retryTasks = toRetry.map((entry) =>
    queue.add(async () => {
      const { url } = typeof entry === "string" ? { url: entry } : entry;
      try {
        const result = await fallback.download(url, destination);
        return { url, ok: true, file: result.file };
      } catch (err) {
        const reason = classifyYtDlpFailure(err.tail || err.message || "");
        return { url, ok: false, error: err.message, reason };
      }
    }),
  );

  const retryResults = await Promise.allSettled(retryTasks);
  for (const r of retryResults) {
    if (r.status === "fulfilled" && r.value.ok) {
      recovered++;
      logger.info(`  ✔ Recuperada por URL: ${r.value.url}`);

      if (r.value.file && fs.existsSync(r.value.file)) {
        const finalFile = await renameForUrlFallback(
          r.value.file,
          allTracks,
          destination,
        );
        recoveredFiles.add(finalFile);

        const attachResult = await attachLyrics({
          filePath: finalFile,
          tracks: allTracks,
          trackMatchesFile,
          lyricsFetcher,
          destination,
          splitArtistTitle,
        });
        if (attachResult?.provider) {
          lyricsMap.set(path.basename(finalFile), attachResult.provider);
        }
      }
    } else {
      const url = r.value?.url ?? "?";
      stillFailedUrls.push(url);
      logger.error(`  ✖ No recuperada por URL: ${url}`);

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
  { fallback, destination, lyricsFetcher, recoveredFiles, lyricsMap },
) {
  let recoveredBySearch = 0;
  const stillNotFoundTracks = [];

  if (missingTracks.length === 0) {
    return { recoveredBySearch, stillNotFoundTracks };
  }

  logger.info(
    `🔍 Buscando ${missingTracks.length} pista(s) faltante(s) en YouTube...`,
  );
  const queue = new DownloadQueue(2);

  const searchTasks = missingTracks.map((track) => {
    const artists = track.artists?.length
      ? track.artists.join(", ")
      : track.artist || "Unknown";
    const fullName = `${artists} - ${track.name}`;

    return queue.add(async () => {
      try {
        // [#FIX-MULTIARTIST] Pasamos también el array completo de artists
        // a `meta`. El #buildArgs de YtDlpFallback lo usa para construir
        // el nombre de archivo final (matching el canónico que usa esta
        // misma fase para renombrar). Antes, sólo se pasaba `artist`
        // (primer artista) → tracks multi-artista nacían con nombre
        // corto y requerían rename posterior, generando thumbnails
        // huérfanos y ruido en el log. Con `artists` presente, el
        // archivo nace directamente como "A, B, C - Title.ext".
        const result = await fallback.searchAndDownload(fullName, destination, {
          artist: track.artist || track.artists?.join(", ") || "",
          artists: track.artists || (track.artist ? [track.artist] : []),
          title: track.name,
          duration: track.duration || null,
        });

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
        return { fullName, ok: true, track, file: result.file };
      } catch (err) {
        return { fullName, ok: false, track, error: err.message };
      }
    });
  });

  const searchResults = await Promise.allSettled(searchTasks);
  for (const r of searchResults) {
    if (r.status === "fulfilled" && r.value.ok) {
      recoveredBySearch++;
      logger.info(`  ✔ Encontrada y descargada: ${r.value.fullName}`);
      const { artist, title } = splitArtistTitle(r.value.fullName);
      if (artist && title) {
        const base = path.basename(
          r.value.file ?? `${artist} - ${title}`,
          path.extname(r.value.file ?? ""),
        );
        const attachResult = await lyricsFetcher
          .saveLrc(artist, title, destination, base, {
            duration: r.value.track?.duration,
          })
          .catch(() => ({ provider: null, path: null }));
        if (attachResult?.provider && r.value.file) {
          lyricsMap.set(path.basename(r.value.file), attachResult.provider);
        }
      }
    } else {
      const name = r.value?.fullName ?? "?";
      stillNotFoundTracks.push(name);
      logger.error(`  ✖ Aún no encontrada: ${name}`);
    }
  }

  return { recoveredBySearch, stillNotFoundTracks };
}

// ─────────────────────────────────────────────
// FASE 5: Upgrade a Deezer
// ─────────────────────────────────────────────
async function deezerUpgradePhase(
  allTracks,
  { deezerDownloader, destination, lyricsMap },
) {
  if (!config.get("deezer.enabled", false)) {
    logger.debug("  ⏭ Deezer deshabilitado, saltando upgrade.");
    return { upgraded: 0, skipped: 0, failed: 0, aborted: false };
  }

  const quality = config.get("deezer.quality", 1);
  const qualityName =
    { 1: "MP3_128", 3: "MP3_320", 9: "FLAC" }[quality] ?? quality;
  logger.info(`🎧 Upgrade de calidad con Deezer (${qualityName})...`);

  const audioFilesSnapshot = listAudioFiles(destination);

  const queue = new DownloadQueue(2);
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
          { overwrite: true },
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
  { destination, lyricsFetcher, lyricsMap, concurrency = 3 },
) {
  const allFiles = listAudioFiles(destination);
  const pending = [];
  for (const file of allFiles) {
    const lrcPath = path.join(destination, file.replace(/\.[^.]+$/, ".lrc"));
    if (!fs.existsSync(lrcPath)) pending.push(file);
  }

  if (pending.length === 0) {
    logger.debug("  ⏭ Todas las pistas ya tienen .lrc");
    return;
  }

  logger.info(
    `🎵 Buscando letras para ${pending.length} archivo(s) sin .lrc (concurrencia ${concurrency})...`,
  );

  const queue = new DownloadQueue(concurrency);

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
      return { file, provider: attachResult?.provider ?? null };
    }),
  );

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.provider) {
      lyricsMap.set(r.value.file, r.value.provider);
    }
  }
}

// [#FIX-META-VALIDATE] Pre-flight: valida credenciales contra Spotify
// (accounts.spotify.com/api/token) ANTES de invocar spotdl meta.
async function validateSpotifyCredentials(clientId, clientSecret) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const res = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization:
            "Basic " +
            Buffer.from(`${clientId}:${clientSecret}`).toString("base64"),
        },
        body: "grant_type=client_credentials",
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.access_token) return { ok: true };
        return { ok: false, reason: "sin access_token en respuesta" };
      }
      return { ok: false, reason: `HTTP ${res.status}` };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return { ok: false, reason: err.message.split("\n")[0] };
  }
}

// ─────────────────────────────────────────────
// FASE 7: Sync metadatos
// ─────────────────────────────────────────────
async function syncMetadataPhase(recoveredFiles, { processFactory, health }) {
  const clientId = config.get("spotify.client_id");
  const clientSecret = config.get("spotify.client_secret");
  const useOfficial = config.get("spotify.use_official_api");
  // [#FIX] Flag para habilitar/deshabilitar el sync completo.
  const syncEnabled = config.get("spotify.sync_metadata", false);

  if (recoveredFiles.size === 0) return;

  if (!syncEnabled) {
    logger.debug(
      `  ⏭ Sync de metadata deshabilitado (spotify.sync_metadata=false).`,
    );
    return;
  }

  // [#FIX-META-HEALTH] Si está deshabilitado por fallos previos, skip.
  const healthCheck = health.shouldSkip();
  if (healthCheck.skip) {
    logger.info(
      `⏭ Omitiendo sync de metadata: ${healthCheck.reason}. ` +
        "Borrá logs/meta-sync-failures.json para reintentar.",
    );
    return;
  }

  if (!clientId || !clientSecret) {
    logger.info(
      `⏭ Omitiendo sync de metadata para ${recoveredFiles.size} archivo(s): ` +
        "requiere SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET " +
        "(gratis en developer.spotify.com/dashboard).",
    );
    return;
  }

  const valid = await validateSpotifyCredentials(clientId, clientSecret);
  if (!valid.ok) {
    logger.warn(
      `⚠️ Credenciales de Spotify inválidas (${valid.reason}). Omitiendo sync.`,
    );
    return;
  }

  logger.info(
    `🔄 Sincronizando metadatos con Spotify para ${recoveredFiles.size} archivo(s)...`,
  );

  const queue = new DownloadQueue(3);
  let okMeta = 0;
  let failMeta = 0;
  let bailOut = false;
  let sawTimeout = false;

  const tasks = [...recoveredFiles].map((filePath) =>
    queue.add(async () => {
      if (bailOut) return;
      if (!fs.existsSync(filePath)) return;

      const metaArgs = [
        "meta",
        filePath,
        "--client-id",
        clientId,
        "--client-secret",
        clientSecret,
        "--log-level",
        "ERROR",
      ];
      if (useOfficial) metaArgs.push("--use-official-api");

      const proc = processFactory.create(metaArgs);
      try {
        await proc.run({ timeoutMs: 20_000 });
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
  logger.info(`✔ Metadatos: ${okMeta} OK, ${failMeta} con error.`);

  if (okMeta > 0) {
    health.recordSuccess();
  } else if (sawTimeout && failMeta > 0) {
    health.recordFailure();
  }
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
// ORQUESTADOR PRINCIPAL
// ─────────────────────────────────────────────
export async function run(inputs) {
  ensureSpotdl();

  const processFactory = new ProcessFactory("python", ["-m", "spotdl"]);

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

  const destination = config.get("paths.music");
  const concurrency = config.get("concurrency", 1);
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

  // Fase 1: descarga principal
  const results = await downloadPhase(inputs, {
    downloader,
    metadata,
    destination,
    concurrency,
  });

  // Fase 2: resumen preliminar
  const { downloaded, skipped, perJob, allFailedUrls, allTracks } =
    summarizeResults(results);

  const recoveredFiles = new Set();

  // Fase 3: fallback por URL (con auto-blacklist)
  const { recovered, stillFailedUrls, skippedByBlacklist, autoBlacklisted } =
    await urlFallbackPhase(allFailedUrls, {
      fallback,
      destination,
      allTracks,
      lyricsFetcher,
      recoveredFiles,
      lyricsMap,
      knownFailedUrls,
    });

  // Fase 4: fallback por búsqueda
  const audioFilesAfterUrl = listAudioFiles(destination);
  const missingTracks = allTracks.filter(
    (t) => !audioFilesAfterUrl.some((f) => trackMatchesFile(t, f)),
  );
  const { recoveredBySearch, stillNotFoundTracks } = await searchFallbackPhase(
    missingTracks,
    { fallback, destination, lyricsFetcher, recoveredFiles, lyricsMap },
  );

  // Fase 5: upgrade de calidad con Deezer
  const deezerStats = await deezerUpgradePhase(allTracks, {
    deezerDownloader,
    destination,
    lyricsMap,
  });

  // Fase 6: letras (PARALELIZADA)
  await lyricsPhase(allTracks, {
    destination,
    lyricsFetcher,
    lyricsMap,
    concurrency: 3,
  });

  // Fase 7: sync metadatos (async)
  await syncMetadataPhase(recoveredFiles, {
    processFactory,
    health: metaSyncHealth,
  });

  // Fase 8: limpieza AL FINAL
  const cleaned = cleanOrphanThumbnails(destination);
  if (cleaned > 0)
    logger.info(`🧹 ${cleaned} miniatura(s) huérfana(s) eliminada(s)`);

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

  // [#MEJORA-CACHE] Persistir los 4 archivos de estado al final.
  metaSyncHealth.save();
  metadataCache.save();
  searchCache.save();
  knownFailedUrls.save();
  lyricsStore.save();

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

  writeReport({
    timestamp: new Date().toISOString(),
    summary: {
      downloaded,
      skipped,
      recovered,
      recoveredBySearch,
      deezerUpgraded: deezerStats.upgraded,
      deezerFailed: deezerStats.failed,
      deezerAborted: deezerStats.aborted,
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
    missingTracks: finalMissingTracks.map((t) => ({
      name: t.name,
      artists: t.artists,
    })),
    perJob,
  });

  if (totalFail > 0) {
    logger.error(`Terminado con ${totalFail} pista(s) sin archivo.`);
    return { exitCode: 1 };
  }

  logger.info("✔ Todas las pistas tienen archivo.");
  return { exitCode: 0 };
}
