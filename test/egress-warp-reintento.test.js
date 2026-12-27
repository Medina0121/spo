// Regresión 2026-12-25 16:29 CST (318272a): WARP configurado pero
// el pool eligió direct, direct dio bot-check (nextAttempt 23:01Z),
// Animals no intentó WARP y el job dijo "todas limitadas", terminó
// failed 5/7 en vez de waiting_window, con log de concurrencia 2.
// Causa raíz: #configureEgress reconfiguraba el pool con el
// proxyUrl de la salida activa; direct trae "" y WARP desaparecía.
// Además nextAttemptAt/egressId se tiraban entre searchFallback,
// last-run.json, operationRunner y runner.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import YtDlpFallback from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import AppError from "../src/errors/AppError.js";
import { createYoutubeEgressManager } from "../src/utils/youtubeEgress.js";
import { createJobStore } from "../server/lib/jobStore.js";
import { createRunner } from "../server/lib/runner.js";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const botError = () => {
  const err = new AppError(
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot.",
    "PROCESS_EXIT_ERROR",
  );
  err.stderr = err.message;
  return err;
};
const poStub = {
  configure: () => {},
  status: async () => ({
    available: false,
    enabled: false,
    stateKey: "off",
    reasonCode: "PO_OFF",
    extractorArgs: [],
  }),
};
const configWith = (proxyUrl) => ({
  get: (key, fallback) => {
    const map = {
      "youtube.proxy_url": proxyUrl,
      "youtube.egress_min_interval_ms": 0,
      "youtube.egress_budget_per_hour": 60,
      "youtube.egress_state_path": "",
      "paths.log": "",
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      "spotify.bot_check_cooldown_ms": 30 * 60_000,
      spotify: { yt_dlp_args: "", force_ipv4: true, cookies_cache_ttl_ms: 0, format: "opus" },
    };
    return key in map ? map[key] : fallback;
  },
});
const fakeDiskCache = () => ({ get: () => undefined, set: () => {}, delete: () => {} });
const listen = async () => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, proxyUrl: `socks5h://127.0.0.1:${server.address().port}` };
};
const meta = { artist: "Martin Garrix", title: "Animals", duration: 304 };

