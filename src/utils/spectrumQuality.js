// Espectro / fuente pobre (ítem 22, solo hallazgo de auditoría).
//
// Calibrado con la biblioteca real de Arturo (398 opus, 20 dic
// 2026): muchas fuentes de YouTube ya traen los agudos cortados,
// así que un umbral simple marcaría 10-23% de la biblioteca. La
// regla combinada slope14to20 < -30 dB Y drop16to20 < -8 dB marcó
// solo 2/398 y cazó 4/12 copias degradadas MP3-128 re-encodeadas
// (0/12 opus-96: opus 96 ya es fullband y este detector no lo ve).
// Alta precisión, baja cobertura: sirve para decir "revísala",
// nunca para scoring ni re-descarga automática.
//
// Medición validada en Termux (espectro22.mjs): ffmpeg decodifica
// a s16le 48 kHz mono en streaming, FFT radix-2 propia con
// ventanas Hann de 8192 cada ~5 s saltando silencio por RMS, y
// energías por bandas en dB relativos a 1-4 kHz.
import { spawn } from "node:child_process";

export const SPECTRUM_SAMPLE_RATE = 48000;
export const SPECTRUM_WINDOW = 8192;
export const SPECTRUM_HOP_SECONDS = 5;
export const SPECTRUM_MAX_WINDOWS = 72;
export const SPECTRUM_TIMEOUT_MS = 120_000;
export const SPECTRUM_DEFAULT_SLOPE_THRESHOLD_DB = -30;
export const SPECTRUM_DEFAULT_DROP_THRESHOLD_DB = -8;

const BANDS = [
  [1000, 4000], [4000, 8000], [8000, 12000], [12000, 14000],
  [14000, 16000], [16000, 18000], [18000, 20000], [20000, 22000],
];
const BAND_NAMES = BANDS.map(([a, b]) => `${a / 1000}-${b / 1000}k`);
const HANN = Float64Array.from(
  { length: SPECTRUM_WINDOW },
  (_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / (SPECTRUM_WINDOW - 1))),
);

const round2 = (x) => Math.round(x * 100) / 100;

// FFT radix-2 iterativa in-place sobre arreglos re/im.
const fft = (re, im) => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1;
      let cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nwr;
      }
    }
  }
};

// Acumulador de PSD promedio: recibe muestras Int16 en streaming y
// toma una ventana Hann cada ~5 s, saltando silencio por RMS.
export const createSpectrumAccumulator = () => {
  const psd = new Float64Array(SPECTRUM_WINDOW / 2);
  let windows = 0;
  let totalSamples = 0;
  let nextWindowAt = 0;
  let pending = new Int16Array(0);
  let sampleIndex = 0; // muestras ya consumidas antes de pending

  const takeWindow = (samples, offset) => {
    let sumSq = 0;
    for (let i = 0; i < SPECTRUM_WINDOW; i++) {
      const v = samples[offset + i] / 32768;
      sumSq += v * v;
    }
    if (Math.sqrt(sumSq / SPECTRUM_WINDOW) < 0.003) return;
    const re = new Float64Array(SPECTRUM_WINDOW);
    const im = new Float64Array(SPECTRUM_WINDOW);
    for (let i = 0; i < SPECTRUM_WINDOW; i++) {
      re[i] = (samples[offset + i] / 32768) * HANN[i];
    }
    fft(re, im);
    for (let k = 0; k < SPECTRUM_WINDOW / 2; k++) {
      psd[k] += re[k] * re[k] + im[k] * im[k];
    }
    windows++;
  };

  const push = (samples) => {
    if (samples.length === 0) return;
    const merged = new Int16Array(pending.length + samples.length);
    merged.set(pending);
    merged.set(samples, pending.length);
    pending = merged;
    const totalAvail = sampleIndex + pending.length;
    while (windows < SPECTRUM_MAX_WINDOWS && nextWindowAt + SPECTRUM_WINDOW <= totalAvail) {
      takeWindow(pending, nextWindowAt - sampleIndex);
      nextWindowAt += SPECTRUM_HOP_SECONDS * SPECTRUM_SAMPLE_RATE;
    }
    const keepFrom = Math.min(nextWindowAt, totalAvail);
    const drop = Math.max(0, keepFrom - sampleIndex);
    if (drop > 0) {
      pending = pending.subarray(drop);
      sampleIndex = keepFrom;
    }
    totalSamples = totalAvail;
  };

  const finish = () => {
    if (windows === 0) return null;
    const binHz = SPECTRUM_SAMPLE_RATE / SPECTRUM_WINDOW;
    const bandDb = BANDS.map(([lo, hi]) => {
      let sum = 0;
      let count = 0;
      for (
        let k = Math.ceil(lo / binHz);
        k < Math.floor(hi / binHz) && k < psd.length;
        k++
      ) {
        sum += psd[k];
        count++;
      }
      return count ? 10 * Math.log10(sum / count + 1e-20) : -Infinity;
    });
    const bands = {};
    BAND_NAMES.forEach((name, i) => {
      bands[name] = round2(bandDb[i] - bandDb[0]);
    });
    let total = 0;
    for (let k = Math.ceil(20 / binHz); k < psd.length; k++) total += psd[k];
    let acc = 0;
    let rolloff95 = SPECTRUM_SAMPLE_RATE / 2;
    for (let k = Math.ceil(20 / binHz); k < psd.length; k++) {
      acc += psd[k];
      if (acc >= 0.95 * total) {
        rolloff95 = Math.round(k * binHz);
        break;
      }
    }
    return {
      duration: round2(totalSamples / SPECTRUM_SAMPLE_RATE),
      windows,
      bands,
      slope14to20: round2(bands["18-20k"] - bands["14-16k"]),
      drop16to20: round2(bands["18-20k"] - bands["16-18k"]),
      high16: round2((bands["16-18k"] + bands["18-20k"]) / 2),
      rolloff95,
    };
  };

  return { push, finish };
};

