// test/lyrics-missing-cache.test.js
//
// [#FASE0-SIN-LETRA] Cache negativo de letras: vigente salta,
// vencido re-busca, no concluyente NO cachea, plana cachea, audio
// cambiado invalida, poda, TTL 0 deshabilita. Sin red (stubs).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import LyricsMissingCache, {
  audioFingerprint,
} from "../src/utils/LyricsMissingCache.js";
import LyricsFetcher from "../src/utils/LyricsFetcher.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const config = {
  get: (key, def) => {
    if (key === "spotify.lyrics_providers")
      return ["qqmusic", "lrclib", "netease"];
    if (key === "spotify.lyrics_circuit_breaker") return {};
    return def;
  },
};
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "spo-sinletra-"));

describe("LyricsMissingCache (store)", () => {
  it("vigente devuelve la entrada; persiste y recarga de disco", () => {
    const dir = tmpDir();
    try {
      let now = 1_000_000;
      const cache = new LyricsMissingCache({
        logDir: dir,
        logger,
        ttlMs: 30_000,
        now: () => now,
      });
      const fp = { size: 123, mtimeMs: 456 };
      assert.equal(cache.record("Guar/Tema.opus", "missing", fp), true);
      assert.equal(cache.get("Guar/Tema.opus", fp)?.result, "missing");
      cache.save();
      const reloaded = new LyricsMissingCache({
        logDir: dir,
        logger,
        ttlMs: 30_000,
        now: () => now,
      });
      assert.equal(reloaded.get("Guar/Tema.opus", fp)?.result, "missing");
      now += 30_001; // TTL vencido: re-buscar
      assert.equal(reloaded.get("Guar/Tema.opus", fp), null);
      assert.equal(reloaded.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("audio cambiado (huella distinta) invalida la entrada", () => {
    const dir = tmpDir();
    try {
      const cache = new LyricsMissingCache({ logDir: dir, logger, ttlMs: 60_000 });
      cache.record("A.opus", "plain", { size: 1, mtimeMs: 1 });
      assert.equal(cache.get("A.opus", { size: 2, mtimeMs: 1 }), null);
      assert.equal(cache.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("poda entradas con .lrc o sin audio (fuera del set vigente)", () => {
    const dir = tmpDir();
    try {
      const cache = new LyricsMissingCache({ logDir: dir, logger, ttlMs: 60_000 });
      cache.record("Sigue.opus", "missing", null);
      cache.record("YaTieneLrc.opus", "missing", null);
      cache.record("Borrada.opus", "plain", null);
      assert.equal(cache.pruneTo(new Set(["Sigue.opus"])), 2);
      assert.equal(cache.size, 1);
      assert.ok(cache.get("Sigue.opus"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("TTL 0 deshabilita: no guarda ni devuelve nada", () => {
    const dir = tmpDir();
    try {
      const cache = new LyricsMissingCache({ logDir: dir, logger, ttlMs: 0 });
      assert.equal(cache.enabled, false);
      assert.equal(cache.record("A.opus", "missing", null), false);
      assert.equal(cache.get("A.opus"), null);
      cache.save();
      assert.equal(fs.existsSync(path.join(dir, "lyrics-missing.json")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("audioFingerprint redondea mtimeMs", () => {
    assert.deepEqual(audioFingerprint({ size: 10, mtimeMs: 99.6 }), {
      size: 10,
      mtimeMs: 100,
    });
  });
});

describe("saveLrc: resultado concluyente (anti-falso-negativo)", () => {
  it("qq+lrclib sin resultado = concluyente, aunque netease falle", async () => {
    const dir = tmpDir();
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchLrc = async () => null;
      fetcher.fetchNetease = async () => {
        throw new Error("API code=50000005");
      };
      const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
        duration: 180,
      });
      assert.equal(res.provider, null);
      assert.equal(res.conclusive, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("error en un principal = NO concluyente (no cachear)", async () => {
    const dir = tmpDir();
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchLrc = async () => {
        throw new Error("HTTP 429");
      };
      fetcher.fetchNetease = async () => null;
      const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
        duration: 180,
      });
      assert.equal(res.provider, null);
      assert.equal(res.conclusive, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("solo letra plana con principales consultados = concluyente y plana", async () => {
    const dir = tmpDir();
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchLrc = async () => ({
        text: "letra sin timestamps\nsegunda linea",
        synced: false,
      });
      fetcher.fetchNetease = async () => null;
      const res = await fetcher.saveLrc("Alguien", "Tema", dir, "test", {
        duration: 180,
      });
      assert.equal(res.plain, true);
      assert.equal(res.conclusive, true);
      assert.ok(fs.existsSync(path.join(dir, "test.lyrics.txt")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("integración run(): no re-busca lo cacheado", () => {
  it("concluyente se cachea y la segunda corrida salta saveLrc", async () => {
    const { Config } = await import("../src/config.js");
    const { run } = await import("../src/orchestrator.js");
    const dir = tmpDir();
    try {
      const musicDir = path.join(dir, "music");
      const logDir = path.join(dir, "logs");
      fs.mkdirSync(musicDir, { recursive: true });
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(path.join(musicDir, "Dj X - Guaracha.opus"), "audio");
      const configPath = path.join(dir, "config.json");
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          paths: { music: musicDir, log: logDir },
          spotify: { use_spotdl_download: false, sync_metadata: false },
          deezer: { enabled: false },
        }),
      );
      const track = {
        name: "Guaracha",
        artists: ["Dj X"],
        artist: "Dj X",
        album_name: "Guaracha (Single)",
        album_artist: "Dj X",
        duration: 180,
        song_id: "id-guaracha",
        url: "https://open.spotify.com/track/guaracha",
        list_name: "",
        list_url: "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa",
        list_position: 1,
        list_length: 1,
      };
      let saveLrcCalls = 0;
      const deps = {
        metadata: { fetch: async () => [track] },
        downloader: { download: async () => { throw new Error("no debe llamarse"); } },
        fallback: {
          searchAndDownload: async () => { throw new Error("no debe llamarse"); },
          probeUrl: async () => null,
        },
        lyricsFetcher: {
          saveLrc: async () => {
            saveLrcCalls++;
            return { provider: null, path: null, plain: false, conclusive: true };
          },
        },
        skipDependencyChecks: true,
      };
      const url = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";
      const first = await run([url], { config: new Config({ configPath }), deps });
      assert.equal(first.exitCode, 0);
      assert.equal(saveLrcCalls, 1);
      const cacheFile = path.join(logDir, "lyrics-missing.json");
      assert.ok(fs.existsSync(cacheFile));
      const saved = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      assert.equal(saved.entries["Dj X - Guaracha.opus"]?.result, "missing");

      const second = await run([url], { config: new Config({ configPath }), deps });
      assert.equal(second.exitCode, 0);
      assert.equal(saveLrcCalls, 1, "la segunda corrida no re-busca");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
