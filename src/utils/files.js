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

// [#PUBLICA-CARPETA] Lista audios RECURSIVA: con subcarpetas por
// colección, los archivos ya no están todos en la raíz. Devuelve rutas
// relativas a `dir` ("Comunes/Artista - Título.opus") para que los
// callers que hacen path.join(dir, f) sigan funcionando. En un
// directorio plano devuelve lo mismo que antes (basenames).
export function listAudioFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (AUDIO_EXT_RE.test(entry.name)) {
        out.push(path.relative(dir, full));
      }
    }
  };
  walk(dir);
  return out;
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

// [#PUBLICA-CARPETA] Nombre seguro para la subcarpeta de una colección
// (playlist/álbum/artista). Reusa sanitizeFileName (mismas reglas:
// sin <>:"/\|?*, sin caracteres de control, sin puntos/espacios al
// final) y recorta a 100 caracteres para no chocar con MAX_PATH en
// Windows. Si no queda nada usable → fallback.
export const sanitizeCollectionName = (name, fallback = "Sin nombre") => {
  const cleaned = sanitizeFileName(name ?? "").slice(0, 100);
  const trimmed = cleaned.replace(/[. ]+$/g, "").trim();
  return trimmed === "" || trimmed === "_" ? fallback : trimmed;
};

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
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".part")) {
        fs.rmSync(full, { force: true });
        removed++;
      }
    }
  };
  walk(dir);
  return removed;
}

export function cleanOrphanThumbnails(dir) {
  let removed = 0;
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!IMAGE_EXT_RE.test(entry.name)) continue;
      const base = entry.name.replace(IMAGE_EXT_RE, "");
      const hasAudio = AUDIO_EXTS.some((ext) =>
        fs.existsSync(path.join(d, base + ext)),
      );
      if (!hasAudio) {
        fs.rmSync(full, { force: true });
        removed++;
      }
    }
  };
  walk(dir);
  return removed;
}
