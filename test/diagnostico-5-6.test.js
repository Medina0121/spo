// [#MEJORAS-5+6] Diagnóstico, hechos juntos.
//
// Ítem 5 — log por job en su carpeta + flush al terminar:
//   Cada job deja su spotify-dl.log en server/data/jobs/<id>/ (archivo
//   del motor, además del log compartido) y está completo al terminar
//   (escritura síncrona + flush del transporte compartido). Se lee sin
//   journalctl: es un archivo en disco, con las líneas del motor y las
//   del runner, y sin sangrado entre jobs.
// Ítem 6 — no tragar errores en embed/Pathfinder, guardar última causa:
//   Cada bail silencioso (embed sin token, álbum 100+) registra la
//   causa en lastMetadataError y, si el fallback también falla, el
//   error final la conserva en errorCode/errorDetail (state.json y
//   last-run.json), sin tokens ni datos sensibles.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import logger from "../src/logger.js";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import { createApp } from "../server/app.js";

const id = (n) => String(n).padStart(22, "A");
const PLAYLIST_ID = "1dBmDDY4ntKwRrP1Cbf07C";
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const ALBUM_ID = "2dBmDDY4ntKwRrP1Cbf07D";
const ALBUM = `https://open.spotify.com/album/${ALBUM_ID}`;
const fakeLogger = { debug() {}, info() {}, warn() {}, error() {} };

// Embed con entidad y N ids de pista; token anónimo opcional.
const embedHtml = ({ entity, trackIds = [], token = "tok-anon-123456" } = {}) => {
  const data = JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } });
  const ids = trackIds.map((t) => `spotify:track:${t}`).join(" ");
  const tok = token ? ` "accessToken":"${token}"` : "";
  return `<script id="__NEXT_DATA__" type="application/json">${data}</script>${tok} ${ids}`;
};
const albumEntity = (trackCount) => ({
  type: "album",
  name: "Álbum grande",
  title: "Álbum grande",
  trackList: Array.from({ length: trackCount }, (_, i) => ({
    uri: `spotify:track:${id(i + 1)}`,
    title: `Pista ${i + 1}`,
    subtitle: "Klasico",
    duration: { milliseconds: 180000 },
  })),
});
const factoryFail = { create: () => ({ run: async () => { throw new Error("spotdl boom"); } }) };
const factoryOk = { create: (args) => ({ run: async () => {
  const tmp = args[args.indexOf("--save-file") + 1];
  fs.writeFileSync(tmp, JSON.stringify([{ name: "X", artists: ["Y"], duration: 1 }]));
} }) };

// --- Ítem 5: logger por job (unitario) ---

describe("logger: archivo por job", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-diag-log-"));
  });
  afterEach(() => {
    logger.clearJobLogFile();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("escribe las líneas del job en su archivo, con nivel y fecha", () => {
    const file = path.join(dir, "spotify-dl.log");
    assert.equal(logger.setJobLogFile(file), true);
    logger.info("arranca el job");
    logger.warn("aviso del motor");
    logger.error("fallo feo");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /\[INFO\] arranca el job/);
    assert.match(text, /\[WARN\] aviso del motor/);
    assert.match(text, /\[ERROR\] fallo feo/);
    assert.match(text, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[INFO\]/m);
  });

  it("clearJobLogFile cierra el archivo: las líneas de después no sangran", () => {
    const file = path.join(dir, "spotify-dl.log");
    logger.setJobLogFile(file);
    logger.info("línea del job 1");
    logger.clearJobLogFile();
    logger.info("línea del job 2");
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /línea del job 1/);
    assert.doesNotMatch(text, /línea del job 2/);
  });

  it("redacta valores secretos del meta (sin tokens en el log)", () => {
    const file = path.join(dir, "spotify-dl.log");
    logger.setJobLogFile(file);
    logger.warn("aviso con meta", { token: "tok-anon-123456", accessToken: "SECRETO", pista: 3 });
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(text, /tok-anon-123456/);
    assert.doesNotMatch(text, /SECRETO/);
    assert.match(text, /\[REDACTED\]/);
    assert.match(text, /"pista":3/);
  });

  it("nunca tumba el job: sin config.json, loguear no lanza", () => {
    const file = path.join(dir, "spotify-dl.log");
    logger.setJobLogFile(file);
    assert.doesNotThrow(() => {
      logger.info("sin pino");
      logger.warn("sin pino");
      logger.error("sin pino");
      logger.debug("sin pino");
    });
    assert.match(fs.readFileSync(file, "utf8"), /sin pino/);
  });

  it("setJobLogFile rechaza rutas inválidas sin lanzar", () => {
    assert.equal(logger.setJobLogFile(""), false);
    assert.equal(logger.setJobLogFile(null), false);
    assert.equal(logger.setJobLogFile(path.join(dir, "blocker", "x.log")) === true, true); // crea dirs
    const blocker = path.join(dir, "blocker-file");
    fs.writeFileSync(blocker, "x");
    assert.equal(logger.setJobLogFile(path.join(blocker, "x.log")), false);
  });
});

