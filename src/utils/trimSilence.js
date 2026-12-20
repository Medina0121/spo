// [#MEJORAS-25] Recorte de silencio casi total en los bordes.
//
// Regla segura: solo silencio de verdad (silencedetect a -50 dB por
// defecto, mínimo 2 s) pegado al inicio o al final. Una intro
// musical, por suave que sea, no es silencio a -50 dB y no se toca.
// Aplicación solo explícita (--audit --fix-silence): una corrida
// normal nunca re-codifica la biblioteca por sorpresa. Al aplicar:
// respaldo .bak del audio (y del .lrc si se desplaza), recorte con
// ffmpeg, verificación de duración con ffprobe y restauración
// automática si algo falla. El .bak queda como respaldo de la
// versión con silencio, igual que en el resto de --fix.
import fs from "node:fs";
import path from "node:path";
import Process from "./Process.js";

export const SILENCE_DEFAULT_THRESHOLD_DB = -50;
export const SILENCE_DEFAULT_MIN_SECONDS = 2;
const EDGE_PAD_SECONDS = 0.1;
const EDGE_TOLERANCE_SECONDS = 0.25;

// Salida de silencedetect (stderr de ffmpeg) -> intervalos
// [{ start, end|null }]. Un silencio que llega al final del
// archivo puede no traer silence_end.
export const parseSilenceDetect = (stderr) => {
  const intervals = [];
  let open = null;
  for (const line of String(stderr ?? "").split(/\r?\n/)) {
    const start = /silence_start:\s*([\d.]+)/.exec(line);
    if (start) {
      open = { start: Number(start[1]), end: null };
      intervals.push(open);
      continue;
    }
    const end = /silence_end:\s*([\d.]+)/.exec(line);
    if (end && open) {
      open.end = Number(end[1]);
      open = null;
    }
  }
  return intervals.filter((i) => Number.isFinite(i.start));
};

// Plan de recorte a partir de intervalos y duración. Devuelve
// { trimStart, trimEnd, start, end } (start/end = ventana que se
// conserva) o null si no hay silencio de borde recortable. Deja
// 0.1 s de aire en cada borde para no morder el primer ataque.
export const planSilenceTrim = ({
  duration,
  intervals,
  minSeconds = SILENCE_DEFAULT_MIN_SECONDS,
} = {}) => {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  let start = 0;
  let end = duration;
  for (const interval of intervals ?? []) {
    const iEnd = interval.end ?? duration;
    if (
      interval.start <= EDGE_TOLERANCE_SECONDS &&
      iEnd - interval.start >= minSeconds
    ) {
      start = Math.max(start, iEnd - EDGE_PAD_SECONDS);
    }
    if (
      iEnd >= duration - EDGE_TOLERANCE_SECONDS &&
      iEnd - interval.start >= minSeconds
    ) {
      end = Math.min(end, interval.start + EDGE_PAD_SECONDS);
    }
  }
  const trimStart = Math.max(0, start);
  const trimEnd = Math.max(0, duration - end);
  if (trimStart < minSeconds - EDGE_PAD_SECONDS && trimEnd < minSeconds - EDGE_PAD_SECONDS) {
    return null;
  }
  // Archivo casi todo silencio: no se recorta a la nada.
  if (end - start < 5) return null;
  return {
    trimStart: Math.round(trimStart * 100) / 100,
    trimEnd: Math.round(trimEnd * 100) / 100,
    start: Math.round(start * 100) / 100,
    end: Math.round(end * 100) / 100,
    expectedDuration: Math.round((end - start) * 100) / 100,
  };
};

// Desplaza los timestamps de un .lrc restando el recorte inicial.
// Líneas que caerían antes de 0 se fijan en 0 manteniendo orden
// estrictamente creciente con pasos de 0.01 s.
export const shiftLrcText = (text, offsetSeconds) => {
  if (!offsetSeconds || offsetSeconds <= 0) return text;
  let prev = -0.01;
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => {
      const m = /^\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\](.*)$/.exec(line);
      if (!m) return line;
      const seconds =
        Number(m[1]) * 60 +
        Number(m[2]) +
        (m[3] ? Number(m[3]) / (m[3].length === 3 ? 1000 : 100) : 0);
      const shifted = Math.max(seconds - offsetSeconds, prev + 0.01, 0);
      prev = shifted;
      const mm = String(Math.floor(shifted / 60)).padStart(2, "0");
      const ss = (shifted % 60).toFixed(2).padStart(5, "0");
      return `[${mm}:${ss}]${m[4]}`;
    })
    .join("\n");
};

const defaultRunProcess = (command, args, { timeoutMs, signal } = {}) =>
  new Process(command, args).run({ timeoutMs, signal });

