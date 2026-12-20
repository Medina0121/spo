// [#MEJORAS-21] .lrc generado alineando la letra plana real contra
// una transcripción local de whisper.cpp.
//
// La transcripción NO es la letra: el modelo base confunde
// fonéticamente («mis ojos jodan por ti» por «mis ojos lloran por
// ti», medido en Termux el 20 dic 2026: pista de 296 s en 183 s con
// 4 hilos, 0.62× tiempo real). Solo aporta tiempos. El texto del
// .lrc sale íntegro de la letra plana del proveedor; si no hay
// letra plana, no se inventa nada, y si la alineación no cubre lo
// suficiente (letra de otra versión), no se escribe .lrc.
//
// Flags de whisper-cli: -ojf (JSON completo, con tokens y offsets
// en ms) + -ml 1 -sow (segmentos de una palabra). El parser acepta
// tokens por palabra si vienen y, si no, reparte las palabras del
// segmento dentro de su ventana: el formato JSON de whisper.cpp ha
// cambiado entre versiones y degradar es mejor que romperse.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Process from "../utils/Process.js";
import { validateLrc } from "../utils/LyricsFetcher.js";

export const WHISPER_DEFAULT_BINARY = "~/whisper.cpp/build/bin/whisper-cli";
export const WHISPER_DEFAULT_MODEL = "~/whisper.cpp/models/ggml-base.bin";
export const WHISPER_MIN_COVERAGE = 0.45;
export const WHISPER_MIN_MATCHED_TOKENS = 20;

const expandHome = (p, homedir = os.homedir()) => {
  const s = String(p ?? "").trim();
  if (!s) return "";
  if (s === "~") return homedir;
  if (s.startsWith("~/")) return path.join(homedir, s.slice(2));
  return s;
};

// Resuelve binario/modelo: config explícita manda; vacío = la ruta
// donde la validación en Termux compiló whisper.cpp. En el Debian
// se apunta con whisper.binary / whisper.model en config.json.
// Devuelve null si falta algo: la fase degrada en silencio (solo un
// log), nunca tumba la corrida.
export const resolveWhisperPaths = (whisperConfig = {}, { homedir, existsSync = fs.existsSync } = {}) => {
  if (whisperConfig.enabled === false) return null;
  const binary = expandHome(whisperConfig.binary || WHISPER_DEFAULT_BINARY, homedir);
  const model = expandHome(whisperConfig.model || WHISPER_DEFAULT_MODEL, homedir);
  // Un nombre sin separadores se asume en PATH (instalación del
  // sistema en Debian/Fedora); una ruta debe existir.
  const binaryOk = binary.includes(path.sep) ? existsSync(binary) : binary.length > 0;
  if (!binaryOk || !existsSync(model)) return null;
  return { binary, model };
};

export const normalizeToken = (raw) =>
  String(raw ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ ]/g, " ")
    .trim();

// Normalización fonética burda del español para que los errores
// típicos del modelo base no rompan la alineación: ll/y, qu/k,
// c/z/s, v/b, h muda, j/g suave.
export const phoneticToken = (raw) =>
  normalizeToken(raw)
    .replace(/ll/g, "y")
    .replace(/qu/g, "k")
    .replace(/c(?=[ei])/g, "s")
    .replace(/z/g, "s")
    .replace(/v/g, "b")
    .replace(/h/g, "")
    .replace(/j/g, "x")
    .replace(/g(?=[ei])/g, "x")
    .replace(/ñ/g, "n")
    .replace(/\s+/g, "");

const editDistance = (a, b) => {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 3) return Math.max(la, lb);
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur = [i];
    for (let j = 1; j <= lb; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[lb];
};

// Similitud 0..1 entre dos tokens ya normalizados fonéticamente.
export const tokenSimilarity = (a, b) => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const max = Math.max(a.length, b.length);
  if (max <= 2) return 0;
  return Math.max(0, 1 - editDistance(a, b) / max);
};

