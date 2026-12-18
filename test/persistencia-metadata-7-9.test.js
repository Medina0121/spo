// [#MEJORAS-7+9] Persistencia de metadata, hechos juntos, más el
// arreglo del cierre (0/0) descubierto en producción.
//
// Ítem 7 — caché compartida entre jobs del servidor:
//   Antes, el runner fijaba paths.log a la carpeta del job y el
//   orquestador creaba ahí los cachés de metadata/search: cada job
//   estrenaba cachés vacíos y un reintento volvía a leer toda la
//   metadata desde cero. Ahora paths.cache apunta a
//   server/data/cache/ (compartida) y los chunks ya leídos sobreviven
//   entre jobs; en el CLI paths.cache cae a paths.log (como hoy).
// Ítem 9 — progreso parcial de Pathfinder:
//   Antes, #fetchPlaylistPathfinder paginaba TODA la lista en memoria
//   y solo cacheaba los chunks al final: un 429 a mitad perdía todas
//   las páginas ya mapeadas. Ahora cada página se persiste al
//   mapearla (misma TTL volátil de 30 min que los chunks) y el
//   reintento reanuda desde la página siguiente, en los dos caminos
//   de paginación (lista completa y solo-IDs del fallback).
// Arreglo 0/0 — la línea "Job terminado" decía (0/0 pistas) aunque
//   el job fuera 15/15: usaba summary.totalOk/totalPistas (nombres
//   del reporte del motor), pero el resumen que le llega es el
//   normalizado de buildJobReport, que trae total/ok.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import logger from "../src/logger.js";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import PersistentCache from "../src/utils/PersistentCache.js";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";
import { createApp } from "../server/app.js";
import { realEngine, resolveSharedCacheDir, REPO_ROOT } from "../server/lib/runner.js";

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const PLAYLIST = "https://open.spotify.com/playlist/AAAAAAAAAAAAAAAAAAAAAA";
const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// Embed con entidad y N ids de pista; token anónimo opcional.
const embedHtml = ({ entity, trackIds = [], token = "tok-anon" } = {}) => {
  const data = JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } });
  const ids = trackIds.map((t) => `spotify:track:${t}`).join(" ");
  const tok = token ? ` "accessToken":"${token}"` : "";
  return `<script id="__NEXT_DATA__" type="application/json">${data}</script>${tok} ${ids}`;
};
const pfItem = (n) => ({ itemV2: { data: { uri: `spotify:track:${id(n)}`, name: `T${n}`, artists: { items: [{ profile: { name: "X" } }] }, albumOfTrack: { name: "A", artists: { items: [] }, coverArt: { sources: [] } }, trackDuration: { totalMilliseconds: 180000 } } } });
const makeCache = (dir) => new PersistentCache({ filePath: path.join(dir, "metadata-cache.json"), logger: silentLogger, ttlMs: 86400000 });
const factoryFail = { create: () => ({ run: async () => { throw new Error("spotdl no disponible"); } }) };
const factoryOk = (counter) => ({ create: (args) => ({ run: async () => {
  if (counter) counter.calls++;
  const urls = args.slice(1, args.indexOf("--save-file"));
  const tmp = args[args.indexOf("--save-file") + 1];
  fs.writeFileSync(tmp, JSON.stringify(urls.map((u) => ({ name: u, artists: ["X"], duration: 1 }))));
} }) });

// --- Ítem 7: caché compartida ---

