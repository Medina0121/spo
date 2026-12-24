// test/server.test.js
//
// Tests de la API web (server/) con node:test + fetch contra un
// servidor real en puerto efímero. El engine es un FAKE: emite eventos
// de progreso y escribe archivos falsos, sin descargas reales. Cubre
// el ciclo crear → SSE (vivo + replay) → reporte → ZIP, además de
// 400/404/409, cola de 1 en 1, traversal y limpieza.

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { createJobStore } from "../server/lib/jobStore.js";
import { buildJobReport } from "../server/lib/runner.js";

const PLAYLIST = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
const TRACK = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";

// Fake engine: escribe 1 pista + .lrc + last-run.json y emite el
// ciclo completo de eventos, con pequeñas pausas para que el SSE en
// vivo tenga algo que ver.
function fakeEngine({ fail = false } = {}) {
  return async ({ jobDir, onProgress }) => {
    const emit = (e) => onProgress?.(e);
    emit({ type: "phase", name: "download" });
    emit({ type: "line", text: "▶ Procesando playlist", level: "info" });
    await new Promise((r) => setTimeout(r, 30));
    emit({
      type: "track",
      track: {
        title: "Test Title",
        artists: ["Test Artist"],
        status: "ok",
        source: "official",
        lyrics: true,
        file: "Test Artist - Test Title.opus",
        reason: null,
      },
    });
    emit({ type: "line", text: "  ✔ Encontrada y descargada: Test Artist - Test Title", level: "info" });
    await new Promise((r) => setTimeout(r, 30));
    fs.writeFileSync(path.join(jobDir, "Test Artist - Test Title.opus"), "fake-opus-bytes");
    fs.writeFileSync(path.join(jobDir, "Test Artist - Test Title.lrc"), "[00:01.00] la la\n");
    fs.writeFileSync(
      path.join(jobDir, "last-run.json"),
      JSON.stringify({
        summary: { totalPistas: 1, totalOk: 1, totalFail: 0, lyricsWithProvider: 1 },
        lyricsByFile: { "Test Artist - Test Title.opus": "lrclib" },
        perJob: [{ metadataTracks: [{ name: "Test Title", artists: ["Test Artist"] }] }],
        missingTracks: [],
      }),
    );
    emit({
      type: "summary",
      summary: { total: 1, ok: 1, failed: 0, withLyrics: 1, official: 1, reuploads: 0 },
    });
    await new Promise((r) => setTimeout(r, 30));
    if (fail) throw new Error("el engine explotó");
    return { exitCode: 0 };
  };
}

async function startTestServer(engine) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-server-test-"));
  // [#MEJORAS-13] Disco falso de 100 GB: el tmpfs del sandbox (/tmp, 512 MB)
  // no da para el piso de 100 pistas (500 MB estimados) y el camino A
  // rechazaría todos los POST. En producción la medición es real.
  const { app, jobStore, runner } = createApp({ dataDir, engine, statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }) });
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