// Letra plana -> líneas con tokens. Se descartan líneas vacías y
// marcas tipo [Verso]/[Coro] que algunos proveedores incrustan.
export const parsePlainLyrics = (text) => {
  const lines = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^\[[^\]]+\]$/.test(line)) continue;
    const tokens = line
      .split(/\s+/)
      .map((w) => ({ raw: w, norm: phoneticToken(w) }))
      .filter((t) => t.norm.length > 0);
    if (tokens.length > 0) lines.push({ text: line, tokens });
  }
  return lines;
};

// JSON de whisper-cli (-ojf) -> tokens con tiempo de inicio (s).
// Acepta tokens por palabra (offsets.from en ms) o segmentos.
export const parseWhisperJson = (json) => {
  const data = typeof json === "string" ? JSON.parse(json) : json;
  const segments = data?.transcription ?? [];
  const tokens = [];
  for (const seg of segments) {
    const segFrom = (seg.offsets?.from ?? 0) / 1000;
    const segTo = (seg.offsets?.to ?? seg.offsets?.from ?? 0) / 1000;
    const words = (seg.tokens ?? [])
      .map((t) => ({
        raw: String(t.text ?? "").trim(),
        start: (t.offsets?.from ?? seg.offsets?.from ?? 0) / 1000,
      }))
      .filter((t) => t.raw && !/^\[_.*\]$/.test(t.raw));
    if (words.length > 0) {
      for (const w of words) {
        const norm = phoneticToken(w.raw);
        if (norm) tokens.push({ raw: w.raw, norm, start: w.start });
      }
      continue;
    }
    const text = String(seg.text ?? "").trim();
    if (!text || /^\[.*\]$/.test(text)) continue;
    const parts = text.split(/\s+/).filter(Boolean);
    parts.forEach((raw, i) => {
      const norm = phoneticToken(raw);
      if (!norm) return;
      const start =
        parts.length > 1
          ? segFrom + ((segTo - segFrom) * i) / parts.length
          : segFrom;
      tokens.push({ raw, norm, start });
    });
  }
  return tokens.sort((a, b) => a.start - b.start);
};

// Alineación global Needleman-Wunsch entre tokens de la letra plana
// (con su línea) y tokens transcritos. Devuelve, por token de la
// letra, el tiempo alineado o null, más cobertura y similitud
// media de los emparejados. Acotado: una letra típica son ~400
// tokens por lado, la matriz es trivial.
export const alignLyrics = (plainLines, transcriptTokens) => {
  const plain = [];
  plainLines.forEach((line, lineIndex) => {
    line.tokens.forEach((t) => plain.push({ ...t, lineIndex }));
  });
  const n = plain.length;
  const m = transcriptTokens.length;
  if (n === 0 || m === 0) {
    return { plain, times: [], coverage: 0, matched: 0, meanSimilarity: 0 };
  }
  const GAP = -1.2;
  const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  const move = Array.from({ length: n + 1 }, () => new Int8Array(m + 1));
  for (let i = 1; i <= n; i++) {
    score[i][0] = i * GAP;
    move[i][0] = 1;
  }
  for (let j = 1; j <= m; j++) {
    score[0][j] = j * GAP;
    move[0][j] = 2;
  }
  const simCache = new Map();
  const sim = (i, j) => {
    const key = `${plain[i].norm}\u0000${transcriptTokens[j].norm}`;
    if (!simCache.has(key)) {
      simCache.set(key, tokenSimilarity(plain[i].norm, transcriptTokens[j].norm));
    }
    return simCache.get(key);
  };
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const s = sim(i - 1, j - 1);
      const diag = score[i - 1][j - 1] + (s >= 0.6 ? 1 + 2 * s : -1);
      const up = score[i - 1][j] + GAP;
      const left = score[i][j - 1] + GAP;
      if (diag >= up && diag >= left) {
        score[i][j] = diag;
        move[i][j] = 0;
      } else if (up >= left) {
        score[i][j] = up;
        move[i][j] = 1;
      } else {
        score[i][j] = left;
        move[i][j] = 2;
      }
    }
  }
  const times = new Array(n).fill(null);
  let matched = 0;
  let simSum = 0;
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    const mv = i === 0 ? 2 : j === 0 ? 1 : move[i][j];
    if (mv === 0) {
      const s = sim(i - 1, j - 1);
      if (s >= 0.6) {
        times[i - 1] = transcriptTokens[j - 1].start;
        matched++;
        simSum += s;
      }
      i--;
      j--;
    } else if (mv === 1) {
      i--;
    } else {
      j--;
    }
  }
  return {
    plain,
    times,
    coverage: matched / n,
    matched,
    meanSimilarity: matched > 0 ? simSum / matched : 0,
  };
};

