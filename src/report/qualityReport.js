// Reporte de calidad por corrida (paso 3, 2026-12-13).
//
// Bitrate/códec MEDIDOS con ffprobe sobre el archivo final en disco
// (reutiliza probeAudioFile de la auditoría), nunca el estimado de
// búsqueda: lo que se reporta es lo que quedó guardado. Cubre lo
// descargado en esta corrida y el estado de la biblioteca completa.
// Sin ffprobe se reporta sin bitrate (measured=0), no se inventa.
import fs from "node:fs";
import path from "node:path";
import { mapBounded, probeAudioFile } from "../audit/libraryAudit.js";
import { AUDIO_EXT_RE, ensureDir } from "../utils/files.js";

export const BITRATE_BUCKETS = [
  { key: "gte140", label: "≥140", test: (kbps) => kbps >= 140 },
  { key: "130-139", label: "130–139", test: (kbps) => kbps >= 130 && kbps < 140 },
  { key: "110-129", label: "110–129", test: (kbps) => kbps >= 110 && kbps < 130 },
  { key: "lt110", label: "<110", test: (kbps) => kbps < 110 },
];

const round1 = (n) => Math.round(n * 10) / 10;

const lyricsStateOf = (musicDir, relFile) => {
  const base = path.join(musicDir, relFile).replace(AUDIO_EXT_RE, "");
  if (fs.existsSync(`${base}.lrc`)) return "sincronizada";
  if (fs.existsSync(`${base}.lyrics.txt`)) return "plana";
  return "ausente";
};

