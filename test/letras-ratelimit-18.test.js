// test/letras-ratelimit-18.test.js
//
// [#MEJORAS-18] El resumen distingue "sin letra" de "sin letra por
// rate-limit": cada pista sin letra se clasifica por motivo
// (rate-limited / not-found / unknown) y los conteos separados llegan
// al reporte de calidad, a last-run.json y al resumen del job
// (state.json/API). Sin red (stubs) salvo el run() de integración,
// que usa fakes como el resto de tests del orquestador.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import LyricsFetcher from "../src/utils/LyricsFetcher.js";
import {
  summarizeQuality,
  buildQualityReport,
  formatQualityReport,
} from "../src/report/qualityReport.js";
import { buildJobReport } from "../server/lib/runner.js";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const config = {
  get: (key, def) => {
    if (key === "spotify.lyrics_providers")
      return ["qqmusic", "lrclib", "netease"];
    if (key === "spotify.lyrics_circuit_breaker") return {};
    return def;
  },
};
const tmpDir = (prefix) =>
  fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe("saveLrc: clasifica el motivo de la falta de letra", () => {
  it("429 de lrclib tras reintentos = rate-limited, no concluyente", async () => {
    const dir = tmpDir("spo-lr18-");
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
      assert.equal(res.noLyricsReason, "rate-limited");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("principales sin resultado = not-found, concluyente", async () => {
    const dir = tmpDir("spo-lr18-");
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
      assert.equal(res.noLyricsReason, "not-found");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("error de red sin 429 = unknown, no se inventa el motivo", async () => {
    const dir = tmpDir("spo-lr18-");
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => {
        throw new Error("ENOTFOUND c.y.qq.com");
      };
      fetcher.fetchLrc = async () => null;
      fetcher.fetchNetease = async () => null;
      const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
        duration: 180,
      });
      assert.equal(res.provider, null);
      assert.equal(res.conclusive, false);
      assert.equal(res.noLyricsReason, "unknown");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("circuito abierto por 429 = rate-limited aunque ya no se intente", async () => {
    const dir = tmpDir("spo-lr18-");
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchLrc = async () => {
        throw new Error("HTTP 429");
      };
      fetcher.fetchNetease = async () => null;
      // 3 fallos duros seguidos abren el circuito de lrclib (umbral 3).
      for (let i = 0; i < 3; i++) {
        const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
          duration: 180,
        });
        assert.equal(res.noLyricsReason, "rate-limited");
      }
      // 4ª llamada: lrclib ni se intenta (circuito abierto) y el motivo
      // sigue siendo rate-limit, no "unknown".
      const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
        duration: 180,
      });
      assert.equal(res.provider, null);
      assert.equal(res.noLyricsReason, "rate-limited");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("circuito abierto por red (no 429) = unknown", async () => {
    const dir = tmpDir("spo-lr18-");
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchLrc = async () => {
        throw new Error("ENOTFOUND api.lrclib.net");
      };
      fetcher.fetchNetease = async () => null;
      for (let i = 0; i < 3; i++) {
        const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
          duration: 180,
        });
        assert.equal(res.noLyricsReason, "unknown");
      }
      const res = await fetcher.saveLrc("Dj X", "Guaracha", dir, "test", {
        duration: 180,
      });
      assert.equal(res.provider, null);
      assert.equal(res.noLyricsReason, "unknown");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("summarizeQuality / buildQualityReport: desglose de ausentes", () => {
  it("el desglose suma el total de ausentes; sin intento = desconocido", () => {
    const tracks = [
      { file: "A.opus", lyrics: "ausente" },
      { file: "B.opus", lyrics: "ausente" },
      { file: "C.opus", lyrics: "ausente" },
      { file: "D.opus", lyrics: "sincronizada" },
    ];
    const reasons = new Map([
      ["A.opus", "rate-limited"],
      ["B.opus", "not-found"],
    ]);
    const summary = summarizeQuality(tracks, reasons);
    assert.equal(summary.lyrics.ausente, 3);
    assert.equal(summary.lyrics.ausentePorRateLimit, 1);
    assert.equal(summary.lyrics.ausenteSinLetra, 1);
    // C no se intentó en esta corrida: desconocido, no inventado.
    assert.equal(summary.lyrics.ausenteMotivoDesconocido, 1);
  });

  it("sin mapa de motivos no hay desglose (forma anterior)", () => {
    const summary = summarizeQuality([
      { file: "A.opus", lyrics: "ausente" },
    ]);
    assert.equal(summary.lyrics.ausente, 1);
    assert.equal(summary.lyrics.ausentePorRateLimit, undefined);
    assert.equal(summary.lyrics.ausenteSinLetra, undefined);
    assert.equal(summary.lyrics.ausenteMotivoDesconocido, undefined);
  });

  it("buildQualityReport desglosa la corrida, no la biblioteca", async () => {
    const dir = tmpDir("spo-lr18-");
    try {
      fs.writeFileSync(path.join(dir, "A.opus"), "");
      fs.writeFileSync(path.join(dir, "B.opus"), "");
      fs.writeFileSync(path.join(dir, "B.lrc"), "[00:01.00] la\n");
      fs.writeFileSync(path.join(dir, "C.opus"), "");
      const report = await buildQualityReport({
        musicDir: dir,
        runFiles: ["A.opus", "B.opus", "C.opus"],
        libraryFiles: ["A.opus", "B.opus", "C.opus"],
        probeFile: async () => ({
          codec: "opus",
          bitrateKbps: 141,
          duration: 200,
        }),
        lyricsMissingReasons: new Map([["A.opus", "rate-limited"]]),
      });
      assert.equal(report.run.lyrics.ausente, 2);
      assert.equal(report.run.lyrics.ausentePorRateLimit, 1);
      assert.equal(report.run.lyrics.ausenteSinLetra, 0);
      assert.equal(report.run.lyrics.ausenteMotivoDesconocido, 1);
      assert.equal(
        report.library.lyrics.ausentePorRateLimit,
        undefined,
      );
      assert.match(
        formatQualityReport(report),
        /Sin letra: 1 por rate-limit · 0 sin letra en proveedores · 1 motivo desconocido/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildJobReport: el desglose llega al resumen del job", () => {
  const writeReport = (dir, summary) => {
    fs.writeFileSync(path.join(dir, "A - Uno.opus"), "x");
    fs.writeFileSync(
      path.join(dir, "last-run.json"),
      JSON.stringify({
        lyricsByFile: { "A - Uno.opus": "lrclib" },
        perJob: [{ metadataTracks: [{ name: "Uno", artists: ["A"] }] }],
        summary,
      }),
    );
  };
  const progress = [
    {
      title: "Uno",
      artists: ["A"],
      status: "ok",
      source: "official",
      lyrics: true,
      file: "A - Uno.opus",
      reason: null,
    },
  ];

  it("toma lyricsMissingByReason de last-run.json", () => {
    const dir = tmpDir("spo-lr18-");
    try {
      writeReport(dir, {
        lyricsMissingByReason: { rateLimited: 2, notFound: 5, unknown: 1 },
      });
      const { summary } = buildJobReport(dir, progress);
      assert.deepEqual(summary.lyricsMissingByReason, {
        rateLimited: 2,
        notFound: 5,
        unknown: 1,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("si falta el campo, lo deriva del desglose de calidad", () => {
    const dir = tmpDir("spo-lr18-");
    try {
      writeReport(dir, {
        quality: {
          run: {
            lyrics: {
              sincronizada: 1,
              plana: 0,
              ausente: 3,
              ausentePorRateLimit: 1,
              ausenteSinLetra: 2,
              ausenteMotivoDesconocido: 0,
            },
          },
        },
      });
      const { summary } = buildJobReport(dir, progress);
      assert.deepEqual(summary.lyricsMissingByReason, {
        rateLimited: 1,
        notFound: 2,
        unknown: 0,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sin reporte, el desglose es cero (no undefined)", () => {
    const dir = tmpDir("spo-lr18-");
    try {
      const { summary } = buildJobReport(dir, progress);
      assert.deepEqual(summary.lyricsMissingByReason, {
        rateLimited: 0,
        notFound: 0,
        unknown: 0,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("integración run(): el desglose cuadra de punta a punta", () => {
  const PLAYLIST = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";

  const makeTrack = (name, artist) => ({
    name,
    artists: [artist],
    artist,
    album_name: `${name} (Single)`,
    album_artist: artist,
    duration: 200,
    song_id: `id-${name.replace(/\W+/g, "-")}`,
    url: `https://open.spotify.com/track/${name.replace(/\W+/g, "")}`,
    list_name: "In",
    list_url: PLAYLIST,
    list_position: 1,
    list_length: 2,
  });

  it("1 por rate-limit + 1 sin letra: resumen, last-run y calidad cuadran", async () => {
    const dir = tmpDir("spo-lr18-");
    try {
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
      const tracks = [
        makeTrack("Tema Rate", "Artista Uno"),
        makeTrack("Tema Nada", "Artista Dos"),
      ];
      const deps = {
        metadata: { fetch: async () => tracks },
        downloader: {
          download: async () => {
            throw new Error("spotdl download no debe llamarse");
          },
        },
        fallback: {
          searchAndDownload: async (fullName, destination) => {
            const name =
              fullName.split(" - ").slice(1).join(" - ") || fullName;
            const artist = fullName.split(" - ")[0];
            const file = path.join(destination, `${artist} - ${name}.opus`);
            fs.writeFileSync(file, "");
            return { file, authority: 2, cover: null };
          },
          probeUrl: async () => null,
          download: async () => {
            throw new Error("fallback.download no debe llamarse");
          },
          retagAudio: () => ({}),
        },
        lyricsFetcher: {
          saveLrc: async (artist, title) => {
            if (title === "Tema Rate")
              return {
                provider: null,
                path: null,
                plain: false,
                conclusive: false,
                noLyricsReason: "rate-limited",
              };
            return {
              provider: null,
              path: null,
              plain: false,
              conclusive: true,
              noLyricsReason: "not-found",
            };
          },
        },
        probeFile: async () => ({
          codec: "opus",
          bitrateKbps: 141,
          duration: 200,
        }),
        skipDependencyChecks: true,
      };
      const { exitCode } = await run([PLAYLIST], {
        config: new Config({ configPath }),
        deps,
      });
      assert.equal(exitCode, 0);

      const lastRun = JSON.parse(
        fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"),
      );
      assert.deepEqual(lastRun.summary.lyricsMissingByReason, {
        rateLimited: 1,
        notFound: 1,
        unknown: 0,
      });

      const quality = JSON.parse(
        fs.readFileSync(path.join(logDir, "quality-report.json"), "utf8"),
      );
      assert.equal(quality.run.lyrics.ausente, 2);
      assert.equal(quality.run.lyrics.ausentePorRateLimit, 1);
      assert.equal(quality.run.lyrics.ausenteSinLetra, 1);
      assert.equal(quality.run.lyrics.ausenteMotivoDesconocido, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
