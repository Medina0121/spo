// server/lib/catalogSearch.js
//
// Catálogo para la pestaña Buscar de S!Play: API pública de Deezer
// (sin cuenta, sin credenciales de Spotify, sin premium). Devuelve
// canciones/álbumes/artistas con portada y vista previa de 30 s
// (preview firmado y temporal: se entrega al cliente y nunca se
// persiste). La descarga no usa el preview: el job de pista suelta
// baja el audio completo por el orquestador de siempre.

const DEEZER_API = "https://api.deezer.com";
export const SEARCH_TYPES = ["track", "album", "artist"];

const str = (v) => (typeof v === "string" && v ? v : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export const normalizeCatalogTrack = (raw) => {
  if (!raw || typeof raw !== "object" || !num(raw.id)) return null;
  const title = str(raw.title_short) ?? str(raw.title);
  const artist = str(raw.artist?.name);
  if (!title || !artist) return null;
  return {
    deezerId: raw.id,
    title,
    version: str(raw.title_version),
    artist,
    album: str(raw.album?.title),
    albumId: num(raw.album?.id),
    durationSec: num(raw.duration),
    isrc: str(raw.isrc),
    coverUrl:
      str(raw.album?.cover_medium) ?? str(raw.album?.cover) ?? null,
    previewUrl: str(raw.preview),
    readable: raw.readable !== false,
    explicit: raw.explicit_lyrics === true,
  };
};

export const normalizeCatalogAlbum = (raw) => {
  if (!raw || typeof raw !== "object" || !num(raw.id)) return null;
  const title = str(raw.title);
  if (!title) return null;
  return {
    deezerId: raw.id,
    title,
    artist: str(raw.artist?.name),
    coverUrl: str(raw.cover_medium) ?? str(raw.cover) ?? null,
    trackCount: num(raw.nb_tracks),
    releaseDate: str(raw.release_date),
  };
};

export const normalizeCatalogArtist = (raw) => {
  if (!raw || typeof raw !== "object" || !num(raw.id)) return null;
  const name = str(raw.name);
  if (!name) return null;
  return {
    deezerId: raw.id,
    name,
    coverUrl: str(raw.picture_medium) ?? str(raw.picture) ?? null,
    albumCount: num(raw.nb_album),
  };
};

const fetchJson = async (fetchFn, url) => {
  let res;
  try {
    res = await fetchFn(url, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw Object.assign(
      new Error(`No se pudo consultar el catálogo: ${err?.message ?? err}`),
      { code: "CATALOG_SEARCH_FAILED" },
    );
  }
  if (!res?.ok) {
    throw Object.assign(
      new Error(`El catálogo respondió HTTP ${res?.status ?? "?"}.`),
      { code: "CATALOG_SEARCH_FAILED" },
    );
  }
  const body = await res.json().catch(() => null);
  if (!body || typeof body !== "object" || body.error) {
    throw Object.assign(new Error("El catálogo devolvió una respuesta inválida."), {
      code: "CATALOG_SEARCH_FAILED",
    });
  }
  return body;
};

const defaultFetch = (url, init) => fetch(url, init);

// q vacío/corto o tipo desconocido → error tipado, sin llamar fuera.
export const searchCatalog = async ({
  q,
  type = "track",
  limit = 25,
  fetchFn = defaultFetch,
} = {}) => {
  const query = typeof q === "string" ? q.trim() : "";
  if (query.length < 2 || query.length > 120) {
    throw Object.assign(
      new Error("Se escribe al menos 2 caracteres para buscar."),
      { code: "INVALID_SEARCH" },
    );
  }
  if (!SEARCH_TYPES.includes(type)) {
    throw Object.assign(new Error(`Tipo de búsqueda no soportado: ${type}`), {
      code: "INVALID_SEARCH",
    });
  }
  const capped = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 25));
  const path =
    type === "track" ? "/search" : type === "album" ? "/search/album" : "/search/artist";
  const body = await fetchJson(
    fetchFn,
    `${DEEZER_API}${path}?q=${encodeURIComponent(query)}&limit=${capped}`,
  );
  const rows = Array.isArray(body.data) ? body.data : [];
  const normalize =
    type === "track"
      ? normalizeCatalogTrack
      : type === "album"
        ? normalizeCatalogAlbum
        : normalizeCatalogArtist;
  return { type, query, results: rows.map(normalize).filter(Boolean) };
};

