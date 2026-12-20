// Fix 2026-12-20 (prueba en Debian):
// a) El embed de Spotify sirve la página de error con HTTP 200 y el
//    404 adentro de __NEXT_DATA__ (props.pageProps.status), sin
//    entidad. El preflight caía en fail-open y encolaba el job.
// b) El probe de spotdl tenía timeout duro de 10 s síncrono; en el
//    HDD viejo importar spotdl tarda ~9 s en caliente y >10 s en
//    frío, y mataba jobs sanos.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import { ensureSpotdl, __resetSpotdlProbeCacheForTests } from "../src/orchestrator.js";
import { createApp } from "../server/app.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const factoryBoom = { create: () => ({ run: async () => { throw new Error("spotdl no debió llamarse"); } }) };
const ZEROS = "https://open.spotify.com/playlist/0000000000000000000000";

// Forma real capturada del embed para un ID inexistente.
const notFoundHtml = `<html><head><title>Page not found</title></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { status: 404, title: "Page not found" } } })}</script></body></html>`;

describe("preflight: embed 200 con status 404 interno", () => {
  it("rechaza PLAYLIST_NOT_FOUND", async () => {
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => notFoundHtml });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(ZEROS);
    assert.equal(check.ok, false);
    assert.equal(check.code, "PLAYLIST_NOT_FOUND");
    assert.match(check.detail, /no existe o no es pública/);
  });

  it("sin entidad y sin status 404: sigue fail open", async () => {
    const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: {} } })}</script>`;
    const fetchFn = async () => ({ ok: true, status: 200, text: async () => html });
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const check = await meta.preflight(ZEROS);
    assert.equal(check.ok, true);
    assert.equal(check.unverified, true);
    assert.equal(check.reason, "no-entity");
  });

  it("POST /api/jobs: 400 sin crear job ni carpeta", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fix-preflight-"));
    const { app, jobStore } = createApp({
      dataDir,
      engine: async () => ({ exitCode: 0 }),
      metadataFetchFn: async () => ({ ok: true, status: 200, text: async () => notFoundHtml }),
      statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }),
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: ZEROS }),
      });
      const body = await res.json();
      assert.equal(res.status, 400);
      assert.equal(body.errorCode, "PLAYLIST_NOT_FOUND");
      assert.equal(jobStore.list().length, 0);
      assert.deepEqual(fs.readdirSync(path.join(dataDir, "jobs")), []);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

const fakeChild = (behavior) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.resume = () => {};
  child.stderr.resume = () => {};
  child.killed = false;
  child.kill = () => { child.killed = true; };
  if (behavior === "ok") setImmediate(() => child.emit("close", 0));
  if (behavior === "fail") setImmediate(() => child.emit("close", 1));
  // "hang": nunca emite; lo corta el timeout del probe.
  return child;
};

describe("ensureSpotdl: timeout configurable y caché de éxito", () => {
  beforeEach(() => __resetSpotdlProbeCacheForTests());
  afterEach(() => __resetSpotdlProbeCacheForTests());

  it("éxito se cachea: el segundo run no ejecuta el probe", async () => {
    let calls = 0;
    const spawnFn = () => { calls += 1; return fakeChild("ok"); };
    await ensureSpotdl("python3", { spawnFn });
    await ensureSpotdl("python3", { spawnFn });
    assert.equal(calls, 1);
  });

  it("fallo no se cachea: el siguiente run reintenta", async () => {
    let calls = 0;
    const spawnFn = () => { calls += 1; return fakeChild(calls === 1 ? "fail" : "ok"); };
    await assert.rejects(
      () => ensureSpotdl("python3", { spawnFn }),
      (err) => err.code === "SPOTDL_NOT_FOUND",
    );
    await ensureSpotdl("python3", { spawnFn });
    assert.equal(calls, 2);
  });

  it("timeout configurable: corta y el mensaje trae el valor real", async () => {
    const spawnFn = () => fakeChild("hang");
    await assert.rejects(
      () => ensureSpotdl("python3", { timeoutMs: 40, spawnFn }),
      (err) => err.code === "SPOTDL_TIMEOUT" && /más de 40ms/.test(err.message),
    );
  });

  it("timeout de 30 s por defecto no corta un arranque de 12 s simulado", async () => {
    // No esperamos 12 s reales: el fake responde a los 60 ms y el
    // timeout por defecto debe dejarlo pasar; el de 40 ms no.
    const spawnFn = () => {
      const child = fakeChild("hang");
      setTimeout(() => child.emit("close", 0), 60);
      return child;
    };
    await ensureSpotdl("python3", { spawnFn });
    __resetSpotdlProbeCacheForTests();
    await assert.rejects(
      () => ensureSpotdl("python3", { timeoutMs: 40, spawnFn }),
      (err) => err.code === "SPOTDL_TIMEOUT",
    );
  });
});
