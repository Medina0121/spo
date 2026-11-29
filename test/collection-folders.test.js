// test/collection-folders.test.js
//
// Paso 3 (fase pública): subcarpeta dinámica por colección.
// - sanitizeCollectionName: caracteres ilegales, recorte, fallback.
// - listAudioFiles recursiva: rutas relativas a base.
// - run() con fakes: las pistas de una playlist caen en
//   <music>/Spotify/<Nombre>/ con su .lrc al lado; el track suelto
//   queda plano en base; dos playlists → dos carpetas.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sanitizeCollectionName,
  listAudioFiles,
} from "../src/utils/files.js";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";

describe("sanitizeCollectionName", () => {
  it("deja intacto un nombre normal", () => {
    assert.equal(sanitizeCollectionName("Comunes"), "Comunes");
  });

  it("quita caracteres ilegales en Windows", () => {
    assert.equal(sanitizeCollectionName("A/B: C*D"), "A_B_ C_D");
  });

  it("recorta a 100 caracteres", () => {
    const long = "x".repeat(150);
    assert.equal(sanitizeCollectionName(long).length, 100);
  });

  it("sin nombre usable → fallback", () => {
    assert.equal(sanitizeCollectionName(""), "Sin nombre");
    assert.equal(sanitizeCollectionName(null), "Sin nombre");
    assert.equal(sanitizeCollectionName("   "), "Sin nombre");
    assert.equal(sanitizeCollectionName("", "playlist-123"), "playlist-123");
  });

  it("quita puntos y espacios al final (también tras recortar)", () => {
    assert.equal(sanitizeCollectionName("Nombre. "), "Nombre");
  });
});

describe("listAudioFiles recursiva", () => {
  it("en plano devuelve basenames, como antes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-list-"));
    fs.writeFileSync(path.join(dir, "A - Uno.opus"), "");
    fs.writeFileSync(path.join(dir, "B - Dos.mp3"), "");
    fs.writeFileSync(path.join(dir, "nota.txt"), "");
    assert.deepEqual(listAudioFiles(dir), ["A - Uno.opus", "B - Dos.mp3"]);
  });

  it("baja a subcarpetas y devuelve rutas relativas", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-list-"));
    fs.mkdirSync(path.join(dir, "Comunes"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Comunes", "A - Uno.opus"), "");
    fs.writeFileSync(path.join(dir, "Plano.opus"), "");
    fs.writeFileSync(path.join(dir, "Comunes", "portada.jpg"), "");
    const found = listAudioFiles(dir);
    assert.ok(found.includes(path.join("Comunes", "A - Uno.opus")));
    assert.ok(found.includes("Plano.opus"));
    assert.equal(found.length, 2);
  });
});