describe("ítem 7: caché compartida entre jobs", () => {
  it("reintento de la misma playlist reutiliza los chunks sin volver a leerlos", async () => {
    const dir = tmpDir("spo-cache7-");
    // Embed SIN entidad ni token: el primario falla y el fallback
    // (#fetchChunked) lee los 30 IDs y los resuelve con spotdl save.
    const ids30 = Array.from({ length: 30 }, (_, i) => id(i + 1));
    const fetchFn = async () => ({ ok: true, text: async () => ids30.map((t) => `spotify:track:${t}`).join(" ") });
    const counter = { calls: 0 };
    const cache1 = makeCache(dir);
    const meta1 = new SpotifyMetadata({ processFactory: factoryOk(counter), logger: silentLogger, diskCache: cache1, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks1 = await meta1.fetch(PLAYLIST);
    assert.equal(tracks1.length, 30);
    assert.equal(counter.calls, 2); // 2 chunks de 25
    // Segunda instancia, MISMO archivo de caché: simula otro job.
    const cache2 = makeCache(dir);
    let networkCalls = 0;
    const meta2 = new SpotifyMetadata({
      processFactory: { create: () => { throw new Error("no se debe llamar a spotdl"); } },
      logger: silentLogger,
      diskCache: cache2,
      fetchFn: async () => { networkCalls++; throw new Error("no se debe pegar a la red"); },
      chunkSize: 25, attempts: 1, progressMs: 0,
    });
    const tracks2 = await meta2.fetch(PLAYLIST);
    assert.equal(tracks2.length, 30);
    assert.equal(networkCalls, 0);
    assert.equal(counter.calls, 2); // ni un spotdl save más
    // Los chunks quedaron persistidos en el archivo de caché.
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "metadata-cache.json"), "utf8"));
    const keys = Object.keys(raw.entries ?? {});
    assert.ok(keys.some((k) => k.includes("::chunk::")), "faltan entradas de chunk en el caché");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("paths.cache sin configurar cae a paths.log; configurada se respeta", () => {
    const base = tmpDir("spo-cfg7-");
    const musicDir = path.join(base, "music");
    const logDir = path.join(base, "log");
    const cfgPath1 = path.join(base, "c1.json");
    fs.writeFileSync(cfgPath1, JSON.stringify({ paths: { music: musicDir, log: logDir } }));
    const c1 = new Config({ configPath: cfgPath1 });
    assert.equal(c1.get("paths.cache"), c1.get("paths.log"));
    const cacheDir = path.join(base, "cache");
    const cfgPath2 = path.join(base, "c2.json");
    fs.writeFileSync(cfgPath2, JSON.stringify({ paths: { music: musicDir, log: logDir, cache: cacheDir } }));
    const c2 = new Config({ configPath: cfgPath2 });
    assert.equal(c2.get("paths.cache"), cacheDir);
    assert.ok(fs.existsSync(cacheDir));
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("realEngine fija paths.cache a la carpeta compartida en el config del job", async () => {
    const jobDir = tmpDir("spo-job7-");
    const shared = tmpDir("spo-shared7-");
    let captured = null;
    const fakeRun = async (urls, { config }) => { captured = config; return { exitCode: 0 }; };
    await realEngine({
      url: PLAYLIST, jobDir,
      _run: fakeRun, sharedCacheDir: shared,
    });
    assert.ok(captured);
    assert.equal(captured.get("paths.cache"), shared);
    assert.equal(captured.get("paths.log"), jobDir);
    assert.ok(fs.existsSync(shared));
    // Resolución de la default (sin tocar el repo real).
    assert.equal(resolveSharedCacheDir({ dataDir: "/tmp/spo-data" }), path.join("/tmp/spo-data", "cache"));
    assert.equal(resolveSharedCacheDir(), path.join(REPO_ROOT, "server", "data", "cache"));
    fs.rmSync(jobDir, { recursive: true, force: true });
    fs.rmSync(shared, { recursive: true, force: true });
  });

  it("run() con paths.cache: la metadata sale de la carpeta compartida, no de la de logs", async () => {
    const base = tmpDir("spo-run7-");
    const musicDir = path.join(base, "music");
    const logDir = path.join(base, "log");
    const cacheDir = path.join(base, "cache");
    const configPath = path.join(base, "config.json");
    fs.writeFileSync(configPath, JSON.stringify({
      paths: { music: musicDir, log: logDir, cache: cacheDir },
      spotify: { enrich_metadata_deezer: false },
    }));
    // Siembra la lista entera en la caché compartida: el run debe leerla
    // de ahí sin pegar a la red (la metadata real la usa tal cual).
    fs.mkdirSync(cacheDir, { recursive: true });
    const seed = new PersistentCache({ filePath: path.join(cacheDir, "metadata-cache.json"), logger: silentLogger, ttlMs: 86400000 });
    seed.set(PLAYLIST, [{ name: "Tema Cache", artists: ["Artista Cache"], album: "Álbum", duration: 180, isrc: "MX0000000001", url: "https://open.spotify.com/track/AAAAAAAAAAAAAAAAAAAAAA", cover_url: null }], { ttlMs: 30 * 60 * 1000 });
    seed.save();
    const config = new Config({ configPath });
    assert.equal(config.get("paths.cache"), cacheDir);
    const fakeFallback = {
      probeUrl: async () => null,
      download: async () => null,
      searchAndDownload: async () => ({ file: null }),
      retagAudio: () => ({}),
    };
    const result = await run([PLAYLIST], {
      config,
      deps: { skipDependencyChecks: true, fallback: fakeFallback },
    });
    assert.equal(typeof result.exitCode, "number");
    // El reporte trae la pista sembrada: el run la leyó de la caché
    // compartida, y ningún archivo de caché nació en la carpeta de logs.
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.ok(JSON.stringify(report).includes("Tema Cache"), "el run no usó la metadata de la caché compartida");
    assert.ok(fs.existsSync(path.join(cacheDir, "metadata-cache.json")));
    assert.ok(!fs.existsSync(path.join(logDir, "metadata-cache.json")), "metadata-cache.json no debe estar en la carpeta de logs");
    fs.rmSync(base, { recursive: true, force: true });
  });
});

// --- Ítem 9: progreso parcial de Pathfinder ---

describe("ítem 9: progreso parcial de Pathfinder", () => {
  it("429 a mitad: el reintento reanuda desde la página siguiente sin repetir las ya mapeadas", async () => {
    const dir = tmpDir("spo-pf9-");
    const cache = makeCache(dir);
    const TOTAL = 250;
    const calls = { pages: {} };
    let failAt200 = true;
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedHtml({ entity: { type: "playlist", name: "Grande" } }) };
      }
      const offset = JSON.parse(opts.body).variables.offset;
      calls.pages[offset] = (calls.pages[offset] ?? 0) + 1;
      if (failAt200 && offset === 200) return { ok: false, status: 429, json: async () => ({}) };
      const n = Math.min(100, TOTAL - offset);
      const items = Array.from({ length: n }, (_, i) => pfItem(offset + i + 1));
      return { ok: true, json: async () => ({ data: { playlistV2: { content: { items, totalCount: TOTAL } } } }) };
    };
    const meta1 = new SpotifyMetadata({ processFactory: factoryFail, logger: silentLogger, diskCache: cache, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    await assert.rejects(
      () => meta1.fetch(PLAYLIST),
      (err) => {
        assert.equal(err.code, "METADATA_PATHFINDER_429");
        return true;
      },
    );
    assert.deepEqual(calls.pages, { 0: 1, 100: 1, 200: 1 });
    // Segundo intento: mismo archivo de caché, nueva instancia.
    failAt200 = false;
    const events = [];
    const cache2 = makeCache(dir);
    const meta2 = new SpotifyMetadata({ processFactory: factoryFail, logger: silentLogger, diskCache: cache2, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks = await meta2.fetch(PLAYLIST, null, { onProgress: (e) => events.push(e) });
    assert.equal(tracks.length, TOTAL);
    // Las páginas 0 y 100 no se volvieron a pedir; solo la 200.
    assert.deepEqual(calls.pages, { 0: 1, 100: 1, 200: 2 });
    const cachedPages = events.filter((e) => e.step === "pathfinder" && e.status === "page" && e.cached);
    assert.equal(cachedPages.length, 2);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("el camino de solo-IDs (fallback) también reanuda sus páginas tras un 429", async () => {
    const dir = tmpDir("spo-pf9b-");
    const cache = makeCache(dir);
    const TOTAL = 250;
    const calls = { pages: {} };
    let failAt200 = true;
    // Embed SIN entidad (el primario falla) pero con 100 IDs y token:
    // el fallback pagina el resto vía Pathfinder.
    const ids100 = Array.from({ length: 100 }, (_, i) => id(i + 1));
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => `${ids100.map((t) => `spotify:track:${t}`).join(" ")} "accessToken":"tok-anon"` };
      }
      const offset = JSON.parse(opts.body).variables.offset;
      calls.pages[offset] = (calls.pages[offset] ?? 0) + 1;
      if (failAt200 && offset === 200) return { ok: false, status: 429, json: async () => ({}) };
      const n = Math.min(100, TOTAL - offset);
      const items = Array.from({ length: n }, (_, i) => pfItem(offset + i + 1));
      return { ok: true, json: async () => ({ data: { playlistV2: { content: { items, totalCount: TOTAL } } } }) };
    };
    const counter = { calls: 0 };
    const meta1 = new SpotifyMetadata({ processFactory: factoryFail, logger: silentLogger, diskCache: cache, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    // El primer intento falla: el primario cae por falta de entidad y el
    // fallback pierde la página 200 con 429 (la causa que manda en el
    // error final es la del primario, diseño del ítem 6; aquí lo que
    // importa es que el fallo fue antes de los chunks).
    await assert.rejects(() => meta1.fetch(PLAYLIST));
    assert.deepEqual(calls.pages, { 100: 1, 200: 1 });
    assert.equal(counter.calls, 0); // el fallo fue antes de los chunks
    // Segundo intento: la página 100 sale del caché, solo se pide la 200.
    failAt200 = false;
    const cache2 = makeCache(dir);
    const meta2 = new SpotifyMetadata({ processFactory: factoryOk(counter), logger: silentLogger, diskCache: cache2, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks = await meta2.fetch(PLAYLIST);
    assert.equal(tracks.length, TOTAL);
    assert.deepEqual(calls.pages, { 100: 1, 200: 2 });
    assert.equal(counter.calls, 10); // 250 pistas en chunks de 25
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// --- Arreglo 0/0 + cableado del runner (punta a punta) ---

async function postJob(base, url) {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  return { res, body: await res.json() };
}
async function getJob(base, jobId) {
  return (await fetch(`${base}/api/jobs/${jobId}`)).json();
}
async function waitForStatus(base, jobId, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(base, jobId);
    if (job.status === status) return job;
    if (Date.now() > deadline) throw new Error(`job ${jobId} no llegó a ${status} (último: ${job.status})`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
async function waitForIdle(runner, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!runner.isBusy()) return;
    if (Date.now() > deadline) throw new Error("el runner no quedó libre");
    await new Promise((r) => setTimeout(r, 25));
  }
}
// Preflight falso: el embed siempre responde válido (2 pistas), para
// que el POST no dependa de la red real de Spotify.
const preflightOk = async () => ({
  ok: true,
  text: async () => embedHtml({ entity: { type: "playlist", name: "Cumbia", title: "Cumbia" }, trackIds: [id(1), id(2)] }),
});

async function startTestServer(engine) {
  const dataDir = tmpDir("spo-persist-test-");
  const { app, jobStore, runner } = createApp({ dataDir, engine, metadataFetchFn: preflightOk });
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

describe("runner: caché compartida y cierre con conteos reales", () => {
  let srv;
  afterEach(async () => {
    logger.clearJobLogFile();
    if (srv) {
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
      srv = null;
    }
  });

  it("createApp pasa <dataDir>/cache al runner y el engine lo recibe", async () => {
    const captured = {};
    const engine = async (args) => { captured.sharedCacheDir = args.sharedCacheDir; return { exitCode: 0 }; };
    srv = await startTestServer(engine);
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    await waitForStatus(srv.base, body.id, "done");
    await waitForIdle(srv.runner);
    assert.equal(captured.sharedCacheDir, path.join(srv.dataDir, "cache"));
    // La carpeta la crea realEngine al arrancar el job (ver test de
    // realEngine); con engine falso solo se verifica que llega la ruta.
  });

  it("la línea de cierre lleva los conteos reales del job (no 0/0)", async () => {
    const engine = async ({ onProgress }) => {
      for (let i = 1; i <= 15; i++) {
        onProgress?.({ type: "track", track: { title: `Tema ${i}`, artists: ["Artista"], status: "ok", source: "official", lyrics: true, file: null, progress: 100 } });
      }
      return { exitCode: 0 };
    };
    srv = await startTestServer(engine);
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "done");
    await waitForIdle(srv.runner);
    assert.deepEqual({ total: job.summary?.total, ok: job.summary?.ok }, { total: 15, ok: 15 });
    const text = fs.readFileSync(path.join(srv.dataDir, "jobs", body.id, "spotify-dl.log"), "utf8");
    assert.match(text, /Job terminado: done \(15\/15 pistas\)/);
    assert.doesNotMatch(text, /Job terminado: done \(0\/0 pistas\)/);
  });
});
