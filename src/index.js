// src/index.js
import process from "node:process";
import logger from "./logger.js";
import { getConfig } from "./config.js";
import { run } from "./orchestrator.js";
import { parseCliArgs, runAudit } from "./audit/runAudit.js";
import { runWatch } from "./watch/watch.js";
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
  const args = process.argv.slice(2);
  // [#FASE7-CACHE] --refresh: re-pregunta la lista a Spotify aunque
  // haya disco-caché (una playlist con canciones nuevas no espera al
  // TTL). Las playlists ya no usan disco-caché por defecto; el flag
  // cubre el caso de un track/álbum cuya metadata cambió.
  const {
    audit,
    watch,
    fix,
    fixQuality,
    fixDurations,
    fixDurationsAll,
    fixLyrics,
    fixSilence,
    refreshMetadata,
    whisperLibrary,
    inputs,
    unknownFlags,
  } =
    parseCliArgs(args);
  if (unknownFlags.length > 0) {
    console.error(`Flag no reconocido: ${unknownFlags.join(", ")}`);
    process.exit(1);
  }
  if (watch && (audit || fix || fixQuality || fixSilence)) {
    console.error("--watch no se combina con --audit/--fix: el vigía reconcilia y descarga solo lo nuevo.");
    process.exit(1);
  }
  if (whisperLibrary && (audit || watch)) {
    console.error("--whisper-library va con una corrida normal; en auditoría usa --audit --fix-lyrics.");
    process.exit(1);
  }
  if ((fix || fixQuality || fixSilence) && !audit) {
    console.error(
      "--fix/--fix-durations/--fix-durations-all/--fix-lyrics/--fix-quality/--fix-silence solo tienen sentido con --audit.",
    );
    process.exit(1);
  }
  if (inputs.length === 0 && !audit && !watch) {
    console.error("Uso: node src/index.js [--refresh] <spotify-url|uri> [...]");
    console.error("Ej:  node src/index.js https://open.spotify.com/track/XXXX");
    console.error(
      "Ej:  node src/index.js https://open.spotify.com/playlist/XXXX",
    );
    console.error(
      "Ej:  node src/index.js --refresh https://open.spotify.com/playlist/XXXX",
    );
    console.error(
      "Auditoría: node src/index.js --audit [playlist-url ...] [--fix] [--fix-durations] [--fix-durations-all] [--fix-lyrics] [--fix-quality] [--fix-silence]",
    );
    console.error(
      "Vigía: node src/index.js --watch [playlist-url ...]  (sin URLs usa watch.playlists de config.json)",
    );
    process.exit(1);
  }

  try {
    // [#FIX-TESTS] La config se instancia aquí (entry point) y se
    // inyecta en run(): ningún módulo la crea al importar.
    const { exitCode } = watch
      ? await runWatch(inputs, {
          config: getConfig(),
          signal: shutdownController.signal,
          refreshMetadata,
        })
      : audit
        ? await runAudit(inputs, {
          config: getConfig(),
          signal: shutdownController.signal,
          refreshMetadata,
          fix,
          fixQuality,
          fixDurations,
          fixDurationsAll,
          fixLyrics,
          fixSilence,
        })
      : await run(inputs, {
          config: getConfig(),
          signal: shutdownController.signal,
          refreshMetadata,
          whisperScope: whisperLibrary ? "library" : null,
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
