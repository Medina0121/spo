// src/utils/PersistentCache.js
//
// [#MEJORA-CACHE] Caché genérico respaldado por disco con TTL y límite
// de tamaño. Se usa para:
//   - Metadata de playlists (24h): evita `spotify save` repetido.
//   - Búsquedas yt-dlp (7d): evita ytsearch + scoring repetido.
//
// Formato: { version: 1, savedAt, entries: { <key>: { value, savedAt } } }
import fs from "node:fs";
import path from "node:path";

const FILE_VERSION = 1;

export default class PersistentCache {
  #filePath;
  #logger;
  #ttlMs;
  #maxEntries;
  #entries = new Map();
  #dirty = false;

  constructor({
    filePath,
    logger,
    ttlMs = 24 * 3600 * 1000,
    maxEntries = 500,
  }) {
    this.#filePath = filePath;
    this.#logger = logger;
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#load();
  }

  #load() {
    if (!fs.existsSync(this.#filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
      if (raw?.version !== FILE_VERSION) return;
      const now = Date.now();
      let expiradas = 0;
      for (const [k, v] of Object.entries(raw.entries ?? {})) {
        const savedAt = v?.savedAt ? new Date(v.savedAt).getTime() : 0;
        if (now - savedAt > (v?.ttlMs ?? this.#ttlMs)) {
          expiradas++;
          continue;
        }
        this.#entries.set(k, v);
      }
      if (this.#entries.size > 0) {
        this.#logger.debug(
          `  💾 cache "${path.basename(this.#filePath)}": ${this.#entries.size} entrada(s), ${expiradas} expirada(s)`,
        );
      }
    } catch (err) {
      this.#logger.debug(
        `  ⚠️ No se pudo cargar cache ${path.basename(this.#filePath)}: ${err.message}`,
      );
    }
  }

  get(key, { maxAgeMs = null } = {}) {
    const entry = this.#entries.get(key);
    if (!entry) return null;
    const savedAt = entry?.savedAt ? new Date(entry.savedAt).getTime() : 0;
    const ttlMs = Math.min(entry?.ttlMs ?? this.#ttlMs, maxAgeMs ?? Infinity);
    if (Date.now() - savedAt > ttlMs) {
      this.#entries.delete(key);
      this.#dirty = true;
      return null;
    }
    return entry.value;
  }

  set(key, value, { ttlMs = null } = {}) {
    this.#entries.set(key, {
      value,
      savedAt: new Date().toISOString(),
      ...(ttlMs ? { ttlMs } : {}),
    });
    this.#dirty = true;
  }

  delete(key) {
    if (this.#entries.delete(key)) this.#dirty = true;
  }

  #enforceLimit() {
    if (this.#entries.size <= this.#maxEntries) return;
    const sorted = [...this.#entries.entries()].sort(
      (a, b) =>
        new Date(a[1].savedAt).getTime() - new Date(b[1].savedAt).getTime(),
    );
    const toRemove = sorted.slice(0, this.#entries.size - this.#maxEntries);
    for (const [k] of toRemove) this.#entries.delete(k);
    this.#logger.debug(
      `  🧹 cache ${path.basename(this.#filePath)}: ${toRemove.length} entrada(s) antigua(s) eliminada(s)`,
    );
  }

  // [#MEJORA-CACHE] Escritura atómica (tmp + rename), igual que el resto
  // de archivos de estado del proyecto.
  save() {
    if (!this.#dirty) return;
    this.#enforceLimit();
    const tmp = `${this.#filePath}.${process.pid}.tmp`;
    try {
      const payload = {
        version: FILE_VERSION,
        savedAt: new Date().toISOString(),
        entries: Object.fromEntries(this.#entries),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
      fs.renameSync(tmp, this.#filePath);
      this.#dirty = false;
    } catch (err) {
      this.#logger.warn(
        `  ⚠️ No se pudo guardar cache ${path.basename(this.#filePath)}: ${err.message}`,
      );
      try {
        fs.rmSync(tmp, { force: true });
      } catch {}
    }
  }

  get size() {
    return this.#entries.size;
  }
}
