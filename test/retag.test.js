// test/retag.test.js
//
// Tests de la ronda 2 (fix 2): el re-etiquetado de metadatos con
// mutagen (src/utils/retag.py). Los tags deben venir de Spotify, nunca
// del video de YouTube (descripción, keywords, fecha de subida, URL).
// Requiere ffmpeg + python con mutagen; si faltan, los tests se saltan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { retagAudioFile } from "../src/spotify/YtDlpFallback.js";

const has = (cmd, args) =>
  spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const HAS_FFMPEG = has("ffmpeg", ["-version"]);
const HAS_MUTAGEN = has("python", [
  "-c",
  "import mutagen",
]);

const HELPER = `import base64, json, sys
from mutagen.oggopus import OggOpus
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, APIC, TIT2, TPE1, TALB, TDRC, TRCK, COMM
from mutagen.flac import FLAC, Picture

def junk_opus(path):
    f = OggOpus(path)
    f["title"] = ["Clandestino (Letra)"]
    f["artist"] = ["GOD LYRICS"]
    f["description"] = ["Follow God Lyrics https://youtube.com/@godlyrics"]
    f["genre"] = ["music, lyrics, letra, reggaeton, maluma, shakira"]
    f["date"] = ["20250127"]
    pic = Picture()
    pic.data = b"\\xff\\xd8\\xff\\xe0" + b"x" * 100
    pic.type = 3
    pic.mime = "image/jpeg"
    pic.width = 1
    pic.height = 1
    pic.depth = 24
    f["metadata_block_picture"] = [base64.b64encode(pic.write()).decode("ascii")]
    f.save()

def junk_flac(path):
    f = FLAC(path)
    f["title"] = ["Clandestino (Letra)"]
    f["artist"] = ["GOD LYRICS"]
    f["description"] = ["Follow God Lyrics"]
    pic = Picture()
    pic.data = b"\\xff\\xd8\\xff\\xe0" + b"x" * 100
    pic.type = 3
    pic.mime = "image/jpeg"
    pic.width = 1
    pic.height = 1
    pic.depth = 24
    f.add_picture(pic)
    f.save()

def junk_mp3(path):
    f = MP3(path, ID3=ID3)
    try:
        f.add_tags()
    except Exception:
        pass
    f.tags.add(TIT2(encoding=3, text="Clandestino (Letra)"))
    f.tags.add(TPE1(encoding=3, text="GOD LYRICS"))
    f.tags.add(TALB(encoding=3, text=""))
    f.tags.add(COMM(encoding=3, lang="eng", desc="", text="Follow God Lyrics"))
    f.tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="", data=b"\\xff\\xd8\\xff\\xe0" + b"x" * 100))
    f.save()

def dump(path):
    out = {"tags": {}, "picture": False}
    if path.endswith(".flac"):
        f = FLAC(path)
        for k, v in f.items():
            out["tags"][k] = v
        out["picture"] = len(f.pictures) > 0
    elif path.endswith(".opus"):
        f = OggOpus(path)
        for k, v in f.items():
            out["tags"][k] = "<picture>" if k == "metadata_block_picture" else v
        out["picture"] = "metadata_block_picture" in f
    else:
        f = MP3(path, ID3=ID3)
        for k, v in f.tags.items():
            out["tags"][k] = str(v)
        out["picture"] = any(k.startswith("APIC") for k in f.tags)
    print(json.dumps(out))

cmd, path = sys.argv[1], sys.argv[2]
{"junk-opus": junk_opus, "junk-flac": junk_flac, "junk-mp3": junk_mp3, "dump": dump}[cmd](path)
`;

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "spo-retag-"));
}

function makeOpus(dir) {
  const file = path.join(dir, "test.opus");
  const r = spawnSync(
    "ffmpeg",
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
      "-t", "0.5", "-c:a", "libopus", file,
    ],
    { stdio: "pipe" },
  );
  assert.equal(r.status, 0, "ffmpeg no pudo crear el opus");
  const helper = path.join(dir, "helper.py");
  fs.writeFileSync(helper, HELPER);
  assert.equal(
    spawnSync("python", [helper, "junk-opus", file]).status,
    0,
    "no se pudo ensuciar el opus",
  );
  return { file, helper };
}

