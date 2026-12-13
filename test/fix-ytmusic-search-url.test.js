// Fix 2026-12-13: el esquema de busqueda Music inventado en PR #5
// no existe en yt-dlp (Unsupported url scheme incluso en 2026.12.12).
// La ruta real es la URL music.youtube.com/search?q=...#songs del
// extractor youtube:music:search_url, sin --flat-playlist para que
// duracion/canal/album/abr lleguen al scoring.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, {
  buildSearchArgs,
  buildYtMusicSearchUrl,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const stubConfig = () => ({
  get: (key, fallback) => {
    const map = {
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      spotify: { yt_dlp_args: "", force_ipv4: true, cookies_cache_ttl_ms: 0, format: "opus" },
    };
    return key in map ? map[key] : fallback;
  },
});

describe("busqueda YouTube Music por URL", () => {
  it("URL correcta con espacios y acentos urlencoded", () => {
    assert.equal(
      buildYtMusicSearchUrl("Bad Bunny Tití Me Preguntó"),
      "https://music.youtube.com/search?q=Bad%20Bunny%20Tit%C3%AD%20Me%20Pregunt%C3%B3#songs",
    );
    assert.equal(
      buildYtMusicSearchUrl("A & B ¿Qué?"),
      "https://music.youtube.com/search?q=A%20%26%20B%20%C2%BFQu%C3%A9%3F#songs",
    );
  });

  it("args Music: playlist-end, sin flat, con skip-download", () => {
    const args = buildSearchArgs("Tito El Bambino El Amor", 8, {
      source: "ytmusic",
    });
    assert.ok(args.includes("--playlist-end"));
    assert.equal(args[args.indexOf("--playlist-end") + 1], "8");
    assert.ok(args.includes("--skip-download"));
    assert.ok(!args.includes("--flat-playlist"));
    assert.equal(
      args.at(-1),
      "https://music.youtube.com/search?q=Tito%20El%20Bambino%20El%20Amor#songs",
    );
  });

  it("args ytsearch intactos: flat y esquema ytsearchN", () => {
    const args = buildSearchArgs("x", 8);
    assert.ok(args.includes("--flat-playlist"));
    assert.equal(args.at(-1), "ytsearch8:x");
  });

  it("ningun archivo de src/test emite el esquema inventado", () => {
    const forbidden = "ytm" + "search";
    const roots = ["src", "test", "server"];
    const walk = (dir) =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(path.join(dir, e.name))
          : /\.(js|json|md)$/.test(e.name)
            ? [path.join(dir, e.name)]
            : [],
      );
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const file of walk(root)) {
        assert.ok(
          !fs.readFileSync(file, "utf8").includes(forbidden),
          `${file} aun contiene el esquema inventado`,
        );
      }
    }
  });
});

describe("fallback si YouTube Music falla", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  it("Music cae -> sigue con ytsearch y encuentra candidato", async () => {
    origRun = Process.prototype.run;
    let searchCalls = 0;
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 60_000) {
        searchCalls++;
        if (searchCalls === 1) throw new Error("ERROR: music caido");
        return {
          code: 0,
          stdout:
            "abc123|||El Amor|||247|||Tito \"El Bambino\"|||138|||opus|||El Patrón (La Victoria)|||Tito \"El Bambino\"\n",
          stderr: "",
        };
      }
      throw new Error("descarga simulada fallida");
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ytmusic-"));
    try {
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: { get: () => undefined, set() {}, delete() {} },
        pythonExecutable: "python3",
      });
      await assert.rejects(
        fb.searchAndDownload("Tito El Bambino - El Amor", dir, {
          artist: 'Tito "El Bambino"',
          title: "El Amor",
          duration: 248,
          album: "El Patrón (La Victoria)",
        }),
        (err) => err.code === "YTDLP_NO_MATCH",
      );
      // 1a busqueda Music (falla) + al menos 1 ytsearch despues.
      assert.ok(searchCalls >= 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