// «Lo más escuchado» para Buscar sin buscar: chart público de
// Deezer (/chart/0/tracks, sin cuenta). Caché en memoria del
// servidor: el chart cambia lento y cada apertura de la pestaña no
// debe gastar cuota pública. Si Deezer falla y hay caché vencida,
// se sirve la vencida (mejor lista de hace una hora que pantalla
// muerta); sin caché, el error tipado de siempre.
export const CHART_CACHE_MS = 30 * 60 * 1000;
let chartCache = null;

export const catalogChart = async ({
  limit = 25,
  fetchFn = defaultFetch,
  now = Date.now(),
} = {}) => {
  const capped = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 25));
  if (chartCache && now - chartCache.at < CHART_CACHE_MS) {
    return { results: chartCache.results.slice(0, capped), cached: true };
  }
  try {
    const body = await fetchJson(
      fetchFn,
      `${DEEZER_API}/chart/0/tracks?limit=${capped}`,
    );
    const rows = Array.isArray(body.data) ? body.data : [];
    const results = rows.map(normalizeCatalogTrack).filter(Boolean);
    chartCache = { at: now, results };
    return { results, cached: false };
  } catch (err) {
    if (chartCache) {
      return { results: chartCache.results.slice(0, capped), cached: true };
    }
    throw err;
  }
};

// Solo para tests: la caché es estado del proceso.
export const resetChartCache = () => {
  chartCache = null;
};

const validId = (id) => Number.isInteger(Number(id)) && Number(id) > 0;

export const catalogAlbumTracks = async ({ albumId, fetchFn = defaultFetch } = {}) => {
  if (!validId(albumId)) {
    throw Object.assign(new Error("Álbum inválido."), { code: "INVALID_SEARCH" });
  }
  const body = await fetchJson(fetchFn, `${DEEZER_API}/album/${Number(albumId)}`);
  const rows = Array.isArray(body.tracks?.data) ? body.tracks.data : [];
  return {
    album: normalizeCatalogAlbum(body),
    results: rows
      .map((row) =>
        normalizeCatalogTrack({
          ...row,
          album: { id: body.id, title: body.title, cover_medium: body.cover_medium },
          artist: row.artist ?? body.artist,
        }),
      )
      .filter(Boolean),
  };
};

export const catalogArtistTop = async ({ artistId, fetchFn = defaultFetch } = {}) => {
  if (!validId(artistId)) {
    throw Object.assign(new Error("Artista inválido."), { code: "INVALID_SEARCH" });
  }
  const body = await fetchJson(
    fetchFn,
    `${DEEZER_API}/artist/${Number(artistId)}/top?limit=25`,
  );
  const rows = Array.isArray(body.data) ? body.data : [];
  return { results: rows.map(normalizeCatalogTrack).filter(Boolean) };
};

// Validación estricta del cuerpo searchTrack de POST /api/jobs: solo
// metadata de catálogo, sin URLs de preview (firmadas/temporales) ni
// campos extra que el cliente pudiera colar.
export const validateSearchTrack = (raw) => {
  const fail = (error) => ({ ok: false, errorCode: "INVALID_SEARCH_TRACK", error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fail("Falta 'searchTrack' (objeto).");
  }
  const allowed = [
    "deezerId", "title", "version", "artist", "album", "durationSec",
    "isrc", "coverUrl", "clientOperationId",
  ];
  const extra = Object.keys(raw).filter((k) => !allowed.includes(k));
  if (extra.length > 0) return fail(`Campos no soportados: ${extra.join(", ")}.`);
  if (!validId(raw.deezerId)) return fail("searchTrack.deezerId inválido.");
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  const artist = typeof raw.artist === "string" ? raw.artist.trim() : "";
  if (!title || title.length > 200) return fail("searchTrack.title inválido.");
  if (!artist || artist.length > 200) return fail("searchTrack.artist inválido.");
  const durationSec = Number(raw.durationSec);
  if (!Number.isFinite(durationSec) || durationSec < 5 || durationSec > 3600) {
    return fail("searchTrack.durationSec inválido.");
  }
  const coverUrl =
    typeof raw.coverUrl === "string" && raw.coverUrl.startsWith("https://")
      ? raw.coverUrl.slice(0, 500)
      : null;
  return {
    ok: true,
    searchTrack: {
      deezerId: Number(raw.deezerId),
      title,
      version: typeof raw.version === "string" ? raw.version.trim().slice(0, 120) || null : null,
      artist,
      album: typeof raw.album === "string" ? raw.album.trim().slice(0, 200) || null : null,
      durationSec: Math.round(durationSec),
      isrc: typeof raw.isrc === "string" ? raw.isrc.trim().slice(0, 32) || null : null,
      coverUrl,
    },
    clientOperationId:
      typeof raw.clientOperationId === "string" ? raw.clientOperationId : null,
  };
};