function makeFlac(dir) {
  const file = path.join(dir, "test.flac");
  const r = spawnSync(
    "ffmpeg",
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
      "-t", "0.5", "-c:a", "flac", file,
    ],
    { stdio: "pipe" },
  );
  assert.equal(r.status, 0, "ffmpeg no pudo crear el flac");
  const helper = path.join(dir, "helper.py");
  if (!fs.existsSync(helper)) fs.writeFileSync(helper, HELPER);
  assert.equal(
    spawnSync("python", [helper, "junk-flac", file]).status,
    0,
    "no se pudo ensuciar el flac",
  );
  return { file, helper };
}

function makeMp3(dir) {
  const file = path.join(dir, "test.mp3");
  const r = spawnSync(
    "ffmpeg",
    [
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
      "-t", "0.5", "-c:a", "libmp3lame", file,
    ],
    { stdio: "pipe" },
  );
  if (r.status !== 0) return null;
  const helper = path.join(dir, "helper.py");
  if (!fs.existsSync(helper)) fs.writeFileSync(helper, HELPER);
  assert.equal(
    spawnSync("python", [helper, "junk-mp3", file]).status,
    0,
    "no se pudo ensuciar el mp3",
  );
  return { file, helper };
}

function dump(file, helper) {
  const r = spawnSync("python", [helper, "dump", file], {
    encoding: "utf-8",
  });
  assert.equal(r.status, 0, "dump falló: " + r.stderr);
  return JSON.parse(r.stdout);
}

const META = {
  artist: "Shakira, Maluma",
  artists: ["Shakira", "Maluma"],
  title: "Clandestino",
  album: "Clandestino",
  date: "2018-06-08",
  trackNumber: 1,
};

