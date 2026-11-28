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

  constructor({ processFactory, logger, diskCache = null, fetchFn = null }) {
    this.processFactory = processFactory;
    this.logger = logger;
    this.#diskCache = diskCache;
    this.#fetchFn = fetchFn ?? fetch;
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

  async fetch(url, signal = null, { forceRefresh = false } = {}) {
    // [#FIX-CACHE-KEY] La clave ignora query params (?si=...) y
    // fragmento: la misma playlist con distinto `si=` es la misma
    // playlist y no debe generar otra entrada de caché ni otro
    // `spotdl save`. La URL original se sigue pasando a spotdl.
    const cacheKey = this.#cacheKey(url);
    // [#FASE7-CACHE] Las listas de playlist/artist CAMBIAN (se agregan
    // canciones): cachearlas en disco con TTL de 24 h dejaba las pistas
    // nuevas invisibles hasta que expirara (bug 2026-11-28: playlist de
    // 9 + 2 nuevas solo descargó las 9 viejas). Track y álbum son
    // contenido estable y sí usan disco-caché. El caché en RAM sigue
    // para todos (mismo run, sin staleness entre runs). forceRefresh
    // (--refresh) salta ambos cachés.
    const type = sourceType(url);
    const volatile = type === "playlist" || type === "artist";

    // 1) LRU en memoria (mismo run)
    if (!forceRefresh && this.#cache.has(cacheKey)) {
      this.logger.debug(`  💾 Metadatos en RAM-caché para ${url}`);
      return this.#cache.get(cacheKey);
    }

    // 2) Disco-caché (sobrevive entre runs)
    if (this.#diskCache && !volatile && !forceRefresh) {
      const hit = this.#diskCache.get(cacheKey);
      if (hit) {
        this.logger.info(`  💾 Metadatos en disco-caché para ${url}`);
        this.#setCache(cacheKey, hit);
        return hit;
      }
    }
    if (volatile) {
      this.logger.debug(
        `  Lista de ${type}: sin disco-caché (siempre fresca) para ${url}`,
      );
    }

    // 3) Fetch real con spotdl
    const tmpFile = path.join(
      os.tmpdir(),
      `spotify-meta-${crypto.randomUUID()}.spotdl`,
    );

    try {
      const proc = this.processFactory.create([
        "save",
        url,
        "--save-file",
        tmpFile,
        "--log-level",
        "ERROR",
      ]);

      // [#FIX-ABORT] La señal viene de DownloadQueue.
      await proc.run({ timeoutMs: 30 * 60_000, signal });

      if (!fs.existsSync(tmpFile)) {
        throw new AppError("SpotDL no generó metadatos.", "METADATA_MISSING");
      }

      const raw = fs.readFileSync(tmpFile, "utf8");
      const data = JSON.parse(raw);
      const result = Array.isArray(data) ? data : [data];
      this.#setCache(cacheKey, result);
      // [#MEJORA-CACHE] Guardar en disco-caché para futuros runs, salvo
      // listas volátiles (playlist/artist): su contenido cambia y el
      // disco-caché las dejaría viejas (ver [#FASE7-CACHE] arriba).
      if (this.#diskCache && !volatile) this.#diskCache.set(cacheKey, result);
      return result;
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }

  // [#PUBLICA-NOMBRE] Nombre real de la colección (playlist/álbum/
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
