// src/utils/musicDir.js
// [#PUBLICA-MUSICA] Detecta la carpeta de música del sistema sin crear
// nada: solo devuelve la ruta o null. La creación sigue en Config
// (#normalizePaths), que decide entre el config explícito, lo detectado
// aquí o el default.
//
// El problema que resuelve: el default es ~/Music/Spotify y Config lo
// creaba con mkdirSync sin mirar nada. En un sistema con locale español
// la carpeta real es ~/Música, así que el usuario terminaba con dos
// carpetas: su ~/Música y un ~/Music nuevo y vacío creado por spo.
//
// Orden de detección (la primera que exista gana):
//   1. Termux: ~/storage/music (solo existe tras termux-setup-storage).
//   2. Linux: XDG_MUSIC_DIR de ~/.config/user-dirs.dirs.
//   3. Candidatos localizados bajo el home: Music, Música, Musica, music
//      (Windows: bajo %USERPROFILE%).
// Si ninguna existe → null y Config crea el default (~/Music/Spotify).
import path from "node:path";

const CANDIDATES = ["Music", "Música", "Musica", "music"];

// Lee XDG_MUSIC_DIR de ~/.config/user-dirs.dirs. Acepta $HOME y ${HOME}
// al inicio y comillas opcionales. Sin archivo, sin clave o con ruta
// inválida → null (la detección nunca debe romper el arranque).
const parseXdgMusicDir = ({ homedir, readFileSync }) => {
  try {
    const file = path.join(homedir, ".config", "user-dirs.dirs");
    const text = readFileSync(file, "utf8");
    const match = text.match(/^XDG_MUSIC_DIR="?([^"\r\n]+)"?$/m);
    if (!match) return null;
    const raw = match[1].trim();
    if (raw === "") return null;
    return raw
      .replace(/^\$HOME(?=\/|$)/, homedir)
      .replace(/^\$\{HOME\}(?=\/|$)/, homedir);
  } catch {
    return null;
  }
};

export const detectSystemMusicDir = ({
  homedir,
  platform = "linux",
  env = {},
  existsSync,
  readFileSync,
} = {}) => {
  if (!homedir || typeof existsSync !== "function") return null;

  // 1. Termux (Android): solo existe tras termux-setup-storage.
  const termux = path.join(homedir, "storage", "music");
  if (existsSync(termux)) return termux;

  // 2. Linux: XDG_MUSIC_DIR (en macOS/Windows no existe este archivo).
  if (platform !== "win32" && platform !== "darwin") {
    const xdg = parseXdgMusicDir({ homedir, readFileSync });
    if (xdg && existsSync(xdg)) return xdg;
  }

  // 3. Candidatos localizados bajo el home.
  const base = platform === "win32" ? env.USERPROFILE || homedir : homedir;
  for (const name of CANDIDATES) {
    const candidate = path.join(base, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
};
