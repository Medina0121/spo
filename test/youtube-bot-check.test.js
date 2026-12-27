// test/youtube-bot-check.test.js
//
// Bot-check de YouTube: código estable YOUTUBE_BOT_CHECK por pista y
// operación, circuito por proceso/corrida que corta búsqueda
// Music/ytsearch, probe y descarga sin clientes alternos ni pool
// ampliado, y degradación explícita sin ffprobe/ffmpeg.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, {
  downloadWithCandidateFallback,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import AppError from "../src/errors/AppError.js";
import {
  YOUTUBE_BOT_CHECK,
  createYoutubeBotCheckCircuit,
} from "../src/utils/youtubeBotCheck.js";
import { probeMediaTools } from "../src/utils/mediaTools.js";
import { buildQualityReport, formatQualityReport } from "../src/report/qualityReport.js";
import { buildCapabilities } from "../server/lib/apiV2.js";
import { executeOperation } from "../server/lib/operationRunner.js";
import { buildJobReport } from "../server/lib/runner.js";
import { createApp } from "../server/app.js";

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
const stubConfig = () => ({
  get: (key, fallback) => {
    const map = {
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      "spotify.bot_check_cooldown_ms": 30 * 60_000,
      spotify: {
        yt_dlp_args: "",
        force_ipv4: true,
        cookies_cache_ttl_ms: 0,
        format: "opus",
      },
    };
    return key in map ? map[key] : fallback;
  },
});
const fakeDiskCache = () => ({
  get: () => undefined,
  set: () => {},
  delete: () => {},
});
const botError = () => {
  const err = new AppError(
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.",
    "PROCESS_EXIT_ERROR",
  );
  err.stderr = err.message;
  return err;
};
const meta = { artist: "Fidel Rueda", title: "Aunque Te Duela", duration: 199 };

describe("circuito bot-check", () => {
  it("abre una vez, no extiende con bloqueados y vence por TTL", () => {
    let now = 1_000_000;
    const circuit = createYoutubeBotCheckCircuit({
      cooldownMs: 30 * 60_000,
      now: () => now,
    });
    const typed = circuit.open("ytmusic-search");
    assert.equal(typed.code, YOUTUBE_BOT_CHECK);
    assert.equal(typed.reasonCode, YOUTUBE_BOT_CHECK);
    assert.equal(typed.retryAfterSec, 1800);
    assert.match(typed.message, /no eres un bot/);
    assert.match(typed.message, /30 min/);
    assert.doesNotMatch(typed.message, /cookies/i);

    now += 10 * 60_000;
    assert.throws(
      () => circuit.assertClosed("ytsearch"),
      (err) =>
        err.code === YOUTUBE_BOT_CHECK &&
        err.circuitBlocked === true &&
        err.retryAfterSec === 1200,
    );
    // Otro bot-check en vuelo no empuja el vencimiento.
    circuit.open("download");
    assert.equal(circuit.status().retryAfterSec, 1200);
    assert.equal(circuit.status().triggers, 2);
    assert.equal(circuit.status().blocked, 1);

    now += 20 * 60_000;
    assert.equal(circuit.isOpen(), false);
    assert.equal(circuit.assertClosed("ytsearch"), null);
  });

  it("downloadWithCandidateFallback no prueba otro candidato", async () => {
    const mk = (id, score) => ({
      candidate: {
        id,
        title: "Aunque Te Duela",
        uploader: "Fidel Rueda",
        duration: 199,
      },
      score,
    });
    let attempts = 0;
    await assert.rejects(
      downloadWithCandidateFallback([mk("a", 300), mk("b", 290)], meta, async () => {
        attempts++;
        throw botError();
      }),
      (err) => /not a bot/.test(err.message),
    );
    assert.equal(attempts, 1);
  });
});

