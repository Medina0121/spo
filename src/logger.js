// src/logger.js
import pino from "pino";
import fs from "node:fs";
import path from "node:path";
import { getConfig } from "./config.js";

// [#FIX-TESTS] Logger perezoso. Antes, importar este módulo creaba el
// transporte de pino de inmediato (leyendo config y creando el archivo
// de log), así que cualquier módulo que importara `logger` arrastraba
// ese side effect. Ahora el pino real se crea en el primer log; importar
// el módulo es inocuo y los tests pueden importar lo que necesiten sin
// tocar el filesystem.
// [#FASE5-M16] Paths de redacción (exportados para testear que
// client_id está cubierto). pino solo redacta campos de objeto; los
// secretos interpolados en el mensaje se cubren con sanitizeSecrets.
export const REDACT_PATHS = [
  // Nombres exactos: pino `*.x` solo redacta x anidado, no el campo
  // de nivel superior (p. ej. logger.info({ client_id }) pasaba tal
  // cual). Los comodines de abajo cubren los anidados.
  "client_id",
  "client_secret",
  "access_token",
  "refresh_token",
  "arl",
  "token",
  "cookie",
  "cookies",
  "authorization",
  "password",
  "bearer",
  "api_key",
  "apikey",
  "deezer.arl",
  "spotify.client_id",
  "spotify.client_secret",
  "spotify.access_token",
  "spotify.refresh_token",
  "*.client_id",
  "*.client_secret",
  "*.access_token",
  "*.refresh_token",
  "*.token",
  "*.arl",
  "*.cookie",
  "*.cookies",
  "*.authorization",
  "*.Authorization",
  "*.password",
  "*.bearer",
  "*.api_key",
  "*.apikey",
  "headers.cookie",
  "headers.Cookie",
  "headers.authorization",
  "headers.Authorization",
];

// [#FASE5-B8] Rotación de log sin dependencia nueva: si el archivo
// supera el máximo, se rota a .1/.2/.3 antes de abrir el transporte.
// (pino-roll haría lo mismo, pero es otra dependencia + lockfile.)
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const LOG_MAX_BACKUPS = 3;

export function rotateLogFile(logPath, { maxBytes = LOG_MAX_BYTES, maxBackups = LOG_MAX_BACKUPS } = {}) {
  try {
    const stat = fs.statSync(logPath);
    if (!stat.isFile() || stat.size <= maxBytes) return false;
    const backup = (n) => `${logPath}.${n}`;
    try {
      fs.rmSync(backup(maxBackups), { force: true });
    } catch {
      /* ignorar */
    }
    for (let n = maxBackups - 1; n >= 1; n--) {
      try {
        fs.renameSync(backup(n), backup(n + 1));
      } catch {
        /* si no existe, no hay nada que rotar */
      }
    }
    fs.renameSync(logPath, backup(1));
    return true;
  } catch {
    // La rotación nunca debe tumbar el logueo.
    return false;
  }
}

// [#FASE5-M16] Secretos como strings: pino `redact` solo cubre campos
// de objeto, pero un secreto interpolado en el mensaje (p. ej.
// `logger.error(err.message)` con un error de gerdur-core que trae el
// ARL) pasaba tal cual. Se reemplazan los valores conocidos por
// "[REDACTED]". `secrets` explícito en tests; en producción salen de
// la config (perezoso, con caché: la config no cambia en un proceso).
let cachedSecrets = null;
function getSecretValues() {
  if (cachedSecrets) return cachedSecrets;
  try {
    const cfg = getConfig();
    cachedSecrets = [
      cfg.get("deezer.arl"),
      cfg.get("spotify.client_id"),
      cfg.get("spotify.client_secret"),
      cfg.get("spotify.access_token"),
      cfg.get("spotify.refresh_token"),
    ]
      .filter((v) => typeof v === "string" && v.length >= 8)
      .sort((a, b) => b.length - a.length);
  } catch {
    cachedSecrets = [];
  }
  return cachedSecrets;
}

export function sanitizeSecrets(msg, secrets = getSecretValues()) {
  if (typeof msg !== "string" || secrets.length === 0) return msg;
  let out = msg;
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join("[REDACTED]");
  }
  return out;
}

function createPinoLogger() {
  const config = getConfig();
  const LOG_LEVEL = config.get("logging.level", "info");
  const LOG_FILE = path.join(
    config.get("paths.log"),
    config.get("logging.file", "spotify-dl.log"),
  );
  rotateLogFile(LOG_FILE);

  return pino(
    {
      level: LOG_LEVEL,
      // [#MEJORA-6] Redact ampliado. Antes cubríamos tokens conocidos pero
      // un log accidental de headers (p.ej. `logger.debug({ headers })`)
      // podía filtrar Authorization/Cookie/ARL. Añadimos esos casos.
      redact: {
        paths: REDACT_PATHS,
        censor: "[REDACTED]",
      },
    },
    pino.transport({
      targets: [
        {
          target: "pino/file",
          level: LOG_LEVEL,
          options: { destination: LOG_FILE, mkdir: true },
        },
        {
          target: "pino-pretty",
          level: LOG_LEVEL,
          options: {
            colorize: true,
            translateTime: "yyyy-mm-dd HH:MM:ss",
            ignore: "pid,hostname",
          },
        },
      ],
    }),
  );
}

class Logger {
  #pino = null;

  #ensure() {
    if (!this.#pino) this.#pino = createPinoLogger();
    return this.#pino;
  }

  info(msg, meta = {}) {
    this.#ensure().info(meta, sanitizeSecrets(msg));
  }
  warn(msg, meta = {}) {
    this.#ensure().warn(meta, sanitizeSecrets(msg));
  }
  error(msg, meta = {}) {
    this.#ensure().error(meta, sanitizeSecrets(msg));
  }
  debug(msg, meta = {}) {
    this.#ensure().debug(meta, sanitizeSecrets(msg));
  }

  async flush() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(finish, 2000);
      try {
        if (!this.#pino) {
          clearTimeout(timer);
          finish();
          return;
        }
        this.#pino.flush(() => {
          clearTimeout(timer);
          finish();
        });
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  }
}

export default new Logger();
