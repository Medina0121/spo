// Entrada CLI de la auditoría:
//   --audit [urls...] [--fix] [--fix-durations] [--fix-durations-all]
//                     [--fix-lyrics] [--fix-quality]
// Sin URLs audita toda la carpeta configurada contra sí misma.
// Con URLs lee la metadata esperada de Spotify (spotdl save, igual
// que la descarga) y audita esas pistas contra disco.
// --fix es explícito y separado: aparta a .bak lo accionable sin
// ambigüedad y re-descarga con el motor actual vía run().
// Las banderas --fix-* implican --fix (pedirlas ya es la orden
// explícita) pero exigen --audit y URLs. Cada una suma su categoría:
// duraciones media (all: también baja), letras, bitrate pobre.
import path from "node:path";
import logger from "../logger.js";
import ProcessFactory from "../utils/ProcessFactory.js";
import PersistentCache from "../utils/PersistentCache.js";
import { resolvePythonExecutable } from "../utils/python.js";
import SpotifyMetadata from "../spotify/SpotifyMetadata.js";
import SpotifyUrl from "../spotify/SpotifyUrl.js";
import {
  applyFixBackups,
  auditExpectedTracks,
  auditWholeLibrary,
  formatAuditReport,
  formatFixPlan,
  planFix,
  restoreBackupsWithoutReplacement,
  writeAuditReport,
} from "./libraryAudit.js";

export const FIX_FLAGS = [
  "--fix",
  "--fix-durations",
  "--fix-durations-all",
  "--fix-lyrics",
  "--fix-quality",
];

export const parseCliArgs = (args) => {
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  const fixDurations = flags.has("--fix-durations");
  const fixDurationsAll = flags.has("--fix-durations-all");
  const fixLyrics = flags.has("--fix-lyrics");
  const fixQuality = flags.has("--fix-quality");
  return {
    audit: flags.has("--audit"),
    watch: flags.has("--watch"),
    // Las banderas selectivas implican --fix: nombrar la categoría
    // ya es la orden explícita de corregirla.
    fix: flags.has("--fix") || fixDurations || fixDurationsAll || fixLyrics || fixQuality,
    fixDurations,
    fixDurationsAll,
    fixLyrics,
    fixQuality,
    refreshMetadata: flags.has("--refresh"),
    inputs: args.filter((a) => !a.startsWith("--")),
    unknownFlags: [...flags].filter(
      (f) => !["--audit", "--watch", "--refresh", ...FIX_FLAGS].includes(f),
    ),
  };
};

const fetchExpectedTracks = async ({ inputs, config, signal, refreshMetadata, deps }) => {
  const metadata =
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
          filePath: path.join(config.get("paths.log"), "metadata-cache.json"),
          logger,
          ttlMs: config.get("spotify.metadata_cache_ttl_ms", 24 * 3600 * 1000),
          maxEntries: 200,
        }),
    });
  const tracks = [];
  const seen = new Set();
  const errors = [];
  for (const input of inputs) {
    const spotify = new SpotifyUrl(input);
    const source = spotify.canonical();
    try {
      const fetched = await metadata.fetch(source, signal, {
        forceRefresh: refreshMetadata,
      });
      let collectionName =
        fetched.find((t) => typeof t?.list_name === "string" && t.list_name.trim())
          ?.list_name?.trim() || null;
      if (!collectionName && !spotify.isSingle && metadata.fetchCollectionName) {
        collectionName = await metadata.fetchCollectionName(source, signal);
      }
      for (const t of fetched) {
        if (collectionName && !t.list_name) t.list_name = collectionName;
        const key = `${(t.artist || (t.artists || []).join(",")).toLowerCase()}::${(t.name || "").toLowerCase()}::${t.list_name || ""}`;
        if (seen.has(key)) continue;
        seen.add(key);
        tracks.push(t);
      }
      logger.info(`  ${source}: ${fetched.length} pista(s) esperada(s).`);
    } catch (err) {
      errors.push({ input: source, error: err.message });
      logger.error(`  ✖ No se pudo leer metadata de ${source}: ${err.message}`);
    }
  }
  return { tracks, errors, metadata };
};

