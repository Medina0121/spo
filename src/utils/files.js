// src/utils/files.js
import fs from "node:fs";
import path from "node:path";

export const AUDIO_EXT_RE = /\.(mp3|m4a|opus|ogg|flac|webm|wav|aac)$/i;
export const IMAGE_EXT_RE = /\.(jpg|jpeg|webp|png)$/i;
export const AUDIO_EXTS = [
  ".mp3",
  ".m4a",
  ".opus",
  ".ogg",
  ".flac",
  ".webm",
  ".wav",
  ".aac",
];

export function listAudioFiles(dir) {
  return fs.readdirSync(dir).filter((f) => AUDIO_EXT_RE.test(f));
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// [#FIX] sanitizeFileName ahora:
//  1. Elimina caracteres de control (\u0000-\u001f y \u007f) que hacían
//     crashear a ffmpeg/rename en Windows.
//  2. Quita puntos y espacios al final del nombre (Windows no los permite
//     como último carácter).
//  3. Colapsa whitespace.
export function sanitizeFileName(name) {
  const cleaned = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();
  return cleaned || "_";
}

export async function renameWithRetry(
  from,
  to,
  { retries = 5, delayMs = 300 } = {},
) {
  for (let i = 0; i < retries; i++) {
    try {
      fs.renameSync(from, to);
      return true;
    } catch (err) {
      // EXDEV = rename entre filesystems distintos → copiar + borrar
      if (err.code === "EXDEV") {
        fs.copyFileSync(from, to);
        fs.rmSync(from, { force: true });
        return true;
      }
      if (err.code !== "EBUSY" && err.code !== "EPERM") throw err;
      if (i === retries - 1) throw err;
      await new Promise((r) => setTimeout(r, delayMs * (i + 1)));
    }
  }
}

// [#FASE4-M14] Los audios no son atómicos: spotdl/yt-dlp escriben
// directo en destino, así que un run interrumpido (Ctrl+C, SIGKILL,
// disco lleno) deja .part huérfanos. Un .part es por definición una
// descarga sin terminar, así que al final del run — cuando ya no hay
// descargas en curso — se borran todos. No llamar mientras haya
// descargas activas.
export function cleanOrphanPartFiles(dir) {
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".part")) continue;
    fs.rmSync(path.join(dir, f), { force: true });
    removed++;
  }
  return removed;
}

export function cleanOrphanThumbnails(dir) {
  let removed = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!IMAGE_EXT_RE.test(f)) continue;
    const base = f.replace(IMAGE_EXT_RE, "");
    const hasAudio = AUDIO_EXTS.some((ext) =>
      fs.existsSync(path.join(dir, base + ext)),
    );
    if (!hasAudio) {
      fs.rmSync(path.join(dir, f), { force: true });
      removed++;
    }
  }
  return removed;
}
