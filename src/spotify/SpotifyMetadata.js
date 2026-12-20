// src/spotify/SpotifyMetadata.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import AppError from "../errors/AppError.js";
import SpotifyUrl from "./SpotifyUrl.js";
import fetch from "node-fetch";
import { classifyMetadataError } from "./metadataErrors.js";

// [#FASE7-CACHE] Tipo de recurso Spotify para decidir el disco-caché.
// null si la URL no se puede clasificar (comportamiento anterior: cacheable).
function sourceType(url) {
  try {
    return new SpotifyUrl(url).type;
  } catch {
    return null;
  }
}

// Mapeo Pathfinder/embed → shape que ya consume el motor (el que
// traía spotdl save). Verificado en vivo 2026-12-13 con Todo
// (155 pistas, ~1.9 s embed+2 páginas): nombre, artistas, álbum
// (nombre/artistas/fecha/portada), duración, disc/track number.
// NO trae ISRC, géneros, compositor ni totales de disco/pistas:
// quedan null/[] (tags opcionales; el retag los omite).
const trackIdOf = (uri) => (uri ?? "").match(/^spotify:track:([A-Za-z0-9]{22})$/)?.[1] ?? null;
const isoDate = (v) => (typeof v === "string" && v ? v.slice(0, 10) : null);
const bestCover = (sources) => [...(sources ?? [])]
  .filter((s) => s?.url)
  .sort((a, b) => ((b.width ?? b.maxWidth) ?? 0) - ((a.width ?? a.maxWidth) ?? 0))[0]?.url ?? null;
const mapPathfinderTrack = (data, listName) => {
  const id = trackIdOf(data?.uri);
  const artists = (data?.artists?.items ?? []).map((a) => a?.profile?.name).filter(Boolean);
  const album = data?.albumOfTrack ?? {};
  const albumArtists = (album.artists?.items ?? []).map((a) => a?.profile?.name).filter(Boolean);
  const durationMs = data?.trackDuration?.totalMilliseconds;
  if (!id || !data?.name || artists.length === 0 || !durationMs) return null;
  return {
    name: data.name,
    artists,
    artist: artists[0],
    album_name: album.name ?? null,
    album_artist: albumArtists.join(", ") || null,
    duration: Math.round(durationMs / 1000),
    url: `https://open.spotify.com/track/${id}`,
    song_id: id,
    list_name: listName ?? null,
    date: isoDate(album.date?.isoString),
    track_number: data.trackNumber ?? null,
    tracks_count: null,
    disc_number: data.discNumber ?? null,
    disc_count: null,
    isrc: null,
    cover_url: bestCover(album.coverArt?.sources),
    genres: [],
    composer: null,
    composers: [],
    explicit: data.contentRating?.label === "EXPLICIT",
  };
};

// Emite un evento de progreso de metadata sin tumbar el run si el
// callback falla. Forma: { type: "metadata", step, status, ... }.
const emitMetadata = (cb, event) => {
  try { cb?.(event); } catch { /* el progreso nunca tumba el run */ }
};

// [#MEJORAS-3] Parseo mínimo de la página embed pública, compartido
// por el preflight y por la lectura de metadata. Puro y sin red.
// - parseEmbedEntity: entidad __NEXT_DATA__ o null (sin script o
//   JSON inválido: el caller decide; nunca lanza).
// - extractEmbedTrackIds: IDs únicos de pista del HTML (los que el
//   embed trae en la lista), en orden de aparición.
const parseEmbedPage = (html) => {
  const raw = html.match(/<script id="__NEXT_DATA__"[^>]*>(.*?)<\/script>/s)?.[1];
  if (!raw) return { entity: null, status: null };
  try {
    const pageProps = JSON.parse(raw)?.props?.pageProps;
    return {
      entity: pageProps?.state?.data?.entity ?? null,
      status: pageProps?.status ?? null,
    };
  } catch {
    return { entity: null, status: null };
  }
};
const parseEmbedEntity = (html) => parseEmbedPage(html).entity;
const extractEmbedTrackIds = (html) => {
  const ids = [];
  const seen = new Set();
  for (const m of html.matchAll(/(?:spotify:track:|\/track\/)([A-Za-z0-9]{22})/g)) {
    if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
  }
  return ids;
};

// [#MEJORAS-3] Presupuesto total del preflight: una sola petición al
// embed con este timeout duro. 9 s deja margen bajo el tope de 10 s
// del criterio (el parseo posterior son milisegundos).
export const PREFLIGHT_TIMEOUT_MS = 9000;

// [#MEJORAS-15] Hash de la query persistida fetchPlaylistContents
// (api-partner). Ruta no oficial: Spotify lo rota de vez en cuando.
// El hash vive SOLO aquí (constante exportada para tests): ni
// duplicado en otro sitio ni inventado. Si rota, Pathfinder
// responde PersistedQueryNotFound (ver isPersistedQueryNotFound)
// y se detecta con código METADATA_PATHFINDER_HASH_INVALID.
// Se puede sobreescribir con spotify.pathfinder_hash
// (config.json) o SPO_PATHFINDER_HASH (env) sin tocar código:
// ese hash se prueba primero (ver #pathfinderHashes).
export const PATHFINDER_HASH = "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf";
export const PATHFINDER_HASH_PATTERN = /^[0-9a-f]{64}$/i;

