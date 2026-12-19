// [#MEJORAS-13] Tope de disco/tamaño por job + chequeo de espacio.
//
// Ítem 13 — antes de encolar se comprueba que el job estimado cabe
// (tope por job) y que tras él queda la reserva mínima libre:
//   A) Preflight (router): 400 con JOB_TOO_LARGE o DISK_SPACE_LOW
//      sin crear el job; con conteo null (≥100 pistas) se estima con
//      el piso de 100 y el camino B decide con el conteo real.
//   B) Runner: metadata "ok" con el conteo real → el job se aborta
//      antes de descargar la primera pista (mismo patrón que el
//      límite de pistas del ítem 4).
// Estimación honesta: 5 MB/pista (opus ~140 kbps, pista de 3-4 min
// ≈ 3.5 MB + .lrc + overhead). Defaults: tope 2048 MB por job,
// reserva mínima 256 MB libres. Sin medición de espacio, fail open.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { getFreeDiskBytes } from "../server/lib/runner.js";
import {
  BYTES_PER_TRACK_ESTIMATE_MB,
  DEFAULT_MAX_JOB_MB,
  DEFAULT_MIN_FREE_DISK_MB,
  EMBED_TRACK_COUNT_FLOOR,
  MB_BYTES,
  checkDiskSpace,
  estimateJobBytes,
  resolveMaxJobMb,
  resolveMinFreeDiskMb,
} from "../server/lib/limits.js";

const id = (n) => String(n).padStart(22, "A");
const PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const HUGE_ID = "CCCCCCCCCCCCCCCCCCCCCC";
const hugePlaylist = `https://open.spotify.com/playlist/${HUGE_ID}`;

const embedHtml = ({ entity, trackIds = [] }) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> ${trackIds.map((t) => `spotify:track:${t}`).join(" ")} "accessToken":"tok-anon"`;

const playlistEntity = { type: "playlist", name: "Lista", title: "Lista" };

// Fetch del preflight: 2 pistas (SMALL), 100 pistas (HUGE →
// trackCount null, el embed trunca).
const countingFetch = async (url) => {
  const m = String(url).match(/\/embed\/(playlist|album|track)\/([A-Za-z0-9]+)/);
  const kind = m?.[1];
  const sid = m?.[2];
  if (kind === "track") {
    return {
      ok: true,
      text: async () =>
        embedHtml({ entity: { type: "track", title: "Suelta", artists: [{ name: "Alguien" }], duration: 200000 } }),
    };
  }
  const n = sid === HUGE_ID ? 100 : 2;
  return {
    ok: true,
    text: async () => embedHtml({ entity: playlistEntity, trackIds: Array.from({ length: n }, (_, i) => id(i + 1)) }),
  };
};

async function startTestServer({ engine, metadataFetchFn, maxPlaylistTracks, maxJobMb, minFreeDiskMb, statfsFn } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-tope-disco-test-"));
  const { app, jobStore, runner } = createApp({
    dataDir,
    engine: engine ?? (async () => ({ exitCode: 0 })),
    ...(metadataFetchFn ? { metadataFetchFn } : {}),
    ...(maxPlaylistTracks !== undefined ? { maxPlaylistTracks } : {}),
    ...(maxJobMb !== undefined ? { maxJobMb } : {}),
    ...(minFreeDiskMb !== undefined ? { minFreeDiskMb } : {}),
    ...(statfsFn ? { statfsFn } : {}),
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
    close: () =>
      new Promise((resolve) => {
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

async function getJob(base, jobId) {
  return (await fetch(`${base}/api/jobs/${jobId}`)).json();
}

async function listJobs(base) {
  return (await fetch(`${base}/api/jobs`)).json();
}

async function waitForStatus(base, jobId, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(base, jobId);
    if (job.status === status) return job;
    if (Date.now() > deadline) {
      throw new Error(`job ${jobId} no llegó a ${status} (último status: ${job.status})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

// --- server/lib/limits.js (puro) ---

