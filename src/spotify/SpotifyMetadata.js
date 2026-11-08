// src/spotify/SpotifyMetadata.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import AppError from "../errors/AppError.js";

export default class SpotifyMetadata {
  #cache = new Map();
  // [#MEJORA-7] Cap del caché en RAM. 100 entradas es ~1 MB y cubre
  // cualquier caso de uso razonable.
  #maxCacheSize = 100;
  // [#MEJORA-CACHE] Caché de disco opcional (inyectado por orchestrator).
  // Persiste entre runs para evitar `spotify save` repetido en la misma
  // playlist. Si no se inyecta, comportamiento idéntico al anterior.
  #diskCache;

  constructor({ processFactory, logger, diskCache = null }) {
    this.processFactory = processFactory;
    this.logger = logger;
    this.#diskCache = diskCache;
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

  async fetch(url, signal = null) {
    // [#FIX-CACHE-KEY] La clave ignora query params (?si=...) y
    // fragmento: la misma playlist con distinto `si=` es la misma
    // playlist y no debe generar otra entrada de caché ni otro
    // `spotdl save`. La URL original se sigue pasando a spotdl.
    const cacheKey = this.#cacheKey(url);

    // 1) LRU en memoria (mismo run)
    if (this.#cache.has(cacheKey)) {
      this.logger.debug(`  💾 Metadatos en RAM-caché para ${url}`);
      return this.#cache.get(cacheKey);
    }

    // 2) Disco-caché (sobrevive entre runs)
    if (this.#diskCache) {
      const hit = this.#diskCache.get(cacheKey);
      if (hit) {
        this.logger.info(`  💾 Metadatos en disco-caché para ${url}`);
        this.#setCache(cacheKey, hit);
        return hit;
      }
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
      // [#MEJORA-CACHE] Guardar en disco-caché para futuros runs.
      if (this.#diskCache) this.#diskCache.set(cacheKey, result);
      return result;
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }
}
