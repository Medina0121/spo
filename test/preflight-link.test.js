// [#MEJORAS-3] Preflight del link antes de encolar.
//
// a) SpotifyMetadata.preflight: una sola petición al embed, ≤10 s.
//    Link válido → ok con tipo y nº de pistas; inexistente/no
//    público → PLAYLIST_NOT_FOUND; sin pistas → PLAYLIST_EMPTY;
//    Spotify caído/429/página rara → ok + unverified (fail open).
// b) POST /api/jobs: el rechazo es 400 con motivo y no crea job ni
//    carpeta ni ocupa la cola; el fail open encola igual.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SpotifyMetadata, { PREFLIGHT_TIMEOUT_MS } from "../src/spotify/SpotifyMetadata.js";
import { createApp } from "../server/app.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const TRACK_ID = "4uLU6hMCjMI75M1A2tKUQC";
const TRACK = `https://open.spotify.com/track/${TRACK_ID}`;
const ALBUM_ID = "4aawyAB9vmqN3uQ7FjRGTy";
const ALBUM = `https://open.spotify.com/album/${ALBUM_ID}`;
const MISSING_ID = "AAAAAAAAAAAAAAAAAAAAAA";
const MISSING = `https://open.spotify.com/playlist/${MISSING_ID}`;
const EMPTY_ID = "BBBBBBBBBBBBBBBBBBBBBB";
const EMPTY = `https://open.spotify.com/playlist/${EMPTY_ID}`;
const FLAKY_ID = "CCCCCCCCCCCCCCCCCCCCCC";
const FLAKY = `https://open.spotify.com/playlist/${FLAKY_ID}`;

const embedHtml = ({ entity, trackIds = [] }) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> ${trackIds.map((t) => `spotify:track:${t}`).join(" ")} "accessToken":"tok-anon"`;

// spotdl nunca debe llamarse en el preflight: si lo hace, revienta.
const factoryBoom = { create: () => ({ run: async () => { throw new Error("spotdl no debió llamarse"); } }) };

const playlistEntity = { type: "playlist", name: "Cumbia", title: "Cumbia" };
const trackEntity = { type: "track", title: "Blinding Lights", artists: [{ name: "The Weeknd" }], duration: 200000 };

describe("SpotifyMetadata.preflight", () => {
  it("playlist válida: ok con tipo, nº de pistas y nombre", async () => {
    const calls = [];
    const fetchFn = async (url, opts) => {
      calls.push(String(url));
      return { ok: true, text: async () => embedHtml({ entity: playlistEntity, trackIds: [id(1), id(2)] }) };
    };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(PLAYLIST);
    assert.deepEqual(check, { ok: true, type: "playlist", trackCount: 2, name: "Cumbia" });
    // Una sola petición al embed: nada de Pathfinder ni spotdl.
    assert.deepEqual(calls, [`https://open.spotify.com/embed/playlist/${PLAYLIST_ID}`]);
  });

  it("track válido: ok con 1 pista", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: trackEntity }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(TRACK);
    assert.deepEqual(check, { ok: true, type: "track", trackCount: 1, name: "Blinding Lights" });
  });

  it("álbum válido: ok con su nº de pistas", async () => {
    const trackList = [1, 2, 3].map((n) => ({ uri: `spotify:track:${id(n)}`, title: `T${n}`, subtitle: "X", duration: 180000 }));
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: { type: "album", name: "Global Warming", title: "Global Warming", trackList } }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(ALBUM);
    assert.deepEqual(check, { ok: true, type: "album", trackCount: 3, name: "Global Warming" });
  });

  it("playlist con 100 pistas en el embed: ok con trackCount null (trunca)", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: playlistEntity, trackIds: Array.from({ length: 100 }, (_, i) => id(i + 1)) }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(PLAYLIST);
    assert.equal(check.ok, true);
    assert.equal(check.trackCount, null);
  });

  it("embed 404: PLAYLIST_NOT_FOUND con motivo (no existe o no es pública)", async () => {
    const fetchFn = async () => ({ ok: false, status: 404, text: async () => "" });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(MISSING);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_NOT_FOUND");
    assert.match(check.detail, /no existe o no es pública/);
  });

  it("embed 404 en track: también PLAYLIST_NOT_FOUND", async () => {
    const fetchFn = async () => ({ ok: false, status: 404, text: async () => "" });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(`https://open.spotify.com/track/${MISSING_ID}`);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_NOT_FOUND");
  });

  it("playlist con entidad pero sin pistas: PLAYLIST_EMPTY", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: playlistEntity }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(EMPTY);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_EMPTY");
    assert.match(check.detail, /no tiene pistas/);
  });

  it("álbum con trackList vacío: PLAYLIST_EMPTY", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: { type: "album", name: "Vacío", trackList: [] } }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(ALBUM);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_EMPTY");
  });

  it("embed 429/403/500: fail open, no rechazo", async () => {
    for (const status of [429, 403, 500]) {
      const fetchFn = async () => ({ ok: false, status, text: async () => "" });
      const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
      const check = await meta.preflight(PLAYLIST);
      assert.equal(check.ok, true, `HTTP ${status} no debe rechazar`);
      assert.equal(check.unverified, true);
      assert.equal(check.reason, `http-${status}`);
    }
  });

  it("fetch lanza (red caída): fail open", async () => {
    const fetchFn = async () => { throw new Error("red caída"); };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(PLAYLIST);
    assert.equal(check.ok, true);
    assert.equal(check.unverified, true);
    assert.equal(check.reason, "network");
  });

  it("embed 200 sin entidad: fail open, no rechazo", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => "<html>sin next-data</html>" });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(PLAYLIST);
    assert.equal(check.ok, true);
    assert.equal(check.unverified, true);
    assert.equal(check.reason, "no-entity");
  });

  it("track con entidad incompleta: fail open", async () => {
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml({ entity: { type: "track", title: "X", artists: [] } }) });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(TRACK);
    assert.equal(check.ok, true);
    assert.equal(check.unverified, true);
    assert.equal(check.reason, "incomplete");
  });

  it("timeout: corta por debajo del presupuesto (9 s por defecto)", async () => {
    assert.equal(PREFLIGHT_TIMEOUT_MS, 9000);
    const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchFn = (url, opts) => new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(abortError());
      opts?.signal?.addEventListener("abort", () => reject(abortError()), { once: true });
    });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const started = Date.now();
    const check = await meta.preflight(PLAYLIST, { timeoutMs: 50 });
    assert.equal(check.ok, true);
    assert.equal(check.unverified, true);
    assert.equal(check.reason, "timeout");
    assert.ok(Date.now() - started < 2000, "el preflight debe cortar por timeout");
  });

  it("URL con tipo no soportado: METADATA_UNKNOWN", async () => {
    const fetchFn = async () => { throw new Error("no debió llamarse"); };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight("https://open.spotify.com/artist/4q3ewBCX7sLwd24euuV69X");
    assert.equal(check.ok, false);
    assert.equal(check.code, "METADATA_UNKNOWN");
  });

  it("abort explícito del caller: lanza", async () => {
    const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchFn = (url, opts) => {
      if (opts?.signal?.aborted) return Promise.reject(abortError());
      return new Promise(() => {});
    };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    await assert.rejects(() => meta.preflight(PLAYLIST, { signal: AbortSignal.abort() }));
  });
});

