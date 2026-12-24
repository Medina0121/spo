// [#MEJORAS-23] Modo vigía v1: reconciliación one-shot de las
// playlists seguidas contra la biblioteca local. NO es un daemon ni
// trae scheduler: se corre a mano o desde cron/systemd timer/
// Termux y termina. Cada corrida:
//   1. Lee la metadata actual de cada playlist (ruta existente sin
//      spotdl, compartida con la descarga para no leer dos veces).
//   2. Diff contra el estado persistido (logs/watch-state.json):
//      nuevas, quitadas de Spotify y sin cambio.
//   3. Descarga SOLO nuevas/faltantes/reintentos vencidos con el
//      pipeline completo (run + onlySongIds), que ya salta lo que
//      está en su carpeta y reutiliza A2 entre carpetas. Sin
//      trabajo, termina tras la metadata: ni letras ni quality de
//      toda la biblioteca.
//   4. Quitadas: solo se reportan una vez; el archivo local NUNCA
//      se borra.
//   5. Fallidas (SABR/rate-limit/sin match): backoff acotado
//      1d → 3d → 7d → semanal, para no quemar rate-limit
//      reintentando en cada corrida del cron.
// Metadata que falla no toca el estado de esa playlist (sin diff
// no se puede saber qué se quitó) y se sigue con la siguiente.
import fs from "node:fs";
import path from "node:path";
import logger from "../logger.js";
import AppError from "../errors/AppError.js";
import ProcessFactory from "../utils/ProcessFactory.js";
import PersistentCache from "../utils/PersistentCache.js";
import { resolvePythonExecutable } from "../utils/python.js";
import { ensureDir, listAudioFiles } from "../utils/files.js";
import SpotifyMetadata from "../spotify/SpotifyMetadata.js";
import SpotifyUrl from "../spotify/SpotifyUrl.js";
import { trackFileInDestination, trackKeyOf } from "../orchestrator.js";

export const WATCH_BACKOFF_DAYS = [1, 3, 7];
export const WATCH_STATE_FILE = "watch-state.json";
export const WATCH_REPORT_FILE = "watch-report.json";

const DAY_MS = 24 * 3600 * 1000;

// Días de espera tras el intento n (1-based): 1, 3, 7 y luego
// semanal para siempre. Acotado a propósito: una pista SABR-only
// no debe costar una búsqueda diaria eternamente.
export const backoffDaysForAttempt = (attempt) =>
  WATCH_BACKOFF_DAYS[Math.min(Math.max(attempt, 1), WATCH_BACKOFF_DAYS.length) - 1];

export const nextRetryIso = (attempt, now = new Date()) =>
  new Date(now.getTime() + backoffDaysForAttempt(attempt) * DAY_MS).toISOString();

const trackLabel = (track) => {
  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  return `${artists} - ${track.name || track.title || "?"}`;
};

const seenEntryOf = (track) => ({
  song_id: track.song_id ?? null,
  title: track.name || track.title || "",
  artist: track.artists?.length ? track.artists.join(", ") : track.artist || "",
});

// Diff puro estado visto vs metadata actual. `seen` es el objeto
// persistido { clave: {song_id,title,artist} }; las claves son
// trackKeyOf (song_id, o artista::título si Spotify no lo trae).
export const diffPlaylist = (seen = {}, tracks = []) => {
  const current = new Map();
  for (const track of tracks) {
    const key = trackKeyOf(track);
    if (!current.has(key)) current.set(key, track);
  }
  const added = [];
  const unchanged = [];
  for (const [key, track] of current) {
    if (seen[key]) unchanged.push(track);
    else added.push(track);
  }
  const removed = Object.entries(seen)
    .filter(([key]) => !current.has(key))
    .map(([key, entry]) => ({ key, ...entry }));
  return { added, removed, unchanged, current };
};

const emptyState = () => ({ version: 1, playlists: {} });