// Detecta silencio de borde con ffmpeg silencedetect. Sin ffmpeg
// devuelve null (degrada: la auditoría sigue sin este hallazgo).
export const detectEdgeSilence = async ({
  audioPath,
  duration,
  thresholdDb = SILENCE_DEFAULT_THRESHOLD_DB,
  minSeconds = SILENCE_DEFAULT_MIN_SECONDS,
  signal = null,
  runProcess = defaultRunProcess,
} = {}) => {
  let result;
  try {
    result = await runProcess(
      "ffmpeg",
      [
        "-v", "info",
        "-i", audioPath,
        "-af", `silencedetect=noise=${thresholdDb}dB:d=${minSeconds}`,
        "-f", "null", "-",
      ],
      { timeoutMs: 300_000, signal },
    );
  } catch {
    return null;
  }
  const intervals = parseSilenceDetect(result.stderr);
  return planSilenceTrim({ duration, intervals, minSeconds });
};

const CODEC_ARGS = {
  opus: (kbps) => ["-c:a", "libopus", "-b:a", `${kbps}k`],
  vorbis: (kbps) => ["-c:a", "libvorbis", "-b:a", `${kbps}k`],
  mp3: (kbps) => ["-c:a", "libmp3lame", "-b:a", `${kbps}k`],
  aac: (kbps) => ["-c:a", "aac", "-b:a", `${kbps}k`],
  flac: () => ["-c:a", "flac"],
};

const backupPath = (fullPath) => {
  let candidate = `${fullPath}.bak`;
  let n = 1;
  while (fs.existsSync(candidate)) candidate = `${fullPath}.bak${n++}`;
  return candidate;
};

// Aplica el recorte a un archivo con respaldo y restauración.
// probeFile: (ruta) -> { duration, bitrateKbps, codec } (ffprobe).
// Devuelve { trimmed, reason?, backup?, plan? } sin lanzar por los
// fallos esperados: ante cualquier problema el original vuelve a
// su sitio y el .lrc queda como estaba.
export const applySilenceTrim = async ({
  audioPath,
  plan = null,
  thresholdDb = SILENCE_DEFAULT_THRESHOLD_DB,
  minSeconds = SILENCE_DEFAULT_MIN_SECONDS,
  probeFile,
  signal = null,
  runProcess = defaultRunProcess,
  detectFn = null,
} = {}) => {
  const probe = await probeFile(audioPath);
  if (!probe || probe.skipped || !probe.duration) {
    return { trimmed: false, reason: "sin duración medida (ffprobe)" };
  }
  const effectivePlan =
    plan ??
    (detectFn
      ? await detectFn({ audioPath, duration: probe.duration })
      : await detectEdgeSilence({
          audioPath,
          duration: probe.duration,
          thresholdDb,
          minSeconds,
          signal,
          runProcess,
        }));
  if (!effectivePlan) return { trimmed: false, reason: "sin silencio de borde" };

  const ext = path.extname(audioPath);
  const base = audioPath.slice(0, -ext.length);
  const lrcPath = `${base}.lrc`;
  const hasLrc = fs.existsSync(lrcPath);
  const audioBackup = backupPath(audioPath);
  const lrcBackup = hasLrc && effectivePlan.trimStart > 0 ? backupPath(lrcPath) : null;
  const tmpPath = `${base}.trim-${process.pid}${ext}`;
  const kbps = Math.max(96, probe.bitrateKbps ?? 128);
  const codecArgs = (CODEC_ARGS[probe.codec] ?? CODEC_ARGS.opus)(kbps);

  const restore = () => {
    fs.rmSync(tmpPath, { force: true });
    if (fs.existsSync(audioBackup)) {
      fs.rmSync(audioPath, { force: true });
      fs.renameSync(audioBackup, audioPath);
    }
    if (lrcBackup && fs.existsSync(lrcBackup)) {
      fs.rmSync(lrcPath, { force: true });
      fs.renameSync(lrcBackup, lrcPath);
    }
  };

  try {
    fs.renameSync(audioPath, audioBackup);
    if (lrcBackup) fs.copyFileSync(lrcPath, lrcBackup);
    await runProcess(
      "ffmpeg",
      [
        "-y", "-v", "error",
        "-ss", String(effectivePlan.start),
        "-to", String(effectivePlan.end),
        "-i", audioBackup,
        "-vn",
        "-map_metadata", "0",
        ...codecArgs,
        tmpPath,
      ],
      { timeoutMs: 300_000, signal },
    );
    const check = await probeFile(tmpPath);
    if (
      !check ||
      check.skipped ||
      !check.duration ||
      Math.abs(check.duration - effectivePlan.expectedDuration) > 0.75
    ) {
      throw new Error(
        `duración recortada inesperada (${check?.duration ?? "?"}s, ` +
          `esperada ${effectivePlan.expectedDuration}s)`,
      );
    }
    fs.renameSync(tmpPath, audioPath);
    if (lrcBackup) {
      const shifted = shiftLrcText(
        fs.readFileSync(lrcPath, "utf8"),
        effectivePlan.trimStart,
      );
      fs.writeFileSync(lrcPath, shifted);
    }
    return { trimmed: true, backup: audioBackup, lrcBackup, plan: effectivePlan };
  } catch (err) {
    restore();
    return { trimmed: false, reason: `recorte falló y se restauró: ${err.message}` };
  }
};
