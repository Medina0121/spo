// src/deezer/enrichMetadata.js
// [#ENRIQUECIMIENTO-DEEZER] La metadata sin spotdl (Pathfinder/embed)
// no trae ISRC, géneros ni compositor. Se recuperan de la API
// pública de Deezer (sin cuenta, solo lectura de metadata; Deezer
// como fuente de DESCARGA sigue deshabilitado). Fase opcional y
// separada: nunca bloquea descarga ni auditoría; si Deezer falla o
// no calza estricto, los tags quedan como hoy.
//
// Un ISRC equivocado es peor que ninguno: el match exige título sin
// palabras extra (extraTitleWords), sin invitado no pedido
// (unexpectedFeatArtists), artista calzando y duración ±3 s. Ante
// duda no se enriquece y se loguea el motivo.
import fetch from "node-fetch";
import {
  normalizeForMatch,
  artistNameVariants,
  extraTitleWords,
  unexpectedFeatArtists,
} from "../spotify/YtDlpFallback.js";

export const ENRICH_DURATION_TOLERANCE_S = 3;
const DEEZER_API = "https://api.deezer.com";
const REQUEST_TIMEOUT_MS = 8_000;
// Positivo: el ISRC de una grabación no cambia. Negativo: el
// catálogo de Deezer puede crecer, reintentar en 30 días.
const POSITIVE_TTL_MS = 365 * 24 * 3600 * 1000;
const NEGATIVE_TTL_MS = 30 * 24 * 3600 * 1000;

// Descriptores de versión: extraTitleWords los deja pasar porque en
// descarga penalizan en score, pero para ISRC una versión distinta
// es otra grabación. Si el candidato los trae y el título pedido
// no, descalifica.
const VERSION_WORDS = [
  "remix", "acustica", "acustico", "acoustic", "cover", "karaoke",
  "instrumental", "en vivo", "live", "unplugged", "remaster",
  "remastered", "remasterizado", "sped", "slowed", "nightcore",
  "mashup", "tributo", "tribute", "regrabada", "regrabado",
];

export const needsEnrichment = (track) =>
  !track?.isrc || !(track?.genres?.length) || !(track?.composer || track?.composers?.length);

const metaOf = (track) => ({
  title: track.name,
  artist: track.artist,
  artists: track.artists,
  album: track.album_name,
  duration: track.duration,
});

// Candidato Deezer -> forma que juzgan las reglas del motor. El
// invitado puede venir en title_version ("(feat. X)") o como
// contributor Featured en el detalle; en búsqueda solo hay artista
// principal, así que el título completo es la señal.
export const deezerCandidateOf = (item) => ({
  id: item?.id ?? null,
  title: [item?.title, item?.title_version].filter(Boolean).join(" ").trim(),
  artist: item?.artist?.name ?? "",
  duration: item?.duration ?? null,
  isrc: item?.isrc ?? null,
  albumId: item?.album?.id ?? null,
  albumTitle: item?.album?.title ?? null,
});

const artistMatches = (candidate, meta) => {
  const cand = normalizeForMatch(candidate.artist);
  if (!cand) return false;
  return artistNameVariants(meta).some(
    (a) => cand === a || cand.includes(a) || a.includes(cand),
  );
};

const versionMismatch = (candidate, meta) => {
  const candTitle = ` ${normalizeForMatch(candidate.title)} `;
  const targetTitle = ` ${normalizeForMatch(meta.title)} `;
  return VERSION_WORDS.filter(
    (w) => candTitle.includes(` ${w} `) && !targetTitle.includes(` ${w} `),
  );
};

