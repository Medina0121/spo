// Auditoría de biblioteca ya descargada (paso 1, 2026-12-13).
//
// La biblioteca de Arturo se bajó con versiones viejas del motor y
// puede traer errores que la descarga nueva ya no comete: invitado
// feat. no pedido, otra canción con el nombre esperado, .lrc de otra
// versión, bitrate pobre, mixes. Este módulo SOLO clasifica y
// reporta reutilizando las reglas actuales (extraTitleWords,
// unexpectedFeatArtists, isMixCandidate, inspectExistingLrcVersion,
// validateLrc): no duplica lógica de matching.
//
// Límite de fondo: los archivos se re-etiquetan con metadata de
// Spotify al descargar, así que nombre y tags suelen decir lo
// esperado aunque el audio sea otra grabación. Las señales reales
// son duración contra Spotify, bitrate/códec medidos, tags/nombre
// cuando NO fueron re-etiquetados, y el .lrc. Una versión alterna
// con misma duración y tags re-etiquetados es indistinguible sin
// escuchar el audio; el reporte lo dice, no lo inventa.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  extraTitleWords,
  isMixCandidate,
  normalizeForMatch,
  splitArtistTitle,
  trackMatchesFile,
  unexpectedFeatArtists,
} from "../spotify/YtDlpFallback.js";
import {
  inspectExistingLrcVersion,
  validateLrc,
} from "../utils/LyricsFetcher.js";
import {
  fingerprintFile,
  fingerprintSimilarity,
} from "../utils/audioFingerprint.js";
import {
  isPoorSpectrum,
  measureSpectrumFile,
  SPECTRUM_DEFAULT_DROP_THRESHOLD_DB,
  SPECTRUM_DEFAULT_SLOPE_THRESHOLD_DB,
} from "../utils/spectrumQuality.js";
import {
  AUDIO_EXT_RE,
  ensureDir,
  listAudioFiles,
  sanitizeCollectionName,
  sanitizeFileName,
} from "../utils/files.js";

export const SEVERITY_ORDER = { alta: 3, media: 2, baja: 1, info: 0 };

// Códigos que --fix (base) autocorrige apartando el archivo a .bak
// y re-descargando con el motor actual: solo lo accionable sin
// ambigüedad. La duración distinta entra en base solo en alta
// (>15 s); media/baja pueden ser intro de video legítimo y piden
// bandera explícita (--fix-durations / --fix-durations-all). La
// calidad pobre queda fuera por defecto: re-descargar puede traer
// la misma fuente pobre y quemar tiempo/datos en Termux;
// --fix-quality la incluye. La letra entra en base solo si es de
// otra versión en alta; el resto pide --fix-lyrics.
export const FIXABLE_AUDIO_CODES = new Set([
  "archivo-ausente",
  "posible-otra-cancion",
  "invitado-no-pedido",
  "mix-no-pedido",
  "archivo-corrupto",
]);
export const FIXABLE_LYRICS_CODES = new Set([
  "lrc-ausente",
  "lrc-plana",
  "lrc-invalida",
  "lrc-otra-version",
]);

const finding = (severity, code, message) => ({ severity, code, message });

export const metaFromSpotifyTrack = (track) => ({
  artist: track.artist || (track.artists || []).join(", "),
  artists: track.artists || (track.artist ? [track.artist] : []),
  title: track.name || track.title || "",
  duration: track.duration ?? null,
  album: track.album_name || track.album || null,
});

export const displayNameOf = (track) => {
  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  return `${artists} - ${track.name || track.title || "?"}`;
};

// Calidad medida: umbral por códec, porque 128 kbps opus suena bien
// y 129 kbps mp4a/aac es la fuente pobre del caso El Amor.
export const qualityFinding = (probe) => {
  if (!probe || probe.skipped || probe.bitrateKbps == null) return null;
  const codec = String(probe.codec || "").toLowerCase();
  const kbps = probe.bitrateKbps;
  if (codec === "flac") return null;
  const efficient = codec === "opus" || codec === "vorbis";
  if (kbps < 64)
    return finding("alta", "bitrate-pobre", `bitrate muy pobre: ${kbps} kbps ${codec}`);
  if (efficient && kbps < 96)
    return finding("media", "bitrate-pobre", `bitrate pobre: ${kbps} kbps ${codec}`);
  if (!efficient && kbps < 96)
    return finding("alta", "bitrate-pobre", `bitrate muy pobre: ${kbps} kbps ${codec}`);
  if (!efficient && kbps < 160)
    return finding("media", "bitrate-pobre", `bitrate pobre: ${kbps} kbps ${codec}`);
  return null;
};

// [#MEJORAS-22] Fuente pobre por espectro, SOLO reporte: regla
// combinada calibrada con la biblioteca real (slope < -30 dB y
// drop < -8 dB marcó 2/398; un umbral simple marcaría 10-23%
// porque YouTube ya corta agudos). Severidad baja y fuera de
// todo plan --fix: es sospecha para revisar, no orden de
// re-descargar (la fuente nueva puede traer el mismo corte).
export const spectrumFinding = (spectrum, thresholds = {}) => {
  if (!isPoorSpectrum(spectrum, thresholds)) return null;
  return {
    ...finding(
      "baja",
      "espectro-fuente-pobre",
      `espectro de fuente pobre (pendiente 14→20 kHz ${spectrum.slope14to20} dB, ` +
        `caída 16→20 kHz ${spectrum.drop16to20} dB): posible re-encode de fuente ` +
        "con agudos cortados; solo reporte, no entra a --fix",
    ),
    spectrum: {
      slope14to20: spectrum.slope14to20,
      drop16to20: spectrum.drop16to20,
      high16: spectrum.high16 ?? null,
    },
  };
};

