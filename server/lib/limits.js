// server/lib/limits.js
//
// Límites de los jobs del servidor (ítems 4 y 16, hechos juntos):
// tamaño máximo de playlist y timeout global con ETA honesta.
// Todo puro y sin red, para poder probarlo sin arrancar el servidor.
//
// Ítem 4 — límite de tamaño (PLAYLIST_TOO_LARGE):
// El conteo exacto solo se conoce en dos momentos, y el rechazo se
// aplica en el primero que lo conozca:
//   A) Preflight (POST /api/jobs): el embed de Spotify trae la lista
//      de pistas, pero TRUNCA a 100 URIs: el preflight solo puede
//      devolver un conteo exacto de 1 a 99 (trackCount null si ≥100).
//      Con el default de 300, el camino A casi nunca dispara (solo
//      con un límite configurado por debajo de 100); existe para que
//      un límite bajo rechace antes de encolar, sin crear job ni
//      ocupar la cola, igual que el resto del preflight.
//   B) Runner (metadata "ok"): cuando la metadata completa ya leyó
//      la lista, el conteo real llega por SSE y el runner aborta el
//      engine antes de descargar la primera pista. Este es el camino
//      que de verdad aplica el límite por defecto.
// En ambos casos, si el conteo no se pudo verificar (trackCount
// null en preflight), fail open: se encola igual y decide el camino B.
//
// Ítem 16 — timeout global (JOB_TIMEOUT) y ETA:
// El deadline es un tope de seguridad que atrapa jobs atorados, no
// un límite que mate jobs legítimos grandes. Cálculo con datos
// reales (18 dic 2026, playlist Cumbia: 52 pistas en 38.5 min,
// ~44 s/pista todo incluido, ~39 s/pista solo descarga):
//   descarga 300 pistas ≈ 300 × 39 s ≈ 195 min
//   metadata peor caso (spotdl fallback: 12 chunks × 2 intentos ×
//   5 min, el mismo patrón del atasco de Cumbia del 17 dic) ≈ 120 min
//   peor caso legítimo ≈ 315 min → default 360 min (6 h) con margen.
// 240 min quedaría justo y podría matar un job legítimo de 300
// pistas con metadata lenta, así que el default es 360 min.
// La ETA es honesta: solo se estima con progreso real (pistas
// hechas/total y tiempo transcurrido); sin progreso, null, nunca un
// número inventado.
//
// Ítem 13 — tope de disco/tamaño por job + chequeo de espacio
// (DISK_SPACE_LOW / JOB_TOO_LARGE):
// El chequeo corre ANTES de encolar (camino A, routes/jobs.js, como
// el preflight y el límite de pistas) y se repite en el runner cuando
// la metadata trae el conteo real (camino B, como el ítem 4): el
// preflight solo conoce el conteo exacto hasta 99 pistas (el embed
// trunca a 100), así que con conteo null se estima con el piso de
// 100 pistas y el camino B decide con el conteo real.
// Estimación honesta, con datos reales: los opus salen a ~140 kbps
// (Cumbia 18 dic 2026: promedio 140.4-141.2 kbps, mediana 141) y una
// pista dura 3-4 min → ~3.5 MB por pista. Se estima a 5 MB/pista:
// cubre una pista de 4.5 min a ~150 kbps + su .lrc + overhead, sin
// inflar el número. Una playlist de 300 pistas (el máximo del ítem
// 4) ≈ 1.5 GB estimados, ~1.1 GB reales. Defaults: tope por job
// 2048 MB (una playlist máxima cabe con margen; el tope solo muerde
// más allá del límite de pistas o si se sube) y reserva mínima de
// 256 MB libres tras el job estimado. El espacio libre se mide en
// el filesystem del dataDir (donde caen los jobs y la caché), con
// fs.statfsSync (bavail: disponible para el usuario, no bfree); si
// no se puede medir, fail open con aviso, como el preflight.
//
// Ítem 17 — techo de búsqueda por pista en servidor y timeout del
// enriquecimiento Deezer:
// El techo por pista (10 min) acota lo que hoy puede quemar una pista
// terca: ~48 min (3 queries × (60 s de búsqueda + 3 intentos yt-dlp ×
// 5 min), ver el comentario del timeout de la cola en
// searchFallbackPhase). Cálculo con datos reales (18 dic 2026,
// playlist Cumbia: 52 pistas en 38.5 min, ~44 s/pista todo incluido):
// una pista legítima se descarga en ~1-2 min, así que 10 min es ~13×
// el promedio y ~5× menos que el peor caso. Una pista que quemó 10 min
// sin éxito es casi seguro SABR-only o irreparable (como "Las Amo a
// las Dos"): se rinde con motivo claro y el job pasa a la siguiente.
// El enriquecimiento Deezer (180 s) acota la fase completa: hoy cada
// petición tiene 8 s pero la fase no tiene tope total (peor caso:
// 300 pistas × 3 peticiones × 8 s / 2 workers = 3600 s). Medido en
// vivo: 21.5 s para 52 pistas (~0.41 s/pista) → 300 pistas ≈ 124 s;
// 180 s da margen y sigue 20× por debajo del peor caso. Con la caché
// compartida (ítem 7) los reintentos son casi instantáneos.
// Ambos solo los aplica el servidor (el runner los inyecta en el
// config de cada job): en el CLI el default es null = sin techo.

