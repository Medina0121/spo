// [#MEJORAS-4+16] Límites del job, hechos juntos.
//
// Ítem 4 — límite de tamaño (PLAYLIST_TOO_LARGE):
//   A) Preflight: conteo exacto <100 → 400 sin crear job (el embed
//      trunca a 100, así que con el default de 300 el camino A solo
//      dispara con un límite configurado por debajo de 100).
//   B) Runner: metadata "ok" con el conteo completo → el job se
//      aborta antes de descargar la primera pista.
//   Conteo no verificable (null) → fail open en ambos caminos.
// Ítem 16 — timeout global (JOB_TIMEOUT) y ETA honesta:
//   El deadline aborta el job y libera la cola; GET /api/jobs/:id
//   expone etaMs (o null sin progreso) y deadlineAt (o null si no
//   está corriendo). Los timeouts de los tests son cortos e
//   inyectables: nunca se esperan minutos reales.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "../src/config.js";
import { createApp } from "../server/app.js";
import {
  DEFAULT_MAX_PLAYLIST_TRACKS,
  DEFAULT_JOB_TIMEOUT_MS,
  MAX_JOB_TIMEOUT_MS,
  resolveMaxPlaylistTracks,
  resolveJobTimeoutMs,
  checkTrackCount,
  estimateEtaMs,
  deadlineAtIso,
} from "../server/lib/limits.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const TRACK_ID = "4uLU6hMCjMI75M1A2tKUQC";
const TRACK = `https://open.spotify.com/track/${TRACK_ID}`;

// --- server/lib/limits.js (puro) ---

describe("resolveMaxPlaylistTracks", () => {
  it("default 300 sin configurar", () => {
    assert.equal(resolveMaxPlaylistTracks({ repoConfig: {} }), 300);
    assert.equal(resolveMaxPlaylistTracks({}), 300);
    assert.equal(resolveMaxPlaylistTracks(), 300);
    assert.equal(DEFAULT_MAX_PLAYLIST_TRACKS, 300);
  });

  it("configurado: manda el valor (número o string numérico)", () => {
    assert.equal(resolveMaxPlaylistTracks({ repoConfig: { server: { max_playlist_tracks: 150 } } }), 150);
    assert.equal(resolveMaxPlaylistTracks({ repoConfig: { server: { max_playlist_tracks: "150" } } }), 150);
  });

  it("basura (0, negativo, texto): default", () => {
    for (const v of [0, -5, "abc", null, {}, []]) {
      assert.equal(
        resolveMaxPlaylistTracks({ repoConfig: { server: { max_playlist_tracks: v } } }),
        300,
        `valor ${JSON.stringify(v)} debe caer al default`,
      );
    }
  });
});

describe("resolveJobTimeoutMs", () => {
  it("default 360 min (6 h)", () => {
    assert.equal(resolveJobTimeoutMs({ repoConfig: {} }), 360 * 60_000);
    assert.equal(DEFAULT_JOB_TIMEOUT_MS, 360 * 60_000);
  });

  it("configurado: manda el valor", () => {
    assert.equal(resolveJobTimeoutMs({ repoConfig: { server: { job_timeout_ms: 60_000 } } }), 60_000);
  });

  it("basura: default; enorme: tope de 7 días", () => {
    assert.equal(resolveJobTimeoutMs({ repoConfig: { server: { job_timeout_ms: 0 } } }), DEFAULT_JOB_TIMEOUT_MS);
    assert.equal(resolveJobTimeoutMs({ repoConfig: { server: { job_timeout_ms: "abc" } } }), DEFAULT_JOB_TIMEOUT_MS);
    assert.equal(
      resolveJobTimeoutMs({ repoConfig: { server: { job_timeout_ms: 365 * 24 * 3600 * 1000 } } }),
      MAX_JOB_TIMEOUT_MS,
    );
  });
});

describe("checkTrackCount", () => {
  it("por debajo o igual al límite: ok", () => {
    assert.deepEqual(checkTrackCount(1, 300), { ok: true });
    assert.deepEqual(checkTrackCount(299, 300), { ok: true });
    assert.deepEqual(checkTrackCount(300, 300), { ok: true });
  });

  it("por encima: PLAYLIST_TOO_LARGE con el conteo y el límite en el detalle", () => {
    const check = checkTrackCount(301, 300);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_TOO_LARGE");
    assert.match(check.detail, /301/);
    assert.match(check.detail, /300/);
  });

  it("conteo no verificable (null): ok + unverified (fail open)", () => {
    assert.deepEqual(checkTrackCount(null, 300), { ok: true, unverified: true });
    assert.deepEqual(checkTrackCount(undefined, 300), { ok: true, unverified: true });
  });
});