// Subtítulo entre paréntesis/corchetes no es otra canción:
// "Loco" en disco contra "Loco (Tu Forma De Ser)" en Spotify (y al
// revés) es la misma pista; el nombre de archivo además ya viene
// sin paréntesis por splitArtistTitle/sanitizeQuery. Se quita de
// AMBOS lados antes de comparar. El feat. entre paréntesis se sigue
// juzgando aparte con el título crudo (invitado-no-pedido), y una
// palabra extra fuera de paréntesis ("Llueve El Amor") sigue
// descalificando igual que antes.
const stripParentheticalSegments = (title) =>
  String(title || "")
    .replace(/\s*[([][^)\]]*[)\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const titleCoverageOf = (expectedTitle, actualTitle) => {
  const words = normalizeForMatch(stripParentheticalSegments(expectedTitle))
    .split(" ")
    .filter((w) => w.length > 2);
  if (words.length === 0) return 1;
  const actual = new Set(
    normalizeForMatch(stripParentheticalSegments(actualTitle)).split(" "),
  );
  return words.filter((w) => actual.has(w)).length / words.length;
};

// Clasifica una pista esperada contra el archivo encontrado (o su
// ausencia), el probe ffprobe y el texto del .lrc. Función pura:
// los tests la alimentan con fixtures sin tocar disco ni red.
export const auditTrack = ({ track, file = null, probe = null, lrcText = null, plainLyrics = false, duplicates = [], internal = false, silence = null, spectrum = null, spectrumThresholds = {} }) => {
  const meta = metaFromSpotifyTrack(track);
  const findings = [];
  if (!file) {
    findings.push(finding("alta", "archivo-ausente", "no hay archivo en disco para esta pista"));
    return { track, meta, file, probe, findings };
  }
  if (duplicates.length > 0) {
    findings.push(
      finding("baja", "duplicado", `también calza con: ${duplicates.join(", ")}`),
    );
  }
  const base = path.basename(file).replace(AUDIO_EXT_RE, "");
  const fromName = splitArtistTitle(base);
  const tags = probe?.tags || {};
  // Nombre de archivo y tags: si no fueron re-etiquetados, delatan
  // otra canción o un invitado no pedido con las reglas actuales.
  for (const [source, title, artist] of [
    ["nombre de archivo", fromName.title, fromName.artist],
    ["tags", tags.title, tags.artist],
  ]) {
    if (!title) continue;
    const candidate = { title, artist };
    // Palabras extra sobre el título núcleo (sin subtítulo entre
    // paréntesis); invitado y mix se juzgan sobre el título crudo.
    const extra = extraTitleWords(
      { title: stripParentheticalSegments(title), artist },
      meta,
    );
    if (internal) {
      // Sin referencia Spotify, lo esperado sale del propio archivo:
      // un descalce tags/nombre es solo eso, un descalce. No se puede
      // declarar otra canción, invitado no pedido ni mix en alta.
      if (extra.length > 0 || titleCoverageOf(meta.title, title) < 0.7) {
        findings.push(
          finding(
            "media",
            "descalce-tags-nombre",
            `descalce ${source}/nombre sin referencia Spotify: "${title}" vs "${meta.title}"`,
          ),
        );
      }
      continue;
    }
    if (extra.length > 0) {
      findings.push(
        finding(
          "alta",
          "posible-otra-cancion",
          `${source} trae palabras de otra canción (${extra.join(", ")}): "${title}"`,
        ),
      );
    } else if (titleCoverageOf(meta.title, title) < 0.7) {
      findings.push(
        finding(
          "alta",
          "posible-otra-cancion",
          `${source} no calza con el título esperado: "${title}" vs "${meta.title}"`,
        ),
      );
    }
    const guests = unexpectedFeatArtists(candidate, meta);
    if (guests.length > 0) {
      findings.push(
        finding(
          "alta",
          "invitado-no-pedido",
          `${source} anuncia invitado que Spotify no pide: ${guests.join(", ")}`,
        ),
      );
    }
    if (isMixCandidate(title, meta.title, meta)) {
      findings.push(
        finding("alta", "mix-no-pedido", `${source} parece mix/compilación: "${title}"`),
      );
    }
  }
  if (probe?.corrupt) {
    findings.push(finding("alta", "archivo-corrupto", probe.reason || "ffprobe no pudo leer el archivo"));
  }
  if (probe?.size != null && probe.size < 100 * 1024) {
    findings.push(
      finding("alta", "archivo-corrupto", `archivo sospechosamente chico (${probe.size} bytes)`),
    );
  }
  if (meta.duration && probe?.duration) {
    const diff = Math.abs(probe.duration - meta.duration);
    if (diff > 15) {
      findings.push(
        finding(
          "alta",
          "duracion-distinta",
          `duración en disco ${Math.round(probe.duration)}s vs Spotify ${Math.round(meta.duration)}s (dif. ${Math.round(diff)}s): posible otra versión/canción`,
        ),
      );
    } else if (diff > 8) {
      findings.push(
        finding(
          "media",
          "duracion-distinta",
          `duración en disco ${Math.round(probe.duration)}s vs Spotify ${Math.round(meta.duration)}s (dif. ${Math.round(diff)}s)`,
        ),
      );
    } else if (diff > 5) {
      findings.push(
        finding(
          "baja",
          "duracion-distinta",
          `duración en disco ${Math.round(probe.duration)}s vs Spotify ${Math.round(meta.duration)}s (dif. ${Math.round(diff)}s)`,
        ),
      );
    }
  }
  const quality = qualityFinding(probe);
  if (quality) findings.push(quality);
  const spectrumSuspect = spectrumFinding(spectrum, spectrumThresholds);
  if (spectrumSuspect) findings.push(spectrumSuspect);
  // [#MEJORAS-25] Silencio casi total en bordes: solo se detecta
  // cuando la auditoría lo pide (--fix-silence), porque decodificar
  // cada archivo con silencedetect cuesta. Severidad baja: no es
  // otra versión ni audio malo, es aire de más.
  if (silence) {
    const parts = [];
    if (silence.trimStart > 0) parts.push(`${silence.trimStart}s al inicio`);
    if (silence.trimEnd > 0) parts.push(`${silence.trimEnd}s al final`);
    findings.push(
      finding(
        "baja",
        "silencio-borde",
        `silencio casi total en bordes (${parts.join(", ")}): recortable con --fix-silence`,
      ),
    );
  }
  if (probe?.skipped) {
    findings.push(
      finding("info", "sin-ffprobe", "ffprobe no disponible: sin duración/bitrate/tags medidos"),
    );
  }
  // Letra: ausente, plana, inválida o sospechosa de otra versión.
  if (lrcText == null) {
    findings.push(
      plainLyrics
        ? finding("media", "lrc-plana", "solo hay letra plana (.lyrics.txt), sin sincronizar")
        : finding("media", "lrc-ausente", "sin .lrc junto al audio"),
    );
  } else {
    const wanted = {
      title: meta.title,
      artist: meta.artist,
      artists: meta.artists,
      duration: meta.duration,
      album: meta.album,
    };
    const suspect = inspectExistingLrcVersion(lrcText, wanted);
    const check = validateLrc(lrcText, meta.duration ?? probe?.duration ?? null);
    if (suspect && /invitado/.test(suspect) && !internal) {
      findings.push(finding("alta", "lrc-otra-version", `.lrc sospechoso de otra versión: ${suspect}`));
    } else if (!check.ok) {
      findings.push(finding("media", "lrc-invalida", `.lrc inválido: ${check.reason}`));
    } else if (suspect) {
      findings.push(finding("media", "lrc-otra-version", `.lrc sospechoso de otra versión: ${suspect}`));
    }
  }
  return { track, meta, file, probe, findings, silence, spectrum };
};

export const worstSeverity = (findings) =>
  findings.reduce(
    (worst, f) =>
      SEVERITY_ORDER[f.severity] > SEVERITY_ORDER[worst] ? f.severity : worst,
    "info",
  );

// Probe ffprobe asíncrono con tags incluidos. Sin ffprobe degrada a
// { skipped: true } y la auditoría sigue con nombre + .lrc.
export const probeAudioFile = (filePath, { spawnFn = spawn, timeoutMs = 15_000 } = {}) =>
  new Promise((resolve) => {
    let size = null;
    try {
      size = fs.statSync(filePath).size;
    } catch {
      resolve({ corrupt: true, reason: "el archivo no existe", size: null });
      return;
    }
    let child;
    try {
      child = spawnFn("ffprobe", [
        "-v", "error",
        "-show_entries", "stream=codec_type,codec_name,bit_rate",
        "-show_entries", "format=duration,size,bit_rate",
        "-show_entries", "stream_tags=title,artist,album,album_artist,isrc",
        "-show_entries", "format_tags=title,artist,album,album_artist,isrc",
        "-of", "json",
        filePath,
      ]);
    } catch (err) {
      resolve({ skipped: true, reason: err.message, size });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill?.("SIGKILL"), timeoutMs);
    child.stdout?.on("data", (d) => { stdout += d; });
    child.stderr?.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(
        err.code === "ENOENT"
          ? { skipped: true, reason: "ffprobe no disponible", size }
          : { corrupt: true, reason: `ffprobe falló: ${err.message}`, size },
      );
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status !== 0) {
        resolve({
          corrupt: true,
          reason: `ffprobe no pudo leer el archivo (${stderr.trim().slice(0, 120) || `exit ${status}`})`,
          size,
        });
        return;
      }
      try {
        const info = JSON.parse(stdout);
        const stream =
          (info.streams || []).find((s) => s.codec_type === "audio") ||
          info.streams?.[0];
        const duration = parseFloat(info.format?.duration);
        const bitrateBps = [info.format?.bit_rate, stream?.bit_rate]
          .map((b) => parseFloat(b))
          .find((b) => Number.isFinite(b) && b > 0);
        // En opus/ogg los tags viven en el stream; en mp3/m4a en el
        // formato. Se fusionan con prioridad al stream, que es donde
        // mutagen escribe al re-etiquetar la biblioteca opus.
        const tags = {};
        for (const raw of [info.format?.tags, stream?.tags]) {
          for (const [k, v] of Object.entries(raw || {})) {
            if (v != null && String(v).trim() !== "") tags[k.toLowerCase()] = v;
          }
        }
        resolve({
          codec: stream?.codec_name ? String(stream.codec_name).toLowerCase() : null,
          bitrateKbps: bitrateBps ? Math.round(bitrateBps / 1000) : null,
          duration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : null,
          size,
          tags: {
            title: tags.title || null,
            artist: tags.artist || null,
            album: tags.album || null,
            albumArtist: tags.album_artist || null,
            isrc: tags.isrc ? String(tags.isrc).trim().toUpperCase() : null,
          },
        });
      } catch {
        resolve({ corrupt: true, reason: "ffprobe devolvió salida ilegible", size });
      }
    });
  });

