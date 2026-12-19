// server/lib/rateLimit.js
//
// Límites en memoria (sin dependencias): rate-limit de creación de
// jobs y tope de conexiones SSE simultáneas. En memoria significa que
// cada reinicio del servidor resetea los contadores — aceptable para
// un despliegue propio de un solo proceso (ver README, "Seguridad").
// Detrás de un reverse proxy, `server.trust_proxy` en config.json
// (o `SPO_TRUST_PROXY`, nº de saltos de proxy de confianza) hace que
// `req.ip` sea la IP real del cliente (ver server/app.js). Sin proxy
// de confianza, déjalo en 0: con trust proxy activado sin proxy, un
// cliente podría falsificar X-Forwarded-For y saltarse el límite.

// Rate-limit genérico por IP con ventana fija: `max` peticiones por
// ventana; al excederlo devuelve 429 con `Retry-After` (segundos).
export function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map(); // ip -> { count, resetAt }

  function check(ip) {
    const now = Date.now();
    // Poda perezosa: solo cuando el mapa crece, para no retener IPs
    // viejas para siempre.
    if (hits.size > 1000) {
      for (const [key, entry] of hits) {
        if (entry.resetAt <= now) hits.delete(key);
      }
    }
    let entry = hits.get(ip);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { allowed: true };
  }

  function middleware(req, res, next) {
    const result = check(req.ip ?? "unknown");
    if (result.allowed) return next();
    res.setHeader("Retry-After", String(result.retryAfterSec));
    return res.status(429).json({
      error: message,
      retryAfterSec: result.retryAfterSec,
    });
  }

  return { check, middleware };
}

// [#MEJORAS-11] Límite de intentos del código de acceso: tras
// `maxFailures` fallos CONSECUTIVOS desde una IP, esa IP queda
// bloqueada `blockMs` (429 con `Retry-After`). El intento que alcanza
// el tope aún responde 401 (código incorrecto); el bloqueo aplica
// desde el intento siguiente: así un cliente que falla N veces ve N
// 401 y luego el 429, y quien se equivoca y acierta no se bloquea
// (un acierto limpia el contador). En memoria (como el resto de
// límites): un reinicio lo resetea. Solo tiene sentido con código
// configurado; sin código no hay nada que adivinar y el middleware
// de auth ni se instala.
export const createAuthAttemptLimiter = ({ maxFailures = 5, blockMs = 15 * 60 * 1000 } = {}) => {
  const attempts = new Map(); // ip -> { failures, blockedUntil }

  const isBlocked = (ip) => {
    const entry = attempts.get(ip);
    if (!entry || !entry.blockedUntil) return null;
    const leftMs = entry.blockedUntil - Date.now();
    if (leftMs <= 0) {
      attempts.delete(ip);
      return null;
    }
    return { retryAfterSec: Math.max(1, Math.ceil(leftMs / 1000)) };
  };

  // Un fallo: devuelve { blocked: true, retryAfterSec } si la IP ya
  // estaba bloqueada; si no, { blocked: false } (el llamador
  // responde 401). Al alcanzar el tope, el bloqueo queda anotado
  // para el intento siguiente, no para este.
  const recordFailure = (ip) => {
    const now = Date.now();
    const entry = attempts.get(ip) ?? { failures: 0, blockedUntil: 0 };
    if (entry.blockedUntil > now) {
      return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000)) };
    }
    entry.failures += 1;
    if (entry.failures >= maxFailures) {
      entry.blockedUntil = now + blockMs;
      entry.failures = 0;
    }
    attempts.set(ip, entry);
    return { blocked: false };
  };

  const recordSuccess = (ip) => {
    attempts.delete(ip);
  };

  return { isBlocked, recordFailure, recordSuccess };
};

// Tope de conexiones SSE simultáneas: `maxPerIp` por IP y `maxTotal`
// global. tryAcquire devuelve una función `release()` (o null si no
// hay hueco); el llamador la ejecuta al cerrar la conexión.
export function createSseLimiter({ maxPerIp = 5, maxTotal = 50 } = {}) {
  const perIp = new Map(); // ip -> conexiones activas
  let total = 0;

  function tryAcquire(ip) {
    const count = perIp.get(ip) ?? 0;
    if (count >= maxPerIp || total >= maxTotal) return null;
    perIp.set(ip, count + 1);
    total += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (perIp.get(ip) ?? 1) - 1;
      if (left <= 0) perIp.delete(ip);
      else perIp.set(ip, left);
      total -= 1;
    };
  }

  return { tryAcquire };
}