// --- Ítem 6: SpotifyMetadata no traga errores ---

describe("SpotifyMetadata: la última causa queda registrada", () => {
  it("embed sin token (playlist 100+): la causa queda en el error final", async () => {
    const events = [];
    const ids100 = Array.from({ length: 100 }, (_, i) => id(i + 1));
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedHtml({ entity: { type: "playlist", name: "Cumbia", title: "Cumbia" }, trackIds: ids100, token: null }) };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger: fakeLogger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(PLAYLIST, null, { onProgress: (e) => events.push(e) }),
      (err) => {
        // El código es el del fallback (spotdl), pero el detalle
        // conserva por qué el camino sin spotdl no pudo.
        assert.equal(err.code, "METADATA_SPOTDL_TIMEOUT");
        assert.match(err.metadataError?.detail ?? "", /token anónimo/);
        // La causa del camino primario ("Embed sin token anónimo")
        // sobrevive en el detalle, junto a la del fallback.
        assert.match(err.metadataError?.detail ?? "", /antes: Embed sin token anónimo/);
        return true;
      },
    );
    assert.ok(
      events.some((e) => e.type === "metadata" && e.step === "embed" && e.status === "failed" && e.code === "METADATA_EMBED_FAILED"),
      "falta el evento failed del embed sin token",
    );
  });

  it("álbum de 100+ pistas: la causa queda registrada, sin error inventado", async () => {
    const ids100 = Array.from({ length: 100 }, (_, i) => id(i + 1));
    const fetchFn = async () => ({
      ok: true,
      text: async () => embedHtml({ entity: albumEntity(100), trackIds: ids100 }),
    });
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger: fakeLogger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(ALBUM),
      (err) => {
        assert.equal(err.code, "METADATA_SPOTDL_TIMEOUT");
        assert.match(err.metadataError?.detail ?? "", /trunca álbumes de 100\+ pistas/);
        return true;
      },
    );
  });

  it("álbum de 100+ y spotdl ok: la causa no sobrevive a un fetch con éxito", async () => {
    const ids100 = Array.from({ length: 100 }, (_, i) => id(i + 1));
    const fetchFn = async () => ({
      ok: true,
      text: async () => embedHtml({ entity: albumEntity(100), trackIds: ids100 }),
    });
    const meta = new SpotifyMetadata({
      processFactory: factoryOk, logger: fakeLogger, fetchFn, attempts: 1, progressMs: 0,
    });
    const tracks = await meta.fetch(ALBUM);
    assert.equal(tracks.length, 1);
    assert.equal(meta.lastMetadataError, null);
  });

  it("Pathfinder 429: status y causa en el error, sin filtrar el token", async () => {
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => `${embedHtml({ entity: { type: "playlist", name: "Cumbia", title: "Cumbia" } })} spotify:track:${id(1)}` };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger: fakeLogger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(PLAYLIST),
      (err) => {
        assert.equal(err.code, "METADATA_PATHFINDER_429");
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_429");
        assert.match(err.metadataError?.detail ?? "", /429/);
        assert.doesNotMatch(err.metadataError?.detail ?? "", /tok-anon-123456/);
        assert.doesNotMatch(err.message, /tok-anon-123456/);
        return true;
      },
    );
  });

  it("timeout del embed: la causa queda en el detalle del error final", async () => {
    const fetchFn = async () => {
      throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger: fakeLogger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(PLAYLIST),
      (err) => {
        assert.equal(err.code, "METADATA_SPOTDL_TIMEOUT");
        assert.match(err.metadataError?.detail ?? "", /timed out/);
        return true;
      },
    );
  });
});

// --- Ítem 5 + 6: runner de punta a punta ---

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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-diag-test-"));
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

