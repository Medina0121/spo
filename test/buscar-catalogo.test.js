// Pestaña Buscar: catálogo Deezer público (fake, sin red), job de
// pista suelta con destino en la carpeta del job y downloadSingleTrack
// con deps inyectadas.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  catalogChart,
  resetChartCache,
  searchCatalog,
  catalogAlbumTracks,
  validateSearchTrack,
} from "../server/lib/catalogSearch.js";
import { createApp } from "../server/app.js";
import { downloadSingleTrack } from "../src/orchestrator.js";

const deezerTrack = {
  id: 2102633427,
  readable: true,
  title: "Animals",
  title_short: "Animals",
  title_version: "",
  isrc: "NLZ541300467",
  duration: 304,
  preview: "https://cdnt-preview.dzcdn.net/x.mp3?hdnea=firmado",
  artist: { id: 3968561, name: "Martin Garrix" },
  album: { id: 1, title: "Animals", cover_medium: "https://cdn.example/cover.jpg" },
};

const fakeFetch = async (url) => ({
  ok: true,
  status: 200,
  json: async () =>
    url.includes("/album/")
      ? {
          id: 1, title: "Animals", cover_medium: "https://cdn.example/c.jpg",
          artist: { name: "Martin Garrix" },
          tracks: { data: [deezerTrack] },
        }
      : { data: [deezerTrack] },
});

describe("catalogSearch", () => {
  it("normaliza canción con preview, ISRC y portada", async () => {
    const out = await searchCatalog({ q: "Animals", fetchFn: fakeFetch });
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].deezerId, 2102633427);
    assert.equal(out.results[0].isrc, "NLZ541300467");
    assert.match(out.results[0].previewUrl, /cdnt-preview/);
  });

  it("consulta corta o tipo malo: INVALID_SEARCH sin llamar fuera", async () => {
    let called = false;
    const spy = async () => { called = true; return fakeFetch(""); };
    await assert.rejects(
      searchCatalog({ q: "a", fetchFn: spy }),
      (err) => err.code === "INVALID_SEARCH",
    );
    await assert.rejects(
      searchCatalog({ q: "Animals", type: "playlist", fetchFn: spy }),
      (err) => err.code === "INVALID_SEARCH",
    );
    assert.equal(called, false);
  });

  it("catálogo caído: CATALOG_SEARCH_FAILED tipado", async () => {
    await assert.rejects(
      searchCatalog({ q: "Animals", fetchFn: async () => ({ ok: false, status: 503 }) }),
      (err) => err.code === "CATALOG_SEARCH_FAILED",
    );
  });

  it("álbum: pistas con portada del álbum", async () => {
    const out = await catalogAlbumTracks({ albumId: 1, fetchFn: fakeFetch });
    assert.equal(out.album.title, "Animals");
    assert.equal(out.results[0].album, "Animals");
  });

  it("validateSearchTrack rechaza preview y campos extra", () => {
    const ok = validateSearchTrack({
      deezerId: 1, title: "Animals", artist: "Martin Garrix", durationSec: 304,
    });
    assert.equal(ok.ok, true);
    const bad = validateSearchTrack({
      deezerId: 1, title: "Animals", artist: "Martin Garrix",
      durationSec: 304, previewUrl: "https://x",
    });
    assert.equal(bad.ok, false);
  });
});

describe("catalogChart (lo más escuchado)", () => {
  it("normaliza el chart y cachea 30 min sin volver a llamar", async () => {
    resetChartCache();
    let calls = 0;
    const spy = async (url) => { calls += 1; assert.match(url, /\/chart\/0\/tracks/); return fakeFetch(url); };
    const first = await catalogChart({ fetchFn: spy, now: 1000 });
    assert.equal(first.results[0].title, "Animals");
    assert.equal(first.cached, false);
    const second = await catalogChart({ fetchFn: spy, now: 1000 + 10 * 60 * 1000 });
    assert.equal(second.cached, true);
    assert.equal(calls, 1);
  });

  it("con caché vencida y Deezer caído sirve la vencida; sin caché, error tipado", async () => {
    resetChartCache();
    const down = async () => { throw new Error("red caída"); };
    await assert.rejects(
      catalogChart({ fetchFn: down, now: 0 }),
      (err) => err.code === "CATALOG_SEARCH_FAILED",
    );
    await catalogChart({ fetchFn: fakeFetch, now: 0 });
    const stale = await catalogChart({ fetchFn: down, now: 60 * 60 * 1000 });
    assert.equal(stale.cached, true);
    assert.equal(stale.results.length, 1);
    resetChartCache();
  });
});