export const DEFAULT_MAX_PLAYLIST_TRACKS = 300;
export const DEFAULT_JOB_TIMEOUT_MS = 360 * 60_000; // 6 h
export const MAX_JOB_TIMEOUT_MS = 7 * 24 * 3600 * 1000; // 7 días (tope del resolver)
export const DEFAULT_MAX_TRACK_SEARCH_MS = 10 * 60_000; // 10 min por pista (servidor)
export const DEFAULT_DEEZER_ENRICH_TIMEOUT_MS = 180_000; // 3 min por fase (servidor)

export const MB_BYTES = 1024 * 1024;
export const BYTES_PER_TRACK_ESTIMATE_MB = 5;
export const EMBED_TRACK_COUNT_FLOOR = 100;
export const DEFAULT_MAX_JOB_MB = 2048;
export const DEFAULT_MIN_FREE_DISK_MB = 256;

const asPositiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : null;
};

// Resuelven desde el config.json crudo del repo (como
// resolveLocalLibraryDir): el servidor arranca aunque no exista
// config.json, y un valor basura cae al default en vez de romper.
export function resolveMaxPlaylistTracks({ repoConfig = {} } = {}) {
  return asPositiveInt(repoConfig?.server?.max_playlist_tracks) ?? DEFAULT_MAX_PLAYLIST_TRACKS;
}

export function resolveJobTimeoutMs({ repoConfig = {} } = {}) {
  const n = Number(repoConfig?.server?.job_timeout_ms);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_JOB_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_JOB_TIMEOUT_MS);
}

// [#MEJORAS-17] Techo de búsqueda por pista y timeout del
// enriquecimiento Deezer (solo servidor). Precedencia env > config,
// como en serverSecurity.js. Un valor basura o <= 0 cae al default.
// El cálculo de los defaults está en el encabezado de este módulo.
export function resolveMaxTrackSearchMs({ repoConfig = {}, env = process.env } = {}) {
  const n = Number(
    env?.SPO_MAX_TRACK_SEARCH_MS ?? repoConfig?.server?.max_track_search_ms,
  );
  return Number.isFinite(n) && n >= 1
    ? Math.floor(n)
    : DEFAULT_MAX_TRACK_SEARCH_MS;
}

export function resolveDeezerEnrichTimeoutMs({ repoConfig = {}, env = process.env } = {}) {
  const n = Number(
    env?.SPO_DEEZER_ENRICH_TIMEOUT_MS ??
      repoConfig?.server?.deezer_enrich_timeout_ms,
  );
  return Number.isFinite(n) && n >= 1
    ? Math.floor(n)
    : DEFAULT_DEEZER_ENRICH_TIMEOUT_MS;
}

// [#MEJORAS-13] Tope de MB por job y reserva mínima de espacio libre.
// Precedencia env > config, como en serverSecurity.js (SPO_MAX_JOB_MB
// / SPO_MIN_FREE_DISK_MB). Un valor basura cae al default.
export function resolveMaxJobMb({ repoConfig = {}, env = process.env } = {}) {
  return (
    asPositiveInt(env?.SPO_MAX_JOB_MB) ??
    asPositiveInt(repoConfig?.server?.max_job_mb) ??
    DEFAULT_MAX_JOB_MB
  );
}

