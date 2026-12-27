// server/lib/operationRunner.js
//
// Ejecución de operaciones API v2 (download/check/refresh/repair).
// No reescribe el motor: reutiliza la metadata fresca de
// SpotifyMetadata (forceRefresh), el pipeline completo vía `engine`
// con onlySongIds (solo el subconjunto planeado) y LyricsFetcher
// para letras sin descargar audio.
//
// Fases (operation.phase): metadata → plan → execute → done.
// - check: metadata + plan/diff, cero descargas, cero letras.
// - refresh: descarga solo nuevas/sin audio.
// - repair: solo acciones pedidas; lyrics no toca audio;
//   replace-audio descarga a la carpeta temporal del job (el
//   cliente reemplaza su copia solo si el job trae el archivo).
// - download: todas las pistas, como el job clásico pero con
//   tracks ricas.
//
// El manifiesto knownTracks/actions llega en memoria (job._request,
// nunca persistido: ver routes/jobs.js) y muere con el proceso. Si
// el servidor se reinicia con el job en cola, el job queda `error`
// como cualquier otro (jobStore) y el cliente reintenta con el
// mismo clientOperationId... ojo: ese job terminal SÍ ocupa la
// clave de idempotencia; el cliente debe usar otro id al reintentar
// tras un error terminal del servidor. Documentado en el contrato.

import fs from "node:fs";
import path from "node:path";
import { buildPlan, summarizeOperation, summarizePlan } from "./apiV2.js";
import { listAudioFiles, sanitizeCollectionName, sanitizeFileName } from "../../src/utils/files.js";
import { trackMatchesFile } from "../../src/spotify/YtDlpFallback.js";

const readJsonIfExists = (filePath) => {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
};

const artistsOf = (track) =>
  Array.isArray(track.artists) && track.artists.length > 0
    ? track.artists
    : track.artist
      ? [track.artist]
      : [];

// Track v2 inicial desde metadata fresca + plan.
const plannedTrack = (meta, planEntry) => ({
  songId: meta.song_id ?? null,
  title: meta.name ?? "",
  artists: artistsOf(meta),
  album: meta.album_name ?? null,
  durationSec: typeof meta.duration === "number" ? meta.duration : null,
  coverUrl: meta.cover_url ?? null,
  action: planEntry.action,
  diff: planEntry.diff,
  localState: planEntry.localState,
  lyricsState: planEntry.lyricsState,
  status:
    planEntry.action === "none"
      ? planEntry.diff === "up-to-date"
        ? "present"
        : "skipped"
      : "planned",
  source: "unknown",
  lyrics: planEntry.lyricsState === "synced",
  plain: planEntry.lyricsState === "plain",
  file: null,
  files: null,
  quality: null,
  reason: null,
  reasonCode: null,
  retryAfterSec: null,
  nextAttemptAt: null,
  egressId: null,
  // [#ORQUESTADOR-PARALELO] Reintentable en la siguiente ventana
  // de YouTube (del missingTracks del motor; null = sin dato).
  youtubeRetryable: null,
  progress: planEntry.action === "none" ? 100 : 0,
});

// Archivos entregables junto a un audio del job: .lrc sincronizada
// y/o .lyrics.txt plana hermanas.
const siblingLyrics = (jobDir, audioRel) => {
  const base = audioRel.replace(/\.[^.]+$/, "");
  const lyrics = fs.existsSync(path.join(jobDir, `${base}.lrc`))
    ? `${base}.lrc`
    : null;
  const plainLyrics = fs.existsSync(path.join(jobDir, `${base}.lyrics.txt`))
    ? `${base}.lyrics.txt`
    : null;
  return { lyrics, plainLyrics };
};

// Calidad medida por el motor (quality-report.json del job): sin
// ffprobe no hay bitrate y se reporta null, nunca inventado.
const qualityByFile = (jobDir) => {
  const report = readJsonIfExists(path.join(jobDir, "quality-report.json"));
  const map = new Map();
  const ffprobeAvailable =
    typeof report?.ffprobeAvailable === "boolean"
      ? report.ffprobeAvailable
      : null;
  for (const detail of report?.run?.details ?? []) {
    if (detail?.file) {
      map.set(detail.file, {
        codec: detail.codec ?? null,
        bitrateKbps: detail.bitrateKbps ?? null,
        durationSec: detail.duration ?? null,
        ffprobeAvailable,
        reasonCode:
          ffprobeAvailable === false ? "FFPROBE_UNAVAILABLE" : null,
      });
    }
  }
  return { map, ffprobeAvailable, mediaTools: report?.mediaTools ?? null };
};