describe("estimateEtaMs", () => {
  it("sin startedAt, sin progreso o sin total: null", () => {
    assert.equal(estimateEtaMs({ startedAt: null, done: 10, total: 52 }), null);
    assert.equal(estimateEtaMs({ startedAt: new Date().toISOString(), done: 0, total: 52 }), null);
    assert.equal(estimateEtaMs({ startedAt: new Date().toISOString(), done: 10, total: 0 }), null);
    assert.equal(estimateEtaMs({ startedAt: new Date().toISOString(), done: 10, total: null }), null);
  });

  it("progreso parcial: estima con la tasa real", () => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    // 10/52 en 60 s → quedan 42 pistas a 6 s/pista ≈ 252 s.
    assert.equal(estimateEtaMs({ startedAt, done: 10, total: 52 }), 252_000);
  });

  it("trabajo terminado (done >= total): null", () => {
    const startedAt = new Date(Date.now() - 60_000).toISOString();
    assert.equal(estimateEtaMs({ startedAt, done: 52, total: 52 }), null);
    assert.equal(estimateEtaMs({ startedAt, done: 60, total: 52 }), null);
  });
});

describe("deadlineAtIso", () => {
  it("startedAt + timeout en ISO", () => {
    const startedAt = "2026-12-18T10:00:00.000Z";
    assert.equal(
      deadlineAtIso({ startedAt, timeoutMs: 360 * 60_000 }),
      "2026-12-18T16:00:00.000Z",
    );
  });

  it("sin startedAt o sin timeout: null", () => {
    assert.equal(deadlineAtIso({ startedAt: null, timeoutMs: 1000 }), null);
    assert.equal(deadlineAtIso({ startedAt: "2026-12-18T10:00:00.000Z", timeoutMs: 0 }), null);
  });
});

// --- Config: las opciones viven en config.json ---

function tempConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-limites-cfg-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      ...overrides,
    }),
  );
  return { dir, configPath };
}

describe("Config: server.max_playlist_tracks y server.job_timeout_ms", () => {
  it("defaults: 300 pistas y 360 min", () => {
    const { configPath } = tempConfig();
    const config = new Config({ configPath });
    assert.equal(config.get("server.max_playlist_tracks"), 300);
    assert.equal(config.get("server.job_timeout_ms"), 360 * 60_000);
  });

  it("configurados: mandan los valores", () => {
    const { configPath } = tempConfig({
      server: { max_playlist_tracks: 150, job_timeout_ms: 120_000 },
    });
    const config = new Config({ configPath });
    assert.equal(config.get("server.max_playlist_tracks"), 150);
    assert.equal(config.get("server.job_timeout_ms"), 120_000);
  });

  it("inválidos (0, texto): INVALID_CONFIG", () => {
    const bad1 = tempConfig({ server: { max_playlist_tracks: 0 } });
    assert.throws(() => new Config({ configPath: bad1.configPath }), (err) => err.code === "INVALID_CONFIG");
    const bad2 = tempConfig({ server: { job_timeout_ms: "mucho" } });
    assert.throws(() => new Config({ configPath: bad2.configPath }), (err) => err.code === "INVALID_CONFIG");
  });
});

// --- Servidor: helpers ---