const formatStamp = (seconds) => {
  const s = Math.max(0, seconds);
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = (s % 60).toFixed(2).padStart(5, "0");
  return `[${mm}:${ss}]`;
};

// Construye el .lrc: timestamp por línea desde su primer token
// alineado; líneas sin ancla se interpolan entre anclas vecinas
// (o se extrapolan al borde) y todo queda monótono creciente y
// dentro de la duración. Devuelve null si la puerta de calidad no
// pasa: mejor sin .lrc que con uno de otra versión.
export const buildAlignedLrc = ({
  plainText,
  transcriptTokens,
  duration = null,
  minCoverage = WHISPER_MIN_COVERAGE,
  minMatched = WHISPER_MIN_MATCHED_TOKENS,
} = {}) => {
  const lines = parsePlainLyrics(plainText);
  if (lines.length < 3) {
    return { ok: false, reason: "letra plana demasiado corta", coverage: 0 };
  }
  const { plain, times, coverage, matched, meanSimilarity } = alignLyrics(
    lines,
    transcriptTokens,
  );
  if (matched < minMatched || coverage < minCoverage) {
    return {
      ok: false,
      reason:
        `cobertura de alineación insuficiente (${matched}/${plain.length} ` +
        `tokens, ${Math.round(coverage * 100)}%): la letra plana puede ` +
        `ser de otra versión`,
      coverage,
      matched,
    };
  }
  const lineStart = new Array(lines.length).fill(null);
  plain.forEach((token, idx) => {
    if (times[idx] != null && lineStart[token.lineIndex] == null) {
      lineStart[token.lineIndex] = times[idx];
    }
  });
  const anchors = lineStart
    .map((t, idx) => (t == null ? null : { idx, t }))
    .filter(Boolean);
  const filled = lineStart.map((t, idx) => {
    if (t != null) return t;
    const before = [...anchors].reverse().find((a) => a.idx < idx);
    const after = anchors.find((a) => a.idx > idx);
    if (before && after) {
      return before.t + ((after.t - before.t) * (idx - before.idx)) / (after.idx - before.idx);
    }
    if (after) return Math.max(0, after.t - (after.idx - idx) * 2);
    if (before) return before.t + (idx - before.idx) * 2;
    return idx * 2;
  });
  const cap = duration != null && duration > 0 ? duration - 0.1 : Infinity;
  let prev = -0.01;
  const stamps = filled.map((t) => {
    const clamped = Math.min(Math.max(t, prev + 0.01), cap);
    prev = clamped;
    return clamped;
  });
  const lrc =
    "[by:spo-whisper]\n" +
    lines.map((line, idx) => `${formatStamp(stamps[idx])} ${line.text}`).join("\n") +
    "\n";
  const check = validateLrc(lrc, duration);
  if (!check.ok) {
    return { ok: false, reason: `.lrc generado inválido: ${check.reason}`, coverage, matched };
  }
  return { ok: true, lrc, coverage, matched, meanSimilarity };
};

const defaultRunProcess = (command, args, { timeoutMs, signal } = {}) =>
  new Process(command, args).run({ timeoutMs, signal });