describe("egress WARP tras bot-check direct (mismo job)", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  it("direct bot-check -> intenta WARP sana en la misma pista/job", async () => {
    const { server, proxyUrl } = await listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-egress-"));
    origRun = Process.prototype.run;
    let searches = 0;
    Process.prototype.run = async (opts) => {
      if (opts.timeoutMs === 60_000) {
        searches++;
        // Music + ytsearch por direct: bot-check. La 3ª búsqueda
        // solo puede ser el reintento por WARP.
        if (searches <= 2) throw botError();
        return {
          code: 0,
          stdout: "abc123|||Animals|||304|||Martin Garrix - Topic|||129|||opus\n",
          stderr: "",
        };
      }
      throw new Error("descarga simulada");
    };
    try {
      const egressManager = createYoutubeEgressManager({ minIntervalMs: 0 });
      const fb = new YtDlpFallback({
        config: configWith(proxyUrl),
        logger: silent,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
        poTokenProvider: poStub,
        egressManager,
      });
      await assert.rejects(
        fb.searchAndDownload("Martin Garrix - Animals", dir, meta),
        /descarga simulada|yt-dlp/,
      );
      assert.equal(searches, 3);
      const egresses = fb.botCheckStatus().egresses;
      assert.deepEqual(egresses.map((e) => e.id), ["direct", "warp"]);
      assert.equal(egresses.find((e) => e.id === "direct").state, "limited");
      assert.ok(egresses.find((e) => e.id === "warp").attempts >= 1);
      assert.equal(fb.youtubeConcurrency(), 1);
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ambas limitadas -> error tipado con nextAttemptAt/egressId, sin decirlo antes de intentar WARP", async () => {
    const { server, proxyUrl } = await listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-egress-"));
    origRun = Process.prototype.run;
    let searches = 0;
    Process.prototype.run = async (opts) => {
      if (opts.timeoutMs === 60_000) searches++;
      throw botError();
    };
    try {
      const fb = new YtDlpFallback({
        config: configWith(proxyUrl),
        logger: silent,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
        poTokenProvider: poStub,
        egressManager: createYoutubeEgressManager({ minIntervalMs: 0 }),
      });
      const err = await fb
        .searchAndDownload("Martin Garrix - Animals", dir, meta)
        .then(() => null, (e) => e);
      // Music + ytsearch direct + ytsearch WARP: WARP sí se intentó.
      assert.equal(searches, 3);
      assert.equal(err.code, "YOUTUBE_EGRESS_LIMITED");
      assert.equal(err.egressId, "warp");
      assert.ok(Date.parse(err.nextAttemptAt) > Date.now());
      assert.ok(err.retryAfterSec > 0);
      assert.deepEqual(
        err.egresses.map((e) => [e.id, e.state]),
        [["direct", "limited"], ["warp", "limited"]],
      );
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("job egress-limited: waiting_window persistente y reanuda", () => {
  it("ambas salidas limitadas -> waiting (no failed), sobrevive reinicio y reanuda solo", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-wait-"));
    const jobStore = createJobStore(dataDir);
    const nextAttemptAt = new Date(Date.now() + 900).toISOString();
    let engineCalls = 0;
    const engine = async ({ jobDir }) => {
      engineCalls++;
      if (engineCalls === 1) {
        // Como el motor real: last-run.json con la pista egress-limited.
        fs.writeFileSync(
          path.join(jobDir, "last-run.json"),
          JSON.stringify({
            missingTracks: [{
              song_id: "song-animals",
              name: "Animals",
              artists: ["Martin Garrix"],
              reason: "YouTube está limitando las salidas disponibles.",
              reasonCode: "YOUTUBE_EGRESS_LIMITED",
              retryAfterSec: 1,
              nextAttemptAt,
              egressId: "warp",
            }],
            youtubeBotCheck: {
              reasonCode: "YOUTUBE_EGRESS_LIMITED",
              tracks: 1,
              retryAfterSec: 1,
              nextAttemptAt,
              egressId: "warp",
              egresses: [
                { id: "direct", kind: "direct", state: "limited", nextAttemptAt },
                { id: "warp", kind: "warp", state: "limited", nextAttemptAt },
              ],
            },
          }),
        );
        return { exitCode: 1 };
      }
      const folder = path.join(jobDir, "Prueba");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "Martin Garrix - Animals.opus"), "audio");
      fs.writeFileSync(path.join(jobDir, "last-run.json"), JSON.stringify({ missingTracks: [] }));
      return { exitCode: 0 };
    };
    const runner = createRunner({
      jobStore,
      engine,
      operationDeps: {
        fetchMetadata: async () => [{
          song_id: "song-animals",
          name: "Animals",
          artists: ["Martin Garrix"],
          artist: "Martin Garrix",
          duration: 304,
          list_name: "Prueba",
        }],
        fetchLyrics: async () => ({ provider: null, path: null }),
      },
    });
    try {
      const job = jobStore.create("https://open.spotify.com/playlist/x", {
        apiVersion: 2,
        clientOperationId: "op-egress",
        operation: { kind: "repair" },
      });
      jobStore.attachRequest(job.id, {
        kind: "repair",
        knownTracks: [{ songId: "song-animals", state: "missing" }],
        actions: [{ songId: "song-animals", type: "download-missing" }],
      });
      runner.enqueue(job.id);

      const waitFor = async (status, timeoutMs = 8000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const current = jobStore.get(job.id);
          if (current.status === status) return current;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return jobStore.get(job.id);
      };

      const waiting = await waitFor("waiting_window");
      assert.equal(waiting.status, "waiting_window");
      assert.notEqual(waiting.status, "failed");
      assert.equal(waiting.errorCode, "YOUTUBE_EGRESS_LIMITED");
      assert.equal(waiting.egressId, "warp");
      assert.ok(Date.parse(waiting.nextAttemptAt) > Date.now() - 1000);
      assert.equal(waiting.attempt, 1);

      // Persistente: un store nuevo (reinicio) lo ve waiting y con
      // el resume mínimo para reanudar sin el manifiesto completo.
      const reopened = createJobStore(dataDir);
      assert.equal(reopened.get(job.id).status, "waiting_window");
      assert.equal(reopened.get(job.id).egressId, "warp");
      assert.deepEqual(reopened.peekRequest(job.id).actions, [
        { songId: "song-animals", type: "download-missing" },
      ]);

      const done = await waitFor("done");
      assert.equal(done.status, "done");
      assert.equal(engineCalls, 2);
      assert.equal(done.nextAttemptAt, null);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("waiting_window con youtubeRetryable (orquestador paralelo, DESIGN §2.5)", () => {
  const metaTracks = [
    { song_id: "song-animals", name: "Animals", artists: ["Martin Garrix"], artist: "Martin Garrix", duration: 304, list_name: "Prueba" },
    { song_id: "song-lasmanos", name: "Las Manos Quietas - 85 Versión", artists: ["Carlos Pérez"], artist: "Carlos Pérez", duration: 222, list_name: "Prueba" },
  ];
  const waitFor = async (jobStore, id, status, timeoutMs = 8000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = jobStore.get(id);
      if (current.status === status) return current;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return jobStore.get(id);
  };
  const runJob = async ({ retryable }) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-wait-rt-"));
    const jobStore = createJobStore(dataDir);
    const nextAttemptAt = new Date(Date.now() + 900).toISOString();
    let engineCalls = 0;
    const engine = async ({ jobDir }) => {
      engineCalls++;
      if (engineCalls === 1) {
        // Como el motor con el orquestador: cada pista trae su
        // youtubeRetryable; el summary trae orchestrator.
        fs.writeFileSync(
          path.join(jobDir, "last-run.json"),
          JSON.stringify({
            summary: {
              orchestrator: { enabled: true, decisions: 2, tier2Tracks: 0 },
              youtubeRetryable: retryable ? 1 : 0,
            },
            perJob: [{ metadataTracks: metaTracks.map((t) => ({ name: t.name, artists: t.artists })) }],
            missingTracks: [
              { song_id: "song-animals", name: "Animals", artists: ["Martin Garrix"], reason: "YouTube está limitando las salidas disponibles.", reasonCode: "YOUTUBE_EGRESS_LIMITED", retryAfterSec: 1, nextAttemptAt, egressId: "warp", youtubeRetryable: retryable },
              { song_id: "song-lasmanos", name: "Las Manos Quietas - 85 Versión", artists: ["Carlos Pérez"], reason: "Sin coincidencia en Deezer.", reasonCode: "DEEZER_NO_MATCH", youtubeRetryable: false },
            ],
            youtubeBotCheck: {
              reasonCode: "YOUTUBE_EGRESS_LIMITED",
              tracks: 1,
              retryAfterSec: 1,
              nextAttemptAt,
              egressId: "warp",
            },
          }),
        );
        return { exitCode: 1 };
      }
      const folder = path.join(jobDir, "Prueba");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "Martin Garrix - Animals.opus"), "audio");
      fs.writeFileSync(path.join(folder, "Carlos Pérez - Las Manos Quietas - 85 Versión.mp3"), "audio");
      fs.writeFileSync(path.join(jobDir, "last-run.json"), JSON.stringify({ missingTracks: [] }));
      return { exitCode: 0 };
    };
    const runner = createRunner({
      jobStore,
      engine,
      operationDeps: {
        fetchMetadata: async () => metaTracks,
        fetchLyrics: async () => ({ provider: null, path: null }),
      },
    });
    const job = jobStore.create("https://open.spotify.com/playlist/x", {
      apiVersion: 2,
      clientOperationId: `op-retryable-${retryable}`,
      operation: { kind: "repair" },
    });
    jobStore.attachRequest(job.id, {
      kind: "repair",
      knownTracks: metaTracks.map((t) => ({ songId: t.song_id, state: "missing" })),
      actions: metaTracks.map((t) => ({ songId: t.song_id, type: "download-missing" })),
    });
    runner.enqueue(job.id);
    return { dataDir, jobStore, job, engineCalls: () => engineCalls, waitFor };
  };

  it("1 reintentable + 1 terminal → waiting_window (no failed)", async () => {
    const { dataDir, jobStore, job, waitFor } = await runJob({ retryable: true });
    try {
      const waiting = await waitFor(jobStore, job.id, "waiting_window");
      assert.equal(waiting.status, "waiting_window");
      assert.equal(waiting.errorCode, "YOUTUBE_EGRESS_LIMITED");
      assert.equal(waiting.egressId, "warp");
      assert.ok(Date.parse(waiting.nextAttemptAt) > Date.now() - 1000);
      const done = await waitFor(jobStore, job.id, "done");
      assert.equal(done.status, "done");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("0 reintentables (con código de egress en el summary) → failed, sin espera", async () => {
    const { dataDir, jobStore, job, waitFor } = await runJob({ retryable: false });
    try {
      const failed = await waitFor(jobStore, job.id, "failed");
      assert.equal(failed.status, "failed");
      assert.notEqual(failed.status, "waiting_window");
      assert.equal(failed.nextAttemptAt, null);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