// Concurrencia acotada simple (Termux): sin dependencias.
export const mapBounded = async (items, concurrency, task) => {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length || 1)) },
    async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i], i);
      }
    },
  );
  await Promise.all(workers);
  return results;
};

const readSiblingLyrics = (audioFullPath) => {
  const lrcPath = audioFullPath.replace(AUDIO_EXT_RE, ".lrc");
  const plainPath = audioFullPath.replace(AUDIO_EXT_RE, ".lyrics.txt");
  return {
    lrcPath: fs.existsSync(lrcPath) ? lrcPath : null,
    lrcText: fs.existsSync(lrcPath) ? fs.readFileSync(lrcPath, "utf8") : null,
    plainLyrics: fs.existsSync(plainPath),
  };
};

const expectedFileBase = (track) => {
  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  return sanitizeFileName(`${artists} - ${track.name || track.title || ""}`);
};

// Elige el archivo de una pista: nombre canónico exacto primero,
// luego carpeta de su colección, luego cualquier calce. Los demás
// calces se reportan como duplicados.
export const pickTrackFile = (track, relativeFiles) => {
  const matches = relativeFiles.filter((f) => trackMatchesFile(track, f));
  if (matches.length === 0) return { file: null, duplicates: [] };
  const base = expectedFileBase(track);
  const collection = track.list_name
    ? sanitizeCollectionName(track.list_name, "Sin nombre")
    : null;
  const rank = (f) => {
    let score = 0;
    if (path.basename(f).replace(AUDIO_EXT_RE, "") === base) score += 2;
    if (collection && path.dirname(f) === collection) score += 1;
    return score;
  };
  const sorted = [...matches].sort((a, b) => rank(b) - rank(a));
  return { file: sorted[0], duplicates: sorted.slice(1) };
};


