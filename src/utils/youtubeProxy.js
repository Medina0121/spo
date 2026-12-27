// Proxy local opcional solo para yt-dlp (p. ej. WARP en modo proxy).
// Vacío = directo, comportamiento anterior exacto. Si se configura,
// debe ser loopback con puerto: nunca se manda la descarga a un
// proxy remoto ni se cae en silencio a directo si el local no responde.
import net from "node:net";
import AppError from "../errors/AppError.js";

const SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const parseYoutubeProxyUrl = (raw) => {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return { invalid: true }; }
  const port = Number(url.port);
  if (!SCHEMES.has(url.protocol) || !LOOPBACK.has(url.hostname.toLowerCase()) ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      url.username || url.password || (url.pathname && url.pathname !== "/") ||
      url.search || url.hash) return { invalid: true };
  return {
    url: value,
    scheme: url.protocol.slice(0, -1),
    host: url.hostname.toLowerCase().replace(/^\[|\]$/g, ""),
    port,
  };
};

export const youtubeProxyArgs = (raw) => {
  const parsed = parseYoutubeProxyUrl(raw);
  return parsed && !parsed.invalid ? ["--proxy", parsed.url] : [];
};

export const redactYoutubeProxy = (raw) => {
  const parsed = parseYoutubeProxyUrl(raw);
  if (!parsed) return { configured: false, available: false, scheme: null, host: null, port: null, reasonCode: null };
  if (parsed.invalid) return { configured: true, available: false, scheme: null, host: null, port: null, reasonCode: "YOUTUBE_PROXY_INVALID" };
  return { configured: true, available: null, scheme: parsed.scheme, host: parsed.host, port: parsed.port, reasonCode: null };
};

let cache = { key: "", at: 0, status: null };
export const youtubeProxyStatus = async (raw, { timeoutMs = 750, connectFn = null, now = Date.now() } = {}) => {
  const base = redactYoutubeProxy(raw);
  if (!base.configured || base.reasonCode) return { ...base, checkedAt: new Date(now).toISOString() };
  const key = `${base.scheme}://${base.host}:${base.port}`;
  if (!connectFn && cache.key === key && now - cache.at < 5000) return cache.status;
  const parsed = parseYoutubeProxyUrl(raw);
  const available = await new Promise((resolve) => {
    if (connectFn) { Promise.resolve(connectFn(parsed)).then((v) => resolve(Boolean(v)), () => resolve(false)); return; }
    const socket = net.connect({ host: parsed.host, port: parsed.port });
    const done = (v) => { socket.destroy(); resolve(v); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
  const status = { ...base, available, reasonCode: available ? null : "YOUTUBE_PROXY_UNAVAILABLE", checkedAt: new Date(now).toISOString() };
  if (!connectFn) cache = { key, at: now, status };
  return status;
};

export const assertYoutubeProxyAvailable = async (raw, opts = {}) => {
  const status = await youtubeProxyStatus(raw, opts);
  if (status.configured && !status.available) {
    const err = new AppError(
      "El proxy local de YouTube no responde; spo no cayó a conexión directa para no volver al bot-check. Revisa WARP en modo proxy o vacía youtube.proxy_url.",
      status.reasonCode || "YOUTUBE_PROXY_UNAVAILABLE",
    );
    err.reasonCode = err.code;
    throw err;
  }
  return status;
};
