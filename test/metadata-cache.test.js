// test/metadata-cache.test.js
//
// Tests de Fase 7 (caché de metadatos):
// - Las listas de playlist/artist CAMBIAN: no usan disco-caché (bug
//   2026-11-28: playlist de 9 + 2 nuevas solo descargó las 9 viejas
//   porque el disco-caché devolvía la lista con TTL de 24 h).
// - Track y álbum son contenido estable y sí usan disco-caché.
// - El caché en RAM sigue para todos (mismo run).
// - --refresh (forceRefresh) salta ambos cachés.
// - run() con refreshMetadata:true llega a metadata.fetch como
//   { forceRefresh: true }.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const TRACK_URL = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
const PLAYLIST_URL = "https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H";
const ARTIST_URL = "https://open.spotify.com/artist/0aO8RrBnDRqj2n5B9cY7a3";
const ALBUM_URL = "https://open.spotify.com/album/1ABCDefGhIjKlMnOpQrStUv";

function makeTracks() {
  return [
    { name: "Go Pato", artists: ["Pato Banton"], duration: 275 },
    { name: "Blurred Lines", artists: ["Robin Thicke"], duration: 200 },
  ];
}

// processFactory falso: escribe el JSON de spotdl en el --save-file y
// cuenta las llamadas (cada llamada = un `spotdl save` real).
function makeFakeProcessFactory(tracks) {
  let calls = 0;
  return {
    calls: () => calls,
    create: (args) => {
      calls++;
      const saveIdx = args.indexOf("--save-file");
      const tmpFile = args[saveIdx + 1];
      return {
        run: async () => {
          fs.writeFileSync(tmpFile, JSON.stringify(tracks));
          return { code: 0, stdout: "", stderr: "" };
        },
      };
    },
  };
}

function makeFakeDiskCache() {
  const map = new Map();
  return {
    get: (k) => map.get(k),
    set: (k, v) => map.set(k, v),
    delete: (k) => map.delete(k),
    get size() {
      return map.size;
    },
  };
}

describe("SpotifyMetadata: disco-caché por tipo de recurso (Fase 7)", () => {
  it("track: segunda instancia usa disco-caché (spotdl no se vuelve a llamar)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    const tracks = await a.fetch(TRACK_URL);
    assert.equal(tracks.length, 2);
    assert.equal(factory.calls(), 1);
    assert.equal(diskCache.size, 1);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    const again = await b.fetch(TRACK_URL);
    assert.equal(again.length, 2);
    assert.equal(factory.calls(), 1);
  });

  it("playlist: segunda instancia usa disco-caché corta (30 min)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch(PLAYLIST_URL);
    assert.equal(factory.calls(), 1);
    assert.equal(diskCache.size, 1);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await b.fetch(PLAYLIST_URL);
    assert.equal(factory.calls(), 1);
  });

  it("artist: igual que playlist (disco-caché corta)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch(ARTIST_URL);
    assert.equal(factory.calls(), 1);
    assert.equal(diskCache.size, 1);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await b.fetch(ARTIST_URL);
    assert.equal(factory.calls(), 1);
  });

  it("álbum: sí usa disco-caché (como track)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch(ALBUM_URL);
    assert.equal(factory.calls(), 1);
    assert.equal(diskCache.size, 1);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await b.fetch(ALBUM_URL);
    assert.equal(factory.calls(), 1);
  });

  it("playlist en el mismo run sí usa RAM-caché (una sola llamada a spotdl)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch(PLAYLIST_URL);
    await a.fetch(PLAYLIST_URL);
    assert.equal(factory.calls(), 1);
  });

  it("forceRefresh en track: salta RAM y disco (spotdl se llama de nuevo)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch(TRACK_URL);
    assert.equal(factory.calls(), 1);
    await a.fetch(TRACK_URL, null, { forceRefresh: true });
    assert.equal(factory.calls(), 2);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await b.fetch(TRACK_URL, null, { forceRefresh: true });
    assert.equal(factory.calls(), 3);
  });

  it("URL no clasificable: comportamiento anterior (usa disco-caché)", async () => {
    const diskCache = makeFakeDiskCache();
    const factory = makeFakeProcessFactory(makeTracks());
    const a = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await a.fetch("not-a-url");
    assert.equal(factory.calls(), 1);
    const b = new SpotifyMetadata({ processFactory: factory, logger: silentLogger, diskCache, fetchFn: async () => ({ ok: false, text: async () => "" }), progressMs: 0 });
    await b.fetch("not-a-url");
    assert.equal(factory.calls(), 1);
  });
});

