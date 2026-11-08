// src/logger.js
import pino from "pino";
import path from "node:path";
import { getConfig } from "./config.js";

// [#FIX-TESTS] Logger perezoso. Antes, importar este módulo creaba el
// transporte de pino de inmediato (leyendo config y creando el archivo
// de log), así que cualquier módulo que importara `logger` arrastraba
// ese side effect. Ahora el pino real se crea en el primer log; importar
// el módulo es inocuo y los tests pueden importar lo que necesiten sin
// tocar el filesystem.
function createPinoLogger() {
  const config = getConfig();
  const LOG_LEVEL = config.get("logging.level", "info");
  const LOG_FILE = path.join(
    config.get("paths.log"),
    config.get("logging.file", "spotify-dl.log"),
  );

  return pino(
    {
      level: LOG_LEVEL,
      // [#MEJORA-6] Redact ampliado. Antes cubríamos tokens conocidos pero
      // un log accidental de headers (p.ej. `logger.debug({ headers })`)
      // podía filtrar Authorization/Cookie/ARL. Añadimos esos casos.
      redact: {
        paths: [
          // Tokens/secrets específicos del proyecto
          "deezer.arl",
          "spotify.client_secret",
          "spotify.access_token",
          "spotify.refresh_token",
          // Patrones comodín por nombre de campo (cualquier nivel)
          "*.client_secret",
          "*.access_token",
          "*.refresh_token",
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
        ],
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
    this.#ensure().info(meta, msg);
  }
  warn(msg, meta = {}) {
    this.#ensure().warn(meta, msg);
  }
  error(msg, meta = {}) {
    this.#ensure().error(meta, msg);
  }
  debug(msg, meta = {}) {
    this.#ensure().debug(meta, msg);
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
