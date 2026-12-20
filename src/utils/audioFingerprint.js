// Huella acústica con Chromaprint/fpcalc (ítem 20, entrega A1).
//
// Validado en Termux (2026-12-20): fpcalc 1.6.0 tarda ~1.2 s en
// 120 s de audio; la misma grabación re-encodeada a 96k dio 98.8%
// de similitud y otra canción 53.2% (azar ~50%). Sin huella de
// Spotify esto solo compara archivos entre sí: identidad de audio,
// no prueba por sí solo que sea la versión pedida. Sin fpcalc
// degrada a { skipped: true }, igual que ffprobe en la auditoría.
import { spawn } from "node:child_process";

export const FINGERPRINT_LENGTH_S = 120;
export const FINGERPRINT_TIMEOUT_MS = 30_000;
export const FINGERPRINT_MAX_OFFSET_FRAMES = 80;
export const SAME_RECORDING_THRESHOLD = 90;
export const DOUBTFUL_THRESHOLD = 70;

const POPCOUNT = Array.from({ length: 256 }, (_, i) => {
  let n = i;
  let bits = 0;
  while (n) {
    bits += n & 1;
    n >>= 1;
  }
  return bits;
});

const popcount32 = (value) => {
  const v = value >>> 0;
  return (
    POPCOUNT[v & 0xff] +
    POPCOUNT[(v >>> 8) & 0xff] +
    POPCOUNT[(v >>> 16) & 0xff] +
    POPCOUNT[(v >>> 24) & 0xff]
  );
};

export const classifySimilarity = (similarity) => {
  if (similarity == null || !Number.isFinite(similarity)) return "sin-datos";
  if (similarity >= SAME_RECORDING_THRESHOLD) return "misma-grabacion";
  if (similarity >= DOUBTFUL_THRESHOLD) return "dudosa";
  return "distinta";
};

// Salida de `fpcalc -raw`: líneas DURATION=<s> y
// FINGERPRINT=<int>,<int>,... (enteros con signo de 32 bits).
export const parseFpcalcOutput = (stdout) => {
  let duration = null;
  let fingerprint = null;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (line.startsWith("DURATION=")) {
      const parsed = Number.parseFloat(line.slice("DURATION=".length));
      duration = Number.isFinite(parsed) ? parsed : null;
    } else if (line.startsWith("FINGERPRINT=")) {
      const values = line
        .slice("FINGERPRINT=".length)
        .split(",")
        .map((v) => Number.parseInt(v, 10))
        .filter((v) => Number.isFinite(v))
        .map((v) => v >>> 0);
      fingerprint = values.length ? values : null;
    }
  }
  if (!fingerprint) return null;
  return { duration, fingerprint };
};

const similarityAtOffset = (a, b, offset) => {
  // offset > 0: b empieza offset frames después que a.
  const startA = Math.max(0, -offset);
  const startB = Math.max(0, offset);
  const frames = Math.min(a.length - startA, b.length - startB);
  if (frames <= 0) return null;
  let differingBits = 0;
  for (let i = 0; i < frames; i++) {
    differingBits += popcount32(a[startA + i] ^ b[startB + i]);
  }
  return {
    similarity: Math.round(1000 * (1 - differingBits / (32 * frames))) / 10,
    offset,
    frames,
  };
};

// Similitud Hamming con búsqueda de desplazamiento acotada, para
// intros corridas. Se exige solape suficiente para que un tramo
// corto no invente una coincidencia: al menos la mitad de la huella
// más corta y 20 frames. Devuelve null sin datos comparables.
export const fingerprintSimilarity = (
  a,
  b,
  { maxOffset = FINGERPRINT_MAX_OFFSET_FRAMES, offsets = null } = {},
) => {
  if (!a?.length || !b?.length) return null;
  const minOverlap = Math.max(20, Math.floor(Math.min(a.length, b.length) / 2));
  const candidates = offsets ?? Array.from(
    { length: maxOffset * 2 + 1 },
    (_, i) => i - maxOffset,
  );
  let best = null;
  for (const offset of candidates) {
    const result = similarityAtOffset(a, b, offset);
    if (!result || result.frames < minOverlap) continue;
    if (!best || result.similarity > best.similarity) best = result;
  }
  if (!best) return null;
  return { ...best, classification: classifySimilarity(best.similarity) };
};

export const fingerprintFile = (
  filePath,
  {
    spawnFn = spawn,
    timeoutMs = FINGERPRINT_TIMEOUT_MS,
    lengthS = FINGERPRINT_LENGTH_S,
  } = {},
) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawnFn("fpcalc", ["-raw", "-length", String(lengthS), filePath]);
    } catch (err) {
      resolve({ skipped: true, reason: err.message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill?.("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        skipped: true,
        reason: err.code === "ENOENT" ? "fpcalc no disponible" : `fpcalc falló: ${err.message}`,
        unavailable: err.code === "ENOENT",
      });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ skipped: true, reason: `fpcalc excedió ${timeoutMs} ms` });
        return;
      }
      if (status !== 0) {
        resolve({
          skipped: true,
          reason: `fpcalc no pudo leer el archivo (${stderr.trim().slice(0, 120) || `exit ${status}`})`,
        });
        return;
      }
      const parsed = parseFpcalcOutput(stdout);
      if (!parsed) {
        resolve({ skipped: true, reason: "fpcalc devolvió salida ilegible" });
        return;
      }
      resolve({ skipped: false, ...parsed });
    });
  });
