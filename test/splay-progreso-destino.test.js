// test/splay-progreso-destino.test.js
//
// [#SPLAY-PROGRESO] Progreso por pista (pending/downloading/ok con
// coverUrl y progress), colección del job (playlist/álbum con nombre
// original + carpeta), álbum aceptado por la API y files/ sirviendo
// la subcarpeta de la colección sin abrir traversal.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { createJobStore } from "../server/lib/jobStore.js";
import { buildJobReport } from "../server/lib/runner.js";

const ALBUM = "https://open.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy";
const COVER = "https://i.scdn.co/image/abc123";

const startServer = async (engine) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-splay-test-"));
  const { app } = createApp({ dataDir, engine });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
};

const postJob = async (base, url) => {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  return { status: res.status, body: await res.json() };
};

const waitDone = async (base, id) => {
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${base}/api/jobs/${id}`);
    const job = await res.json();
    if (["done", "failed", "error"].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("job no terminó");
};

// Engine fake de álbum: colección + pending -> downloading -> ok, con
// el audio en subcarpeta como hace el motor real.
const albumEngine = async ({ jobDir, onProgress }) => {
  const emit = (e) => onProgress?.(e);
  emit({
    type: "collection",
    collection: { name: "Mi Álbum", folder: "Mi Álbum", kind: "album" },
  });
  const track = { title: "Tema", artists: ["Artista"], coverUrl: COVER };
  emit({ type: "track", track: { ...track, status: "pending", progress: 0 } });
  emit({ type: "track", track: { ...track, status: "downloading", progress: null } });
  const dir = path.join(jobDir, "Mi Álbum");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "Artista - Tema.opus"), "fake-opus");
  fs.writeFileSync(path.join(dir, "Artista - Tema.lrc"), "[00:01.00] la\n");
  fs.writeFileSync(
    path.join(jobDir, "last-run.json"),
    JSON.stringify({
      lyricsByFile: { "Mi Álbum/Artista - Tema.opus": "lrclib" },
      perJob: [
        {
          source: ALBUM,
          collectionName: "Mi Álbum",
          metadataTracks: [
            { name: "Tema", artists: ["Artista"], cover_url: COVER },
          ],
        },
      ],
    }),
  );
  emit({
    type: "track",
    track: {
      ...track,
      status: "ok",
      lyrics: true,
      file: "Artista - Tema.opus",
      progress: 100,
    },
  });
  return { exitCode: 0 };
};

describe("splay progreso/destino", () => {
  it("álbum aceptado, colección y progreso por pista en el detalle", async () => {
    const srv = await startServer(albumEngine);
    try {
      const created = await postJob(srv.base, ALBUM);
      assert.equal(created.status, 201);
      const job = await waitDone(srv.base, created.body.id);
      assert.equal(job.status, "done");
      assert.deepEqual(job.collection, {
        name: "Mi Álbum",
        folder: "Mi Álbum",
        kind: "album",
      });
      assert.equal(job.tracks.length, 1);
      assert.equal(job.tracks[0].status, "ok");
      assert.equal(job.tracks[0].coverUrl, COVER);
      assert.equal(job.tracks[0].progress, 100);
      assert.equal(job.tracks[0].file, "Mi Álbum/Artista - Tema.opus");

      // files/ sirve la subcarpeta (%2F) y el .lrc hermano.
      const rel = encodeURIComponent("Mi Álbum/Artista - Tema.opus");
      const fileRes = await fetch(`${srv.base}/api/jobs/${job.id}/files/${rel}`);
      assert.equal(fileRes.status, 200);
      assert.equal(await fileRes.text(), "fake-opus");

      // Traversal sigue cerrado aunque venga codificado.
      const evil = encodeURIComponent("../state.json");
      const evilRes = await fetch(`${srv.base}/api/jobs/${job.id}/files/${evil}`);
      assert.ok([400, 404].includes(evilRes.status));
      const evil2 = encodeURIComponent("Mi Álbum/../../state.json");
      const evil2Res = await fetch(`${srv.base}/api/jobs/${job.id}/files/${evil2}`);
      assert.ok([400, 404].includes(evil2Res.status));
    } finally {
      await srv.close();
    }
  });

  it("merge de pista: no retrocede de ok a pending y conserva portada", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-store-test-"));
    const store = createJobStore(dataDir);
    const job = store.create("https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC");
    const base = { title: "Tema", artists: ["Artista"] };
    store.upsertTrack(job.id, { ...base, status: "pending", progress: 0, coverUrl: COVER });
    store.upsertTrack(job.id, { ...base, status: "downloading", progress: null });
    let track = store.get(job.id).tracks[0];
    assert.equal(track.status, "downloading");
    assert.equal(track.progress, null);
    assert.equal(track.coverUrl, COVER);
    store.upsertTrack(job.id, { ...base, status: "ok", progress: 100, file: "a.opus" });
    store.upsertTrack(job.id, { ...base, status: "pending", progress: 0 });
    track = store.get(job.id).tracks[0];
    assert.equal(track.status, "ok");
    assert.equal(track.progress, 100);
    assert.equal(track.coverUrl, COVER);
    // coverUrl no-https se descarta.
    store.upsertTrack(job.id, {
      title: "Otra",
      artists: ["Artista"],
      status: "pending",
      coverUrl: "http://evil.example/x.jpg",
    });
    assert.equal(store.get(job.id).tracks[1].coverUrl, null);
  });

  it("buildJobReport deriva colección y portada del reporte", () => {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-report-test-"));
    fs.mkdirSync(path.join(jobDir, "Mi Álbum"));
    fs.writeFileSync(path.join(jobDir, "Mi Álbum", "Artista - Tema.opus"), "x");
    fs.writeFileSync(
      path.join(jobDir, "last-run.json"),
      JSON.stringify({
        lyricsByFile: {},
        perJob: [
          {
            source: ALBUM,
            collectionName: "Mi Álbum",
            metadataTracks: [
              { name: "Tema", artists: ["Artista"], cover_url: COVER },
            ],
          },
        ],
      }),
    );
    const { tracks, collection } = buildJobReport(jobDir, []);
    assert.equal(collection.name, "Mi Álbum");
    assert.equal(collection.kind, "album");
    assert.equal(tracks[0].coverUrl, COVER);
    assert.equal(tracks[0].progress, 100);
  });
});
