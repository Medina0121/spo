// src/utils/LyricsProviderStore.js
//
// [#NEW-LYRICS-PROVIDERS] Persistencia del proveedor de letras por archivo.
//
// Motivo: `lyricsMap` en orchestrator vive solo en memoria durante un run.
// En reruns sin cambios queda vacío, y `lyricsByFile` en el reporte omite
// los .lrc pre-existentes, subreportando el estado real del disco.
//
// Este store mantiene un mapping basename(.mp3) → provider que:
//   - Se actualiza cada vez que un .lrc se escribe (qqmusic/lrclib/netease/deezer).
//   - Se poda al final de cada run, dejando solo entradas con .mp3 + .lrc vigentes.
//   - Permite armar un snapshot post-run honesto de lyricsByFile.
//
// Formato: { version: 1, savedAt, providers: { "<basename>.mp3": "qqmusic" } }
import fs from "node:fs";
import path from "node:path";

const FILE_VERSION = 1;

export default class LyricsProviderStore {
  #filePath;
  #logger;
  #providers = new Map();
  #dirty = false;

  constructor({ logDir, logger }) {
    this.#filePath = path.join(logDir, "lyrics-providers.json");
    this.#logger = logger;
    this.#load();
  }

  #load() {
    if (!fs.existsSync(this.#filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
      if (raw?.version !== FILE_VERSION) {
        this.#logger.debug(
          `  ⚠️ lyrics-providers.json tiene versión distinta (${raw?.version}). Ignorando.`,
        );
        return;
      }
      for (const [k, v] of Object.entries(raw.providers ?? {})) {
        if (typeof v === "string" && v.length > 0) {
          this.#providers.set(k, v);
        }
      }
      if (this.#providers.size > 0) {
        this.#logger.debug(
          `  📚 lyrics-providers: ${this.#providers.size} entrada(s) cargada(s)`,
        );
      }
    } catch (err) {
      this.#logger.debug(
        `  ⚠️ No se pudo cargar lyrics-providers: ${err.message}`,
      );
    }
  }

  get(basename) {
    return this.#providers.get(basename) ?? null;
  }

  set(basename, provider) {
    if (!basename || !provider) return;
    if (this.#providers.get(basename) === provider) return;
    this.#providers.set(basename, provider);
    this.#dirty = true;
  }

  // [#NEW-LYRICS-PROVIDERS] Merge en bloque (útil al final del run).
  setMany(map) {
    for (const [k, v] of map.entries()) this.set(k, v);
  }

  // [#NEW-LYRICS-PROVIDERS] Poda dura: elimina cualquier entrada cuyo
  // basename no esté en `validBasenames`. Se llama al final del run con
  // el set de archivos que tienen .mp3 + .lrc vigentes en disco.
  pruneTo(validBasenames) {
    const valid =
      validBasenames instanceof Set ? validBasenames : new Set(validBasenames);
    let removed = 0;
    for (const key of [...this.#providers.keys()]) {
      if (!valid.has(key)) {
        this.#providers.delete(key);
        removed++;
      }
    }
    if (removed > 0) {
      this.#dirty = true;
      this.#logger.debug(
        `  🧹 lyrics-providers: ${removed} entrada(s) eliminada(s) (sin .mp3/.lrc)`,
      );
    }
  }

  // [#NEW-LYRICS-PROVIDERS] Escritura atómica (tmp + rename), igual que el
  // resto de archivos de estado del proyecto.
  save() {
    if (!this.#dirty) return;
    const tmpPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      const payload = {
        version: FILE_VERSION,
        savedAt: new Date().toISOString(),
        providers: Object.fromEntries(this.#providers),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
      fs.renameSync(tmpPath, this.#filePath);
      this.#dirty = false;
    } catch (err) {
      this.#logger.warn(
        `  ⚠️ No se pudo guardar lyrics-providers: ${err.message}`,
      );
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignorar */
      }
    }
  }

  get size() {
    return this.#providers.size;
  }
}