describe("POST /api/jobs searchTrack + GET /api/search", () => {
  it("busca, crea job de pista suelta y deduplica la activa", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-buscar-"));
    const engineCalls = [];
    const { app, jobStore } = createApp({
      dataDir,
      catalogFetchFn: fakeFetch,
      engine: async ({ searchTrack, jobDir, onProgress }) => {
        engineCalls.push(searchTrack);
        fs.writeFileSync(path.join(jobDir, "Martin Garrix - Animals.mp3"), "fake");
        fs.writeFileSync(path.join(jobDir, "Martin Garrix - Animals.lrc"), "[00:01.00] la\n");
        onProgress?.({
          type: "track",
          track: {
            title: "Animals", artists: ["Martin Garrix"], status: "ok",
            source: "deezer", lyrics: true,
            file: "Martin Garrix - Animals.mp3", progress: 100,
          },
        });
        fs.writeFileSync(
          path.join(jobDir, "last-run.json"),
          JSON.stringify({
            lyricsByFile: { "Martin Garrix - Animals.mp3": "lrclib" },
            missingTracks: [],
            perJob: [{
              collectionName: null, source: "deezer-search:2102633427",
              metadataTracks: [{
                name: "Animals", artists: ["Martin Garrix"],
                artist: "Martin Garrix", duration: 304,
              }],
            }],
          }),
        );
        return { exitCode: 0 };
      },
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const search = await fetch(`${base}/api/search?q=Animals&type=track`);
      assert.equal(search.status, 200);
      const found = await search.json();
      assert.equal(found.results[0].title, "Animals");

      const body = {
        searchTrack: {
          deezerId: 2102633427, title: "Animals", artist: "Martin Garrix",
          album: "Animals", durationSec: 304, isrc: "NLZ541300467",
          coverUrl: "https://cdn.example/cover.jpg",
          clientOperationId: "dev-buscar-1",
        },
      };
      const created = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(created.status, 201);
      const createdBody = await created.json();
      const deadline = Date.now() + 5000;
      while (jobStore.get(createdBody.id).status !== "done" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const job = jobStore.get(createdBody.id);
      assert.equal(job.status, "done");
      assert.equal(job.searchTrack.deezerId, 2102633427);
      assert.equal(engineCalls.length, 1);
      assert.ok(job.tracks.some((t) => t.status === "ok" && t.lyrics));
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("downloadSingleTrack", () => {
  it("sin fuentes aceptables: exitCode 1 y last-run honesto", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-single-"));
    try {
      const config = {
        get: (key, fallback) =>
          key === "paths.music" || key === "paths.log" ? dir : fallback,
      };
      const out = await downloadSingleTrack(
        {
          deezerId: 1, title: "Animals", artist: "Martin Garrix",
          album: "Animals", durationSec: 304, isrc: "NLZ541300467",
          coverUrl: null, version: null,
        },
        {
          config,
          deps: {
            pythonExecutable: "python3",
            fallback: {
              searchCandidates: async () => ({ candidates: [] }),
              downloadCandidate: async () => { throw new Error("no"); },
            },
            deezerRescueDownloader: {
              isEnabled: () => false,
              musicDir: () => dir,
              searchCandidates: async () => ({ candidates: [] }),
            },
            soundcloudDownloader: {
              isEnabled: () => false,
              searchCandidates: async () => ({ candidates: [] }),
            },
            lyricsFetcher: { saveLrc: async () => null },
            lyricsMissingCache: { has: () => false, add: () => {} },
          },
        },
      );
      assert.equal(out.exitCode, 1);
      const report = JSON.parse(fs.readFileSync(path.join(dir, "last-run.json"), "utf8"));
      assert.equal(report.perJob[0].source, "deezer-search:1");
      assert.equal(report.missingTracks.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