// ¿La respuesta de Pathfinder dice que el hash persistido ya no
// vale? Apollo responde PersistedQueryNotFound (message o
// extensions.code) con HTTP 200 — o 400 en algunas
// configuraciones — y data nula. Solo este marcador distingue
// "hash roto" de un 429, un timeout o un fallo de red: esos
// nunca traen este error.
const isPersistedQueryNotFound = (data) => {
  const errors = data?.errors;
  if (!Array.isArray(errors)) return false;
  return errors.some((e) => {
    const message = typeof e?.message === "string" ? e.message : "";
    const code = typeof e?.extensions?.code === "string" ? e.extensions.code : "";
    return /persisted.?query/i.test(message) || /persisted.?query/i.test(code);
  });
};

// Detalle del error estructurado cuando el hash ya no vale. Sin
// tokens ni URLs: solo qué pasó y dónde se actualiza el hash.
const PATHFINDER_HASH_INVALID_DETAIL =
  "El hash persistido de Pathfinder ya no vale (Spotify lo rotó). Configura el hash nuevo en spotify.pathfinder_hash (o SPO_PATHFINDER_HASH) o actualiza el hash por defecto.";

export default class SpotifyMetadata {
  #cache = new Map();
  // [#MEJORA-7] Cap del caché en RAM. 100 entradas es ~1 MB y cubre
  // cualquier caso de uso razonable.
  #maxCacheSize = 100;
  // [#MEJORA-CACHE] Caché de disco opcional (inyectado por orchestrator).
  // Persiste entre runs para evitar `spotify save` repetido en la misma
  // playlist. Si no se inyecta, comportamiento idéntico al anterior.
  #diskCache;
  // [#PUBLICA-NOMBRE] Fetch inyectable (tests): por defecto node-fetch.
  #fetchFn;
  // [#MEJORAS-15] Hash alternativo de Pathfinder (config o tests).
  #pathfinderHashOverride = null;

  // Callback de progreso de metadata (opcional, constructor o fetch).
  #onProgress;
  // Última causa estructurada { code, detail } del camino sin spotdl.
  lastMetadataError = null;

  constructor({
    processFactory,
    logger,
    diskCache = null,
    fetchFn = null,
    onProgress = null,
    // Chunk de 25 pistas: acota cada spotdl save (timeout/reintento
    // por bloque) sin multiplicar procesos en playlists chicas.
    chunkSize = 25,
    timeoutMs = 5 * 60_000,
    attempts = 2,
    progressMs = 30_000,
    volatileTtlMs = 30 * 60_000,
    pathfinderHash = null,
  }) {
    this.processFactory = processFactory;
    this.logger = logger;
    this.#diskCache = diskCache;
    this.#fetchFn = fetchFn ?? fetch;
    // [#MEJORAS-15] Hash alternativo de Pathfinder (config): se
    // prueba antes que el hash por defecto. Vacío = sin alternativo.
    // Un valor con forma inválida se ignora con aviso (nunca tumba
    // el run: el hash por defecto sigue valiendo).
    const override = typeof pathfinderHash === "string" ? pathfinderHash.trim() : "";
    if (override && !PATHFINDER_HASH_PATTERN.test(override)) {
      this.logger.warn(`  ⚠️ spotify.pathfinder_hash inválido (debe ser SHA-256 hex de 64 caracteres); se ignora y se usa el hash por defecto.`);
      this.#pathfinderHashOverride = null;
    } else {
      this.#pathfinderHashOverride = override ? override.toLowerCase() : null;
    }

    this.#onProgress = typeof onProgress === "function" ? onProgress : null;
    this.chunkSize = Math.max(1, chunkSize);
    this.timeoutMs = timeoutMs;
    this.attempts = Math.max(1, attempts);
    this.progressMs = progressMs;
    this.volatileTtlMs = volatileTtlMs;
  }

  #setCache(url, value) {
    // Si ya existe, borrar y re-insertar para actualizar el orden de uso
    if (this.#cache.has(url)) this.#cache.delete(url);
    this.#cache.set(url, value);
    // Evict LRU (Map mantiene orden de inserción)
    while (this.#cache.size > this.#maxCacheSize) {
      const oldest = this.#cache.keys().next().value;
      this.#cache.delete(oldest);
    }
  }

