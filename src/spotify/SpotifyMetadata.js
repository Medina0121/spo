// src/spotify/SpotifyMetadata.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import AppError from "../errors/AppError.js";
import SpotifyUrl from "./SpotifyUrl.js";
import fetch from "node-fetch";

// [#FASE7-CACHE] Tipo de recurso Spotify para decidir el disco-caché.
// null si la URL no se puede clasificar (comportamiento anterior: cacheable).
function sourceType(url) {
  try {
    return new SpotifyUrl(url).type;
  } catch {
    return null;
  }
}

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

  constructor({
    processFactory,
    logger,
    diskCache = null,
    fetchFn = null,
    // Chunk de 25 pistas: acota cada spotdl save (timeout/reintento
    // por bloque) sin multiplicar procesos en playlists chicas.
    chunkSize = 25,
    timeoutMs = 5 * 60_000,
    attempts = 2,
    progressMs = 30_000,
    volatileTtlMs = 30 * 60_000,
  }) {
    this.processFactory = processFactory;
    this.logger = logger;
    this.#diskCache = diskCache;
    this.#fetchFn = fetchFn ?? fetch;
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
  async #embedTrackIds(url, signal) {
    try {
      const u = new URL(url);
      const parts = u.pathname.split("/").filter(Boolean);
      if (!["playlist", "album"].includes(parts[0]) || !parts[1]) return null;
      const endpoint = `https://open.spotify.com/embed/${parts[0]}/${parts[1]}`;
      const timeout = AbortSignal.timeout(15000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const res = await this.#fetchFn(endpoint, { signal: combined });
      if (!res.ok) return null;
      const html = await res.text();
      const ids = [];
      const seen = new Set();
      for (const m of html.matchAll(/(?:spotify:track:|\/track\/)([A-Za-z0-9]{22})/g)) {
        if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
      }
      if (ids.length === 0) return null;
      if (ids.length < 100) return ids;
      // Playlist >100: el embed trunca sin paginación ni total
      // (verificado en vivo 2026-12-13, Todo 155 pistas). Se pagina
      // el resto vía Pathfinder con el token anónimo del propio
      // embed; si falla, null y spotdl save completo, nunca parcial.
      if (parts[0] !== "playlist") return null;
      const token = html.match(/"accessToken":"([^"]+)"/)?.[1];
      if (!token) return null;
      return await this.#pathfinderTrackIds(parts[1], token, ids, seen, signal);
    } catch {
      return null;
    }
  }

  // Query persistida fetchPlaylistContents (api-partner). Ruta no
  // oficial: el hash rota de vez en cuando. Verificado en vivo
  // 2026-12-13: offset=100 devolvió 55 items, totalCount=155.
  async #pathfinderTrackIds(playlistId, token, ids, seen, signal) {
    const hash = "21ea11a6ac75a5f3e01fd365d29c18e0a4a8b7dc09f89bbb5d73910190c6acaf";
    let offset = ids.length;
    let total = null;
    while (total === null || offset < total) {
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
      if (!res.ok) throw new Error(`Pathfinder HTTP ${res.status}`);
      const data = await res.json();
      const content = data?.data?.playlistV2?.content;
      if (!content || !Array.isArray(content.items)) throw new Error("Pathfinder sin contenido");
      total = typeof content.totalCount === "number" ? content.totalCount : offset + content.items.length;
      if (content.items.length === 0) break;
      for (const item of content.items) {
        const m = (item?.itemV2?.data?.uri ?? "").match(/^spotify:track:([A-Za-z0-9]{22})$/);
        if (m && !seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]); }
      }
      offset += content.items.length;
      this.logger.info(`  📄 Playlist grande: ${Math.min(offset, total)}/${total} pista(s) listadas…`);
    }
    if (total !== null && offset < total) throw new Error("Pathfinder devolvió lista incompleta");
    return ids;
  }

  async #fetchChunked(url, cacheKey, signal, forceRefresh = false) {
    const ids = await this.#embedTrackIds(url, signal);
    if (!ids) return null;
    const chunks = [];
    for (let i = 0; i < ids.length; i += this.chunkSize) chunks.push(ids.slice(i, i + this.chunkSize));
    this.logger.info(`  📦 Metadata por chunks: ${ids.length} pista(s) en ${chunks.length} bloque(s) de ${this.chunkSize}.`);
    const tracks = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkKey = `${cacheKey}::chunk::${crypto.createHash("sha1").update(chunks[i].join(",")).digest("hex")}`;
      const cached = forceRefresh ? null : this.#diskCache?.get(chunkKey, { maxAgeMs: this.volatileTtlMs });
      if (cached) {
        this.logger.info(`  💾 Chunk ${i + 1}/${chunks.length} desde caché (${cached.length} pista(s)).`);
        tracks.push(...cached);
        continue;
      }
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

  async fetch(url, signal = null, { forceRefresh = false } = {}) {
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
    const result = ((type === "playlist" || type === "album")
      ? await this.#fetchChunked(url, cacheKey, signal, forceRefresh)
      : null) ?? await this.#runSpotdlSave([url], signal, url);
    this.#setCache(cacheKey, result);
    if (this.#diskCache) {
      this.#diskCache.set(cacheKey, result, volatile ? { ttlMs: this.volatileTtlMs } : {});
      this.#diskCache.save?.();
    }
    return result;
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
