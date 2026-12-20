// Reutilización local entre carpetas de la biblioteca (ítem 20 A2 +
// ítem 24 recortado a índice de identidad, sin grafo).
//
// Evidencia que manda el diseño (Termux, 20 dic 2026): duplicados al
// 100% entre carpetas, pero también «El Clavo - Remix» con el audio
// del original y «Felices los 4 - Urban Version» con el de la normal.
// El nombre miente en versiones; el ISRC solo cubre 18.8% y trae
// conflictos reales. Por eso:
//   - song_id exacto registrado al descargar/reutilizar = llave.
//   - legacy por nombre solo sin marcadores de versión, con duración
//     y tags compatibles, y sin ambigüedad de huella entre candidatos.
//   - nunca entre jobs/usuarios: el orquestador solo activa esto en
//     biblioteca local (el runner del servidor lo apaga en el config
//     del job) y aquí todo origen/destino debe vivir dentro de
//     libraryDir. Sin fpcalc funciona igual: la huella desempata
//     candidatos legacy, no es requisito.
import fs from "node:fs";
import path from "node:path";
import {
  AUDIO_EXTS,
  listAudioFiles,
  sanitizeFileName,
  ensureDir,
} from "../utils/files.js";
import {
  normalizeForMatch,
  splitArtistTitle,
  trackMatchesFile,
} from "../spotify/YtDlpFallback.js";
import {
  fingerprintFile,
  fingerprintSimilarity,
  SAME_RECORDING_THRESHOLD,
} from "../utils/audioFingerprint.js";

// Tolerancia de duración: la misma grabación puede diferir por
// redondeo de Spotify y colas de encode, pero un remix/live suele
// correrse más. 3 s o 2% (lo mayor) es el mismo orden que el match
// estricto de enriquecimiento Deezer (±3 s).
export const durationCompatible = (expected, actual) => {
  const e = Number(expected);
  const a = Number(actual);
  if (!Number.isFinite(e) || !Number.isFinite(a) || e <= 0 || a <= 0)
    return false;
  return Math.abs(e - a) <= Math.max(3, e * 0.02);
};

const VERSION_MARKERS = [
  "remix",
  "live",
  "en vivo",
  "acoustic",
  "acustica",
  "acustico",
  "unplugged",
  "sped up",
  "slowed",
  "instrumental",
  "karaoke",
  "cover",
  "version",
  "edit",
  "remaster",
  "remastered",
  "deluxe",
  "extended",
  "radio edit",
  "urban version",
];

// Marcador de versión en el título pedido. El feat. solo bloquea si
// el invitado nombrado no está entre los artistas de Spotify: un
// «(feat. X)» con X en artists es la pista normal, no otra versión.
export const hasVersionMarker = (track) => {
  const title = String(track?.name || track?.title || "");
  const normalized = ` ${normalizeForMatch(title)} `;
  if (VERSION_MARKERS.some((m) => normalized.includes(` ${m} `) || normalized.includes(` ${m}`)))
    return true;
  const feat = title.match(/\b(?:feat\.?|ft\.?|featuring)\s+([^)\]]+)/i);
  if (feat) {
    const artists = (track.artists || (track.artist ? [track.artist] : []))
      .map(normalizeForMatch)
      .filter(Boolean);
    const guest = normalizeForMatch(feat[1]);
    const known = artists.some(
      (a) => guest.includes(a) || a.includes(guest.split(" ")[0]),
    );
    if (!known) return true;
  }
  return false;
};

export const expectedBaseOf = (track) => {
  const artists = track.artists?.length
    ? track.artists.join(", ")
    : track.artist || "Unknown";
  return sanitizeFileName(`${artists} - ${track.name || track.title || ""}`);
};