describe("run(): subcarpeta por colección", () => {
  const PLAYLIST_A = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";
  const PLAYLIST_B = "https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H";
  const TRACK_URL = "https://open.spotify.com/track/abc123def456";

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
      list_url: PLAYLIST_A,
      list_position: 1,
      list_length: 1,
      artist_id: "artist1",
      album_type: "single",
    };
  }

  function makeJobDir({ useSpotdl = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-carpeta-"));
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
          use_spotdl_download: useSpotdl,
          sync_metadata: false,
          proxy: { enabled: false },
        },
        deezer: { enabled: false },
      }),
    );
    return { dir, musicDir, logDir, config: new Config({ configPath }) };
  }

  function fakeDeps({ tracksByUrl, spotdlDownloader = null, fallbackDownload = null }) {
    const metadata = {
      fetch: async (url) => tracksByUrl(url),
    };
    const downloader = {
      download: spotdlDownloader
        ? async (source, destination) => spotdlDownloader(source, destination)
        : async () => {
            throw new Error("spotdl download no debe llamarse con use_spotdl_download=false");
          },
    };
    const fallback = {
      // Sin mkdir: el orquestador debe crear la carpeta antes de llamar.
      searchAndDownload: async (fullName, destination) => {
        const name = fullName.split(" - ").slice(1).join(" - ") || fullName;
        const artist = fullName.split(" - ")[0];
        const file = path.join(destination, `${artist} - ${name}.opus`);
        fs.writeFileSync(file, "");
        return { file, authority: 2, cover: null };
      },
      probeUrl: async () => null,
      // Descarga por URL (urlFallbackPhase): escribe en base, el
      // orquestador la renombra y la mueve a la subcarpeta.
      download: fallbackDownload
        ? async (url, destination) => fallbackDownload(url, destination)
        : async () => {
            throw new Error("fallback.download no debe llamarse");
          },
      // embedLyricsInTags lo llama cuando hay letra; el fake no re-etiqueta.
      retagAudio: () => ({}),
    };
    const lyricsFetcher = {
      // Escribe un .lrc válido (3 líneas, crecientes) en el destino dado.
      saveLrc: async (artist, title, destination, base) => {
        const lrcPath = path.join(destination, `${base}.lrc`);
        fs.writeFileSync(
          lrcPath,
          "[00:00.00] linea uno\n[00:01.00] linea dos\n[00:02.00] linea tres\n",
        );
        return { provider: "lrclib", path: lrcPath };
      },
    };
    return {
      metadata,
      downloader,
      fallback,
      lyricsFetcher,
      skipDependencyChecks: true,
    };
  }

  it("playlist: audio y .lrc en <music>/Spotify/<Nombre>/, nada suelto en base", async () => {
    const { musicDir, logDir, config } = makeJobDir();
    const deps = fakeDeps({
      tracksByUrl: () => [makeTrack("Go Pato", "Pato Banton", "Comunes")],
    });
    const { exitCode } = await run([PLAYLIST_B], { config, deps });
    assert.equal(exitCode, 0);
    const folder = path.join(musicDir, "Comunes");
    assert.equal(
      fs.existsSync(path.join(folder, "Pato Banton - Go Pato.opus")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(folder, "Pato Banton - Go Pato.lrc")),
      true,
    );
    assert.deepEqual(
      fs.readdirSync(musicDir).filter((f) => f.endsWith(".opus")),
      [],
    );
    // El reporte registra la ruta relativa, no solo el basename.
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.equal(
      report.lyricsByFile[path.join("Comunes", "Pato Banton - Go Pato.opus")],
      "lrclib",
    );
    // Y el nombre de la colección viaja al reporte (antes quedaba en null).
    assert.equal(report.perJob[0].collectionName, "Comunes");
  });

  it("dos playlists en un run → dos carpetas, sin mezclar", async () => {
    const { musicDir, config } = makeJobDir();
    const deps = fakeDeps({
      tracksByUrl: (url) =>
        url.includes("59yYlQaqyjCwxtd87KdOWa")
          ? [makeTrack("Go Pato", "Pato Banton", "In")]
          : [makeTrack("Dakiti", "Bad Bunny", "Comunes")],
    });
    const { exitCode } = await run([PLAYLIST_A, PLAYLIST_B], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(musicDir, "In", "Pato Banton - Go Pato.opus")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(musicDir, "Comunes", "Bad Bunny - Dakiti.opus")),
      true,
    );
    assert.deepEqual(
      fs.readdirSync(musicDir).filter((f) => f.endsWith(".opus")),
      [],
    );
  });

  it("track suelto: plano en base, sin subcarpeta", async () => {
    const { musicDir, config } = makeJobDir();
    const deps = fakeDeps({
      tracksByUrl: () => [makeTrack("Go Pato", "Pato Banton", null)],
    });
    const { exitCode } = await run([TRACK_URL], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(musicDir, "Pato Banton - Go Pato.opus")),
      true,
    );
    assert.deepEqual(
      fs.readdirSync(musicDir).filter((f) => fs.statSync(path.join(musicDir, f)).isDirectory()),
      [],
    );
  });

  it("nombre con caracteres ilegales → carpeta sanitizada", async () => {
    const { musicDir, config } = makeJobDir();
    const deps = fakeDeps({
      tracksByUrl: () => [makeTrack("Go Pato", "Pato Banton", "A/B: C*D")],
    });
    const { exitCode } = await run([PLAYLIST_B], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(musicDir, "A_B_ C_D", "Pato Banton - Go Pato.opus")),
      true,
    );
  });

  it("spotdl download: también descarga en la subcarpeta", async () => {
    const { musicDir, config } = makeJobDir({ useSpotdl: true });
    const deps = fakeDeps({
      tracksByUrl: () => [makeTrack("Go Pato", "Pato Banton", "Comunes")],
      spotdlDownloader: async (source, destination) => {
        const file = path.join(destination, "Pato Banton - Go Pato.opus");
        fs.writeFileSync(file, "");
        return { stats: { downloaded: [file], skipped: [], failed: [] } };
      },
    });
    const { exitCode } = await run([PLAYLIST_B], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(musicDir, "Comunes", "Pato Banton - Go Pato.opus")),
      true,
    );
    assert.deepEqual(
      fs.readdirSync(musicDir).filter((f) => f.endsWith(".opus")),
      [],
    );
  });

  it("urlFallback: la URL fallida de spotdl se recupera y se mueve a la subcarpeta", async () => {
    const { musicDir, logDir, config } = makeJobDir({ useSpotdl: true });
    const deps = fakeDeps({
      tracksByUrl: () => [makeTrack("Go Pato", "Pato Banton", "Comunes")],
      // spotdl no descarga nada: la URL queda como fallida.
      spotdlDownloader: async () => ({
        stats: {
          downloaded: [],
          skipped: [],
          failed: [],
          failedUrls: ["https://www.youtube.com/watch?v=abc123xyz"],
        },
      }),
      // El fallback por URL descarga en base con el nombre del video;
      // el orquestador la renombra y la mueve a Comunes/.
      fallbackDownload: async (url, destination) => {
        const file = path.join(destination, "Pato Banton - Go Pato (Video).opus");
        fs.writeFileSync(file, "");
        return { file };
      },
    });
    const { exitCode } = await run([PLAYLIST_B], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(musicDir, "Comunes", "Pato Banton - Go Pato.opus")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(musicDir, "Comunes", "Pato Banton - Go Pato.lrc")),
      true,
    );
    assert.deepEqual(
      fs.readdirSync(musicDir).filter((f) => f.endsWith(".opus")),
      [],
    );
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.equal(
      report.lyricsByFile[path.join("Comunes", "Pato Banton - Go Pato.opus")],
      "lrclib",
    );
  });
});
