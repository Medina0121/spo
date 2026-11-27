// src/index.js
import process from "node:process";
import logger from "./logger.js";
import { getConfig } from "./config.js";
import { run } from "./orchestrator.js";
// [#13] Importamos la utilidad para matar procesos hijos en el shutdown
import { killAllChildren } from "./utils/Process.js";
import "dotenv/config"

// [#13] Manejador de apagado: mata yt-dlp/spotdl hijos, flushea logs y sale
// con un código coherente (130 = SIGINT, 143 = SIGTERM). Antes, un Ctrl+C
// dejaba procesos huérfanos corriendo en background.
// [#FASE4-C2] El controller se pasa a run(): Ctrl+C aborta el signal
// (las fases dejan de crear trabajo y las colas abortan lo en curso)
// además de matar los hijos. killAllChildren escala solo a SIGKILL
// a los 2 s, así que el timer solo fuerza la salida, no el SIGKILL.
const shutdownController = new AbortController();
let shuttingDown = false;
let shutdownExitCode = null;
async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  shutdownExitCode = exitCode;
  logger.info(`🛑 Recibida señal de parada, cerrando…`);
  shutdownController.abort();
  killAllChildren("SIGTERM");
  try {
    await logger.flush();
  } catch {
    /* ignorar */
  }
  // Red de seguridad: forzar la salida si algo se atasca
  setTimeout(() => {
    process.exit(exitCode);
  }, 2000);
}

process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));

async function main() {
  const inputs = process.argv.slice(2);
  if (inputs.length === 0) {
    console.error("Uso: node src/index.js <spotify-url|uri> [...]");
    console.error("Ej:  node src/index.js https://open.spotify.com/track/XXXX");
    console.error(
      "Ej:  node src/index.js https://open.spotify.com/playlist/XXXX",
    );
    process.exit(1);
  }

  try {
    // [#FIX-TESTS] La config se instancia aquí (entry point) y se
    // inyecta en run(): ningún módulo la crea al importar.
    const { exitCode } = await run(inputs, {
      config: getConfig(),
      signal: shutdownController.signal,
    });
    await logger.flush();
    // Si hubo señal de parada, manda su código (130/143) aunque el
    // run haya terminado primero con su propio exit code.
    process.exit(shutdownExitCode ?? exitCode);
  } catch (err) {
    logger.error(err.message, { code: err.code });
    await logger.flush();
    process.exit(shutdownExitCode ?? 1);
  }
}

main();
