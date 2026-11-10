// src/utils/proxyHealth.js
//
// [#FIX-PROXY-HEALTH] Health-check TCP del proxy local de letras.
// El proxy (por defecto http://127.0.0.1:20808) lo levanta el usuario
// para que QQMusic no se caiga en cada petición. Si no responde, las
// letras de QQMusic fallan con ECONNREFUSED y el circuit breaker solo
// dice "circuito abierto", sin explicar por qué.
//
// Lo usan dos sitios: el CLI (orchestrator.js, al arrancar cada run)
// y el servidor web (server/lib/runner.js, al arrancar cada job).
// Devuelve { ok, reason } — nunca lanza.

import net from "node:net";

export async function checkProxyHealth(proxyUrl, { timeoutMs = 3000 } = {}) {
  try {
    const u = new URL(proxyUrl);
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    await new Promise((resolve, reject) => {
      const socket = net.connect({ host: u.hostname, port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`timeout ${timeoutMs}ms`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.destroy();
        resolve();
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err.message || err).split("\n")[0] };
  }
}