// Ejecuta la operación. Deps inyectables para tests:
// - fetchMetadata(url, {signal, onProgress}) -> tracks frescas
//   (forma SpotifyMetadata) + fetchCollectionName opcional.
// - engine: el mismo del runner (realEngine o fake); recibe
//   onlySongIds + refreshMetadata además de lo de siempre.
// - fetchLyrics({track, outputDir, basename, signal}) -> resultado
//   tipo LyricsFetcher.saveLrc {provider, path, plain, noLyricsReason}.
// Devuelve { exitCode, tracks, summary, collection, operation } o
// lanza con .code/.metadataError si la metadata fresca falla.
export const executeOperation = async ({
  job,
  jobDir,
  onProgress,
  signal,
  engine,
  fetchMetadata,
  fetchCollectionName = null,
  fetchLyrics,
  maxPlaylistTracks,
  checkTrackCountFn,
  diskCheckFn = null,
}) => {
  const request = job._request ?? {};
  const kind = request.kind ?? job.operation?.kind ?? "download";
  const emit = (event) => {
    try {
      onProgress?.(event);
    } catch {
      /* el progreso nunca tumba la operación */
    }
  };
  const setPhase = (phase, extra = {}) =>
    emit({ type: "operation", operation: { kind, phase, ...extra } });

  // ── Metadata fresca ──────────────────────────────────────────
  setPhase("metadata");
  const fresh = await fetchMetadata(job.url, {
    signal,
    onProgress: (event) => emit(event),
  });
  if (!Array.isArray(fresh) || fresh.length === 0) {
    const err = new Error("La colección se leyó bien pero no trae pistas.");
    err.code = "PLAYLIST_EMPTY";
    err.metadataError = { code: "PLAYLIST_EMPTY", detail: err.message };
    throw err;
  }
  // Límite de tamaño con el conteo real, antes de descargar nada
  // (mismo camino B que el runner clásico).
  if (checkTrackCountFn) {
    const sizeCheck = checkTrackCountFn(fresh.length, maxPlaylistTracks);
    if (!sizeCheck.ok) {
      const err = new Error(sizeCheck.detail);
      err.code = sizeCheck.code;
      err.metadataError = { code: sizeCheck.code, detail: sizeCheck.detail };
      throw err;
    }
  }

  // Colección: nombre de las pistas o oEmbed; track suelto plano.
  const urlParts = new URL(job.url).pathname.split("/").filter(Boolean);
  const collectionKind = urlParts[0] ?? "playlist";
  const spotifyId = urlParts[1] ?? null;
  let collectionName =
    fresh.find((t) => typeof t?.list_name === "string" && t.list_name.trim())
      ?.list_name?.trim() ?? null;
  if (!collectionName && collectionKind !== "track" && fetchCollectionName) {
    collectionName = await fetchCollectionName(job.url, signal).catch(() => null);
  }
  const collection = collectionName
    ? {
        name: collectionName,
        folder: sanitizeCollectionName(collectionName, "Sin nombre"),
        kind: collectionKind,
        spotifyId,
        url: job.url,
      }
    : { name: null, folder: null, kind: collectionKind, spotifyId, url: job.url };
  if (collectionName) emit({ type: "collection", collection });

  // ── Plan ─────────────────────────────────────────────────────
  const plan = buildPlan({
    kind,
    freshTracks: fresh,
    knownTracks: request.knownTracks ?? [],
    actions: request.actions ?? [],
  });
  // repair contra metadata fresca: una acción sobre una pista que
  // ya no está en la colección no se ejecuta a ciegas; queda como
  // pista failed con motivo, visible para el cliente.
  const freshIds = new Set(fresh.map((t) => t.song_id));
  const orphanActions = (request.actions ?? []).filter(
    (a) => !freshIds.has(a.songId),
  );
  const planCounts = summarizePlan(plan);
  // Tope de disco según lo que de verdad se descarga (refresh de 2
  // pistas en una playlist de 300 no estima 300): check no descarga
  // y nunca lo dispara.
  if (diskCheckFn && kind !== "check") {
    const disk = diskCheckFn(planCounts.download + planCounts.replaceAudio);
    if (disk && !disk.ok) {
      const err = new Error(disk.detail);
      err.code = disk.code;
      err.metadataError = { code: disk.code, detail: disk.detail };
      throw err;
    }
  }
  setPhase("plan", { plan: planCounts });
  emit({ type: "plan", plan: planCounts });

  const tracks = fresh.map((meta) =>
    plannedTrack(meta, plan.get(meta.song_id) ?? {
      action: "none",
      diff: "new",
      localState: "new",
      lyricsState: "unknown",
    }),
  );
  const bySongId = new Map(tracks.map((t) => [t.songId, t]));
  for (const orphan of orphanActions) {
    const track = {
      songId: orphan.songId,
      title: "",
      artists: [],
      album: null,
      durationSec: null,
      coverUrl: null,
      action: orphan.type === "download-missing" ? "download" : orphan.type,
      diff: "not-in-collection",
      localState: "unknown",
      lyricsState: "unknown",
      status: "failed",
      source: "unknown",
      lyrics: false,
      plain: false,
      file: null,
      files: null,
      quality: null,
      reason: "La pista ya no está en la colección.",
      reasonCode: "TRACK_NOT_IN_COLLECTION",
      retryAfterSec: null,
      nextAttemptAt: null,
      egressId: null,
      progress: null,
    };
    tracks.push(track);
    bySongId.set(track.songId, track);
  }
  for (const track of tracks) emit({ type: "track", track: { ...track } });

  let operationMediaTools = null;
  let engineBotCheck = null;
  // [#ORQUESTADOR-PARALELO] Decisiones del orquestador según el
  // reporte del motor (null = el motor no lo reportó).
  let engineOrchestrator = null;
  const finish = (exitCode) => {
    const result = summarizeOperation(tracks);
    const botTracks = tracks.filter(
      (t) => ["YOUTUBE_BOT_CHECK","YOUTUBE_EGRESS_LIMITED"].includes(t.reasonCode),
    );
    const earliestWait = botTracks
      .filter((t) => t.nextAttemptAt)
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0] ?? null;
    const youtubeBotCheck =
      botTracks.length > 0 || engineBotCheck
        ? {
            reasonCode: "YOUTUBE_EGRESS_LIMITED", legacyReasonCode:"YOUTUBE_BOT_CHECK",
            nextAttemptAt: earliestWait?.nextAttemptAt ?? engineBotCheck?.nextAttemptAt ?? engineBotCheck?.retryAt ?? null,
            egressId: earliestWait?.egressId ?? botTracks[0]?.egressId ?? engineBotCheck?.egressId ?? null,
            egresses: engineBotCheck?.egresses ?? [],
            tracks: botTracks.length || engineBotCheck?.tracks || 0,
            retryAfterSec:
              Math.max(0, ...botTracks.map((t) => t.retryAfterSec ?? 0)) ||
              engineBotCheck?.retryAfterSec ||
              0,
            message:
              engineBotCheck?.message ??
              botTracks.find((t) => t.reason)?.reason ??
              "YouTube pidió confirmar que no eres un bot. Espera un rato y reintenta solo las pistas faltantes.",
          }
        : null;
    const summary = {
      total: tracks.length,
      ok: tracks.filter((t) => t.status === "ok" || t.status === "present").length,
      failed: tracks.filter((t) => t.status === "failed").length,
      withLyrics: tracks.filter((t) => t.lyricsState === "synced").length,
      lyricsMissingByReason: {
        rateLimited: tracks.filter((t) => t.reasonCode === "LYRICS_RATE_LIMITED").length,
        notFound: tracks.filter((t) => t.reasonCode === "LYRICS_NOT_FOUND").length,
        unknown: tracks.filter(
          (t) =>
            t.action === "download" &&
            t.status === "ok" &&
            t.lyricsState === "none",
        ).length,
      },
      official: tracks.filter((t) => t.source === "official").length,
      reuploads: tracks.filter((t) => t.source === "reupload").length,
      operation: result,
      ...(youtubeBotCheck ? { youtubeBotCheck } : {}),
      ...(operationMediaTools ? { mediaTools: operationMediaTools } : {}),
      // [#ORQUESTADOR-PARALELO] Decisiones del orquestador y
      // pendientes reintentables (solo si hay dato: sin el campo,
      // la forma clásica no cambia).
      ...(engineOrchestrator ? { orchestrator: engineOrchestrator } : {}),
      ...(tracks.some((t) => t.youtubeRetryable === true || t.youtubeRetryable === false)
        ? { youtubeRetryable: tracks.filter((t) => t.youtubeRetryable === true).length }
        : {}),
    };
    const operation = {
      kind,
      phase: "done",
      plan: planCounts,
      result,
      // Código de operación: YOUTUBE_BOT_CHECK si explica alguna
      // pista fallida; el parcial sigue en result/tracks y el
      // errorCode del job lo decide el runner.
      reasonCode: youtubeBotCheck?.reasonCode ?? null,
      youtubeBotCheck,
      mediaTools: operationMediaTools,
    };
    setPhase("done", {
      plan: planCounts,
      result,
      reasonCode: operation.reasonCode,
      youtubeBotCheck,
      mediaTools: operationMediaTools,
    });
    return {
      exitCode,
      tracks,
      summary,
      collection: collectionName ? collection : null,
      operation,
    };
  };

  // check: solo diff. Ni engine ni letras.
  if (kind === "check") {
    return finish(0);
  }

  setPhase("execute", { plan: planCounts });

  // ── Descargas (download / refresh / repair download+replace) ──
  const downloadIds = tracks
    .filter(
      (t) =>
        (t.action === "download" || t.action === "replace-audio") &&
        t.diff !== "not-in-collection",
    )
    .map((t) => t.songId)
    .filter(Boolean);
  let engineExit = 0;
  if (downloadIds.length > 0) {
    for (const id of downloadIds) {
      const track = bySongId.get(id);
      track.status = "downloading";
      track.progress = null;
      emit({ type: "track", track: { ...track } });
    }
    const result = await engine({
      url: job.url,
      jobDir,
      signal,
      onlySongIds: new Set(downloadIds),
      refreshMetadata: true,
      onProgress: (event) => {
        // El progreso del motor se reenvía, pero sus tracks sin
        // songId se enriquecen con la identidad del plan cuando el
        // título/artista calza con una pista planeada.
        if (event?.type === "track" && event.track && !event.track.songId) {
          const match = tracks.find(
            (t) =>
              t.title.toLowerCase() === String(event.track.title ?? "").toLowerCase() &&
              t.artists.join(",").toLowerCase() ===
                (event.track.artists ?? []).join(",").toLowerCase(),
          );
          if (match) {
            emit({
              type: "track",
              track: { ...match, ...event.track, songId: match.songId, action: match.action, diff: match.diff, localState: match.localState },
            });
            if (event.track.source && event.track.source !== "unknown") {
              match.source = event.track.source;
            }
            return;
          }
        }
        emit(event);
      },
    });
    engineExit = result?.exitCode ?? 0;

    // Reconciliación contra disco: qué archivo quedó por pista.
    let audioFiles = [];
    try {
      audioFiles = listAudioFiles(jobDir);
    } catch {
      audioFiles = [];
    }
    const qualityInfo = qualityByFile(jobDir);
    const qualities = qualityInfo.map;
    operationMediaTools =
      qualityInfo.mediaTools ??
      (qualityInfo.ffprobeAvailable === null
        ? null
        : {
            ffprobeAvailable: qualityInfo.ffprobeAvailable,
            degraded:
              qualityInfo.ffprobeAvailable === false ? ["ffprobe"] : [],
          });
    const lastRun = readJsonIfExists(path.join(jobDir, "last-run.json"));
    engineBotCheck =
      result?.summary?.youtubeBotCheck ?? lastRun?.youtubeBotCheck ?? null;
    engineOrchestrator =
      result?.summary?.orchestrator ?? lastRun?.summary?.orchestrator ?? null;
    if (!operationMediaTools && lastRun?.mediaTools) {
      operationMediaTools = lastRun.mediaTools;
    }
    const missingBySongId = new Map(
      (lastRun?.missingTracks ?? []).map((m) => [m.song_id, m]),
    );
    for (const id of downloadIds) {
      const track = bySongId.get(id);
      const meta = fresh.find((t) => t.song_id === id);
      const file = audioFiles.find((f) => trackMatchesFile(meta, f)) ?? null;
      if (file) {
        const { lyrics, plainLyrics } = siblingLyrics(jobDir, file);
        track.status = "ok";
        track.progress = 100;
        track.file = file;
        track.files = { audio: file, lyrics, plainLyrics };
        track.lyrics = Boolean(lyrics);
        track.plain = Boolean(plainLyrics) && !lyrics;
        track.lyricsState = lyrics ? "synced" : plainLyrics ? "plain" : "none";
        track.quality =
          qualities.get(file) ??
          (qualityInfo.ffprobeAvailable === false
            ? {
                codec: null,
                bitrateKbps: null,
                durationSec: null,
                ffprobeAvailable: false,
                reasonCode: "FFPROBE_UNAVAILABLE",
              }
            : null);
        track.reason = null;
        track.reasonCode = null;
        track.retryAfterSec = null;
        track.nextAttemptAt = null;
        track.egressId = null;
        track.youtubeRetryable = null;
      } else {
        track.status = "failed";
        track.progress = null;
        const missing = missingBySongId.get(id);
        track.reason = missing?.reason ?? "sin archivo";
        track.reasonCode = missing?.reasonCode ?? "TRACK_DOWNLOAD_FAILED";
        track.retryAfterSec = missing?.retryAfterSec ?? null;
        track.nextAttemptAt = missing?.nextAttemptAt ?? null;
        track.egressId = missing?.egressId ?? null;
        track.youtubeRetryable = missing?.youtubeRetryable ?? null;
        track.lyricsState = track.lyricsState === "unknown" ? "none" : track.lyricsState;
      }
      emit({ type: "track", track: { ...track } });
    }
  }

  // ── Letras sin audio (repair lyrics) ─────────────────────────
  const lyricsIds = tracks
    .filter((t) => t.action === "lyrics" && t.diff !== "not-in-collection")
    .map((t) => t.songId)
    .filter(Boolean);
  if (lyricsIds.length > 0) {
    const outDir = collectionName
      ? path.join(jobDir, collection.folder)
      : jobDir;
    fs.mkdirSync(outDir, { recursive: true });
    for (const id of lyricsIds) {
      if (signal?.aborted) break;
      const track = bySongId.get(id);
      const meta = fresh.find((t) => t.song_id === id);
      track.status = "downloading";
      track.progress = null;
      emit({ type: "track", track: { ...track } });
      // Mismo nombre que usaría el audio: el cliente empareja la
      // letra con su pista por songId y la guarda junto a su audio.
      const basename = sanitizeFileName(
        `${track.artists.join(", ")} - ${track.title}`,
      );
      try {
        const result = await fetchLyrics({
          track: meta,
          outputDir: outDir,
          basename,
          signal,
        });
        const rel = result?.path
          ? path.relative(jobDir, result.path)
          : null;
        if (rel && result.plain && request.options?.includePlainLyrics === false) {
          // El cliente no quiere planas: no se entrega el archivo.
          try {
            fs.rmSync(result.path, { force: true });
          } catch {
            /* ignorar */
          }
          track.status = "failed";
          track.reason = "Solo hay letra plana y el cliente no la pidió.";
          track.reasonCode = "LYRICS_PLAIN_ONLY";
          track.lyricsState = "plain";
        } else if (rel) {
          track.status = "ok";
          track.progress = 100;
          track.files = {
            audio: null,
            lyrics: result.plain ? null : rel,
            plainLyrics: result.plain ? rel : null,
          };
          track.lyrics = !result.plain;
          track.plain = Boolean(result.plain);
          track.lyricsState = result.plain ? "plain" : "synced";
          track.reason = null;
          track.reasonCode = null;
          track.retryAfterSec = null;
        } else {
          track.status = "failed";
          track.reason = "Sin letra en los proveedores.";
          track.reasonCode =
            result?.noLyricsReason === "rate-limited"
              ? "LYRICS_RATE_LIMITED"
              : result?.noLyricsReason === "not-found"
                ? "LYRICS_NOT_FOUND"
                : "LYRICS_NOT_FOUND";
          track.lyricsState = "none";
        }
      } catch (err) {
        track.status = "failed";
        track.reason = err?.message ?? String(err);
        track.reasonCode = "LYRICS_FETCH_FAILED";
      }
      emit({ type: "track", track: { ...track } });
    }
  }

  const anyFailed = tracks.some((t) => t.status === "failed");
  return finish(anyFailed || engineExit !== 0 ? 1 : 0);
};
