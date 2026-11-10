// server/lib/spotifyAllowlist.js
//
// Allowlist estricta de URLs de Spotify para la API web. Es MÁS
// estricta que el parser del CLI (src/spotify/SpotifyUrl.js), a
// propósito: el CLI acepta además `play.spotify.com` y URIs
// `spotify:track:…`, pero la API solo acepta URLs https pegadas en el
// formulario. El CLI no cambia.
//
// Reglas:
// - Solo https con hostname open.spotify.com, www.spotify.com o
//   spotify.com (un host como open.spotify.com.evil.com no cuela:
//   `URL.hostname` es el host completo).
// - Path exacto /<tipo>/<id> (nada de segmentos extra, nada de
//   query/fragmento relevante: se ignoran al canonicalizar).
// - Tipo playlist, track o album. La ruta de jobs solo admite
//   playlist/track; album se parsea aquí pero la ruta lo rechaza
//   con 400 (el motor no descarga álbumes sueltos por la web).
// - ID con charset seguro [A-Za-z0-9], longitud acotada (los IDs de
//   Spotify son base62 de 22 caracteres; 8–64 deja margen sin
//   aceptar basura).

const ALLOWED_HOSTS = new Set([
  "open.spotify.com",
  "www.spotify.com",
  "spotify.com",
]);
const ALLOWED_TYPES = new Set(["playlist", "track", "album"]);
const ID_RE = /^[A-Za-z0-9]{8,64}$/;

export function parseAllowedSpotifyUrl(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("URL de Spotify inválida.");
  }
  const raw = input.trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`URL inválida: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`URL inválida: ${raw}`);
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(`No es una URL de Spotify: ${raw}`);
  }
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error(`URL de Spotify inválida: ${raw}`);
  }
  const [type, id] = parts;
  if (!ALLOWED_TYPES.has(type)) {
    throw new Error(`Tipo de recurso Spotify no soportado: "${type}"`);
  }
  if (!ID_RE.test(id)) {
    throw new Error(`ID de Spotify inválido: "${id}"`);
  }
  return { type, id, canonical: `https://open.spotify.com/${type}/${id}` };
}