export const loadWatchState = (statePath) => {
  if (!fs.existsSync(statePath)) return emptyState();
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (raw?.version !== 1 || typeof raw.playlists !== "object" || !raw.playlists)
      throw new Error("formato no reconocido");
    return raw;
  } catch (err) {
    // Estado corrupto no debe tumbar el vigía ni borrar música: se
    // siembra de nuevo (solo descarga lo que falte en disco).
    logger.warn(
      `  ⚠️ Estado del vigía ilegible (${err.message}); se siembra de nuevo sin tocar archivos.`,
    );
    return emptyState();
  }
};

// Escritura atómica tmp+rename, mismo patrón que quality-report.
export const writeJsonAtomic = (filePath, value) => {
  ensureDir(path.dirname(filePath));
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.tmp`,
  );
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, filePath);
  return filePath;
};

const resolveWatchInputs = (inputs, config) => {
  const fromCli = (inputs ?? []).filter((i) => typeof i === "string" && i.trim());
  if (fromCli.length > 0) return fromCli;
  const configured = config.get("watch.playlists", []);
  const list = Array.isArray(configured)
    ? configured.filter((i) => typeof i === "string" && i.trim())
    : [];
  if (list.length > 0) return list;
  throw new AppError(
    "Modo vigía sin playlists: pasa URLs (pnpm start --watch https://open.spotify.com/playlist/XXXX) " +
      'o configúralas en watch.playlists de config.json: { "watch": { "playlists": ["https://open.spotify.com/playlist/XXXX"] } }',
    "WATCH_NO_PLAYLISTS",
  );
};

const buildMetadata = ({ config, deps }) =>
  deps.metadata ??
  new SpotifyMetadata({
    processFactory:
      deps.processFactory ??
      new ProcessFactory(
        resolvePythonExecutable(config.get("spotify.python_executable"), { logger }),
        ["-m", "spotdl"],
      ),
    logger,
    diskCache:
      deps.metadataCache ??
      new PersistentCache({
        filePath: path.join(
          config.get("paths.cache") || config.get("paths.log"),
          "metadata-cache.json",
        ),
        logger,
        ttlMs: config.get("spotify.metadata_cache_ttl_ms", 24 * 3600 * 1000),
        maxEntries: 200,
      }),
    pathfinderHash: config.get("spotify.pathfinder_hash"),
  });

// Reconcilia una playlist. Devuelve su resumen; muta `state` solo
// si la metadata se leyó bien.
const reconcilePlaylist = async ({
  input,
  state,
  config,
  signal,
  refreshMetadata,
  metadata,
  runFn,
  runDeps,
  now,
}) => {
  const spotify = new SpotifyUrl(input);
  const url = spotify.canonical();
  const stateKey = `${spotify.type}:${spotify.id}`;
  const previous = state.playlists[stateKey] ?? null;
  const summary = {
    url,
    type: spotify.type,
    collection: previous?.collection ?? null,
    seeded: !previous,
    total: 0,
    added: 0,
    removed: [],
    downloaded: 0,
    reused: 0,
    failed: [],
    retryPending: [],
    unchanged: false,
    metadataError: null,
  };

  let tracks;
  try {
    tracks = await metadata.fetch(url, signal, { forceRefresh: refreshMetadata });
  } catch (err) {
    // Sin metadata no hay diff honesto: estado intacto, se sigue.
    summary.metadataError = err.message;
    logger.error(`  ✖ Vigía: no se pudo leer metadata de ${url}: ${err.message}`);
    return summary;
  }

  let collectionName =
    tracks.find((t) => typeof t?.list_name === "string" && t.list_name.trim())
      ?.list_name?.trim() || null;
  if (!collectionName && !spotify.isSingle && metadata.fetchCollectionName) {
    collectionName = await metadata.fetchCollectionName(url, signal);
  }
  if (collectionName) {
    for (const t of tracks) {
      if (typeof t?.list_name !== "string" || t.list_name.trim() === "")
        t.list_name = collectionName;
    }
    summary.collection = collectionName;
  }

  const seen = previous?.seen ?? {};
  const failed = { ...(previous?.failed ?? {}) };
  const { added, removed, current } = diffPlaylist(seen, tracks);
  summary.total = current.size;
  summary.removed = removed.map((r) => ({
    song_id: r.song_id ?? null,
    name: `${r.artist || "Unknown"} - ${r.title || "?"}`,
  }));
  for (const r of removed) {
    logger.info(
      `  👋 Quitadas de Spotify (el archivo local se queda): ${r.artist || "Unknown"} - ${r.title || "?"}`,
    );
    delete failed[r.key];
  }

  // Trabajo de esta corrida: nuevas + faltantes en disco +
  // reintentos vencidos. Una fallida con backoff vigente NO se
  // reintenta aunque falte el archivo: para eso es el backoff.
  const musicDir = config.get("paths.music");
  const audioFiles = fs.existsSync(musicDir) ? listAudioFiles(musicDir) : [];
  const work = new Map();
  const retryPending = [];
  for (const [key, track] of current) {
    const failure = failed[key];
    const retryDue =
      failure && new Date(failure.nextRetryAt).getTime() <= now.getTime();
    if (failure && !retryDue) {
      retryPending.push({
        song_id: track.song_id ?? null,
        name: trackLabel(track),
        attempts: failure.attempts,
        nextRetryAt: failure.nextRetryAt,
      });
      continue;
    }
    // Nueva pero ya presente en su carpeta no es trabajo: el
    // pipeline normal también la saltaría. Trabajo = faltante en
    // destino (nueva, apartada o reutilizable de otra carpeta) o
    // reintento vencido.
    const missing = !trackFileInDestination(track, audioFiles, musicDir);
    if (missing || retryDue) work.set(key, track);
  }
  summary.retryPending = retryPending;
  summary.added = summary.seeded ? 0 : added.length;

  if (summary.seeded) {
    logger.info(
      `  🌱 Vigía: primera vez con ${summary.collection || url}; se siembra el estado ` +
        `(${summary.total} pista(s)) y solo se descarga lo que falte en disco (${work.size}).`,
    );
  }

  if (work.size === 0) {
    summary.unchanged = removed.length === 0;
    logger.info(
      `  👁️ Vigía ${summary.collection || url}: sin cambios ` +
        `(${summary.total} pista(s), ${retryPending.length} reintento(s) en espera).`,
    );
  } else {
    logger.info(
      `  👁️ Vigía ${summary.collection || url}: ${work.size} pista(s) a resolver ` +
        `(${summary.added} nueva(s), ${removed.length} quitada(s) reportada(s)).`,
    );
    let outcome = null;
    let runError = null;
    try {
      outcome = await runFn([url], {
        config,
        signal,
        refreshMetadata: false,
        onlySongIds: new Set(work.keys()),
        deps: { ...(runDeps ?? {}), metadata },
      });
    } catch (err) {
      runError = err;
      logger.error(`  ✖ Vigía: la descarga falló: ${err.message}`);
    }
    const missingKeys = new Set(
      (outcome?.summary?.missingTracks ?? []).map((m) => m.key).filter(Boolean),
    );
    summary.reused = outcome?.summary?.reused ?? 0;
    for (const [key, track] of work) {
      const ok = !runError && !missingKeys.has(key);
      if (ok) {
        delete failed[key];
        summary.downloaded++;
      } else {
        const attempts = (failed[key]?.attempts ?? 0) + 1;
        const missing = outcome?.summary?.missingTracks?.find(
          (m) => m.key === key,
        );
        const reason =
          runError?.message ?? missing?.reason ?? "sin archivo tras la corrida";
        const reasonCode =
          runError?.reasonCode ?? runError?.code ?? missing?.reasonCode ?? null;
        failed[key] = {
          song_id: track.song_id ?? null,
          title: track.name || "",
          artist: track.artists?.length ? track.artists.join(", ") : track.artist || "",
          attempts,
          lastAttemptAt: now.toISOString(),
          nextRetryAt: nextRetryIso(attempts, now),
          reason,
          reasonCode,
          retryAfterSec: missing?.retryAfterSec ?? null,
        };
        summary.failed.push({
          song_id: track.song_id ?? null,
          name: trackLabel(track),
          attempts,
          nextRetryAt: failed[key].nextRetryAt,
          reason,
          reasonCode,
          retryAfterSec: missing?.retryAfterSec ?? null,
        });
        logger.warn(
          `  ⏳ Vigía: "${trackLabel(track)}" falló (intento ${attempts}); ` +
            `próximo reintento desde ${failed[key].nextRetryAt.slice(0, 10)}.`,
        );
      }
    }
    // downloaded cuenta resueltas; las reutilizadas van aparte en
    // el resumen, así que se descuentan para no contar doble.
    summary.downloaded = Math.max(0, summary.downloaded - summary.reused);
  }

  state.playlists[stateKey] = {
    url,
    type: spotify.type,
    collection: summary.collection,
    seen: Object.fromEntries(
      [...current.entries()].map(([key, track]) => [key, seenEntryOf(track)]),
    ),
    failed,
    lastReconciledAt: now.toISOString(),
  };
  return summary;
};

export const runWatch = async (
  inputs,
  { config, signal, refreshMetadata = false, deps = {} } = {},
) => {
  const urls = resolveWatchInputs(inputs, config);
  const logDir = config.get("paths.log");
  const statePath = deps.statePath ?? path.join(logDir, WATCH_STATE_FILE);
  const reportPath = deps.reportPath ?? path.join(logDir, WATCH_REPORT_FILE);
  const now = deps.now ? deps.now() : new Date();
  const state = loadWatchState(statePath);
  const metadata = buildMetadata({ config, deps });
  const runFn = deps.runFn ?? (await import("../orchestrator.js")).run;

  logger.info(`👁️ Vigía: reconciliando ${urls.length} playlist(s) seguidas…`);
  const playlists = [];
  for (const input of urls) {
    if (signal?.aborted) break;
    try {
      playlists.push(
        await reconcilePlaylist({
          input,
          state,
          config,
          signal,
          refreshMetadata,
          metadata,
          runFn,
          runDeps: deps.runDeps,
          now,
        }),
      );
    } catch (err) {
      // URL inválida u otro error por playlist: se reporta y se
      // sigue con la siguiente, sin tocar su estado.
      logger.error(`  ✖ Vigía: ${input}: ${err.message}`);
      playlists.push({
        url: input,
        metadataError: err.message,
        added: 0,
        removed: [],
        downloaded: 0,
        reused: 0,
        failed: [],
        retryPending: [],
        unchanged: false,
      });
    }
    // Estado tras cada playlist: si el cron mata el proceso a
    // mitad, lo ya reconciliado no se repite ni se pierde.
    writeJsonAtomic(statePath, state);
  }

  const totals = {
    playlists: playlists.length,
    added: playlists.reduce((n, p) => n + (p.added ?? 0), 0),
    removed: playlists.reduce((n, p) => n + (p.removed?.length ?? 0), 0),
    downloaded: playlists.reduce((n, p) => n + (p.downloaded ?? 0), 0),
    reused: playlists.reduce((n, p) => n + (p.reused ?? 0), 0),
    failed: playlists.reduce((n, p) => n + (p.failed?.length ?? 0), 0),
    retryPending: playlists.reduce((n, p) => n + (p.retryPending?.length ?? 0), 0),
    metadataErrors: playlists.filter((p) => p.metadataError).length,
    unchanged: playlists.filter((p) => p.unchanged).length,
  };
  const report = {
    version: 1,
    generatedAt: now.toISOString(),
    playlists,
    totals,
  };
  writeJsonAtomic(reportPath, report);
  logger.info(
    `👁️ Vigía: ${totals.added} nueva(s), ${totals.downloaded} descargada(s), ` +
      `${totals.reused} reutilizada(s), ${totals.removed} quitada(s) reportada(s), ` +
      `${totals.failed} fallida(s) con backoff, ${totals.retryPending} reintento(s) en espera, ` +
      `${totals.unchanged}/${totals.playlists} sin cambios.`,
  );
  logger.info(`  Reporte del vigía: ${reportPath}`);
  const exitCode = totals.metadataErrors > 0 || totals.failed > 0 ? 1 : 0;
  return { exitCode, report };
};