// --- Servidor: POST /api/jobs con preflight ---

const serverFetch = async (url) => {
  const m = String(url).match(/\/embed\/(playlist|album|track)\/([A-Za-z0-9]+)/);
  const kind = m?.[1];
  const sid = m?.[2];
  if (sid === MISSING_ID) return { ok: false, status: 404, text: async () => "" };
  if (sid === EMPTY_ID) return { ok: true, text: async () => embedHtml({ entity: playlistEntity }) };
  if (sid === FLAKY_ID) throw new Error("red caída");
  if (kind === "track") return { ok: true, text: async () => embedHtml({ entity: trackEntity }) };
  return { ok: true, text: async () => embedHtml({ entity: playlistEntity, trackIds: [id(1), id(2)] }) };
};

async function startTestServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-preflight-test-"));
  const { app, jobStore, runner } = createApp({
    dataDir,
    engine: async () => ({ exitCode: 0 }),
    metadataFetchFn: serverFetch,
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

describe("server: POST /api/jobs con preflight", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("link válido: 201 y job encolado", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
    assert.equal(body.position, 1);
    assert.equal(srv.jobStore.list().length, 1);
  });

  it("link inexistente: 400 con errorCode, sin job ni carpeta", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, MISSING);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "PLAYLIST_NOT_FOUND");
    assert.match(body.error, /no existe o no es pública/);
    assert.match(body.errorDetail, /no existe o no es pública/);
    assert.equal(srv.jobStore.list().length, 0);
    assert.deepEqual(fs.readdirSync(path.join(srv.dataDir, "jobs")), []);
  });

  it("link sin pistas: 400 PLAYLIST_EMPTY, sin job", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, EMPTY);
    assert.equal(res.status, 400);
    assert.equal(body.errorCode, "PLAYLIST_EMPTY");
    assert.equal(srv.jobStore.list().length, 0);
  });

  it("Spotify caído: fail open, 201 y job encolado", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, FLAKY);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
    assert.equal(srv.jobStore.list().length, 1);
  });

  it("un rechazo no ocupa la cola: el siguiente válido queda en posición 1", async () => {
    srv = await startTestServer();
    const bad = await postJob(srv.base, MISSING);
    assert.equal(bad.res.status, 400);
    const good = await postJob(srv.base, PLAYLIST);
    assert.equal(good.res.status, 201);
    assert.equal(good.body.position, 1);
    assert.equal(srv.jobStore.list().length, 1);
  });

  it("track válido: 201", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, TRACK);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
  });
});
