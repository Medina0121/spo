// src/utils/mediaTools.js
//
// Detección ffmpeg/ffprobe para capabilities, arranque y reportes.
// En Debian el paquete `ffmpeg` trae ambos binarios; si falta
// ffprobe, spo degrada de forma explícita: la descarga sigue, pero
// no verifica duración/códec/bitrate ni mide calidad (null, nunca
// inventado). Si falta ffmpeg, yt-dlp/spotdl no pueden extraer ni
// convertir audio y la portada del Cast tampoco se genera.

import { spawnSync } from "node:child_process";

export const FFPROBE_UNAVAILABLE = "FFPROBE_UNAVAILABLE";
export const FFMPEG_UNAVAILABLE = "FFMPEG_UNAVAILABLE";

const firstLine = (value) =>
  String(value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 160) ?? null;

const probeOne = (name, spawnSyncFn) => {
  try {
    const result = spawnSyncFn(name, ["-version"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    if (result?.error) {
      return {
        available: false,
        version: null,
        reasonCode:
          result.error.code === "ENOENT"
            ? name === "ffprobe"
              ? FFPROBE_UNAVAILABLE
              : FFMPEG_UNAVAILABLE
            : `${name.toUpperCase()}_PROBE_FAILED`,
        detail: result.error.message ?? String(result.error),
      };
    }
    if (result?.status !== 0) {
      return {
        available: false,
        version: null,
        reasonCode: `${name.toUpperCase()}_PROBE_FAILED`,
        detail:
          firstLine(result?.stderr) ??
          `${name} -version salió con código ${result?.status ?? "?"}`,
      };
    }
    return {
      available: true,
      version: firstLine(result.stdout) ?? firstLine(result.stderr),
      reasonCode: null,
      detail: null,
    };
  } catch (err) {
    return {
      available: false,
      version: null,
      reasonCode:
        err?.code === "ENOENT"
          ? name === "ffprobe"
            ? FFPROBE_UNAVAILABLE
            : FFMPEG_UNAVAILABLE
          : `${name.toUpperCase()}_PROBE_FAILED`,
      detail: err?.message ?? String(err),
    };
  }
};

export const probeMediaTools = ({ spawnSyncFn = spawnSync } = {}) => {
  const ffmpeg = probeOne("ffmpeg", spawnSyncFn);
  const ffprobe = probeOne("ffprobe", spawnSyncFn);
  const degraded = [
    ...(!ffmpeg.available ? ["ffmpeg"] : []),
    ...(!ffprobe.available ? ["ffprobe"] : []),
  ];
  const warnings = [];
  if (!ffmpeg.available) {
    warnings.push(
      "ffmpeg no disponible: yt-dlp/spotdl no pueden extraer ni convertir audio y la portada del Cast no se genera. En Debian/Ubuntu instala el paquete ffmpeg (trae ffmpeg y ffprobe).",
    );
  }
  if (!ffprobe.available) {
    warnings.push(
      "ffprobe no disponible: las descargas no se verifican por duración/códec/bitrate y la calidad se reporta sin medir (null). En Debian/Ubuntu instala el paquete ffmpeg (trae ffmpeg y ffprobe) y reinicia spo.",
    );
  }
  return {
    ffmpeg,
    ffprobe,
    ffmpegAvailable: ffmpeg.available,
    ffprobeAvailable: ffprobe.available,
    degraded,
    warnings,
    installHint:
      degraded.length > 0
        ? "Debian/Ubuntu: sudo apt install ffmpeg · Fedora: sudo dnf install ffmpeg · Termux: pkg install ffmpeg. Después reinicia spo y comprueba con ffmpeg -version && ffprobe -version."
        : null,
  };
};

// Caché de proceso: capabilities puede pedirse seguido y lanzar dos
// procesos por petición es desperdicio. TTL corto para que instalar
// el paquete se refleje sin reiniciar si el cliente reintenta luego;
// el arranque y cada corrida también avisan (ver server/index.js y
// orchestrator), así que nadie depende solo de capabilities.
const CACHE_TTL_MS = 60_000;
let cached = null;
let cachedAtMs = 0;

export const getMediaTools = ({
  spawnSyncFn = null,
  now = () => Date.now(),
  forceRefresh = false,
} = {}) => {
  if (spawnSyncFn) return probeMediaTools({ spawnSyncFn });
  if (!forceRefresh && cached && now() - cachedAtMs < CACHE_TTL_MS) {
    return cached;
  }
  cached = probeMediaTools();
  cachedAtMs = now();
  return cached;
};

export const resetMediaToolsCache = () => {
  cached = null;
  cachedAtMs = 0;
};