const embedHtml = ({ entity, trackIds = [] }) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> ${trackIds.map((t) => `spotify:track:${t}`).join(" ")} "accessToken":"tok-anon"`;

const playlistEntity = { type: "playlist", name: "Lista", title: "Lista" };
const trackEntity = { type: "track", title: "Suelta", artists: [{ name: "Alguien" }], duration: 200000 };

async function startTestServer({ engine, metadataFetchFn, maxPlaylistTracks, jobTimeoutMs } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-limites-test-"));
  const { app, jobStore, runner } = createApp({
    dataDir,
    engine: engine ?? (async () => ({ exitCode: 0 })),
    ...(metadataFetchFn ? { metadataFetchFn } : {}),
    ...(maxPlaylistTracks !== undefined ? { maxPlaylistTracks } : {}),
    ...(jobTimeoutMs !== undefined ? { jobTimeoutMs } : {}),
    statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }), // disco falso de 100 GB (ítem 13: el tmpfs del sandbox no da para el piso de 100 pistas),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dataDir,
    jobStore,
    runner,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function postJob(base, url) {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  return { res, body: await res.json() };
}

async function getJob(base, id) {
  return (await fetch(`${base}/api/jobs/${id}`)).json();
}

async function waitFor(base, id, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(base, id);
    if (predicate(job)) return job;
    if (Date.now() > deadline)
      throw new Error(`job ${id} no cumplió la condición (último status: ${job.status})`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitForStatus(base, id, status, timeoutMs = 5000) {
  return waitFor(base, id, (job) => job.status === status, timeoutMs);
}

// Fetch del preflight con conteo controlado por el ID de la playlist:
// 2 pistas (SMALL), 3 pistas (BIG), 100 pistas (HUGE → trackCount null,
// el embed trunca), track suelto (1 pista).
const SMALL_ID = "AAAAAAAAAAAAAAAAAAAAAA";
const BIG_ID = "BBBBBBBBBBBBBBBBBBBBBB";
const HUGE_ID = "CCCCCCCCCCCCCCCCCCCCCC";
const countingFetch = async (url) => {
  const m = String(url).match(/\/embed\/(playlist|album|track)\/([A-Za-z0-9]+)/);
  const kind = m?.[1];
  const sid = m?.[2];
  if (kind === "track") return { ok: true, text: async () => embedHtml({ entity: trackEntity }) };
  const n = sid === SMALL_ID ? 2 : sid === BIG_ID ? 3 : sid === HUGE_ID ? 100 : 2;
  return {
    ok: true,
    text: async () => embedHtml({ entity: playlistEntity, trackIds: Array.from({ length: n }, (_, i) => id(i + 1)) }),
  };
};
const smallPlaylist = `https://open.spotify.com/playlist/${SMALL_ID}`;
const bigPlaylist = `https://open.spotify.com/playlist/${BIG_ID}`;
const hugePlaylist = `https://open.spotify.com/playlist/${HUGE_ID}`;

// --- Ítem 4, camino A: preflight con conteo exacto ---

describe("server: POST /api/jobs con límite de tamaño (camino A)", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("por encima del límite: 400 PLAYLIST_TOO_LARGE, sin job ni carpeta", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, maxPlaylistTracks: 2 });
    const { res, body } = await postJob(srv.base, bigPlaylist);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "PLAYLIST_TOO_LARGE");
    assert.match(body.errorDetail, /3 pistas/);
    assert.match(body.errorDetail, /límite es 2/);
    assert.equal(srv.jobStore.list().length, 0);
    assert.deepEqual(fs.readdirSync(path.join(srv.dataDir, "jobs")), []);
  });

  it("en el límite: 201 y job encolado", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, maxPlaylistTracks: 2 });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
    assert.equal(srv.jobStore.list().length, 1);
  });

  it("conteo truncado (100 pistas en el embed): fail open, 201", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, maxPlaylistTracks: 2 });
    const { res, body } = await postJob(srv.base, hugePlaylist);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
  });

  it("con el default (300): 3 pistas pasan sin rechazo", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch });
    const { res } = await postJob(srv.base, bigPlaylist);
    assert.equal(res.status, 201);
  });

  it("track suelto: 201", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, maxPlaylistTracks: 2 });
    const { res } = await postJob(srv.base, TRACK);
    assert.equal(res.status, 201);
  });

  it("un rechazo no ocupa la cola: el siguiente válido queda en posición 1", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, maxPlaylistTracks: 2 });
    const bad = await postJob(srv.base, bigPlaylist);
    assert.equal(bad.res.status, 400);
    const good = await postJob(srv.base, smallPlaylist);
    assert.equal(good.res.status, 201);
    assert.equal(good.body.position, 1);
    assert.equal(srv.jobStore.list().length, 1);
  });
});

// --- Ítem 4, camino B: runner aborta con la metadata completa ---

describe("server: runner con límite de tamaño (camino B)", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("metadata con 350 pistas: failed PLAYLIST_TOO_LARGE, engine abortado antes de descargar", async () => {
    let aborted = false;
    let downloaded = false;
    const engine = async ({ onProgress, signal }) => {
      onProgress({ type: "metadata", step: "metadata", status: "ok", count: 350 });
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 2000);
      });
      aborted = signal.aborted;
      if (!signal.aborted) downloaded = true;
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "PLAYLIST_TOO_LARGE");
    assert.match(job.errorDetail, /350 pistas/);
    assert.match(job.errorDetail, /límite es 300/);
    assert.equal(aborted, true);
    assert.equal(downloaded, false);
  });

  it("metadata con 10 pistas: el job sigue y termina done", async () => {
    const engine = async ({ onProgress }) => {
      onProgress({ type: "metadata", step: "metadata", status: "ok", count: 10 });
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "done");
    assert.equal(job.status, "done");
    assert.equal(job.errorCode, null);
  });

  it("límite configurable en el runner: 6 pistas con límite 5 también rechaza", async () => {
    const engine = async ({ onProgress, signal }) => {
      onProgress({ type: "metadata", step: "metadata", status: "ok", count: 6 });
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch, maxPlaylistTracks: 5 });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "PLAYLIST_TOO_LARGE");
    assert.match(job.errorDetail, /límite es 5/);
  });
});