describe("runner: log por job y causa en state.json / last-run.json", () => {
  let srv;
  afterEach(async () => {
    logger.clearJobLogFile();
    if (srv) {
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
      srv = null;
    }
  });

  it("job done: su spotify-dl.log existe, completo, sin journalctl", async () => {
    // El motor loguea con el logger real; el runner añade su línea
    // de proxy. Dos jobs seguidos: cada archivo solo tiene sus líneas.
    const engine = async ({ url, onProgress }) => {
      const tag = url.includes("AAAA") ? "JOB-1" : "JOB-2";
      logger.info(`línea del motor ${tag} inicio`);
      onProgress?.({ type: "line", text: `línea SSE ${tag}`, level: "info" });
      logger.warn(`aviso del motor ${tag}`);
      logger.info(`línea del motor ${tag} final`);
      return { exitCode: 0 };
    };
    srv = await startTestServer(engine);
    const { res: r1, body: b1 } = await postJob(srv.base, "https://open.spotify.com/playlist/AAAAAAAAAAAAAAAAAAAAAA");
    assert.equal(r1.status, 201);
    const { res: r2, body: b2 } = await postJob(srv.base, "https://open.spotify.com/playlist/BBBBBBBBBBBBBBBBBBBBBB");
    assert.equal(r2.status, 201);
    await waitForStatus(srv.base, b1.id, "done");
    await waitForStatus(srv.base, b2.id, "done");
    await waitForIdle(srv.runner);

    for (const [jobId, tag, other] of [[b1.id, "JOB-1", "JOB-2"], [b2.id, "JOB-2", "JOB-1"]]) {
      const jobDir = path.join(srv.dataDir, "jobs", jobId);
      const logFile = path.join(jobDir, "spotify-dl.log");
      assert.ok(fs.existsSync(logFile), `falta spotify-dl.log del job ${jobId}`);
      const text = fs.readFileSync(logFile, "utf8");
      // Líneas del motor, incluida la última (nada de cola perdida).
      assert.match(text, new RegExp(`línea del motor ${tag} inicio`));
      assert.match(text, new RegExp(`línea del motor ${tag} final`));
      assert.match(text, new RegExp(`aviso del motor ${tag}`));
      // Línea de cierre propia del runner: el log está completo.
      assert.match(text, new RegExp(`Job terminado: done`));
      // Sin sangrado del otro job.
      assert.doesNotMatch(text, new RegExp(`línea del motor ${other}`));
      // state.json también existe y dice done.
      const state = JSON.parse(fs.readFileSync(path.join(jobDir, "state.json"), "utf8"));
      assert.equal(state.status, "done");
    }
  });

  it("job failed: el log tiene la línea previa y la del error final", async () => {
    const engine = async () => {
      logger.info("línea del motor antes del fallo");
      throw new Error("boom del motor");
    };
    srv = await startTestServer(engine);
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "error");
    await waitForIdle(srv.runner);
    assert.equal(job.errorCode, "JOB_FAILED");
    const jobDir = path.join(srv.dataDir, "jobs", body.id);
    const logFile = path.join(jobDir, "spotify-dl.log");
    assert.ok(fs.existsSync(logFile), "falta spotify-dl.log del job fallido");
    const text = fs.readFileSync(logFile, "utf8");
    assert.match(text, /línea del motor antes del fallo/);
    assert.match(text, /boom del motor/);
    const state = JSON.parse(fs.readFileSync(path.join(jobDir, "state.json"), "utf8"));
    assert.equal(state.status, "error");
    assert.equal(state.errorCode, "JOB_FAILED");
  });

  it("429 de metadata: la causa sobrevive en state.json y last-run.json", async () => {
    const engine = async ({ jobDir, onProgress }) => {
      logger.warn("  No se pudieron leer metadatos: Pathfinder HTTP 429");
      onProgress?.({ type: "metadata", step: "pathfinder", status: "failed", code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" });
      fs.writeFileSync(path.join(jobDir, "last-run.json"), JSON.stringify({
        summary: { totalPistas: 0, totalOk: 0, totalFail: 0 },
        perJob: [{ metadataTracks: [], metadataOk: false, metadataError: { code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" } }],
        metadataError: { code: "METADATA_PATHFINDER_429", detail: "Pathfinder HTTP 429" },
        errorCode: "METADATA_PATHFINDER_429",
        errorDetail: "Pathfinder HTTP 429",
        missingTracks: [],
      }));
      return { exitCode: 1 };
    };
    srv = await startTestServer(engine);
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    await waitForIdle(srv.runner);
    assert.equal(job.errorCode, "METADATA_PATHFINDER_429");
    assert.match(job.errorDetail ?? "", /429/);
    const jobDir = path.join(srv.dataDir, "jobs", body.id);
    const state = JSON.parse(fs.readFileSync(path.join(jobDir, "state.json"), "utf8"));
    assert.equal(state.errorCode, "METADATA_PATHFINDER_429");
    assert.match(state.errorDetail ?? "", /429/);
    const lastRun = JSON.parse(fs.readFileSync(path.join(jobDir, "last-run.json"), "utf8"));
    assert.equal(lastRun.errorCode, "METADATA_PATHFINDER_429");
    assert.match(lastRun.errorDetail ?? "", /429/);
    // Y el log del job también tiene la línea del 429.
    const text = fs.readFileSync(path.join(jobDir, "spotify-dl.log"), "utf8");
    assert.match(text, /Pathfinder HTTP 429/);
  });
});