// ── Plomería de --refresh: run() -> downloadPhase -> fetch ──────────

function makeTrack(name, artist, duration = 200) {
  return {
    name,
    artists: [artist],
    artist,
    genres: ["", ""],
    disc_number: 1,
    disc_count: 1,
    album_name: `${name} (Single)`,
    album_artist: artist,
    duration,
    year: 2020,
    date: "2020-01-01",
    track_number: 1,
    tracks_count: 1,
    song_id: `id-${name.replace(/\W+/g, "-")}`,
    explicit: false,
    publisher: "",
    url: `https://open.spotify.com/track/${name.replace(/\W+/g, "")}`,
    isrc: "",
    cover_url: "",
    copyright_text: "",
    download_url: null,
    lyrics: null,
    popularity: 10,
    album_id: "album1",
    list_name: "In",
    list_url: PLAYLIST_URL,
    list_position: 1,
    list_length: 2,
    artist_id: "artist1",
    album_type: "single",
  };
}

function makeJobDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fase7-"));
  const musicDir = path.join(dir, "music");
  const logDir = path.join(dir, "logs");
  fs.mkdirSync(musicDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: musicDir, log: logDir },
      spotify: {
        use_spotdl_download: false,
        sync_metadata: false,
        proxy: { enabled: false },
      },
      deezer: { enabled: false },
    }),
  );
  return { dir, musicDir, logDir, config: new Config({ configPath }) };
}

function fakeDepsCapturing({ tracks }) {
  const seenOpts = [];
  const metadata = {
    fetch: async (url, signal, opts) => {
      seenOpts.push(opts ?? null);
      return tracks;
    },
  };
  const downloader = {
    download: async () => {
      throw new Error("spotdl download no debe llamarse con use_spotdl_download=false");
    },
  };
  const fallback = {
    searchAndDownload: async (fullName, destination) => {
      const name = fullName.split(" - ").slice(1).join(" - ") || fullName;
      const artist = fullName.split(" - ")[0];
      const file = path.join(destination, `${artist} - ${name}.opus`);
      fs.writeFileSync(file, "");
      return { file, authority: 2, cover: null };
    },
    probeUrl: async () => null,
    download: async () => {
      throw new Error("fallback.download no debe llamarse sin URLs fallidas");
    },
  };
  const lyricsFetcher = {
    saveLrc: async () => ({ provider: null, path: null }),
  };
  return {
    deps: { metadata, downloader, fallback, lyricsFetcher, skipDependencyChecks: true },
    seenOpts,
  };
}

describe("run() con refreshMetadata (Fase 7)", () => {
  it("refreshMetadata:true llega a metadata.fetch como { forceRefresh: true }", async () => {
    const { config } = makeJobDir();
    const tracks = [makeTrack("Go Pato", "Pato Banton")];
    const { deps, seenOpts } = fakeDepsCapturing({ tracks });
    const { exitCode } = await run([PLAYLIST_URL], { config, deps, refreshMetadata: true });
    assert.equal(exitCode, 0);
    assert.equal(seenOpts.length, 1);
    assert.deepEqual(seenOpts[0], { forceRefresh: true });
  });

  it("sin refreshMetadata, fetch recibe forceRefresh:false", async () => {
    const { config } = makeJobDir();
    const tracks = [makeTrack("Go Pato", "Pato Banton")];
    const { deps, seenOpts } = fakeDepsCapturing({ tracks });
    const { exitCode } = await run([PLAYLIST_URL], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(seenOpts.length, 1);
    assert.deepEqual(seenOpts[0], { forceRefresh: false });
  });
});