// Devuelve { exitCode, report }. Exit 0 sin hallazgos alta/media,
// 2 con hallazgos (auditoría encontró trabajo), 1 error fatal.
export const runAudit = async (
  inputs,
  {
    config,
    signal,
    refreshMetadata = false,
    fix = false,
    fixQuality = false,
    fixDurations = false,
    fixDurationsAll = false,
    fixLyrics = false,
    deps = {},
  } = {},
) => {
  fix = fix || fixQuality || fixDurations || fixDurationsAll || fixLyrics;
  const musicDir = config.get("paths.music");
  const logDir = config.get("paths.log");
  const concurrency = Math.min(config.get("concurrency", 2) || 2, 4);
  // Caché de huellas junto a los demás cachés (paths.cache cae a
  // paths.log en el CLI). Clave ruta+mtime+tamaño: sin TTL corto,
  // la propia clave invalida si el archivo cambia.
  const fingerprintCache =
    deps.fingerprintCache ??
    new PersistentCache({
      filePath: path.join(config.get("paths.cache") || logDir, "fingerprint-cache.json"),
      logger,
      ttlMs: 365 * 24 * 3600 * 1000,
      maxEntries: 5000,
    });
  let report;
  if (inputs.length === 0) {
    if (fix) {
      throw new Error(
        "--fix necesita las URLs de playlist/track: sin referencia de Spotify no se re-descarga nada.",
      );
    }
    logger.info(`🔎 Auditoría de toda la biblioteca en ${musicDir} (sin referencia Spotify).`);
    report = await auditWholeLibrary({
      musicDir,
      concurrency,
      probeFile: deps.probeFile,
      fingerprintCache,
      fingerprintFileFn: deps.fingerprintFileFn,
    });
  } else {
    const { tracks, errors, metadata } = await fetchExpectedTracks({
      inputs,
      config,
      signal,
      refreshMetadata,
      deps,
    });
    if (tracks.length === 0) {
      throw new Error("No se pudo leer la metadata de ninguna entrada; nada que auditar.");
    }
    report = await auditExpectedTracks({
      tracks,
      musicDir,
      concurrency,
      probeFile: deps.probeFile,
      fingerprintCache,
      fingerprintFileFn: deps.fingerprintFileFn,
    });
    report.metadataErrors = errors;
    report._metadata = metadata;
  }
  const sharedMetadata = report._metadata;
  delete report._metadata;
  const reportFile = writeAuditReport(report, logDir);
  logger.info(formatAuditReport(report));
  logger.info(`  Reporte JSON: ${reportFile}`);
  const hasWork =
    report.summary.bySeverity.alta > 0 || report.summary.bySeverity.media > 0;
  if (!fix) return { exitCode: hasWork ? 2 : 0, report };

  const plan = planFix(report, {
    fixQuality,
    fixDurations,
    fixDurationsAll,
    fixLyrics,
  });
  // Previo antes de tocar nada: qué se aparta, qué se descarga y
  // por qué. Sin plan accionable no se mueve ni se re-descarga.
  logger.info(formatFixPlan(plan));
  if (plan.actions.length === 0) return { exitCode: hasWork ? 2 : 0, report, moved: [], plan };
  const moved = applyFixBackups(plan, musicDir);
  for (const m of moved) logger.info(`  📦 Apartado a .bak: ${m.from} → ${m.to}`);
  logger.info(
    `  Autocorrección: ${moved.length} archivo(s) apartado(s), ${plan.missing} faltante(s); re-descargando con el motor actual…`,
  );
  const rerun = deps.rerun ?? (await import("../orchestrator.js")).run;
  let exitCode = 1;
  let rerunError = null;
  try {
    ({ exitCode } = await rerun(inputs, {
      config,
      signal,
      refreshMetadata,
      // --fix-lyrics explícito: re-buscar esas letras aunque la
      // caché de sin-letra las tenga marcadas (instrumental incluida:
      // si sigue sin haber, la caché se renueva y no se insiste más).
      forceLyricsFiles: plan.lyricsFiles,
      // Misma instancia: RAM-caché de la auditoría, sin releer la
      // playlist entera en la re-descarga (Comunes tardó 14 min ahí).
      deps: { ...(deps.rerunDeps ?? {}), metadata: sharedMetadata },
    }));
  } catch (err) {
    rerunError = err;
    logger.error(`  ✖ La re-descarga falló: ${err.message}`);
  }
  // Auto-restauración: lo apartado sin reemplazo vuelve solo a su
  // nombre original (Arturo, corrida Todo: nadie debe renombrar
  // .bak a mano). Lo que sí tuvo reemplazo conserva su .bak como
  // respaldo de la versión vieja. Se agrupa por pista para no
  // repetir el aviso por audio y letra.
  const { restored, kept, failed: restoreFailed } =
    restoreBackupsWithoutReplacement(moved, musicDir);
  const nameByFile = new Map(
    plan.actions.filter((a) => a.file).map((a) => [a.file, a.name]),
  );
  const restoredByTrack = new Map();
  for (const m of restored) {
    const audioFile = m.from.replace(/\.(lrc|lyrics\.txt)$/, ".opus");
    const name =
      nameByFile.get(m.from) ??
      nameByFile.get(audioFile) ??
      m.from.replace(/\.[^.]+$/, "");
    if (!restoredByTrack.has(name)) restoredByTrack.set(name, []);
    restoredByTrack.get(name).push(m.from);
  }
  for (const [name, files] of restoredByTrack) {
    logger.warn(
      `  ↩️ No se pudo recuperar/mejorar "${name}": quedó como estaba ` +
        `(restaurado automáticamente: ${files.join(", ")}).`,
    );
  }
  for (const m of restoreFailed) {
    logger.error(
      `  ✖ No se pudo restaurar ${m.from} desde ${m.to}: ${m.error}. ` +
        "El archivo sigue en el respaldo.",
    );
  }
  if (rerunError) exitCode = 1;
  return {
    exitCode,
    report,
    moved,
    plan,
    restored,
    keptBackups: kept,
    notRestored: restoreFailed,
  };
};
