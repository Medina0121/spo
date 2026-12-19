// [#MEJORAS-8] Cancelar un job (endpoint).
//
// POST /api/jobs/:id/cancel (POST y no DELETE: no borra el job ni sus
// archivos; es una acción, no un borrado de recurso):
//   - 404 si el job no existe; 409 si ya es terminal.
//   - En curso: aborta el run (signal + matar hijos), el job queda
//     `cancelled` con JOB_CANCELLED y la línea de cierre del log trae
//     los conteos reales; la cola se libera para el siguiente job.
//   - En cola: se finaliza en el acto (la respuesta ya trae
//     `cancelled`) sin tocar el log del job en curso.
//   - La carpeta del job y sus archivos quedan intactos: lo parcial
//     se descarga como en un job failed.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import logger from "../src/logger.js";
import { createApp } from "../server/app.js";

const id = (n) => String(n).padStart(22, "A");
const playlist = (letter) =>
  `https://open.spotify.com/playlist/${letter.repeat(22)}`;

const embedHtml = ({ entity, trackIds = [] } = {}) => {
  const data = JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } });
  const ids = trackIds.map((t) => `spotify:track:${t}`).join(" ");
  return `<script id="__NEXT_DATA__" type="application/json">${data}</script> "accessToken":"tok-anon" ${ids}`;
};
// Preflight falso: el embed siempre responde válido (2 pistas), para
// que el POST no dependa de la red real de Spotify.
const preflightOk = async () => ({
  ok: true,
  text: async () =>
    embedHtml({
      entity: { type: "playlist", name: "Cumbia", title: "Cumbia" },
      trackIds: [id(1), id(2)],
    }),
});