describe("resolveMaxJobMb / resolveMinFreeDiskMb", () => {
  it("defaults: tope 2048 MB, reserva 256 MB", () => {
    assert.equal(resolveMaxJobMb({ repoConfig: {}, env: {} }), 2048);
    assert.equal(resolveMaxJobMb({}), 2048);
    assert.equal(resolveMaxJobMb(), 2048);
    assert.equal(resolveMinFreeDiskMb({ repoConfig: {}, env: {} }), 256);
    assert.equal(DEFAULT_MAX_JOB_MB, 2048);
    assert.equal(DEFAULT_MIN_FREE_DISK_MB, 256);
  });

  it("configurado: manda el valor (número o string numérico)", () => {
    assert.equal(
      resolveMaxJobMb({ repoConfig: { server: { max_job_mb: 500 } }, env: {} }),
      500,
    );
    assert.equal(
      resolveMinFreeDiskMb({ repoConfig: { server: { min_free_disk_mb: "100" } }, env: {} }),
      100,
    );
  });

  it("env gana al config; basura (0, negativo, texto): default", () => {
    assert.equal(
      resolveMaxJobMb({
        repoConfig: { server: { max_job_mb: 500 } },
        env: { SPO_MAX_JOB_MB: "3000" },
      }),
      3000,
    );
    for (const v of [0, -5, "abc", null, {}, []]) {
      assert.equal(
        resolveMaxJobMb({ repoConfig: { server: { max_job_mb: v } }, env: {} }),
        2048,
        `valor ${JSON.stringify(v)} debe caer al default`,
      );
    }
  });
});

describe("estimateJobBytes", () => {
  it("5 MB por pista: 2 pistas → 10 MB, 300 pistas → 1500 MB", () => {
    assert.equal(BYTES_PER_TRACK_ESTIMATE_MB, 5);
    assert.equal(estimateJobBytes(2), 10 * MB_BYTES);
    assert.equal(estimateJobBytes(300), 1500 * MB_BYTES);
    assert.equal(estimateJobBytes(0), 0);
  });

  it("conteo null (embed truncado): piso de 100 pistas", () => {
    assert.equal(EMBED_TRACK_COUNT_FLOOR, 100);
    assert.equal(estimateJobBytes(null), 100 * 5 * MB_BYTES);
    assert.equal(estimateJobBytes(undefined), 100 * 5 * MB_BYTES);
  });
});

