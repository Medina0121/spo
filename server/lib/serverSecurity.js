// server/lib/serverSecurity.js
//
// Seguridad del servidor (ítems 10, 11 y 12, hechos juntos):
// trust proxy acotado, límite de intentos del código de acceso y
// negarse a arrancar expuesto sin código. Todo puro y sin red, para
// poder probarlo sin arrancar el servidor.
//
// Ítem 10 — trust proxy: detrás de Tailscale Funnel, `req.ip` es la
// IP del proxy y el límite de 10 jobs/hora se aplica al proxy, no
// por cliente. `server.trust_proxy` (o `SPO_TRUST_PROXY`) es el nº
// de saltos de proxy de confianza (1 detrás de Funnel, 0 sin proxy).
// NUNCA `trust proxy: true` abierto: sin proxy de confianza, un
// cliente falsifica X-Forwarded-For y se salta el rate-limit.
//
// Ítem 11 — intentos del código: 5 fallos consecutivos (default)
// desde una IP la bloquean 15 min (429 con Retry-After); un acierto
// limpia el contador. Valores en `server.access_code_max_attempts`
// y `server.access_code_block_ms` (o env). En memoria: un reinicio
// desbloquea (es el desbloqueo de emergencia documentado).
//
// Ítem 12 — no arrancar expuesto sin código: el servidor NO puede
// saber si está detrás de Funnel (el proxy conecta desde localhost,
// así que "escucha en localhost" no prueba nada) y el Cast necesita
// la LAN (la TV descarga audio/portada/letra del servidor del
// celular), así que atar el bind a localhost rompería una función
// diseñada. La distinción fiable es la declaración explícita del
// operador: `server.require_access_code` (o
// `SPO_REQUIRE_ACCESS_CODE=1`) en el despliegue expuesto (Debian):
// sin código configurado, el servidor se niega a arrancar. Sin esa
// marca, arranca igual pero con un aviso fuerte en la terminal.
// En Termux (uso local, sin código) no cambia nada: no se marca.

export const DEFAULT_TRUST_PROXY = 0;
export const DEFAULT_AUTH_MAX_ATTEMPTS = 5;
export const DEFAULT_AUTH_BLOCK_MS = 15 * 60 * 1000; // 15 min
export const DEFAULT_SERVER_HOST = "0.0.0.0";

const asNonNegativeInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

const asPositiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : null;
};

const asBool = (value) => {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "1" || v === "true" || v === "yes") return true;
    if (v === "0" || v === "false" || v === "no" || v === "") return false;
  }
  if (value === false || value === 0 || value === null || value === undefined) return false;
  return null;
};

// El entorno gana al config.json, como SPO_ACCESS_CODE gana al
// parámetro en createApp. Un valor basura cae al default.
export const resolveTrustProxy = ({ repoConfig = {}, env = process.env } = {}) => {
  const fromEnv = env?.SPO_TRUST_PROXY;
  if (fromEnv !== undefined && fromEnv !== "") {
    return asNonNegativeInt(fromEnv) ?? DEFAULT_TRUST_PROXY;
  }
  return asNonNegativeInt(repoConfig?.server?.trust_proxy) ?? DEFAULT_TRUST_PROXY;
};

export const resolveServerHost = ({ repoConfig = {}, env = process.env } = {}) => {
  const fromEnv = typeof env?.SPO_HOST === "string" ? env.SPO_HOST.trim() : "";
  if (fromEnv) return fromEnv;
  const fromConfig = typeof repoConfig?.server?.host === "string" ? repoConfig.server.host.trim() : "";
  return fromConfig || DEFAULT_SERVER_HOST;
};

export const resolveRequireAccessCode = ({ repoConfig = {}, env = process.env } = {}) => {
  const fromEnv = env?.SPO_REQUIRE_ACCESS_CODE;
  if (fromEnv !== undefined && fromEnv !== "") {
    return asBool(fromEnv) ?? false;
  }
  return asBool(repoConfig?.server?.require_access_code) ?? false;
};

export const resolveAuthAttempts = ({ repoConfig = {}, env = process.env } = {}) => {
  const maxAttempts =
    asPositiveInt(env?.SPO_ACCESS_CODE_MAX_ATTEMPTS) ??
    asPositiveInt(repoConfig?.server?.access_code_max_attempts) ??
    DEFAULT_AUTH_MAX_ATTEMPTS;
  const blockMs =
    asPositiveInt(env?.SPO_ACCESS_CODE_BLOCK_MS) ??
    asPositiveInt(repoConfig?.server?.access_code_block_ms) ??
    DEFAULT_AUTH_BLOCK_MS;
  return { maxAttempts, blockMs };
};

export const isLoopbackHost = (host) => {
  const h = String(host ?? "").trim().toLowerCase();
  return h === "127.0.0.1" || h === "::1" || h === "localhost" || h === "[::1]";
};

// Valida la configuración de seguridad antes de arrancar. Devuelve
// `{ host, warnings }` (avisos para imprimir en la terminal, sin
// incluir jamás el valor del código). Lanza si el operador marcó el
// despliegue como expuesto (`requireAccessCode`) y no hay código:
// arrancar así dejaría la API abierta a quien llegue por Funnel.
export const validateServerSecurity = ({ host, accessCode, requireAccessCode } = {}) => {
  const code = String(accessCode ?? "").trim();
  const warnings = [];
  if (requireAccessCode && !code) {
    throw new Error(
      "El servidor está marcado como expuesto (server.require_access_code / SPO_REQUIRE_ACCESS_CODE=1) " +
        "pero no hay código de acceso configurado. Define SPO_ACCESS_CODE o desmarca la exposición.",
    );
  }
  if (!code) {
    warnings.push(
      isLoopbackHost(host)
        ? "AVISO: sin código de acceso (SPO_ACCESS_CODE). La API solo es accesible desde este equipo."
        : "AVISO: sin código de acceso (SPO_ACCESS_CODE). La API está abierta a quien alcance este equipo en la red. " +
            "Si lo expones fuera de casa (Tailscale Funnel), define SPO_ACCESS_CODE y marca SPO_REQUIRE_ACCESS_CODE=1.",
    );
  }
  return { host, warnings };
};