// Identidad de grabación (ítem 20 A1, report-only): clusters por
// huella entre archivos y conflictos ISRC↔huella. La huella manda
// para identidad de audio; un ISRC re-etiquetado puede mentir.
// Comparar todos los pares con búsqueda de desplazamiento completa
// sería O(n²·offset·frames): primero similitud alineada para todos,
// desplazamiento completo solo si alineada ≥70, mismo ISRC, o un
// índice de frames muestreados sugiere un corrimiento consistente
// (intro desplazada). Ningún hallazgo de aquí entra a --fix.
export const analyzeIdentity = (records) => {
  const usable = records.filter((r) => r.fingerprint?.length);
  const findingsByFile = new Map();
  const addFinding = (file, f) => {
    if (!findingsByFile.has(file)) findingsByFile.set(file, []);
    findingsByFile.get(file).push(f);
  };
  // Candidatos a desplazamiento: frames exactos muestreados cada 32.
  const sampled = new Map();
  usable.forEach((record, idx) => {
    for (let pos = 0; pos < record.fingerprint.length; pos += 32) {
      const value = record.fingerprint[pos];
      if (!sampled.has(value)) sampled.set(value, []);
      sampled.get(value).push({ idx, pos });
    }
  });
  const offsetCandidates = new Set();
  for (const hits of sampled.values()) {
    if (hits.length > 12) continue; // frame genérico, no discrimina
    for (let i = 0; i < hits.length; i++) {
      for (let j = i + 1; j < hits.length; j++) {
        if (hits[i].idx === hits[j].idx) continue;
        const delta = hits[i].pos - hits[j].pos;
        if (Math.abs(delta) > 80) continue;
        const [lo, hi] = hits[i].idx < hits[j].idx
          ? [hits[i].idx, hits[j].idx]
          : [hits[j].idx, hits[i].idx];
        offsetCandidates.add(`${lo}:${hi}`);
      }
    }
  }
  const parent = usable.map((_, i) => i);
  const findRoot = (x) => (parent[x] === x ? x : (parent[x] = findRoot(parent[x])));
  const pairs = [];
  for (let i = 0; i < usable.length; i++) {
    for (let j = i + 1; j < usable.length; j++) {
      const a = usable[i];
      const b = usable[j];
      const sameIsrc = Boolean(a.isrc && b.isrc && a.isrc === b.isrc);
      let result = fingerprintSimilarity(a.fingerprint, b.fingerprint, { offsets: [0] });
      if (
        sameIsrc ||
        offsetCandidates.has(`${i}:${j}`) ||
        (result && result.similarity >= 70)
      ) {
        result = fingerprintSimilarity(a.fingerprint, b.fingerprint) ?? result;
      }
      if (!result) continue;
      if (result.similarity >= 90) {
        parent[findRoot(i)] = findRoot(j);
        pairs.push({ i, j, ...result });
      } else if (sameIsrc && result.similarity < 70) {
        pairs.push({ i, j, ...result, isrcConflict: true });
      }
    }
  }
  const clustersByRoot = new Map();
  usable.forEach((record, idx) => {
    const root = findRoot(idx);
    if (!clustersByRoot.has(root)) clustersByRoot.set(root, []);
    clustersByRoot.get(root).push(idx);
  });
  const similarityByPair = new Map(
    pairs
      .filter((pair) => !pair.isrcConflict)
      .map((pair) => [`${pair.i}:${pair.j}`, pair.similarity]),
  );
  const similarityOf = (a, b) =>
    similarityByPair.get(a < b ? `${a}:${b}` : `${b}:${a}`) ?? null;
  const duplicateMembers = [...clustersByRoot.values()].filter(
    (members) => members.length > 1,
  );
  const duplicateClusters = duplicateMembers.map((members) =>
    members.map((idx) => usable[idx].file),
  );
  const duplicateClusterSimilarities = duplicateMembers.map((members) =>
    members.flatMap((a, pos) =>
      members.slice(pos + 1).map((b) => ({
        files: [usable[a].file, usable[b].file],
        similarity: similarityOf(a, b),
      })),
    ),
  );
  for (const members of clustersByRoot.values()) {
    if (members.length < 2) continue;
    const isrcs = [...new Set(members.map((idx) => usable[idx].isrc).filter(Boolean))];
    for (const idx of members) {
      const others = members
        .filter((other) => other !== idx)
        .map((other) => {
          const similarity = similarityOf(idx, other);
          return similarity == null
            ? usable[other].file
            : `${usable[other].file} (${similarity}%)`;
        });
      addFinding(
        usable[idx].file,
        finding(
          "baja",
          "duplicado-huella",
          `misma grabación por huella que: ${others.join(", ")}`,
        ),
      );
      if (isrcs.length > 1) {
        addFinding(
          usable[idx].file,
          finding(
            "media",
            "isrc-conflicto",
            `misma grabación por huella pero ISRC distintos en el cluster: ${isrcs.join(", ")}`,
          ),
        );
      }
    }
  }
  let isrcConflicts = 0;
  for (const pair of pairs) {
    if (!pair.isrcConflict) continue;
    isrcConflicts++;
    for (const idx of [pair.i, pair.j]) {
      const other = usable[idx === pair.i ? pair.j : pair.i];
      addFinding(
        usable[idx].file,
        finding(
          "media",
          "isrc-conflicto",
          `mismo ISRC ${usable[idx].isrc} que ${other.file} pero huella distinta (${pair.similarity}%)`,
        ),
      );
    }
  }
  const withIsrc = records.filter((r) => r.isrc).length;
  return {
    findingsByFile,
    summary: {
      files: records.length,
      fingerprinted: usable.length,
      fingerprintSkipped: records.length - usable.length,
      duplicateClusters: duplicateClusters.length,
      duplicateFiles: duplicateClusters.reduce((n, c) => n + c.length, 0),
      isrcConflicts,
      isrc: {
        withIsrc,
        total: records.length,
        percent: records.length
          ? Math.round((1000 * withIsrc) / records.length) / 10
          : null,
      },
    },
    duplicateClusters,
    duplicateClusterSimilarities,
  };
};