// Resume un conjunto de pistas ya sondeadas: distribución por
// bitrate, promedio/mediana, códecs, peor pista y letras.
// [#MEJORAS-18] Con lyricsMissingReasons (Map archivo → motivo de la
// corrida), las ausentes se desglosan en ausentePorRateLimit (429 tras
// reintentos o circuito abierto por 429), ausenteSinLetra (los
// proveedores respondieron y no hay letra) y ausenteMotivoDesconocido
// (resto, o sin intento en esta corrida). Los tres suman `ausente`.
// Sin el mapa no se desglosa: la biblioteca mantiene la forma anterior.
export const summarizeQuality = (tracks, lyricsMissingReasons = null) => {
  const measured = tracks.filter((t) => t.bitrateKbps != null);
  const distribution = Object.fromEntries(
    BITRATE_BUCKETS.map((b) => [
      b.key,
      measured.filter((t) => b.test(t.bitrateKbps)).length,
    ]),
  );
  const codecs = {};
  for (const t of tracks) {
    const codec = t.codec || "desconocido";
    codecs[codec] = (codecs[codec] || 0) + 1;
  }
  // [#ORQUESTADOR-PARALELO] Conteo por fuente de descarga
  // (official/reupload/deezer/soundcloud/unknown); lo alimenta
  // sourceByFile en buildQualityReport.
  const sources = {};
  for (const t of tracks) {
    const source = t.source || "unknown";
    sources[source] = (sources[source] || 0) + 1;
  }
  const sorted = measured.map((t) => t.bitrateKbps).sort((a, b) => a - b);
  const median = sorted.length
    ? sorted.length % 2
      ? sorted[(sorted.length - 1) / 2]
      : round1((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
    : null;
  const worst = measured.length
    ? measured.reduce((a, b) => (b.bitrateKbps < a.bitrateKbps ? b : a))
    : null;
  const lyrics = { sincronizada: 0, plana: 0, ausente: 0 };
  for (const t of tracks) lyrics[t.lyrics] = (lyrics[t.lyrics] || 0) + 1;
  if (lyricsMissingReasons) {
    const reasonOf = (file) =>
      lyricsMissingReasons.get?.(file) ?? lyricsMissingReasons[file] ?? null;
    let ausentePorRateLimit = 0;
    let ausenteSinLetra = 0;
    let ausenteMotivoDesconocido = 0;
    for (const t of tracks) {
      if (t.lyrics !== "ausente") continue;
      const reason = reasonOf(t.file);
      if (reason === "rate-limited") ausentePorRateLimit++;
      else if (reason === "not-found") ausenteSinLetra++;
      else ausenteMotivoDesconocido++;
    }
    lyrics.ausentePorRateLimit = ausentePorRateLimit;
    lyrics.ausenteSinLetra = ausenteSinLetra;
    lyrics.ausenteMotivoDesconocido = ausenteMotivoDesconocido;
  }
  return {
    tracks: tracks.length,
    measured: measured.length,
    unmeasured: tracks.length - measured.length,
    distribution,
    averageKbps: sorted.length
      ? round1(sorted.reduce((a, b) => a + b, 0) / sorted.length)
      : null,
    medianKbps: median,
    codecs,
    sources,
    worst: worst
      ? { file: worst.file, codec: worst.codec, bitrateKbps: worst.bitrateKbps }
      : null,
    lyrics,
  };
};

// Sondea biblioteca completa una sola vez y deriva el subconjunto de
// la corrida de ese mismo sondeo (sin ffprobe duplicado).
export const buildQualityReport = async ({
  musicDir,
  runFiles = [],
  // [#MEJORAS-23] Archivos reutilizados de otra carpeta (A2): son
  // nuevos en destino pero NO descargados en esta corrida; el
  // reporte los separa para no contarlos como descarga.
  reusedFiles = [],
  libraryFiles = [],
  probeFile = probeAudioFile,
  concurrency = 4,
  enriched = null,
  failed = [],
  // Estado real ffmpeg/ffprobe (probe de arranque/capabilities).
  // Sin él se infiere del sondeo, como antes; con él, una corrida
  // sin archivos ya no finge "ffprobe no disponible".
  mediaTools = null,
  // [#MEJORAS-18] Map archivo → motivo de la falta de letra, solo
  // para el desglose de la corrida (la biblioteca no se desglosa).
  lyricsMissingReasons = null,
  // [#ORQUESTADOR-PARALELO] Map archivo relativo → {source, score}
  // de la corrida (lo escribe el orquestador); null = sin datos.
  sourceByFile = null,
} = {}) => {
  const sourceOf = (file) => {
    const entry = sourceByFile?.get?.(file) ?? sourceByFile?.[file] ?? null;
    if (!entry) return { source: "unknown", score: null };
    if (typeof entry === "string") return { source: entry, score: null };
    return { source: entry.source ?? "unknown", score: entry.score ?? null };
  };
  const library = [...new Set(libraryFiles)];
  const runSet = new Set(runFiles);
  const probed = await mapBounded(library, concurrency, async (file) => {
    const probe = await probeFile(path.join(musicDir, file));
    return {
      file,
      codec: probe?.codec ?? null,
      bitrateKbps: probe?.skipped ? null : (probe?.bitrateKbps ?? null),
      duration: probe?.duration ?? null,
      ffprobeSkipped: Boolean(probe?.skipped),
      lyrics: lyricsStateOf(musicDir, file),
      ...sourceOf(file),
    };
  });
  const runTracks = probed.filter((t) => runSet.has(t.file));
  // Archivos de la corrida que no están en la lista de biblioteca
  // (no debería pasar; si pasa, se sondean igual para no perderlos).
  const missingRun = [...runSet].filter((f) => !library.includes(f));
  for (const file of missingRun) {
    const probe = await probeFile(path.join(musicDir, file));
    runTracks.push({
      file,
      codec: probe?.codec ?? null,
      bitrateKbps: probe?.skipped ? null : (probe?.bitrateKbps ?? null),
      duration: probe?.duration ?? null,
      ffprobeSkipped: Boolean(probe?.skipped),
      lyrics: lyricsStateOf(musicDir, file),
      ...sourceOf(file),
    });
  }
  const all = [...probed, ...runTracks.filter((t) => missingRun.includes(t.file))];
  const ffprobeAvailable =
    typeof mediaTools?.ffprobeAvailable === "boolean"
      ? mediaTools.ffprobeAvailable
      : all.some((t) => !t.ffprobeSkipped);
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    ffprobeAvailable,
    ffmpegAvailable:
      typeof mediaTools?.ffmpegAvailable === "boolean"
        ? mediaTools.ffmpegAvailable
        : null,
    mediaTools: mediaTools
      ? {
          ffmpegAvailable: mediaTools.ffmpegAvailable ?? null,
          ffprobeAvailable: mediaTools.ffprobeAvailable ?? null,
          degraded: mediaTools.degraded ?? [],
          warnings: mediaTools.warnings ?? [],
          installHint: mediaTools.installHint ?? null,
        }
      : null,
    run: {
      ...summarizeQuality(runTracks, lyricsMissingReasons),
      downloaded: runTracks.filter((t) => !new Set(reusedFiles).has(t.file)).length,
      reused: runTracks.filter((t) => new Set(reusedFiles).has(t.file)).length,
      enriched: enriched
        ? {
            pending: enriched.pending ?? 0,
            enriched: enriched.enriched ?? 0,
            failed: enriched.failed ?? 0,
          }
        : null,
      failed: failed.map((f) => ({
        name: f.name,
        reason: f.reason ?? null,
        reasonCode: f.reasonCode ?? null,
        retryAfterSec: f.retryAfterSec ?? null,
      })),
      details: runTracks,
    },
    library: {
      ...summarizeQuality(probed),
      details: probed,
    },
  };
};

const distributionLine = (summary) =>
  BITRATE_BUCKETS.map(
    (b) => `${b.label}: ${summary.distribution[b.key]}`,
  ).join(" · ");

const codecsLine = (summary) =>
  Object.entries(summary.codecs)
    .sort((a, b) => b[1] - a[1])
    .map(([codec, n]) => `${codec} ${n}`)
    .join(", ") || "sin datos";

// Resumen legible y corto para consola: la corrida manda, la
// biblioteca es una línea de contexto. El detalle va al JSON.
export const formatQualityReport = (report) => {
  const { run, library } = report;
  const lines = ["────────── CALIDAD (ffprobe) ──────────"];
  if (!report.ffprobeAvailable) {
    lines.push(
      "⚠️ ffprobe no disponible: sin bitrate/códec medidos en esta corrida. Instala el paquete ffmpeg (Debian/Ubuntu: sudo apt install ffmpeg) y reinicia spo.",
    );
  }
  if (report.ffmpegAvailable === false) {
    lines.push(
      "⚠️ ffmpeg no disponible: yt-dlp/spotdl no pueden extraer ni convertir audio. Instala el paquete ffmpeg y reinicia spo.",
    );
  }
  const downloadedCount = run.downloaded ?? run.tracks;
  const reusedCount = run.reused ?? 0;
  const reusedSuffix = reusedCount > 0 ? ` · reutilizadas: ${reusedCount}` : "";
  if (run.tracks === 0) {
    lines.push("Descargadas en esta corrida: 0 (nada nuevo que medir).");
  } else if (run.measured === 0) {
    lines.push(
      `Descargadas en esta corrida: ${downloadedCount}${reusedSuffix}, ninguna medida (sin ffprobe).`,
    );
  } else {
    lines.push(
      `Descargadas en esta corrida: ${downloadedCount}${reusedSuffix} (${run.measured} medidas) · ` +
        `promedio ${run.averageKbps} kbps · mediana ${run.medianKbps} kbps`,
    );
    lines.push(`  Bitrate (kbps): ${distributionLine(run)}`);
    lines.push(`  Códecs: ${codecsLine(run)}`);
    const knownSources = Object.entries(run.sources ?? {})
      .filter(([source]) => source !== "unknown")
      .sort((a, b) => b[1] - a[1]);
    if (knownSources.length > 0) {
      lines.push(`  Fuentes: ${knownSources.map(([source, n]) => `${source} ${n}`).join(" · ")}`);
    }
    if (run.worst)
      lines.push(
        `  Peor pista: ${run.worst.file} (${run.worst.bitrateKbps} kbps ${run.worst.codec || "?"})`,
      );
    if (run.unmeasured > 0)
      lines.push(`  Sin medir: ${run.unmeasured} pista(s).`);
  }
  lines.push(
    `  Letras de la corrida: sincronizadas ${run.lyrics.sincronizada} · ` +
      `planas ${run.lyrics.plana} · ausentes ${run.lyrics.ausente}`,
  );
  // [#MEJORAS-18] Desglose de las ausentes, solo cuando hay datos de
  // la corrida (ausentePorRateLimit presente) y hay alguna ausente.
  if (
    run.lyrics.ausente > 0 &&
    run.lyrics.ausentePorRateLimit !== undefined
  ) {
    lines.push(
      `  Sin letra: ${run.lyrics.ausentePorRateLimit} por rate-limit · ` +
        `${run.lyrics.ausenteSinLetra} sin letra en proveedores · ` +
        `${run.lyrics.ausenteMotivoDesconocido} motivo desconocido`,
    );
  }
  if (run.enriched)
    lines.push(
      `  Enriquecidas (ISRC/género): ${run.enriched.enriched}/${run.enriched.pending}`,
    );
  if (run.failed.length > 0) {
    lines.push(`  Fallidas: ${run.failed.length}`);
    for (const f of run.failed)
      lines.push(
        `    - ${f.name}${f.reasonCode ? ` [${f.reasonCode}]` : ""}${f.reason ? `: ${f.reason}` : ""}`,
      );
  }
  if (library.measured > 0) {
    lines.push(
      `Biblioteca: ${library.tracks} audios (${library.measured} medidos) · ` +
        `promedio ${library.averageKbps} kbps · mediana ${library.medianKbps} kbps · ` +
        distributionLine(library),
    );
    lines.push(
      `  Códecs biblioteca: ${codecsLine(library)} · letras sincronizadas ` +
        `${library.lyrics.sincronizada}/${library.tracks}`,
    );
  } else {
    lines.push(
      `Biblioteca: ${library.tracks} audios, sin medición de bitrate.`,
    );
  }
  return lines.join("\n");
};

export const writeQualityReport = (report, logDir) => {
  ensureDir(logDir);
  const file = path.join(logDir, "quality-report.json");
  const tmp = path.join(logDir, `.quality-report.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(report, null, 2));
  fs.renameSync(tmp, file);
  return file;
};