// Devuelve { candidate } o { reason } por candidato rechazado.
// Puro y exportado para tests sin red.
export const judgeDeezerCandidate = (track, item) => {
  const candidate = deezerCandidateOf(item);
  const meta = metaOf(track);
  if (!candidate.title || !candidate.duration)
    return { candidate, reason: "candidato incompleto" };
  const diff = Math.abs(candidate.duration - (track.duration ?? 0));
  if (!track.duration || diff > ENRICH_DURATION_TOLERANCE_S)
    return { candidate, reason: `duración ${candidate.duration}s vs ${track.duration}s` };
  if (!artistMatches(candidate, meta))
    return { candidate, reason: `artista "${candidate.artist}" no calza` };
  const guests = unexpectedFeatArtists(candidate, meta);
  if (guests.length)
    return { candidate, reason: `invitado no pedido: ${guests.join(", ")}` };
  const extra = extraTitleWords(candidate, meta);
  if (extra.length)
    return { candidate, reason: `palabras extra en título: ${extra.join(", ")}` };
  const versions = versionMismatch(candidate, meta);
  if (versions.length)
    return { candidate, reason: `versión distinta: ${versions.join(", ")}` };
  // Cobertura: todas las palabras del título pedido presentes.
  const candWords = new Set(normalizeForMatch(candidate.title).split(" "));
  const missing = normalizeForMatch(track.name)
    .split(" ")
    .filter((w) => w.length > 2 && !candWords.has(w));
  if (missing.length)
    return { candidate, reason: `título no cubre: ${missing.join(", ")}` };
  return { candidate, reason: null };
};

// Elige entre los que pasan: menor diferencia de duración; si hay
// empate con ISRC distinto, ambiguo y no se enriquece.
export const pickDeezerMatch = (track, items) => {
  const judged = (items ?? []).map((item) => judgeDeezerCandidate(track, item));
  const ok = judged
    .filter((j) => !j.reason)
    .sort(
      (a, b) =>
        Math.abs(a.candidate.duration - track.duration) -
        Math.abs(b.candidate.duration - track.duration),
    );
  if (!ok.length)
    return { match: null, reasons: judged.map((j) => j.reason).filter(Boolean) };
  const best = ok[0].candidate;
  const tied = ok.filter(
    (j) =>
      Math.abs(j.candidate.duration - track.duration) ===
        Math.abs(best.duration - track.duration) &&
      j.candidate.isrc &&
      best.isrc &&
      j.candidate.isrc !== best.isrc,
  );
  if (tied.length)
    return { match: null, reasons: ["ambiguo: empate con ISRC distinto"] };
  return { match: best, reasons: [] };
};

const cacheKeyOf = (track) =>
  track.song_id
    ? `deezer-enrich::${track.song_id}`
    : `deezer-enrich::${normalizeForMatch(track.artist)}::${normalizeForMatch(track.name)}::${track.duration ?? ""}`;

const defaultFetchJson = async (url, signal) => {
  const res = await fetch(url, {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { "User-Agent": "spo (metadata enrichment)" },
  });
  if (!res.ok) throw new Error(`Deezer HTTP ${res.status}`);
  const data = await res.json();
  if (data?.error) throw new Error(`Deezer: ${data.error.message ?? "error"}`);
  return data;
};

const applyEnrichment = (track, fields) => {
  const applied = [];
  if (!track.isrc && fields.isrc) {
    track.isrc = fields.isrc;
    applied.push("isrc");
  }
  if (!(track.genres?.length) && fields.genres?.length) {
    track.genres = fields.genres;
    applied.push("género");
  }
  if (!(track.composer || track.composers?.length) && fields.composers?.length) {
    track.composers = fields.composers;
    track.composer = fields.composers.join(", ");
    applied.push("compositor");
  }
  return applied;
};

