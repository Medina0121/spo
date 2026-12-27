// test/splay-api-v2-valy.test.js
//
// API v2 para S!Play: capabilities, operaciones
// download/check/refresh/repair con metadata fresca inyectada,
// idempotencia, dedupe activa, dueño por principal (varios códigos)
// y compatibilidad del job clásico {url}. Sin red real: preflight,
// metadata y letras son fakes; el engine fake escribe archivos y
// registra el onlySongIds que recibió.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { validateOperationBody, buildPlan } from "../server/lib/apiV2.js";

const PLAYLIST_ID = "P".repeat(22);
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const songId = (n) => `S${String(n).padStart(21, "0")}`;

const freshTracks = () => [
  { name: "Uno", artists: ["Artista"], artist: "Artista", album_name: "Disco", duration: 200, song_id: songId(1), list_name: "Cumbia", cover_url: "https://i.scdn.co/x.jpg" },
  { name: "Dos", artists: ["Artista"], artist: "Artista", album_name: "Disco", duration: 210, song_id: songId(2), list_name: "Cumbia", cover_url: null },
  { name: "Tres", artists: ["Artista"], artist: "Artista", album_name: "Disco", duration: 220, song_id: songId(3), list_name: "Cumbia", cover_url: null },
];

const preflightOk = async () => ({
  ok: true,
  text: async () =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: { pageProps: { state: { data: { entity: { type: "playlist", name: "Cumbia" } } } } },
    })}</script> spotify:track:${songId(1)} spotify:track:${songId(2)} spotify:track:${songId(3)}`,
});

// Engine fake: descarga solo los onlySongIds pedidos (o todas en
// clásico), escribe audio + .lrc en la subcarpeta y last-run.json.
const makeEngine = (calls) => async ({ jobDir, onProgress, onlySongIds }) => {
  calls.push({ onlySongIds: onlySongIds ? [...onlySongIds] : null });
  const wanted = freshTracks().filter(
    (t) => !onlySongIds || onlySongIds.has(t.song_id),
  );
  const dir = path.join(jobDir, "Cumbia");
  fs.mkdirSync(dir, { recursive: true });
  for (const t of wanted) {
    const base = `Artista - ${t.name}`;
    fs.writeFileSync(path.join(dir, `${base}.opus`), "fake-opus");
    fs.writeFileSync(path.join(dir, `${base}.lrc`), "[00:01.00] la\n");
    onProgress?.({
      type: "track",
      track: { title: t.name, artists: ["Artista"], status: "ok", source: "official", lyrics: true, file: `Cumbia/${base}.opus`, progress: 100 },
    });
  }
  fs.writeFileSync(
    path.join(jobDir, "last-run.json"),
    JSON.stringify({
      lyricsByFile: {},
      missingTracks: [],
      perJob: [{ collectionName: "Cumbia", source: PLAYLIST, metadataTracks: wanted }],
    }),
  );
  fs.writeFileSync(
    path.join(jobDir, "quality-report.json"),
    JSON.stringify({
      run: {
        details: wanted.map((t) => ({
          file: `Cumbia/Artista - ${t.name}.opus`,
          codec: "opus",
          bitrateKbps: 141,
          duration: t.duration,
        })),
      },
    }),
  );
  return { exitCode: 0 };
};

const makeLyrics = (calls, { plain = false } = {}) =>
  async ({ track, outputDir, basename }) => {
    calls.push(track.song_id);
    const file = path.join(outputDir, plain ? `${basename}.lyrics.txt` : `${basename}.lrc`);
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(file, plain ? "letra plana\n" : "[00:01.00] la\n");
    return { provider: "lrclib", path: file, plain, noLyricsReason: null };
  };

const startServer = async ({ accessCodes, lyricsPlain = false } = {}) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-v2-test-"));
  const engineCalls = [];
  const lyricsCalls = [];
  const metadataCalls = [];
  const { app, jobStore, runner } = createApp({
    dataDir,
    engine: makeEngine(engineCalls),
    metadataFetchFn: preflightOk,
    statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }),
    ...(accessCodes ? { accessCodes } : {}),
    operationDeps: {
      fetchMetadata: async (url, { onProgress } = {}) => {
        metadataCalls.push(url);
        onProgress?.({ type: "metadata", step: "metadata", status: "ok", count: 3 });
        return freshTracks();
      },
      fetchLyrics: makeLyrics(lyricsCalls, { plain: lyricsPlain }),
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    dataDir,
    jobStore,
    runner,
    engineCalls,
    lyricsCalls,
    metadataCalls,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
};

const post = async (base, body, code) => {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(code ? { "x-spo-access-code": code } : {}),
    },
    body: JSON.stringify(body),
  });
  return { res, body: await res.json() };
};

const get = async (base, route, code) => {
  const res = await fetch(`${base}${route}`, {
    headers: code ? { "x-spo-access-code": code } : {},
  });
  return { res, body: await res.json().catch(() => null) };
};

const waitTerminal = async (base, id, code) => {
  const deadline = Date.now() + 8000;
  for (;;) {
    const { body } = await get(base, `/api/jobs/${id}`, code);
    if (["done", "failed", "error", "cancelled"].includes(body.status)) return body;
    if (Date.now() > deadline) throw new Error(`job ${id} no terminó: ${body.status}`);
    await new Promise((r) => setTimeout(r, 30));
  }
};

const v2 = (operation) => ({ url: PLAYLIST, apiVersion: 2, operation });

describe("API v2 validación pura", () => {
  it("rechaza claves desconocidas, topes y acciones inválidas con errorCode", () => {
    assert.equal(validateOperationBody({ url: PLAYLIST, apiVersion: 2, operation: { kind: "check", knownTracks: [], extra: 1 } }).errorCode, "INVALID_OPERATION");
    assert.equal(validateOperationBody(v2({ kind: "check" })).errorCode, "INVALID_KNOWN_TRACKS");
    assert.equal(
      validateOperationBody(v2({ kind: "check", knownTracks: Array.from({ length: 1001 }, (_, i) => ({ songId: songId(i + 1), audio: true, lyrics: "synced" })) })).errorCode,
      "KNOWN_TRACKS_TOO_MANY",
    );
    assert.equal(validateOperationBody(v2({ kind: "repair", actions: [] })).errorCode, "INVALID_ACTIONS");
    assert.equal(
      validateOperationBody(v2({ kind: "repair", actions: Array.from({ length: 101 }, (_, i) => ({ type: "lyrics", songId: songId(i + 1) })) })).errorCode,
      "ACTIONS_TOO_MANY",
    );
    assert.equal(validateOperationBody(v2({ kind: "download", knownTracks: [{ songId: songId(1), audio: true, lyrics: "synced", path: "/etc" }] })).errorCode, "INVALID_KNOWN_TRACKS");
  });

  it("plan refresh solo descarga nuevas/sin audio", () => {
    const plan = buildPlan({
      kind: "refresh",
      freshTracks: freshTracks(),
      knownTracks: [
        { songId: songId(1), audio: true, lyrics: "synced" },
        { songId: songId(2), audio: false, lyrics: "none" },
      ],
    });
    assert.equal(plan.get(songId(1)).action, "none");
    assert.equal(plan.get(songId(2)).action, "download");
    assert.equal(plan.get(songId(3)).diff, "new");
  });
});

describe("API v2 operaciones", () => {
  let srv;
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    srv = null;
  });

  it("capabilities autenticado declara operaciones y límites reales", async () => {
    srv = await startServer({ accessCodes: ["codigo-uno", "codigo-dos"] });
    const sin = await get(srv.base, "/api/capabilities");
    assert.equal(sin.res.status, 401);
    const { res, body } = await get(srv.base, "/api/capabilities", "codigo-dos");
    assert.equal(res.status, 200);
    assert.equal(body.apiVersion, 2);
    assert.deepEqual(body.operations, ["download", "check", "refresh", "repair"]);
    assert.equal(body.features.multipleAccessCodes, true);
    assert.equal(body.features.reuseLocal, false);
    assert.equal(body.limits.maxKnownTracks, 1000);
    assert.equal(body.limits.jobsBodyBytes, 256 * 1024);
  });

  it("check: diff sin descargar ni pedir letras", async () => {
    srv = await startServer();
    const { res, body } = await post(srv.base, v2({
      kind: "check",
      clientOperationId: "check-0001",
      knownTracks: [
        { songId: songId(1), audio: true, lyrics: "synced" },
        { songId: songId(2), audio: true, lyrics: "none" },
      ],
    }));
    assert.equal(res.status, 201);
    const job = await waitTerminal(srv.base, body.id);
    assert.equal(job.status, "done");
    assert.equal(srv.engineCalls.length, 0);
    assert.equal(srv.lyricsCalls.length, 0);
    assert.equal(job.collection.spotifyId, PLAYLIST_ID);
    assert.equal(job.collection.kind, "playlist");
    assert.equal(job.operation.phase, "done");
    assert.equal(job.operation.plan.new, 1);
    assert.equal(job.operation.plan.missingLyrics, 1);
    const byId = new Map(job.tracks.map((t) => [t.songId, t]));
    assert.equal(byId.get(songId(1)).diff, "up-to-date");
    assert.equal(byId.get(songId(1)).status, "present");
    assert.equal(byId.get(songId(3)).diff, "new");
    assert.equal(byId.get(songId(3)).album, "Disco");
    assert.equal(job.summary.operation.total, 3);
  });

  it("refresh: descarga solo nuevas/faltantes vía onlySongIds", async () => {
    srv = await startServer();
    const { body } = await post(srv.base, v2({
      kind: "refresh",
      knownTracks: [
        { songId: songId(1), audio: true, lyrics: "synced" },
        { songId: songId(2), audio: false, lyrics: "none" },
      ],
    }));
    const job = await waitTerminal(srv.base, body.id);
    assert.equal(job.status, "done");
    assert.deepEqual(srv.engineCalls[0].onlySongIds.sort(), [songId(2), songId(3)].sort());
    const byId = new Map(job.tracks.map((t) => [t.songId, t]));
    assert.equal(byId.get(songId(2)).status, "ok");
    assert.equal(byId.get(songId(2)).files.audio, "Cumbia/Artista - Dos.opus");
    assert.equal(byId.get(songId(2)).files.lyrics, "Cumbia/Artista - Dos.lrc");
    assert.equal(byId.get(songId(2)).quality.bitrateKbps, 141);
    assert.equal(byId.get(songId(1)).files, null);
    assert.equal(job.summary.operation.downloaded, 2);
  });

  it("repair lyrics: entrega .lrc sin audio; plain como .lyrics.txt servible", async () => {
    srv = await startServer({ lyricsPlain: true });
    const { body } = await post(srv.base, v2({
      kind: "repair",
      actions: [{ type: "lyrics", songId: songId(2) }],
    }));
    const job = await waitTerminal(srv.base, body.id);
    assert.equal(job.status, "done");
    assert.equal(srv.engineCalls.length, 0);
    assert.deepEqual(srv.lyricsCalls, [songId(2)]);
    const track = job.tracks.find((t) => t.songId === songId(2));
    assert.equal(track.plain, true);
    assert.equal(track.files.plainLyrics, "Cumbia/Artista - Dos.lyrics.txt");
    const res = await fetch(
      `${srv.base}/api/jobs/${body.id}/files/${encodeURIComponent(track.files.plainLyrics)}`,
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/plain/);
    assert.equal(await res.text(), "letra plana\n");
    // Un .txt que no sea .lyrics.txt nunca se sirve.
    const bad = await fetch(
      `${srv.base}/api/jobs/${body.id}/files/${encodeURIComponent("Cumbia/state.txt")}`,
    );
    assert.equal(bad.status, 404);
  });

  it("repair replace-audio descarga temporal y acción huérfana falla visible", async () => {
    srv = await startServer();
    const { body } = await post(srv.base, v2({
      kind: "repair",
      actions: [
        { type: "replace-audio", songId: songId(1) },
        { type: "lyrics", songId: songId(99) },
      ],
    }));
    const job = await waitTerminal(srv.base, body.id);
    assert.equal(job.status, "failed");
    assert.equal(job.errorCode, "OPERATION_PARTIAL");
    assert.deepEqual(srv.engineCalls[0].onlySongIds, [songId(1)]);
    const orphan = job.tracks.find((t) => t.songId === songId(99));
    assert.equal(orphan.reasonCode, "TRACK_NOT_IN_COLLECTION");
  });

  it("idempotencia por clientOperationId y dedupe no crean otro job", async () => {
    srv = await startServer();
    const payload = v2({ kind: "check", clientOperationId: "op-idempotente-1", knownTracks: [] });
    const first = await post(srv.base, payload);
    const second = await post(srv.base, payload);
    assert.equal(first.res.status, 201);
    assert.equal(second.res.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.deduplicated, true);
    await waitTerminal(srv.base, first.body.id);
    const list = await get(srv.base, "/api/jobs");
    assert.equal(list.body.length, 1);
  });

  it("dueño por principal: otro código no ve ni descarga el job", async () => {
    srv = await startServer({ accessCodes: ["codigo-uno", "codigo-dos"] });
    const { body } = await post(
      srv.base,
      v2({ kind: "refresh", knownTracks: [] }),
      "codigo-uno",
    );
    const job = await waitTerminal(srv.base, body.id, "codigo-uno");
    assert.equal(job.status, "done");
    const ajeno = await get(srv.base, `/api/jobs/${body.id}`, "codigo-dos");
    assert.equal(ajeno.res.status, 404);
    const listaAjena = await get(srv.base, "/api/jobs", "codigo-dos");
    assert.equal(listaAjena.body.length, 0);
    const file = job.tracks[0].files.audio;
    const descargaAjena = await fetch(
      `${srv.base}/api/jobs/${body.id}/files/${encodeURIComponent(file)}`,
      { headers: { "x-spo-access-code": "codigo-dos" } },
    );
    assert.equal(descargaAjena.status, 404);
    const cancelAjeno = await fetch(`${srv.base}/api/jobs/${body.id}/cancel`, {
      method: "POST",
      headers: { "x-spo-access-code": "codigo-dos" },
    });
    assert.equal(cancelAjeno.status, 404);
    // El manifiesto no quedó persistido en state.json.
    const state = fs.readFileSync(
      path.join(srv.dataDir, "jobs", body.id, "state.json"),
      "utf8",
    );
    assert.ok(!state.includes("knownTracks"));
    assert.ok(!state.includes("codigo-uno"));
  });

  it("clásico {url} sigue funcionando y SSE trae operation/plan/done", async () => {
    srv = await startServer();
    const clasico = await post(srv.base, { url: PLAYLIST });
    assert.equal(clasico.res.status, 201);
    const jobClasico = await waitTerminal(srv.base, clasico.body.id);
    assert.equal(jobClasico.status, "done");
    assert.equal(jobClasico.apiVersion, 1);

    const { body } = await post(srv.base, v2({ kind: "check", knownTracks: [] }));
    await waitTerminal(srv.base, body.id);
    const res = await fetch(`${srv.base}/api/jobs/${body.id}/events`);
    const text = await res.text();
    assert.match(text, /event: operation/);
    assert.match(text, /event: plan/);
    assert.match(text, /event: metadata/);
    assert.match(text, /event: track/);
    assert.match(text, /event: status/);
    assert.match(text, /event: done/);
  });

  it("cuerpo >256KB en jobs da 413 con errorCode; validación estricta 400", async () => {
    srv = await startServer();
    const big = await fetch(`${srv.base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: PLAYLIST, relleno: "x".repeat(300 * 1024) }),
    });
    assert.equal(big.status, 413);
    assert.equal((await big.json()).errorCode, "BODY_TOO_LARGE");
    const bad = await post(srv.base, v2({ kind: "check", knownTracks: [{ songId: "x", audio: true, lyrics: "synced" }] }));
    assert.equal(bad.res.status, 400);
    assert.equal(bad.body.errorCode, "INVALID_KNOWN_TRACKS");
  });
});