// --- Ítem 16: timeout global y liberación de la cola ---

describe("server: timeout global del job (JOB_TIMEOUT)", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("job que no termina: failed JOB_TIMEOUT y aviso en la terminal", async () => {
    const engine = async ({ signal }) => {
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch, jobTimeoutMs: 100 });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "JOB_TIMEOUT");
    assert.match(job.errorDetail, /tiempo máximo/);
    const lines = srv.jobStore.get(body.id).terminalLines.map((l) => l.text);
    assert.ok(lines.some((t) => t.includes("Tiempo máximo del job superado")));
  });

  it("el timeout libera la cola: el siguiente job corre y termina done", async () => {
    let calls = 0;
    const engine = async ({ signal }) => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { exitCode: 0 };
      }
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch, jobTimeoutMs: 100 });
    const first = await postJob(srv.base, smallPlaylist);
    const second = await postJob(srv.base, smallPlaylist);
    assert.equal(first.res.status, 201);
    assert.equal(second.res.status, 201);
    const jobA = await waitForStatus(srv.base, first.body.id, "failed");
    assert.equal(jobA.errorCode, "JOB_TIMEOUT");
    const jobB = await waitForStatus(srv.base, second.body.id, "done");
    assert.equal(jobB.status, "done");
    assert.equal(calls, 2);
  });

  it("un job rápido no toca el deadline", async () => {
    srv = await startTestServer({ metadataFetchFn: countingFetch, jobTimeoutMs: 60_000 });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "done");
    assert.equal(job.status, "done");
    assert.equal(job.errorCode, null);
  });
});

// --- Ítem 16: ETA honesta y deadlineAt en GET /api/jobs/:id ---

describe("server: ETA y deadline en GET /api/jobs/:id", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("con progreso parcial: etaMs > 0 y deadlineAt = startedAt + timeout", async () => {
    const engine = async ({ onProgress, signal }) => {
      await new Promise((r) => setTimeout(r, 80));
      for (let i = 0; i < 52; i += 1) {
        onProgress({
          type: "track",
          track: {
            title: `T${i}`,
            artists: ["A"],
            status: i < 10 ? "ok" : "pending",
            file: i < 10 ? `T${i}.opus` : null,
            progress: i < 10 ? 100 : 0,
          },
        });
      }
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 1000);
      });
      return { exitCode: 0 };
    };
    srv = await startTestServer({
      engine,
      metadataFetchFn: countingFetch,
      jobTimeoutMs: 3600_000,
    });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const running = await waitFor(
      srv.base,
      body.id,
      (job) => job.status === "running" && job.tracks.length === 52,
    );
    assert.ok(typeof running.startedAt === "string" && running.startedAt.length > 0);
    assert.equal(typeof running.etaMs, "number");
    assert.ok(running.etaMs > 0, `etaMs debe ser > 0, fue ${running.etaMs}`);
    assert.ok(running.deadlineAt);
    const delta = Date.parse(running.deadlineAt) - Date.parse(running.startedAt);
    assert.ok(Math.abs(delta - 3600_000) < 5000, `deadlineAt debe ser startedAt + 1 h, delta ${delta}`);
    const done = await waitForStatus(srv.base, body.id, "done");
    assert.equal(done.etaMs, null);
    assert.equal(done.deadlineAt, null);
  });

  it("sin progreso: etaMs null aunque esté corriendo", async () => {
    const engine = async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { exitCode: 0 };
    };
    srv = await startTestServer({ engine, metadataFetchFn: countingFetch });
    const { res, body } = await postJob(srv.base, smallPlaylist);
    assert.equal(res.status, 201);
    const running = await waitFor(srv.base, body.id, (job) => job.status === "running");
    assert.equal(running.etaMs, null);
    await waitForStatus(srv.base, body.id, "done");
  });
});
