// src/logger.js
import pino from "pino";
import path from "node:path";
import config from "./config.js";

const LOG_LEVEL = config.get("logging.level", "info");
const LOG_FILE = path.join(
  config.get("paths.log"),
  config.get("logging.file", "spotify-dl.log"),
);

const pinoLogger = pino(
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

class Logger {
  info(msg, meta = {}) {
    pinoLogger.info(meta, msg);
  }
  warn(msg, meta = {}) {
    pinoLogger.warn(meta, msg);
  }
  error(msg, meta = {}) {
    pinoLogger.error(meta, msg);
  }
  debug(msg, meta = {}) {
    pinoLogger.debug(meta, msg);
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
        pinoLogger.flush(() => {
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