describe("checkDiskSpace", () => {
  const maxJob = 2048 * MB_BYTES;
  const minFree = 1024 * MB_BYTES;

  it("ok: job estimado cabe y queda la reserva", () => {
    const r = checkDiskSpace({
      freeBytes: 3000 * MB_BYTES,
      estimatedBytes: 10 * MB_BYTES,
      maxJobBytes: maxJob,
      minFreeBytes: minFree,
    });
    assert.equal(r.ok, true);
    assert.equal(r.estimatedMb, 10);
    assert.equal(r.freeMb, 3000);
  });

  it("tope por job: estimado mayor que el máximo → JOB_TOO_LARGE", () => {
    const r = checkDiskSpace({
      freeBytes: 10000 * MB_BYTES,
      estimatedBytes: 3000 * MB_BYTES,
      maxJobBytes: maxJob,
      minFreeBytes: minFree,
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, "JOB_TOO_LARGE");
    assert.match(r.detail, /3000 MB/);
    assert.match(r.detail, /2048 MB/);
    assert.match(r.detail, /max_job_mb/);
  });

  it("espacio libre: no queda la reserva tras el job → DISK_SPACE_LOW", () => {
    const r = checkDiskSpace({
      freeBytes: 100 * MB_BYTES,
      estimatedBytes: 10 * MB_BYTES,
      maxJobBytes: maxJob,
      minFreeBytes: minFree,
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, "DISK_SPACE_LOW");
    assert.match(r.detail, /100 MB/);
    assert.match(r.detail, /min_free_disk_mb/);
  });

  it("límite exacto: libre == estimado + reserva → ok", () => {
    const r = checkDiskSpace({
      freeBytes: (10 + 1024) * MB_BYTES,
      estimatedBytes: 10 * MB_BYTES,
      maxJobBytes: maxJob,
      minFreeBytes: minFree,
    });
    assert.equal(r.ok, true);
  });

  it("sin medición (free null): fail open con unverified", () => {
    const r = checkDiskSpace({
      freeBytes: null,
      estimatedBytes: 10 * MB_BYTES,
      maxJobBytes: maxJob,
      minFreeBytes: minFree,
    });
    assert.equal(r.ok, true);
    assert.equal(r.unverified, true);
  });
});

describe("getFreeDiskBytes", () => {
  it("usa bavail × bsize (no bfree)", () => {
    const fake = () => ({ bavail: 1000, bsize: 4096, bfree: 999999 });
    assert.equal(getFreeDiskBytes("/tmp", fake), 1000 * 4096);
  });

  it("si no se puede medir (lanza o sin statfs): null", () => {
    assert.equal(
      getFreeDiskBytes("/tmp", () => {
        throw new Error("sin statfs");
      }),
      null,
    );
    assert.equal(getFreeDiskBytes("/tmp", null), null);
    assert.equal(getFreeDiskBytes("/no/existe/de/verdad", fs.statfsSync), null);
  });
});

// --- Ítem 13, camino A: preflight con tope de disco ---

describe("server: tope de disco antes de encolar (camino A)", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("espacio libre insuficiente: 400 DISK_SPACE_LOW y no se crea el job", async () => {
    srv = await startTestServer({
      metadataFetchFn: countingFetch,
      statfsFn: () => ({ bavail: 100, bsize: MB_BYTES }), // 100 MB libres, hacen falta 10 + 256
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "DISK_SPACE_LOW");
    assert.match(body.errorDetail, /100 MB/);
    assert.deepEqual(await listJobs(srv.base), []);
  });

  it("job estimado mayor que el tope: 400 JOB_TOO_LARGE y no se crea el job", async () => {
    srv = await startTestServer({
      metadataFetchFn: countingFetch,
      maxJobMb: 5, // 2 pistas ≈ 10 MB > 5 MB
      statfsFn: () => ({ bavail: 10000, bsize: MB_BYTES }),
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "JOB_TOO_LARGE");
    assert.match(body.errorDetail, /10 MB/);
    assert.match(body.errorDetail, /5 MB/);
    assert.deepEqual(await listJobs(srv.base), []);
  });

  it("conteo null (playlist de 100+): estima con el piso de 100 pistas", async () => {
    srv = await startTestServer({
      metadataFetchFn: countingFetch,
      statfsFn: () => ({ bavail: 600, bsize: MB_BYTES }), // 600 < 500 estimado + 256 reserva
    });
    const { res, body } = await postJob(srv.base, hugePlaylist);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "DISK_SPACE_LOW");
    assert.match(body.errorDetail, /500 MB/);
    assert.deepEqual(await listJobs(srv.base), []);
  });

  it("espacio suficiente: 201 y el job se crea", async () => {
    srv = await startTestServer({
      metadataFetchFn: countingFetch,
      statfsFn: () => ({ bavail: 10000, bsize: MB_BYTES }),
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
    const job = await waitForStatus(srv.base, body.id, "done");
    assert.equal(job.status, "done");
  });

  it("sin medición de espacio: fail open, 201", async () => {
    srv = await startTestServer({
      metadataFetchFn: countingFetch,
      statfsFn: () => {
        throw new Error("statfs no disponible");
      },
    });
    const { res } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
  });
});

// --- Ítem 13, camino B: runner con el conteo real ---

describe("server: tope de disco con el conteo real (camino B)", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("metadata con 350 pistas y tope 1000 MB: failed JOB_TOO_LARGE, engine abortado antes de descargar", async () => {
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
    srv = await startTestServer({
      engine,
      metadataFetchFn: countingFetch,
      maxPlaylistTracks: 500, // que el límite de pistas (300) no dispare antes que el disco
      maxJobMb: 1000, // 350 pistas ≈ 1750 MB > 1000 MB
      statfsFn: () => ({ bavail: 10000, bsize: MB_BYTES }),
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "JOB_TOO_LARGE");
    assert.match(job.errorDetail, /1750 MB/);
    assert.equal(aborted, true);
    assert.equal(downloaded, false);
  });

  it("metadata con 10 pistas y disco casi lleno: failed DISK_SPACE_LOW", async () => {
    const engine = async ({ onProgress, signal }) => {
      onProgress({ type: "metadata", step: "metadata", status: "ok", count: 10 });
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 2000);
      });
      return { exitCode: 0 };
    };
    srv = await startTestServer({
      engine,
      metadataFetchFn: countingFetch,
      statfsFn: () => ({ bavail: 280, bsize: MB_BYTES }), // 280 pasa el camino A (10 + 256) pero no el B (50 + 256)
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "DISK_SPACE_LOW");
    assert.match(job.errorDetail, /50 MB/);
  });

  it("metadata con 10 pistas y disco suficiente: el job sigue y termina done", async () => {
    const engine = async ({ onProgress }) => {
      onProgress({ type: "metadata", step: "metadata", status: "ok", count: 10 });
      return { exitCode: 0 };
    };
    srv = await startTestServer({
      engine,
      metadataFetchFn: countingFetch,
      statfsFn: () => ({ bavail: 10000, bsize: MB_BYTES }),
    });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "done");
    assert.equal(job.status, "done");
    assert.equal(job.errorCode, null);
  });
});
