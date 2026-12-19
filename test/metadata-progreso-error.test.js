// [#MEJORAS-1] Progreso real de metadata por SSE + error estructurado.
//
// a) Un job de playlist con fallo de metadata termina en `failed` con
//    `errorCode` concreto y nunca `error: null`.
// b) El progreso de metadata llega como eventos (embed / página / chunk).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import { createApp } from "../server/app.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const PLAYLIST = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
const PLAYLIST_ID = "1dBmDDY4ntKwRrP1Cbf07C";

const embedPage = (entity) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> "accessToken":"tok-anon"`;
const pfItem = (n) => ({ itemV2: { data: {
  uri: `spotify:track:${id(n)}`,
  name: `Canción ${n}`,
  artists: { items: [{ profile: { name: "Klasico" } }] },
  albumOfTrack: {
    name: "Los Que Gustan",
    artists: { items: [{ profile: { name: "Klasico" } }] },
    date: { isoString: "2016-02-12T00:00:00Z", precision: "DAY" },
    coverArt: { sources: [{ height: 640, width: 640, url: "https://img/640" }] },
  },
  discNumber: 1,
  trackNumber: 10,
  trackDuration: { totalMilliseconds: 186976 },
  contentRating: { label: "EXPLICIT" },
} } });
const factoryBoom = { create: () => ({ run: async () => { throw new Error("spotdl no debió llamarse"); } }) };
const factoryFail = { create: () => ({ run: async () => { throw new Error("spotdl boom"); } }) };

describe("SpotifyMetadata: progreso y error estructurado", () => {
  it("Pathfinder 429 se conserva como errorCode y llega el progreso", async () => {
    const events = [];
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => `${embedPage({ type: "playlist", name: "Cumbia", title: "Cumbia" })} spotify:track:${id(1)}` };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(`https://open.spotify.com/playlist/${PLAYLIST_ID}`, null, {
        onProgress: (event) => events.push(event),
      }),
      (err) => {
        assert.equal(err.code, "METADATA_PATHFINDER_429");
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_429");
        return true;
      },
    );
    assert.ok(events.some((e) => e.type === "metadata" && e.step === "embed" && e.status === "started"), "falta embed started");
    assert.ok(events.some((e) => e.type === "metadata" && e.status === "failed" && e.code === "METADATA_PATHFINDER_429"), "falta failed 429");
    assert.ok(events.every((e) => typeof e.elapsedMs === "number"), "los eventos llevan elapsedMs");
  });

  it("embed 404 + spotdl caído: el error final es el del fallback, con progreso", async () => {
    const events = [];
    const fetchFn = async () => ({ ok: false, status: 404, text: async () => "" });
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(`https://open.spotify.com/playlist/${PLAYLIST_ID}`, null, {
        onProgress: (event) => events.push(event),
      }),
      (err) => {
        assert.equal(err.code, "METADATA_SPOTDL_TIMEOUT");
        assert.equal(err.metadataError?.code, "METADATA_SPOTDL_TIMEOUT");
        return true;
      },
    );
    assert.ok(events.some((e) => e.step === "embed" && e.status === "failed" && e.code === "PLAYLIST_NOT_FOUND"), "falta embed failed 404");
  });

  it("Pathfinder con éxito emite una página por offset con total", async () => {
    const events = [];
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo", title: "Todo" }) };
      }
      const body = JSON.parse(opts.body);
      const items = body.variables.offset === 0
        ? Array.from({ length: 100 }, (_, i) => pfItem(i + 1))
        : Array.from({ length: 55 }, (_, i) => pfItem(101 + i));
      return { ok: true, json: async () => ({ data: { playlistV2: { content: { items, totalCount: 155 } } } }) };
    };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const tracks = await meta.fetch(`https://open.spotify.com/playlist/${PLAYLIST_ID}`, null, {
      onProgress: (event) => events.push(event),
    });
    assert.equal(tracks.length, 155);
    const pages = events.filter((e) => e.type === "metadata" && e.step === "pathfinder" && e.status === "page");
    assert.deepEqual(pages.map((p) => [p.offset, p.total]), [[100, 155], [155, 155]]);
    assert.ok(events.some((e) => e.type === "metadata" && e.step === "metadata" && e.status === "ok" && e.count === 155));
  });
});

