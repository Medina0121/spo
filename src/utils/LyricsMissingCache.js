// src/utils/LyricsMissingCache.js
//
// [#FASE0-SIN-LETRA] Cache negativo de letras: pistas cuya busqueda
// de .lrc fue CONCLUYENTE (qqmusic y lrclib consultados y sin letra
// sincronizada valida) no se re-buscan en cada corrida. En la
// biblioteca real de Arturo eran 17 pistas (13 sin letra + 4 planas,
// casi todo guaracha/electronica) re-consultadas siempre, quemando
// minutos y 429 en Termux.
//
// Regla anti-falso-negativo: solo entra aqui lo concluyente. Si un
// proveedor principal no se consulto (circuito abierto, error de
// red, HTTP 429/5xx), saveLrc marca conclusive=false y NO se
// cachea: se reintenta la proxima corrida. Netease (degradado, 0
// exitos en logs reales) no bloquea el cache si qq+lrclib
// respondieron: esperarlo seria no cachear nunca.
//
// Clave: ruta relativa del audio respecto a la carpeta de musica.
// Si el archivo se renombra, la clave cambia y se re-busca (correcto
// y simple). Huella size+mtime invalida si el audio cambio.
//
// Formato: { version: 1, savedAt, entries: { "<rel>": {
//   result: "missing"|"plain", checkedAt, expiresAt,
//   size, mtimeMs } } }
import fs from "node:fs";
import path from "node:path";

const FILE_VERSION = 1;
export const DEFAULT_LYRICS_MISSING_TTL_MS = 30 * 24 * 3600 * 1000;

export const audioFingerprint = (stat) => ({
  size: stat?.size ?? null,
  mtimeMs: stat?.mtimeMs != null ? Math.round(stat.mtimeMs) : null,
});

export default class LyricsMissingCache {
  #filePath;
  #logger;
  #ttlMs;
  #now;
  #entries = new Map();
  #dirty = false;

  constructor({
    logDir,
    logger,
    ttlMs = DEFAULT_LYRICS_MISSING_TTL_MS,
    now = () => Date.now(),
  }) {
    this.#filePath = path.join(logDir, "lyrics-missing.json");
    this.#logger = logger;
    this.#ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0;
    this.#now = now;
    if (this.enabled) this.#load();
  }

  get enabled() {
    return this.#ttlMs > 0;
  }

  #load() {
    if (!fs.existsSync(this.#filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
      if (raw?.version !== FILE_VERSION) {
        this.#logger.debug(
          `  ⚠️ lyrics-missing.json tiene versión distinta (${raw?.version}). Ignorando.`,
        );
        return;
      }
      for (const [rel, entry] of Object.entries(raw.entries ?? {})) {
        if (entry && (entry.result === "missing" || entry.result === "plain")) {
          this.#entries.set(rel, entry);
        }
      }
      if (this.#entries.size > 0) {
        this.#logger.debug(
          `  📚 lyrics-missing: ${this.#entries.size} entrada(s) cargada(s)`,
        );
      }
    } catch (err) {
      this.#logger.debug(
        `  ⚠️ No se pudo cargar lyrics-missing: ${err.message}`,
      );
    }
  }

  // Entrada vigente para `rel` si no vencio y el audio no cambio.
  // Vencida o con otra huella: se borra y se re-busca normal.
  get(rel, fingerprint = null) {
    if (!this.enabled) return null;
    const entry = this.#entries.get(rel);
    if (!entry) return null;
    const expiresAt = new Date(entry.expiresAt).getTime();
    const sameAudio =
      !fingerprint ||
      (entry.size === fingerprint.size &&
        entry.mtimeMs === fingerprint.mtimeMs);
    if (!Number.isFinite(expiresAt) || this.#now() >= expiresAt || !sameAudio) {
      this.#entries.delete(rel);
      this.#dirty = true;
      return null;
    }
    return entry;
  }

  record(rel, result, fingerprint = null) {
    if (!this.enabled || !rel) return false;
    if (result !== "missing" && result !== "plain") return false;
    const now = this.#now();
    this.#entries.set(rel, {
      result,
      checkedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.#ttlMs).toISOString(),
      size: fingerprint?.size ?? null,
      mtimeMs: fingerprint?.mtimeMs ?? null,
    });
    this.#dirty = true;
    return true;
  }

  remove(rel) {
    if (this.#entries.delete(rel)) this.#dirty = true;
  }

  // Poda: solo quedan entradas de audios que siguen sin .lrc valido.
  // Si aparecio el .lrc o desaparecio el audio, la entrada sobra.
  pruneTo(validRels) {
    const valid = validRels instanceof Set ? validRels : new Set(validRels);
    let removed = 0;
    for (const rel of [...this.#entries.keys()]) {
      if (!valid.has(rel)) {
        this.#entries.delete(rel);
        removed++;
      }
    }
    if (removed > 0) {
      this.#dirty = true;
      this.#logger.debug(
        `  🧹 lyrics-missing: ${removed} entrada(s) podada(s) (con .lrc o sin audio)`,
      );
    }
    return removed;
  }

  save() {
    if (!this.#dirty) return;
    const tmpPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      const payload = {
        version: FILE_VERSION,
        savedAt: new Date(this.#now()).toISOString(),
        entries: Object.fromEntries(this.#entries),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
      fs.renameSync(tmpPath, this.#filePath);
      this.#dirty = false;
    } catch (err) {
      this.#logger.warn(
        `  ⚠️ No se pudo guardar lyrics-missing: ${err.message}`,
      );
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignorar */
      }
    }
  }

  get size() {
    return this.#entries.size;
  }
}