// Huellas de toda la biblioteca con caché por ruta+mtime+tamaño.
// Si fpcalc no existe se detecta en el primer archivo y no se
// insiste con el resto: aviso info y la auditoría sigue como hoy.
export const fingerprintLibrary = async ({
  musicDir,
  relativeFiles,
  probeByFile = new Map(),
  fingerprintCache = null,
  fingerprintFileFn = fingerprintFile,
  concurrency = 4,
}) => {
  const records = [];
  let unavailableReason = null;
  const loadOne = async (file) => {
    const full = path.join(musicDir, file);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      return { file, isrc: probeByFile.get(file)?.tags?.isrc ?? null, fingerprint: null };
    }
    const cacheKey = `fingerprint::${file}::${Math.round(stat.mtimeMs)}::${stat.size}`;
    const cached = fingerprintCache?.get(cacheKey);
    if (cached?.fingerprint?.length) {
      return {
        file,
        isrc: probeByFile.get(file)?.tags?.isrc ?? null,
        duration: cached.duration ?? null,
        fingerprint: cached.fingerprint,
        fromCache: true,
      };
    }
    if (unavailableReason) {
      return { file, isrc: probeByFile.get(file)?.tags?.isrc ?? null, fingerprint: null };
    }
    const result = await fingerprintFileFn(full);
    if (result?.skipped || !result?.fingerprint?.length) {
      if (result?.unavailable) unavailableReason = result.reason;
      return {
        file,
        isrc: probeByFile.get(file)?.tags?.isrc ?? null,
        fingerprint: null,
        skippedReason: result?.reason ?? "sin huella",
      };
    }
    fingerprintCache?.set(cacheKey, {
      duration: result.duration ?? null,
      fingerprint: result.fingerprint,
    });
    return {
      file,
      isrc: probeByFile.get(file)?.tags?.isrc ?? null,
      duration: result.duration ?? null,
      fingerprint: result.fingerprint,
    };
  };
  if (relativeFiles.length > 0) {
    records.push(await loadOne(relativeFiles[0]));
    const rest = await mapBounded(
      relativeFiles.slice(1),
      Math.max(1, Math.min(concurrency, 4)),
      loadOne,
    );
    records.push(...rest);
  }
  fingerprintCache?.save?.();
  return { records, unavailableReason };
};

const attachIdentity = (entries, identity, unavailableReason) => {
  for (const entry of entries) {
    if (!entry.file) continue;
    const extra = identity.findingsByFile.get(entry.file) || [];
    entry.findings.push(...extra);
    if (unavailableReason) {
      entry.findings.push(
        finding("info", "sin-fpcalc", `${unavailableReason}: sin verificación por huella`),
      );
    }
  }
};

// [#MEJORAS-22] Espectro solo sobre las pistas auditadas: con URLs
// son los archivos principales de esas pistas (no toda la
// biblioteca, a diferencia de la huella); sin URLs, la biblioteca
// completa. Caché por ruta+mtime+tamaño en spectrum-cache.json:
// la primera auditoría completa decodifica todo (~7 min en
// Termux para 398 pistas) y las siguientes casi no cuestan.
// Concurrencia 2, progreso cada 25, guardado de caché cada 50
// mediciones para sobrevivir interrupciones. Sin ffmpeg se
// detecta en el primer archivo y no se insiste; un error por
// pista se cuenta y la auditoría sigue. Nada de esto entra a
// --fix ni al scoring.
export const measureSpectrumForEntries = async ({
  entries,
  musicDir,
  spectrum = null,
}) => {
  if (!spectrum?.enabled) return null;
  const thresholds = {
    slopeThresholdDb:
      spectrum.slopeThresholdDb ?? SPECTRUM_DEFAULT_SLOPE_THRESHOLD_DB,
    dropThresholdDb:
      spectrum.dropThresholdDb ?? SPECTRUM_DEFAULT_DROP_THRESHOLD_DB,
  };
  const measureFn = spectrum.measureFn ?? measureSpectrumFile;
  const cache = spectrum.cache ?? null;
  const files = [...new Set(entries.map((e) => e.file).filter(Boolean))];
  const summary = {
    enabled: true,
    files: files.length,
    measured: 0,
    fromCache: 0,
    skipped: 0,
    flagged: 0,
    thresholds,
    unavailableReason: null,
  };
  const metricsByFile = new Map();
  let unavailableReason = null;
  let done = 0;
  let sinceSave = 0;
  const measureOne = async (file) => {
    const full = path.join(musicDir, file);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      summary.skipped++;
      return;
    }
    const cacheKey = `spectrum::${file}::${Math.round(stat.mtimeMs)}::${stat.size}`;
    const cached = cache?.get(cacheKey);
    if (cached && Number.isFinite(cached.slope14to20)) {
      metricsByFile.set(file, cached);
      summary.fromCache++;
      return;
    }
    if (unavailableReason) {
      summary.skipped++;
      return;
    }
    let result = null;
    try {
      result = await measureFn(full);
    } catch (err) {
      result = { skipped: true, reason: err.message };
    }
    if (result?.skipped || !Number.isFinite(result?.slope14to20)) {
      if (result?.unavailable) unavailableReason = result.reason;
      summary.skipped++;
      return;
    }
    metricsByFile.set(file, result);
    summary.measured++;
    cache?.set(cacheKey, result);
    sinceSave++;
    if (sinceSave >= 50) {
      cache?.save?.();
      sinceSave = 0;
    }
  };
  const withProgress = async (file) => {
    await measureOne(file);
    done++;
    if (done % 25 === 0 || done === files.length) {
      spectrum.onProgress?.(done, files.length);
    }
  };
  if (files.length > 0) {
    await withProgress(files[0]);
    await mapBounded(files.slice(1), 2, withProgress);
  }
  cache?.save?.();
  summary.unavailableReason = unavailableReason;
  for (const entry of entries) {
    if (!entry.file) continue;
    const metrics = metricsByFile.get(entry.file) ?? null;
    entry.spectrum = metrics;
    const suspect = spectrumFinding(metrics, thresholds);
    if (suspect) {
      entry.findings.push(suspect);
      summary.flagged++;
    }
  }
  return summary;
};

