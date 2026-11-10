// server/lib/rateLimit.js
//
// Límites en memoria (sin dependencias): rate-limit de creación de
// jobs y tope de conexiones SSE simultáneas. En memoria significa que
// cada reinicio del servidor resetea los contadores — aceptable para
// un despliegue propio de un solo proceso (ver README, "Seguridad").
// Detrás de un reverse proxy, pon `app.set("trust proxy", 1)` para
// que `req.ip` sea la IP real del cliente (ver server/app.js).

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
