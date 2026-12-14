// Transmisión a TV en la red local: sirve SOLO audio, portada y
// letra sincronizada (WebVTT) de la biblioteca. La app del celular
// descubre la TV y le pasa estas URL; la TV nunca ve rutas ni
// configuración. Sin traversal: colección/archivo deben resolver
// dentro de la carpeta de música y con extensión permitida.
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { getConfig } from "../../src/config.js";
import { detectSystemMusicDir } from "../../src/utils/musicDir.js";

const TYPES = { ".opus": "audio/ogg", ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".flac": "audio/flac", ".wav": "audio/wav" };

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

export const createCastRouter = ({ musicDir } = {}) => {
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
    const child = spawn("ffmpeg", ["-v", "error", "-i", full, "-an", "-frames:v", "1", "-f", "mjpeg", "pipe:1"]);
    const chunks = [];
    child.stdout.on("data", (c) => chunks.push(c));
    child.on("error", () => res.status(404).end());
    child.on("close", (code) => {
      const body = Buffer.concat(chunks);
      if (code !== 0 || body.length === 0) return res.status(404).end();
      res.setHeader("Content-Type", "image/jpeg");
      return res.send(body);
    });
  });

  return router;
};
