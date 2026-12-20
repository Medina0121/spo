// src/utils/lyrics.js
import path from "node:path";

/**
 * Adjunta .lrc a un archivo ya descargado.
 *
 * Estrategia:
 *  1) Si hay track en metadata que matchee el nombre, usa sus datos.
 *  2) Si no hay match (o `tracks` está vacío porque falló la metadata),
 *     parsea "Artista - Título" del propio nombre del archivo.
 *
 * @returns {Promise<{ provider: string|null, path: string|null, plain: boolean,
 *   conclusive: boolean, noLyricsReason: string|null }>} — plain=true cuando
 * la letra es plana (.lyrics.txt), no un .lrc sincronizado; noLyricsReason
 * ("rate-limited" | "not-found" | "unknown", null si hay letra) explica
 * por qué no hay letra cuando provider es null [#MEJORAS-18].
 */
export async function attachLyrics({
  filePath,
  tracks,
  trackMatchesFile,
  lyricsFetcher,
  destination,
  splitArtistTitle,
}) {
  if (!filePath) return { provider: null, path: null };

  const basename = path.basename(filePath, path.extname(filePath));
  const filename = path.basename(filePath);

  let artists = "";
  let title = "";
  let duration = null;
  let album = null;
  let artistList = null;

  // 1) Match contra metadata
  const match = (tracks ?? []).find((t) => trackMatchesFile(t, filename));
  if (match) {
    artists = match.artists?.length
      ? match.artists.join(", ")
      : match.artist || "";
    title = match.name;
    duration = match.duration ?? null;
    album = match.album_name ?? match.album ?? null;
    artistList = match.artists ?? null;
  } else {
    // [#30] FIX: fallback al parseo del nombre del archivo.
    // Sin esto, cuando `allTracks` está vacío (metadata falló o playlist
    // sin metadata), NINGUNA letra se descargaba. Este fallback garantiza
    // que mientras el archivo tenga formato "Artista - Título", siempre
    // se intentará la descarga.
    if (typeof splitArtistTitle !== "function") {
      return { provider: null, path: null };
    }
    const parsed = splitArtistTitle(basename);
    artists = parsed.artist || "";
    title = parsed.title || "";
    if (!title) return { provider: null, path: null };
  }

  return lyricsFetcher.saveLrc(artists, title, destination, basename, {
    duration,
  });
}
