// Transmisión a TV en la red local: sirve SOLO audio, portada y
// letra sincronizada (WebVTT) de la biblioteca. La app del celular
// descubre la TV y le pasa estas URL; la TV nunca ve rutas ni
// configuración. Sin traversal: colección/archivo deben resolver
// dentro de la carpeta de música y con extensión permitida.
import crypto from "node:crypto";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getConfig } from "../../src/config.js";
import { detectSystemMusicDir } from "../../src/utils/musicDir.js";

const TYPES = { ".opus": "audio/ogg", ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".flac": "audio/flac", ".wav": "audio/wav" };

// [#MEJORAS-14] Timeout duro del ffmpeg por petición y caché de la
// portada. Extraer un frame incrustado de un archivo local tarda
// < 1 s; 10 s es 10x de margen y sigue acotando un ffmpeg colgado.
// Sin timeout, una petición podía retener el proceso para siempre;
// sin caché, cada petición lanzaba un ffmpeg nuevo.
// El caché es en memoria con límite (no en disco): generar la
// portada es sub-segundo, así que persistirla entre reinicios no
// compra nada, y en memoria no hay escrituras en el flash del
// celular ni archivos huérfanos que podar. La clave es
// ruta + mtime + tamaño: si el archivo cambia, la clave cambia y
// la entrada vieja se evicta por LRU.
export const DEFAULT_COVER_TIMEOUT_MS = 10_000;
export const DEFAULT_COVER_CACHE_MAX_ENTRIES = 100;
export const DEFAULT_COVER_CACHE_MAX_BYTES = 32 * 1024 * 1024;

// Resuelve desde el config.json crudo del repo (como los resolvers
// de server/lib/limits.js): el env gana, un valor basura cae al
// default en vez de romper.
export const resolveCoverTimeoutMs = ({ repoConfig = {}, env = process.env } = {}) => {
  const fromEnv = Number(env?.SPO_COVER_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv >= 1) return fromEnv;
  const fromConfig = Number(repoConfig?.server?.cover_timeout_ms);
  if (Number.isFinite(fromConfig) && fromConfig >= 1) return fromConfig;
  return DEFAULT_COVER_TIMEOUT_MS;
};

export const coverCacheKey = (full, stat) =>
  crypto
    .createHash("sha1")
    .update(`${full}\0${stat.mtimeMs}\0${stat.size}`)
    .digest("hex");

export class CoverCache {
  constructor({
    maxEntries = DEFAULT_COVER_CACHE_MAX_ENTRIES,
    maxBytes = DEFAULT_COVER_CACHE_MAX_BYTES,
  } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map(); // key -> Buffer, en orden LRU
    this.bytes = 0;
  }

  get(key) {
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit); // pasa a MRU
    return hit;
  }

  set(key, value) {
    const prev = this.entries.get(key);
    if (prev !== undefined) {
      this.bytes -= prev.length;
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    this.bytes += value.length;
    while (
      (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) &&
      this.entries.size > 1
    ) {
      const [oldestKey, oldest] = this.entries.entries().next().value;
      this.entries.delete(oldestKey);
      this.bytes -= oldest.length;
    }
  }
}

const defaultMusicDir = () => {
  try {
    return getConfig().paths.music;
  } catch {
    const detected = detectSystemMusicDir({
      homedir: os.homedir(), platform: process.platform, env: process.env,
      existsSync: fs.existsSync, readFileSync: fs.readFileSync,
    });
    return detected ? path.join(detected, "Spotify") : path.join(os.homedir(), "Music", "Spotify");
  }
};

const resolveTrack = (musicDir, collection, file) => {
  if (!file || file.includes("/") || file.includes("\\") || file.includes("\0")) return null;
  if (collection && (collection.includes("/") || collection.includes("\\") || collection === "logs")) return null;
  const ext = path.extname(file).toLowerCase();
  if (!TYPES[ext]) return null;
  const root = path.resolve(musicDir);
  const full = path.resolve(root, collection || "", file);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return null;
  return full;
};

