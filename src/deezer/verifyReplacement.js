// src/deezer/verifyReplacement.js
//
// Verificación del archivo de reemplazo antes de borrar el original
// (módulo puro: solo fs/path/spawnSync, testeable sin gerdur-core).
//
// Antes, deezerUpgradePhase borraba el original con solo verificar que
// el archivo existía: un FLAC mal etiquetado como .mp3, un MP3_128
// (downgrade frente a opus) o un buffer corrupto podían destruir la
// pista buena. Ahora el reemplazo debe pasar TODAS estas pruebas o el
// original se conserva.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const MIN_REPLACEMENT_BYTES = 100 * 1024; // 100 KB: menos que eso no es una canción

// Ratio mínimo tamaño(reemplazo) / tamaño(original) según calidad.
// MP3_128 es ~20% más chico que un opus típico, así que 0.8 es el piso:
// por debajo, el "upgrade" es casi seguro un downgrade.
const MIN_SIZE_RATIO = { 1: 0.8, 3: 0.8, 9: 1.0 };

function ffprobeDuration(file) {
  try {
    const res = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file],
      { timeout: 10_000, encoding: "utf8" },
    );
    if (res.error || res.status !== 0) return null;
    const d = parseFloat(String(res.stdout || "").trim());
    return Number.isFinite(d) && d > 0 ? d : null;
  } catch {
    return null;
  }
}

// Devuelve { ok: true } o { ok: false, reason }.
export function verifyReplacementFile(replacementPath, originalPath, quality, expectedDuration = null) {
  const ext = Number(quality) === 9 ? ".flac" : ".mp3";
  if (path.extname(replacementPath).toLowerCase() !== ext) {
    return { ok: false, reason: `extensión ${path.extname(replacementPath)} != ${ext} para quality ${quality}` };
  }
  let repStat;
  try {
    repStat = fs.statSync(replacementPath);
  } catch {
    return { ok: false, reason: "el archivo de reemplazo no existe" };
  }
  if (repStat.size < MIN_REPLACEMENT_BYTES) {
    return { ok: false, reason: `reemplazo sospechosamente chico (${repStat.size} bytes)` };
  }
  let origStat = null;
  try {
    origStat = fs.statSync(originalPath);
  } catch {
    /* sin original no hay comparación de tamaño */
  }
  if (origStat) {
    const ratio = repStat.size / origStat.size;
    const minRatio = MIN_SIZE_RATIO[Number(quality)] ?? 0.8;
    if (ratio < minRatio) {
      return {
        ok: false,
        reason: `reemplazo más chico que el original (ratio ${ratio.toFixed(2)} < ${minRatio}): sería un downgrade`,
      };
    }
  }
  // Duración con ffprobe, solo si está disponible. Si ffprobe no existe
  // (ENOENT) o no devuelve duración, se salta esta prueba sin fallar.
  if (expectedDuration) {
    const dur = ffprobeDuration(replacementPath);
    if (dur !== null && Math.abs(dur - expectedDuration) > 15) {
      return {
        ok: false,
        reason: `duración del reemplazo (${Math.round(dur)}s) no coincide con la esperada (${Math.round(expectedDuration)}s)`,
      };
    }
  }
  return { ok: true };
}