// Auditoría contra metadata esperada de Spotify (playlist/track).
export const auditExpectedTracks = async ({
  tracks,
  musicDir,
  probeFile = probeAudioFile,
  concurrency = 2,
  fingerprintCache = null,
  fingerprintFileFn = fingerprintFile,
  detectSilenceFn = null,
  spectrum = null,
}) => {
  const relativeFiles = fs.existsSync(musicDir) ? listAudioFiles(musicDir) : [];
  // Dos pasadas: primero el archivo principal de cada pista. Un
  // "duplicado" que es el principal de OTRA pista esperada no es
  // duplicado: "Desesperado" también calza con el archivo de
  // "Desesperado - Revisitado", y "¿Y Qué?" calzaba con "El Amar y
  // el Querer" (mismo artista, "que" dentro de "querer"). Solo es
  // duplicado el calce extra que no es principal de ninguna pista.
  const picks = tracks.map((track) => pickTrackFile(track, relativeFiles));
  const primaryFiles = new Set(picks.map((p) => p.file).filter(Boolean));
  const entries = await mapBounded(tracks, concurrency, async (track, i) => {
    const { file } = picks[i];
    const duplicates = picks[i].duplicates.filter((f) => !primaryFiles.has(f));
    if (!file) return auditTrack({ track, file: null });
    const full = path.join(musicDir, file);
    const probe = await probeFile(full);
    const { lrcText, plainLyrics } = readSiblingLyrics(full);
    const silence = detectSilenceFn
      ? await detectSilenceFn({ audioPath: full, duration: probe?.duration ?? null })
      : null;
    return auditTrack({ track, file, probe, lrcText, plainLyrics, duplicates, silence });
  });
  // Identidad sobre TODA la biblioteca, no solo la playlist: los
  // duplicados viven entre carpetas y la cobertura ISRC es de la
  // biblioteca. Con caché, las corridas siguientes casi no cuestan.
  const probeByFile = new Map(
    entries.filter((e) => e.file).map((e) => [e.file, e.probe]),
  );
  const unprobed = relativeFiles.filter((f) => !probeByFile.has(f));
  const extraProbes = await mapBounded(unprobed, concurrency, async (file) => ({
    file,
    probe: await probeFile(path.join(musicDir, file)),
  }));
  for (const { file, probe } of extraProbes) probeByFile.set(file, probe);
  const { records, unavailableReason } = await fingerprintLibrary({
    musicDir,
    relativeFiles,
    probeByFile,
    fingerprintCache,
    fingerprintFileFn,
    concurrency,
  });
  const identity = analyzeIdentity(records);
  attachIdentity(entries, identity, unavailableReason);
  const spectrumSummary = await measureSpectrumForEntries({
    entries,
    musicDir,
    spectrum,
  });
  return buildReport({ mode: "spotify", musicDir, entries, relativeFiles, identity, spectrumSummary });
};

// Auditoría interna de toda la carpeta sin URLs: lo esperado sale
// del nombre de archivo; detecta calidad, letra y descalces
// nombre/tags, pero NO puede saber si un feat. era pedido ni si la
// grabación es la original (sin referencia de Spotify).
export const auditWholeLibrary = async ({
  musicDir,
  probeFile = probeAudioFile,
  concurrency = 2,
  fingerprintCache = null,
  fingerprintFileFn = fingerprintFile,
  detectSilenceFn = null,
  spectrum = null,
}) => {
  const relativeFiles = fs.existsSync(musicDir) ? listAudioFiles(musicDir) : [];
  const entries = await mapBounded(relativeFiles, concurrency, async (file) => {
    const full = path.join(musicDir, file);
    const probe = await probeFile(full);
    const { artist, title } = splitArtistTitle(
      path.basename(file).replace(AUDIO_EXT_RE, ""),
    );
    const track = {
      artist,
      artists: artist ? [artist] : [],
      name: title,
      duration: probe?.duration ?? null,
      list_name: path.dirname(file) === "." ? null : path.dirname(file),
    };
    const { lrcText, plainLyrics } = readSiblingLyrics(full);
    const silence = detectSilenceFn
      ? await detectSilenceFn({ audioPath: full, duration: probe?.duration ?? null })
      : null;
    return auditTrack({ track, file, probe, lrcText, plainLyrics, internal: true, silence });
  });
  const probeByFile = new Map(entries.map((e) => [e.file, e.probe]));
  const { records, unavailableReason } = await fingerprintLibrary({
    musicDir,
    relativeFiles,
    probeByFile,
    fingerprintCache,
    fingerprintFileFn,
    concurrency,
  });
  const identity = analyzeIdentity(records);
  attachIdentity(entries, identity, unavailableReason);
  const spectrumSummary = await measureSpectrumForEntries({
    entries,
    musicDir,
    spectrum,
  });
  return buildReport({ mode: "biblioteca", musicDir, entries, relativeFiles, identity, spectrumSummary });
};