async function waitForStatus(base, id, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${base}/api/jobs/${id}`);
    const job = await res.json();
    if (job.status === status) return job;
    if (Date.now() > deadline) {
      throw new Error(`job ${id} no llegó a ${status} (último: ${job.status})`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Lee un stream SSE hasta el evento `done` (o timeout) y devuelve
// todos los eventos parseados.
async function collectSse(url, timeoutMs = 5000) {
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type"), /text\/event-stream/);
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
        if (type && dataRaw !== undefined) {
          events.push({ type, data: JSON.parse(dataRaw) });
        }
        if (type === "done") return events;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignorar */
    }
  }
  return events;
}

describe("POST /api/jobs", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("201 con id/status/position para una playlist", async () => {
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    assert.equal(body.status, "queued");
    assert.equal(body.url, PLAYLIST);
    assert.equal(body.position, 1);
    assert.ok(body.id);
    assert.ok(body.createdAt);
  });

  it("acepta un track y canonicaliza la URL (ignora ?si=...)", async () => {
    const { res, body } = await postJob(srv.base, `${TRACK}?si=abc123`);
    assert.equal(res.status, 201);
    assert.equal(body.url, TRACK);
  });

  it("400 si falta la URL, no es Spotify o es artist (album sí se acepta)", async () => {
    for (const bad of [
      undefined,
      "",
      "https://example.com/no-spotify",
      "https://open.spotify.com/artist/4q3ewBCX7sLwd24euuV69X",
      "not-a-url",
    ]) {
      const { res } = await postJob(srv.base, bad);
      assert.equal(res.status, 400, `esperaba 400 para ${bad}`);
    }
  });
});

describe("ciclo crear → SSE → reporte → ZIP", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("el job termina en done con tracks y summary reconciliados", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    const job = await waitForStatus(srv.base, body.id, "done");
    assert.equal(job.tracks.length, 1);
    assert.deepEqual(job.tracks[0], {
      title: "Test Title",
      artists: ["Test Artist"],
      status: "ok",
      source: "official",
      lyrics: true,
      file: "Test Artist - Test Title.opus",
      reason: null,
      reasonCode: null,
      retryAfterSec: null,
      coverUrl: null,
      progress: 100,
    });
    assert.deepEqual(job.summary, {
      total: 1,
      ok: 1,
      failed: 0,
      withLyrics: 1,
      // [#MEJORAS-18] Sin desglose en el reporte del motor falso: a 0.
      lyricsMissingByReason: { rateLimited: 0, notFound: 0, unknown: 0 },
      official: 1,
      reuploads: 0,
    });
    assert.equal(job.error, null);
    assert.ok(job.startedAt);
    assert.ok(job.finishedAt);
  });

  it("GET /api/jobs lista los jobs con summary", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    await waitForStatus(srv.base, body.id, "done");
    const res = await fetch(`${srv.base}/api/jobs`);
    const list = await res.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, body.id);
    assert.equal(list[0].summary.ok, 1);
  });

  it("SSE en vivo recibe line/track/done, y el replay tras terminar también", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    const live = await collectSse(`${srv.base}/api/jobs/${body.id}/events`);
    const liveTypes = live.map((e) => e.type);
    assert.ok(liveTypes.includes("line"), "falta line en vivo");
    assert.ok(liveTypes.includes("track"), "falta track en vivo");
    assert.equal(live.at(-1).type, "done");
    assert.equal(live.at(-1).data.status, "done");

    // Replay: conectar después de terminar reenvía lo bufferado + done.
    const replay = await collectSse(`${srv.base}/api/jobs/${body.id}/events`);
    assert.ok(replay.some((e) => e.type === "line"));
    assert.ok(replay.some((e) => e.type === "track"));
    assert.equal(replay.at(-1).type, "done");
  });

  it("GET download devuelve un ZIP con el audio, el .lrc y report.json", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    await waitForStatus(srv.base, body.id, "done");
    const res = await fetch(`${srv.base}/api/jobs/${body.id}/download`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /application\/zip/);
    assert.match(res.headers.get("content-disposition"), new RegExp(`spo-${body.id}\\.zip`));
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString(), "PK");
    assert.ok(buf.includes("Test Artist - Test Title.opus"), "falta el audio en el ZIP");
    assert.ok(buf.includes("Test Artist - Test Title.lrc"), "falta el .lrc en el ZIP");
    assert.ok(buf.includes("report.json"), "falta report.json en el ZIP");
  });

  it("GET files sirve audio y .lrc con content-type, y rechaza internos y traversal", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    await waitForStatus(srv.base, body.id, "done");

    const audio = await fetch(`${srv.base}/api/jobs/${body.id}/files/Test%20Artist%20-%20Test%20Title.opus`);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get("content-type"), "audio/ogg");
    assert.equal(await audio.text(), "fake-opus-bytes");

    const lrc = await fetch(`${srv.base}/api/jobs/${body.id}/files/Test%20Artist%20-%20Test%20Title.lrc`);
    assert.equal(lrc.status, 200);
    assert.equal(lrc.headers.get("content-type"), "text/plain; charset=utf-8");

    for (const bad of [
      "state.json",
      "config.json",
      "last-run.json",
      "no-existe.opus",
      "..%2Fstate.json",
      "%2E%2E%2Fstate.json",
    ]) {
      const res = await fetch(`${srv.base}/api/jobs/${body.id}/files/${bad}`);
      assert.ok([400, 404].includes(res.status), `${bad} → ${res.status}, esperaba 400/404`);
    }
  });

  it("404 para job desconocido en detalle, eventos, download y files", async () => {
    // UUID con formato válido pero sin job: 404. Un id con formato
    // inválido ("no-existe") es 400, ver test/server-security.test.js.
    const unknown = "22222222-2222-2222-2222-222222222222";
    for (const p of ["", "/events", "/download", "/files/x.opus"]) {
      const res = await fetch(`${srv.base}/api/jobs/${unknown}${p}`);
      assert.equal(res.status, 404, p);
    }
  });
});

describe("409, cola y errores", () => {
  let srv;
  let releaseSlow;
  let slowStarted;
  beforeEach(async () => {
    slowStarted = 0;
    const slowEngine = async (args) => {
      slowStarted++;
      await new Promise((r) => {
        releaseSlow = r;
      });
      return fakeEngine()(args);
    };
    srv = await startTestServer(slowEngine);
  });
  afterEach(async () => {
    releaseSlow?.();
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("download/files de un job en curso → 409; el segundo job espera en cola", async () => {
    const { body: first } = await postJob(srv.base, PLAYLIST);
    const { body: second } = await postJob(srv.base, TRACK);
    assert.equal(second.position, 2);

    // El primero está corriendo (engine bloqueado), el segundo en cola.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(slowStarted, 1);
    const detail = await (await fetch(`${srv.base}/api/jobs/${second.id}`)).json();
    assert.equal(detail.status, "queued");

    for (const p of ["download", "files/Test%20Artist%20-%20Test%20Title.opus"]) {
      const res = await fetch(`${srv.base}/api/jobs/${first.id}/${p}`);
      assert.equal(res.status, 409, p);
    }

    releaseSlow();
    await waitForStatus(srv.base, first.id, "done");
    // El segundo job también pasa por el slowEngine: hay que liberarlo.
    releaseSlow();
    await waitForStatus(srv.base, second.id, "done");
  });

  it("si el engine lanza, el job queda en error con el mensaje y el ZIP parcial sirve", async () => {
    const srv2 = await startTestServer(fakeEngine({ fail: true }));
    try {
      const { body } = await postJob(srv2.base, PLAYLIST);
      const job = await waitForStatus(srv2.base, body.id, "error");
      assert.equal(job.error, "el engine explotó");
      // El fake escribió archivos antes de lanzar: el ZIP parcial sirve.
      const res = await fetch(`${srv2.base}/api/jobs/${body.id}/download`);
      assert.equal(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.includes("report.json"));
    } finally {
      await srv2.close();
      fs.rmSync(srv2.dataDir, { recursive: true, force: true });
    }
  });
});

describe("buildJobReport", () => {
  it("reconstruye tracks y summary desde last-run.json + disco", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-report-"));
    try {
      fs.writeFileSync(path.join(dir, "A - Uno.opus"), "x");
      fs.writeFileSync(path.join(dir, "A - Uno.lrc"), "[00:01.00] la\n");
      fs.writeFileSync(
        path.join(dir, "last-run.json"),
        JSON.stringify({
          lyricsByFile: { "A - Uno.opus": "lrclib" },
          perJob: [
            {
              metadataTracks: [
                { name: "Uno", artists: ["A"] },
                { name: "Dos", artists: ["B"] },
              ],
            },
          ],
        }),
      );
      const { tracks, summary } = buildJobReport(dir, [
        { title: "Uno", artists: ["A"], status: "ok", source: "official", lyrics: true, file: "A - Uno.opus", reason: null },
      ]);
      assert.equal(tracks.length, 2);
      assert.equal(tracks[0].status, "ok");
      assert.equal(tracks[0].source, "official");
      assert.equal(tracks[0].lyrics, true);
      assert.equal(tracks[1].status, "failed");
      assert.equal(tracks[1].reason, "sin archivo");
      assert.deepEqual(summary, { total: 2, ok: 1, failed: 1, withLyrics: 1, lyricsMissingByReason: { rateLimited: 0, notFound: 0, unknown: 0 }, official: 1, reuploads: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sin last-run.json usa solo las pistas de progreso", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-report-"));
    try {
      const { tracks, summary } = buildJobReport(dir, [
        { title: "X", artists: ["Y"], status: "ok", source: "reupload", lyrics: false, file: "Y - X.mp3", reason: null },
      ]);
      assert.equal(tracks.length, 1);
      assert.equal(summary.reuploads, 1);
      assert.equal(summary.total, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("encuentra audios dentro de la subcarpeta de la colección", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-report-"));
    try {
      fs.mkdirSync(path.join(dir, "Comunes"));
      fs.writeFileSync(path.join(dir, "Comunes", "A - Uno.opus"), "x");
      fs.writeFileSync(path.join(dir, "Comunes", "A - Uno.lrc"), "[00:01.00] la\n");
      fs.writeFileSync(
        path.join(dir, "last-run.json"),
        JSON.stringify({
          lyricsByFile: { "Comunes/A - Uno.opus": "lrclib" },
          perJob: [
            {
              metadataTracks: [{ name: "Uno", artists: ["A"] }],
            },
          ],
        }),
      );
      const { tracks, summary } = buildJobReport(dir, [
        { title: "Uno", artists: ["A"], status: "ok", source: "official", lyrics: true, file: "Comunes/A - Uno.opus", reason: null },
      ]);
      assert.equal(tracks.length, 1);
      assert.equal(tracks[0].status, "ok");
      assert.equal(tracks[0].file, path.join("Comunes", "A - Uno.opus"));
      assert.equal(tracks[0].lyrics, true);
      assert.deepEqual(summary, { total: 1, ok: 1, failed: 0, withLyrics: 1, lyricsMissingByReason: { rateLimited: 0, notFound: 0, unknown: 0 }, official: 1, reuploads: 0 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("jobStore.prune", () => {
  it("borra jobs de más de 7 días y nunca uno en curso", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-prune-"));
    try {
      const store = createJobStore(dataDir);
      const old = store.create(PLAYLIST);
      store.update(old.id, { status: "done", finishedAt: new Date().toISOString() });
      const running = store.create(TRACK); // queda en queued
      // Envejecer el job terminado reescribiendo su state.json.
      const statePath = path.join(dataDir, "jobs", old.id, "state.json");
      const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      state.createdAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
      fs.writeFileSync(statePath, JSON.stringify(state));

      const store2 = createJobStore(dataDir);
      const deleted = store2.prune();
      assert.deepEqual(deleted, [old.id]);
      assert.equal(store2.get(old.id), null);
      assert.ok(store2.get(running.id), "el job en curso no debe borrarse");
      assert.equal(fs.existsSync(path.join(dataDir, "jobs", old.id)), false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("recupera jobs en curso tras reinicio como error", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-prune-"));
    try {
      const store = createJobStore(dataDir);
      const job = store.create(PLAYLIST);
      store.update(job.id, { status: "running", startedAt: new Date().toISOString() });
      const store2 = createJobStore(dataDir);
      const reloaded = store2.get(job.id);
      assert.equal(reloaded.status, "error");
      assert.match(reloaded.error, /reinició/);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