// Transcribe un audio: ffmpeg a wav 16 kHz mono en el tmpdir del
// sistema (os.tmpdir respeta $TMPDIR; en Termux /tmp no existe) y
// whisper-cli con JSON. Limpia temporales siempre. Timeout
// proporcional a la duración: el base medido va a 0.62× tiempo
// real, así que 2× + margen es holgado sin colgar la corrida.
export const transcribeWithWhisper = async ({
  audioPath,
  binary,
  model,
  threads = 4,
  language = "es",
  duration = null,
  timeoutFactor = 2,
  signal = null,
  runProcess = defaultRunProcess,
  tmpDir = os.tmpdir(),
} = {}) => {
  const workDir = fs.mkdtempSync(path.join(tmpDir, "spo-whisper-"));
  try {
    const wavPath = path.join(workDir, "audio.wav");
    await runProcess(
      "ffmpeg",
      ["-y", "-v", "error", "-i", audioPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { timeoutMs: 120_000, signal },
    );
    const outBase = path.join(workDir, "transcript");
    const timeoutMs =
      duration != null && duration > 0
        ? Math.round(duration * timeoutFactor * 1000) + 60_000
        : 30 * 60_000;
    await runProcess(
      binary,
      [
        "-m", model,
        "-f", wavPath,
        "-l", language,
        "-t", String(threads),
        "-ml", "1",
        "-sow",
        "-ojf",
        "-of", outBase,
        "-np",
      ],
      { timeoutMs, signal },
    );
    const json = JSON.parse(fs.readFileSync(`${outBase}.json`, "utf8"));
    return parseWhisperJson(json);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
};

// Genera el .lrc de una pista si procede. Nunca pisa un .lrc
// existente (de proveedor o no) y exige la letra plana hermana.
// Devuelve { generated, reason?, coverage? } sin lanzar por los
// casos esperados; los errores de proceso se reportan igual.
export const generateWhisperLrc = async ({
  audioPath,
  whisperConfig = {},
  duration = null,
  signal = null,
  runProcess,
  homedir,
  existsSync = fs.existsSync,
  transcribeFn = null,
} = {}) => {
  const base = audioPath.replace(/\.[^.]+$/, "");
  const lrcPath = `${base}.lrc`;
  if (existsSync(lrcPath)) return { generated: false, reason: "ya hay .lrc" };
  const plainPath = `${base}.lyrics.txt`;
  if (!existsSync(plainPath)) {
    return { generated: false, reason: "sin letra plana (.lyrics.txt)" };
  }
  const paths = resolveWhisperPaths(whisperConfig, { homedir, existsSync });
  if (!paths) {
    return { generated: false, reason: "whisper no disponible (binario/modelo)" };
  }
  const plainText = fs.readFileSync(plainPath, "utf8");
  let transcriptTokens;
  try {
    transcriptTokens = transcribeFn
      ? await transcribeFn({ audioPath, ...paths, duration, signal })
      : await transcribeWithWhisper({
          audioPath,
          ...paths,
          threads: whisperConfig.threads ?? 4,
          language: whisperConfig.language ?? "es",
          duration,
          timeoutFactor: whisperConfig.timeout_factor ?? 2,
          signal,
          runProcess,
        });
  } catch (err) {
    return { generated: false, reason: `whisper falló: ${err.message}` };
  }
  const built = buildAlignedLrc({
    plainText,
    transcriptTokens,
    duration,
    minCoverage: whisperConfig.min_coverage ?? WHISPER_MIN_COVERAGE,
  });
  if (!built.ok) return { generated: false, reason: built.reason, coverage: built.coverage };
  // Escritura exclusiva: si un proveedor ganó la carrera mientras
  // transcribíamos, su .lrc manda y este se descarta.
  try {
    fs.writeFileSync(lrcPath, built.lrc, { flag: "wx" });
  } catch {
    return { generated: false, reason: "ya hay .lrc" };
  }
  return {
    generated: true,
    path: lrcPath,
    coverage: built.coverage,
    matched: built.matched,
    meanSimilarity: built.meanSimilarity,
  };
};