export const buildReport = ({ mode, musicDir, entries, relativeFiles, identity = null, spectrumSummary = null }) => {
  const bySeverity = { alta: 0, media: 0, baja: 0, info: 0 };
  const byCode = {};
  let ok = 0;
  for (const entry of entries) {
    const real = entry.findings.filter((f) => f.severity !== "info");
    if (real.length === 0) ok++;
    for (const f of entry.findings) {
      bySeverity[f.severity]++;
      byCode[f.code] = (byCode[f.code] || 0) + 1;
    }
  }
  return {
    version: 1,
    mode,
    generatedAt: new Date().toISOString(),
    musicDir,
    summary: {
      tracks: entries.length,
      ok,
      withFindings: entries.length - ok,
      audioFilesInLibrary: relativeFiles.length,
      bySeverity,
      byCode,
      identity: identity?.summary ?? null,
      spectrum: spectrumSummary,
    },
    duplicateClusters: identity?.duplicateClusters ?? [],
    duplicateClusterSimilarities: identity?.duplicateClusterSimilarities ?? [],
    tracks: entries.map((entry) => ({
      name: displayNameOf(entry.track),
      collection: entry.track.list_name || null,
      file: entry.file,
      expectedDuration: entry.meta.duration,
      probe: entry.probe
        ? {
            codec: entry.probe.codec ?? null,
            bitrateKbps: entry.probe.bitrateKbps ?? null,
            duration: entry.probe.duration ?? null,
            skipped: Boolean(entry.probe.skipped),
            isrc: entry.probe.tags?.isrc ?? null,
          }
        : null,
      severity: worstSeverity(entry.findings),
      silence: entry.silence ?? null,
      spectrum: entry.spectrum ?? null,
      findings: entry.findings,
    })),
  };
};

export const formatAuditReport = (report) => {
  const lines = [];
  const s = report.summary;
  lines.push(
    `🔎 Auditoría (${report.mode}): ${s.tracks} pista(s), ${s.ok} sin hallazgos, ${s.withFindings} con hallazgos.`,
  );
  lines.push(
    `   Hallazgos: alta=${s.bySeverity.alta} media=${s.bySeverity.media} baja=${s.bySeverity.baja}` +
      (Object.keys(s.byCode).length
        ? ` · ${Object.entries(s.byCode).map(([c, n]) => `${c}=${n}`).join(", ")}`
        : ""),
  );
  if (s.identity) {
    const id = s.identity;
    lines.push(
      `   Identidad: huella en ${id.fingerprinted}/${id.files} archivo(s), ` +
        `${id.duplicateClusters} cluster(es) duplicado(s) por huella, ` +
        `ISRC en ${id.isrc.withIsrc}/${id.isrc.total}` +
        (id.isrc.percent != null ? ` (${id.isrc.percent}%)` : "") +
        ". Solo reporte: la huella no entra a --fix.",
    );
  }
  if (s.spectrum) {
    const sp = s.spectrum;
    lines.push(
      sp.unavailableReason
        ? `   Espectro: ${sp.unavailableReason}, sin medición de fuente pobre.`
        : `   Espectro: ${sp.measured + sp.fromCache}/${sp.files} archivo(s) medido(s)` +
            ` (${sp.fromCache} de caché), ${sp.flagged} con sospecha de fuente pobre` +
            ` (pendiente < ${sp.thresholds.slopeThresholdDb} dB y caída < ${sp.thresholds.dropThresholdDb} dB).` +
            " Solo reporte: no entra a --fix.",
    );
  }
  for (const t of report.tracks) {
    const real = t.findings.filter((f) => f.severity !== "info");
    if (real.length === 0) continue;
    lines.push(`  [${t.severity}] ${t.name}${t.file ? ` (${t.file})` : ""}`);
    for (const f of real) lines.push(`      - ${f.message}`);
  }
  if (s.withFindings === 0) lines.push("  ✔ Nada sospechoso según las reglas actuales.");
  lines.push(
    "  Nota: la huella compara archivos entre sí; sin referencia de Spotify no prueba por sí sola que sea la versión pedida.",
  );
  return lines.join("\n");
};

export const writeAuditReport = (report, logDir) => {
  ensureDir(logDir);
  const file = path.join(logDir, "audit-report.json");
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  return file;
};

