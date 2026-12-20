// test/techo-busqueda-17.test.js
//
// Tests del ítem 17 (techo de búsqueda por pista en servidor y
// timeout del enriquecimiento Deezer):
// - El techo por pista (server.max_track_search_ms) rinde la pista
//   con TRACK_SEARCH_TIMEOUT y el job sigue con la siguiente; sin
//   techo (CLI) la misma pista agota los 3 candidatos sin recorte.
// - El enriquecimiento Deezer con timeout se detiene, reporta
//   cuántas quedaron sin enriquecer y el job sigue; sin timeout
//   enriquece todas.
// - Los resolvers del servidor: defaults, env gana a config, basura
//   cae al default.
// - trackTimeoutReason traduce el "Task timeout" de la cola al mismo
//   motivo que lanza el fallback.

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import {
  enrichTracksWithDeezer,
} from "../src/deezer/enrichMetadata.js";
import {
  resolveMaxTrackSearchMs,
  resolveDeezerEnrichTimeoutMs,
  DEFAULT_MAX_TRACK_SEARCH_MS,
  DEFAULT_DEEZER_ENRICH_TIMEOUT_MS,
} from "../server/lib/limits.js";
import { trackTimeoutReason } from "../src/orchestrator.js";

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("resolvers del servidor (ítem 17)", () => {
  it("defaults: 10 min por pista y 180 s de enriquecimiento", () => {
    assert.equal(resolveMaxTrackSearchMs({}), DEFAULT_MAX_TRACK_SEARCH_MS);
    assert.equal(DEFAULT_MAX_TRACK_SEARCH_MS, 10 * 60_000);
    assert.equal(resolveDeezerEnrichTimeoutMs({}), DEFAULT_DEEZER_ENRICH_TIMEOUT_MS);
    assert.equal(DEFAULT_DEEZER_ENRICH_TIMEOUT_MS, 180_000);
  });

  it("config del repo aplica cuando no hay env", () => {
    assert.equal(
      resolveMaxTrackSearchMs({
        repoConfig: { server: { max_track_search_ms: 120_000 } },
      }),
      120_000,
    );
    assert.equal(
      resolveDeezerEnrichTimeoutMs({
        repoConfig: { server: { deezer_enrich_timeout_ms: 60_000 } },
      }),
      60_000,
    );
  });

  it("env gana a config", () => {
    assert.equal(
      resolveMaxTrackSearchMs({
        repoConfig: { server: { max_track_search_ms: 300_000 } },
        env: { SPO_MAX_TRACK_SEARCH_MS: "60000" },
      }),
      60_000,
    );
    assert.equal(
      resolveDeezerEnrichTimeoutMs({
        repoConfig: { server: { deezer_enrich_timeout_ms: 60_000 } },
        env: { SPO_DEEZER_ENRICH_TIMEOUT_MS: "10000" },
      }),
      10_000,
    );
  });

  it("basura o <= 0 cae al default", () => {
    for (const bad of ["abc", 0, -5, null, undefined]) {
      assert.equal(
        resolveMaxTrackSearchMs({
          repoConfig: { server: { max_track_search_ms: bad } },
        }),
        DEFAULT_MAX_TRACK_SEARCH_MS,
      );
      assert.equal(
        resolveDeezerEnrichTimeoutMs({
          repoConfig: { server: { deezer_enrich_timeout_ms: bad } },
        }),
        DEFAULT_DEEZER_ENRICH_TIMEOUT_MS,
      );
    }
  });
});

