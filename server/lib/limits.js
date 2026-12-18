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

export const DEFAULT_MAX_PLAYLIST_TRACKS = 300;
export const DEFAULT_JOB_TIMEOUT_MS = 360 * 60_000; // 6 h
export const MAX_JOB_TIMEOUT_MS = 7 * 24 * 3600 * 1000; // 7 días (tope del resolver)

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
