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

  async fetch(url) {
    // 1) LRU en memoria (mismo run)
    if (this.#cache.has(url)) {
      this.logger.debug(`  💾 Metadatos en RAM-caché para ${url}`);
      return this.#cache.get(url);
    }

    // 2) Disco-caché (sobrevive entre runs)
    if (this.#diskCache) {
      const hit = this.#diskCache.get(url);
      if (hit) {
        this.logger.info(`  💾 Metadatos en disco-caché para ${url}`);
        this.#setCache(url, hit);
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

      await proc.run({ timeoutMs: 30 * 60_000 });

      if (!fs.existsSync(tmpFile)) {
        throw new AppError("SpotDL no generó metadatos.", "METADATA_MISSING");
      }

      const raw = fs.readFileSync(tmpFile, "utf8");
      const data = JSON.parse(raw);
      const result = Array.isArray(data) ? data : [data];
      this.#setCache(url, result);
      // [#MEJORA-CACHE] Guardar en disco-caché para futuros runs.
      if (this.#diskCache) this.#diskCache.set(url, result);
      return result;
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
  }
}
