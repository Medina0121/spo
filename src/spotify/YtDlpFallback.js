// src/spotify/YtDlpFallback.js
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import AppError from "../errors/AppError.js";
import Process from "../utils/Process.js";
import { resolvePythonExecutable } from "../utils/python.js";
// [#11] Importamos el sanitizador central
import { sanitizeFileName, renameWithRetry } from "../utils/files.js";
// [#FASE5-M12] Tokenizador de argv (también lo usa Config).
import { tokenizeArgs } from "../utils/args.js";
import {
  createTrackOutcomeSession,
  isBotCheckError,
} from "../utils/sourceReputation.js";
import {
  YOUTUBE_BOT_CHECK,
  isYoutubeBotCheckFailure,
  sharedYoutubeBotCheckCircuit,
} from "../utils/youtubeBotCheck.js";
import { FFPROBE_UNAVAILABLE } from "../utils/mediaTools.js";
import { getSharedYoutubePoTokenProvider, detectJsRuntime } from "../utils/youtubePoToken.js";
import { assertYoutubeProxyAvailable, youtubeProxyArgs } from "../utils/youtubeProxy.js";
import { createYoutubeEgressManager, sharedYoutubeEgressManager, YOUTUBE_EGRESS_LIMITED } from "../utils/youtubeEgress.js";
// [#ORQUESTADOR-PARALELO] Bitrate prometido por fuente (solo ordena
// aceptables; el real se mide con ffprobe tras descargar).
import { promisedBitrateKbpsFor } from "../orchestrator/decision.js";
export { YOUTUBE_EGRESS_LIMITED };

export { YOUTUBE_BOT_CHECK };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RETAG_SCRIPT = path.join(__dirname, "..", "utils", "retag.py");

const YTDLP_OUTPUT_TEMPLATE = "%(artist,uploader)s - %(title)s.%(ext)s";

// Normal: python -m yt_dlp. Standalone: binario directo (plugin-dir).
export const buildYtDlpCommand = ({ pythonExecutable, ytDlpExecutable = "", args = [] } = {}) =>
  ytDlpExecutable
    ? { command: ytDlpExecutable, args: [...args] }
    : { command: pythonExecutable, args: ["-m", "yt_dlp", ...args] };
const AUDIO_EXTENSIONS = [".mp3", ".m4a", ".opus", ".ogg", ".flac", ".webm"];

// ── Utilidades exportadas ───────────────────────────────────
// [#FASE5-M12] tokenizeArgs vive en utils/args.js (Config también lo
// usa para validar yt_dlp_args). Se re-exporta para no romper los
// imports existentes (test/scoring.test.js).
export { tokenizeArgs } from "../utils/args.js";

function shlexQuote(str) {
  return `"${String(str).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function sanitizeQuery(name) {
  return String(name)
    .replace(/\s*[([][^)\]]*[)\]]?/g, "")
    .replace(/[!?,;:.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function splitArtistTitle(name) {
  const clean = sanitizeQuery(name);
  // Preferir el separador espaciado "Artista - Título": artistas con
  // guion sin espacios (C-Kan, In-Grid, Haus-A-Holics) no se parten
  // en su primer guion. Solo sin separador espaciado se cae al guion
  // pegado de candidatos tipo "Artista-Título".
  const dash =
    clean.match(/^(.+?)\s+[-\u2013\u2014]\s+(.+)$/) ??
    clean.match(/^(.+?)\s*[-\u2013\u2014]\s*(.+)$/);
  if (dash) return { artist: dash[1].trim(), title: dash[2].trim(), clean };
  return { artist: "", title: clean, clean };
}

// [#ORQUESTADOR-PARALELO] Metadata efectiva de una pista: lo que
// Spotify dice manda sobre lo que se deduce del nombre del archivo.
// Extraído tal cual de #searchAndDownloadOnce para que el camino
// viejo (searchAndDownload) y el nuevo (search/download del
// contrato) construyan exactamente la misma.
export const buildEffectiveMeta = (trackName, meta = {}) => {
  const { artist, title, clean } = splitArtistTitle(trackName);
  return {
    artist: meta.artist || artist,
    title: meta.title || title,
    duration: meta.duration || null,
    // [#FIX-MULTIARTIST] Propagamos el array de artists para que
    // #buildArgs arme el nombre de archivo con todos los artistas
    // ("A, B, C - Title") y no solo con el primero.
    artists: meta.artists || null,
    // [#FIX2-METADATA] El resto de campos de Spotify viajan hasta el
    // re-etiquetado (#runOnce -> retagAudio).
    album: meta.album || null,
    date: meta.date || null,
    trackNumber: meta.trackNumber || null,
    coverUrl: meta.coverUrl || null,
    // [#FASE3-A7/M1] ISRC y resto de tags de Spotify.
    isrc: meta.isrc || null,
    albumArtist: meta.albumArtist || null,
    discNumber: meta.discNumber || null,
    discTotal: meta.discTotal || null,
    trackTotal: meta.trackTotal || null,
    genre: meta.genre || null,
    composer: meta.composer || null,
    clean,
  };
};


// [#FIX-ARTIST-LIG] Ligaduras latinas (œ/æ/ø/ß) NO se descomponen con
// NFD: "Mœnia" quedaba "mœnia" y nunca matcheaba "Moenia" de YouTube.
// Se pliegan a mano antes de normalizar.
export function normalizeForMatch(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/ø/g, "o")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\(feat\.?[^)]*\)/gi, "")
    .replace(/\(with[^)]*\)/gi, "")
    .replace(/\(remaster[^)]*\)/gi, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// [#FIX-ARTIST-SPLIT] Spotify junta varios artistas en un solo string
// ("Enrique Guzmán & Teen Tops"). Comparar ese string completo contra el
// título/uploader de YouTube casi nunca matchea: el canal suele ser
// "ENRIQUE GUZMAN Y LOS TEEN TOPS - Topic". Se separa en artistas
// individuales (normalizados, sin duplicados) antes de comparar, tanto
// en el scoring como en la regla de rechazo del artista.
const ARTIST_SPLIT_RE =
  /\s*(?:&|,|;|\+|\by\b|\bcon\b|\bfeat\.?\b|\bft\.?\b|\bx\b|\bvs\.?\b)\s*/gi;

export function splitArtistNames(meta) {
  const raw = [...(meta.artists || []), meta.artist].filter(Boolean);
  const out = [];
  for (const a of raw) {
    for (const part of String(a).split(ARTIST_SPLIT_RE)) {
      const n = normalizeForMatch(part);
      if (n.length > 2 && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

// [#FASE0-ALIAS] Variantes cortas del nombre del artista. Spotify usa
// el nombre legal/largo ("Banda MS de Sergio Lizárraga") y YouTube el
// corto ("BANDA MS", canal "BANDA MS" o sello "Lizos Music"): comparar
// solo el nombre completo rechazaba candidatos correctos por "el
// artista no coincide" (casos reales 4-6 dic 2026). Reglas generales,
// sin hardcode por artista:
//   - "<X> de <Nombre Propio>" -> también "<X>", solo si X tiene >=2
//     tokens ("banda ms"); un solo token ("Juan de Dios" -> "juan")
//     es demasiado común y aceptaría covers de cualquiera.
//   - Se conserva siempre el nombre completo.
// La protección anti-cover sigue en título+duración+score: el alias
// solo deja de vetar, no acepta por sí solo.
export const artistNameVariants = (meta) => {
  const out = [];
  for (const name of splitArtistNames(meta)) {
    if (!out.includes(name)) out.push(name);
    const deIdx = name.indexOf(" de ");
    if (deIdx > 0) {
      const short = name.slice(0, deIdx).trim();
      if (short.split(" ").length >= 2 && !out.includes(short))
        out.push(short);
    }
  }
  return out;
};

// [#FASE0-TYPO] Distancia de edición acotada (Levenshtein con corte
// temprano): títulos oficiales con typo ("BISCCOCHOLOGO" por
// "BiSCOCHOLOGO") no deben perder contra el canal oficial. Solo se
// usa con artista y duración fuertes (ver candidateRejectionReason).
export const editDistanceAtMost = (a, b, max) => {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return false;
    prev = cur;
  }
  return prev[b.length] <= max;
};

// ¿Cada palabra larga del título pedido tiene una palabra casi igual
// (typo de 1-2 letras) en el candidato? Palabras cortas no cuentan:
// un typo en "amor" es otra palabra, no un error de dedo verificable.
export const titleTypoMatch = (meta, candidate) => {
  const targetWords = normalizeForMatch(meta.title)
    .split(" ")
    .filter((w) => w.length >= 6);
  if (targetWords.length === 0) return false;
  const candWords = normalizeForMatch(candidate.title)
    .split(" ")
    .filter((w) => w.length >= 5);
  return targetWords.every((w) =>
    candWords.some((c) => c !== w && editDistanceAtMost(w, c, w.length >= 10 ? 2 : 1)),
  );
};

export function trackMatchesFile(track, filename) {
  // [#PUBLICA-CARPETA] basename: con subcarpetas, filename puede ser
  // una ruta relativa ("Comunes/Artista - Título.opus"); el nombre
  // de la carpeta no debe participar en el matching.
  const fname = normalizeForMatch(
    path.basename(filename).replace(/\.[a-z0-9]+$/i, ""),
  );
  const title = normalizeForMatch(track.name);
  const artists = (track.artists || (track.artist ? [track.artist] : []))
    .map(normalizeForMatch)
    .filter(Boolean);

  if (!title) return false;

  const titleWords = title.split(" ").filter((w) => w.length > 2);

  // [#16] Fallback para títulos cortos. Antes, "Ai" o "Yeah!" no generaban
  // palabras útiles (length > 2), titleWords quedaba vacío y titleScore=0
  // → nunca matcheaba. Ahora exigimos match literal del título completo.
  let titleScore;
  if (titleWords.length === 0) {
    titleScore = fname.includes(title) ? 1 : 0;
  } else {
    const titleHits = titleWords.filter((w) => fname.includes(w)).length;
    titleScore = titleHits / titleWords.length;
  }

  const artistMatch =
    artists.length === 0 || artists.some((a) => fname.includes(a));

  return titleScore >= 0.7 && artistMatch;
}

// [#FIX-RACE] Helpers de matching "loose" para paths de yt-dlp.
//
// Contexto: yt-dlp en Windows hace 2 cosas que rompen la comparación
// directa contra el filesystem:
//   1) Escribe los nombres con sustituciones fullwidth (/, :, ?, *, ", <,
//      >, |) para evitar chars ilegales en Windows, y loguea el nombre
//      con esas sustituciones ya aplicadas... o a veces SIN el char.
//   2) Loguea paths con U+FFFD (replacement char) cuando el nombre real
//      tiene acentos (ej. "Desnúdate" → "Desn\xEF\xBF\xBDdate").
//
// Antes, cuando fs.existsSync(path_del_log) daba false, la tarea caía a
// #findMostRecentAudio y agarraba el archivo MÁS RECIENTE del directorio
// — que en concurrencia suele ser el de OTRA pista. Eso provocaba
// renames cruzados y ENOENT.
//
// Ahora resolvemos con 3 capas: (1) exacto, (2) regex con wildcards para
// U+FFFD y alternativas para fullwidth, (3) comparación normalizada
// (stripping de specials + lowercase) que cubre el caso "yt-dlp quitó
// el char del log pero lo escribió en disco".
const LOOSE_SUBSTITUTIONS = new Map([
  // ASCII ilegal en Windows → sustituto fullwidth que yt-dlp escribe
  ["/", ["/", "\u29F8", "\uFF0F", ""]], // slash / BIG SOLIDUS / fullwidth
  [":", [":", "\uFF1A", ""]],
  ["|", ["|", "\uFF5C", ""]],
  ["*", ["*", "\uFF0A", ""]],
  ["?", ["?", "\uFF1F", ""]],
  ['"', ['"', "\uFF02", ""]],
  ["<", ["<", "\uFF1C", ""]],
  [">", [">", "\uFF1E", ""]],
  ["\\", ["\\", "\uFF3C", ""]],
]);

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// [#FIX-RACE] Regex donde U+FFFD matchea cualquier char (para acentos
// perdidos) y los specials ASCII matchean sus variantes fullwidth o
// vacío (por si yt-dlp quitó el char del log).
function buildLooseNameRegex(base) {
  let re = "";
  for (const ch of String(base)) {
    if (ch === "\uFFFD") {
      re += ".";
      continue;
    }
    const variants = LOOSE_SUBSTITUTIONS.get(ch);
    if (variants) {
      const alts = variants
        .map((v) => (v === "" ? "" : escapeRegex(v)))
        .join("|");
      re += `(?:${alts})`;
      continue;
    }
    re += escapeRegex(ch);
  }
  return new RegExp(`^${re}$`);
}

// [#FIX-RACE] Normalización agresiva usada como 3ª capa: quita todos los
// chars que yt-dlp puede sustituir o eliminar, para comparar "log" contra
// "disco" cuando hay discrepancias de separador (ej. "Letra/Lyrics" en el
// log vs "Letra⧸Lyrics" en disco).
function normalizeForLooseComparison(s) {
  return String(s)
    .replace(/[/:?*"<>\\|]/g, "")
    .replace(
      /[\u29F8\uFF0F\uFF1A\uFF5C\uFF0A\uFF1F\uFF02\uFF1C\uFF1E\uFF3C]/g,
      "",
    )
    .toLowerCase();
}

function resolveLoosePath(candidate) {
  if (!candidate) return null;
  if (fs.existsSync(candidate)) return candidate;

  const dir = path.dirname(candidate);
  const base = path.basename(candidate);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }

  // 1) Match exacto (basename tal cual).
  for (const f of entries) {
    if (f === base) return path.join(dir, f);
  }

  // 2) Regex tolerante a U+FFFD + fullwidth. Solo vale la pena si hay
  //    algún char relevante en el path del log.
  const needsRegex =
    base.includes("\uFFFD") ||
    [...base].some((ch) => LOOSE_SUBSTITUTIONS.has(ch));
  if (needsRegex) {
    const re = buildLooseNameRegex(base);
    for (const f of entries) {
      if (re.test(f)) return path.join(dir, f);
    }
  }

  // 3) Comparación normalizada. Cubre el caso "yt-dlp eliminó chars del
  //    log que sí están en disco" (ej. Calle 13 → "LetraLyrics" vs
  //    "Letra⧸Lyrics"). Es la última red antes del fallback heurístico.
  const normBase = normalizeForLooseComparison(base);
  for (const f of entries) {
    if (normalizeForLooseComparison(f) === normBase) {
      return path.join(dir, f);
    }
  }

  return null;
}

// ────────────────────────────────────────────────────────────

const EXTRACTOR_ARGS_SEQUENCE = [
  "youtube:player_client=web_safari,ios,mweb,tv",
  "youtube:player_client=default,android,web_creator,tv_embedded",
  "youtube:player_client=web,ios,mweb",
];

// [#PO-MWEB] La guía vigente de yt-dlp recomienda el plugin PO para
// el cliente mweb y tokens GVS (Google Video Server); mweb no pide
// token Player. Mezclar mweb detrás de web_safari/ios/tv hacía que
// otro cliente chocara bot-check antes de usar la ruta PO, y el
// probe sin player_client usaba defaults sin esa ruta. Con PO
// activo, probe y primer intento de descarga van mweb solo; si
// falla por SABR/formato se sigue la secuencia anterior y los
// alternos SABR. Si mweb da bot-check, manda el circuito: es muro
// de IP/sesión y cambiar de cliente sería seguir pegándole.
export const PO_TOKEN_PLAYER_CLIENT_ARGS = "youtube:player_client=mweb";
export const buildDownloadExtractorAttempts = ({
  userHasExtractorArgs = false,
  sabrPredicted = false,
  poAvailable = false,
  poPlayerClient = "auto",
} = {}) => {
  if (userHasExtractorArgs) return [null];
  if (sabrPredicted) return [...SABR_ALT_EXTRACTOR_ARGS];
  // Fase 0: cliente default primero; puede NO pedir PO token, así
  // que provider sano no equivale a token generado. mweb+PO solo
  // si se elige en youtube.po_token.player_client="mweb".
  if (poAvailable && String(poPlayerClient).toLowerCase() === "mweb") {
    return [PO_TOKEN_PLAYER_CLIENT_ARGS];
  }
  return [null];
};

// [#SABR-ALTERNO] Clientes SOLO para videos que ya chocaron SABR, uno
// por intento y acotados. Verificado en vivo 2026-12-13 con yt-dlp
// 2026.12.12 sobre 8P9Hc85CpMU y WC-BhOknFEQ (SABR en Termux): desde
// la VM, tv_embedded y default entregaron 5 formatos audio-only en
// ambos; android/ios/tv/web_safari/mweb solos fallaron "Requested
// format is not available" y android_vr no trajo audio-only. Por eso
// la capa alterna es tv_embedded solo y luego default solo: cliente
// distinto al combinado, sin cookies ni cuenta. Si en la red del
// usuario tambien es SABR, se agota y manda el pool ampliado.
export const SABR_ALT_EXTRACTOR_ARGS = [
  "youtube:player_client=tv_embedded",
  "youtube:player_client=default",
];
export const MAX_SABR_EXPANSION_QUERIES = 3;
export const MAX_SABR_EXPANSION_DOWNLOADS = 2;

// [#SABR-ALTERNO] Queries de ampliacion de pool cuando el mejor
// aceptable resulto SABR y no quedo otro descargable: variantes que
// la busqueda normal no uso (comillas exactas, guion Topic, album con
// comillas), maximo 3, sin repetir queries ya corridas.
export const buildSabrExpansionQueries = (meta, existingQueries = []) => {
  const artist = String(meta?.artist || "").replace(/["\u201c\u201d]/g, "").trim();
  const title = String(meta?.title || "").replace(/["\u201c\u201d]/g, "").trim();
  if (!title) return [];
  const candidates = [
    `"${title}" "${artist}"`.trim(),
    `${artist} - ${title} - Topic`.trim(),
    meta?.album
      ? `"${title}" "${String(meta.album).replace(/["\u201c\u201d]/g, "").trim()}" audio`
      : `${title} ${artist} provided to youtube`.trim(),
  ];
  const seen = new Set(
    (existingQueries || []).map((q) =>
      typeof q === "string" ? q : q?.query,
    ),
  );
  return candidates
    .filter((q) => q && !seen.has(q))
    .slice(0, MAX_SABR_EXPANSION_QUERIES)
    .map((query) => ({ query, source: "ytsearch" }));
};

const BAD_TERMS_RE =
  /\b(remix|re-?mix|live|en vivo|cover|karaoke|instrumental|extended|sped\s*up|slowed|nightcore|8d|mashup|reaction|tutorial|how\s*to|behind\s*the|interview|podcast|acapella|full\s*album|bass\s*boosted|reverb)\b/i;

// [#FIX-MIX] Términos que delatan un MIX / compilación / álbum completo
// en vez de la pista pedida. Un "1 Hour Mix" o un "Full Album" puede
// tener el título exacto de la canción en el nombre y aun así NO ser
// la pista correcta: es el bug principal del proyecto.
// [#VERSION-ORIGINAL] Terminos de VERSION ALTERNA: otra grabacion de la
// misma cancion (acustica, regrabada, tributo, "version solo" sin la
// voz invitada...). A diferencia de BAD_TERMS, penalizan AUNQUE el
// canal sea oficial: el artista puede subir su version acustica y
// sigue sin ser la pista de Spotify pedida. Solo se salvan si el
// titulo pedido ya trae el termino (el usuario pidio esa version).
const VERSION_TERMS_RE =
  /\b(versi[oó]n|version|ac[uú]stic[oa]|acoustic|re-?recorded|regrabad[oa]|tribut[eo]|unplugged|solo\s+version|versi[oó]n\s+solo|new\s+version|nueva\s+versi[oó]n)\b/i;

const MIX_TERMS_RE =
  /\b(mix|mega\s*mix|megamix|dj\s*mix|continuous\s*mix|compilation|full\s*album|(?:\d+\s*hours?|one\s*hour)|playlist|nonstop|non-stop|greatest\s*hits|best\s*of|anthology|complete\s*collection)\b/i;

// [#FASE2-M3] ¿Hay términos de mix en un texto, aunque el usuario NO
// pidiera uno? Si el título pedido ya contiene términos de mix, no se
// veta. Se usa para título y para uploader.
const hasMixTerms = (text, targetTitle = "") => {
  if (MIX_TERMS_RE.test(String(targetTitle || ""))) return false;
  return MIX_TERMS_RE.test(String(text || ""));
};

// ¿El candidato es un mix/compilación aunque el usuario NO pidió uno?
// Si el título pedido ya contiene términos de mix, no se veta.
export function isMixCandidate(candidateTitle, targetTitle = "", meta = null) {
  // [#FASE0-MIX] Con meta, el nombre del artista se quita antes de
  // juzgar: "Alu Mix - Nostalgia (Visualizer)" no es un mix, el
  // artista se apellida Mix. Un "(DJ Mix)" posterior sigue vetando.
  const text = meta
    ? stripArtistNames(candidateTitle || "", meta)
    : candidateTitle;
  return hasMixTerms(text, targetTitle);
}

// [#FASE2-A2] Cobertura del título objetivo en el candidato (0..1).
// Sin palabras significativas en el target, se devuelve 1 (nada que cubrir).
const titleCoverage = (meta, candidate) => {
  const targetWords = normalizeForMatch(meta.title)
    .split(" ")
    .filter((w) => w.length > 2);
  if (targetWords.length === 0) return 1;
  const candWords = new Set(
    strippedCandidateTitle(candidate, meta)
      .split(" ")
      .filter((w) => w.length > 2),
  );
  const hits = targetWords.filter((w) => candWords.has(w)).length;
  return hits / targetWords.length;
};