async function startTestServer(engine) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cancel-test-"));
  const { app, jobStore, runner } = createApp({
    dataDir,
    engine,
    metadataFetchFn: preflightOk,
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

async function cancelJob(base, jobId) {
  const res = await fetch(`${base}/api/jobs/${jobId}/cancel`, {
    method: "POST",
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
    if (Date.now() > deadline)
      throw new Error(`job ${jobId} no llegó a ${status} (último: ${job.status})`);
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

// Motor que espera al aborto y, antes, emite 2 pistas (1 ok, 1 failed)
// y escribe el audio de la ok en la carpeta del job: los conteos del
// cierre tienen que ser reales (1/2), no (0/0).
function hangingEngineWithTracks({ sawAbort } = {}) {
  return async ({ jobDir, onProgress, signal }) => {
    fs.writeFileSync(path.join(jobDir, "Tema 1.opus"), "audio falso");
    onProgress({
      type: "track",
      track: { title: "Tema 1", artists: ["Artista"], status: "ok", file: "Tema 1.opus" },
    });
    onProgress({
      type: "track",
      track: { title: "Tema 2", artists: ["Artista"], status: "failed", reason: "sin archivo" },
    });
    await new Promise((resolve) => {
      if (signal.aborted) return resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    if (sawAbort) sawAbort.aborted = signal.aborted;
    return { exitCode: 0 };
  };
}

describe("server: POST /api/jobs/:id/cancel", () => {
  let srv;
  afterEach(async () => {
    logger.clearJobLogFile();
    if (srv) {
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
      srv = null;
    }
  });

  it("cancelar un job en curso: queda cancelled con JOB_CANCELLED y cierre (1/2 pistas)", async () => {
    const sawAbort = { aborted: false };
    srv = await startTestServer(hangingEngineWithTracks({ sawAbort }));
    const { res, body } = await postJob(srv.base, playlist("A"));
    assert.equal(res.status, 201);
    await waitForStatus(srv.base, body.id, "running");
    const cancel = await cancelJob(srv.base, body.id);
    assert.equal(cancel.res.status, 200);
    assert.equal(cancel.body.id, body.id);
    const job = await waitForStatus(srv.base, body.id, "cancelled");
    assert.equal(job.errorCode, "JOB_CANCELLED");
    assert.match(job.errorDetail, /cancelado/);
    assert.equal(job.finishedAt != null, true);
    assert.deepEqual(
      { total: job.summary.total, ok: job.summary.ok, failed: job.summary.failed },
      { total: 2, ok: 1, failed: 1 },
    );
    assert.equal(sawAbort.aborted, true);
    await waitForIdle(srv.runner);
    // Línea de cierre del log por job con los conteos reales.
    const text = fs.readFileSync(
      path.join(srv.dataDir, "jobs", body.id, "spotify-dl.log"),
      "utf8",
    );
    assert.match(text, /Job terminado: cancelled \(1\/2 pistas\)/);
    // La carpeta y sus archivos quedan intactos.
    assert.ok(fs.existsSync(path.join(srv.dataDir, "jobs", body.id, "Tema 1.opus")));
    const state = JSON.parse(
      fs.readFileSync(path.join(srv.dataDir, "jobs", body.id, "state.json"), "utf8"),
    );
    assert.equal(state.status, "cancelled");
    assert.equal(state.errorCode, "JOB_CANCELLED");
  });

  it("lo parcial de un job cancelado se puede descargar (files/ ya no da 409)", async () => {
    srv = await startTestServer(hangingEngineWithTracks());
    const { body } = await postJob(srv.base, playlist("A"));
    await waitForStatus(srv.base, body.id, "running");
    await cancelJob(srv.base, body.id);
    await waitForStatus(srv.base, body.id, "cancelled");
    const res = await fetch(
      `${srv.base}/api/jobs/${body.id}/files/${encodeURIComponent("Tema 1.opus")}`,
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "audio falso");
  });

  it("cancelar un job en curso libera la cola: el siguiente corre y termina done", async () => {
    let calls = 0;
    const engine = async ({ signal, url }) => {
      calls++;
      // Primer job: se queda esperando al aborto; el segundo termina.
      if (url.includes("A".repeat(22))) {
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return { exitCode: 0 };
    };
    srv = await startTestServer(engine);
    const first = await postJob(srv.base, playlist("A"));
    assert.equal(first.res.status, 201);
    const second = await postJob(srv.base, playlist("B"));
    assert.equal(second.res.status, 201);
    assert.equal(second.body.position, 2);
    await waitForStatus(srv.base, first.body.id, "running");
    const cancel = await cancelJob(srv.base, first.body.id);
    assert.equal(cancel.res.status, 200);
    await waitForStatus(srv.base, first.body.id, "cancelled");
    const done = await waitForStatus(srv.base, second.body.id, "done");
    assert.equal(done.status, "done");
    assert.equal(calls, 2);
    await waitForIdle(srv.runner);
  });

  it("cancelar un job en cola: queda cancelled en el acto, sin tocar el job en curso", async () => {
    const engine = async ({ signal }) => {
      await new Promise((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { exitCode: 0 };
    };
    srv = await startTestServer(engine);
    const first = await postJob(srv.base, playlist("A"));
    assert.equal(first.res.status, 201);
    const second = await postJob(srv.base, playlist("B"));
    assert.equal(second.res.status, 201);
    assert.equal(second.body.position, 2);
    await waitForStatus(srv.base, first.body.id, "running");
    // La respuesta ya trae `cancelled`: la cancelación en cola es
    // síncrona, no hay finalización que esperar.
    const cancel = await cancelJob(srv.base, second.body.id);
    assert.equal(cancel.res.status, 200);
    assert.equal(cancel.body.status, "cancelled");
    assert.equal(cancel.body.errorCode, "JOB_CANCELLED");
    assert.equal(cancel.body.summary.total, 0);
    // Segunda cancelación: 409, ya es terminal.
    const again = await cancelJob(srv.base, second.body.id);
    assert.equal(again.res.status, 409);
    assert.equal(again.body.status, "cancelled");
    // El job en curso sigue corriendo y su log no tiene la línea de
    // cierre del cancelado en cola (sin sangrado del logger).
    const running = await getJob(srv.base, first.body.id);
    assert.equal(running.status, "running");
    const firstLog = fs.readFileSync(
      path.join(srv.dataDir, "jobs", first.body.id, "spotify-dl.log"),
      "utf8",
    );
    assert.doesNotMatch(firstLog, /Job terminado: cancelled \(0\/0 pistas\)/);
    // El cancelado en cola sí tiene su log con el cierre (0/0 reales:
    // nunca corrió).
    const secondLog = fs.readFileSync(
      path.join(srv.dataDir, "jobs", second.body.id, "spotify-dl.log"),
      "utf8",
    );
    assert.match(secondLog, /Job terminado: cancelled \(0\/0 pistas\)/);
    // Limpieza: cancelar el job en curso para que el runner quede libre.
    await cancelJob(srv.base, first.body.id);
    await waitForStatus(srv.base, first.body.id, "cancelled");
    await waitForIdle(srv.runner);
  });

  it("cancelar un job terminal: 409", async () => {
    srv = await startTestServer(async () => ({ exitCode: 0 }));
    const { body } = await postJob(srv.base, playlist("A"));
    await waitForStatus(srv.base, body.id, "done");
    const cancel = await cancelJob(srv.base, body.id);
    assert.equal(cancel.res.status, 409);
    assert.equal(cancel.body.status, "done");
    await waitForIdle(srv.runner);
  });

  it("cancelar un job inexistente: 404", async () => {
    srv = await startTestServer(async () => ({ exitCode: 0 }));
    const cancel = await cancelJob(srv.base, crypto.randomUUID());
    assert.equal(cancel.res.status, 404);
  });

  it("cancelar con id mal formado: 400 (el router valida el UUID antes)", async () => {
    srv = await startTestServer(async () => ({ exitCode: 0 }));
    const cancel = await cancelJob(srv.base, "no-es-un-uuid");
    assert.equal(cancel.res.status, 400);
  });
});
