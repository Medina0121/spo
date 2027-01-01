// server/index.js
//
// Entry del servidor web de spo. Puerto `PORT` (default 3000).
// Datos en `server/data` (o `SPO_DATA_DIR`).
//
// Apagado limpio: deja de aceptar conexiones, aborta el job en curso
// (mata los hijos spotdl/yt-dlp con SIGTERM) y sale. Si algo se
// atasca, SIGKILL a los hijos y salida forzada a los 5 s.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { resolveLocalLibraryDir } from "./lib/runner.js";
import {
  resolveDeezerEnrichTimeoutMs,
  resolveMaxJobMb,
  resolveMaxPlaylistTracks,
  resolveMaxTrackSearchMs,
  resolveMinFreeDiskMb,
  resolveJobTimeoutMs,
  resolveMaxActiveJobsGlobal,
  resolveMaxActiveJobsPerPrincipal,
} from "./lib/limits.js";
import { arlSessionStatus, arlStartupWarning } from "./lib/arlExpiry.js";
import {
  resolveAuthAttempts,
  resolveRequireAccessCode,
  resolveServerHost,
  resolveTrustProxy,
  validateServerSecurity,
} from "./lib/serverSecurity.js";
import { resolveCoverTimeoutMs } from "./routes/cast.js";
import { killAllChildren } from "../src/utils/Process.js";
import { getMediaTools } from "../src/utils/mediaTools.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const dataDir = process.env.SPO_DATA_DIR ?? path.join(__dirname, "data");

// [#MEJORAS-19] Biblioteca local (Termux): se lee del config.json
// del repo (sin construir un Config: el servidor arranca aunque no
// exista). Si no hay ruta, null = desactivado (caso del Debian).
const repoConfig = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"),
    );
  } catch {
    return {};
  }
})();
// ffmpeg/ffprobe al arrancar: aviso claro y degradación explícita
// en /api/capabilities. No impide arrancar: sin ffprobe se descarga
// sin verificación/calidad medida; sin ffmpeg la extracción falla.
const mediaTools = getMediaTools({ forceRefresh: true });
for (const warning of mediaTools.warnings) {
  console.warn(`Aviso: ${warning}`);
}
if (mediaTools.installHint) console.warn(mediaTools.installHint);

const localLibraryDir = resolveLocalLibraryDir({ repoConfig });
if (localLibraryDir) {
  console.log(`Biblioteca local activa: ${localLibraryDir}`);
}

// [#MEJORAS-4+16] Límites del job desde el config.json del repo
// (mismos defaults que server/lib/limits.js si no se configuran).
const maxPlaylistTracks = resolveMaxPlaylistTracks({ repoConfig });
const jobTimeoutMs = resolveJobTimeoutMs({ repoConfig });
if (
  repoConfig.server?.max_playlist_tracks !== undefined ||
  repoConfig.server?.job_timeout_ms !== undefined
) {
  console.log(
    `Límites de job: máx. ${maxPlaylistTracks} pistas, timeout ${Math.round(jobTimeoutMs / 60000)} min`,
  );
}

// [#MEJORAS-13] Tope de disco: mismo origen (config.json del repo o
// env SPO_MAX_JOB_MB / SPO_MIN_FREE_DISK_MB). El env gana, como en
// serverSecurity.js.
const maxJobMb = resolveMaxJobMb({ repoConfig });
const minFreeDiskMb = resolveMinFreeDiskMb({ repoConfig });
if (
  repoConfig.server?.max_job_mb !== undefined ||
  repoConfig.server?.min_free_disk_mb !== undefined
) {
  console.log(
    `Tope de disco: máx. ${maxJobMb} MB por job, reserva mínima ${minFreeDiskMb} MB libres`,
  );
}

// [#MEJORAS-10+11+12] Seguridad del servidor: trust proxy, límite
// de intentos del código y negarse a arrancar expuesto sin código.
// El host default sigue 0.0.0.0 (el Cast necesita la LAN: la TV
// descarga audio/portada/letra del servidor del celular), así que
// "expuesto" se declara explícito con SPO_REQUIRE_ACCESS_CODE=1
// (o server.require_access_code) en el despliegue detrás de Funnel.
// Sin esa marca, arranca igual pero con aviso fuerte en la terminal.
// [#MEJORAS-14] Portada del Cast: timeout duro del ffmpeg por
// petición (config.json del repo o env SPO_COVER_TIMEOUT_MS).
const coverTimeoutMs = resolveCoverTimeoutMs({ repoConfig });
if (repoConfig.server?.cover_timeout_ms !== undefined) {
  console.log(`Portada (Cast): timeout ffmpeg ${coverTimeoutMs} ms`);
}