// [#FASE2-M3] Artistas invitados del título ("(feat. X)", "(ft. X)"),
// normalizados. Sirven para penalizar un candidato con otro invitado
// o sin el invitado pedido (ver scoreCandidate).
const extractFeatArtists = (title) => {
  const m = String(title || "").match(/\((?:feat|ft)\.?\s*([^)]*)\)/i);
  if (!m) return [];
  return m[1]
    .split(/[,/&+]|\band\b|\bcon\b|\bx\b/i)
    .map((a) => normalizeForMatch(a))
    .filter((a) => a.length > 2);
};

// [#FEAT-NO-PEDIDO] Invitados que el candidato anuncia y Spotify NO
// pide. Caso real 2026-12-13: "El Amor" (Spotify: solo Tito) bajo
// como "El Amor (feat. Jenni Rivera)" del canal oficial, 248 s,
// score 275: oficial + duracion exacta ganaban porque nadie
// penalizaba a la invitada extra. Es otra grabacion, no la pedida.
//
// Extraccion conservadora para no inventar invitados:
//   - "(feat./ft./featuring X)", "[feat. X]" y "feat. X" sin parentesis
//     son marcadores explicitos: siempre cuentan.
//   - "(con X)" / "(with X)" solo cuentan si X parece nombre propio
//     (>=2 palabras o una con mayuscula inicial y no descriptor):
//     "(con amor)" es una coletilla, no una invitada. Un "con" suelto
//     en el titulo ("Bailando con Amor") nunca cuenta.
//   - candidate.artist (yt-dlp) se separa en artistas; cualquiera que
//     no sea de los esperados es invitado extra. Nombres con "con"
//     pegado ("Conjunto Primavera") no se parten: el separador exige
//     palabra completa, igual que en splitArtistNames.
const GUEST_DESCRIPTOR_WORDS = new Set([
  "amor", "love", "corazon", "heart", "pasion", "sentimiento",
  "official", "oficial", "audio", "video", "letra", "lyrics",
]);
const GUEST_SUFFIX_WORDS = new Set([
  "official", "oficial", "audio", "video", "visualizer", "hd", "hq",
  "letra", "letras", "lyrics", "lyric",
]);
const splitGuestNames = (raw) =>
  String(raw || "")
    .split(/[,/&+]|\band\b|\by\b|\bcon\b|\bwith\b|\bx\b|\bvs\.?\b/i)
    .map((a) => a.trim())
    .filter(Boolean);
const cleanGuestName = (raw) =>
  normalizeForMatch(raw)
    .split(" ")
    .filter((w) => w && !GUEST_SUFFIX_WORDS.has(w))
    .join(" ");
const extractTitleGuests = (title) => {
  const text = String(title || "");
  const guests = [];
  const push = (raw, explicit) => {
    for (const part of splitGuestNames(raw)) {
      const name = cleanGuestName(part);
      if (name.length <= 2) continue;
      if (!explicit) {
        const words = name.split(" ");
        const properSingle =
          words.length === 1 &&
          /^[A-ZÁÉÍÓÚÑÜ]/.test(part) &&
          !GUEST_DESCRIPTOR_WORDS.has(name);
        if (words.length < 2 && !properSingle) continue;
        if (words.every((w) => GUEST_DESCRIPTOR_WORDS.has(w))) continue;
      }
      if (!guests.includes(name)) guests.push(name);
    }
  };
  for (const m of text.matchAll(
    /[([]\s*(feat|ft|featuring|with|con)\.?\s+([^)\]]+)[)\]]/gi,
  )) {
    push(m[2], /^(feat|ft|featuring)$/i.test(m[1]));
  }
  // "feat. X" sin parentesis, hasta el siguiente parentesis o el fin.
  for (const m of text.matchAll(
    /\b(?:feat|ft|featuring)\.?\s+([^\-–—()[\]]+?)(?=\s*(?:\(|\[|$))/gi,
  )) {
    push(m[1], true);
  }
  return guests;
};
const expectedArtistNames = (meta) => {
  const out = [...artistNameVariants(meta)];
  for (const f of extractFeatArtists(meta?.title)) {
    if (!out.includes(f)) out.push(f);
    // Alias corto del invitado pedido, misma regla que el principal.
    const deIdx = f.indexOf(" de ");
    if (deIdx > 0) {
      const short = f.slice(0, deIdx).trim();
      if (short.split(" ").length >= 2 && !out.includes(short))
        out.push(short);
    }
  }
  return out;
};
const guestMatchesExpected = (guest, expected) =>
  expected.some((e) => {
    if (guest === e) return true;
    if (guest.length > 3 && e.includes(guest)) return true;
    if (e.length > 3 && guest.includes(e)) return true;
    const guestWords = new Set(guest.split(" "));
    const expectedWords = new Set(e.split(" "));
    return (
      [...guestWords].every((w) => expectedWords.has(w)) ||
      [...expectedWords].every((w) => guestWords.has(w))
    );
  });
export const unexpectedFeatArtists = (candidate, meta) => {
  const expected = expectedArtistNames(meta || {});
  const guests = extractTitleGuests(candidate?.title);
  if (candidate?.artist) {
    for (const part of splitGuestNames(candidate.artist)) {
      const name = cleanGuestName(part);
      if (name.length > 2 && !guests.includes(name)) guests.push(name);
    }
  }
  return guests.filter((g) => !guestMatchesExpected(g, expected));
};

// [#FASE2-M3] Quita los nombres de los artistas de un texto (p. ej.
// el uploader "Uzielito Mix Tv" contiene "mix" porque el artista se
// llama así: no es un canal de mixes). Sin esto, el chequeo de
// BAD/MIX contra el uploader vetaría al propio artista.
const stripArtistNames = (text, meta) => {
  let out = ` ${normalizeForMatch(text)} `;
  // Nombre completo primero, alias despues (artistNameVariants):
  // quitar "banda ms" antes que el nombre largo dejaria resto suelto.
  for (const a of artistNameVariants(meta)) {
    out = out.split(a).join(" ");
  }
  return out.replace(/\s+/g, " ").trim();
};

// [#FASE0-ALIAS] Titulo candidato sin artista ni coletillas de video
// ("letra", "official audio"...): "BANDA MS - A LO MEJOR (LETRA)" se
// compara como "a lo mejor" contra el titulo pedido. Las
// penalizaciones se siguen juzgando sobre el titulo crudo.
const VIDEO_SUFFIX_WORDS = new Set([
  "letra", "letras", "lyrics", "lyric", "official", "oficial",
  "audio", "video", "visualizer", "hd", "hq",
]);
const strippedCandidateTitle = (candidate, meta) =>
  stripArtistNames(candidate.title || "", meta)
    .split(" ")
    .filter((w) => w && !VIDEO_SUFFIX_WORDS.has(w))
    .join(" ");
// [#FIX-PROBE-OTRA-CANCION] Palabras significativas del titulo
// candidato que NO son la cancion pedida. Caso real 2026-12-13:
// buscando "El Amor", "Llueve El Amor" (otra cancion del mismo
// artista oficial) contenia el titulo pedido, paso cobertura y
// artista, entro al probe y gano. Contener el titulo no basta:
// una palabra significativa extra fuera de colectillas conocidas,
// artista, album o invitado anunciado es otra cancion ("Llueve
// El Amor", "El Amor De Su Vida" no son "El Amor").
// Las colectillas de version (acustica, remix, cover...) se dejan
// pasar aqui porque ya penalizan en scoreCandidate; "en vivo/live"
// solo pasa si el titulo pedido lo trae (palabra del target).
const TITLE_DESCRIPTOR_WORDS = new Set([
  ...VIDEO_SUFFIX_WORDS,
  "music", "musica", "topic", "vevo", "single", "ep", "album",
  "remaster", "remastered", "remasterizado", "remasterizada",
  "feat", "ft", "featuring", "with", "con",
  "version", "solo", "acustica", "acustico", "acoustic",
  "regrabada", "regrabado", "tributo", "tribute", "unplugged",
  "remix", "cover", "karaoke", "instrumental", "extended",
  "sped", "slowed", "nightcore", "mashup", "acapella", "reverb",
]);
export const extraTitleWords = (candidate, meta) => {
  const targetWords = normalizeForMatch(meta?.title || "")
    .split(" ")
    .filter(Boolean);
  const allowed = new Set([...targetWords, ...TITLE_DESCRIPTOR_WORDS]);
  for (const name of expectedArtistNames(meta || {})) {
    for (const w of name.split(" ")) allowed.add(w);
    // Handle pegado del artista ("@TennesseeBeats").
    allowed.add(name.replace(/\s+/g, ""));
  }
  for (const w of normalizeForMatch(meta?.album || "").split(" "))
    if (w) allowed.add(w);
  // Invitado anunciado en el titulo: si no es pedido ya penaliza
  // -180 (feat no pedido); no contar sus palabras dos veces aqui.
  for (const guest of extractTitleGuests(candidate?.title))
    for (const w of guest.split(" ")) allowed.add(w);
  const extra = [];
  for (const w of strippedCandidateTitle(candidate || {}, meta || {}).split(" ")) {
    if (!w || w.length <= 2 || /^\d+$/.test(w) || allowed.has(w)) continue;
    // Typo oficial de una palabra larga del target no es otra cancion.
    const typoOfTarget = targetWords.some(
      (t) =>
        t.length >= 6 &&
        w.length >= 5 &&
        editDistanceAtMost(w, t, t.length >= 10 ? 2 : 1),
    );
    if (typoOfTarget) continue;
    if (!extra.includes(w)) extra.push(w);
  }
  return extra;
};

const TOPIC_RE = /\s*-\s*Topic$/i;

function wordSimilarity(a, b) {
  const wa = new Set(a.split(" ").filter(Boolean));
  const wb = new Set(b.split(" ").filter(Boolean));
  if (wa.size === 0 || wb.size === 0) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / Math.max(wa.size, wb.size);
}

// [#FIX-MIX] Scoring exportado (función pura) para poder testearlo
// sin instanciar la clase. La versión anterior era método privado.
// [#FIX2-AUTHORITY] Términos que delatan un vídeo de LETRAS (re-upload)
// en vez del audio oficial. Solo se penalizan cuando el uploader NO es
// oficial: el canal del artista puede publicar su propio lyric video y
// ese audio sí es el correcto.
const LYRICS_TERMS_RE = /\b(letra|letras|lyrics|lyric)\b/i;

// [#FIX2-AUTHORITY] Autoridad del uploader (0-3). El canal oficial del
// artista debe ganar a un re-upload aunque el título coincida un poco
// menos: antes un "(Letra)" de GOD LYRICS (135) ganaba al audio oficial
// de Shakira (120) porque título+duración pesaban más que el canal.
//   3 = canal propio del artista ("Shakira", "KevinRoldanOfficial")
//   2 = Topic o Vevo DEL artista ("Shakira - Topic", "ShakiraVEVO")
//   1 = el nombre del artista aparece en el canal (canal conjunto, sello)
//   0 = tercero sin relación (re-upload, canal de letras)
export function uploaderAuthority(candidate, meta) {
  const rawUploader = String(candidate.uploader || "");
  if (!rawUploader) return 0;
  const artistNames = artistNameVariants(meta);
  if (artistNames.length === 0) return 0;
  const uploader = normalizeForMatch(rawUploader);
  const squashed = uploader.replace(/\s+/g, "");
  const artistSquashed = artistNames.map((a) => a.replace(/\s+/g, ""));

  // Topic / Vevo: solo cuentan si son DEL artista. Un "Boy Boy - Topic"
  // no es Big Boy, y un "EVRgreenhitsVEVO" no es Don Omar.
  if (TOPIC_RE.test(rawUploader) || /vevo/i.test(rawUploader)) {
    const base = uploader
      .replace(/\s*-\s*topic$/i, "")
      .replace(/vevo$/i, "")
      .trim();
    const baseSquashed = base.replace(/\s+/g, "");
    const matchesArtist =
      artistSquashed.some(
        (a) =>
          baseSquashed === a ||
          baseSquashed.includes(a) ||
          a.includes(baseSquashed),
      ) ||
      artistNames.some((a) => {
        const words = a.split(" ").filter((w) => w.length > 2);
        const hits = words.filter((w) => base.includes(w));
        return hits.length >= 2 && hits.some((w) => w.length >= 4);
      });
    return matchesArtist ? 2 : 0;
  }

  // Canal propio: nombre exacto o con sufijo conocido (Official, TV...).
  // El sufijo debe ser corto y conocido: "ShakiraFans" NO es Shakira.
  const KNOWN_CHANNEL_SUFFIX_RE =
    /^(official|oficial|tv|music|channel|canal|videos|live|enespanol|espanol|latino|latina)?$/i;
  if (
    artistSquashed.some((a) => {
      if (squashed === a) return true;
      if (!squashed.startsWith(a)) return false;
      const rest = squashed.slice(a.length);
      return rest.length <= 10 && KNOWN_CHANNEL_SUFFIX_RE.test(rest);
    })
  )
    return 3;

  if (artistSquashed.some((a) => squashed.includes(a))) return 1;
  return 0;
}

// [#FIX2-POOL] Elige el mejor candidato ACEPTABLE de una lista ya
// puntuada (ordenada por score desc). Devuelve { candidate, score,
// authority } o null si ninguno pasa las reglas. Función pura para
// poder testear la selección sin instanciar la clase ni tocar la red.
export function selectBestCandidate(scored, meta, authorityFn = uploaderAuthority) {
  const acceptableAll = (scored || [])
    .filter(({ candidate, score }) =>
      isAcceptableCandidate(candidate, meta, score, authorityFn),
    )
    .sort((a, b) => compareRankedCandidates(a, b, meta, authorityFn));
  // [#FEAT-NO-PEDIDO] Sin invitado extra primero (orden de score
  // dentro de cada nivel); con invitado extra solo como ultimo
  // recurso si los demas fallan o no existen.
  const acceptable = [
    ...acceptableAll.filter(
      ({ candidate }) => unexpectedFeatArtists(candidate, meta).length === 0,
    ),
    ...acceptableAll.filter(
      ({ candidate }) => unexpectedFeatArtists(candidate, meta).length > 0,
    ),
  ];
  // [#FEAT-NO-PEDIDO] Dos niveles: cualquier version aceptable SIN
  // invitado extra gana a una con invitado no pedido, aunque esta
  // sea oficial y de duracion exacta. La de invitado extra solo se
  // elige si es la unica opcion aceptable (mejor eso que nada; el
  // log lo avisa al elegirla).
  const best =
    acceptable.find(
      ({ candidate }) => unexpectedFeatArtists(candidate, meta).length === 0,
    ) || acceptable[0];
  if (!best) return null;
  return { ...best, authority: authorityFn(best.candidate, meta) };
}

// [#WARP-EARLY-STOP] Candidato suficiente para no seguir gastando
// queries (topic/audio/plain) contra una IP ya marcada: versión
// limpia, duración casi exacta y score alto. La calidad real la
// confirma el probe después; si sale pobre (<112 kbps) y no es
// Topic/oficial, la búsqueda se reanuda (ver searchAndDownload).
export const isSufficientSearchCandidate = (best, meta) => {
  if (!best?.candidate || best.score < 160) return false;
  const c = best.candidate;
  if (!meta?.duration || !c.duration) return false;
  if (Math.abs(c.duration - meta.duration) > 2) return false;
  if (unexpectedFeatArtists(c, meta).length > 0) return false;
  if (extraTitleWords(c, meta).length > 0) return false;
  if (isMusicVideoCandidate(c, meta)) return false;
  if (VERSION_TERMS_RE.test(c.title || "") && !VERSION_TERMS_RE.test(meta.title || "")) return false;
  return true;
};

// [#VERSION-ORIGINAL] Desempate entre candidatos casi iguales: a
// score parecido gana la fuente mas oficial (Topic/canal propio) y
// luego la duracion mas exacta. Antes el orden de busqueda decidia
// empates, y un re-upload exacto podia quedar delante del Topic.
export const compareScoredCandidates = (a, b, meta, authorityFn = uploaderAuthority) => {
  if (b.score !== a.score) return b.score - a.score;
  const authDiff =
    authorityFn(b.candidate, meta) -
    authorityFn(a.candidate, meta);
  if (authDiff !== 0) return authDiff;
  // [#CALIDAD-AUDIO] A igual score y autoridad, mayor bitrate real.
  const abrOf = (c) =>
    typeof c.abr === "number" && Number.isFinite(c.abr) ? c.abr : -1;
  const abrDiff = abrOf(b.candidate) - abrOf(a.candidate);
  if (abrDiff !== 0) return abrDiff;
  const diffOf = (c) =>
    meta?.duration && c.duration
      ? Math.abs(c.duration - meta.duration)
      : Number.POSITIVE_INFINITY;
  return diffOf(a.candidate) - diffOf(b.candidate);
};

// [#MEJORAS-26] Nivel de versión para la reputación: 0 = versión
// limpia (sin invitado extra, sin palabras de otra canción, sin
// término de versión alterna no pedido); 1 = aceptable pero con
// alguna de esas marcas. La reputación solo ordena DENTRO del nivel:
// jamás hace ganar un dúo/remix contra la versión correcta, por
// perfecto que sea su historial (regla El Amor).
const REPUTATION_VERSION_MARKERS_RE =
  /\b(remix|live|en vivo|sped up|slowed|instrumental|karaoke|cover)\b/i;
export const versionTierOf = (candidate, meta) =>
  unexpectedFeatArtists(candidate, meta).length === 0 &&
  extraTitleWords(candidate, meta).length === 0 &&
  !(
    (VERSION_TERMS_RE.test(candidate?.title || "") ||
      REPUTATION_VERSION_MARKERS_RE.test(candidate?.title || "")) &&
    !VERSION_TERMS_RE.test(meta?.title || "") &&
    !REPUTATION_VERSION_MARKERS_RE.test(meta?.title || "")
  )
    ? 0
    : 1;

// [#MEJORAS-26] Ranking final: nivel de versión, luego score base +
// ajuste de reputación acotado (rankingScore), luego el desempate de
// siempre. El score base sigue decidiendo aceptabilidad y umbral:
// la reputación no rescata vetados ni supera el umbral por sí sola.
export const compareRankedCandidates = (a, b, meta, authorityFn = uploaderAuthority) => {
  // Sin reputación anotada (apagada): orden de siempre, exacto.
  if (
    typeof a.reputationAdjustment !== "number" &&
    typeof b.reputationAdjustment !== "number"
  )
    return compareScoredCandidates(a, b, meta, authorityFn);
  const tierDiff =
    versionTierOf(a.candidate, meta) - versionTierOf(b.candidate, meta);
  if (tierDiff !== 0) return tierDiff;
  const rankOf = (e) =>
    typeof e.rankingScore === "number" ? e.rankingScore : e.score;
  if (rankOf(b) !== rankOf(a)) return rankOf(b) - rankOf(a);
  return compareScoredCandidates(a, b, meta, authorityFn);
};

// [#MEJORAS-26] Anota cada candidato con su ajuste de reputación y
// ordena por ranking. Sin reputación (apagada) devuelve el orden de
// siempre por score: comportamiento actual exacto.
export const annotateReputation = (scored, meta, reputation) => {
  const entries = (scored || []).map((entry) => {
    if (!reputation) return entry;
    const info = reputation.describe(entry.candidate);
    return {
      ...entry,
      reputation: info,
      reputationAdjustment: info.adjustment,
      rankingScore: entry.score + info.adjustment,
    };
  });
  return entries.sort((a, b) => compareRankedCandidates(a, b, meta));
};

// [#FASE0-FALLBACK] Descarga con fallback entre candidatos
// aceptables, en orden de score y con limite: si el elegido falla
// (SABR-only, formato, audio invalido), se prueba el siguiente en
// vez de perder la pista. Rate-limit y abort NO prueban mas
// candidatos (mismo muro para todos / usuario cancelo). El limite
// evita quemar minutos en Termux probando todo el pool: cada intento
// ya reintenta extractores dentro de #run.
export const MAX_CANDIDATE_DOWNLOAD_ATTEMPTS = 3;
// [#MEJORAS-26/#SABR-ALTERNO] Tope de candidatos SABR predichos que
// se intentan como último recurso (cada uno solo con clientes
// alternos en #run): predicción sí, descarte absoluto no. SABR
// depende de cliente/red; «Amnesia» y «Aunque Te Duela» eran SABR
// con un cliente y bajaron con tv_embedded/default (PR #16).
export const MAX_SABR_PREDICTED_DOWNLOADS = 2;
export const downloadWithCandidateFallback = async (
  scored,
  meta,
  downloadOne,
  {
    limit = MAX_CANDIDATE_DOWNLOAD_ATTEMPTS,
    onFailure = null,
    onSuccess = null,
    onDeferred = null,
    authorityFn = uploaderAuthority,
  } = {},
) => {
  const acceptableAll = (scored || [])
    .filter(({ candidate, score }) =>
      isAcceptableCandidate(candidate, meta, score, authorityFn),
    )
    .sort((a, b) => compareRankedCandidates(a, b, meta, authorityFn));
  // [#MEJORAS-26] Predicción pre-descarga: el SABR de probe se
  // degrada al final de la cola. No gasta intento normal si un
  // descargable funciona; si ninguno funciona, se intenta como
  // último recurso con el camino alterno acotado antes de fallar
  // o ampliar el pool. Solo un fallo real tras alternos cuenta
  // como SABR (sabrFailure/reputación); la predicción sola no.
  const downloadable = acceptableAll.filter(
    ({ candidate }) => !candidate.sabrOnly,
  );
  const predictedSabr = acceptableAll.filter(
    ({ candidate }) => candidate.sabrOnly,
  );
  let attempts = 0;
  let sabrFailure = null;
  let lastError = null;
  const triedIds = [];
  const deferredIds = () =>
    predictedSabr
      .map(({ candidate }) => candidate.id)
      .filter((id) => !triedIds.includes(id));
  const tryEntry = async (entry) => {
    attempts++;
    triedIds.push(entry.candidate.id);
    try {
      const result = await downloadOne(entry, attempts);
      onSuccess?.(entry, result, attempts);
      return {
        result,
        entry,
        attempts,
        sabrFailure,
        triedIds,
        skippedIds: deferredIds(),
      };
    } catch (err) {
      // [#MEJORAS-17] El techo por pista tampoco prueba el siguiente
      // candidato: como un abort o un rate-limit, es una orden de
      // parar, no un fallo de ese vídeo.
      if (
        err?.rateLimited ||
        isYoutubeBotCheckFailure(err) ||
        err?.name === "AbortError" ||
        err?.code === "TRACK_SEARCH_TIMEOUT"
      )
        throw err;
      lastError = err;
      if (err?.sabrOnly) sabrFailure = err;
      onFailure?.(entry, err, attempts);
      return null;
    }
  };
  for (const entry of downloadable) {
    if (attempts >= limit) break;
    const outcome = await tryEntry(entry);
    if (outcome) {
      for (const deferred of predictedSabr)
        onDeferred?.(deferred, "sabr-probe-deferred");
      return outcome;
    }
  }
  // Último recurso acotado: aunque el límite normal se haya
  // agotado con descargables fallidos, el SABR predicho merece su
  // intento alterno (es el rescate probado de PR #16).
  let predictedAttempts = 0;
  for (const entry of predictedSabr) {
    if (predictedAttempts >= MAX_SABR_PREDICTED_DOWNLOADS) break;
    predictedAttempts++;
    const outcome = await tryEntry(entry);
    if (outcome) return outcome;
  }
  for (const deferred of predictedSabr.filter(
    ({ candidate }) => !triedIds.includes(candidate.id),
  ))
    onDeferred?.(deferred, "sabr-probe-deferred");
  return {
    result: null,
    entry: null,
    attempts,
    sabrFailure,
    lastError,
    triedIds,
    skippedIds: deferredIds(),
  };
};

// [#FIX2-RATELIMIT] ¿Este error es un rate-limit de YouTube? Si lo es,
// reintentar de inmediato solo quema intentos: hay que esperar y, si
// persiste, abandonar la pista en este run (el próximo run la retoma
// con el caché de búsqueda).
export function isRateLimitError(message) {
  return /rate-limited|too many requests|http error 429/i.test(
    String(message || ""),
  );
}

// [#FASE7-SABR] ¿Este error es un vídeo SABR-only de YouTube? El vídeo
// existe y el candidato es el correcto, pero YouTube no entrega formatos
// de audio descargables ("Only images are available") o falla el
// challenge de firma (nsig). No es un problema de scoring ni de red:
// reintentarlo con los mismos clientes no ayuda; toca yt-dlp nightly
// o esperar a que YouTube rote el challenge. Detector deliberadamente
// estrecho: solo los textos observados / bien conocidos de yt-dlp.
export function isSabrOnlyError(message) {
  return /only images are available|nsig extraction failed/i.test(
    String(message || ""),
  );
}

// Espera `ms` milisegundos, o hasta que la señal de cancelación se dispare.
async function sleepWithSignal(ms, signal) {
  if (!ms) return;
  if (signal?.aborted) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }
  });
}

