// src/deezer/scoring.js
//
// Scoring de resultados de la API pública de Deezer (módulo puro, sin
// dependencias externas, para poder testearlo sin gerdur-core).
//
// Antes, searchTrack() tomaba results[0] a ciegas: con títulos comunes
// descargaba la pista equivocada y, como el upgrade sobrescribía el
// archivo correcto, se perdía la pista buena. Ahora se puntúa cada
// resultado y solo se acepta si artista + título + duración cuadran.

import { normalizeForMatch } from "../spotify/YtDlpFallback.js";

// Umbral mínimo para aceptar un resultado de Deezer.
export const MIN_DEEZER_SCORE = 50;

// Calidad máxima GRATUITA. FLAC (quality 9) exige Deezer HiFi (de pago),
// así que nunca es la ruta por defecto: el proyecto es 100% gratis.
// Si alguien pide 9, se baja a 3 (MP3_320) con un aviso.
export const MAX_FREE_QUALITY = 3;

export function effectiveQuality(requested) {
  const q = Number(requested) || 1;
  if (q === 9) return MAX_FREE_QUALITY;
  return [1, 3].includes(q) ? q : 1;
}

export function extensionForQuality(quality) {
  return Number(quality) === 9 ? ".flac" : ".mp3";
}

export function scoreDeezerResult(result, artist, title, duration = null) {
  let score = 0;
  const normArtist = normalizeForMatch(artist || "");
  const normTitle = normalizeForMatch(title || "");
  const rArtist = normalizeForMatch(result?.artist?.name || "");
  const rTitle = normalizeForMatch(result?.title || "");

  // Artista: debe coincidir (en algún sentido) o el resultado no vale.
  const artistOk =
    normArtist.length > 2 &&
    (rArtist.includes(normArtist) || normArtist.includes(rArtist));
  if (artistOk) score += 40;

  // Cobertura del título.
  const tWords = normTitle.split(" ").filter((w) => w.length > 2);
  let titleCoverage = 0;
  if (tWords.length > 0) {
    const rWords = new Set(rTitle.split(" ").filter((w) => w.length > 2));
    const hits = tWords.filter((w) => rWords.has(w)).length;
    titleCoverage = hits / tWords.length;
    score += titleCoverage * 40;
  }

  // Duración, si se conoce.
  if (duration && result?.duration) {
    const diff = Math.abs(result.duration - duration);
    if (diff <= 2) score += 20;
    else if (diff <= 5) score += 10;
    // [#FASE3] Duración 6-30 s de diferencia: penalización, no
    // puntos neutros. Antes una canción distinta con duración
    // cercana pasaba sin castigo.
    else if (diff <= 30) score -= 10;
    else score -= 20;
  }

  return { score, artistOk, titleCoverage };
}

// ¿Este resultado de Deezer es la pista pedida? Artista Y título son
// obligatorios: sin coincidencia de artista, ni el título perfecto
// vale; y sin ninguna palabra del título, ni el artista + duración
// (40 + 20 = 60) deben bastar — eso aceptaba otra canción del mismo
// artista con la misma duración.
export function isAcceptableDeezerResult(result, artist, title, duration = null) {
  const { score, artistOk, titleCoverage } = scoreDeezerResult(
    result,
    artist,
    title,
    duration,
  );
  // [#FASE3] Cobertura mínima del título 0.5: antes bastaba una
  // sola palabra (> 0) y un cover con el mismo artista pasaba.
  return artistOk && titleCoverage >= 0.5 && score >= MIN_DEEZER_SCORE;
}