const enrichOne = async (track, { fetchJson, cache, logger, signal }) => {
  const key = cacheKeyOf(track);
  const cached = cache?.get(key);
  if (cached) {
    if (cached.fields) return applyEnrichment(track, cached.fields).length > 0;
    return false;
  }
  const query = `${track.artist ?? track.artists?.[0] ?? ""} ${track.name}`.trim();
  const search = await fetchJson(
    `${DEEZER_API}/search?q=${encodeURIComponent(query)}&limit=10`,
    signal,
  );
  const { match, reasons } = pickDeezerMatch(track, search?.data);
  if (!match) {
    logger?.debug(
      `  ℹ️ Sin enriquecimiento Deezer para "${track.artist} - ${track.name}": ${reasons[0] ?? "sin resultados"}`,
    );
    cache?.set(key, { fields: null }, { ttlMs: NEGATIVE_TTL_MS });
    return false;
  }
  const fields = { isrc: match.isrc ?? null, genres: [], composers: [] };
  // Género sale del álbum y compositor de contributors del track;
  // solo se piden si faltan, y su fallo no invalida el ISRC.
  if (!(track.genres?.length) && match.albumId) {
    try {
      const album = await fetchJson(`${DEEZER_API}/album/${match.albumId}`, signal);
      fields.genres = (album?.genres?.data ?? []).map((g) => g?.name).filter(Boolean);
    } catch (err) {
      logger?.debug(`  ℹ️ Género Deezer no disponible (${err.message})`);
    }
  }
  if (!(track.composer || track.composers?.length) && match.id) {
    try {
      const detail = await fetchJson(`${DEEZER_API}/track/${match.id}`, signal);
      fields.composers = (detail?.contributors ?? [])
        .filter((c) => /composer/i.test(c?.role ?? ""))
        .map((c) => c.name)
        .filter(Boolean);
      if (!fields.isrc && detail?.isrc) fields.isrc = detail.isrc;
    } catch (err) {
      logger?.debug(`  ℹ️ Compositor Deezer no disponible (${err.message})`);
    }
  }
  cache?.set(key, { fields }, { ttlMs: POSITIVE_TTL_MS });
  return applyEnrichment(track, fields).length > 0;
};

// Enriquece en el lugar solo las pistas con campos faltantes, con
// concurrencia acotada. Nunca lanza: un fallo por pista se reporta
// y la corrida sigue con los tags de hoy.
// [#MEJORAS-17] `timeoutMs` (null = sin tope, como hoy en el CLI):
// presupuesto total de la fase, no por petición (cada petición ya
// tiene sus 8 s). Al vencer, no se empiezan más pistas: las que
// quedaron se cuentan en `skipped` y el job sigue (el enriquecimiento
// solo añade ISRC/género/compositor; que falte no es fallo del job).
// Una pista empezada justo antes del tope puede tardar hasta ~24 s
// más (3 peticiones × 8 s); el tope acota el inicio de trabajo nuevo,
// no mata lo que ya corre.
export const enrichTracksWithDeezer = async (
  tracks,
  { fetchJson = defaultFetchJson, cache = null, logger = null, signal = null, concurrency = 2, timeoutMs = null } = {},
) => {
  const pending = (tracks ?? []).filter(needsEnrichment);
  const stats = { pending: pending.length, enriched: 0, failed: 0, timedOut: false, skipped: 0 };
  if (!pending.length) return stats;
  const startedAt = Date.now();
  const deadline =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? startedAt + timeoutMs
      : null;
  logger?.info(
    `🏷️ Enriqueciendo metadata (Deezer) de ${pending.length} pista(s)…` +
      (deadline !== null ? ` (presupuesto ${Math.round(timeoutMs / 1000)} s)` : ""),
  );
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < pending.length) {
      if (signal?.aborted) return;
      if (deadline !== null && Date.now() >= deadline) {
        stats.timedOut = true;
        return;
      }
      const track = pending[next++];
      try {
        if (await enrichOne(track, { fetchJson, cache, logger, signal }))
          stats.enriched++;
      } catch (err) {
        stats.failed++;
        logger?.debug(
          `  ℹ️ Enriquecimiento Deezer falló para "${track.artist} - ${track.name}": ${err.message}`,
        );
      }
      done++;
      if (pending.length > 10 && done % 25 === 0)
        logger?.info(`  🏷️ Enriquecimiento: ${done}/${pending.length}`);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pending.length) }, worker),
  );
  if (stats.timedOut) stats.skipped = pending.length - done;
  logger?.info(
    `🏷️ Metadata enriquecida: ${stats.enriched}/${stats.pending} pista(s)` +
      (stats.failed ? `, ${stats.failed} fallo(s) de red` : "") +
      (stats.timedOut
        ? `, acotado por timeout (${Math.round((Date.now() - startedAt) / 1000)} s): ${stats.skipped} pista(s) sin enriquecer`
        : ""),
  );
  return stats;
};