export function resolveMinFreeDiskMb({ repoConfig = {}, env = process.env } = {}) {
  return (
    asPositiveInt(env?.SPO_MIN_FREE_DISK_MB) ??
    asPositiveInt(repoConfig?.server?.min_free_disk_mb) ??
    DEFAULT_MIN_FREE_DISK_MB
  );
}

// Estimación del tamaño de un job en bytes: nº de pistas × 5 MB.
// Conteo null/undefined (embed truncado a 100: el preflight no sabe
// si son 100 o 900) → piso de 100 pistas: la estimación es un mínimo
// honesto, y el camino B la corrige con el conteo real. Ojo:
// Number(null) es 0, así que null se comprueba explícito, no con
// Number().
export function estimateJobBytes(trackCount) {
  if (trackCount === null || trackCount === undefined) {
    return EMBED_TRACK_COUNT_FLOOR * BYTES_PER_TRACK_ESTIMATE_MB * MB_BYTES;
  }
  const n = Number(trackCount);
  const tracks =
    Number.isFinite(n) && n >= 0 ? Math.floor(n) : EMBED_TRACK_COUNT_FLOOR;
  return tracks * BYTES_PER_TRACK_ESTIMATE_MB * MB_BYTES;
}

// Decisión de disco para un job estimado. `freeBytes` null/undefined
// = no se pudo medir → ok con unverified (fail open, decide el
// camino B o el job corre: sin medición no se bloquea nada).
// Orden: primero el tope por job (JOB_TOO_LARGE), luego el espacio
// libre (DISK_SPACE_LOW: tras el job estimado deben quedar al menos
// minFreeBytes libres).
export function checkDiskSpace({
  freeBytes,
  estimatedBytes,
  maxJobBytes = DEFAULT_MAX_JOB_MB * MB_BYTES,
  minFreeBytes = DEFAULT_MIN_FREE_DISK_MB * MB_BYTES,
} = {}) {
  const est = Number(estimatedBytes);
  const max = Number(maxJobBytes);
  const minFree = Number(minFreeBytes);
  const estimatedMb = Number.isFinite(est) ? Math.round(est / MB_BYTES) : null;
  const freeMb =
    freeBytes === null || freeBytes === undefined
      ? null
      : Math.floor(Number(freeBytes) / MB_BYTES);
  if (Number.isFinite(est) && Number.isFinite(max) && est > max) {
    return {
      ok: false,
      code: "JOB_TOO_LARGE",
      estimatedMb,
      freeMb,
      detail:
        `El job estimado ocupa ~${estimatedMb} MB y el tope por job es ${Math.round(max / MB_BYTES)} MB. ` +
        `Reduce la playlist o sube server.max_job_mb en config.json.`,
    };
  }
  if (freeBytes === null || freeBytes === undefined) {
    return { ok: true, unverified: true, estimatedMb, freeMb: null };
  }
  const free = Number(freeBytes);
  if (!Number.isFinite(free)) {
    return { ok: true, unverified: true, estimatedMb, freeMb: null };
  }
  if (free < est + minFree) {
    return {
      ok: false,
      code: "DISK_SPACE_LOW",
      estimatedMb,
      freeMb,
      detail:
        `Espacio libre insuficiente: quedan ${freeMb} MB y el job estimado ocupa ~${estimatedMb} MB ` +
        `(se reservan ${Math.round(minFree / MB_BYTES)} MB libres). ` +
        `Libera espacio o baja server.min_free_disk_mb en config.json.`,
    };
  }
  return { ok: true, estimatedMb, freeMb };
}

// Decisión de tamaño para un conteo conocido. `count` null/undefined
// = no verificado → ok con unverified (fail open, decide el camino B).
export function checkTrackCount(count, limit = DEFAULT_MAX_PLAYLIST_TRACKS) {
  if (count === null || count === undefined) return { ok: true, unverified: true };
  const n = Number(count);
  if (!Number.isFinite(n)) return { ok: true, unverified: true };
  if (n <= limit) return { ok: true };
  return {
    ok: false,
    code: "PLAYLIST_TOO_LARGE",
    detail:
      `La playlist tiene ${n} pistas y el límite es ${limit}. ` +
      `Reduce la playlist o sube server.max_playlist_tracks en config.json.`,
  };
}

