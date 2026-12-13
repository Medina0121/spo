// Entrada CLI de la auditoría: --audit [urls...] [--fix] [--fix-quality]
// Sin URLs audita toda la carpeta configurada contra sí misma.
// Con URLs lee la metadata esperada de Spotify (spotdl save, igual
// que la descarga) y audita esas pistas contra disco.
// --fix es explícito y separado: aparta a .bak lo sospechoso y
// re-descarga con el motor actual vía run() del orchestrator.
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
  planFix,
  writeAuditReport,
} from "./libraryAudit.js";

export const parseCliArgs = (args) => {
  const flags = new Set(args.filter((a) => a.startsWith("--")));
  return {
    audit: flags.has("--audit"),
    fix: flags.has("--fix"),
    fixQuality: flags.has("--fix-quality"),
    refreshMetadata: flags.has("--refresh"),
    inputs: args.filter((a) => !a.startsWith("--")),
    unknownFlags: [...flags].filter(
      (f) => !["--audit", "--fix", "--fix-quality", "--refresh"].includes(f),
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
  return { tracks, errors };
};

// Devuelve { exitCode, report }. Exit 0 sin hallazgos alta/media,
// 2 con hallazgos (auditoría encontró trabajo), 1 error fatal.
export const runAudit = async (
  inputs,
  { config, signal, refreshMetadata = false, fix = false, fixQuality = false, deps = {} } = {},
) => {
  const musicDir = config.get("paths.music");
  const logDir = config.get("paths.log");
  const concurrency = Math.min(config.get("concurrency", 2) || 2, 4);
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
    });
  } else {
    const { tracks, errors } = await fetchExpectedTracks({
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
    });
    report.metadataErrors = errors;
  }
  const reportFile = writeAuditReport(report, logDir);
  logger.info(formatAuditReport(report));
  logger.info(`  Reporte JSON: ${reportFile}`);
  const hasWork =
    report.summary.bySeverity.alta > 0 || report.summary.bySeverity.media > 0;
  if (!fix) return { exitCode: hasWork ? 2 : 0, report };

  const plan = planFix(report, { fixQuality });
  const moved = applyFixBackups(plan, musicDir);
  for (const m of moved) logger.info(`  📦 Apartado a .bak: ${m.from} → ${m.to}`);
  logger.info(
    `  Autocorrección: ${moved.length} archivo(s) apartado(s), ${plan.missing} faltante(s); re-descargando con el motor actual…`,
  );
  const rerun = deps.rerun ?? (await import("../orchestrator.js")).run;
  const { exitCode } = await rerun(inputs, { config, signal, refreshMetadata });
  return { exitCode, report, moved };
};