const isInside = (dir, file) => {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

// Índice song_id -> identidad, sobre PersistentCache (mismo patrón
// que metadata/search). Guarda archivo relativo a la biblioteca;
// `files` acumula las carpetas donde esa grabación ya vive.
export const createIdentityIndex = ({ cache }) => ({
  get: (songId) => (songId ? cache.get(`song::${songId}`) : null),
  register: (track, { file, duration = null, isrc = null, fingerprint = null } = {}) => {
    if (!track?.song_id || !file) return null;
    const key = `song::${track.song_id}`;
    const prev = cache.get(key) || {};
    const files = [...new Set([...(prev.files || []), file])];
    const entry = {
      file,
      files,
      title: track.name || track.title || prev.title || null,
      artist:
        track.artists?.join(", ") || track.artist || prev.artist || null,
      duration: duration ?? track.duration ?? prev.duration ?? null,
      isrc: isrc || track.isrc || prev.isrc || null,
      fingerprint: fingerprint || prev.fingerprint || null,
      updatedAt: new Date().toISOString(),
    };
    cache.set(key, entry);
    return entry;
  },
  save: () => cache.save(),
});

const tagsCompatible = (track, probe) => {
  const tags = probe?.tags || {};
  if (tags.title) {
    const tagTitle = normalizeForMatch(tags.title);
    const wantTitle = normalizeForMatch(track.name || track.title || "");
    // Tags re-etiquetados desde Spotify: título núcleo igual. Un
    // sufijo de versión en tags que el pedido no trae (o al revés)
    // ya lo bloquea hasVersionMarker del lado pedido; aquí basta
    // que el título de tags no sea otra canción.
    if (tagTitle && wantTitle && tagTitle !== wantTitle) {
      const core = (s) =>
        s.replace(/\b(remix|live|acoustic|acustica|instrumental|karaoke|cover|version|edit|remaster(ed)?)\b/g, "").replace(/\s+/g, " ").trim();
      if (core(tagTitle) !== core(wantTitle)) return false;
    }
  }
  if (tags.artist) {
    const tagArtist = normalizeForMatch(tags.artist);
    const artists = (track.artists || (track.artist ? [track.artist] : []))
      .map(normalizeForMatch)
      .filter(Boolean);
    if (
      tagArtist &&
      artists.length &&
      !artists.some((a) => tagArtist.includes(a) || a.includes(tagArtist))
    )
      return false;
  }
  return true;
};

const artistSet = (value) =>
  new Set(
    String(value || "")
      .split(",")
      .map(normalizeForMatch)
      .filter(Boolean),
  );

const sameArtists = (track, filenameArtist) => {
  const want = artistSet(
    track.artists?.join(", ") || track.artist || "",
  );
  const got = artistSet(filenameArtist);
  if (!want.size || !got.size) return false;
  if (want.size !== got.size) return false;
  return [...want].every((a) => got.has(a));
};

const fingerprintOf = async (
  rel,
  { libraryDir, fingerprintCache, fingerprintFileFn },
) => {
  const full = path.join(libraryDir, rel);
  try {
    const stat = fs.statSync(full);
    const key = `fingerprint::${rel}::${Math.round(stat.mtimeMs)}::${stat.size}`;
    const cached = fingerprintCache?.get(key);
    if (cached?.fingerprint?.length) return cached.fingerprint;
    const result = await fingerprintFileFn(full);
    if (result?.skipped || !result?.fingerprint?.length) return null;
    fingerprintCache?.set(key, {
      duration: result.duration ?? null,
      fingerprint: result.fingerprint,
    });
    return result.fingerprint;
  } catch {
    return null;
  }
};

const legacyCandidates = async (
  track,
  { libraryDir, targetDir, probeFile, fingerprintCache, fingerprintFileFn },
) => {
  if (hasVersionMarker(track)) return { candidates: [], reason: "version-marker" };
  const targetRelDir = path.relative(libraryDir, targetDir) || ".";
  const wantTitle = normalizeForMatch(track.name || track.title || "");
  const matches = [];
  for (const rel of listAudioFiles(libraryDir)) {
    if ((path.dirname(rel) || ".") === targetRelDir) continue;
    const { artist, title } = splitArtistTitle(
      path.basename(rel).replace(/\.[^.]+$/, ""),
    );
    if (normalizeForMatch(title) !== wantTitle) continue;
    if (!sameArtists(track, artist)) continue;
    matches.push(rel);
  }
  const probed = [];
  for (const rel of matches) {
    const probe = await probeFile(path.join(libraryDir, rel)).catch(() => null);
    if (!probe || probe.corrupt || probe.skipped) continue;
    if (!durationCompatible(track.duration, probe.duration)) continue;
    if (!tagsCompatible(track, probe)) continue;
    probed.push({ file: rel, probe });
  }
  if (probed.length <= 1) return { candidates: probed, reason: null };
  // Varios candidatos con el mismo nombre: solo se reutiliza si la
  // huella prueba que son la misma grabación. Sin huella o con
  // huellas distintas es ambiguo y se descarga normal.
  const prints = [];
  for (const c of probed) {
    prints.push(
      await fingerprintOf(c.file, {
        libraryDir,
        fingerprintCache,
        fingerprintFileFn,
      }),
    );
  }
  if (prints.some((p) => !p)) return { candidates: [], reason: "ambiguous" };
  for (let i = 0; i < prints.length; i++) {
    for (let j = i + 1; j < prints.length; j++) {
      const sim = fingerprintSimilarity(prints[i], prints[j]);
      if (!sim || sim.similarity < SAME_RECORDING_THRESHOLD)
        return { candidates: [], reason: "ambiguous" };
    }
  }
  const rank = (c) => {
    const lrc = fs.existsSync(
      path.join(libraryDir, c.file.replace(/\.[^.]+$/, ".lrc")),
    )
      ? 1
      : 0;
    return lrc * 10000 + (c.probe.bitrateKbps || 0);
  };
  probed.sort((a, b) => rank(b) - rank(a));
  return { candidates: [probed[0]], reason: null };
};

// Busca una copia reutilizable dentro de la biblioteca local.
// Devuelve { source, via, probe } con source relativo, o
// { source: null, reason }.
export const findReusable = async (
  track,
  {
    libraryDir,
    targetDir,
    index = null,
    probeFile,
    fingerprintCache = null,
    fingerprintFileFn = fingerprintFile,
  },
) => {
  const entry = index?.get(track?.song_id);
  if (entry) {
    const files = entry.files?.length ? entry.files : [entry.file];
    for (const rel of files) {
      if (!rel) continue;
      const full = path.join(libraryDir, rel);
      if (!isInside(libraryDir, full) || !fs.existsSync(full)) continue;
      if (path.resolve(path.dirname(full)) === path.resolve(targetDir))
        continue;
      if (
        entry.duration != null &&
        track.duration != null &&
        !durationCompatible(track.duration, entry.duration)
      )
        continue;
      const probe = await probeFile(full).catch(() => null);
      if (probe?.corrupt) continue;
      if (
        probe &&
        !probe.skipped &&
        probe.duration != null &&
        !durationCompatible(track.duration, probe.duration)
      )
        continue;
      if (probe && !probe.skipped && !tagsCompatible(track, probe)) continue;
      return { source: rel, via: "song_id", probe };
    }
  }
  const legacy = await legacyCandidates(track, {
    libraryDir,
    targetDir,
    probeFile,
    fingerprintCache,
    fingerprintFileFn,
  });
  if (legacy.candidates.length === 1) {
    return {
      source: legacy.candidates[0].file,
      via: "legacy",
      probe: legacy.candidates[0].probe,
    };
  }
  return { source: null, reason: legacy.reason || "not-found" };
};

// Copia audio (+ letra hermana) al destino canónico sin pisar nada.
// Si la copia falla, limpia el parcial y devuelve null: el caller
// cae a descarga normal.
export const copyReusable = async (
  track,
  found,
  {
    libraryDir,
    targetDir,
    index = null,
    copyFileFn = fs.copyFileSync,
  },
) => {
  if (!found?.source) return null;
  const sourceFull = path.join(libraryDir, found.source);
  if (!isInside(libraryDir, sourceFull) || !isInside(libraryDir, targetDir))
    return null;
  const ext = path.extname(found.source);
  const destFull = path.join(targetDir, expectedBaseOf(track) + ext);
  if (fs.existsSync(destFull)) return null;
  ensureDir(targetDir);
  try {
    copyFileFn(sourceFull, destFull, fs.constants.COPYFILE_EXCL);
  } catch {
    try {
      fs.rmSync(destFull, { force: true });
    } catch {}
    return null;
  }
  for (const suffix of [".lrc", ".lyrics.txt"]) {
    const srcLyric = sourceFull.replace(/\.[^.]+$/, suffix);
    const destLyric = destFull.replace(/\.[^.]+$/, suffix);
    if (fs.existsSync(srcLyric) && !fs.existsSync(destLyric)) {
      try {
        copyFileFn(srcLyric, destLyric, fs.constants.COPYFILE_EXCL);
      } catch {}
    }
  }
  const destRel = path.relative(libraryDir, destFull);
  index?.register(track, {
    file: destRel,
    duration: found.probe?.duration ?? null,
    isrc: found.probe?.tags?.isrc ?? null,
  });
  return { file: destFull, relative: destRel, source: found.source, via: found.via };
};

// ¿La pista ya tiene archivo EN su carpeta destino? Una copia en
// otra carpeta no cuenta: esa es justo la que A2 reutiliza.
export const destinationHasTrack = (track, relativeFiles, targetRelDir) =>
  relativeFiles.some(
    (f) =>
      (path.dirname(f) || ".") === (targetRelDir || ".") &&
      trackMatchesFile(track, f),
  );

export const AUDIO_EXTS_FOR_REUSE = AUDIO_EXTS;
