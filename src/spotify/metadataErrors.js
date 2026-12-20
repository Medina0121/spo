// src/spotify/metadataErrors.js
//
// Error estructurado de metadata (ítem 1 de MEJORAS-OBLIGATORIAS.md):
// un fallo al leer la lista de una playlist ya no se traga ni termina
// en `error: null`. Todo fallo de metadata viaja como
// { code, detail } — code es una de las constantes de abajo, detail es
// una frase legible sin tokens ni URLs con credenciales.
//
// Uso: SpotifyMetadata lo adjunta al error que lanza fetch(), el
// orquestador lo guarda en perJob/last-run.json y el runner lo guarda
// en el job (errorCode/errorDetail). S!Play sigue leyendo `error`
// como antes; errorCode/errorDetail son campos nuevos, no un cambio
// de forma.

export const METADATA_ERROR_CODES = new Set([
  "METADATA_EMBED_FAILED",
  "METADATA_PATHFINDER_429",
  "METADATA_PATHFINDER_403",
  "METADATA_PATHFINDER_HASH_INVALID",
  "METADATA_PATHFINDER_FAILED",
  "METADATA_PATHFINDER_TIMEOUT",
  "METADATA_SPOTDL_TIMEOUT",
  "METADATA_MISSING",
  "METADATA_TIMEOUT",
  "METADATA_UNKNOWN",
  "PLAYLIST_EMPTY",
  "PLAYLIST_NOT_FOUND",
  "JOB_FAILED",
  "JOB_ABORTED",
]);

const firstLine = (value) =>
  String(value ?? "")
    .split("\n")[0]
    .trim();

const sanitizeDetail = (detail) =>
  firstLine(detail)
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [oculto]")
    .replace(/"accessToken"\s*:\s*"[^"]*"/g, '"accessToken":"[oculto]"')
    .replace(/accessToken=[^&\s]+/gi, "accessToken=[oculto]")
    .slice(0, 300)
    .trim();

const codeFromMessage = (message) => {
  const msg = firstLine(message);
  if (/Pathfinder HTTP 429/.test(msg)) return "METADATA_PATHFINDER_429";
  if (/Pathfinder HTTP 403/.test(msg)) return "METADATA_PATHFINDER_403";
  // [#MEJORAS-15] Hash persistido rotado (PersistedQueryNotFound):
  // después del 429/403 a propósito, para que un 429 nunca se
  // confunda con hash inválido.
  if (/PersistedQuery|hash persistido/i.test(msg)) return "METADATA_PATHFINDER_HASH_INVALID";
  if (/Pathfinder HTTP \d+/.test(msg)) return "METADATA_PATHFINDER_FAILED";
  if (/Pathfinder/.test(msg) && /(timeout|timed out|aborted|AbortError)/i.test(msg))
    return "METADATA_PATHFINDER_TIMEOUT";
  if (/Pathfinder/.test(msg)) return "METADATA_PATHFINDER_FAILED";
  if (/Embed HTTP 404/.test(msg)) return "PLAYLIST_NOT_FOUND";
  if (/Embed HTTP \d+/.test(msg)) return "METADATA_EMBED_FAILED";
  if (/Embed sin entidad|Embed sin token|Embed .* incompleto/.test(msg))
    return "METADATA_EMBED_FAILED";
  if (/spotdl|METADATA_TIMEOUT/i.test(msg) && /(timeout|tardó|tras \d+ intento)/i.test(msg))
    return "METADATA_SPOTDL_TIMEOUT";
  if (/timed out|timeout/i.test(msg)) return "METADATA_TIMEOUT";
  return null;
};

// Clasifica cualquier error de metadata a { code, detail }.
// - Si ya trae metadataError { code, detail }, se respeta.
// - Si es AppError con code conocido, se respeta su code.
// - Si no, se infiere del mensaje; si nada encaja, METADATA_UNKNOWN.
export const classifyMetadataError = (err) => {
  const fromProp = err?.metadataError;
  if (fromProp?.code && METADATA_ERROR_CODES.has(fromProp.code)) {
    return {
      code: fromProp.code,
      detail: sanitizeDetail(fromProp.detail ?? err?.message) || "No se pudo leer la metadata.",
    };
  }
  if (typeof err?.code === "string" && METADATA_ERROR_CODES.has(err.code)) {
    const code =
      err.code === "METADATA_TIMEOUT" ? "METADATA_SPOTDL_TIMEOUT" : err.code;
    return {
      code,
      detail: sanitizeDetail(err.message) || "No se pudo leer la metadata.",
    };
  }
  const code = codeFromMessage(err?.message ?? "") ?? "METADATA_UNKNOWN";
  return {
    code,
    detail:
      sanitizeDetail(err?.message) || "No se pudo leer la metadata de la playlist.",
  };
};

// Normaliza un { code, detail } que venga del motor / last-run.json /
// evento SSE: code desconocido → METADATA_UNKNOWN, detail vacío → frase
// genérica. Nunca devuelve null.
export const normalizeMetadataError = (value, fallbackDetail) => {
  const code =
    typeof value?.code === "string" && METADATA_ERROR_CODES.has(value.code)
      ? value.code
      : "METADATA_UNKNOWN";
  const detail =
    sanitizeDetail(value?.detail ?? value?.message ?? fallbackDetail) ||
    "No se pudo leer la metadata de la playlist.";
  return { code, detail };
};