// --- Servidor: job con fallo de metadata ---

function metadataFailEngine() {
  return async ({ jobDir, onProgress }) => {
    onProgress?.({ type: "metadata", step: "embed", status: "started" });
    onProgress?.({ type: "metadata", step: "pathfinder", status: "failed", code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" });
    onProgress?.({ type: "line", text: "  No se pudieron leer metadatos: Pathfinder HTTP 429", level: "warn" });
    fs.writeFileSync(
      path.join(jobDir, "last-run.json"),
      JSON.stringify({
        summary: { totalPistas: 0, totalOk: 0, totalFail: 0 },
        perJob: [{ metadataTracks: [], metadataOk: false, metadataError: { code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" } }],
        metadataError: { code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" },
        errorCode: "METADATA_PATHFINDER_429",
        errorDetail: "Pathfinder HTTP 429",
        missingTracks: [],
      }),
    );
    return { exitCode: 1 };
  };
}

function noCauseEngine() {
  return async ({ onProgress }) => {
    onProgress?.({ type: "line", text: "algo salió mal sin causa", level: "error" });
    return { exitCode: 1 };
  };
}

async function startTestServer(engine) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-meta-err-test-"));
  // [#MEJORAS-13] Disco falso de 100 GB: el tmpfs del sandbox (/tmp, 512 MB)
  // no da para el piso de 100 pistas (500 MB estimados) y el camino A
  // rechazaría todos los POST. En producción la medición es real.
  const { app } = createApp({ dataDir, engine, statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dataDir,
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

async function waitForStatus(base, id, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await (await fetch(`${base}/api/jobs/${id}`)).json();
    if (job.status === status) return job;
    if (Date.now() > deadline) throw new Error(`job ${id} no llegó a ${status} (último: ${job.status})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function collectSse(url, timeoutMs = 5000) {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buf = "";
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (Date.now() > deadline) throw new Error("timeout esperando SSE done");
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const type = raw.match(/^event: (.+)$/m)?.[1];
        const dataRaw = raw.match(/^data: (.+)$/m)?.[1];
        if (type && dataRaw !== undefined) events.push({ type, data: JSON.parse(dataRaw) });
        if (type === "done") return events;
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* ignorar */ }
  }
  return events;
}

describe("server: job con fallo de metadata", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("failed con errorCode concreto, nunca error:null, y SSE con metadata", async () => {
    srv = await startTestServer(metadataFailEngine());
    const { body } = await postJob(srv.base, PLAYLIST);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "METADATA_PATHFINDER_429");
    assert.equal(job.errorDetail, "Pathfinder HTTP 429");
    assert.notEqual(job.error, null);
    assert.ok(job.metadataProgress, "falta metadataProgress en el detalle");
    assert.equal(job.metadataProgress.code, "METADATA_PATHFINDER_429");

    // Replay SSE tras terminar: metadata + done con el código.
    const events = await collectSse(`${srv.base}/api/jobs/${body.id}/events`);
    const metaEvent = events.find((e) => e.type === "metadata");
    assert.ok(metaEvent, "falta evento metadata en el replay SSE");
    assert.equal(metaEvent.data.code, "METADATA_PATHFINDER_429");
    const done = events.at(-1);
    assert.equal(done.type, "done");
    assert.equal(done.data.errorCode, "METADATA_PATHFINDER_429");

    // El ZIP parcial sirve y lleva report.json (el contenido va
    // comprimido, así que aquí solo se comprueba que existe; el
    // código ya se verificó en el detalle del job).
    const zipRes = await fetch(`${srv.base}/api/jobs/${body.id}/download`);
    assert.equal(zipRes.status, 200);
    const buf = Buffer.from(await zipRes.arrayBuffer());
    assert.ok(buf.includes("report.json"), "falta report.json en el ZIP");
  });

  it("failed sin causa de metadata: JOB_FAILED, nunca error:null", async () => {
    srv = await startTestServer(noCauseEngine());
    const { body } = await postJob(srv.base, PLAYLIST);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.errorCode, "JOB_FAILED");
    assert.notEqual(job.error, null);
    assert.notEqual(job.errorDetail, null);
  });
});
