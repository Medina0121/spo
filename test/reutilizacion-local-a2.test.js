// [#MEJORAS-20-A2] Reutilización local entre carpetas: song_id
// exacto y legacy seguro; nunca versiones por nombre, nunca en
// jobs del servidor, copia fallida cae a descarga.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";
import PersistentCache from "../src/utils/PersistentCache.js";
import {
  createIdentityIndex,
  findReusable,
  copyReusable,
  hasVersionMarker,
} from "../src/library/localReuse.js";

const PLAYLIST = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";

const makeTrack = (overrides = {}) => ({
  name: "Mis Ojos Lloran Por Ti",
  artists: ["Big Boy", "Angel Lopez"],
  artist: "Big Boy",
  album_name: "Album",
  album_artist: "Big Boy",
  duration: 200,
  song_id: "song-bigboy",
  isrc: "",
  cover_url: "",
  list_name: "In",
  ...overrides,
});

const probeOk = async (file) => {
  const base = path.basename(file).replace(/\.[^.]+$/, "");
  const [artist, title] = base.split(" - ");
  return {
    duration: 201,
    bitrateKbps: 140,
    tags: { title, artist, isrc: null },
  };
};

const makeLibrary = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-reuse-"));
  const musicDir = path.join(dir, "music");
  const logDir = path.join(dir, "logs");
  fs.mkdirSync(path.join(musicDir, "Todo"), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  return { dir, musicDir, logDir };
};

const writeSource = (musicDir, folder = "Todo", name = "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti") => {
  fs.mkdirSync(path.join(musicDir, folder), { recursive: true });
  fs.writeFileSync(path.join(musicDir, folder, `${name}.opus`), "audio");
  fs.writeFileSync(
    path.join(musicDir, folder, `${name}.lrc`),
    "[00:00.00] linea\n[00:01.00] otra\n",
  );
  return path.join(folder, `${name}.opus`);
};

const makeIndex = (logDir) =>
  createIdentityIndex({
    cache: new PersistentCache({
      filePath: path.join(logDir, "identity-index.json"),
      logger: { debug: () => {}, warn: () => {} },
      ttlMs: 10 * 365 * 24 * 3600 * 1000,
      maxEntries: 10000,
    }),
  });

describe("localReuse: búsqueda", () => {
  it("song_id exacto reutiliza aunque el título traiga remix y copia .lrc", async () => {
    const { musicDir, logDir } = makeLibrary();
    const rel = writeSource(
      musicDir,
      "Todo",
      "Prince Royce, Maluma - El Clavo (feat. Maluma) - Remix",
    );
    const index = makeIndex(logDir);
    const track = makeTrack({
      name: "El Clavo (feat. Maluma) - Remix",
      artists: ["Prince Royce", "Maluma"],
      artist: "Prince Royce",
      song_id: "song-clavo-remix",
    });
    index.register(track, { file: rel, duration: 200 });
    const found = await findReusable(track, {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      index,
      probeFile: probeOk,
    });
    assert.equal(found.via, "song_id");
    const copied = await copyReusable(track, found, {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      index,
    });
    assert.ok(fs.existsSync(copied.file));
    assert.ok(fs.existsSync(copied.file.replace(/\.opus$/, ".lrc")));
    assert.ok(fs.existsSync(path.join(musicDir, rel)), "origen intacto");
  });

  it("legacy sin índice reutiliza mismo artista+título y duración compatible", async () => {
    const { musicDir } = makeLibrary();
    writeSource(musicDir);
    const found = await findReusable(makeTrack(), {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      probeFile: probeOk,
    });
    assert.equal(found.via, "legacy");
  });

  it("legacy con remix en el título pedido NO reutiliza (caso El Clavo)", async () => {
    const { musicDir } = makeLibrary();
    writeSource(musicDir, "Todo", "Prince Royce - El Clavo - Remix");
    const track = makeTrack({
      name: "El Clavo - Remix",
      artists: ["Prince Royce"],
      artist: "Prince Royce",
      song_id: "otro",
    });
    assert.equal(hasVersionMarker(track), true);
    const found = await findReusable(track, {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      probeFile: probeOk,
    });
    assert.equal(found.source, null);
    assert.equal(found.reason, "version-marker");
  });

  it("duración incompatible no reutiliza", async () => {
    const { musicDir } = makeLibrary();
    writeSource(musicDir);
    const found = await findReusable(makeTrack(), {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      probeFile: async () => ({
        duration: 260,
        bitrateKbps: 140,
        tags: { title: "Mis Ojos Lloran Por Ti", artist: "Big Boy" },
      }),
    });
    assert.equal(found.source, null);
  });

  it("candidatos legacy con huellas distintas: ambiguo, no reutiliza", async () => {
    const { musicDir } = makeLibrary();
    writeSource(musicDir, "Todo");
    writeSource(musicDir, "Comunes");
    const prints = {
      Todo: Array(100).fill(0),
      Comunes: Array(100).fill(0xffffffff),
    };
    const found = await findReusable(makeTrack(), {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      probeFile: probeOk,
      fingerprintFileFn: async (file) => ({
        skipped: false,
        duration: 200,
        fingerprint: file.includes("Todo") ? prints.Todo : prints.Comunes,
      }),
    });
    assert.equal(found.source, null);
    assert.equal(found.reason, "ambiguous");
  });

  it("candidatos legacy misma huella ≥90: reutiliza el de mejor bitrate/letra", async () => {
    const { musicDir } = makeLibrary();
    writeSource(musicDir, "Todo");
    writeSource(musicDir, "Comunes");
    const found = await findReusable(makeTrack(), {
      libraryDir: musicDir,
      targetDir: path.join(musicDir, "In"),
      probeFile: async (file) => ({
        ...(await probeOk(file)),
        bitrateKbps: file.includes("Comunes") ? 160 : 128,
      }),
      fingerprintFileFn: async () => ({
        skipped: false,
        duration: 200,
        fingerprint: Array(100).fill(12345),
      }),
    });
    assert.equal(found.via, "legacy");
    assert.ok(found.source.startsWith("Comunes"));
  });

  it("destino existente no se sobrescribe", async () => {
    const { musicDir } = makeLibrary();
    const rel = writeSource(musicDir);
    const targetDir = path.join(musicDir, "In");
    fs.mkdirSync(targetDir, { recursive: true });
    const dest = path.join(
      targetDir,
      "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti.opus",
    );
    fs.writeFileSync(dest, "original-destino");
    const copied = await copyReusable(
      makeTrack(),
      { source: rel, via: "legacy", probe: { duration: 200, tags: {} } },
      { libraryDir: musicDir, targetDir },
    );
    assert.equal(copied, null);
    assert.equal(fs.readFileSync(dest, "utf8"), "original-destino");
  });
});