describe("techo por pista en searchAndDownload", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) {
      Process.prototype.run = origRun;
      origRun = null;
    }
  });

  const stubConfig = (ceilingMs) => ({
    get: (key, fallback) => {
      const map = {
        "spotify.force_ipv4": true,
        "spotify.cookies_cache_ttl_ms": 0,
        "spotify.yt_dlp_args": "",
        spotify: {
          yt_dlp_args: "",
          force_ipv4: true,
          cookies_cache_ttl_ms: 0,
          format: "opus",
        },
      };
      if (ceilingMs !== undefined)
        map["server.max_track_search_ms"] = ceilingMs;
      return key in map ? map[key] : fallback;
    },
  });

  const fakeDiskCache = () => ({
    get: () => undefined,
    set() {},
    delete() {},
  });

  // Búsqueda: 3 candidatos aceptables (mismo título/duración que el
  // meta). Probe: formatos presentes. Descarga: duerme y falla con
  // error genérico (sin SABR, sin rate-limit: #run reintenta los 3
  // extractor args y el fallback prueba los 3 candidatos).
  const stubProcess = (downloadSleepMs) => {
    origRun = Process.prototype.run;
    const calls = { search: 0, probe: 0, download: 0, downloadUrls: [] };
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 25_000) {
        calls.probe++;
        return {
          code: 0,
          stdout: JSON.stringify({
            id: "aaaaaaaaaaa",
            formats: [{ vcodec: "none", acodec: "opus", abr: 160 }],
          }),
          stderr: "",
        };
      }
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        return {
          code: 0,
          stdout:
            "aaaaaaaaaaa|||Hasta Que Te Conocí|||400|||Juan Gabriel|||160|||opus\n" +
            "bbbbbbbbbbb|||Hasta Que Te Conocí|||400|||Juan Gabriel|||160|||opus\n" +
            "ccccccccccc|||Hasta Que Te Conocí|||400|||Juan Gabriel|||160|||opus\n",
          stderr: "",
        };
      }
      calls.download++;
      await sleep(downloadSleepMs);
      throw new Error("ERROR: unable to download video data");
    };
    return calls;
  };

  const makeFallback = (ceilingMs) =>
    new YtDlpFallback({
      config: stubConfig(ceilingMs),
      logger: silentLogger,
      diskCache: fakeDiskCache(),
      pythonExecutable: "python3",
    });

  const meta = {
    artist: "Juan Gabriel",
    title: "Hasta Que Te Conocí",
    duration: 400,
  };

  it("con techo: se rinde con TRACK_SEARCH_TIMEOUT tras el primer candidato", async () => {
    // Techo 300 ms; cada intento de descarga duerme 120 ms × 3
    // extractor args = 360 ms en el primer candidato: al llegar el
    // segundo, el techo ya venció y no se prueba.
    const calls = stubProcess(120);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-techo-"));
    try {
      const fb = makeFallback(300);
      await assert.rejects(
        fb.searchAndDownload("Juan Gabriel - Hasta Que Te Conocí", dir, meta),
        (err) => {
          assert.equal(err.code, "TRACK_SEARCH_TIMEOUT");
          assert.match(
            err.message,
            /Techo de búsqueda por pista agotado \(300 ms\)/,
          );
          return true;
        },
      );
      // 1 candidato × 3 extractor args; el 2º y 3º nunca se intentan.
      assert.equal(calls.download, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sin techo (CLI): agota los 3 candidatos sin recorte", async () => {
    const calls = stubProcess(120);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-techo-"));
    try {
      const fb = makeFallback(undefined);
      await assert.rejects(
        fb.searchAndDownload("Juan Gabriel - Hasta Que Te Conocí", dir, meta),
        (err) => {
          assert.equal(err.code, "YTDLP_NO_MATCH");
          return true;
        },
      );
      // 3 candidatos × 3 extractor args = 9 descargas.
      assert.equal(calls.download, 9);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("techo con basura en config = sin techo", async () => {
    const calls = stubProcess(10);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-techo-"));
    try {
      const fb = makeFallback("abc");
      await assert.rejects(
        fb.searchAndDownload("Juan Gabriel - Hasta Que Te Conocí", dir, meta),
        (err) => {
          assert.equal(err.code, "YTDLP_NO_MATCH");
          return true;
        },
      );
      assert.equal(calls.download, 9);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("timeout del enriquecimiento Deezer", () => {
  const track = (over = {}) => ({
    name: "El Amor",
    artist: 'Tito "El Bambino"',
    artists: ['Tito "El Bambino"'],
    album_name: "El Patrón (La Victoria)",
    duration: 247,
    song_id: "7e6PEtKY008duLXsAJ3TVQ",
    isrc: null,
    genres: [],
    composer: null,
    composers: [],
    ...over,
  });

  const item = (over = {}) => ({
    id: 1,
    title: "El Amor",
    title_version: "",
    duration: 247,
    isrc: "USXX10000001",
    artist: { name: "Tito El Bambino" },
    album: { id: 9, title: "El Patrón" },
    ...over,
  });

  // Cada pista: 3 peticiones (búsqueda + álbum + detalle) de 40 ms
  // = 120 ms por pista, concurrencia 2.
  const fetchJson = async (url) => {
    await sleep(40);
    if (url.includes("/search?")) return { data: [item()] };
    if (url.includes("/album/")) return { genres: { data: [{ name: "Cumbia" }] } };
    if (url.includes("/track/")) return { contributors: [], isrc: "USXX10000001" };
    return {};
  };

  it("con timeout: se detiene, reporta las que quedaron y no lanza", async () => {
    const tracks = Array.from({ length: 6 }, () => track());
    const stats = await enrichTracksWithDeezer(tracks, {
      fetchJson,
      logger: silentLogger,
      concurrency: 2,
      timeoutMs: 60,
    });
    assert.equal(stats.pending, 6);
    assert.equal(stats.timedOut, true);
    // 2 workers terminan su primera pista (~120 ms > 60 ms) y paran.
    assert.equal(stats.enriched, 2);
    assert.equal(stats.skipped, 4);
    assert.equal(stats.failed, 0);
  });

  it("sin timeout: enriquece todas", async () => {
    const tracks = Array.from({ length: 6 }, () => track());
    const stats = await enrichTracksWithDeezer(tracks, {
      fetchJson,
      logger: silentLogger,
      concurrency: 2,
    });
    assert.equal(stats.pending, 6);
    assert.equal(stats.enriched, 6);
    assert.equal(stats.failed, 0);
    assert.equal(stats.timedOut, false);
    assert.equal(stats.skipped, 0);
  });

  it("timeout con basura = sin tope", async () => {
    const tracks = Array.from({ length: 2 }, () => track());
    const stats = await enrichTracksWithDeezer(tracks, {
      fetchJson,
      logger: silentLogger,
      concurrency: 2,
      timeoutMs: "abc",
    });
    assert.equal(stats.enriched, 2);
    assert.equal(stats.timedOut, false);
  });
});

describe("trackTimeoutReason", () => {
  it("traduce el Task timeout de la cola al motivo del techo", () => {
    assert.equal(
      trackTimeoutReason("Task timeout 600000ms", "A - B"),
      'Techo de búsqueda por pista agotado (10 min): "A - B" no se descargó a tiempo',
    );
    assert.equal(
      trackTimeoutReason("Task timeout 5000ms", "A - B"),
      'Techo de búsqueda por pista agotado (5 s): "A - B" no se descargó a tiempo',
    );
    assert.equal(
      trackTimeoutReason("Task timeout 300ms", "A - B"),
      'Techo de búsqueda por pista agotado (300 ms): "A - B" no se descargó a tiempo',
    );
  });

  it("otros motivos pasan tal cual", () => {
    assert.equal(
      trackTimeoutReason("Sin match aceptable para \"X\"", "X"),
      "Sin match aceptable para \"X\"",
    );
    assert.equal(trackTimeoutReason(null, "X"), null);
    assert.equal(trackTimeoutReason(undefined, "X"), undefined);
  });
});
