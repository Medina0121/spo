// server/lib/arlExpiry.js
//
// Aviso de vencimiento estimado de la sesión de rescate Deezer.
// La ARL vive dentro de Deemix y NUNCA llega aquí: spo solo conoce
// la FECHA en que Arturo la pegó (deezer_rescue.arl_installed_at,
// "YYYY-MM-DD") y estima el vencimiento con la duración típica
// (~90-120 días; default conservador 90). Sin fecha configurada no
// hay aviso falso: el estado es "not-configured" y capabilities lo
// dice tal cual. Cerrar sesión o cambiar la contraseña invalida la
// ARL antes de la estimación: eso solo se sabe al descargar
// (DEEZER_AUTH), este módulo no finge detectarlo.

export const DEFAULT_ARL_VALID_DAYS = 90;
export const DEFAULT_ARL_WARN_DAYS = 14;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 3600 * 1000;

const asIntInRange = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

// Fecha "YYYY-MM-DD" válida y real (2026-02-30 no pasa) → ms UTC
// de ese día, o null. Se interpreta en UTC para que el cálculo de
// días no dependa de la zona del servidor.
export const parseArlInstalledAt = (value) => {
  if (typeof value !== "string" || !DATE_RE.test(value.trim())) return null;
  const [y, m, d] = value.trim().split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d);
  const back = new Date(ms);
  if (
    back.getUTCFullYear() !== y ||
    back.getUTCMonth() !== m - 1 ||
    back.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
};

// Estado de la sesión estimada. `now` inyectable para tests.
// state: disabled | not-configured | invalid | ok | expiring | expired
export const arlSessionStatus = ({ deezerRescue = {}, now = Date.now() } = {}) => {
  const validDays = asIntInRange(
    deezerRescue?.arl_valid_days, 30, 180, DEFAULT_ARL_VALID_DAYS,
  );
  const warnDays = asIntInRange(
    deezerRescue?.arl_warn_days, 1, 60, DEFAULT_ARL_WARN_DAYS,
  );
  const base = {
    configured: false,
    installedAt: null,
    expiresAtEstimate: null,
    daysLeft: null,
    validDays,
    warnDays,
  };
  if (!deezerRescue?.enabled) return { ...base, state: "disabled" };
  const raw = deezerRescue?.arl_installed_at;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ...base, state: "not-configured" };
  }
  const installedMs = parseArlInstalledAt(raw);
  if (installedMs === null) return { ...base, state: "invalid" };
  const expiresMs = installedMs + validDays * DAY_MS;
  const daysLeft = Math.ceil((expiresMs - now) / DAY_MS);
  const state = daysLeft <= 0 ? "expired" : daysLeft <= warnDays ? "expiring" : "ok";
  return {
    configured: true,
    state,
    installedAt: String(raw).trim(),
    expiresAtEstimate: new Date(expiresMs).toISOString().slice(0, 10),
    daysLeft,
    validDays,
    warnDays,
  };
};

// Línea de log al arrancar, o null si no hay nada que avisar. Sin
// fecha no se avisa (sin aviso falso); con fecha inválida sí, porque
// es un error de config que Arturo puede corregir.
export const arlStartupWarning = (status) => {
  if (!status) return null;
  if (status.state === "invalid") {
    return "deezer_rescue.arl_installed_at no es una fecha válida (usa \"YYYY-MM-DD\"); sin fecha válida no hay aviso de vencimiento de la sesión de rescate.";
  }
  if (status.state === "expired") {
    return `La sesión de rescate Deezer venció según la estimación (instalada el ${status.installedAt}, vencimiento estimado ${status.expiresAtEstimate}). Hay que renovarla en Deemix y actualizar deezer_rescue.arl_installed_at en config.json.`;
  }
  if (status.state === "expiring") {
    return `La sesión de rescate Deezer vence pronto: quedan ~${status.daysLeft} día(s) según la estimación (vencimiento estimado ${status.expiresAtEstimate}). Conviene renovarla en Deemix y actualizar deezer_rescue.arl_installed_at en config.json.`;
  }
  return null;
};