// Métricas desde PCM Int16 ya decodificado (tests sintéticos).
export const measureSpectrumPcm = (samples) => {
  const accumulator = createSpectrumAccumulator();
  accumulator.push(samples);
  return accumulator.finish();
};

// Regla combinada calibrada: ambas caídas a la vez. Estricta (<):
// justo en el umbral no marca.
export const isPoorSpectrum = (
  metrics,
  {
    slopeThresholdDb = SPECTRUM_DEFAULT_SLOPE_THRESHOLD_DB,
    dropThresholdDb = SPECTRUM_DEFAULT_DROP_THRESHOLD_DB,
  } = {},
) =>
  Boolean(
    metrics &&
      Number.isFinite(metrics.slope14to20) &&
      Number.isFinite(metrics.drop16to20) &&
      metrics.slope14to20 < slopeThresholdDb &&
      metrics.drop16to20 < dropThresholdDb,
  );

// Mide un archivo decodificando con ffmpeg en streaming. Sin
// ffmpeg degrada a { skipped, unavailable } y un error por pista a
// { skipped, reason }: la auditoría nunca se rompe por esto.
export const measureSpectrumFile = (
  filePath,
  { spawnFn = spawn, timeoutMs = SPECTRUM_TIMEOUT_MS, signal = null } = {},
) =>
  new Promise((resolve) => {
    let child;
    try {
      child = spawnFn("ffmpeg", [
        "-v", "error",
        "-i", filePath,
        "-vn",
        "-ac", "1",
        "-ar", String(SPECTRUM_SAMPLE_RATE),
        "-f", "s16le",
        "-",
      ]);
    } catch (err) {
      resolve({ skipped: true, unavailable: true, reason: err.message });
      return;
    }
    const accumulator = createSpectrumAccumulator();
    let stderr = "";
    let settled = false;
    let leftover = Buffer.alloc(0);
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      child.kill?.("SIGKILL");
      done({ skipped: true, reason: "medición de espectro cancelada" });
    };
    const timer = setTimeout(() => {
      child.kill?.("SIGKILL");
      done({ skipped: true, reason: `ffmpeg tardó más de ${Math.round(timeoutMs / 1000)}s midiendo espectro` });
    }, timeoutMs);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk) => {
      const buffer = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      const usable = buffer.length - (buffer.length % 2);
      const samples = new Int16Array(usable / 2);
      for (let i = 0; i < samples.length; i++) {
        samples[i] = buffer.readInt16LE(i * 2);
      }
      accumulator.push(samples);
      leftover = buffer.subarray(usable);
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
    });
    child.on("error", (err) => {
      done(
        err.code === "ENOENT"
          ? { skipped: true, unavailable: true, reason: "ffmpeg no disponible" }
          : { skipped: true, reason: `ffmpeg falló: ${err.message}` },
      );
    });
    child.on("close", (status) => {
      if (status !== 0) {
        done({
          skipped: true,
          reason: `ffmpeg no pudo decodificar (${stderr.trim().slice(0, 120) || `exit ${status}`})`,
        });
        return;
      }
      const metrics = accumulator.finish();
      done(
        metrics ??
          { skipped: true, reason: "sin ventanas con señal (silencio o pista muy corta)" },
      );
    });
  });
