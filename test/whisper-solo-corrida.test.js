// Whisper acotado a la corrida: una corrida de relleno sin
// descargas quemó ~7 min en 2 pistas viejas con letra plana
// (Termux, 20 dic 2026). Default alcance "run": solo descargadas,
// recuperadas o reutilizadas en esta corrida. Biblioteca solo
// explícito (--whisper-library / --audit --fix-lyrics / config).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";
import { parseCliArgs } from "../src/audit/runAudit.js";

const PLAYLIST = "https://open.spotify.com/playlist/36UvgRyicH92BalV09N7jw";

const makeTrack = (n = 1) => ({
  name: `Cancion ${n}`,
  artists: ["Artista"],
  artist: "Artista",
  album_name: "Album",
  album_artist: "Artista",
  duration: 200,
  song_id: `song-${n}`,
  isrc: "",
  cover_url: "",
  list_name: "Cumbia",
});

const probeOk = async (file) => {
  const base = path.basename(file).replace(/\.[^.]+$/, "");
  const [artist, title] = base.split(" - ");
  return { duration: 201, bitrateKbps: 140, tags: { title, artist, isrc: null } };
};

const makeRun = ({ tracks = [makeTrack()], whisper = {}, withWhisperFn = true } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-whisper-scope-"));
  const musicDir = path.join(dir, "music");
  const logDir = path.join(dir, "logs");
  fs.mkdirSync(musicDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: musicDir, log: logDir },
      library: { reuse_local: true },
      spotify: {
        use_spotdl_download: false,
        sync_metadata: false,
        enrich_metadata_deezer: false,
        proxy: { enabled: false },
      },
      deezer: { enabled: false },
      whisper,
    }),
  );
  const downloads = [];
  const whisperCalls = [];
  const deps = {
    metadata: { fetch: async () => tracks },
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
      // Proveedor solo deja letra plana, como en la corrida real.
      saveLrc: async (artist, title, destination, base) => {
        const txtPath = path.join(destination, `${base}.lyrics.txt`);
        if (!fs.existsSync(txtPath)) fs.writeFileSync(txtPath, "linea uno\nlinea dos\n");
        return { provider: "lrclib", path: txtPath, plain: true, conclusive: true };
      },
    },
    probeFile: probeOk,
    skipDependencyChecks: true,
    ...(withWhisperFn
      ? {
          whisperGenerateFn: async ({ audioPath }) => {
            whisperCalls.push(audioPath);
            const lrcPath = audioPath.replace(/\.[^.]+$/, ".lrc");
            fs.writeFileSync(lrcPath, "[00:00.00] linea uno\n[by:spo-whisper]\n");
            return { generated: true, path: lrcPath, coverage: 0.9 };
          },
        }
      : {}),
  };
  const readReport = () =>
    JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
  return { dir, musicDir, logDir, config: new Config({ configPath }), deps, downloads, whisperCalls, readReport };
};

const writeExisting = (musicDir, folder = "Cumbia", n = 1) => {
  fs.mkdirSync(path.join(musicDir, folder), { recursive: true });
  const base = path.join(musicDir, folder, `Artista - Cancion ${n}`);
  fs.writeFileSync(`${base}.opus`, "audio-viejo");
  fs.writeFileSync(`${base}.lyrics.txt`, "linea uno\nlinea dos\n");
  return `${base}.opus`;
};

describe("Whisper alcance corrida", () => {
  it("existente intacta con letra plana NO entra en corrida normal", async () => {
    const h = makeRun();
    writeExisting(h.musicDir);
    const { exitCode } = await run([PLAYLIST], { config: h.config, deps: h.deps });
    assert.equal(exitCode, 0);
    assert.deepEqual(h.downloads, []);
    assert.deepEqual(h.whisperCalls, []);
    const w = h.readReport().summary.whisper;
    assert.equal(w.scope, "run");
    assert.equal(w.candidates, 0);
    assert.equal(w.skippedExisting, 1);
    assert.equal(w.attempted, 0);
  });

  it("descargada en esta corrida sí entra", async () => {
    const h = makeRun();
    const { exitCode } = await run([PLAYLIST], { config: h.config, deps: h.deps });
    assert.equal(exitCode, 0);
    assert.equal(h.downloads.length, 1);
    assert.equal(h.whisperCalls.length, 1);
    const w = h.readReport().summary.whisper;
    assert.equal(w.scope, "run");
    assert.equal(w.skippedExisting, 0);
    assert.equal(w.generated, 1);
  });

  it("reutilizada en esta corrida sí entra, sin descargar", async () => {
    const h = makeRun();
    writeExisting(h.musicDir, "Todo");
    const { exitCode } = await run([PLAYLIST], { config: h.config, deps: h.deps });
    assert.equal(exitCode, 0);
    assert.deepEqual(h.downloads, []);
    assert.equal(h.whisperCalls.length, 1);
    assert.ok(h.whisperCalls[0].includes(`${path.sep}Cumbia${path.sep}`));
    assert.equal(h.readReport().summary.whisper.generated, 1);
  });

  it("explícito biblioteca sí intenta la existente", async () => {
    const h = makeRun();
    writeExisting(h.musicDir);
    const { exitCode } = await run([PLAYLIST], {
      config: h.config,
      deps: h.deps,
      whisperScope: "library",
    });
    assert.equal(exitCode, 0);
    assert.equal(h.whisperCalls.length, 1);
    const w = h.readReport().summary.whisper;
    assert.equal(w.scope, "library");
    assert.equal(w.skippedExisting, 0);
    assert.equal(parseCliArgs(["--whisper-library", PLAYLIST]).whisperLibrary, true);
    assert.deepEqual(parseCliArgs(["--whisper-library", PLAYLIST]).unknownFlags, []);
  });

  it("tope max_tracks_per_run intacto con descargadas", async () => {
    const tracks = [1, 2, 3, 4].map((n) => makeTrack(n));
    const h = makeRun({ tracks });
    const { exitCode } = await run([PLAYLIST], { config: h.config, deps: h.deps });
    assert.equal(exitCode, 0);
    assert.equal(h.whisperCalls.length, 3);
    const w = h.readReport().summary.whisper;
    assert.equal(w.candidates, 4);
    assert.equal(w.skippedByLimit, 1);
  });

  it("sin binario/modelo degrada igual y no intenta", async () => {
    const h = makeRun({
      whisper: { binary: "/no-existe/whisper-cli", model: "/no-existe/modelo.bin" },
      withWhisperFn: false,
    });
    const { exitCode } = await run([PLAYLIST], { config: h.config, deps: h.deps });
    assert.equal(exitCode, 0);
    const w = h.readReport().summary.whisper;
    assert.equal(w.scope, "run");
    assert.equal(w.available, false);
    assert.equal(w.candidates, 1);
    assert.equal(w.attempted, 0);
  });
});