const makeRun = ({ reuseLocal = true, copyFileFn = null } = {}) => {
  const { dir, musicDir, logDir } = makeLibrary();
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: musicDir, log: logDir },
      library: { reuse_local: reuseLocal },
      spotify: {
        use_spotdl_download: false,
        sync_metadata: false,
        enrich_metadata_deezer: false,
        proxy: { enabled: false },
      },
      deezer: { enabled: false },
    }),
  );
  const downloads = [];
  const deps = {
    metadata: { fetch: async () => [makeTrack()] },
    downloader: {
      download: async () => {
        throw new Error("spotdl no debe llamarse");
      },
    },
    fallback: {
      searchAndDownload: async (fullName, destination) => {
        downloads.push(fullName);
        const file = path.join(destination, `${fullName}.opus`);
        fs.writeFileSync(file, "descargado");
        return { file, authority: 2, cover: null };
      },
      probeUrl: async () => null,
      retagAudio: () => ({}),
    },
    lyricsFetcher: {
      saveLrc: async (artist, title, destination, base) => {
        const lrcPath = path.join(destination, `${base}.lrc`);
        if (!fs.existsSync(lrcPath))
          fs.writeFileSync(lrcPath, "[00:00.00] a\n[00:01.00] b\n");
        return { provider: "lrclib", path: lrcPath };
      },
    },
    probeFile: probeOk,
    skipDependencyChecks: true,
    ...(copyFileFn ? { copyFileFn } : {}),
  };
  return { dir, musicDir, logDir, config: new Config({ configPath }), deps, downloads };
};

describe("run(): reutilización local", () => {
  it("reutiliza desde otra carpeta sin descargar y cuenta aparte en el reporte", async () => {
    const { musicDir, logDir, config, deps, downloads } = makeRun();
    writeSource(musicDir);
    const { exitCode } = await run([PLAYLIST], { config, deps });
    assert.equal(exitCode, 0);
    assert.deepEqual(downloads, []);
    assert.ok(
      fs.existsSync(
        path.join(musicDir, "In", "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti.opus"),
      ),
    );
    const report = JSON.parse(
      fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"),
    );
    assert.equal(report.summary.reused, 1);
    assert.equal(report.summary.reusedTracks[0].source.startsWith("Todo"), true);
    const index = JSON.parse(
      fs.readFileSync(path.join(logDir, "identity-index.json"), "utf8"),
    );
    assert.ok(index.entries["song::song-bigboy"]);
  });

  it("interruptor apagado (gate servidor) no reutiliza y descarga en su carpeta", async () => {
    const { musicDir, logDir, config, deps, downloads } = makeRun({
      reuseLocal: false,
    });
    writeSource(musicDir);
    const { exitCode } = await run([PLAYLIST], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(downloads.length, 1);
    assert.ok(
      fs.existsSync(
        path.join(musicDir, "In", "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti.opus"),
      ),
    );
    assert.equal(fs.existsSync(path.join(logDir, "identity-index.json")), false);
  });

  it("copia fallida cae a descarga normal sin romper la corrida", async () => {
    const { musicDir, config, deps, downloads } = makeRun({
      copyFileFn: () => {
        throw new Error("disco lleno simulado");
      },
    });
    writeSource(musicDir);
    const { exitCode } = await run([PLAYLIST], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(downloads.length, 1);
  });

  it("tras descargar se registra song_id en el índice", async () => {
    const { logDir, config, deps, downloads } = makeRun();
    const { exitCode } = await run([PLAYLIST], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(downloads.length, 1);
    const index = JSON.parse(
      fs.readFileSync(path.join(logDir, "identity-index.json"), "utf8"),
    );
    const entry = index.entries["song::song-bigboy"].value;
    assert.ok(entry.file.startsWith("In"));
    assert.equal(entry.duration, 200);
  });
});