// Plan de autocorrección selectiva: qué apartar a .bak antes de
// re-descargar. Nunca borra. Cada categoría ambigua pide su bandera:
// - base (--fix): ausente, otra canción, invitado, mix, corrupto,
//   duración alta y .lrc de otra versión en alta.
// - fixDurations: suma duración media. fixDurationsAll: suma baja.
// - fixLyrics: suma .lrc ausente/plana/inválida/otra versión en
//   cualquier severidad, sin tocar el audio si el audio está bien.
// - fixQuality: suma bitrate pobre.
// El plan lleva `actions` con el motivo por pista para imprimir el
// previo antes de tocar un solo archivo, y `lyricsFiles` con los
// audios cuya letra se re-busca forzando la caché de sin-letra
// (solo con fixLyrics explícito; sin la bandera la caché manda).
export const planFix = (
  report,
  {
    fixQuality = false,
    fixDurations = false,
    fixDurationsAll = false,
    fixLyrics = false,
  } = {},
) => {
  const audioToBackup = new Set();
  const lyricsToBackup = new Set();
  const lyricsFiles = new Set();
  const actions = [];
  let missing = 0;
  for (const t of report.tracks) {
    const byCode = new Map();
    for (const f of t.findings) {
      if (!byCode.has(f.code)) byCode.set(f.code, []);
      byCode.get(f.code).push(f);
    }
    const has = (code, severities = null) =>
      (byCode.get(code) || []).some(
        (f) => !severities || severities.includes(f.severity),
      );
    const reasons = [];
    if (has("archivo-ausente")) {
      missing++;
      actions.push({ name: t.name, file: null, kind: "descargar", reasons: ["archivo ausente"] });
      continue;
    }
    if (!t.file) continue;
    const audioReasons = [];
    for (const code of FIXABLE_AUDIO_CODES) {
      if (code !== "archivo-ausente" && has(code)) audioReasons.push(code);
    }
    if (has("duracion-distinta", ["alta"])) audioReasons.push("duracion-distinta (alta)");
    if ((fixDurations || fixDurationsAll) && has("duracion-distinta", ["media"]))
      audioReasons.push("duracion-distinta (media)");
    if (fixDurationsAll && has("duracion-distinta", ["baja"]))
      audioReasons.push("duracion-distinta (baja)");
    if (fixQuality && has("bitrate-pobre")) audioReasons.push("bitrate-pobre");
    const lyricsReasons = [];
    if (has("lrc-otra-version", ["alta"])) lyricsReasons.push("lrc-otra-version (alta)");
    if (fixLyrics) {
      for (const code of FIXABLE_LYRICS_CODES) {
        if (has(code) && !lyricsReasons.some((r) => r.startsWith(code)))
          lyricsReasons.push(code);
      }
    }
    if (audioReasons.length > 0) {
      audioToBackup.add(t.file);
      // La letra de la versión vieja no debe sobrevivir al audio nuevo.
      lyricsToBackup.add(t.file.replace(AUDIO_EXT_RE, ".lrc"));
      reasons.push(...audioReasons);
      if (lyricsReasons.length > 0) reasons.push(...lyricsReasons);
      actions.push({ name: t.name, file: t.file, kind: "audio", reasons });
    } else if (lyricsReasons.length > 0) {
      // Solo letra: el audio bueno no se toca. La plana también se
      // aparta para que la búsqueda sincronizada no la dé por buena.
      lyricsToBackup.add(t.file.replace(AUDIO_EXT_RE, ".lrc"));
      if (has("lrc-plana"))
        lyricsToBackup.add(t.file.replace(AUDIO_EXT_RE, ".lyrics.txt"));
      if (fixLyrics) lyricsFiles.add(t.file);
      actions.push({ name: t.name, file: t.file, kind: "letra", reasons: lyricsReasons });
    }
  }
  return {
    audioToBackup: [...audioToBackup],
    lyricsToBackup: [...lyricsToBackup],
    lyricsFiles: [...lyricsFiles],
    actions,
    missing,
  };
};

// Previo legible del plan: se imprime ANTES de apartar nada, para
// que el usuario vea exactamente qué se va a tocar y por qué.
export const formatFixPlan = (plan) => {
  const lines = [
    `🛠️  Plan de autocorrección: ${plan.actions.length} pista(s), ` +
      `${plan.audioToBackup.length} audio(s) a .bak, ` +
      `${plan.lyricsToBackup.length} letra(s) a .bak, ` +
      `${plan.missing} faltante(s) a descargar. Nada se borra.`,
  ];
  for (const a of plan.actions) {
    const verb =
      a.kind === "descargar"
        ? "descargar"
        : a.kind === "audio"
          ? "apartar audio+letra a .bak y re-descargar"
          : "apartar letra a .bak y re-buscar (audio intacto)";
    lines.push(`  - ${a.name}: ${verb} [${a.reasons.join(", ")}]`);
  }
  if (plan.actions.length === 0)
    lines.push("  (nada accionable con las banderas pedidas)");
  return lines.join("\n");
};

const backupPath = (fullPath) => {
  let candidate = `${fullPath}.bak`;
  let n = 1;
  while (fs.existsSync(candidate)) candidate = `${fullPath}.bak${n++}`;
  return candidate;
};

// Aparta a .bak (nunca borra) lo que planFix marcó. Devuelve lo movido.
export const applyFixBackups = (plan, musicDir) => {
  const moved = [];
  for (const rel of [...plan.audioToBackup, ...plan.lyricsToBackup]) {
    const full = path.join(musicDir, rel);
    if (!fs.existsSync(full)) continue;
    const target = backupPath(full);
    fs.renameSync(full, target);
    moved.push({ from: rel, to: path.relative(musicDir, target) });
  }
  return moved;
};

// Auto-restauración de .bak sin reemplazo (pedido de Arturo,
// 2026-12-13, corrida Todo: Amnesia SABR y El Efecto quedaron
// apartados y hubo que renombrar a mano). Si la re-descarga no
// trajo reemplazo, el original vuelve solo a su nombre: nadie debe
// renombrar extensiones a mano. Si el reemplazo SÍ llegó (el nombre
// original existe), no se toca nada y el .bak queda como respaldo
// de la versión vieja. Letras igual que audio, archivo por archivo:
// si llegó audio nuevo pero no letra nueva, la letra vieja vuelve
// junto al audio nuevo antes que dejar la pista sin letra.
// Nunca sobrescribe: restaurar exige que el destino no exista.
export const restoreBackupsWithoutReplacement = (moved, musicDir) => {
  const restored = [];
  const kept = [];
  const failed = [];
  for (const m of moved) {
    const original = path.join(musicDir, m.from);
    const backup = path.join(musicDir, m.to);
    if (fs.existsSync(original)) {
      kept.push(m);
      continue;
    }
    if (!fs.existsSync(backup)) {
      failed.push({ ...m, error: "el respaldo .bak ya no existe" });
      continue;
    }
    try {
      ensureDir(path.dirname(original));
      fs.renameSync(backup, original);
      restored.push(m);
    } catch (err) {
      failed.push({ ...m, error: err.message });
    }
  }
  return { restored, kept, failed };
};
