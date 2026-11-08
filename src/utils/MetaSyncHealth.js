// src/utils/MetaSyncHealth.js
//
// [#FIX-META-HEALTH] Persistencia del estado de salud de `spotdl meta`.
//
// Motivo: en algunos entornos `spotdl meta` se cuelga 60s y muere por
// timeout aunque las credenciales de Spotify sean VÁLIDAS (verificado
// contra accounts.spotify.com). Como el usuario no puede depurarlo
// fácilmente, persistimos el fallo para no perder 60s × run.
//
// Reglas:
//   - Cada timeout incrementa un contador de fallos consecutivos.
//   - 3 fallos seguidos → sync deshabilitado por `disableMs` (7 días).
//   - Tras el disable, se intenta 1 vez. Si falla → re-disable.
//   - Éxito resetea el contador.
//
// Formato: { version: 1, failures: N, lastFailureAt, disabledUntil }
//
import fs from "node:fs";
import path from "node:path";

const FILE_VERSION = 1;
const MAX_FAILURES = 3;
const DISABLE_MS = 7 * 24 * 3600 * 1000; // 7 días

export default class MetaSyncHealth {
  #filePath;
  #logger;
  #state = {
    version: FILE_VERSION,
    failures: 0,
    lastFailureAt: null,
    disabledUntil: null,
  };
  #dirty = false;

  constructor({ logDir, logger }) {
    this.#filePath = path.join(logDir, "meta-sync-failures.json");
    this.#logger = logger;
    this.#load();
  }

  #load() {
    if (!fs.existsSync(this.#filePath)) {
      // [#FIX-META-HEALTH] Primera ejecución: marcamos dirty para que
      // `save()` cree el archivo baseline { failures: 0, ... }. Antes,
      // si sync_metadata=false (o el sync nunca llegaba a correr), el
      // archivo no se creaba y era confuso no verlo en logs/. Así queda
      // un archivo visible que refleja el estado "sano" por defecto.
      this.#dirty = true;
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.#filePath, "utf8"));
      if (raw?.version === FILE_VERSION) {
        this.#state = { ...this.#state, ...raw };
      }
    } catch (err) {
      this.#logger.debug(
        `  ⚠️ No se pudo cargar meta-sync-failures: ${err.message}`,
      );
    }
  }

  /**
   * ¿Debe saltarse el sync ahora mismo?
   * @returns {{skip: boolean, reason: string|null}}
   */
  shouldSkip() {
    const until = this.#state.disabledUntil;
    if (!until) return { skip: false, reason: null };
    const untilMs = new Date(until).getTime();
    if (Date.now() < untilMs) {
      const days = Math.ceil((untilMs - Date.now()) / (24 * 3600 * 1000));
      return {
        skip: true,
        reason: `deshabilitado por ${days} día(s) tras ${this.#state.failures} fallo(s)`,
      };
    }
    return { skip: false, reason: null };
  }

  recordSuccess() {
    if (this.#state.failures > 0 || this.#state.disabledUntil) {
      this.#logger.debug("  ✔ meta-sync-health: fallos reseteados tras éxito");
    }
    this.#state.failures = 0;
    this.#state.lastFailureAt = null;
    this.#state.disabledUntil = null;
    this.#dirty = true;
  }

  recordFailure() {
    this.#state.failures = (this.#state.failures || 0) + 1;
    this.#state.lastFailureAt = new Date().toISOString();
    if (this.#state.failures >= MAX_FAILURES) {
      this.#state.disabledUntil = new Date(
        Date.now() + DISABLE_MS,
      ).toISOString();
      this.#logger.warn(
        `  ⚠️ meta-sync-health: ${this.#state.failures} fallos consecutivos. ` +
          `Deshabilitando sync por 7 días.`,
      );
    }
    this.#dirty = true;
  }

  save() {
    if (!this.#dirty) return;
    const tmpPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(this.#state, null, 2));
      fs.renameSync(tmpPath, this.#filePath);
      this.#dirty = false;
    } catch (err) {
      this.#logger.warn(
        `  ⚠️ No se pudo guardar meta-sync-failures: ${err.message}`,
      );
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
  }

  get failures() {
    return this.#state.failures || 0;
  }
}
