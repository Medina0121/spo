// test/music-dir.test.js
//
// Tests de la fase pública (paso 1): detección de la carpeta de música
// del sistema. La detección nunca crea nada: solo devuelve la ruta o
// null. Se prueba con un home falso en un temp dir y el fs real.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectSystemMusicDir } from "../src/utils/musicDir.js";

const deps = (home, { platform = "linux", env = {} } = {}) => ({
  homedir: home,
  platform,
  env,
  existsSync: fs.existsSync,
  readFileSync: fs.readFileSync,
});

// structure: { "rel/path": null } crea un directorio;
// { "rel/path": "contenido" } crea un archivo con ese contenido.
function fakeHome(structure = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
  for (const [rel, content] of Object.entries(structure)) {
    const target = path.join(home, rel);
    if (content === null) {
      fs.mkdirSync(target, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }
  return home;
}

describe("detectSystemMusicDir", () => {
  it("XDG_MUSIC_DIR con $HOME y comillas, existente, gana", () => {
    const home = fakeHome({
      "Música": null,
      ".config/user-dirs.dirs": 'XDG_MUSIC_DIR="$HOME/Música"\n',
    });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Música"));
  });

  it("XDG con ${HOME} sin comillas también se expande", () => {
    const home = fakeHome({
      "Música": null,
      ".config/user-dirs.dirs": "XDG_MUSIC_DIR=${HOME}/Música\n",
    });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Música"));
  });

  it("XDG apunta a ruta inexistente: cae a los candidatos", () => {
    const home = fakeHome({
      "Música": null,
      ".config/user-dirs.dirs": 'XDG_MUSIC_DIR="$HOME/NoExiste"\n',
    });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Música"));
  });

  it("sin XDG, solo ~/Music existe", () => {
    const home = fakeHome({ "Music": null });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Music"));
  });

  it("sin XDG, ~/Musica (sin acento) cuando no hay Music ni Música", () => {
    const home = fakeHome({ "Musica": null });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Musica"));
  });

  it("sin XDG, ~/music minúscula también cuenta", () => {
    const home = fakeHome({ "music": null });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "music"));
  });

  it("ninguna carpeta existe → null (Config crea el default)", () => {
    const home = fakeHome();
    assert.equal(detectSystemMusicDir(deps(home)), null);
  });

  it("user-dirs.dirs sin la clave: cae a los candidatos", () => {
    const home = fakeHome({
      "Music": null,
      ".config/user-dirs.dirs": 'XDG_DOCUMENTS_DIR="$HOME/Documentos"\n',
    });
    assert.equal(detectSystemMusicDir(deps(home)), path.join(home, "Music"));
  });

  it("Termux: ~/storage/music gana sobre ~/Music", () => {
    const home = fakeHome({ "Music": null, "storage/music": null });
    assert.equal(
      detectSystemMusicDir(deps(home)),
      path.join(home, "storage", "music"),
    );
  });

  it("Windows: Music bajo %USERPROFILE%", () => {
    const home = fakeHome();
    const profile = fakeHome({ "Music": null });
    assert.equal(
      detectSystemMusicDir(deps(home, { platform: "win32", env: { USERPROFILE: profile } })),
      path.join(profile, "Music"),
    );
  });

  it("sin homedir o sin existsSync → null, no lanza", () => {
    assert.equal(detectSystemMusicDir({}), null);
    assert.equal(detectSystemMusicDir({ homedir: "/no/existe" }), null);
  });
});