// [#MEJORAS-17] Techo por pista y timeout de enriquecimiento Deezer
// (config.json del repo o env SPO_MAX_TRACK_SEARCH_MS /
// SPO_DEEZER_ENRICH_TIMEOUT_MS). Solo los aplica el servidor: el CLI
// no los inyecta y su default en src/config.js es null = sin techo.
const maxTrackSearchMs = resolveMaxTrackSearchMs({ repoConfig });
const deezerEnrichTimeoutMs = resolveDeezerEnrichTimeoutMs({ repoConfig });
if (
  repoConfig.server?.max_track_search_ms !== undefined ||
  repoConfig.server?.deezer_enrich_timeout_ms !== undefined
) {
  console.log(
    `Techo por pista: ${Math.round(maxTrackSearchMs / 60000)} min; enriquecimiento Deezer: ${Math.round(deezerEnrichTimeoutMs / 1000)} s`,
  );
}

const host = resolveServerHost({ repoConfig });
const trustProxy = resolveTrustProxy({ repoConfig });
const requireAccessCode = resolveRequireAccessCode({ repoConfig });
const { maxAttempts: authMaxAttempts, blockMs: authBlockMs } = resolveAuthAttempts({ repoConfig });
let security;
try {
  security = validateServerSecurity({
    host,
    accessCode: process.env.SPO_ACCESS_CODE ?? process.env.SPO_ACCESS_CODES,
    requireAccessCode,
  });
} catch (err) {
  console.error(`\n⛔ No arranca: ${err.message}`);
  process.exit(1);
}
for (const warning of security.warnings) console.warn(`\n⚠️  ${warning}`);
if (trustProxy > 0) console.log(`Trust proxy: ${trustProxy} salto(s) de confianza.`);
{
  const codeCount = new Set(
    [process.env.SPO_ACCESS_CODE ?? "", ...(process.env.SPO_ACCESS_CODES ?? "").split(/[\n,]/)]
      .map((c) => c.trim())
      .filter(Boolean),
  ).size;
  if (codeCount > 1) {
    console.log(`Códigos de acceso: ${codeCount} (un principal por código; jobs separados por dueño).`);
  }
}

const maxActiveJobsPerPrincipal = resolveMaxActiveJobsPerPrincipal({ repoConfig });
const maxActiveJobsGlobal = resolveMaxActiveJobsGlobal({ repoConfig });
console.log(
  `Tope de jobs activos: ${maxActiveJobsPerPrincipal} por dispositivo, ${maxActiveJobsGlobal} en total`,
);
// Aviso de vencimiento estimado de la sesión de rescate: solo si
// hay fecha configurada y vence pronto o ya venció la estimación.
const arlWarning = arlStartupWarning(
  arlSessionStatus({ deezerRescue: repoConfig.deezer_rescue ?? {} }),
);
if (arlWarning) console.warn(`⚠️  ${arlWarning}`);

const { app, jobStore, runner } = createApp({
  dataDir,
  localLibraryDir,
  maxPlaylistTracks,
  jobTimeoutMs,
  maxJobMb,
  minFreeDiskMb,
  maxTrackSearchMs,
  deezerEnrichTimeoutMs,
  trustProxy,
  authMaxAttempts,
  authBlockMs,
  requireAccessCode,
  coverTimeoutMs,
  poTokenConfig: repoConfig.youtube?.po_token ?? {},
  youtubeProxyUrl: repoConfig.youtube?.proxy_url ?? "",
  soundcloudConfig: repoConfig.soundcloud ?? {},
  // [#RESCATE-DEEZER] Rescate vía Deemix + orquestador paralelo:
  // el servidor los lee del config.json del repo y los pasa a la
  // app; apagados por defecto en src/config.js.
  deezerRescueConfig: repoConfig.deezer_rescue ?? {},
  maxActiveJobsPerPrincipal,
  maxActiveJobsGlobal,
  orchestratorConfig: repoConfig.orchestrator ?? {},
  youtubeEgressConfig: { statePath: repoConfig.youtube?.egress_state_path || `${repoConfig.paths?.log || "logs"}/youtube-egress.json`, cooldownMs: repoConfig.spotify?.bot_check_cooldown_ms, minIntervalMs: repoConfig.youtube?.egress_min_interval_ms, budgetPerHour: repoConfig.youtube?.egress_budget_per_hour },
  youtubeProxyHealthTimeoutMs: repoConfig.youtube?.proxy_health_timeout_ms ?? 750,
  pythonExecutable: repoConfig.spotify?.python_executable ?? null,
  ytDlpExecutable: repoConfig.spotify?.yt_dlp_executable ?? "",
});
jobStore.prune(); // limpieza al arrancar (máx. 20 jobs / 7 días)

const server = http.createServer(app);
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`El puerto ${PORT} ya está en uso. Prueba con PORT=3001 pnpm start:web.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
server.listen(PORT, host, () => {
  const shownHost = host === "0.0.0.0" ? "localhost" : host;
  console.log(`spo web escuchando en http://${shownHost}:${PORT}${host === "0.0.0.0" ? " (todas las interfaces)" : ""}`);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 ${signal}: cerrando servidor…`);
  runner.abortCurrent();
  killAllChildren("SIGTERM");
  server.close(() => {});
  if (typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
  // Red de seguridad: forzar la salida aunque el motor siga vivo.
  // (El SIGKILL de los hijos ya lo hace killAllChildren por dentro.)
  setTimeout(() => {
    process.exit(0);
  }, 5000);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