// ETA restante en ms desde progreso real. `done` = pistas en estado
// terminal (ok/failed), `total` = pistas conocidas. Sin progreso
// (done 0), sin total, o trabajo terminado → null, nunca inventada.
export function estimateEtaMs({ startedAt, done, total, now = Date.now() } = {}) {
  const start = Date.parse(startedAt ?? "");
  if (!Number.isFinite(start)) return null;
  const d = Number(done);
  const t = Number(total);
  if (!Number.isFinite(d) || d <= 0) return null;
  if (!Number.isFinite(t) || t <= 0 || d >= t) return null;
  const elapsed = now - start;
  if (elapsed <= 0) return null;
  return Math.round((elapsed * (t - d)) / d);
}

// Instante ISO del deadline de un job en curso (startedAt + timeout).
export function deadlineAtIso({ startedAt, timeoutMs } = {}) {
  const start = Date.parse(startedAt ?? "");
  const t = Number(timeoutMs);
  if (!Number.isFinite(start) || !Number.isFinite(t) || t < 1) return null;
  return new Date(start + t).toISOString();
}

// Tope de jobs activos+en cola por principal y global. La cola
// corre de 1 en 1: sin tope, un dispositivo puede encolar horas de
// trabajo y dejar al resto esperando (círculo cerrado, pero igual).
// Identidad: el principal derivado del código de acceso (apiV2);
// sin códigos todo es el principal local, un solo cubo. Jobs viejos
// sin dueño (ownerPrincipal null) cuentan solo en el global: no se
// le cargan a nadie. Defaults: 2 por principal (una corriendo y
// una en cola, o dos en cola tras la de otro) y 6 global.
export const DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL = 2;
export const DEFAULT_MAX_ACTIVE_JOBS_GLOBAL = 6;
export const ACTIVE_JOB_STATUSES = [
  "queued", "running", "downloading", "waiting_window", "egress_limited",
];

export const resolveMaxActiveJobsPerPrincipal = ({ repoConfig = {}, env = process.env } = {}) =>
  asPositiveInt(env?.SPO_MAX_ACTIVE_JOBS_PER_PRINCIPAL) ??
  asPositiveInt(repoConfig?.server?.max_active_jobs_per_principal) ??
  DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL;

export const resolveMaxActiveJobsGlobal = ({ repoConfig = {}, env = process.env } = {}) =>
  asPositiveInt(env?.SPO_MAX_ACTIVE_JOBS_GLOBAL) ??
  asPositiveInt(repoConfig?.server?.max_active_jobs_global) ??
  DEFAULT_MAX_ACTIVE_JOBS_GLOBAL;

// Decisión pura: ¿cabe un job más de este principal? Primero el
// tope propio (mensaje accionable para quien pide), luego el global.
export const checkActiveJobLimits = ({
  jobs = [],
  principal = null,
  maxPerPrincipal = DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
  maxGlobal = DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
} = {}) => {
  const active = (jobs ?? []).filter((j) => ACTIVE_JOB_STATUSES.includes(j?.status));
  const mine = principal
    ? active.filter((j) => (j.ownerPrincipal ?? null) === principal).length
    : 0;
  if (principal && mine >= maxPerPrincipal) {
    return {
      ok: false,
      code: "TOO_MANY_ACTIVE_JOBS",
      activeMine: mine,
      activeGlobal: active.length,
      detail:
        `Ya hay ${mine} descarga(s) en curso o en cola de este dispositivo y el límite es ${maxPerPrincipal}. ` +
        `Se espera a que termine una y se reintenta.`,
    };
  }
  if (active.length >= maxGlobal) {
    return {
      ok: false,
      code: "SERVER_QUEUE_FULL",
      activeMine: mine,
      activeGlobal: active.length,
      detail:
        `La cola del servidor está llena (${active.length} descarga(s) en curso o en cola). ` +
        `Se espera a que avance y se reintenta.`,
    };
  }
  return { ok: true, activeMine: mine, activeGlobal: active.length };
};