const stamp = (seconds) => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = String(Math.floor(ms / 3600000)).padStart(2, "0");
  const m = String(Math.floor(ms / 60000) % 60).padStart(2, "0");
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, "0");
  return `${h}:${m}:${s}.${String(ms % 1000).padStart(3, "0")}`;
};

export const lrcToVtt = (text) => {
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const times = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const words = raw.replace(/\[[^\]]*\]/g, "").trim();
    if (!words) continue;
    for (const t of times) lines.push({ time: Number(t[1]) * 60 + Number(t[2]), words });
  }
  lines.sort((a, b) => a.time - b.time);
  const cues = lines.map((line, i) => {
    const end = lines[i + 1]?.time ?? line.time + 4;
    return `${stamp(line.time)} --> ${stamp(Math.max(end, line.time + 0.5))}\n${line.words}`;
  });
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
};

export const createCastRouter = ({ musicDir, coverTimeoutMs = DEFAULT_COVER_TIMEOUT_MS, spawnFn = spawn, coverCache = new CoverCache() } = {}) => {
  const router = express.Router();
  const root = () => musicDir ?? defaultMusicDir();
  const params = (req) => [String(req.query.collection ?? ""), String(req.query.file ?? "")];

  router.get("/media", (req, res) => {
    const full = resolveTrack(root(), ...params(req));
    if (!full) return res.status(404).json({ error: "Canción no encontrada." });
    res.setHeader("Content-Type", TYPES[path.extname(full).toLowerCase()]);
    res.setHeader("Accept-Ranges", "bytes");
    return res.sendFile(full);
  });

  router.get("/lyrics.vtt", (req, res) => {
    const full = resolveTrack(root(), ...params(req));
    const lrc = full ? full.slice(0, -path.extname(full).length) + ".lrc" : null;
    if (!lrc || !fs.existsSync(lrc)) return res.status(404).type("text/vtt").send("WEBVTT\n");
    res.setHeader("Content-Type", "text/vtt; charset=utf-8");
    return res.send(lrcToVtt(fs.readFileSync(lrc, "utf8")));
  });

  router.get("/cover.jpg", (req, res) => {
    const full = resolveTrack(root(), ...params(req));
    if (!full) return res.status(404).end();
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      return res.status(404).end();
    }
    const key = coverCacheKey(full, stat);
    const cached = coverCache.get(key);
    if (cached !== undefined) {
      res.setHeader("Content-Type", "image/jpeg");
      return res.send(cached);
    }
    // Un solo camino de respuesta: antes, `error` y `close` podían
    // responder 404 dos veces (headers already sent) si el spawn
    // fallaba; y sin timeout un ffmpeg colgado retenía la petición
    // y el proceso para siempre.
    let done = false;
    const finish = (status, body) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (status === 200) {
        coverCache.set(key, body);
        res.setHeader("Content-Type", "image/jpeg");
        return res.send(body);
      }
      if (status === 504) {
        return res.status(504).json({
          errorCode: "COVER_TIMEOUT",
          errorDetail: "La portada tardó demasiado en generarse.",
        });
      }
      return res.status(404).end();
    };
    const child = spawnFn("ffmpeg", ["-v", "error", "-i", full, "-an", "-frames:v", "1", "-f", "mjpeg", "pipe:1"]);
    const chunks = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ya muerto; el close que sigue es no-op por `done`
      }
      finish(504);
    }, coverTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    child.stdout.on("data", (c) => chunks.push(c));
    child.on("error", () => finish(404));
    child.on("close", (code) => {
      const body = Buffer.concat(chunks);
      if (code !== 0 || body.length === 0) return finish(404);
      finish(200, body);
    });
    // Si el cliente corta antes de responder, no dejar el ffmpeg
    // colgado: `close` también dispara al terminar bien, pero ahí
    // `done` ya es true y no mata nada.
    res.on("close", () => {
      if (!done) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ya muerto
        }
      }
    });
  });

  return router;
};
