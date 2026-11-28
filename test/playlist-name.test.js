// test/playlist-name.test.js
//
// Tests de la fase pública (paso 2): nombre real de la colección vía
// oEmbed de Spotify, sin auth. El fetch es inyectable: aquí es un stub,
// sin red. La regla es que nunca lanza: cualquier fallo → null.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";

const logger = { debug() {}, info() {} };

const PLAYLIST_URL = "https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H";

const okResponse = (title) => ({
  ok: true,
  json: async () => ({ title }),
});

function metadataWith(fetchFn) {
  return new SpotifyMetadata({ processFactory: {}, logger, fetchFn });
}

describe("SpotifyMetadata.fetchCollectionName", () => {
  it("200 con título: devuelve el título y pide el oEmbed de la URL", async () => {
    let requested = null;
    const meta = metadataWith(async (url) => {
      requested = url;
      return okResponse("Comunes");
    });
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), "Comunes");
    assert.equal(
      requested,
      `https://open.spotify.com/oembed?url=${encodeURIComponent(PLAYLIST_URL)}`,
    );
  });

  it("título con espacios alrededor: recortado", async () => {
    const meta = metadataWith(async () => okResponse("  Comunes  "));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), "Comunes");
  });

  it("HTTP != 200 → null, no lanza", async () => {
    const meta = metadataWith(async () => ({ ok: false, status: 404 }));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });

  it("200 sin título → null", async () => {
    const meta = metadataWith(async () => okResponse(undefined));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });

  it("título vacío o solo espacios → null", async () => {
    const meta = metadataWith(async () => okResponse("   "));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });

  it("título no-string → null", async () => {
    const meta = metadataWith(async () => okResponse(42));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });

  it("fetch lanza (sin red) → null, no lanza", async () => {
    const meta = metadataWith(async () => {
      throw new Error("fetch failed");
    });
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });

  it("JSON inválido → null, no lanza", async () => {
    const meta = metadataWith(async () => ({
      ok: true,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    }));
    assert.equal(await meta.fetchCollectionName(PLAYLIST_URL), null);
  });
});

// Cableado en el orquestador: el nombre llega a la fase de descarga.
// Fuente 1: list_name de las pistas; fuente 2: oEmbed (fetchCollectionName).
describe("run(): nombre de colección en downloadPhase", () => {
  const PLAYLIST = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";

  function makeTrack(name, artist, listName) {
    return {
      name,
      artists: [artist],
      artist,
      genres: ["", ""],
      disc_number: 1,
      disc_count: 1,
      album_name: `${name} (Single)`,
      album_artist: artist,
      duration: 200,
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
      list_name: listName ?? null,
      list_url: PLAYLIST,
      list_position: 1,
      list_length: 1,
      artist_id: "artist1",
      album_type: "single",
    };
  }

  function makeJobDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-nombre-"));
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
    return { musicDir, config: new Config({ configPath }) };
  }

  function fakeDeps({ musicDir, tracks, withOEmbed }) {
    const calls = { fetchCollectionName: 0 };
    const metadata = {
      fetch: async () => tracks,
    };
    if (withOEmbed) {
      metadata.fetchCollectionName = async () => {
        calls.fetchCollectionName++;
        return "Comunes";
      };
    }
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
    };
    const lyricsFetcher = {
      saveLrc: async () => ({ provider: null, path: null }),
    };
    return {
      deps: { metadata, downloader, fallback, lyricsFetcher, skipDependencyChecks: true },
      calls,
    };
  }

  it("list_name de las pistas: se loguea y NO se llama a oEmbed", async () => {
    const { config } = makeJobDir();
    const tracks = [makeTrack("Go Pato", "Pato Banton", "Comunes")];
    const { deps, calls } = fakeDeps({ tracks, withOEmbed: true });
    const events = [];
    const { exitCode } = await run([PLAYLIST], {
      config,
      deps,
      onProgress: (e) => events.push(e),
    });
    assert.equal(exitCode, 0);
    assert.equal(calls.fetchCollectionName, 0);
    assert.ok(
      events.some((e) => e.type === "line" && e.text.includes('Colección: "Comunes"')),
    );
  });

  it("sin list_name: cae a oEmbed y se loguea", async () => {
    const { config } = makeJobDir();
    const tracks = [makeTrack("Go Pato", "Pato Banton", null)];
    const { deps, calls } = fakeDeps({ tracks, withOEmbed: true });
    const events = [];
    const { exitCode } = await run([PLAYLIST], {
      config,
      deps,
      onProgress: (e) => events.push(e),
    });
    assert.equal(exitCode, 0);
    assert.equal(calls.fetchCollectionName, 1);
    assert.ok(
      events.some((e) => e.type === "line" && e.text.includes('Colección: "Comunes"')),
    );
  });

  it("sin list_name y sin oEmbed: no hay línea de colección pero el run sigue (exit 0)", async () => {
    const { config } = makeJobDir();
    const tracks = [makeTrack("Go Pato", "Pato Banton", null)];
    const { deps } = fakeDeps({ tracks, withOEmbed: false });
    const events = [];
    const { exitCode } = await run([PLAYLIST], {
      config,
      deps,
      onProgress: (e) => events.push(e),
    });
    assert.equal(exitCode, 0);
    assert.ok(!events.some((e) => e.type === "line" && e.text.includes("Colección:")));
  });
});