// [#FIX2-COOKIES] ¿Este cookies.txt es un archivo Netscape válido? El
// run lo genera desde Firefox y lo reutiliza 6 h; si quedó corrupto o
// en otro formato, yt-dlp lo rechaza ("does not look like a Netscape
// format cookies file") en algunos intentos.
export function isValidNetscapeCookiesFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content
      .split(/\r?\n/)
      .filter((l) => l.trim() && !l.trim().startsWith("#"));
    if (lines.length === 0) return false;
    return lines.every((l) => l.split("\t").length >= 7);
  } catch {
    return false;
  }
}

// [#FIX2-METADATA] Re-etiqueta un archivo con los metadatos de Spotify
// (artist/title/album/date/track + ISRC, albumartist, disco, género,
// compositor y letra embebida) usando src/utils/retag.py (mutagen).
// Borra los tags del video de YouTube (descripción, género, fecha del
// video...) y conserva la portada. Si falla (p. ej. sin mutagen),
// devuelve { ok: false } y el archivo sigue válido: nunca rompe una
// descarga por el etiquetado.
// [#FASE3-A6] retag.py re-lee el archivo tras guardar y devuelve
// "verified": si la re-lectura no coincide con lo pedido, ok:false.
export function retagAudioFile(filePath, meta, logger = null, pythonExecutable = null) {
  const artistsLabel =
    meta?.artists?.length > 0
      ? meta.artists.join(", ")
      : meta?.artist || "";
  if (!artistsLabel || !meta?.title)
    return { ok: false, reason: "sin meta de Spotify (artista/título)" };
  if (!fs.existsSync(filePath))
    return { ok: false, reason: "archivo no existe" };
  const args = [
    RETAG_SCRIPT,
    filePath,
    "--artist",
    artistsLabel,
    "--title",
    meta.title,
  ];
  if (meta.album) args.push("--album", String(meta.album));
  if (meta.date) args.push("--date", String(meta.date));
  if (meta.trackNumber) args.push("--track", String(meta.trackNumber));
  if (meta.coverUrl) args.push("--cover-url", String(meta.coverUrl));
  if (meta.isrc) args.push("--isrc", String(meta.isrc));
  if (meta.albumArtist) args.push("--album-artist", String(meta.albumArtist));
  if (meta.discNumber) args.push("--disc-number", String(meta.discNumber));
  if (meta.discTotal) args.push("--disc-total", String(meta.discTotal));
  if (meta.trackTotal) args.push("--track-total", String(meta.trackTotal));
  if (meta.genre) args.push("--genre", String(meta.genre));
  if (meta.composer) args.push("--composer", String(meta.composer));
  if (meta.artists?.length > 0)
    args.push("--artists", meta.artists.join("|"));
  if (meta.lyrics) {
    args.push("--lyrics", String(meta.lyrics));
    if (meta.lyricsSynced) args.push("--lyrics-synced");
  }
  // [#FASE1-A11] El ejecutable de Python se resuelve (config + fallback
  // python3 → python → py); si no hay ninguno, el error es claro y no
  // un "python: spawn ENOENT" por pista.
  let python;
  try {
    python =
      pythonExecutable || resolvePythonExecutable(null, { logger });
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  try {
    const result = spawnSync(python, args, {
      encoding: "utf8",
      timeout: 60_000,
    });
    if (result.error)
      return { ok: false, reason: `${python}: ${result.error.message}` };
    if (result.status !== 0) {
      const msg = (result.stderr || "")
        .trim()
        .split("\n")
        .pop()
        .slice(0, 200);
      return { ok: false, reason: msg || `exit ${result.status}` };
    }
    try {
      const parsed = JSON.parse(result.stdout);
      if (parsed.verified === false) {
        return {
          ok: false,
          reason: "re-lectura post-etiquetado no coincide con los tags pedidos",
          ...parsed,
        };
      }
      return { ok: true, ...parsed };
    } catch {
      return { ok: true };
    }
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

// [#FASE2-C1] Verificación del audio descargado con ffprobe.
// Antes, #runOnce daba por buena la descarga con solo existir el
// archivo: un truncado, un 0 bytes o un 48 kbps se re-etiquetaba y se
// renombraba como si fuera la pista correcta.
export const MIN_AUDIO_BYTES = 100 * 1024; // 100 KB: menos no es una canción
export const MIN_AUDIO_BITRATE_KBPS = 96;
export const MAX_DURATION_DIFF_S = 15;

const EXPECTED_CODECS = {
  opus: ["opus"],
  mp3: ["mp3"],
  m4a: ["aac"],
  ogg: ["vorbis", "opus"],
  flac: ["flac"],
};

// Devuelve { ok: true, codec, bitrateKbps, duration, size } o
// { ok: false, reason }. Con { ok: true, skipped: true } ffprobe no
// estaba disponible: se avisa pero no se tumba la descarga (ffmpeg,
// del que depende la extracción, trae ffprobe consigo, así que es raro).
export const verifyDownloadedAudio = (
  filePath,
  { expectedDuration = null, expectedFormat = "opus" } = {},
) => {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { ok: false, reason: "el archivo no existe" };
  }
  if (stat.size < MIN_AUDIO_BYTES) {
    return {
      ok: false,
      reason: `archivo sospechosamente chico (${stat.size} bytes < ${MIN_AUDIO_BYTES})`,
    };
  }
  let probe;
  try {
    probe = spawnSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,bit_rate",
        "-show_entries",
        "format=duration,size,bit_rate",
        "-of",
        "json",
        filePath,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
  } catch (err) {
    return {
      ok: true,
      skipped: true,
      reasonCode: FFPROBE_UNAVAILABLE,
      reason: `ffprobe no se pudo ejecutar: ${err.message}`,
    };
  }
  if (probe.error) {
    if (probe.error.code === "ENOENT") {
      return {
        ok: true,
        skipped: true,
        reasonCode: FFPROBE_UNAVAILABLE,
        reason: "ffprobe no disponible en el sistema (instala el paquete ffmpeg de Debian/Ubuntu y reinicia spo)",
      };
    }
    return { ok: false, reason: `ffprobe falló: ${probe.error.message}` };
  }
  if (probe.status !== 0) {
    const detail = (probe.stderr || "").trim().slice(0, 120);
    return {
      ok: false,
      reason: `ffprobe no pudo leer el archivo (${detail || `exit ${probe.status}`})`,
    };
  }
  let info;
  try {
    info = JSON.parse(probe.stdout);
  } catch {
    return { ok: false, reason: "ffprobe devolvió salida ilegible" };
  }
  const audioStream =
    (info.streams || []).find((s) => s.codec_type === "audio") ||
    info.streams?.[0];
  if (!audioStream?.codec_name) {
    return { ok: false, reason: "ffprobe no encontró stream de audio" };
  }
  const codec = String(audioStream.codec_name).toLowerCase();
  const allowed =
    EXPECTED_CODECS[String(expectedFormat || "opus").toLowerCase()];
  if (allowed && !allowed.includes(codec)) {
    return {
      ok: false,
      reason: `códec ${codec} != esperado (${allowed.join(" o ")}) para formato ${expectedFormat}`,
    };
  }
  const duration = parseFloat(info.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    return {
      ok: false,
      reason: "ffprobe no pudo leer la duración (archivo corrupto?)",
    };
  }
  if (
    expectedDuration &&
    Math.abs(duration - expectedDuration) > MAX_DURATION_DIFF_S
  ) {
    return {
      ok: false,
      reason: `duración ${Math.round(duration)}s difiere >${MAX_DURATION_DIFF_S}s de la esperada (${Math.round(expectedDuration)}s)`,
    };
  }
  const bitrateBps = [
    parseFloat(info.format?.bit_rate),
    parseFloat(audioStream.bit_rate),
  ].find((b) => Number.isFinite(b) && b > 0);
  const effectiveBps =
    bitrateBps ??
    (stat.size > 0 && duration > 0 ? (stat.size * 8) / duration : NaN);
  const bitrateKbps = Number.isFinite(effectiveBps)
    ? Math.round(effectiveBps / 1000)
    : null;
  if (bitrateKbps !== null && bitrateKbps < MIN_AUDIO_BITRATE_KBPS) {
    return {
      ok: false,
      reason: `bitrate ${bitrateKbps} kbps < ${MIN_AUDIO_BITRATE_KBPS} kbps`,
    };
  }
  return {
    ok: true,
    codec,
    bitrateKbps,
    duration: Math.round(duration * 100) / 100,
    size: stat.size,
  };
};

// [#FASE2-A1] Selector de formato explícito para yt-dlp. Antes solo
// había --format-sort y la calidad dependía de la suerte: sin -f,
// yt-dlp podía elegir cualquier stream. Función pura para testearla.
export const buildYtDlpFormatSelector = (format) => {
  switch (String(format || "opus").toLowerCase()) {
    case "opus":
      return "bestaudio[ext=opus]/bestaudio[acodec=opus]/bestaudio";
    case "mp3":
      return "bestaudio[ext=mp3]/bestaudio[acodec=mp3]/bestaudio";
    case "m4a":
      return "bestaudio[ext=m4a]/bestaudio[acodec=mp4a]/bestaudio";
    case "ogg":
      return "bestaudio[ext=ogg]/bestaudio[acodec=vorbis]/bestaudio";
    case "flac":
      return "bestaudio[ext=flac]/bestaudio";
    default:
      return "bestaudio/best";
  }
};

// [#FIX-IPV4] Forzar IPv4 en yt-dlp. En redes con IPv6 roto (Infinitum),
// yt-dlp se cuelga ~60 s en "Downloading web client config" y la
// búsqueda falla con 0 candidatos; con --force-ipv4 responde al
// instante. Configurable con spotify.force_ipv4 (default true): en
// redes con IPv6 sano el flag no hace falta, pero tampoco estorba.
// Funciones puras para testearlas, mismo patrón que
// buildYtDlpFormatSelector.
export const ipv4Args = (forceIpv4 = true) => {
  const off =
    forceIpv4 === false ||
    forceIpv4 === "false" ||
    forceIpv4 === 0 ||
    forceIpv4 === "0";
  return off ? [] : ["--force-ipv4"];
};

// [#YTMUSIC] yt-dlp NO tiene esquema de busqueda Music tipo
// ytsearch: el extractor real es youtube:music:search_url y acepta
// la URL de busqueda con seccion #songs. Verificado en vivo con
// yt-dlp 2026.12.12: en --flat-playlist esa busqueda solo trae
// id/titulo (duracion/canal/album/abr en NA), asi que Music va sin
// flat y con --playlist-end: cada resultado se extrae completo y
// el scoring recibe duracion, canal, album, artista y abr reales.
export const buildYtMusicSearchUrl = (query) =>
  `https://music.youtube.com/search?q=${encodeURIComponent(query)}#songs`;

export const buildSearchArgs = (
  query,
  count,
  { cookiesPath = null, forceIpv4 = true, source = "ytsearch", poTokenArgs = [], proxyUrl = "" } = {},
) => {
  const isMusic = source === "ytmusic";
  const isSoundcloud = source === "soundcloud";
  // [#RESCATE-SOUNDCLOUD] scsearchN: mismo --print y --flat-playlist
  // que ytsearch; el llamador no pasa cookies, PO token ni proxy.
  const searchUrl = isMusic
    ? buildYtMusicSearchUrl(query)
    : isSoundcloud
      ? `scsearch${count}:${query}`
      : `ytsearch${count}:${query}`;
  const args = [
    ...ipv4Args(forceIpv4),
    ...(isMusic
      ? ["--playlist-end", String(count), "--skip-download"]
      : ["--flat-playlist"]),
    "--no-warnings",
    // [#FIX-YTDLP-NCH] Se quitó "--no-call-home": yt-dlp lo marca como
    // deprecado desde 2026.10.26 (ver yt-dlp#14198) y en el futuro será
    // error. Además ensuciaba stderr y tapaba el error real.
    // [#RESCATE-SOUNDCLOUD] En SoundCloud la URL canónica del track
    // (webpage_url) es el décimo campo: %(id)s no es fiable como
    // URL (slug o id numérico según el extractor). YouTube no cambia.
    "--print",
    isSoundcloud
      ? "%(id)s|||%(title)s|||%(duration)s|||%(uploader)s|||%(abr)s|||%(acodec)s|||%(album)s|||%(artist)s|||%(channel_id)s|||%(webpage_url)s"
      : "%(id)s|||%(title)s|||%(duration)s|||%(uploader)s|||%(abr)s|||%(acodec)s|||%(album)s|||%(artist)s|||%(channel_id)s",
    searchUrl,
  ];
  if (cookiesPath) args.push("--cookies", cookiesPath);
  args.push(...youtubeProxyArgs(proxyUrl));
  args.push(...poTokenArgs);
  return args;
};

export const buildProbeArgs = (
  youtubeUrl,
  { cookiesPath = null, forceIpv4 = true, poTokenArgs = [], extractorArgs = null, proxyUrl = "" } = {},
) => {
  const args = [
    ...ipv4Args(forceIpv4),
    "--dump-json",
    "--no-download",
    "--no-playlist",
    "--no-warnings",
  ];
  if (cookiesPath) args.push("--cookies", cookiesPath);
  const clientArgs = extractorArgs ?? null;
  if (clientArgs) args.push("--extractor-args", clientArgs);
  args.push(...youtubeProxyArgs(proxyUrl));
  args.push(...poTokenArgs);
  args.push(youtubeUrl);
  return args;
};

// [#CALIDAD-AUDIO] Calidad real del stream cuando yt-dlp la expone.
// En busqueda plana (--flat-playlist) abr/acodec suelen venir NA y
// quedan null: ahi la senal de calidad es el tipo de fuente (Topic /
// official audio vs video musical, ver abajo). Cuando abr si viene
// (probeUrl, busquedas no planas, cache nuevo), pesa de verdad pero
// sin voltear la version: el maximo (~+28) queda muy por debajo de
// feat no pedido (-180) y version alterna (-70). Calidad desempata
// entre versiones correctas y castiga fuentes pobres.
export const candidateQualityScore = (candidate) => {
  let score = 0;
  const abr =
    typeof candidate?.abr === "number" && Number.isFinite(candidate.abr)
      ? candidate.abr
      : null;
  if (abr !== null) {
    if (abr >= 192) score += 20;
    else if (abr >= 160) score += 15;
    else if (abr >= 128) score += 8;
    else if (abr < 64) score -= 50;
    else if (abr < 96) score -= 30;
  }
  const acodec = String(candidate?.acodec || "").toLowerCase();
  if (acodec.startsWith("opus")) score += 8;
  else if (acodec.startsWith("mp4a") || acodec === "aac") score += 3;
  else if (acodec.startsWith("vorbis")) score += 3;
  return score;
};

// [#CALIDAD-AUDIO] Video musical vs audio: el audio de un video
// oficial suele venir mas comprimido y con intro/outro distinto que
// el audio del album (Topic / official audio). Solo cuenta si el
// titulo pedido no es en si un video.
const MUSIC_VIDEO_RE =
  /\b(official video|video oficial|music video|video musical|official music video)\b/i;
const OFFICIAL_AUDIO_RE =
  /\b(official audio|audio oficial|official lyric video|audio)\b/i;
export const isMusicVideoCandidate = (candidate, meta) =>
  MUSIC_VIDEO_RE.test(candidate?.title || "") &&
  !MUSIC_VIDEO_RE.test(meta?.title || "");
export const isOfficialAudioCandidate = (candidate) =>
  OFFICIAL_AUDIO_RE.test(candidate?.title || "") &&
  !MUSIC_VIDEO_RE.test(candidate?.title || "");

// [#CALIDAD-AUDIO] Calidad visible en log: "160 kbps opus" o null si
// yt-dlp no la expuso (busqueda plana). Sin inventar numeros.
export const formatCandidateQuality = (candidate) => {
  const parts = [];
  if (
    typeof candidate?.abr === "number" &&
    Number.isFinite(candidate.abr) &&
    candidate.abr > 0
  )
    parts.push(`${Math.round(candidate.abr)} kbps`);
  if (candidate?.acodec) parts.push(String(candidate.acodec));
  return parts.length ? parts.join(" ") : null;
};

// [#PROBE-CALIDAD] Mejor formato de AUDIO real de un --dump-json:
// solo audio (vcodec none/ausente), mayor abr (o tbr si no hay abr).
// La busqueda plana no expone calidad; el probe si. Pura, testeable.
export const pickBestAudioFormat = (formats) => {
  const audio = (Array.isArray(formats) ? formats : []).filter((f) => {
    const vcodec = String(f?.vcodec || "none").toLowerCase();
    const acodec = String(f?.acodec || "").toLowerCase();
    return (vcodec === "none" || vcodec === "") && acodec && acodec !== "none";
  });
  if (audio.length === 0) return null;
  const abrOf = (f) =>
    typeof f.abr === "number" && f.abr > 0
      ? f.abr
      : typeof f.tbr === "number" && f.tbr > 0
        ? f.tbr
        : 0;
  const best = [...audio].sort((a, b) => abrOf(b) - abrOf(a))[0];
  return {
    abr: abrOf(best) || null,
    acodec: best.acodec ?? null,
    ext: best.ext ?? null,
    formatId: best.format_id ?? null,
  };
};

// [#PROBE-CALIDAD] Fusiona el probe en el candidato: calidad medida
// y metadata que la busqueda plana no trae (album/artist/descripcion
// "Provided to YouTube by"). No pisa titulo/uploader/duracion de la
// busqueda salvo que falten.
export const mergeProbeIntoCandidate = (candidate, probe) => {
  if (!probe) return candidate;
  return {
    ...candidate,
    abr: probe.abr ?? candidate.abr ?? null,
    acodec: probe.acodec ?? candidate.acodec ?? null,
    album: candidate.album || probe.album || null,
    artist: candidate.artist || probe.artist || null,
    description: candidate.description || probe.description || null,
    duration: candidate.duration || probe.duration || null,
    // [#SABR-ALTERNO] Marca SABR detectada en probe, antes de bajar.
    sabrOnly: probe.sabrOnly === true,
    // [#MEJORAS-26] Identidad estable del canal para reputación.
    channel_id: candidate.channel_id || probe.channel_id || null,
    probed: true,
  };
};

// [#TOPIC-EXACTO] Caso Las Manos Quietas (2026-12-25): Spotify
// Carlos Pérez, álbum Soltero, 223 s; YouTube trajo Topic de otro
// nombre con título/versión exactos y 223 s. Topic + exactitud no
// basta para relajar artista: puede ser otra grabación. Solo se
// sondea ese casi-match y se acepta si la metadata del probe
// confirma artista esperado, o álbum esperado con descripción de
// sello ("Provided to YouTube by")/artista. Sin confirmación sigue
// "el artista no coincide", explicado y sin descargar otra versión.
export const isTopicExactCandidate = (candidate, meta) =>
  TOPIC_RE.test(candidate?.uploader || "") &&
  normalizeForMatch(candidate?.title || "") ===
    normalizeForMatch(meta?.title || "") &&
  Boolean(meta?.duration && candidate?.duration) &&
  Math.abs(candidate.duration - meta.duration) <= 2 &&
  extraTitleWords(candidate, meta).length === 0 &&
  unexpectedFeatArtists(candidate, meta).length === 0;
export const topicExactArtistEvidence = (candidate, meta) => {
  if (!isTopicExactCandidate(candidate, meta)) return false;
  if (candidate.artistMismatchVerified === true) return true;
  const artists = expectedArtistNames(meta || {});
  const candArtist = normalizeForMatch(candidate.artist || "");
  if (candArtist && artists.some((a) => candArtist.includes(a))) return true;
  const wantAlbum = normalizeForMatch(meta?.album || "");
  const candAlbum = normalizeForMatch(candidate.album || "");
  const description = normalizeForMatch(candidate.description || "");
  const albumOk =
    wantAlbum &&
    (candAlbum === wantAlbum || description.includes(wantAlbum));
  const artistInDescription = artists.some((a) => description.includes(a));
  return Boolean(
    albumOk &&
      (artistInDescription ||
        /provided to youtube by/i.test(candidate.description || "")),
  );
};

// [#PROBE-CALIDAD] Re-puntua con calidad medida. Solo se sondean
// versiones correctas (aceptables, sin invitado extra, sin version
// alterna): un duo con mejor abr sigue perdiendo por el -180.
export const MAX_PROBE_CANDIDATES = 4;
export const probeTopCandidates = async (
  scored,
  meta,
  probeOne,
  { limit = MAX_PROBE_CANDIDATES, concurrency = 2, onProbe = null } = {},
) => {
  const eligible = (scored || []).filter(
    ({ candidate, score }) =>
      (isAcceptableCandidate(candidate, meta, score) ||
        isTopicExactCandidate(candidate, meta)) &&
      extraTitleWords(candidate, meta).length === 0 &&
      unexpectedFeatArtists(candidate, meta).length === 0 &&
      !(
        VERSION_TERMS_RE.test(candidate.title || "") &&
        !VERSION_TERMS_RE.test(meta?.title || "")
      ),
  );
  // El casi-match Topic exacto va primero: sin probe no puede
  // aceptarse, y no debe quedar fuera por el tope de calidad.
  const targets = [
    ...eligible.filter(({ candidate }) => isTopicExactCandidate(candidate, meta)),
    ...eligible.filter(({ candidate }) => !isTopicExactCandidate(candidate, meta)),
  ].slice(0, limit);
  // [#SABR-ALTERNO] Antes con 1 solo objetivo se saltaba el probe;
  // ahora se sondea igual: detectar SABR antes de descargar evita
  // quemar la descarga y permite ampliar pool.
  if (targets.length === 0)
    return { scored, probed: [], skipped: true };
  const probes = new Map();
  let index = 0;
  const worker = async () => {
    while (index < targets.length) {
      const entry = targets[index++];
      let probe = null;
      try {
        probe = await probeOne(entry.candidate);
      } catch (err) {
        // Bot-check de probe no es "sin calidad": abrir circuito y
        // parar la pista, sin elegir/descargar después.
        if (isYoutubeBotCheckFailure(err)) throw err;
        probe = null;
      }
      probes.set(entry.candidate.id, probe);
      onProbe?.(entry, probe);
      // Serial (proxy): un probe bueno basta; no gastar más probes.
      if (concurrency === 1 && probe && typeof probe.abr === "number" && probe.abr >= 112 && isSufficientSearchCandidate(entry, meta)) break;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, worker),
  );
  // [#FIX-PROBE-OTRA-CANCION] Solo cambia el componente de calidad:
  // score plano + delta(calidad medida - calidad plana). Re-puntuar
  // el candidato fusionado completo re-sumaba bonus que la busqueda
  // plana no traia (album +35, artista +20, provided-to +35) y
  // "Llueve El Amor" salto 175 -> 246 (+71) con calidad de solo
  // +16. La metadata del probe viaja en el candidato, pero no
  // re-puntua; quien no se sondeo conserva su score plano exacto.
  const reranked = (scored || [])
    .map((entry) => {
      const { candidate, score } = entry;
      const probe = probes.get(candidate.id);
      if (!probe) return entry;
      const merged = mergeProbeIntoCandidate(candidate, probe);
      if (topicExactArtistEvidence(merged, meta))
        merged.artistMismatchVerified = true;
      const qualityDelta =
        candidateQualityScore(merged) - candidateQualityScore(candidate);
      const newScore = score + qualityDelta;
      return {
        ...entry,
        candidate: merged,
        score: newScore,
        // [#MEJORAS-26] El ajuste de reputación viaja con el
        // candidato; el ranking se recalcula sobre el score nuevo.
        ...(typeof entry.reputationAdjustment === "number"
          ? { rankingScore: newScore + entry.reputationAdjustment }
          : {}),
      };
    })
    .sort((a, b) => compareRankedCandidates(a, b, meta));
  return {
    scored: reranked,
    probed: targets.map(({ candidate }) => ({
      candidate,
      probe: probes.get(candidate.id) ?? null,
    })),
    skipped: false,
  };
};

// [#RESCATE-SOUNDCLOUD] authorityFn opcional: la ruta YouTube usa
// uploaderAuthority (default, conducta actual exacta); SoundCloud
// inyecta soundcloudAuthority (nombre de usuario, no canal). Sin
// ese parámetro, nada cambia para YouTube.
export function scoreCandidate(candidate, meta, authorityFn = uploaderAuthority) {
  let score = 0;
  const normTitle = normalizeForMatch(meta.title);
  const candTitle = normalizeForMatch(candidate.title);
  const candUploader = normalizeForMatch(candidate.uploader || "");

  // [#FIX-SCORE-DURATION] Tolerancia ESTRICTA. Antes el tramo diff>30s
  // castigaba con -60 como máximo y era recuperable con buen match de
  // título: un mix de 1 hora contra una pista de 3 min (diff 3420s)
  // solo perdía -50 y podía ganar por título. Ahora diff>60s ya es
  // -80 y la duración pesa de verdad: la pista correcta dura lo mismo
  // que dice Spotify (±15 s de intro/outro como mucho).
  if (meta.duration && candidate.duration) {
    const diff = Math.abs(candidate.duration - meta.duration);
    if (diff <= 2) score += 100;
    else if (diff <= 5) score += 60;
    else if (diff <= 10) score += 20;
    else if (diff <= 15) score += 0;
    else if (diff <= 30) score -= 40;
    else if (diff <= 60) score -= 60;
    else score -= 80;
  }

  // [#CALIDAD-AUDIO] Calidad del stream (abr/acodec) + tipo de
  // fuente. Caso real 2026-12-13: "El Amor" bajo del video oficial
  // [El Patron] 253 s y sono pobre; el audio del album (Topic /
  // official audio) debe ganarle a un video musical comparable.
  score += candidateQualityScore(candidate);
  if (isMusicVideoCandidate(candidate, meta)) score -= 35;
  else if (isOfficialAudioCandidate(candidate)) score += 20;
  // Album nombrado en el titulo ("El Amor [El Patron]"): origen del
  // album aunque yt-dlp no traiga el campo album en busqueda plana.
  if (
    meta.album &&
    normalizeForMatch(candidate.title).includes(normalizeForMatch(meta.album))
  )
    score += 15;

  // [#FIX-SCORE] Similaridad palabra-a-palabra (Jaccard) en AMBOS sentidos.
  const cleanCandTitle = strippedCandidateTitle(candidate, meta);
  score += wordSimilarity(normTitle, candTitle) * 40;
  score += wordSimilarity(candTitle, normTitle) * 20;
  // [#FASE0-TYPO] Typo oficial con duracion clavada: no perder el
  // candidato correcto por una letra de mas en el titulo de YouTube.
  if (
    meta.duration &&
    candidate.duration &&
    Math.abs(candidate.duration - meta.duration) <= 5 &&
    titleTypoMatch(meta, candidate)
  )
    score += 40;

  // [#FIX-SCORE-COVERAGE] Bonus por cobertura COMPLETA del título
  // objetivo. El Jaccard divide por max(|A|,|B|), así que un candidato
  // con el título completo + extras ("(Letra/Lyrics)", "(Official
  // Video)", "(feat. X)") quedaba artificialmente penalizado. Este
  // bonus premia cuando TODAS las palabras significativas del target
  // están presentes en el candidato, sin importar extras.
  //
  // Reglas:
  //   - coverage === 1  y >=2 palabras: +40 (match perfecto del título)
  //   - coverage >= 0.75 y >=3 palabras: +20 (match parcial fuerte)
  //   - títulos de 1 palabra quedan fuera (riesgo de falso positivo),
  //     pero el Jaccard ya los cubre bien.
  const targetWords = normTitle.split(" ").filter((w) => w.length > 2);
  if (targetWords.length >= 2) {
    const candWordsSet = new Set(
      cleanCandTitle.split(" ").filter((w) => w.length > 2),
    );
    const hits = targetWords.filter((w) => candWordsSet.has(w)).length;
    const coverage = hits / targetWords.length;
    if (coverage === 1) score += 40;
    else if (coverage >= 0.75 && targetWords.length >= 3) score += 20;
  }

  // [#FIX-SCORE] Artista: comprobar AMBOS sentidos, con cada artista
  // por separado (ver splitArtistNames). El bonus se da una vez por
  // dirección, no por artista, para no inflar temas multi-artista.
  const artistNames = artistNameVariants(meta);
  if (artistNames.length > 0) {
    if (artistNames.some((a) => candTitle.includes(a))) score += 20;
    if (artistNames.some((a) => candUploader.includes(a))) score += 15;
    if (
      artistNames.some(
        (a) => a.includes(candUploader) && candUploader.length > 3,
      )
    )
      score += 10;
  }

  // [#FIX2-AUTHORITY] Bonus por autoridad del uploader. El canal propio
  // del artista (+90) y su Topic/Vevo (+40/+25) pesan más que un buen
  // título de un re-upload. Un canal que contiene el nombre del artista
  // (+25) sigue por encima de un tercero sin relación.
  const authority = authorityFn(candidate, meta);
  if (authority === 3) score += 90;
  else if (authority === 2) {
    // [#VERSION-ORIGINAL] Topic es el audio del album subido por el
    // sello ("Provided to YouTube by"): la grabacion original, no un
    // video ni una regrabacion. Pesa casi como el canal propio.
    if (TOPIC_RE.test(candidate.uploader || "")) score += 75;
    else score += 25; // Vevo del artista
  } else if (authority === 1) score += 25;

  // [#FASE2-M3] Invitado distinto o ausente: el "(feat. X)" del target
  // se borra en normalizeForMatch, así que una versión con otro
  // invitado era indistinguible de la original. Si el target pide un
  // feat y el candidato no lo trae ni en título ni en uploader, -30.
  const featArtists = extractFeatArtists(meta.title);
  if (featArtists.length > 0) {
    // OJO: normalizeForMatch borra el "(feat...)" del título, así que
    // el feat pedido NO puede buscarse en candTitle: hay que extraer
    // los feats del título CRUDO del candidato. El uploader sí se
    // busca normalizado (p. ej. uploader "Shakira, Maluma").
    const candFeats = extractFeatArtists(candidate.title);
    const candHaystack = `${candTitle} ${candUploader}`;
    const featFound = featArtists.some(
      (f) => candFeats.includes(f) || candHaystack.includes(f),
    );
    if (!featFound) score -= 30;
  }

  // [#FEAT-NO-PEDIDO] Invitado que Spotify no pide: otra grabacion
  // (duo en vez de solo, o invitado distinto al pedido). -180 para
  // que pierda contra la version solo aunque sea oficial y de
  // duracion exacta (caso El Amor: 275 -> 95, bajo el oficial solo
  // de 112). No es rechazo duro: si es el unico candidato aceptable
  // sigue pasando el umbral y se descarga, con aviso en el log.
  if (unexpectedFeatArtists(candidate, meta).length > 0) score -= 180;

  // [#VERSION-ORIGINAL] Album esperado y sello de origen: si el
  // candidato declara el mismo album de Spotify, o su descripcion
  // dice "Provided to YouTube by" (subida del sello), es la grabacion
  // del album. Solo puntua cuando yt-dlp trae el dato (probeUrl o
  // busquedas no planas); ausente no penaliza.
  if (meta.album && candidate.album) {
    const wantAlbum = normalizeForMatch(meta.album);
    const candAlbum = normalizeForMatch(candidate.album);
    if (wantAlbum && (candAlbum === wantAlbum || candAlbum.includes(wantAlbum)))
      score += 35;
  }
  if (/provided to youtube by/i.test(candidate.description || ""))
    score += 35;
  if (candidate.artist && artistNames.length > 0) {
    const candArtist = normalizeForMatch(candidate.artist);
    if (artistNames.some((a) => candArtist.includes(a))) score += 20;
  }

  // [#VERSION-ORIGINAL] Version alterna etiquetada: penaliza aunque
  // el canal sea oficial (ver VERSION_TERMS_RE).
  if (
    VERSION_TERMS_RE.test(candidate.title || "") &&
    !VERSION_TERMS_RE.test(meta.title || "")
  )
    score -= 70;

  // [#VERSION-ORIGINAL] Invitado en la lista de artistas de Spotify
  // (no solo en "(feat. X)" del titulo): si la pista es de dos
  // artistas y el candidato solo nombra al primero, puede ser la
  // version sin la voz invitada. Sin doble castigo si el feat del
  // titulo ya penalizo arriba.
  const secondaryArtists = (meta.artists || [])
    .slice(1)
    .map((a) => normalizeForMatch(a))
    .filter((a) => a.length > 2);
  if (secondaryArtists.length > 0 && featArtists.length === 0) {
    const haystack = `${candTitle} ${candUploader} ${normalizeForMatch(candidate.artist || "")}`;
    if (!secondaryArtists.some((a) => haystack.includes(a))) score -= 40;
  }

  // [#FIX2-LYRICS] Un vídeo de letras de un canal NO oficial es un
  // re-upload: -80. El lyric video DEL ARTISTA no se penaliza (su audio
  // es el correcto).
  if (authority < 2) {
    // [#FASE0-ALIAS] "(LETRA)" en el titulo de un canal sello
    // (Lizos Music) no es lo mismo que un canal de letras
    // (GOD LYRICS): el primero es el lanzamiento oficial del sello
    // y no debe matar un match titulo+duracion fuerte (-40); el
    // canal de letras suma otros -40 y sigue fuera.
    if (LYRICS_TERMS_RE.test(candidate.title || "")) score -= 40;
    if (LYRICS_TERMS_RE.test(candidate.uploader || "")) score -= 40;
  }

  // [#FIX-SCORE] BAD_TERMS: solo penalizar si el término NO está en el
  // título del target Y el uploader NO es oficial. El canal del artista
  // publica "Cover Audio" o remixes oficiales: son lanzamientos
  // legítimos, no versiones incorrectas de terceros.
  if (BAD_TERMS_RE.test(candidate.title)) {
    const badTermsInTarget = BAD_TERMS_RE.test(meta.title || "");
    if (!badTermsInTarget && authority < 2) score -= 80;
  }

  // [#FIX-MIX] Un mix/compilación con el título completo también
  // dispara el bonus de cobertura. Si el target NO es un mix, el
  // candidato mix se penaliza fuerte (-100) para que nunca gane.
  if (isMixCandidate(candidate.title, meta.title, meta)) score -= 100;

  // [#FASE2-M3] BAD/MIX también contra el uploader (canal "DJ Mix",
  // "Live Covers"...), con los nombres de los artistas quitados para
  // no vetar al propio artista ("Uzielito Mix Tv").
  const uploaderSansArtist = stripArtistNames(candidate.uploader || "", meta);
  if (hasMixTerms(uploaderSansArtist, meta.title)) score -= 100;
  if (BAD_TERMS_RE.test(uploaderSansArtist)) {
    const badTermsInTarget = BAD_TERMS_RE.test(meta.title || "");
    if (!badTermsInTarget && authority < 2) score -= 80;
  }

  return score;
}

// Umbral mínimo para aceptar un candidato. Un buen match (título
// completo + artista + duración) ronda 150-200; un match débil
// (solo artista, título parcial) no llega a 40.
// [#FASE2-A4] Además, los canales NO oficiales (autoridad 0-1) exigen
// score >= 80 (ver candidateRejectionReason): un re-upload con buen
// título y duración ya no pasa solo por eso.
export const MIN_ACCEPT_SCORE = 40;
export const MIN_ACCEPT_SCORE_NON_OFFICIAL = 80;

// ¿Por qué se rechaza este candidato? null = aceptable. Se usa para
// loguear el motivo y para testear cada regla por separado.
export function candidateRejectionReason(candidate, meta, score, authorityFn = uploaderAuthority) {
  if (!candidate) return "sin candidato";
  // 1) Nunca un mix/compilación salvo que el usuario lo pidiera.
  if (isMixCandidate(candidate.title, meta.title, meta)) return "es un mix/compilación";
  // [#FASE2-M3] Tampoco un canal de mixes/compilaciones, aunque el
  // título del vídeo sea limpio (con los artistas quitados del nombre
  // del canal para no vetar al propio artista).
  if (hasMixTerms(stripArtistNames(candidate.uploader || "", meta), meta.title))
    return "es un mix/compilación";
  // 2) El artista debe aparecer en el título o en el uploader.
  const artistNames = artistNameVariants(meta);
  if (artistNames.length > 0) {
    const candTitle = normalizeForMatch(candidate.title);
    const candUploader = normalizeForMatch(candidate.uploader || "");
    const artistOk = artistNames.some(
      (a) =>
        candTitle.includes(a) ||
        candUploader.includes(a) ||
        (a.includes(candUploader) && candUploader.length > 3),
    );
    // [#FIX-ARTIST-WORDS] Fallback por palabras: canales oficiales
    // "Topic" a veces recortan el nombre ("LOS APSON - Topic" para
    // "Los Apson Boys"). Se acepta si >=2 palabras del artista (una de
    // ellas de >=4 letras) aparecen en título+uploader. Exigir 2
    // palabras evita aceptar por un artículo común ("Los Bukis" vs un
    // video de "Los Tigres": solo "los" coincide -> se rechaza).
    let wordOk = false;
    if (!artistOk) {
      const haystack = `${candTitle} ${candUploader}`;
      wordOk = artistNames.some((a) => {
        const words = a.split(" ").filter((w) => w.length > 2);
        const hits = words.filter((w) => haystack.includes(w));
        return (
          hits.length >= 2 &&
          hits.length / words.length >= 0.5 &&
          hits.some((w) => w.length >= 4)
        );
      });
    }
    if (
      !artistOk &&
      !wordOk &&
      !topicExactArtistEvidence(candidate, meta)
    )
      return "el artista no coincide";
  }
  // 3) Cobertura mínima del título: al menos la mitad de las palabras
  // significativas del target deben estar en el candidato.
  const targetWords = normalizeForMatch(meta.title)
    .split(" ")
    .filter((w) => w.length > 2);
  if (targetWords.length > 0) {
    const coverage = titleCoverage(meta, candidate);
    const sim = wordSimilarity(
      normalizeForMatch(meta.title),
      strippedCandidateTitle(candidate, meta),
    );
    if (coverage < 0.5 && sim < 0.5) {
      // [#FASE0-TYPO] Excepcion acotada: typo en el titulo oficial
      // solo pasa con canal del artista (autoridad >= 2) y duracion
      // casi exacta. Un re-upload con titulo parecido sigue fuera.
      const typoOk =
        authorityFn(candidate, meta) >= 2 &&
        meta.duration &&
        candidate.duration &&
        Math.abs(candidate.duration - meta.duration) <= 5 &&
        titleTypoMatch(meta, candidate);
      if (!typoOk) return "el título no coincide lo suficiente";
    }
  }
  // 3b) Palabras significativas extra en el titulo: otra cancion
  // que contiene el titulo pedido ("Llueve El Amor" no es "El
  // Amor"). Colectillas, artista, album e invitado anunciado ya
  // estan permitidos en extraTitleWords.
  const extraWords = extraTitleWords(candidate, meta);
  if (extraWords.length > 0)
    return `el título trae palabras de otra canción (${extraWords.join(", ")})`;
  // 4) Duración: diff > 30 s es otra versión (mix, live, extendido),
  // no la pista pedida. Excepción: canal propio (autoridad 3) con
  // título exacto (cobertura 1) y diff <= 90 s: el vídeo oficial a
  // veces dura más (intro/outro) y la autoridad lo avala. Sin el
  // tope de 90 s, un "oficial" de 400 s pasaría por una pista de 205 s.
  // Duración desconocida del candidato: solo se acepta con
  // autoridad >= 2 y título exacto.
  if (meta.duration) {
    if (candidate.duration) {
      const diff = Math.abs(candidate.duration - meta.duration);
      if (diff > 30) {
        const authority = authorityFn(candidate, meta);
        const officialLonger =
          authority === 3 &&
          titleCoverage(meta, candidate) === 1 &&
          diff <= 90;
        if (!officialLonger) return "la duración no coincide";
      }
    } else {
      const authority = authorityFn(candidate, meta);
      if (!(authority >= 2 && titleCoverage(meta, candidate) === 1))
        return "duración desconocida";
    }
  }
  // 5) Umbral mínimo de score.
  if (score < MIN_ACCEPT_SCORE)
    return `score ${Math.round(score)} < ${MIN_ACCEPT_SCORE}`;
  // [#FASE2-A4] Umbral alto para canales no oficiales (autoridad 0-1):
  // un re-upload con buen título y duración (score 55) ya no pasa
  // solo por eso. El oficial (autoridad >= 2) sigue con el umbral general.
  if (authorityFn(candidate, meta) < 2 && score < MIN_ACCEPT_SCORE_NON_OFFICIAL)
    return `score ${Math.round(score)} < ${MIN_ACCEPT_SCORE_NON_OFFICIAL} para canal no oficial`;
  return null;
}

export function isAcceptableCandidate(candidate, meta, score, authorityFn = uploaderAuthority) {
  return candidateRejectionReason(candidate, meta, score, authorityFn) === null;
}

// [#FIX-RACE-STRICT] ¿Este nombre de archivo corresponde a esta pista?
// Antes #findMostRecentAudio aceptaba el archivo con que UNA sola
// palabra del título apareciera en el nombre: con 2 tareas concurrentes
// y palabras comunes ("love", "noche") agarraba el archivo de la otra
// pista. Ahora exige cobertura del título >= 60% Y al menos una palabra
// del artista (si se conoce). Sin título ni artista, no se adivina.
export function recentAudioMatches(filename, title, artist) {
  const normName = normalizeForMatch(
    String(filename || "").replace(/\.[a-z0-9]+$/i, ""),
  );
  const titleWords = normalizeForMatch(title || "")
    .split(" ")
    .filter((w) => w.length > 2);
  const artistWords = normalizeForMatch(artist || "")
    .split(" ")
    .filter((w) => w.length > 2);
  if (titleWords.length === 0 && artistWords.length === 0) return false;
  if (titleWords.length > 0) {
    const hits = titleWords.filter((w) => normName.includes(w)).length;
    if (hits / titleWords.length < 0.6) return false;
  }
  if (artistWords.length > 0) {
    if (!artistWords.some((w) => normName.includes(w))) return false;
  }
  return true;
}

export default class YtDlpFallback {
  #config;
  #logger;
  #cookiesCache = undefined;
  #aria2Available = undefined;
  // [#MEJORA-CACHE] Caché de búsquedas (inyectado por orchestrator).
  // Persiste entre runs para evitar repetir `ytsearch` + scoring sobre
  // la misma query (que suele dar el mismo resultado).
  #diskCache;
  #retagWarned = false;
  #pythonExecutable = null;
  // [#YTMUSIC] Si la busqueda Music falla (extractor, red, region),
  // se desactiva para esta instancia y se sigue con ytsearch.
  #ytMusicSupported = true;
  // [#MEJORAS-26] Reputación local de canales (null = apagada:
  // comportamiento actual exacto, sin ajuste ni registro).
  #reputation;
  // Circuito bot-check compartido por proceso (inyectable en tests):
  // al abrirse, búsqueda/probe/descarga fallan sin tocar YouTube.
  #botCheckCircuit;
  #poTokenProvider;
  #poTokenStatus = null;
  #poTokenLoggedStateKey = null;
  #poDiagnostics = { lastAttemptAt: null, lastGeneratedAt: null, lastEgressId: null, lastClient: null, lastGenerated: null };
  #egressManager;
  #activeEgress = null;
  #reputationStats = {
    recordedSuccess: 0,
    recordedFailure: 0,
    recordedSabr: 0,
    recordedPoorQuality: 0,
    deferredSabrProbe: 0,
    ignoredBotCheck: 0,
    adjustmentsApplied: 0,
  };

  constructor({
    config,
    logger,
    diskCache = null,
    pythonExecutable = null,
    reputation = null,
    botCheckCircuit = sharedYoutubeBotCheckCircuit,
    poTokenProvider = null,
    egressManager = null,
  }) {
    this.#config = config;
    this.#logger = logger;
    this.#diskCache = diskCache;
    this.#pythonExecutable = pythonExecutable;
    this.#reputation = reputation;
    this.#botCheckCircuit = botCheckCircuit;
    this.#botCheckCircuit.configure?.(
      config.get("spotify.bot_check_cooldown_ms", 30 * 60_000),
    );
    this.#poTokenProvider =
      poTokenProvider ??
      getSharedYoutubePoTokenProvider({
        config: config.get("youtube.po_token", {}),
        pythonExecutable,
        ytDlpExecutable: config.get("spotify.yt_dlp_executable", ""),
      });
    this.#poTokenProvider.configure?.(
      config.get("youtube.po_token", {}),
      pythonExecutable,
      config.get("spotify.yt_dlp_executable", ""),
    );
    this.#egressManager = egressManager ?? ((botCheckCircuit || poTokenProvider) ? createYoutubeEgressManager() : sharedYoutubeEgressManager);
    this.#configureEgress();
  }
  #configureEgress() {
    const logDir = this.#config.get("paths.log", "");
    this.#egressManager.configure?.({
      // Pool desde config, nunca desde la salida activa: direct
      // trae proxyUrl "" y reconfigurar con eso borraba WARP del
      // pool (evidencia 2026-12-25: direct bot-check y Animals
      // "todas limitadas" sin intentar WARP sana).
      proxyUrl: this.#config.get("youtube.proxy_url", ""),
      statePath: this.#config.get("youtube.egress_state_path", "") || (logDir ? `${String(logDir).replace(/\/$/,"")}/youtube-egress.json` : ""),
      cooldownMs: this.#config.get("spotify.bot_check_cooldown_ms", 30*60_000),
      minIntervalMs: this.#config.get("youtube.egress_min_interval_ms", 0),
      budgetPerHour: this.#config.get("youtube.egress_budget_per_hour", 60),
    });
  }
  #proxyUrl() { return this.#activeEgress?.proxyUrl ?? this.#config.get("youtube.proxy_url", ""); }
  async #acquireEgress(signal = null) {
    this.#configureEgress();
    // Reusar la identidad de esta pista si sigue lista; si se limitó,
    // acquire elige la otra salida o lanza waiting_window tipado.
    const current = this.#activeEgress && this.#egressManager.list().find(e=>e.id===this.#activeEgress.id);
    if (current?.state === "ready") return this.#activeEgress;
    for (let i=0;i<2;i++) {
      const egress = this.#egressManager.acquire();
      if (egress.proxyUrl) {
        try { await assertYoutubeProxyAvailable(egress.proxyUrl, { timeoutMs: this.#config.get("youtube.proxy_health_timeout_ms",750) }); }
        catch (err) { this.#egressManager.recordLimited(egress.id); if (i===0) continue; throw err; }
      }
      this.#activeEgress = egress;
      if (egress.waitMs > 0) await sleepWithSignal(egress.waitMs, signal);
      return egress;
    }
  }

  // Una salida limitada no condena la pista ni el job: si otra
  // salida del pool está sana (p. ej. WARP tras bot-check direct),
  // se reintenta la misma pista por ella en el mismo job, una vez
  // por salida. Solo sin ninguna sana se propaga el error tipado
  // con nextAttemptAt/egressId para waiting_window.
  async #withEgressRetry(task, label) {
    const tried = new Set();
    for (;;) {
      try {
        return await task();
      } catch (err) {
        const limited =
          err?.code === YOUTUBE_EGRESS_LIMITED ||
          err?.reasonCode === YOUTUBE_EGRESS_LIMITED ||
          isYoutubeBotCheckFailure(err);
        if (!limited) throw err;
        tried.add(err.egressId ?? this.#activeEgress?.id ?? "direct");
        this.#configureEgress();
        const ready = this.#egressManager
          .list()
          .filter((e) => e.state === "ready" && !tried.has(e.id));
        if (ready.length === 0 || tried.size >= this.#egressManager.list().length) {
          const status = this.botCheckStatus();
          err.nextAttemptAt ??= status.nextAttemptAt;
          err.retryAt ??= err.nextAttemptAt;
          err.retryAfterSec ||= status.retryAfterSec;
          err.egressId ??= status.egressId;
          err.egresses ??= status.egresses;
          throw err;
        }
        this.#logger.warn(
          `  ↻ Salida ${[...tried].at(-1)} limitada; reintentando ${label} por ${ready[0].id} en el mismo job.`,
        );
      }
    }
  }

  async poTokenStatus(opts = {}) {
    return this.#refreshPoToken("capabilities", { assertCircuit: false, ...opts });
  }

  async #refreshPoToken(source, { assertCircuit = true, signal = null } = {}) {
    try {
      this.#poTokenProvider.configure?.(
        this.#config.get("youtube.po_token", {}),
        this.#config.get("spotify.yt_dlp_executable", "") ? this.#pythonExecutable : this.#python(),
        this.#config.get("spotify.yt_dlp_executable", ""),
      );
    } catch {
      // Sin Python no hay yt-dlp; el error real saldrá al invocarlo.
    }
    if (assertCircuit) await this.#acquireEgress(signal); else this.#configureEgress();
    if (this.#activeEgress?.proxyUrl) await assertYoutubeProxyAvailable(this.#activeEgress.proxyUrl, { timeoutMs: this.#config.get("youtube.proxy_health_timeout_ms", 750) });
    const status = await this.#poTokenProvider.status();
    this.#poTokenStatus = status;
    if (status.stateKey !== this.#poTokenLoggedStateKey) {
      this.#poTokenLoggedStateKey = status.stateKey;
      if (status.available) {
        this.#logger.info(
          `  🔐 PO token local activo (${status.url}, provider ${status.providerVersion ?? "?"} / plugin ${status.pluginVersion ?? "?"}); spo no ve el token.`,
        );
      } else if (status.enabled) {
        this.#logger.info(
          `  ℹ️ PO token local inactivo (${status.reasonCode}); se sigue sin él, sin cookies ni cuenta.`,
        );
      }
    }
    let jsRuntime = null;
    try { jsRuntime = detectJsRuntime({ pythonExecutable: this.#pythonExecutable || "python3" }); } catch {}
    return { ...status, generationConfirmed: Boolean(this.#poDiagnostics.lastGeneratedAt), poDiagnostics: { ...this.#poDiagnostics }, jsRuntime, egressId: this.#activeEgress?.id ?? null, egresses: this.#egressManager.list({ poAvailable: status.available }) };
  }

  // Estado del circuito para reporte/capabilities: sin secretos,
  // solo código, TTL y cuándo reintentar.
  botCheckStatus() {
    this.#configureEgress();
    return this.#egressManager.status({ poAvailable: this.#poTokenStatus?.available ?? null });
  }
  egressStatus() { return this.botCheckStatus(); }

  // Con proxy local (WARP) la IP de salida es compartida y ya
  // marcada: pistas YouTube de una en una. Así una pista probada
  // se descarga antes de que el probe de otra abra el circuito.
  youtubeConcurrency() {
    return 1;
  }

  botCheckReport() {
    const status = this.botCheckStatus();
    return status.triggers > 0 || status.open ? status : null;
  }

  // Abre el circuito ante un bot-check real y devuelve el error
  // tipado que debe ver la pista/operación. Una sola vez por
  // apertura se avisa en log; las pistas bloqueadas después ya
  // traen el mensaje humano en su reason.
  #openBotCheck(source, err = null) {
    const egressId = this.#activeEgress?.id ?? "direct";
    const limited = this.#egressManager.recordLimited(egressId, source);
    const status = this.botCheckStatus();
    const typed = new AppError("YouTube está limitando esta salida; spo esperará la siguiente ventana sin seguir pegándole.", YOUTUBE_EGRESS_LIMITED);
    typed.reasonCode = YOUTUBE_EGRESS_LIMITED; typed.legacyReasonCode = YOUTUBE_BOT_CHECK; typed.botCheck = true;
    typed.egressId = egressId; typed.egresses = status.egresses; typed.circuitOpen = status.open;
    typed.nextAttemptAt = status.nextAttemptAt ?? limited?.nextAttemptAt ?? null; typed.retryAt = typed.nextAttemptAt;
    typed.retryAfterSec = status.retryAfterSec || (typed.nextAttemptAt ? Math.max(1, Math.ceil((Date.parse(typed.nextAttemptAt) - Date.now()) / 1000)) : 0);
    const wasOpen = !status.open;
    if (err?.tail) typed.tail = err.tail;
    if (err?.stderr) typed.stderr = err.stderr;
    if (!wasOpen) {
      this.#logger.warn(
        `  ⛔ YouTube bot-check (${source}): salida ${egressId} limitada${typed.nextAttemptAt ? `; próximo intento ${typed.nextAttemptAt}` : "; otra salida sigue disponible"}.`,
      );
    }
    return typed;
  }

  async #assertBotCheckClosed(source, signal = null) {
    return this.#refreshPoToken(source, { signal });
  }

  // [#MEJORAS-26] Registro público para fases que descargan por URL
  // sondeada (urlFallbackPhase): mismo criterio, sin duplicar lógica.
  // outcome: "success" | "failure" | "sabr".
  recordSourceOutcome(candidate, outcome, { poorQuality = false } = {}) {
    if (!this.#reputation || !candidate) return;
    const record = this.#reputation.recordOutcome(candidate, outcome, {
      poorQuality,
    });
    if (!record) return;
    if (outcome === "success") this.#reputationStats.recordedSuccess++;
    else if (outcome === "sabr") this.#reputationStats.recordedSabr++;
    else this.#reputationStats.recordedFailure++;
    if (poorQuality) this.#reputationStats.recordedPoorQuality++;
  }

  // [#MEJORAS-26] Resumen aditivo para last-run.json.
  reputationReport() {
    if (!this.#reputation) return null;
    return { enabled: true, ...this.#reputationStats };
  }

  // [#MEJORAS-26] Sesión de outcomes de una pista: máximo una
  // muestra por canal y pista, volcada al resolverla. Local a la
  // llamada, sin estado global: jobs concurrentes no se mezclan.
  #trackOutcomeSession() {
    return createTrackOutcomeSession((candidate, outcome, opts) =>
      this.recordSourceOutcome(candidate, outcome, opts),
    );
  }

  // [#MEJORAS-26] Clasifica y registra el fallo real de un intento.
  // Bot-check, rate-limit, abort y techo NO se registran: son muro
  // de IP/sesión o decisión del usuario, no culpa del canal (el
  // bot-check con warning SABR también manda bot: no SABR ni fallo).
  // Público para la fase por URL del orchestrator.
  recordSourceFailure(candidate, err, session = null) {
    if (
      isBotCheckError(err) ||
      err?.rateLimited ||
      err?.name === "AbortError" ||
      err?.code === "TRACK_SEARCH_TIMEOUT"
    ) {
      if (isBotCheckError(err)) this.#reputationStats.ignoredBotCheck++;
      return false;
    }
    const text = `${err?.message || ""} ${err?.tail || ""}`;
    const outcome = err?.sabrOnly ? "sabr" : "failure";
    const opts = { poorQuality: /bitrate \d+ kbps </i.test(text) };
    if (session) session.record(candidate, outcome, opts);
    else this.recordSourceOutcome(candidate, outcome, opts);
    return true;
  }

  #recordAttemptSuccess(entry, result, session = null) {
    const kbps = result?.verification?.bitrateKbps;
    const opts = {
      poorQuality: typeof kbps === "number" && kbps < 128,
    };
    if (session) session.record(entry.candidate, "success", opts);
    else this.recordSourceOutcome(entry.candidate, "success", opts);
  }

  #recordAttemptFailure(entry, err, session = null) {
    this.recordSourceFailure(entry.candidate, err, session);
  }

  // SABR predicho que no hizo falta intentar porque un descargable
  // ganó (o quedó fuera del tope alterno): solo estadística/log.
  // NO se registra SABR en reputación: la predicción no es un
  // resultado; si luego rescata con alternos es éxito, y solo si
  // también fallan los alternos se registra SABR real.
  #recordDeferredSabr(entry) {
    this.#reputationStats.deferredSabrProbe++;
    this.#logger.info(
      `     ⏭ SABR predicho en probe, degradado al final y no intentado: "${entry.candidate.title}" (${entry.candidate.uploader || "?"})`,
    );
  }

  // [#MEJORAS-26] Anota reputación y cuenta ajustes reales (!= 0)
  // entre aceptables, para el reporte de la corrida.
  #annotate(scored, meta) {
    return annotateReputation(scored, meta, this.#reputation);
  }

  // [#MEJORAS-26] Línea explicable cuando el elegido trae ajuste.
  #logReputation(entry) {
    const info = entry?.reputation;
    if (!info || !entry.reputationAdjustment) return;
    this.#reputationStats.adjustmentsApplied++;
    const sign = entry.reputationAdjustment > 0 ? "+" : "";
    this.#logger.info(
      `     📊 Reputación canal "${info.name || entry.candidate.uploader || "?"}": ` +
        `${info.successes} éxito(s), ${info.failures} fallo(s), ${info.sabr} SABR` +
        `${info.poorQuality ? `, ${info.poorQuality} calidad pobre` : ""} ` +
        `→ ajuste ${sign}${entry.reputationAdjustment} (score base ${entry.score.toFixed(0)}, ranking ${entry.rankingScore.toFixed(0)})`,
    );
  }

  // [#FASE1-A11] Ejecutable de Python resuelto una sola vez por
  // instancia (config spotify.python_executable + fallback
  // python3 → python → py). Si el orchestrator ya lo resolvió, se usa
  // el inyectado; si no, se resuelve aquí desde la config.
  #python() {
    this.#pythonExecutable ??= resolvePythonExecutable(
      this.#config.get("spotify.python_executable"),
      { logger: this.#logger },
    );
    return this.#pythonExecutable;
  }

  #ytDlpProcess(args, options = undefined) {
    const ytDlpExecutable = this.#config.get("spotify.yt_dlp_executable", "");
    const { command, args: commandArgs } = buildYtDlpCommand({
      pythonExecutable: ytDlpExecutable ? this.#pythonExecutable : this.#python(),
      ytDlpExecutable,
      args,
    });
    return new Process(command, commandArgs, options);
  }

  // [#FASE1-A9] cookies.txt solo legible por el dueño (0600).
  // Best-effort: si el chmod falla (p. ej. FS raro), se avisa en
  // debug y se sigue; el archivo sigue funcionando igual.
  #restrictCookiesFile(cookiesPath) {
    try {
      fs.chmodSync(cookiesPath, 0o600);
    } catch {
      this.#logger.debug("  ⚠️ No se pudo poner cookies.txt en modo 0600");
    }
  }

  // [#FIX2-METADATA] Re-etiqueta un archivo con los metadatos de Spotify
  // (ver retagAudioFile). Avisa solo la primera vez por instancia para
  // no llenar el log si mutagen falta en el entorno.
  retagAudio(filePath, meta) {
    const result = retagAudioFile(filePath, meta, this.#logger, this.#python());
    if (!result.ok && !this.#retagWarned) {
      this.#retagWarned = true;
      this.#logger.warn(
        `  ⚠️ No se pudo re-etiquetar con datos de Spotify: ${result.reason}. Los tags quedarán con los del video de YouTube.`,
      );
    } else if (!result.ok) {
      this.#logger.debug(
        `  ⚠️ No se pudo re-etiquetar ${path.basename(filePath)}: ${result.reason}`,
      );
    }
    return result;
  }

  // [#FIX-D] Antes usaba execSync (sin timeout) → si Firefox estaba
  // abierto/bloqueado, congelaba el event loop entero y toda la app
  // quedaba "colgada" sin logs. Ahora spawnSync con timeout de 60s.
  #ensureCookiesFile() {
    const ttlMs = this.#config.get(
      "spotify.cookies_cache_ttl_ms",
      6 * 3600 * 1000,
    );
    if (!ttlMs || ttlMs <= 0) return null;

    const logDir = this.#config.get("paths.log");
    const cookiesPath = path.join(logDir, "cookies.txt");

    if (fs.existsSync(cookiesPath)) {
      try {
        const stat = fs.statSync(cookiesPath);
        if (Date.now() - stat.mtimeMs < ttlMs) {
          if (isValidNetscapeCookiesFile(cookiesPath)) {
            this.#restrictCookiesFile(cookiesPath);
            return cookiesPath;
          }
          this.#logger.warn(
            `  ⚠️ cookies.txt cacheado con formato inválido; se regenera desde el navegador.`,
          );
          try {
            fs.rmSync(cookiesPath, { force: true });
          } catch {
            /* ignorar */
          }
        }
      } catch {
        /* ignorar */
      }
    }

    const browser = this.#cookiesBrowser();

    const pyScript = [
      "import sys",
      "from yt_dlp.cookies import extract_cookies_from_browser",
      `jar = extract_cookies_from_browser(${JSON.stringify(browser)})`,
      "jar.save(sys.argv[1], ignore_discard=True, ignore_expires=True)",
    ].join("\n");

    const extractTimeoutMs = this.#config.get(
      "spotify.cookies_extract_timeout_ms",
      60_000,
    );

    try {
      const result = spawnSync(this.#python(), ["-c", pyScript, cookiesPath], {
        stdio: "pipe",
        timeout: extractTimeoutMs,
      });

      if (result.error) {
        throw result.error;
      }
      if (result.status !== 0) {
        const stderr = result.stderr?.toString().trim() || "";
        throw new Error(
          `python exited with code ${result.status}${stderr ? `: ${stderr.slice(0, 200)}` : ""}`,
        );
      }

      this.#restrictCookiesFile(cookiesPath);
      this.#logger.info(
        `  🍪 Cookies de ${browser} cacheadas en ${cookiesPath}`,
      );
      return cookiesPath;
    } catch (err) {
      const isTimeout = /ETIMEDOUT|timeout/i.test(String(err.message));
      if (isTimeout) {
        this.#logger.warn(
          `  ⚠️ Extracción de cookies excedió ${Math.round(extractTimeoutMs / 1000)}s. Usando --cookies-from-browser directamente.`,
        );
      } else {
        this.#logger.debug(
          `  ⚠️ No se pudieron cachear cookies: ${err.message}. Usando --cookies-from-browser`,
        );
      }
      return null;
    }
  }

  // [#FIX-COOKIES-BROWSER] El navegador sale de yt_dlp_args
  // (--cookies-from-browser chrome|firefox|...), no hardcodeado.
  // Antes #ensureCookiesFile sí lo leía, pero #buildArgs caía a
  // "firefox" cuando no había cookies cacheadas.
  #cookiesBrowser() {
    const ytArgs = String(this.#config.get("spotify.yt_dlp_args", ""));
    const match = ytArgs.match(/--cookies-from-browser[\s=]+(\S+)/);
    if (!match) return "firefox";
    return match[1].replace(/["']/g, "").split(":")[0];
  }

  #getCookiesPath() {
    if (this.#cookiesCache !== undefined) return this.#cookiesCache;
    this.#cookiesCache = this.#ensureCookiesFile();
    return this.#cookiesCache;
  }

  // [#MEJORA-3] Antes usaba execSync (sin timeout) → si "where aria2c" se
  // colgaba (antivirus, PATH enorme en Windows), bloqueaba el event loop.
  // Ahora spawnSync con timeout de 5s (suficiente para detectar binario).
  #hasAria2() {
    if (this.#aria2Available !== undefined) return this.#aria2Available;
    const cmd = process.platform === "win32" ? "where" : "which";
    const result = spawnSync(cmd, ["aria2c"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    this.#aria2Available = !result.error && result.status === 0;
    if (this.#aria2Available) {
      this.#logger.info(
        "  ⚡ aria2c detectado — descargas multi-conexión habilitadas",
      );
    } else {
      this.#logger.debug(
        "  ℹ️ aria2c no disponible — usando descargador nativo de yt-dlp",
      );
    }
    return this.#aria2Available;
  }

  #buildArgs(input, destination, meta = {}, extractorArgs = null, poTokenArgs = []) {
    const cfg = this.#config.get("spotify");

    // [#FIX-THUMB-DUP] Output template adaptativo. Problema anterior:
    // el template "%(artist,uploader)s - %(title)s" combinaba el
    // UPLOADER del video + el TÍTULO del video, y muchos candidatos de
    // YouTube ya traen el artista embebido en el título. Resultado:
    //   "Big Metra - Big Metra - Desnudate (Video Oficial).mp4"
    //   "Reggae Music - Pato Banton - Go Pato.mp4"
    //   "The Vibe Guide - HUGEL, SOLTO - Jamaican (Bam Bam) (Lyrics).mp4"
    // Esos nombres intermedios se corregían después con renames, pero
    // generaban thumbnails huérfanos y ruido en el log.
    //
    // [#FIX-MULTIARTIST] Ahora además, si `meta.artists` (array) está
    // presente, lo usamos para armar el label "A, B, C" que matchea el
    // canónico que searchFallbackPhase espera. Antes, sólo existía
    // `meta.artist` (primer artista) → tracks multi-artista nacían con
    // nombre corto y requerían rename posterior. Con `artists`, el
    // archivo nace ya con el nombre final y el rename es no-op.
    //
    // Notas:
    //  - `sanitizeFileName` es el sanitizador centralizado del proyecto.
    //  - Escapamos `%` → `%%` porque yt-dlp interpreta `%` como inicio de
    //    placeholder en el template de salida.
    //  - Si NO hay meta completa, caemos al template genérico de siempre.
    const artistsLabel =
      meta.artists && meta.artists.length > 0
        ? meta.artists.join(", ")
        : meta.artist || "";

    let output;
    if (artistsLabel && meta.title) {
      const base = sanitizeFileName(`${artistsLabel} - ${meta.title}`).replace(
        /%/g,
        "%%",
      );
      output = path.join(destination, `${base}.%(ext)s`);
    } else {
      output = path.join(destination, YTDLP_OUTPUT_TEMPLATE);
    }

    const args = [
      "-x",
      // [#FASE2-A1] Formato explícito: antes solo había --format-sort
      // y la calidad dependía de la suerte. Con -f, yt-dlp elige el
      // stream pedido (opus primero) en vez de cualquier bestaudio.
      "--format",
      buildYtDlpFormatSelector(cfg.format),
      // [#FIX-BITRATE-DISABLE] --audio-quality controla cómo yt-dlp
      // re-encodea cuando NO puede hacer pass-through. Cuando el usuario
      // pide `bitrate: "disable"` (pass-through puro), NO queremos forzar
      // ninguna calidad de re-encode: queremos que yt-dlp copie el stream
      // de origen tal cual. Con format=opus y format-sort que prioriza
      // opus, el caso normal es pass-through y este flag no aplica; el
      // caso degenerado (solo hay streams M4A) hace re-encode con el
      // default de yt-dlp (~160k opus VBR), que es mejor que forzar 0.
      "--format-sort",
      "codec:opus,abr,res,br",
      "--embed-metadata",
      "--embed-thumbnail",
      "--convert-thumbnails",
      "jpg",
      "--no-playlist",
      "--no-overwrites",
      "--no-progress",
      "--retries",
      "10",
      "--fragment-retries",
      "10",
      "--extractor-retries",
      "3",
      "--sleep-requests",
      "1",
      // [#FIX-IPV4] Antes hardcodeado; ahora configurable con
      // spotify.force_ipv4 (default true). Ver ipv4Args().
      ...ipv4Args(cfg.force_ipv4 ?? true),
      // Con mweb+PO no imponer UA de escritorio: contradice el
      // cliente móvil cuya sesión GVS atestigua el plugin.
      ...(extractorArgs === PO_TOKEN_PLAYER_CLIENT_ARGS
        ? []
        : [
            "--user-agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          ]),
      "-o",
      output,
    ];

    if (cfg.format && cfg.format !== "best") {
      args.push("--audio-format", cfg.format);
    }

    // [#FIX-BITRATE-DISABLE] Solo forzamos --audio-quality cuando el
    // usuario pidió un bitrate concreto. En pass-through (disable),
    // dejamos el default de yt-dlp para no re-encodear de más.
    const bitrate = cfg.bitrate;
    const isDisable =
      bitrate === "disable" ||
      bitrate === null ||
      bitrate === undefined ||
      bitrate === "";
    if (!isDisable) {
      // [#FIX-BITRATE] Pasar el bitrate CONFIGURADO (ej. "192k") en vez
      // de "0" hardcodeado: "0" pedía VBR máximo e ignoraba por completo
      // el valor de config.json.
      args.push("--audio-quality", String(bitrate));
    }

    // [#FIX-MULTIARTIST] Usamos el label multi-artista también para el
    // tag ID3/Vorbis embebido. Sin esto, "Robin Thicke - Blurred Lines"
    // quedaba con artist="Robin Thicke" aunque el filename tuviera los
    // 3 artistas. Con esto, filename y tag dicen lo mismo.
    if (artistsLabel && meta.title) {
      args.push(
        "--postprocessor-args",
        `ffmpeg:-metadata artist=${shlexQuote(artistsLabel)} -metadata title=${shlexQuote(meta.title)}`,
      );
    }

    const extraTokens = tokenizeArgs(String(cfg.yt_dlp_args ?? ""));
    const usesAria2 = extraTokens.some(
      (t) =>
        t === "--external-downloader" ||
        t.startsWith("--external-downloader=") ||
        t === "--downloader" ||
        t.startsWith("--downloader="),
    );
    const hasAria2 = usesAria2 ? this.#hasAria2() : true;

    const proxyUrl = this.#proxyUrl();
    const filteredTokens = [];
    let browserCookiesDetected = false;

    for (let i = 0; i < extraTokens.length; i++) {
      const t = extraTokens[i];

      if (t === "--cookies-from-browser") {
        browserCookiesDetected = true;
        i++;
        continue;
      }
      if (t.startsWith("--cookies-from-browser=")) {
        browserCookiesDetected = true;
        continue;
      }

      if (!hasAria2 || proxyUrl) {
        if (t === "--external-downloader" || t === "--downloader") {
          i++;
          continue;
        }
        if (t === "--external-downloader-args" || t === "--downloader-args") {
          i++;
          continue;
        }
        if (
          t.startsWith("--external-downloader=") ||
          t.startsWith("--downloader=")
        )
          continue;
        if (
          t.startsWith("--external-downloader-args=") ||
          t.startsWith("--downloader-args=")
        )
          continue;
      }

      filteredTokens.push(t);
    }
    args.push(...filteredTokens);
    args.push(...youtubeProxyArgs(proxyUrl));

    if (browserCookiesDetected) {
      const cookiesPath = this.#getCookiesPath();
      if (cookiesPath) {
        args.push("--cookies", cookiesPath);
      } else {
        args.push("--cookies-from-browser", this.#cookiesBrowser());
      }
    }

    const userHasExtractorArgs = extraTokens.some(
      (t) => t === "--extractor-args" || t.startsWith("--extractor-args="),
    );
    if (!userHasExtractorArgs && extractorArgs) {
      args.push("--extractor-args", extractorArgs);
    }
    const userHasPoTokenArgs = extraTokens.some((t) =>
      t.includes("youtubepot-bgutilhttp:"),
    );
    if (!userHasPoTokenArgs && poTokenArgs.length > 0) {
      args.push(...poTokenArgs);
    }

    args.push(input);
    return args;
  }

  async #runOnce(
    input,
    destination,
    label,
    meta,
    extractorArgs,
    attempt,
    signal = null,
    poTokenArgs = [],
  ) {
    const startMs = Date.now() - 1000;
    const args = this.#buildArgs(input, destination, meta, extractorArgs, poTokenArgs);
    this.#logger.info(
      `  ↻ yt-dlp intento ${attempt}: cliente ${extractorArgs || "default"} · salida ${this.#activeEgress?.id ?? "direct"}${poTokenArgs.length > 0 ? " · PO por la misma salida (proxy explícito si aplica)" : ""}`,
    );

    const proc = this.#ytDlpProcess(args, { cwd: destination });

    const tail = [];
    let lastDest = null;
    let sawDownloadActivity = false;
    let sawEmptyQuery = false;
    let poTokenGenerated = false;
    const RE_DEST =
      /\[(?:ExtractAudio|download|Merger)\]\s+Destination:\s+(.+?)\s*$/;
    const RE_DOWNLOADING_ITEM = /\[download\] Downloading item \d+ of \d+/i;
    const RE_EMPTY_PLAYLIST =
      /\[youtube:search\] Playlist .+: Downloading 0 items/i;

    proc.on("line", (line) => {
      tail.push(line);
      if (tail.length > 40) tail.shift();
      const m = line.match(RE_DEST);
      if (m) {
        lastDest = m[1].trim();
        sawDownloadActivity = true;
      }
      if (RE_DOWNLOADING_ITEM.test(line)) sawDownloadActivity = true;
      if (RE_EMPTY_PLAYLIST.test(line)) sawEmptyQuery = true;
      if (/Generating a .*PO Token/i.test(line)) poTokenGenerated = true;
      this.#logger.debug(`[yt-dlp] ${line}`);
    });

    // [#FIX-C] Timeout configurable (antes fijo a 15 min por intento).
    const timeoutMs = this.#config.get("spotify.ytdlp_timeout_ms", 5 * 60_000);
    // [#FIX-ABORT] La señal viene de DownloadQueue: si el timeout de
    // la tarea gana, el hijo muere en vez de seguir en background.
    let result;
    try { result = await proc.run({ timeoutMs, signal }); }
    catch (err) {
      err.poTokenGenerated = poTokenGenerated; err.egressId = this.#activeEgress?.id ?? null;
      this.#poDiagnostics = { lastAttemptAt: new Date().toISOString(), lastGeneratedAt: poTokenGenerated ? new Date().toISOString() : this.#poDiagnostics.lastGeneratedAt, lastEgressId: err.egressId, lastClient: extractorArgs || "default", lastGenerated: poTokenGenerated };
      if (poTokenArgs.length > 0) this.#logger.info(`  🔐 PO token generado en esta salida: ${poTokenGenerated ? "sí" : "no confirmado (cliente default puede no pedirlo; provider sano no prueba token usado)"} · salida ${err.egressId ?? "direct"}.`);
      throw err;
    }
    this.#poDiagnostics = { lastAttemptAt: new Date().toISOString(), lastGeneratedAt: poTokenGenerated ? new Date().toISOString() : this.#poDiagnostics.lastGeneratedAt, lastEgressId: this.#activeEgress?.id ?? null, lastClient: extractorArgs || "default", lastGenerated: poTokenGenerated };
    this.#logger.info(`  🔐 PO token generado en esta salida: ${poTokenGenerated ? "sí" : "no confirmado"} · salida ${this.#activeEgress?.id ?? "direct"}.`);

    // [#FIX-RACE] Resolución robusta del path de salida:
    //   1) Si RE_DEST capturó un path, intentar resolverlo tal cual
    //      (fs.existsSync + loose matching con U+FFFD/fullwidth).
    //   2) Solo si eso falla, caer al fallback heurístico — y filtrar
    //      por tokens del meta para NO agarrar el archivo de otra tarea
    //      concurrente (causa raíz del rename cruzado + ENOENT).
    let resolved = resolveLoosePath(lastDest);
    let resolvedBy = "loose";

    if (!resolved) {
      const hint =
        meta?.title || meta?.artist || "(sin meta, solo hint de label)";
      this.#logger.debug(
        `  🔧 No se pudo resolver path de yt-dlp; cayendo a fallback heurístico (hint="${hint}")`,
      );

      resolved = this.#findMostRecentAudio(destination, startMs, {
        title: meta?.title ?? null,
        artist: meta?.artist ?? null,
      });
      resolvedBy = "tokens";
    }

    if (!resolved) {
      if (sawEmptyQuery) {
        const err = new AppError(
          `Sin coincidencias para "${label}" (query sin resultados)`,
          "YTDLP_EMPTY_QUERY",
        );
        err.tail = tail.join("\n");
        err.input = input;
        err.noRetryExtractors = true;
        throw err;
      }

      const reason = sawDownloadActivity
        ? "yt-dlp reportó actividad pero no creó archivo reconocible"
        : "yt-dlp no encontró resultados";
      const err = new AppError(
        `yt-dlp sin salida para "${label}": ${reason}`,
        "YTDLP_NO_OUTPUT_FILE",
      );
      err.tail = tail.join("\n");
      err.input = input;
      throw err;
    }

    // [#FIX-RACE] Log de qué método resolvió el path. Antes decía
    // siempre "matching loose" aunque hubiera sido el heurístico.
    if (lastDest && resolved !== lastDest) {
      const via =
        resolvedBy === "loose" ? "matching loose" : "fallback por tokens";
      this.#logger.debug(
        `  🔧 path resuelto por ${via}: ${path.basename(resolved)}`,
      );
    }

    // [#FASE2-C1] Verificar el audio descargado con ffprobe antes de
    // re-etiquetar y de darlo por bueno: un truncado, un 0 bytes o un
    // 48 kbps ya no pasan como éxito. El archivo rechazado se borra
    // para que ninguna fase posterior lo recoja.
    const verification = verifyDownloadedAudio(resolved, {
      expectedDuration: meta?.duration ?? null,
      expectedFormat: this.#config.get("spotify.format", "opus"),
    });
    if (!verification.ok) {
      try {
        fs.rmSync(resolved, { force: true });
      } catch {
        /* ignorar */
      }
      const err = new AppError(
        `Audio descargado inválido para "${label}": ${verification.reason}`,
        "YTDLP_BAD_AUDIO",
      );
      err.tail = tail.join("\n");
      err.input = input;
      throw err;
    }
    if (verification.skipped) {
      this.#logger.warn(
        `  ⚠️ Audio sin verificar con ffprobe: ${verification.reason}`,
      );
    } else {
      this.#logger.debug(
        `  ✔ Audio verificado: ${verification.codec} ${verification.bitrateKbps ?? "?"} kbps, ${verification.duration}s`,
      );
    }

    // [#FIX2-METADATA] Re-etiquetar con datos de Spotify (artist/title/
    // album/date/track + portada). Si falla, el archivo sigue válido
    // (con los tags de --embed-metadata) y solo queda un aviso.
    // [#FASE3-M10] El estado de la portada viaja al orquestador para
    // el reporte: "kept" aquí es la miniatura de YouTube, no Spotify.
    let retagResult = null;
    if (meta?.title && (meta?.artist || meta?.artists?.length)) {
      retagResult = this.retagAudio(resolved, meta);
    }

    return {
      success: true,
      input,
      file: resolved,
      tail: tail.join("\n"),
      cover: retagResult?.cover ?? null,
      retagOk: retagResult?.ok ?? null,
      // [#MEJORAS-26] Verificación ffprobe medida: alimenta la marca
      // de calidad pobre de la reputación sin re-sondear el archivo.
      verification: {
        ok: verification.ok,
        skipped: verification.skipped ?? false,
        reasonCode: verification.reasonCode ?? null,
        codec: verification.codec ?? null,
        bitrateKbps: verification.bitrateKbps ?? null,
        duration: verification.duration ?? null,
      },
      ...result,
      egressId: this.#activeEgress?.id ?? null,
      poTokenGenerated,
    };
  }

  async #run(input, destination, label, meta = {}, signal = null, { sabrPredicted = false } = {}) {
    // Circuito abierto: ni un intento más contra YouTube en este
    // proceso/corrida, tampoco con clientes alternos.
    const poTokenStatus = await this.#assertBotCheckClosed("download", signal);
    this.#logger.info(`  ↻ Fallback yt-dlp (${label}): ${input}`);

    const cfg = this.#config.get("spotify");
    const userHasExtractorArgs = tokenizeArgs(
      String(cfg.yt_dlp_args ?? ""),
    ).some(
      (t) => t === "--extractor-args" || t.startsWith("--extractor-args="),
    );

    // [#MEJORAS-26/#SABR-ALTERNO] SABR predicho en probe: directo a
    // los clientes alternos acotados, sin gastar los normales que
    // el probe ya vio sin formatos. Sin predicción, secuencia
    // normal y alternos solo si un intento choca SABR (PR #16).
    const attempts = buildDownloadExtractorAttempts({
      poAvailable: poTokenStatus.available,
      poPlayerClient: poTokenStatus.playerClient ?? this.#config.get("youtube.po_token.player_client", "auto"),
      userHasExtractorArgs,
      sabrPredicted,
    });
    let sabrAltAdded = true; // fallback de cliente diferido a otra ventana
    if (sabrPredicted && !userHasExtractorArgs) {
      this.#logger.warn(
        `  🛟 SABR predicho en probe: probando solo clientes alternos acotados (${SABR_ALT_EXTRACTOR_ARGS.join(" | ")}) para este video.`,
      );
    }

    const errors = [];
    // [#FIX2-RATELIMIT] Estado del backoff por rate-limit.
    let rateLimitSleeps = 0;
    let abortedByRateLimit = false;
    for (let i = 0; i < attempts.length; i++) {
      try {
        const downloaded = await this.#runOnce(
          input,
          destination,
          label,
          meta,
          attempts[i],
          i + 1,
          signal,
          poTokenStatus.extractorArgs,
        );
        this.#egressManager.recordSuccess(this.#activeEgress?.id);
        return downloaded;
      } catch (err) {
        errors.push({ extractorArgs: attempts[i], error: err });
        // Bot-check manda sobre SABR/rate-limit: abrir circuito y
        // parar. Cambiar de cliente o de candidato es seguir
        // pegándole al mismo muro de IP/sesión.
        if (isBotCheckError(err)) {
          const typed = this.#openBotCheck("download", err);
          typed.input = input;
          typed.attempts = errors.map((e) => ({
            extractorArgs: e.extractorArgs,
            message: e.error.message,
          }));
          throw typed;
        }
        if (err.code === "PROCESS_TIMEOUT") {
          this.#logger.warn(
            `  ⏱ yt-dlp attempt ${i + 1}/${attempts.length} excedió el timeout configurado`,
          );
        }
        if (err.noRetryExtractors) {
          this.#logger.debug(
            `  ⏭ Query sin resultados, saltando extractores restantes`,
          );
          break;
        }
        // [#FIX2-RATELIMIT] Reintentar de inmediato un vídeo
        // rate-limitado solo quema intentos: esperar una vez y, si
        // persiste, abandonar este vídeo en este run (el próximo run
        // lo retoma con el caché de búsqueda).
        if (isRateLimitError(err.tail || err.message || "")) {
          if (rateLimitSleeps === 0 && i < attempts.length - 1) {
            rateLimitSleeps++;
            const sleepMs = this.#config.get(
              "spotify.rate_limit_sleep_ms",
              90_000,
            );
            this.#logger.warn(
              `  ⏳ YouTube rate-limit: esperando ${Math.round(sleepMs / 1000)} s antes del siguiente intento.`,
            );
            await sleepWithSignal(sleepMs, signal);
            continue;
          }
          abortedByRateLimit = true;
          this.#logger.warn(
            `  ⏳ YouTube sigue rate-limitando: se abandona este vídeo en este run.`,
          );
          break;
        }
        this.#logger.debug(
          `  ↻ attempt ${i + 1}/${attempts.length} falló: ${err.message}`,
        );
      }
    }

    const lastErr = errors[errors.length - 1].error;
    const tail = lastErr.tail || lastErr.stderr || "";
    // [#FASE7-SABR] Si algún intento chocó con SABR-only, el fallo no
    // es de scoring ni de red: el vídeo no tiene formatos descargables
    // ahora mismo. Se marca para que el reporte lo diga tal cual (con
    // la pista de nightly/reintento) en vez de un genérico.
    const sabrOnly = errors.some((e) =>
      isSabrOnlyError(e.error.tail || e.error.stderr || e.error.message || ""),
    );
    if (sabrOnly) {
      this.#logger.error(
        `  ✖ yt-dlp: vídeo SABR-only sin formatos descargables (${label}) para ${input}`,
      );
    } else {
      this.#logger.error(`  ✖ yt-dlp falló (${label}) para ${input}:\n${tail}`);
    }

    const wrapped = new AppError(
      sabrOnly
        ? `yt-dlp: vídeo solo disponible en SABR, sin formatos de audio descargables (${label}). Reintentar con yt-dlp nightly o más tarde.`
        : `yt-dlp fallback falló tras ${errors.length} intento(s): ${lastErr.message}`,
      sabrOnly ? "YTDLP_SABR_ONLY" : "YTDLP_FALLBACK_ERROR",
    );
    wrapped.tail = tail;
    wrapped.input = input;
    wrapped.rateLimited = abortedByRateLimit;
    wrapped.sabrOnly = sabrOnly;
    wrapped.attempts = errors.map((e) => ({
      extractorArgs: e.extractorArgs,
      message: e.error.message,
    }));
    throw wrapped;
  }

  // [#FIX-RACE-STRICT] Filtro por título + artista con cobertura
  // (ver recentAudioMatches). El filtro anterior aceptaba el archivo
  // con que UNA palabra del título apareciera en el nombre: en
  // concurrencia agarraba el archivo de OTRA pista. Se mantiene el
  // parámetro legacy `tokens` por compatibilidad, pero el camino
  // principal usa title/artist.
  #findMostRecentAudio(
    dir,
    sinceMs = 0,
    { tokens = null, title = null, artist = null } = {},
  ) {
    const exts = new Set(AUDIO_EXTENSIONS);
    const tokenList = (tokens ?? [])
      .map((t) => normalizeForMatch(t))
      .filter((t) => t && t.length > 2);

    let best = null;
    let bestTime = 0;
    for (const f of fs.readdirSync(dir)) {
      const ext = path.extname(f).toLowerCase();
      if (!exts.has(ext)) continue;

      if (title || artist) {
        if (!recentAudioMatches(f, title, artist)) continue;
      } else if (tokenList.length > 0) {
        const normName = normalizeForMatch(f.replace(/\.[a-z0-9]+$/i, ""));
        if (!tokenList.some((t) => normName.includes(t))) continue;
      } else {
        // Sin ninguna pista de identidad, mejor fallar que agarrar
        // el archivo de otra tarea concurrente.
        continue;
      }

      const full = path.join(dir, f);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < sinceMs) continue;
        if (stat.mtimeMs > bestTime) {
          bestTime = stat.mtimeMs;
          best = full;
        }
      } catch {}
    }
    return best;
  }

  async download(youtubeUrl, destination, signal = null, { sabrPredicted = false } = {}) {
    return this.#withEgressRetry(
      () => this.#run(youtubeUrl, destination, "url", {}, signal, { sabrPredicted }),
      "descarga por URL",
    );
  }

  /**
   * [#5] Búsqueda de candidatos — AHORA ASYNC.
   * Antes usaba execFileSync, que bloquea el event loop entero mientras
   * corre (hasta 60s), impidiendo que el segundo worker de la cola
   * arranque y congelando logs/timers. Ahora usa Process async.
   *
   * [#MEJORA-CACHE] Envuelto con disco-caché: si la misma query ya se
   * buscó en los últimos N días, se devuelve el resultado cacheado sin
   * invocar yt-dlp.
   */
  #cachedCandidates(query, count = 8, source = "ytsearch") {
    if (!this.#diskCache) return null;
    const hit = this.#diskCache.get(`search::${source}::${count}::${query}`);
    return Array.isArray(hit) && hit.length > 0 ? hit : null;
  }

  async #searchCandidates(query, count = 5, signal = null, source = "ytsearch", searchState = null) {
    // [#MEJORA-CACHE] Chequear disco-caché primero.
    const cacheKey = `search::${source}::${count}::${query}`;
    const hit = this.#cachedCandidates(query, count, source);
    if (hit) {
      if (searchState) searchState.fromCache = true;
      this.#logger.debug(`  💾 Búsqueda en disco-caché: "${query}"`);
      return hit;
    }
    if (searchState) searchState.fromCache = false;

    // Caché sí (no toca YouTube); red no si el circuito está
    // abierto. Así una búsqueda Music bot-check no se repite como
    // ytsearch ni al revés en la misma corrida/proceso.
    const poTokenStatus = await this.#assertBotCheckClosed(
      source === "ytmusic" ? "ytmusic-search" : "ytsearch", signal,
    );
    this.#logger.info(
      `  ↪ Ruta ${source === "ytmusic" ? "YouTube Music (yt-dlp)" : "ytsearch (yt-dlp)"}; PO token ${poTokenStatus.available ? `activo provider ${poTokenStatus.providerVersion ?? "?"} / plugin ${poTokenStatus.pluginVersion ?? "?"}` : `inactivo (${poTokenStatus.reasonCode})`}.`,
    );
    const args = buildSearchArgs(query, count, {
      cookiesPath: this.#getCookiesPath(),
      forceIpv4: this.#config.get("spotify.force_ipv4", true),
      source,
      poTokenArgs: poTokenStatus.extractorArgs,
      proxyUrl: this.#proxyUrl(),
    });

    let stdout;
    try {
      const proc = this.#ytDlpProcess(args);
      const result = await proc.run({ timeoutMs: 60_000, signal });
      stdout = result.stdout;
    } catch (err) {
      // Bot-check no es "Music caído" ni "0 candidatos": se tipa,
      // abre el circuito y corta la pista. Seguir con la siguiente
      // query era justo el martilleo que agravó el caso real.
      if (isBotCheckError(err)) {
        // Music usa el extractor youtube:music:search_url: su
        // bot-check no prueba que ytsearch con PO token también
        // esté bloqueado. No abrir circuito todavía; el llamador
        // hace un fallback acotado a ytsearch. Solo si ese también
        // choca se abre el circuito.
        if (source === "ytmusic") {
          this.#ytMusicSupported = false;
          if (searchState) searchState.musicBotCheck = true;
          this.#logger.warn(
            `  ⚠️ YouTube Music bot-check; fallback acotado a ytsearch con PO token ${this.#poTokenStatus?.available ? "activo" : "inactivo"}, sin abrir circuito todavía.`,
          );
          return [];
        }
        throw this.#openBotCheck("ytsearch", err);
      }
      // [#FIX-YTDLP-ERR] yt-dlp escribe avisos (p. ej. "Deprecated Feature")
      // en stderr ANTES del error real; tomar la primera línea haría creer
      // que el aviso es la causa. Se filtran esas líneas y se muestra la
      // primera línea útil.
      const msg = String(err.message || err)
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("Deprecated Feature"))
        .join(" | ");
      if (source === "ytmusic") {
        this.#ytMusicSupported = false;
        this.#logger.warn(
          `  ⚠️ Búsqueda en YouTube Music falló (${msg || err}): se sigue solo con ytsearch.`,
        );
        return [];
      }
      this.#logger.warn(
        `  ⚠️ Búsqueda de candidatos falló: ${msg || err}`,
      );
      return [];
    }

    const candidates = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes("|||")) continue;
      const parts = trimmed.split("|||");
      if (parts.length < 4) continue;
      const [id, title, duration, uploader, abr, acodec, album, artist, channelId] =
        parts;
      candidates.push({
        id: id?.trim() || "",
        title: title?.trim() || "",
        duration: duration === "NA" ? null : parseFloat(duration) || null,
        uploader: uploader?.trim() === "NA" ? "" : uploader?.trim() || "",
        // [#FASE2-M2] Bitrate/códec del stream cuando yt-dlp los
        // reporta ("NA" en --flat-playlist -> null, sin puntuar).
        abr:
          abr === undefined || abr === "NA" ? null : parseFloat(abr) || null,
        acodec: acodec && acodec !== "NA" ? acodec.trim() : null,
        // [#VERSION-ORIGINAL] Album/artista que yt-dlp conoce del
        // candidato (en --flat-playlist suelen venir NA; en probeUrl
        // si vienen). NA -> null, sin puntuar.
        album: album && album.trim() !== "NA" ? album.trim() : null,
        artist: artist && artist.trim() !== "NA" ? artist.trim() : null,
        // [#MEJORAS-26] channel_id en la misma búsqueda (sin sondeo
        // extra): llave estable de reputación. Cachés viejos sin el
        // campo caen al nombre normalizado.
        channel_id:
          channelId && channelId.trim() !== "NA" ? channelId.trim() : null,
      });
    }

    // [#MEJORA-CACHE] Guardar en disco-caché (solo resultados no vacíos,
    // para no envenenar el caché con fallos transitorios).
    if (this.#diskCache && candidates.length > 0) {
      this.#diskCache.set(cacheKey, candidates);
    }

    return candidates;
  }

  #scoreCandidate(candidate, meta) {
    return scoreCandidate(candidate, meta);
  }

  async searchAndDownload(trackName, destination, meta = {}, signal = null) {
    return this.#withEgressRetry(
      () => this.#searchAndDownloadOnce(trackName, destination, meta, signal),
      `búsqueda/descarga de "${trackName}"`,
    );
  }

  // [#ORQUESTADOR-PARALELO] Evaluación de YouTube sin descargar:
  // escalera de queries + caché + early-stop, extraída tal cual de
  // #searchAndDownloadOnce. El camino viejo la llama y luego
  // descarga con #downloadEvaluated; el orquestador la llama vía
  // search() y decide con el veredicto. No invalida el caché.
  async #evaluateCandidatesInternal(trackName, meta = {}, signal = null) {
    const effectiveMeta = buildEffectiveMeta(trackName, meta);
    const { clean } = effectiveMeta;
    // [#MEJORAS-26] Una muestra de reputación por canal en esta
    // pista, aunque se intenten varios candidatos suyos. Si la
    // pista muere por rate-limit/abort/techo, lo acumulado no se
    // vuelca: perder una muestra es conservador, castigar de más no.
    const outcomeSession = this.#trackOutcomeSession();

    // [#MEJORAS-17] Techo por pista (solo servidor): el config del
    // job lo inyecta el runner (server.max_track_search_ms); en el
    // CLI el default es null = sin techo, sin cambio de conducta.
    // Se comprueba entre fases (búsqueda, probe, descarga, ampliación
    // SABR): un intento en curso ya tiene su propio timeout (yt-dlp
    // 5 min, búsqueda 60 s, probe 25 s) y la cola del orquestador
    // mata el proceso al vencer el mismo techo, así que el peor caso
    // por pista es el techo, no techo + intento. Basura en config
    // (no número) = sin techo, nunca un fallo raro a mitad de pista.
    const ceilingMs = (() => {
      const raw = this.#config.get("server.max_track_search_ms", null);
      return typeof raw === "number" && Number.isFinite(raw) && raw > 0
        ? raw
        : null;
    })();
    const searchStartedAt = Date.now();
    const ceilingLabel =
      ceilingMs === null
        ? null
        : ceilingMs >= 60_000
          ? `${Math.round(ceilingMs / 60_000)} min`
          : ceilingMs >= 1000
            ? `${Math.round(ceilingMs / 1000)} s`
            : `${ceilingMs} ms`;
    const throwIfCeilingExceeded = () => {
      if (ceilingMs === null) return;
      if (Date.now() - searchStartedAt < ceilingMs) return;
      const msg = `Techo de búsqueda por pista agotado (${ceilingLabel}): "${clean}" no se descargó a tiempo`;
      this.#logger.warn(`     ⏱ ${msg}`);
      throw new AppError(msg, "TRACK_SEARCH_TIMEOUT");
    };

    const queries = this.#buildQueries(effectiveMeta);

    // [#FIX2-POOL] Pool de candidatos entre queries. Antes, la primera
    // query con un candidato aceptable ganaba aunque fuera un re-upload
    // y la query 2 trajera el vídeo oficial (el oficial ni se llegaba
    // a ver). Ahora se acumulan los candidatos de todas las queries y
    // solo se para antes de tiempo si el mejor aceptable es oficial.
    const pooled = new Map(); // videoId -> candidate
    let best = null; // { candidate, score, authority }
    const poAtStart = await this.#refreshPoToken("search", { assertCircuit: false });
    this.#logger.info(
      `  🔐 Inicio búsqueda/descarga: PO token ${poAtStart.available ? `activo (${poAtStart.url}, provider ${poAtStart.providerVersion ?? "?"} / plugin ${poAtStart.pluginVersion ?? "?"})` : `inactivo (${poAtStart.reasonCode})`}; ruta inicial ${queries[0]?.source === "ytmusic" ? "YouTube Music" : "ytsearch"}.`,
    );
    // Candidatos conocidos antes de tocar YouTube Music: si la
    // caché ya trae Topic/oficial exacto, no hay búsqueda de red.
    for (const { query, source } of queries) {
      for (const c of this.#cachedCandidates(query, 8, source) ?? []) {
        if (c.id && !pooled.has(c.id)) pooled.set(c.id, c);
      }
    }
    let skipSearchLoop = false;
    let earlyStopped = false;
    if (pooled.size > 0) {
      const cachedScored = this.#annotate(
        [...pooled.values()].map((c) => ({ candidate: c, score: this.#scoreCandidate(c, effectiveMeta) })),
        effectiveMeta,
      );
      best = selectBestCandidate(cachedScored, effectiveMeta);
      const bestIsTopic = best?.authority === 2 && TOPIC_RE.test(best.candidate.uploader || "");
      const bestExactOfficial = best?.authority === 3 && !isMusicVideoCandidate(best.candidate, effectiveMeta) && effectiveMeta.duration && best.candidate.duration && Math.abs(best.candidate.duration - effectiveMeta.duration) <= 2;
      if (best && !unexpectedFeatArtists(best.candidate, effectiveMeta).length && (bestIsTopic || bestExactOfficial || isSufficientSearchCandidate(best, effectiveMeta))) {
        skipSearchLoop = true;
        earlyStopped = true;
        this.#logger.info(`  💾 Candidato conocido en caché (${best.candidate.title} — ${best.candidate.uploader || "?"}); se salta YouTube Music y se va a descarga directa.`);
      } else {
        this.#logger.info(`  💾 ${pooled.size} candidato(s) conocidos en caché precargados antes de buscar.`);
      }
    }
    let musicBotFallbackBudget = null;
    let nextQueryIndex = 0;
    const runSearchQueries = async () => {
    for (; nextQueryIndex < queries.length; nextQueryIndex++) {
      const { query, source } = queries[nextQueryIndex];
      throwIfCeilingExceeded();
      this.#logger.info(
        `  🔎 Buscando${source === "ytmusic" ? " en YouTube Music" : ""}: "${query}"`,
      );
      const cached = this.#cachedCandidates(query, 8, source);
      if (musicBotFallbackBudget !== null && musicBotFallbackBudget <= 0 && !cached) {
        this.#logger.warn(`     ⏭ Fallback ytsearch acotado agotado; no se siguen queries de red tras bot-check de Music.`);
        nextQueryIndex = queries.length;
        return;
      }
      const searchState = {};
      const candidates = await this.#searchCandidates(query, 8, signal, source, searchState);
      if (searchState.musicBotCheck) musicBotFallbackBudget = 2;
      else if (musicBotFallbackBudget !== null && source === "ytsearch" && !searchState.fromCache) musicBotFallbackBudget--;

      if (candidates.length === 0) {
        this.#logger.warn(`     ⚠️ 0 candidatos. Probando siguiente query.`);
        continue;
      }

      // [#FIX-SCORE] Dedup: yt-dlp puede devolver el mismo videoId en
      // dos formatos distintos.
      for (const c of candidates) {
        if (c.id && !pooled.has(c.id)) pooled.set(c.id, c);
      }

      const scored = this.#annotate(
        [...pooled.values()].map((c) => ({
          candidate: c,
          score: this.#scoreCandidate(c, effectiveMeta),
        })),
        effectiveMeta,
      );

      this.#logger.info(`     📋 ${pooled.size} candidatos acumulados:`);
      for (const { candidate, score } of scored.slice(0, 3)) {
        const reason = candidateRejectionReason(
          candidate,
          effectiveMeta,
          score,
        );
        const auth = uploaderAuthority(candidate, effectiveMeta);
        const unexpected = unexpectedFeatArtists(candidate, effectiveMeta);
        const quality = formatCandidateQuality(candidate);
        const tag = [
          unexpected.length > 0
            ? `feat no pedido: ${unexpected.join(", ")}`
            : auth === 3
              ? "oficial"
              : auth === 2
                ? "topic/vevo"
                : auth === 1
                  ? "artista?"
                  : "",
          isMusicVideoCandidate(candidate, effectiveMeta) ? "video" : "",
          quality || "",
        ]
          .filter(Boolean)
          .join(" · ");
        this.#logger.info(
          `       [${score.toFixed(0).padStart(4)}] ${candidate.title} — ${candidate.uploader || "?"} (${candidate.duration ?? "?"}s)${tag ? ` [${tag}]` : ""}${reason ? ` ✖ ${reason}` : ""}`,
        );
      }

      // [#FIX-MIX] Solo se descarga si el mejor candidato pasa TODAS
      // las reglas (no-mix, artista, título, duración, score mínimo).
      // Antes bastaba con score >= 0: un mix con el título completo
      // ganaba y se descargaba música que nadie pidió.
      best = selectBestCandidate(scored, effectiveMeta);
      if (!best) {
        const top = scored[0];
        this.#logger.warn(
          `     ⏭ Ningún candidato aceptable (mejor: "${top?.candidate.title}" — ${top ? candidateRejectionReason(top.candidate, effectiveMeta, top.score) : "sin candidatos"}). Probando siguiente query.`,
        );
        continue;
      }

      // [#VERSION-ORIGINAL] Solo se corta la busqueda con el Topic
      // (audio del album) o canal propio con duracion casi exacta.
      // Un video oficial/Vevo puede ser otra version (sin la voz
      // invitada, intro distinto): se sigue buscando el Topic en las
      // demas queries antes de conformarse.
      const bestIsTopic =
        best.authority === 2 && TOPIC_RE.test(best.candidate.uploader || "");
      const bestExactOfficial =
        best.authority === 3 &&
        !isMusicVideoCandidate(best.candidate, effectiveMeta) &&
        effectiveMeta.duration &&
        best.candidate.duration &&
        Math.abs(best.candidate.duration - effectiveMeta.duration) <= 2;
      // [#FEAT-NO-PEDIDO] Un mejor con invitado extra no corta la
      // busqueda: en las siguientes queries puede aparecer la
      // version solo (Topic incluido).
      const bestHasUnexpected =
        unexpectedFeatArtists(best.candidate, effectiveMeta).length > 0;
      if (!bestHasUnexpected && (bestIsTopic || bestExactOfficial)) { nextQueryIndex++; return; }
      if (isSufficientSearchCandidate(best, effectiveMeta)) {
        earlyStopped = true;
        nextQueryIndex++;
        this.#logger.info(
          `     ✔ Candidato suficiente (${best.candidate.title} — ${best.candidate.uploader || "?"}, score ${best.score.toFixed(0)}, duración exacta): no se gastan más queries; a descarga directa.`,
        );
        return;
      }

      // Mejor aceptable no oficial: seguir buscando el oficial en la
      // siguiente query antes de conformarse con este.
      this.#logger.info(
        `     … mejor aceptable (${best.candidate.uploader}${isMusicVideoCandidate(best.candidate, effectiveMeta) ? ", video musical" : ""}), buscando audio del album/Topic en siguiente query.`,
      );
    }
    };
    let limitedError = null;
    let timeoutError = null;
    if (!skipSearchLoop) {
      try {
        await runSearchQueries();
      } catch (err) {
        // [#ORQUESTADOR-PARALELO] La evaluación no lanza por egress
        // limitado ni por techo: lo devuelve tipado para que el
        // llamador decida (el camino viejo lo re-lanza tal cual).
        if (
          err?.code === YOUTUBE_EGRESS_LIMITED ||
          err?.reasonCode === YOUTUBE_EGRESS_LIMITED ||
          isYoutubeBotCheckFailure(err)
        ) {
          limitedError = err;
        } else if (err?.code === "TRACK_SEARCH_TIMEOUT") {
          timeoutError = err;
        } else {
          throw err;
        }
      }
    }
    let finalScored = this.#annotate(
      [...pooled.values()].map((c) => ({
        candidate: c,
        score: this.#scoreCandidate(c, effectiveMeta),
      })),
      effectiveMeta,
    );
    return {
      effectiveMeta,
      clean,
      queries,
      pooled,
      finalScored,
      best,
      earlyStopped,
      outcomeSession,
      throwIfCeilingExceeded,
      limitedError,
      timeoutError,
    };
  }

  // [#ORQUESTADOR-PARALELO] Escalera de queries de YouTube, extraída
  // tal cual de #searchAndDownloadOnce: la evaluación y la
  // invalidación de caché reconstruyen exactamente las mismas.
  #buildQueries(effectiveMeta) {
    // [#CALIDAD-AUDIO] Artista sin comillas para las queries: el
    // nombre legal con comillas literales rompe la busqueda del
    // Topic/audio en YouTube.
    const plainArtist = String(effectiveMeta.artist || "").replace(/["“”]/g, "").trim();
    const plainTitle = String(effectiveMeta.title || effectiveMeta.clean).replace(/["“”]/g, "").trim();
    const queries = [
      // [#YTMUSIC] YouTube Music primero: su catalogo es el audio
      // del album, que ytsearch a veces no devuelve entre videos.
      // Mismo scoring; si la busqueda Music falla, se desactiva y
      // se sigue con ytsearch.
      ...(this.#ytMusicSupported
        ? [{ query: `${plainArtist} ${plainTitle}`.trim(), source: "ytmusic" }]
        : []),
      `${plainArtist} ${plainTitle} official audio`.trim(),
      // [#VERSION-ORIGINAL] Query directa al Topic: el audio del
      // album a veces no entra en el top-5 de las queries genericas
      // y el pool se conformaba con un re-upload exacto.
      `${plainArtist} ${plainTitle} topic`.trim(),
      ...(effectiveMeta.album
        ? [`${plainArtist} ${plainTitle} ${effectiveMeta.album}`.trim()]
        : []),
      `${plainArtist} ${plainTitle} audio`.trim(),
      `${plainArtist} ${plainTitle}`.trim(),
      effectiveMeta.clean,
    ];
    // [#FIX2-SEARCH] Query extra solo con el título: hay pistas
    // ("Fanática Sensual") cuyas 3 queries devuelven 0 candidatos.
    const titleOnly = (effectiveMeta.title || "").trim();
    if (titleOnly && titleOnly !== effectiveMeta.clean) queries.push(titleOnly);
    // [#FASE0-ALIAS] Query con el alias corto ("Banda MS A Lo Mejor"):
    // YouTube indexa el nombre corto, no el legal de Spotify. Solo se
    // agrega si el alias difiere, y va antes de titleOnly en la
    // practica porque el pool corta al encontrar oficial.
    const alias = artistNameVariants(effectiveMeta).find(
      (a) => a !== normalizeForMatch(effectiveMeta.artist || ""),
    );
    if (alias && effectiveMeta.title)
      queries.splice(2, 0, `${alias} ${effectiveMeta.title}`);
    const seenQueries = new Set();
    const uniqueQueries = [];
    for (const item of queries) {
      const entry =
        typeof item === "string" ? { query: item, source: "ytsearch" } : item;
      if (!entry.query) continue;
      const key = `${entry.source}::${entry.query}`;
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      uniqueQueries.push(entry);
    }
    queries.length = 0;
    queries.push(...uniqueQueries);
    return queries;
  }

  // [#ORQUESTADOR-PARALELO] Descarga del mejor del pool (o sus
  // alternos SABR), extraída tal cual de #searchAndDownloadOnce.
  // `evaluation` es lo que devolvió #evaluateCandidatesInternal.
  async #downloadEvaluated(evaluation, destination, signal) {
    const {
      effectiveMeta,
      clean,
      queries,
      pooled,
      finalScored,
      outcomeSession,
      throwIfCeilingExceeded,
    } = evaluation;
    // [#PROBE-CALIDAD] La busqueda plana no expone abr: sondear los
    // mejores candidatos de version correcta y re-puntuar con la
    // calidad real antes de descargar. Fallo de probe = orden
    // actual, nunca rompe la descarga.
    // Fase 0: sin probe previo. El candidato suficiente se descarga
    // directo; ffprobe verifica el archivo ya bajado, sin gastar
    // otra extracción contra YouTube antes de descargar.
    throwIfCeilingExceeded();
    let cacheInvalidated = false;
    const outcome = await downloadWithCandidateFallback(
      finalScored,
      effectiveMeta,
      async (entry) => {
        const { candidate, score } = entry;
        throwIfCeilingExceeded();
        const quality = formatCandidateQuality(candidate);
        this.#logger.info(
          `     ✔ Elegido: "${candidate.title}" (score ${score.toFixed(0)}${quality ? `, ${quality}` : ", calidad no expuesta por yt-dlp"})`,
        );
        this.#logReputation(entry);
        const unexpected = unexpectedFeatArtists(candidate, effectiveMeta);
        if (unexpected.length > 0) {
          this.#logger.warn(
            `     ⚠️ El elegido trae invitado(s) que Spotify no pide (${unexpected.join(", ")}): no hubo version sin ese invitado entre los aceptables.`,
          );
        }
        return this.#run(
          `https://www.youtube.com/watch?v=${candidate.id}`,
          destination,
          `search "${clean}" → ${candidate.id}`,
          effectiveMeta,
          signal,
          { sabrPredicted: candidate.sabrOnly === true },
        );
      },
      {
        onSuccess: (entry, result) => {
          this.#recordAttemptSuccess(entry, result, outcomeSession);
          outcomeSession.flush();
        },
        onDeferred: (entry) => this.#recordDeferredSabr(entry),
        onFailure: (entry, err, attempt) => {
          const { candidate } = entry;
          this.#recordAttemptFailure(entry, err, outcomeSession);
          this.#logger.warn(
            `     ⚠️ Descarga del elegido falló (intento ${attempt}/${MAX_CANDIDATE_DOWNLOAD_ATTEMPTS}, ${candidate.id}): ${err.message.split("\n")[0]}. Probando siguiente aceptable del pool.`,
          );
          if (this.#diskCache && !cacheInvalidated) {
            cacheInvalidated = true;
            for (const q of queries) this.#diskCache.delete(`search::${q.source}::8::${q.query}`);
          }
          pooled.delete(candidate.id);
        },
      },
    );
    if (outcome.result) {
      // [#WEB-PROGRESS] La autoridad del elegido viaja al orquestador.
      return {
        ...outcome.result,
        authority: uploaderAuthority(outcome.entry.candidate, effectiveMeta),
        uploader: outcome.entry.candidate.uploader ?? null,
      };
    }
    let sabrFailure = outcome.sabrFailure;
    let downloadFailure = outcome.lastError || null;
    let downloadAttempts = outcome.attempts || 0;

    // [#SABR-ALTERNO] Capa pool ampliado: el aceptable era SABR y el
    // pool no trajo otro descargable (o los intentos se agotaron).
    // Queries extra acotadas, mismas reglas estrictas, sin re-probar
    // IDs ya intentados. Si aparece alterno correcto, se descarga;
    // si no, manda el fallo SABR original y .bak se restaura arriba.
    if (!outcome.result && sabrFailure) {
      const expansionQueries = buildSabrExpansionQueries(
        effectiveMeta,
        queries,
      );
      this.#logger.warn(
        `     🛟 SABR sin alterno en el pool: ampliando busqueda con ${expansionQueries.length} query(s) extra acotadas.`,
      );
      const tried = new Set([
        ...(outcome.triedIds || []),
        ...(outcome.skippedIds || []),
      ]);
      const expanded = new Map();
      for (const { query, source } of expansionQueries) {
        throwIfCeilingExceeded();
        this.#logger.info(`  🔎 Buscando (ampliacion SABR): "${query}"`);
        const candidates = await this.#searchCandidates(
          query,
          12,
          signal,
          source,
        );
        for (const c of candidates) {
          if (c.id && !tried.has(c.id) && !expanded.has(c.id))
            expanded.set(c.id, c);
        }
      }
      const expandedScored = this.#annotate(
        [...expanded.values()].map((c) => ({
          candidate: c,
          score: this.#scoreCandidate(c, effectiveMeta),
        })),
        effectiveMeta,
      );
      const acceptableExpanded = expandedScored.filter(
        ({ candidate, score }) =>
          isAcceptableCandidate(candidate, effectiveMeta, score) &&
          extraTitleWords(candidate, effectiveMeta).length === 0,
      );
      this.#logger.info(
        `     🛟 Ampliacion SABR: ${expanded.size} candidato(s) nuevos, ${acceptableExpanded.length} aceptable(s) con reglas estrictas.`,
      );
      if (acceptableExpanded.length > 0) {
        const expandedOutcome = await downloadWithCandidateFallback(
          expandedScored,
          effectiveMeta,
          async (entry) => {
            const { candidate, score } = entry;
            throwIfCeilingExceeded();
            this.#logger.info(
              `     ✔ Elegido (ampliacion SABR): "${candidate.title}" (score ${score.toFixed(0)})`,
            );
            this.#logReputation(entry);
            return this.#run(
              `https://www.youtube.com/watch?v=${candidate.id}`,
              destination,
              `search "${clean}" → ${candidate.id} (ampliacion SABR)`,
              effectiveMeta,
              signal,
              { sabrPredicted: candidate.sabrOnly === true },
            );
          },
          {
            limit: MAX_SABR_EXPANSION_DOWNLOADS,
            onSuccess: (entry, result) => {
              this.#recordAttemptSuccess(entry, result, outcomeSession);
              outcomeSession.flush();
            },
            onDeferred: (entry) => this.#recordDeferredSabr(entry),
            onFailure: (entry, err, attempt) => {
              const { candidate } = entry;
              this.#recordAttemptFailure(entry, err, outcomeSession);
              this.#logger.warn(
                `     ⚠️ Alterno SABR fallo (intento ${attempt}/${MAX_SABR_EXPANSION_DOWNLOADS}, ${candidate.id}): ${err.message.split("\n")[0]}`,
              );
              if (err?.sabrOnly) sabrFailure = err;
            },
          },
        );
        downloadAttempts += expandedOutcome.attempts || 0;
        if (expandedOutcome.lastError)
          downloadFailure = expandedOutcome.lastError;
        if (expandedOutcome.result) {
          return {
            ...expandedOutcome.result,
            authority: uploaderAuthority(
              expandedOutcome.entry.candidate,
              effectiveMeta,
            ),
            uploader: expandedOutcome.entry.candidate.uploader ?? null,
          };
        }
      }
    }

    // [#FASE2-M4] Antes aquí había un último intento que re-buscaba
    // `${clean} official audio` con count 1: la misma query que
    // queries[0], solo con otra clave de caché. Si las 5 queries ya
    // pasaron por scoring y ninguna dio un candidato aceptable, esa
    // re-búsqueda no podía cambiar el resultado. Ahora: se invalida el
    // caché de búsqueda para todas las queries (la lista pudo cambiar
    // en YouTube y el siguiente run merece datos frescos) y se falla
    // con el motivo real: sin candidatos o sin match aceptable (el
    // motivo es el del mejor candidato que quedó en el pool).
    // Bot-check: la caché de búsqueda sigue válida (el candidato
    // era correcto); borrarla obligaría a re-buscar al reintentar.
    if (downloadFailure && isYoutubeBotCheckFailure(downloadFailure)) {
      outcomeSession.flush();
      throw downloadFailure;
    }
    for (const q of queries) {
      this.#diskCache.delete(`search::${q.source}::8::${q.query}`);
    }
    outcomeSession.flush();
    // [#FASE7-SABR] El mejor candidato era el correcto pero su vídeo es
    // SABR-only: el motivo real no es "sin match".
    if (sabrFailure) throw sabrFailure;
    // [#MEJORAS-26] Hubo candidato elegido e intentos reales: el
    // motivo es el fallo de descarga (bot/SABR/red), no el rechazo
    // de otro candidato que quedó en el pool ("artista no coincide"
    // mentía en Cumbia tras 3 bot-checks del canal oficial). Se
    // conserva el código YTDLP_NO_MATCH que ya espera el resto.
    if (downloadFailure) {
      const firstLine = String(downloadFailure.message || downloadFailure)
        .split("\n")[0]
        .trim();
      throw new AppError(
        `Descarga falló para "${clean}" tras ${downloadAttempts} intento(s): ${firstLine}`,
        "YTDLP_NO_MATCH",
      );
    }
    if (pooled.size === 0) {
      throw new AppError(`Sin candidatos para "${clean}"`, "YTDLP_NO_MATCH");
    }
    const topLeft = this.#annotate(
      [...pooled.values()].map((c) => ({
        candidate: c,
        score: this.#scoreCandidate(c, effectiveMeta),
      })),
      effectiveMeta,
    )[0];
    const rejection = topLeft
      ? candidateRejectionReason(topLeft.candidate, effectiveMeta, topLeft.score)
      : null;
    throw new AppError(
      `Sin match aceptable para "${clean}"${rejection ? `: ${rejection}` : ""}`,
      "YTDLP_NO_MATCH",
    );
  }

  async #searchAndDownloadOnce(trackName, destination, meta = {}, signal = null) {
    const evaluation = await this.#evaluateCandidatesInternal(trackName, meta, signal);
    if (evaluation.limitedError) throw evaluation.limitedError;
    if (evaluation.timeoutError) throw evaluation.timeoutError;
    return this.#downloadEvaluated(evaluation, destination, signal);
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule (DESIGN §2.8):
  // evaluar sin descargar. Devuelve el veredicto normalizado
  // {source, outcome, best, sufficient, acceptable, durationDiff,
  // promisedBitrateKbps, score, authority, nextAttemptAt, egressId,
  // reasonCode, rejection}. `meta` trae trackName (o artist+title)
  // y el resto de campos de Spotify. Nunca lanza por "sin match"
  // (eso es outcome "evaluated" con best null); solo lanza por
  // abort/cancelación. No invalida el caché: solo la descarga
  // fallida lo invalida (R2).
  async search(meta = {}, { signal = null } = {}) {
    const trackName = meta.trackName || `${meta.artist || ""} - ${meta.title || ""}`.trim();
    const evaluation = await this.#evaluateCandidatesInternal(trackName, meta, signal);
    if (evaluation.limitedError) {
      const status = this.botCheckStatus();
      return {
        source: "youtube",
        outcome: "limited",
        best: null,
        sufficient: false,
        acceptable: false,
        durationDiff: null,
        promisedBitrateKbps: null,
        score: null,
        authority: null,
        nextAttemptAt: evaluation.limitedError.nextAttemptAt ?? status.nextAttemptAt ?? null,
        egressId: evaluation.limitedError.egressId ?? status.egressId ?? null,
        reasonCode: YOUTUBE_EGRESS_LIMITED,
        rejection: null,
      };
    }
    if (evaluation.timeoutError) {
      return {
        source: "youtube",
        outcome: "timeout",
        best: null,
        sufficient: false,
        acceptable: false,
        durationDiff: null,
        promisedBitrateKbps: null,
        score: null,
        authority: null,
        nextAttemptAt: null,
        egressId: null,
        reasonCode: "TRACK_SEARCH_TIMEOUT",
        rejection: null,
      };
    }
    const { effectiveMeta, best } = evaluation;
    if (!best) {
      const topLeft = evaluation.finalScored?.[0] ?? null;
      const rejection = topLeft
        ? candidateRejectionReason(topLeft.candidate, effectiveMeta, topLeft.score)
        : null;
      return {
        source: "youtube",
        outcome: "evaluated",
        best: null,
        sufficient: false,
        acceptable: false,
        durationDiff: null,
        promisedBitrateKbps: null,
        score: null,
        authority: null,
        nextAttemptAt: null,
        egressId: null,
        reasonCode: "YTDLP_NO_MATCH",
        rejection,
      };
    }
    const durationDiff =
      effectiveMeta.duration && best.candidate.duration
        ? Math.abs(best.candidate.duration - effectiveMeta.duration)
        : null;
    return {
      source: "youtube",
      outcome: "evaluated",
      best: best.candidate,
      sufficient: isSufficientSearchCandidate(best, effectiveMeta),
      acceptable: true,
      durationDiff,
      promisedBitrateKbps: promisedBitrateKbpsFor("youtube", best.candidate),
      score: best.score,
      authority: best.authority ?? uploaderAuthority(best.candidate, effectiveMeta),
      nextAttemptAt: null,
      egressId: this.#activeEgress?.id ?? null,
      reasonCode: null,
      rejection: null,
    };
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule: descargar UN
  // candidato ya evaluado a su temporal propio. Nunca escribe en
  // destino. La verificación ffprobe y el re-etiquetado ya ocurren
  // en #runOnce, como en el camino viejo. Lanza el AppError tipado
  // en fallo (bot-check incluido: el orquestador decide el
  // subcampeón). Registra el intento en la reputación de canales
  // con el mismo criterio que el camino viejo (bot-check,
  // rate-limit, abort y techo no cuentan como fallo del canal).
  // Se llama downloadCandidate (no download) porque download(url)
  // ya existe para la fase por URL y no se toca.
  async downloadCandidate(candidate, stagingDir, meta = {}, { signal = null } = {}) {
    const trackName = meta.trackName || `${meta.artist || ""} - ${meta.title || ""}`.trim();
    const effectiveMeta = buildEffectiveMeta(trackName, meta);
    const entry = {
      candidate,
      score: this.#scoreCandidate(candidate, effectiveMeta),
      authority: uploaderAuthority(candidate, effectiveMeta),
    };
    const outcomeSession = this.#trackOutcomeSession();
    try {
      const result = await this.#run(
        `https://www.youtube.com/watch?v=${candidate.id}`,
        stagingDir,
        `search "${effectiveMeta.clean}" → ${candidate.id}`,
        effectiveMeta,
        signal,
        { sabrPredicted: candidate.sabrOnly === true },
      );
      this.#recordAttemptSuccess(entry, result, outcomeSession);
      outcomeSession.flush();
      return {
        ...result,
        authority: entry.authority,
        uploader: candidate.uploader ?? null,
        candidate,
      };
    } catch (err) {
      this.#recordAttemptFailure(entry, err, outcomeSession);
      outcomeSession.flush();
      throw err;
    }
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule: confirmar al
  // ganador moviendo el temporal a destino con el nombre canónico
  // (el que #run ya le puso). El re-etiquetado ya ocurrió en
  // #runOnce, así que aquí no se re-etiqueta. Devuelve {file}.
  async commit(stagingFile, destination, meta = {}) {
    const file = path.join(destination, path.basename(stagingFile));
    fs.mkdirSync(destination, { recursive: true });
    if (path.resolve(stagingFile) !== path.resolve(file)) {
      await renameWithRetry(stagingFile, file);
    }
    return { file };
  }

  // [#ORQUESTADOR-PARALELO] Invalida el caché de búsqueda de una
  // pista (todas sus queries): solo la descarga fallida lo invalida,
  // una vez por pista (R2). La evaluación nunca lo toca. Devuelve
  // cuántas claves se borraron.
  invalidateSearchCache(trackName, meta = {}) {
    if (!this.#diskCache) return 0;
    const effectiveMeta = buildEffectiveMeta(trackName, meta);
    const queries = this.#buildQueries(effectiveMeta);
    let deleted = 0;
    for (const q of queries) {
      if (this.#diskCache.delete(`search::${q.source}::8::${q.query}`)) deleted++;
    }
    return deleted;
  }

  // [#FASE2-A3] Sondea una URL de YouTube sin descargar: devuelve la
  // metadata mínima para puntuarla antes de bajarla (la usa
  // urlFallbackPhase en el orchestrator). null si no se pudo leer.
  async probeUrl(youtubeUrl, signal = null, timeoutMs = 60_000) {
    return this.#withEgressRetry(
      () => this.#probeUrlOnce(youtubeUrl, signal, timeoutMs),
      "probe",
    );
  }

  async #probeUrlOnce(youtubeUrl, signal = null, timeoutMs = 60_000) {
    const poTokenStatus = await this.#assertBotCheckClosed("probe", signal);
    const cookies = this.#getCookiesPath();
    const args = buildProbeArgs(youtubeUrl, {
      cookiesPath: cookies,
      forceIpv4: this.#config.get("spotify.force_ipv4", true),
      poTokenArgs: poTokenStatus.extractorArgs,
      proxyUrl: this.#proxyUrl(),
    });
    this.#logger.info(
      `  🔬 Probe yt-dlp explícito: cliente default, salida ${this.#activeEgress?.id ?? "direct"}.`,
    );
    // [#FIX-IPV4] Process.run estatico no existe (la API es de
    // instancia): probeUrl lanzaba TypeError siempre y el scoring
    // previo de urlFallbackPhase nunca sondeaba nada (fail-open
    // silencioso). Ahora instancia real, con timeout y señal.
    let result;
    try {
      result = await this.#ytDlpProcess(args).run({
      timeoutMs,
      signal,
    });
    } catch (err) {
      if (isBotCheckError(err)) throw this.#openBotCheck("probe", err);
      // [#SABR-ALTERNO] Probe que choca SABR: marcar, no explotar.
      const text = err?.tail || err?.stderr || err?.message || "";
      if (isSabrOnlyError(text))
        return { id: null, title: "", duration: null, uploader: "", channel_id: null, abr: null, acodec: null, ext: null, album: null, artist: null, description: null, sabrOnly: true };
      throw err;
    }
    if (!result.stdout) return null;
    let info;
    try {
      info = JSON.parse(result.stdout.trim());
    } catch {
      return null;
    }
    // [#PROBE-CALIDAD] Calidad real: mejor formato solo-audio del
    // dump-json; info.abr de nivel superior suele ser null.
    const bestFormat = pickBestAudioFormat(info.formats);
    // [#SABR-ALTERNO] Dump-json sin ningun formato de audio (solo
    // imagenes/storyboards) = SABR en la practica: se marca para no
    // bloquear la seleccion y ampliar pool si hace falta.
    const sabrOnly =
      Array.isArray(info.formats) && info.formats.length > 0 && !bestFormat;
    return {
      sabrOnly,
      id: info.id ?? null,
      title: info.title ?? "",
      duration:
        typeof info.duration === "number" ? info.duration : null,
      uploader: info.uploader ?? "",
      channel_id: info.channel_id ?? info.uploader_id ?? null,
      abr:
        bestFormat?.abr ??
        (typeof info.abr === "number" ? info.abr : null),
      acodec: bestFormat?.acodec ?? info.acodec ?? null,
      ext: bestFormat?.ext ?? null,
      album: info.album ?? null,
      artist: info.artist ?? null,
      description: info.description ?? null,
    };
  }
}