describe("YtDlpFallback bot-check", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  it("Music bot-check hace fallback ytsearch acotado y solo entonces abre circuito", async () => {
    origRun = Process.prototype.run;
    let calls = 0;
    Process.prototype.run = async () => {
      calls++;
      throw botError();
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-"));
    try {
      const circuit = createYoutubeBotCheckCircuit({
        cooldownMs: 30 * 60_000,
      });
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
        botCheckCircuit: circuit,
      });
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta),
        (err) =>
          err.code === "YOUTUBE_EGRESS_LIMITED" &&
          err.reasonCode === "YOUTUBE_EGRESS_LIMITED" &&
          err.retryAfterSec > 0,
      );
      assert.equal(calls, 2); // Music + 1 ytsearch; el segundo bot-check abre circuito
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Otra", dir, {
          ...meta,
          title: "Otra",
        }),
        (err) => err.code === "YOUTUBE_EGRESS_LIMITED",
      );
      assert.equal(calls, 2);
      assert.equal(fb.botCheckReport().source, "ytsearch");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Music bot-check + ytsearch con PO rescata candidato y descarga", async () => {
    origRun = Process.prototype.run;
    const calls = [];
    Process.prototype.run = async (opts) => {
      calls.push(opts);
      const argv = this?.args ?? [];
      if (opts.timeoutMs === 60_000 && calls.length === 1) throw botError();
      if (opts.timeoutMs === 60_000) return { code: 0, stdout: "WC-BhOknFEQ|||Aunque Te Duela|||199|||Fidel Rueda - Topic|||129|||opus\n", stderr: "" };
      if (opts.timeoutMs === 25_000) return { code: 0, stdout: JSON.stringify({ id: "WC-BhOknFEQ", title: "Aunque Te Duela", duration: 199, uploader: "Fidel Rueda - Topic", formats: [{ vcodec: "none", acodec: "opus", abr: 129 }] }), stderr: "" };
      throw new Error("descarga simulada");
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-"));
    try {
      const circuit = createYoutubeBotCheckCircuit();
      const fb = new YtDlpFallback({ config: stubConfig(), logger: silentLogger, diskCache: fakeDiskCache(), pythonExecutable: "python3", botCheckCircuit: circuit, poTokenProvider: { configure: () => {}, status: async () => ({ available: true, enabled: true, url: "http://127.0.0.1:4416", providerVersion: "2.0.2", pluginVersion: "2.0.2", stateKey: "available:x", extractorArgs: ["--extractor-args", "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"] }) } });
      await assert.rejects(fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta), /descarga simulada|yt-dlp/);
      assert.equal(circuit.isOpen(), false);
      assert.ok(calls.length >= 3);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("candidato Topic en caché se usa antes de YouTube Music", async () => {
    origRun = Process.prototype.run;
    let searches = 0;
    Process.prototype.run = async (opts) => {
      if (opts.timeoutMs === 60_000) searches++;
      if (opts.timeoutMs === 25_000) return { code: 0, stdout: JSON.stringify({ id: "WC-BhOknFEQ", title: "Aunque Te Duela", duration: 199, uploader: "Fidel Rueda - Topic", formats: [{ vcodec: "none", acodec: "opus", abr: 129 }] }), stderr: "" };
      throw new Error("descarga simulada");
    };
    const candidate = { id: "WC-BhOknFEQ", title: "Aunque Te Duela", uploader: "Fidel Rueda - Topic", duration: 199, abr: 129, acodec: "opus" };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-"));
    try {
      const fb = new YtDlpFallback({ config: stubConfig(), logger: silentLogger, diskCache: { get: (k) => k.startsWith("search::") ? [candidate] : undefined, set: () => {}, delete: () => {} }, pythonExecutable: "python3", botCheckCircuit: createYoutubeBotCheckCircuit() });
      await assert.rejects(fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta), /descarga simulada|yt-dlp/);
      assert.equal(searches, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it("descarga bot-check: un intento, sin extractores alternos ni pool ampliado", async () => {
    origRun = Process.prototype.run;
    const calls = { search: 0, probe: 0, download: 0 };
    Process.prototype.run = async (opts) => {
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        return {
          code: 0,
          stdout:
            "WC-BhOknFEQ|||Aunque Te Duela|||199|||Fidel Rueda|||129|||opus\n",
          stderr: "",
        };
      }
      if (opts.timeoutMs === 25_000) {
        calls.probe++;
        return {
          code: 0,
          stdout: JSON.stringify({
            id: "WC-BhOknFEQ",
            title: "Aunque Te Duela",
            duration: 199,
            uploader: "Fidel Rueda",
            formats: [{ vcodec: "none", acodec: "opus", abr: 129 }],
          }),
          stderr: "",
        };
      }
      calls.download++;
      throw botError();
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-"));
    try {
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
        botCheckCircuit: createYoutubeBotCheckCircuit({
          cooldownMs: 30 * 60_000,
        }),
      });
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta),
        (err) => err.code === "YOUTUBE_EGRESS_LIMITED",
      );
      assert.deepEqual(calls, { search: 1, probe: 0, download: 1 });
      await assert.rejects(
        fb.download("https://www.youtube.com/watch?v=WC-BhOknFEQ", dir),
        (err) => err.code === "YOUTUBE_EGRESS_LIMITED",
      );
      assert.equal(calls.download, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("operación y reporte con bot-check", () => {
  it("executeOperation: reasonCode por pista/operación y quality sin ffprobe", async () => {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-op-"));
    const fresh = [
      {
        name: "Uno",
        artists: ["Artista"],
        artist: "Artista",
        album_name: "Disco",
        duration: 200,
        song_id: "S000000000000000000001",
        list_name: "Prueba",
        cover_url: null,
      },
      {
        name: "Animals",
        artists: ["Artista"],
        artist: "Artista",
        album_name: "Disco",
        duration: 210,
        song_id: "S000000000000000000002",
        list_name: "Prueba",
        cover_url: null,
      },
    ];
    try {
      const result = await executeOperation({
        job: {
          url: "https://open.spotify.com/playlist/PPPPPPPPPPPPPPPPPPPPPP",
          operation: { kind: "refresh" },
          _request: {
            kind: "refresh",
            knownTracks: [],
            actions: [],
            options: { lyrics: true, includePlainLyrics: true },
          },
        },
        jobDir,
        onProgress: () => {},
        signal: null,
        fetchMetadata: async () => fresh,
        fetchLyrics: async () => {
          throw new Error("no debe pedir letras");
        },
        engine: async ({ jobDir: dir }) => {
          fs.mkdirSync(path.join(dir, "Prueba"), { recursive: true });
          fs.writeFileSync(path.join(dir, "Prueba", "Artista - Uno.opus"), "x");
          fs.writeFileSync(
            path.join(dir, "last-run.json"),
            JSON.stringify({
              missingTracks: [
                {
                  song_id: fresh[1].song_id,
                  name: "Animals",
                  artists: ["Artista"],
                  reason:
                    "YouTube pidió confirmar que no eres un bot. Espera unos 30 min y reintenta solo las pistas faltantes.",
                  reasonCode: YOUTUBE_BOT_CHECK,
                  retryAfterSec: 1800,
                },
              ],
              youtubeBotCheck: {
                reasonCode: YOUTUBE_BOT_CHECK,
                tracks: 1,
                retryAfterSec: 1800,
              },
              mediaTools: {
                ffmpegAvailable: true,
                ffprobeAvailable: false,
                degraded: ["ffprobe"],
                warnings: ["ffprobe no disponible"],
                installHint: "sudo apt install ffmpeg",
              },
            }),
          );
          fs.writeFileSync(
            path.join(dir, "quality-report.json"),
            JSON.stringify({
              ffprobeAvailable: false,
              mediaTools: {
                ffmpegAvailable: true,
                ffprobeAvailable: false,
                degraded: ["ffprobe"],
              },
              run: {
                details: [
                  {
                    file: "Prueba/Artista - Uno.opus",
                    codec: null,
                    bitrateKbps: null,
                    duration: null,
                  },
                ],
              },
            }),
          );
          return { exitCode: 1 };
        },
      });
      const failed = result.tracks.find((t) => t.title === "Animals");
      assert.equal(failed.status, "failed");
      assert.equal(failed.reasonCode, YOUTUBE_BOT_CHECK);
      assert.equal(failed.retryAfterSec, 1800);
      assert.equal(result.operation.reasonCode, "YOUTUBE_EGRESS_LIMITED");
      assert.equal(result.operation.youtubeBotCheck.tracks, 1);
      assert.equal(result.summary.youtubeBotCheck.retryAfterSec, 1800);
      const ok = result.tracks.find((t) => t.title === "Uno");
      assert.equal(ok.quality.ffprobeAvailable, false);
      assert.equal(ok.quality.reasonCode, "FFPROBE_UNAVAILABLE");
      assert.equal(ok.quality.bitrateKbps, null);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  });

  it("buildJobReport clásico conserva código y error de operación", () => {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-bot-report-"));
    try {
      fs.writeFileSync(
        path.join(jobDir, "last-run.json"),
        JSON.stringify({
          lyricsByFile: {},
          errorCode: YOUTUBE_BOT_CHECK,
          errorDetail: "1 pista por bot-check",
          youtubeBotCheck: {
            reasonCode: YOUTUBE_BOT_CHECK,
            tracks: 1,
            retryAfterSec: 1800,
          },
          missingTracks: [
            {
              song_id: "S1",
              name: "Animals",
              artists: ["Artista"],
              reason: "YouTube pidió confirmar que no eres un bot.",
              reasonCode: YOUTUBE_BOT_CHECK,
              retryAfterSec: 1800,
            },
          ],
          perJob: [
            {
              collectionName: "Prueba",
              source: "https://open.spotify.com/playlist/x",
              metadataTracks: [
                { name: "Animals", artists: ["Artista"], cover_url: null },
              ],
            },
          ],
        }),
      );
      const report = buildJobReport(jobDir, []);
      assert.equal(report.tracks[0].reasonCode, YOUTUBE_BOT_CHECK);
      assert.equal(report.tracks[0].retryAfterSec, 1800);
      assert.equal(report.errorCode, YOUTUBE_BOT_CHECK);
      assert.equal(report.summary.youtubeBotCheck.tracks, 1);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  });
});

describe("ffmpeg/ffprobe y capabilities", () => {
  it("probeMediaTools degrada con hint si faltan binarios", () => {
    const missing = probeMediaTools({
      spawnSyncFn: () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
      }),
    });
    assert.equal(missing.ffmpegAvailable, false);
    assert.equal(missing.ffprobeAvailable, false);
    assert.deepEqual(missing.degraded, ["ffmpeg", "ffprobe"]);
    assert.match(missing.installHint, /apt install ffmpeg/);
    assert.match(missing.warnings.join(" "), /sin verificación|no se verifican/);

    const present = probeMediaTools({
      spawnSyncFn: (name) => ({
        status: 0,
        stdout: `${name} version 7.1\n`,
        stderr: "",
      }),
    });
    assert.equal(present.ffprobeAvailable, true);
    assert.equal(present.ffprobe.version, "ffprobe version 7.1");
    assert.deepEqual(present.degraded, []);
  });

  it("quality report sin archivos no finge ffprobe y marca fallidas", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-quality-"));
    try {
      const report = await buildQualityReport({
        musicDir: dir,
        runFiles: [],
        libraryFiles: [],
        mediaTools: {
          ffmpegAvailable: true,
          ffprobeAvailable: false,
          degraded: ["ffprobe"],
          warnings: [],
          installHint: "sudo apt install ffmpeg",
        },
        failed: [
          {
            name: "Artista - Animals",
            reason: "bot-check",
            reasonCode: YOUTUBE_BOT_CHECK,
            retryAfterSec: 1800,
          },
        ],
      });
      assert.equal(report.ffprobeAvailable, false);
      assert.equal(report.run.failed[0].reasonCode, YOUTUBE_BOT_CHECK);
      assert.match(formatQualityReport(report), /apt install ffmpeg/);
      assert.match(formatQualityReport(report), /\[YOUTUBE_BOT_CHECK\]/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("capabilities expone tools y circuito; endpoint lo sirve", async () => {
    const mediaTools = probeMediaTools({
      spawnSyncFn: (name) =>
        name === "ffmpeg"
          ? { status: 0, stdout: "ffmpeg version 7.1\n", stderr: "" }
          : {
              status: null,
              stdout: "",
              stderr: "",
              error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
            },
    });
    const caps = buildCapabilities({
      maxPlaylistTracks: 300,
      jobTimeoutMs: 1000,
      maxJobMb: 2048,
      minFreeDiskMb: 256,
      authConfigured: true,
      multiplePrincipals: false,
      mediaTools,
      youtubeBotCheck: {
        open: true,
        cooldownMs: 1800000,
        retryAfterSec: 900,
        retryAt: "2026-12-24T13:30:00.000Z",
      },
    });
    assert.equal(caps.features.youtubeBotCheck, true);
    assert.equal(caps.tools.ffprobeAvailable, false);
    assert.deepEqual(caps.tools.degraded, ["ffprobe"]);
    assert.equal(caps.youtube.botCheck.circuitOpen, true);
    assert.equal(caps.youtube.botCheck.retryAfterSec, 900);

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-caps-"));
    const { app } = createApp({
      dataDir,
      mediaToolsFn: () => mediaTools,
      botCheckStatusFn: () => ({
        open: false,
        cooldownMs: 1800000,
        retryAfterSec: 0,
        retryAt: null,
      }),
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const res = await fetch(
        `http://127.0.0.1:${server.address().port}/api/capabilities`,
      );
      const body = await res.json();
      assert.equal(res.status, 200);
      assert.equal(body.tools.ffmpegAvailable, true);
      assert.equal(body.tools.ffprobeAvailable, false);
      assert.equal(body.youtube.botCheck.reasonCode, "YOUTUBE_EGRESS_LIMITED"); assert.ok(body.youtube.egresses.length>=1);
    } finally {
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
