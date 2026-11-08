// src/utils/KnownFailedUrls.js
import fs from "node:fs";
import path from "node:path";

const FILE_VERSION = 1;

const KNOWN_FAILURE_PATTERNS = [
  { regex: /Sign in to confirm your age/i, reason: "age-restricted" },
  { regex: /This video is private/i, reason: "private" },
  { regex: /This video has been removed/i, reason: "removed" },
  { regex: /This video is not available/i, reason: "unavailable" },
  { regex: /Video unavailable/i, reason: "unavailable" },
  {
    regex: /The uploader has not made this video available in your country/i,
    reason: "geo-blocked",
  },
];

export function classifyYtDlpFailure(message) {
  const msg = String(message || "");
  for (const { regex, reason } of KNOWN_FAILURE_PATTERNS) {
    if (regex.test(msg)) return reason;
  }
  return null;
}

export default class KnownFailedUrls {
  #filePath;
  #logger;
  #urls = new Map();
  #ttlMs;
  #maxEntries;
  #dirty = false;

  constructor({
    logDir,
    logger,
    ttlMs = 30 * 24 * 3600 * 1000,
    maxEntries = 500,
  }) {
    this.#filePath = path.join(logDir, "known-failed-urls.json");
    this.#logger = logger;
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#load();
  }

  #load() {
    if (!fs.existsSync(this.#filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
      if (raw?.version !== FILE_VERSION) {
        this.#logger.debug(
          `  ⚠️ known-failed-urls.json tiene versión distinta (${raw?.version}). Ignorando.`,
        );
        return;
      }
      const now = Date.now();
      let expiradas = 0;
      for (const [id, entry] of Object.entries(raw.urls ?? {})) {
        const addedAt = entry?.addedAt ? new Date(entry.addedAt).getTime() : 0;
        if (now - addedAt > this.#ttlMs) {
          expiradas++;
          continue;
        }
        this.#urls.set(id, entry);
      }
      if (this.#urls.size > 0) {
        this.#logger.debug(
          `  📚 known-failed-urls: ${this.#urls.size} entrada(s) vigente(s), ${expiradas} expirada(s)`,
        );
      }
    } catch (err) {
      this.#logger.debug(
        `  ⚠️ No se pudo cargar known-failed-urls: ${err.message}`,
      );
    }
  }

  has(videoId) {
    return this.#urls.has(videoId);
  }

  add(videoId, reason) {
    if (this.#urls.has(videoId)) return false;
    this.#urls.set(videoId, {
      reason,
      addedAt: new Date().toISOString(),
    });
    this.#dirty = true;
    return true;
  }

  #enforceLimit() {
    if (this.#urls.size <= this.#maxEntries) return;
    const sorted = [...this.#urls.entries()].sort(
      (a, b) =>
        new Date(a[1].addedAt).getTime() - new Date(b[1].addedAt).getTime(),
    );
    const toRemove = sorted.slice(0, this.#urls.size - this.#maxEntries);
    for (const [id] of toRemove) this.#urls.delete(id);
    this.#logger.debug(
      `  🧹 known-failed-urls: eliminadas ${toRemove.length} entrada(s) antiguas`,
    );
  }

  // [#MEJORA-1] Escritura atómica: escribimos a .tmp y renombramos.
  // Antes, si el proceso moría a mitad del writeFileSync, el JSON quedaba
  // truncado y el siguiente run crasheaba al parsear.
  save() {
    if (!this.#dirty) return;
    this.#enforceLimit();
    const tmpPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      const payload = {
        version: FILE_VERSION,
        savedAt: new Date().toISOString(),
        urls: Object.fromEntries(this.#urls),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
      fs.renameSync(tmpPath, this.#filePath);
      this.#logger.debug(
        `  💾 known-failed-urls guardado (${this.#urls.size} entrada(s))`,
      );
      this.#dirty = false;
    } catch (err) {
      this.#logger.warn(
        `  ⚠️ No se pudo guardar known-failed-urls: ${err.message}`,
      );
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignorar */
      }
    }
  }

  get size() {
    return this.#urls.size;
  }
}