  #cacheKey(url) {
    try {
      const u = new URL(url);
      u.search = "";
      u.hash = "";
      return u.toString();
    } catch {
      return url;
    }
  }

  async #runSpotdlSave(urls, signal, label) {
    let lastError = null;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      const tmpFile = path.join(os.tmpdir(), `spotify-meta-${crypto.randomUUID()}.spotdl`);
      const startedAt = Date.now();
      const progress = this.progressMs > 0 ? setInterval(() => {
        this.logger.info(`  ⏳ Leyendo metadata (${label}): ${Math.round((Date.now() - startedAt) / 1000)}s, intento ${attempt}/${this.attempts}…`);
      }, this.progressMs) : null;
      progress?.unref?.();
      try {
        const proc = this.processFactory.create(["save", ...urls, "--save-file", tmpFile, "--log-level", "ERROR"]);
        await proc.run({ timeoutMs: this.timeoutMs, signal });
        if (!fs.existsSync(tmpFile)) throw new AppError("SpotDL no generó metadatos.", "METADATA_MISSING");
        const data = JSON.parse(fs.readFileSync(tmpFile, "utf8"));
        return Array.isArray(data) ? data : [data];
      } catch (err) {
        lastError = err;
        if (signal?.aborted || attempt >= this.attempts) break;
        this.logger.warn(`  ⚠️ Metadata (${label}) falló en intento ${attempt}/${this.attempts}: ${err.message}. Reintentando…`);
      } finally {
        if (progress) clearInterval(progress);
        fs.rmSync(tmpFile, { force: true });
      }
    }
    throw new AppError(
      `No se pudo leer metadata (${label}) tras ${this.attempts} intento(s), timeout ${Math.round(this.timeoutMs / 1000)}s por intento: ${lastError?.message ?? "error desconocido"}. Puede ser rate-limit de Spotify; espera unos minutos y reintenta (lo ya cacheado se reutiliza).`,
      "METADATA_TIMEOUT",
    );
  }

  // IDs desde la página embed pública (sin auth). El embed trunca a
  // 100 pistas: si devuelve 100 puede haber más y NO se usa por
  // chunks (sería una lista parcial silenciosa); se cae a spotdl save
  // de la playlist completa. Con <100 la lista está completa.
  async #embedTrackIds(url, signal, emitMeta, forceRefresh = false) {
    try {
      const u = new URL(url);
      const parts = u.pathname.split("/").filter(Boolean);
      if (!["playlist", "album"].includes(parts[0]) || !parts[1]) return null;
      const endpoint = `https://open.spotify.com/embed/${parts[0]}/${parts[1]}`;
      emitMeta({ step: "embed", status: "started" });
      const timeout = AbortSignal.timeout(15000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetchFn(endpoint, { signal: combined });
      if (!res.ok) {
        const cause = classifyMetadataError(new Error(`Embed HTTP ${res.status}`));
        this.lastMetadataError = cause;
        emitMeta({ step: "embed", status: "failed", code: cause.code, detail: cause.detail, httpStatus: res.status });
        return null;
      }
      const html = await res.text();
      const ids = extractEmbedTrackIds(html);
      if (ids.length === 0) {
        const cause = { code: "METADATA_EMBED_FAILED", detail: "El embed de Spotify no devolvió pistas." };
        this.lastMetadataError = cause;
        emitMeta({ step: "embed", status: "failed", ...cause });
        return null;
      }
      emitMeta({ step: "embed", status: "ok", count: ids.length });
      if (ids.length < 100) return ids;
      // Playlist >100: el embed trunca sin paginación ni total
      // (verificado en vivo 2026-12-13, Todo 155 pistas). Se pagina
      // el resto vía Pathfinder con el token anónimo del propio
      // embed; si falla, null y spotdl save completo, nunca parcial.
      if (parts[0] !== "playlist") {
        // [#MEJORAS-6] Álbum de 100+ pistas: el embed trunca sin
        // paginación y no hay Pathfinder para álbumes; se cae a
        // spotdl save. No es un error, pero la causa queda registrada
        // para que, si el fallback también falla, el reporte final
        // diga por qué el camino sin spotdl no pudo.
        this.lastMetadataError = { code: "METADATA_EMBED_FAILED", detail: "El embed trunca álbumes de 100+ pistas; se usa spotdl save." };
        return null;
      }
      const token = html.match(/"accessToken":"([^"]+)"/)?.[1];
      if (!token) {
        // [#MEJORAS-6] Sin token no se puede paginar el resto vía
        // Pathfinder: se cae a spotdl save, pero la causa queda
        // registrada (antes era un return null silencioso y nadie
        // sabía por qué el camino sin spotdl no pudo).
        const cause = { code: "METADATA_EMBED_FAILED", detail: "El embed no trae token anónimo para paginar la playlist." };
        this.lastMetadataError = cause;
        emitMeta({ step: "embed", status: "failed", ...cause });
        return null;
      }
      const seen = new Set(ids);
      return await this.#pathfinderTrackIds(parts[1], token, ids, seen, signal, emitMeta, forceRefresh);
    } catch (err) {
      // Sin catch silencioso: se registra la causa y se devuelve null
      // para que el caller pruebe el fallback, pero la causa queda en
      // lastMetadataError y en el evento de progreso.
      if (signal?.aborted) throw err;
      const cause = classifyMetadataError(err);
      this.lastMetadataError = cause;
      emitMeta({ step: "embed", status: "failed", code: cause.code, detail: cause.detail });
      return null;
    }
  }

  // [#MEJORAS-15] Hashes de Pathfinder a probar, en orden: el
  // configurado primero (si existe y es distinto del default),
  // luego el default. Sin duplicados: un override igual al default
  // es un solo intento.
  #pathfinderHashes() {
    const list = [];
    if (this.#pathfinderHashOverride && this.#pathfinderHashOverride !== PATHFINDER_HASH) {
      list.push(this.#pathfinderHashOverride);
    }
    list.push(PATHFINDER_HASH);
    return list;
  }

  // [#MEJORAS-15] Lee el cuerpo de una respuesta como JSON o null
  // (no-JSON, cuerpo vacío o método ausente). Nunca lanza salvo
  // abort del caller: un cuerpo ilegible no es un fallo de hash,
  // es un fallo HTTP genérico.
  async #readJsonBody(res, signal) {
    try {
      const text = await res.text();
      return JSON.parse(text);
    } catch (err) {
      if (signal?.aborted) throw err;
      return null;
    }
  }

  // Query persistida fetchPlaylistContents (api-partner). Ruta no

  // oficial: el hash rota de vez en cuando. Verificado en vivo
  // 2026-12-13: offset=100 devolvió 55 items, totalCount=155.
  // [#MEJORAS-9] Una página de Pathfinder (fetchPlaylistContents)
  // con persistencia por página: la página ya mapeada queda en el
  // disco-caché (misma TTL volátil de 30 min que los chunks) antes de
  // pedir la siguiente, así un reintento tras un 429 reanuda desde la
  // página que sigue sin repetir las ya mapeadas. Devuelve
  // { total, items, nextOffset, cached }. Sin disco-caché inyectado,
  // comportamiento idéntico al anterior. La clave es por playlist +
  // offset, así los dos caminos de paginación (lista completa y solo
  // IDs del fallback) comparten las mismas páginas.
  async #fetchPathfinderPage({ playlistId, token, offset, cacheKey, signal, forceRefresh = false }) {
    const pageKey = `${cacheKey}::pathfinder::page::${offset}`;
    if (!forceRefresh) {
      const cached = this.#diskCache?.get(pageKey, { maxAgeMs: this.volatileTtlMs });
      if (cached && Array.isArray(cached.items) && typeof cached.total === "number" && typeof cached.nextOffset === "number") {
        return { ...cached, cached: true };
      }
    }
    // [#MEJORAS-15] Se prueban los hashes en orden (configurado
    // primero, luego el default): si Spotify rotó el hash, el
    // primero responde PersistedQueryNotFound y se prueba el
    // siguiente sin tocar el disco-caché (la página solo se
    // cachea cuando viene con contenido).
    const hashes = this.#pathfinderHashes();
    for (let i = 0; i < hashes.length; i++) {
      const hash = hashes[i];
      const isLast = i === hashes.length - 1;
      const hashLabel = hashes.length > 1 && i === 0 ? "configurado" : "por defecto";
      const timeout = AbortSignal.timeout(20000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetchFn("https://api-partner.spotify.com/pathfinder/v1/query", {
        method: "POST",
        signal: combined,
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "app-platform": "WebPlayer",
        },
        body: JSON.stringify({
          operationName: "fetchPlaylistContents",
          variables: {
            uri: `spotify:playlist:${playlistId}`,
            offset,
            limit: 100,
            enableWatchFeedEntrypoint: true,
            includeEpisodeContentRatingsV2: true,
          },
          extensions: { persistedQuery: { version: 1, sha256Hash: hash } },
        }),
      });
      if (!res.ok) {
        // Un 429/403 nunca es hash roto: se conserva su código
        // exacto sin mirar el cuerpo (un 429 no trae este error).
        if (res.status === 429 || res.status === 403) throw new Error(`Pathfinder HTTP ${res.status}`);
        // Un 400 (u otro) puede traer PersistedQueryNotFound en el
        // cuerpo: se lee para distinguirlo de un fallo genérico.
        const data = await this.#readJsonBody(res, signal);
        if (isPersistedQueryNotFound(data)) {
          if (!isLast) {
            this.logger.warn(`  ⚠️ El hash de Pathfinder ${hashLabel} ya no vale (PersistedQueryNotFound); se prueba el siguiente.`);
            continue;
          }
          throw new AppError(PATHFINDER_HASH_INVALID_DETAIL, "METADATA_PATHFINDER_HASH_INVALID");
        }
        throw new Error(`Pathfinder HTTP ${res.status}`);
      }
      const data = await res.json();
      // Apollo responde PersistedQueryNotFound con HTTP 200 y data
      // nula: sin este chequeo, el fallo caía en el genérico
      // "Pathfinder sin contenido" y nadie sabía que el hash rotó.
      if (isPersistedQueryNotFound(data)) {
        if (!isLast) {
          this.logger.warn(`  ⚠️ El hash de Pathfinder ${hashLabel} ya no vale (PersistedQueryNotFound); se prueba el siguiente.`);
          continue;
        }
        throw new AppError(PATHFINDER_HASH_INVALID_DETAIL, "METADATA_PATHFINDER_HASH_INVALID");
      }
      const content = data?.data?.playlistV2?.content;
      if (!content || !Array.isArray(content.items)) throw new Error("Pathfinder sin contenido");
      const total = typeof content.totalCount === "number" ? content.totalCount : offset + content.items.length;
      const page = { total, items: content.items, nextOffset: offset + content.items.length };
      this.#diskCache?.set(pageKey, page, { ttlMs: this.volatileTtlMs });
      this.#diskCache?.save?.();
      return { ...page, cached: false };
    }
    // Inalcanzable: el bucle siempre devuelve o lanza en cada intento.
    throw new Error("Pathfinder sin contenido");
  }

  async #pathfinderTrackIds(playlistId, token, ids, seen, signal, emitMeta, forceRefresh = false) {
    // Misma clave de caché que #fetchPlaylistPathfinder para la misma
    // playlist: las páginas se comparten entre ambos caminos.
    const cacheKey = this.#cacheKey(`https://open.spotify.com/playlist/${playlistId}`);
    let offset = ids.length;
    let total = null;
    while (total === null || offset < total) {
      const page = await this.#fetchPathfinderPage({ playlistId, token, offset, cacheKey, signal, forceRefresh });
      total = page.total;
      if (page.items.length === 0) break;
      for (const item of page.items) {
        const m = (item?.itemV2?.data?.uri ?? "").match(/^spotify:track:([A-Za-z0-9]{22})$/);
        if (m && !seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
      }
      offset = page.nextOffset;
      emitMeta({ step: "pathfinder", status: "page", offset: Math.min(offset, total), total, ...(page.cached ? { cached: true } : {}) });
      this.logger.info(`  📄 Playlist grande: ${Math.min(offset, total)}/${total} pista(s) listadas…${page.cached ? " (caché)" : ""}`);
    }
    if (total !== null && offset < total) throw new Error("Pathfinder devolvió lista incompleta");
    return ids;
  }

  // Entidad + token anónimo desde la página embed pública.
  async #embedEntity(type, id, signal) {
    const timeout = AbortSignal.timeout(15000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await this.#fetchFn(`https://open.spotify.com/embed/${type}/${id}`, { signal: combined });
    if (!res.ok) throw new Error(`Embed HTTP ${res.status}`);
    const html = await res.text();
    const entity = parseEmbedEntity(html);
    const token = html.match(/"accessToken":"([^"]+)"/)?.[1] ?? null;
    if (!entity) throw new Error("Embed sin entidad");
    return { entity, token };
  }

  // Playlist sin spotdl: Pathfinder pagina TODOS los items con
  // metadata completa; se mapea y se cachea por chunks de 25 como
  // antes (reanudación: chunk cacheado no se re-mapea ni se pide).
  async #fetchPlaylistPathfinder(url, cacheKey, signal, forceRefresh = false, emitMeta) {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    if (parts[0] !== "playlist" || !parts[1]) return null;
    emitMeta({ step: "embed", status: "started" });
    const { entity, token } = await this.#embedEntity("playlist", parts[1], signal);
    if (!token) throw new Error("Embed sin token anónimo");
    emitMeta({ step: "embed", status: "ok" });
    const listName = entity.name ?? entity.title ?? null;
    const items = [];
    let offset = 0;
    let total = null;
    while (total === null || offset < total) {
      const page = await this.#fetchPathfinderPage({ playlistId: parts[1], token, offset, cacheKey, signal, forceRefresh });
      total = page.total;
      if (page.items.length === 0) break;
      items.push(...page.items);
      offset = page.nextOffset;
      emitMeta({ step: "pathfinder", status: "page", offset: Math.min(offset, total), total, ...(page.cached ? { cached: true } : {}) });
      this.logger.info(`  📄 Playlist: ${Math.min(offset, total)}/${total} pista(s) listadas…${page.cached ? " (caché)" : ""}`);
    }
    if (total !== null && offset < total) throw new Error("Pathfinder devolvió lista incompleta");
    const mapped = [];
    const seen = new Set();
    for (const item of items) {
      const track = mapPathfinderTrack(item?.itemV2?.data, listName);
      if (!track) continue; // episodio/local sin metadata de pista
      if (seen.has(track.song_id)) continue;
      seen.add(track.song_id);
      mapped.push(track);
    }
    if (mapped.length === 0) throw new Error("Pathfinder sin pistas mapeables");
    if (mapped.length < items.length) {
      this.logger.warn(`  ⚠️ ${items.length - mapped.length} item(s) sin metadata de pista (episodio/local/duplicado) omitidos de ${total}.`);
    }
    const chunks = [];
    for (let i = 0; i < mapped.length; i += this.chunkSize) chunks.push(mapped.slice(i, i + this.chunkSize));
    this.logger.info(`  📦 Metadata sin spotdl: ${mapped.length} pista(s) en ${chunks.length} bloque(s) de ${this.chunkSize}.`);
    const tracks = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkKey = `${cacheKey}::chunk::${crypto.createHash("sha1").update(chunks[i].map((t) => t.song_id).join(",")).digest("hex")}`;
      const cached = forceRefresh ? null : this.#diskCache?.get(chunkKey, { maxAgeMs: this.volatileTtlMs });
      if (cached) {
        emitMeta({ step: "spotdl", status: "chunk", chunk: i + 1, chunks: chunks.length, cached: true, count: cached.length });
        this.logger.info(`  💾 Chunk ${i + 1}/${chunks.length} desde caché (${cached.length} pista(s)).`);
        tracks.push(...cached);
        continue;
      }
      emitMeta({ step: "spotdl", status: "chunk", chunk: i + 1, chunks: chunks.length, count: chunks[i].length });
      this.#diskCache?.set(chunkKey, chunks[i], { ttlMs: this.volatileTtlMs });
      this.#diskCache?.save?.();
      this.logger.info(`  ✔ Chunk ${i + 1}/${chunks.length}: ${chunks[i].length} pista(s) (${tracks.length + chunks[i].length}/${mapped.length}).`);
      tracks.push(...chunks[i]);
    }
    return tracks;
  }

  // Álbum/track desde la entidad embed (sin spotdl). Álbum con 100
  // pistas puede estar truncado: null y fallback, nunca parcial.
  async #fetchEmbedEntity(url, signal) {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    if (!["album", "track"].includes(parts[0]) || !parts[1]) return null;
    const { entity } = await this.#embedEntity(parts[0], parts[1], signal);
    if (parts[0] === "track") {
      const artists = (entity.artists ?? []).map((a) => a?.name).filter(Boolean);
      if (!entity.title || artists.length === 0 || !entity.duration) throw new Error("Embed track incompleto");
      return [{
        name: entity.title, artists, artist: artists[0],
        album_name: null, album_artist: null,
        duration: Math.round(entity.duration / 1000),
        url: `https://open.spotify.com/track/${parts[1]}`, song_id: parts[1],
        list_name: null, date: isoDate(entity.releaseDate?.isoString),
        track_number: null, tracks_count: null, disc_number: null, disc_count: null,
        isrc: null, cover_url: bestCover(entity.visualIdentity?.image),
        genres: [], composer: null, composers: [], explicit: !!entity.isExplicit,
      }];
    }
    const list = entity.trackList ?? [];
    if (list.length === 0 || list.length >= 100) {
      // [#MEJORAS-6] El camino sin spotdl no puede con este álbum
      // (vacío o 100+ pistas): se cae a spotdl save, pero la causa
      // queda registrada en vez de un return null silencioso.
      this.lastMetadataError = {
        code: "METADATA_EMBED_FAILED",
        detail: list.length === 0
          ? "El álbum no trae pistas en el embed."
          : "El embed trunca álbumes de 100+ pistas; se usa spotdl save.",
      };
      return null;
    }
    return list.map((t, i) => {
      const id = trackIdOf(t.uri);
      const artists = (t.subtitle ?? "").split(/,\s*/).map((s) => s.trim()).filter(Boolean);
      if (!id || !t.title || artists.length === 0 || !t.duration) throw new Error("Embed álbum incompleto");
      return {
        name: t.title, artists, artist: artists[0],
        album_name: entity.name ?? entity.title ?? null,
        album_artist: entity.subtitle ?? null,
        duration: Math.round(t.duration / 1000),
        url: `https://open.spotify.com/track/${id}`, song_id: id,
        list_name: entity.name ?? entity.title ?? null,
        date: isoDate(entity.releaseDate?.isoString),
        track_number: i + 1, tracks_count: list.length,
        disc_number: 1, disc_count: null, isrc: null,
        cover_url: bestCover(entity.coverArt?.sources ?? entity.visualIdentity?.image),
        genres: [], composer: null, composers: [], explicit: !!t.isExplicit,
      };
    });
  }

  async #fetchChunked(url, cacheKey, signal, forceRefresh = false, emitMeta) {
    const ids = await this.#embedTrackIds(url, signal, emitMeta, forceRefresh);
    if (!ids) return null;
    const chunks = [];
    for (let i = 0; i < ids.length; i += this.chunkSize) chunks.push(ids.slice(i, i + this.chunkSize));
    this.logger.info(`  📦 Metadata por chunks: ${ids.length} pista(s) en ${chunks.length} bloque(s) de ${this.chunkSize}.`);
    const tracks = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkKey = `${cacheKey}::chunk::${crypto.createHash("sha1").update(chunks[i].join(",")).digest("hex")}`;
      const cached = forceRefresh ? null : this.#diskCache?.get(chunkKey, { maxAgeMs: this.volatileTtlMs });
      if (cached) {
        emitMeta({ step: "spotdl", status: "chunk", chunk: i + 1, chunks: chunks.length, cached: true, count: cached.length });
        this.logger.info(`  💾 Chunk ${i + 1}/${chunks.length} desde caché (${cached.length} pista(s)).`);
        tracks.push(...cached);
        continue;
      }
      emitMeta({ step: "spotdl", status: "chunk", chunk: i + 1, chunks: chunks.length, count: chunks[i].length });
      const urls = chunks[i].map((id) => `https://open.spotify.com/track/${id}`);
      const part = await this.#runSpotdlSave(urls, signal, `chunk ${i + 1}/${chunks.length}`);
      // Caché incremental inmediata: si un chunk posterior falla o
      // hay timeout, la reanudación solo pide los bloques faltantes.
      this.#diskCache?.set(chunkKey, part, { ttlMs: this.volatileTtlMs });
      this.#diskCache?.save?.();
      this.logger.info(`  ✔ Chunk ${i + 1}/${chunks.length}: ${part.length} pista(s) (${tracks.length + part.length}/${ids.length}).`);
      tracks.push(...part);
    }
    return tracks;
  }

  async fetch(url, signal = null, { forceRefresh = false, onProgress = null } = {}) {
    const cacheKey = this.#cacheKey(url);
    const type = sourceType(url);
    const volatile = type === "playlist" || type === "artist";
    if (!forceRefresh && this.#cache.has(cacheKey)) {
      this.logger.debug(`  💾 Metadatos en RAM-caché para ${url}`);
      return this.#cache.get(cacheKey);
    }
    // Playlists/artistas cambian: disco-caché corta (30 min), no 24 h.
    // Alcanza para auditoría+fix y reintentos sin esconder pistas
    // nuevas por un día; --refresh la salta.
    if (this.#diskCache && !forceRefresh) {
      const hit = this.#diskCache.get(cacheKey, volatile ? { maxAgeMs: this.volatileTtlMs } : {});
      if (hit) {
        this.logger.info(`  💾 Metadatos en disco-caché para ${url}`);
        this.#setCache(cacheKey, hit);
        return hit;
      }
    }
    this.logger.info(`  ⏳ Leyendo metadata de Spotify: ${url}`);
    const startedAt = Date.now();
    const emitMeta = (event) => emitMetadata(
      typeof onProgress === "function" ? onProgress : this.#onProgress,
      { type: "metadata", elapsedMs: Date.now() - startedAt, ...event },
    );
    this.lastMetadataError = null;
    // Primera opción sin spotdl (Pathfinder/embed): spotdl save con
    // credenciales compartidas se rate-limita y cuelga minutos por
    // chunk de 25 (Termux 2026-12-13). spotdl queda SOLO fallback.
    let result = null;
    let primaryError = null;
    try {
      if (type === "playlist") result = await this.#fetchPlaylistPathfinder(url, cacheKey, signal, forceRefresh, emitMeta);
      else if (type === "album" || type === "track") result = await this.#fetchEmbedEntity(url, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      // La causa del camino sin spotdl se registra y se emite: es la
      // pista diagnóstica principal aunque el fallback también falle.
      const cause = classifyMetadataError(err);
      this.lastMetadataError = cause;
      primaryError = cause;
      emitMeta({ step: "metadata", status: "failed", code: cause.code, detail: cause.detail });
      this.logger.warn(`  ⚠️ Metadata sin spotdl falló (${err.message}); fallback a spotdl save.`);
      result = null;
    }
    // [#MEJORAS-6] El camino primario puede devolver null sin lanzar
    // (álbum de 100+ pistas, embed sin token): la causa quedó
    // registrada en lastMetadataError y se adopta para que el fallo
    // del fallback la mencione.
    if (result === null && !primaryError && this.lastMetadataError) {
      primaryError = this.lastMetadataError;
    }
    try {
      result ??= ((type === "playlist" || type === "album")
        ? await this.#fetchChunked(url, cacheKey, signal, forceRefresh, emitMeta)
        : null) ?? await this.#runSpotdlSave([url], signal, url);
    } catch (err) {
      // Si el fallback también falla, la causa raíz suele ser la del
      // camino sin spotdl (p. ej. Pathfinder 429): se conserva cuando
      // es específica, en vez de taparla con el timeout genérico.
      const fallbackError = classifyMetadataError(err);
      // La causa del camino sin spotdl puede venir del catch primario
      // o de un bail registrado en lastMetadataError (p. ej. el embed
      // sin token, en #embedTrackIds durante el propio fallback).
      // El error del fallback es el operativo (p. ej. el timeout de
      // spotdl, que trae la pista de rate-limit). Solo una causa raíz
      // específica de Pathfinder se conserva como código: un 429/403
      // (el respaldo también se va a rate-limitar) o un hash inválido
      // [#MEJORAS-15] (la causa accionable: actualizar el hash; el
      // timeout del fallback es solo la consecuencia).
      // Cualquier otra causa específica se conserva en el detalle
      // ("antes: ...") para que el reporte final no pierda el porqué.
      const primaryCause = primaryError ?? this.lastMetadataError ?? null;
      const isRootCause = primaryCause && (
        primaryCause.code === "METADATA_PATHFINDER_429" ||
        primaryCause.code === "METADATA_PATHFINDER_403" ||
        primaryCause.code === "METADATA_PATHFINDER_HASH_INVALID"
      );
      const cause = primaryCause && primaryCause.detail && primaryCause.detail !== fallbackError.detail
        ? { code: isRootCause ? primaryCause.code : fallbackError.code, detail: `${fallbackError.detail} (antes: ${primaryCause.detail})` }
        : fallbackError;
      this.lastMetadataError = cause;
      const structured = new AppError(
        `No se pudo leer la metadata de ${url}: ${cause.detail}`,
        cause.code,
      );
      structured.metadataError = cause;
      emitMeta({ step: "metadata", status: "failed", code: cause.code, detail: cause.detail });
      throw structured;
    }
    if (!result || (Array.isArray(result) && result.length === 0)) {
      const cause = { code: "PLAYLIST_EMPTY", detail: "La playlist se leyó bien pero no trae pistas." };
      this.lastMetadataError = cause;
      const structured = new AppError(cause.detail, cause.code);
      structured.metadataError = cause;
      emitMeta({ step: "metadata", status: "failed", ...cause });
      throw structured;
    }
    emitMeta({ step: "metadata", status: "ok", count: result.length });
    // [#MEJORAS-6] La metadata se leyó: no queda causa pendiente.
    // (Un bail registrado durante el run — p. ej. álbum de 100+ —
    // no debe sobrevivir como lastMetadataError en un fetch ok.)
    this.lastMetadataError = null;
    this.#setCache(cacheKey, result);
    if (this.#diskCache) {
      this.#diskCache.set(cacheKey, result, volatile ? { ttlMs: this.volatileTtlMs } : {});
      this.#diskCache.save?.();
    }
    return result;
  }

  // [#MEJORAS-3] Preflight del link antes de encolar: una sola
  // petición al embed público de Spotify. No toca la cola, no crea
  // carpetas ni llama a spotdl/Pathfinder: solo responde si el link
  // existe, es público y trae al menos una pista.
  //
  // Devuelve { ok: true, type, trackCount, name } o
  // { ok: false, code, detail }. `trackCount` es null cuando el
  // embed trunca (≥100 pistas: hay pistas, no se sabe cuántas).
  //
  // Fail open a propósito: si Spotify no responde, da 429/5xx o la
  // página no se puede interpretar, devuelve ok:true con
  // unverified:true y el job se encola igual. Un preflight no puede
  // distinguir "Spotify caído" de "link malo" en esos casos, y un
  // 400 falso sería peor: el fallo real llega después con el error
  // estructurado del ítem 1. Solo un abort explícito del caller
  // lanza.
  async preflight(url, { signal = null, timeoutMs = PREFLIGHT_TIMEOUT_MS } = {}) {
    const typeLabels = { playlist: "La playlist", album: "El álbum", track: "El track" };
    let type;
    let id;
    try {
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      [type, id] = parts;
    } catch {
      return { ok: false, code: "METADATA_UNKNOWN", detail: "URL de Spotify inválida." };
    }
    if (!["playlist", "album", "track"].includes(type) || !id) {
      return { ok: false, code: "METADATA_UNKNOWN", detail: "URL de Spotify inválida." };
    }
    const unverified = (reason) => ({ ok: true, type, trackCount: null, name: null, unverified: true, reason });
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res;
    try {
      res = await this.#fetchFn(`https://open.spotify.com/embed/${type}/${id}`, { signal: combined });
    } catch (err) {
      if (signal?.aborted) throw err;
      return unverified(combined.aborted ? "timeout" : "network");
    }
    if (!res.ok) {
      // 404 en el embed: Spotify no distingue "no existe" de "no es
      // pública" en esta vía; el detalle lo dice tal cual.
      if (res.status === 404) {
        return { ok: false, code: "PLAYLIST_NOT_FOUND", detail: `${typeLabels[type]} no existe o no es pública en Spotify.` };
      }
      // 429/403/5xx: Spotify flaqueando o anti-bot; no se puede
      // afirmar que el link sea malo → fail open.
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        return unverified(`http-${res.status}`);
      }
      return { ok: false, code: "METADATA_EMBED_FAILED", detail: `Spotify devolvió HTTP ${res.status} al verificar el link.` };
    }
    let html;
    try {
      html = await res.text();
    } catch {
      return unverified("read");
    }
    const { entity, status: pageStatus } = parseEmbedPage(html);
    // Spotify sirve la página de error con HTTP 200 y el 404 adentro
    // de __NEXT_DATA__ (props.pageProps.status), sin entidad: eso sí
    // es afirmable, igual que un 404 HTTP. Verificado en vivo con un
    // ID inexistente en el Debian (2026-12-20).
    if (!entity && pageStatus === 404) {
      return { ok: false, code: "PLAYLIST_NOT_FOUND", detail: `${typeLabels[type]} no existe o no es pública en Spotify.` };
    }
    // Sin entidad y sin status 404 no se puede afirmar nada del
    // recurso (el embed puede haber cambiado de forma): fail open.
    if (!entity) return unverified("no-entity");
    const name = entity.name ?? entity.title ?? null;
    if (type === "track") {
      const artists = (entity.artists ?? []).map((a) => a?.name).filter(Boolean);
      if (!entity.title || artists.length === 0 || !entity.duration) return unverified("incomplete");
      return { ok: true, type, trackCount: 1, name: entity.title };
    }
    if (type === "album") {
      const list = entity.trackList ?? [];
      if (list.length === 0) return { ok: false, code: "PLAYLIST_EMPTY", detail: "El álbum no trae pistas." };
      return { ok: true, type, trackCount: list.length >= 100 ? null : list.length, name };
    }
    const ids = extractEmbedTrackIds(html);
    if (ids.length === 0) return { ok: false, code: "PLAYLIST_EMPTY", detail: "La playlist no tiene pistas." };
    return { ok: true, type, trackCount: ids.length >= 100 ? null : ids.length, name };
  }

  // artista) vía oEmbed de Spotify, sin auth. Es el RESPALDO: la fuente
  // principal es `list_name`, que spotdl save ya trae en cada pista
  // (verificado en spotdl/types/song.py, campo Optional con default
  // None); oEmbed solo se usa cuando las pistas no lo traen (metadata
  // fallida o lista sin nombre). Nunca lanza: sin red, HTTP != 200,
  // JSON inválido o sin título → null y el caller sigue en plano
  // (sin subcarpeta).
  // Verificado en vivo 2026-11-28: playlist 6d5KMZKSzfxRhST1KQre0H →
  // "Comunes", álbum 4aawyAB9vmqN3uQ7FjRGTy → "Global Warming".
  async fetchCollectionName(url, signal = null) {
    try {
      const endpoint = `https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`;
      const timeout = AbortSignal.timeout(5000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetchFn(endpoint, { signal: combined });
      if (!res.ok) return null;
      const data = await res.json();
      const title = typeof data?.title === "string" ? data.title.trim() : "";
      return title === "" ? null : title;
    } catch (err) {
      this.logger.debug(
        `  No se pudo resolver el nombre de la colección (${url}): ${err.message}`,
      );
      return null;
    }
  }
}
