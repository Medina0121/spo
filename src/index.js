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
let shuttingDown = false;
async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`🛑 Recibida señal de parada, cerrando…`);
  killAllChildren("SIGTERM");
  try {
    await logger.flush();
  } catch {
    /* ignorar */
  }
  // Red de seguridad: forzar SIGKILL si algo se atasca
  setTimeout(() => {
    killAllChildren("SIGKILL");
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
    const { exitCode } = await run(inputs, { config: getConfig() });
    await logger.flush();
    process.exit(exitCode);
  } catch (err) {
    logger.error(err.message, { code: err.code });
    await logger.flush();
    process.exit(1);
  }
}

main();