describe("retagAudioFile (opus)", { skip: !HAS_FFMPEG || !HAS_MUTAGEN }, () => {
  it("borra la basura de YouTube y pone los tags de Spotify, conservando la portada", () => {
    const dir = tmpdir();
    try {
      const { file, helper } = makeOpus(dir);
      const before = dump(file, helper);
      assert.deepEqual(before.tags.artist, ["GOD LYRICS"]);
      assert.ok(before.tags.description[0].includes("God Lyrics"));
      assert.equal(before.picture, true);

      const res = retagAudioFile(file, META);
      assert.equal(res.ok, true);
      assert.equal(res.cover, "kept");

      const after = dump(file, helper);
      // [#FASE3-A7] Vorbis permite multi-valor: los artistas ya no se
      // aplanan a "Shakira, Maluma" en un solo string.
      assert.deepEqual(after.tags.artist, ["Shakira", "Maluma"]);
      assert.deepEqual(after.tags.title, ["Clandestino"]);
      assert.deepEqual(after.tags.album, ["Clandestino"]);
      assert.deepEqual(after.tags.date, ["2018-06-08"]);
      assert.deepEqual(after.tags.tracknumber, ["1"]);
      assert.ok(!("description" in after.tags));
      assert.ok(!("genre" in after.tags));
      assert.equal(after.picture, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("si la portada de Spotify no se puede bajar, conserva la que había", () => {
    const dir = tmpdir();
    try {
      const { file, helper } = makeOpus(dir);
      const res = retagAudioFile(file, {
        ...META,
        coverUrl: "http://127.0.0.1:9/no-existe.jpg",
      });
      assert.equal(res.ok, true);
      assert.equal(res.cover, "kept");
      assert.equal(dump(file, helper).picture, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sin portada previa y sin cover alcanzable, deja el archivo sin portada pero con tags", () => {
    const dir = tmpdir();
    try {
      const { file, helper } = makeOpus(dir);
      // quitar la portada sucia antes de re-etiquetar
      const strip = spawnSync(
        "python",
        ["-c", "import sys; from mutagen.oggopus import OggOpus; f=OggOpus(sys.argv[1]); f.pop('metadata_block_picture', None); f.save()", file],
      );
      assert.equal(strip.status, 0);
      const res = retagAudioFile(file, {
        ...META,
        coverUrl: "http://127.0.0.1:9/no-existe.jpg",
      });
      assert.equal(res.ok, true);
      assert.equal(res.cover, "none");
      assert.deepEqual(dump(file, helper).tags.title, ["Clandestino"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retagAudioFile (mp3)", { skip: !HAS_FFMPEG || !HAS_MUTAGEN }, () => {
  it("re-etiqueta un mp3 con los datos de Spotify", () => {
    const dir = tmpdir();
    try {
      const made = makeMp3(dir);
      if (!made) return; // sin libmp3lame en este ffmpeg: se salta
      const { file, helper } = made;
      const res = retagAudioFile(file, META);
      assert.equal(res.ok, true);
      const after = dump(file, helper);
      assert.ok(after.tags.TIT2.includes("Clandestino"));
      assert.ok(after.tags.TPE1.includes("Shakira"));
      assert.ok(after.tags.TPE1.includes("Maluma"));
      assert.equal(after.picture, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retagAudioFile (flac)", { skip: !HAS_FFMPEG || !HAS_MUTAGEN }, () => {
  it("re-etiqueta un flac con los datos de Spotify, conservando la portada", () => {
    const dir = tmpdir();
    try {
      const { file, helper } = makeFlac(dir);
      const before = dump(file, helper);
      assert.deepEqual(before.tags.artist, ["GOD LYRICS"]);
      assert.equal(before.picture, true);

      const res = retagAudioFile(file, {
        ...META,
        isrc: "USSM11800001",
        albumArtist: "Shakira",
        discNumber: 1,
        discTotal: 1,
        trackTotal: 12,
        genre: "Pop",
        composer: "S. Mebarak",
      });
      assert.equal(res.ok, true);
      assert.equal(res.cover, "kept");
      // [#FASE3-A6] La re-lectura confirma lo que quedó en disco.
      assert.equal(res.verified, true);
      assert.equal(res.tags_read.isrc, "USSM11800001");

      const after = dump(file, helper);
      assert.deepEqual(after.tags.artist, ["Shakira", "Maluma"]);
      assert.deepEqual(after.tags.title, ["Clandestino"]);
      assert.deepEqual(after.tags.isrc, ["USSM11800001"]);
      assert.deepEqual(after.tags.albumartist, ["Shakira"]);
      assert.deepEqual(after.tags.discnumber, ["1/1"]);
      assert.deepEqual(after.tags.tracknumber, ["1/12"]);
      assert.deepEqual(after.tags.genre, ["Pop"]);
      assert.deepEqual(after.tags.composer, ["S. Mebarak"]);
      assert.ok(!("description" in after.tags));
      assert.equal(after.picture, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retagAudioFile (tags extendidos)", { skip: !HAS_FFMPEG || !HAS_MUTAGEN }, () => {
  it("escribe ISRC, albumartist, disco, género, compositor y letra en opus, y verifica por re-lectura", () => {
    const dir = tmpdir();
    try {
      const { file, helper } = makeOpus(dir);
      const res = retagAudioFile(file, {
        ...META,
        isrc: "USSM11800001",
        albumArtist: "Shakira",
        discNumber: 2,
        discTotal: 2,
        trackTotal: 12,
        genre: "Reggaeton",
        composer: "S. Mebarak",
        lyrics: "[00:01.00]Clandestino",
        lyricsSynced: true,
      });
      assert.equal(res.ok, true);
      assert.equal(res.verified, true);
      assert.equal(res.tags_read.isrc, "USSM11800001");
      assert.equal(res.tags_read.albumartist, "Shakira");

      const after = dump(file, helper);
      assert.deepEqual(after.tags.isrc, ["USSM11800001"]);
      assert.deepEqual(after.tags.albumartist, ["Shakira"]);
      assert.deepEqual(after.tags.discnumber, ["2/2"]);
      assert.deepEqual(after.tags.tracknumber, ["1/12"]);
      assert.deepEqual(after.tags.genre, ["Reggaeton"]);
      assert.deepEqual(after.tags.composer, ["S. Mebarak"]);
      assert.deepEqual(after.tags.lyrics, ["[00:01.00]Clandestino"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("retagAudioFile (entradas inválidas)", () => {
  it("archivo inexistente → ok:false, sin lanzar", () => {
    const res = retagAudioFile("/tmp/no-existe-spo.opus", META);
    assert.equal(res.ok, false);
  });

  it("sin metadatos de Spotify → ok:false (no toca el archivo)", { skip: !HAS_FFMPEG || !HAS_MUTAGEN }, () => {
    const dir = tmpdir();
    try {
      const { file } = makeOpus(dir);
      const res = retagAudioFile(file, {});
      assert.equal(res.ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
