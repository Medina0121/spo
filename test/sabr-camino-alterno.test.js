// test/sabr-camino-alterno.test.js
// Camino alterno SABR acotado: deteccion en probe sin bloquear,
// pool ampliado con reglas estrictas, cliente alterno una vez,
// topes de intentos y fallo total con error SABR (la restauracion
// .bak vive en paso3 y se prueba ahi).

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, {
  buildSabrExpansionQueries,
  downloadWithCandidateFallback,
  mergeProbeIntoCandidate,
  probeTopCandidates,
  SABR_ALT_EXTRACTOR_ARGS,
  MAX_SABR_EXPANSION_QUERIES,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import AppError from "../src/errors/AppError.js";

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const stubConfig = () => ({
  get: (key, fallback) => {
    const map = {
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      spotify: { yt_dlp_args: "", force_ipv4: true, cookies_cache_ttl_ms: 0, format: "opus" },
    };
    return key in map ? map[key] : fallback;
  },
});
const fakeDiskCache = () => ({ get: () => undefined, set() {}, delete() {} });
const meta = { artist: "Fidel Rueda", title: "Aunque Te Duela", duration: 199 };

describe("SABR camino alterno: piezas", () => {
  it("queries de ampliacion acotadas y sin repetir las ya corridas", () => {
    const queries = buildSabrExpansionQueries(meta, [
      { query: '"Aunque Te Duela" "Fidel Rueda"', source: "ytsearch" },
    ]);
    assert.ok(queries.length <= MAX_SABR_EXPANSION_QUERIES);
    assert.ok(!queries.some((q) => q.query === '"Aunque Te Duela" "Fidel Rueda"'));
    assert.ok(queries.some((q) => q.query.includes("Topic")));
  });

  it("probe SABR marca al candidato sin bloquearlo", async () => {
    const candidate = { id: "a", title: "Aunque Te Duela", uploader: "Fidel Rueda", duration: 199 };
    const merged = mergeProbeIntoCandidate(candidate, { sabrOnly: true });
    assert.equal(merged.sabrOnly, true);
    const { scored, skipped } = await probeTopCandidates(
      [{ candidate, score: 300 }],
      meta,
      async () => ({ sabrOnly: true }),
    );
    assert.equal(skipped, false);
    assert.equal(scored[0].candidate.sabrOnly, true);
  });

  it("descargable va antes que SABR aunque el SABR puntue mas", async () => {
    const mk = (id, score, sabrOnly = false) => ({
      candidate: { id, title: "Aunque Te Duela", uploader: "Fidel Rueda", duration: 199, sabrOnly },
      score,
    });
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      [mk("sabr", 400, true), mk("ok", 300)],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        return { file: "ok.opus" };
      },
    );
    assert.deepEqual(tried, ["ok"]);
    assert.equal(outcome.result.file, "ok.opus");
  });

  it("clientes alternos son acotados y sin cuenta", () => {
    assert.deepEqual(SABR_ALT_EXTRACTOR_ARGS, [
      "youtube:player_client=tv_embedded",
      "youtube:player_client=default",
    ]);
  });
});

describe("SABR camino alterno: integracion", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  it("SABR total: cliente alterno una vez, pool ampliado acotado, error SABR final", async () => {
    origRun = Process.prototype.run;
    const calls = { search: 0, probe: 0, download: 0 };
    const sabr = new AppError(
      "ERROR: [youtube] WC-BhOknFEQ: Only images are available",
      "PROCESS_EXIT_ERROR",
    );
    sabr.stderr = "ERROR: [youtube] WC-BhOknFEQ: Only images are available";
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        // Busqueda normal y ampliacion devuelven el mismo video SABR:
        // la ampliacion lo excluye por ya intentado.
        return {
          code: 0,
          stdout: "WC-BhOknFEQ|||Aunque Te Duela|||199|||Fidel Rueda|||129|||opus\n",
          stderr: "",
        };
      }
      if (opts.timeoutMs === 25_000) {
        calls.probe++;
        return {
          code: 0,
          stdout: JSON.stringify({ id: "WC-BhOknFEQ", title: "Aunque Te Duela", duration: 199, uploader: "Fidel Rueda", formats: [{ vcodec: "none", acodec: "opus", abr: 129 }] }),
          stderr: "",
        };
      }
      calls.download++;
      throw sabr;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sabr-alt-"));
    try {
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
      });
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta),
        (err) => err.code === "YTDLP_SABR_ONLY" && err.sabrOnly === true,
      );
      // 3 clientes normales + 2 alternos, ni uno mas.
      assert.equal(calls.download, 5);
      // 1 busqueda que corto por oficial exacto + 3 de ampliacion.
      assert.equal(calls.search, 1 + MAX_SABR_EXPANSION_QUERIES);
      assert.equal(calls.probe, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SABR predicho en probe: directo a alternos, sin gastar clientes normales", async () => {
    origRun = Process.prototype.run;
    const calls = { search: 0, probe: 0, download: 0 };
    const sabr = new AppError(
      "ERROR: [youtube] WC-BhOknFEQ: Only images are available",
      "PROCESS_EXIT_ERROR",
    );
    sabr.stderr = "ERROR: [youtube] WC-BhOknFEQ: Only images are available";
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        return {
          code: 0,
          stdout: "WC-BhOknFEQ|||Aunque Te Duela|||199|||Fidel Rueda|||129|||opus\n",
          stderr: "",
        };
      }
      if (opts.timeoutMs === 25_000) {
        calls.probe++;
        // Probe sin formatos de audio: SABR predicho.
        return {
          code: 0,
          stdout: JSON.stringify({ id: "WC-BhOknFEQ", title: "Aunque Te Duela", duration: 199, uploader: "Fidel Rueda", formats: [{ vcodec: "mjpeg", acodec: "none" }] }),
          stderr: "",
        };
      }
      calls.download++;
      throw sabr;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sabr-alt-"));
    try {
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
      });
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta),
        (err) => err.code === "YTDLP_SABR_ONLY" && err.sabrOnly === true,
      );
      // Solo tv_embedded + default: los 3 clientes normales no se gastan.
      assert.equal(calls.download, 2);
      assert.equal(calls.probe, 1);
      // Tras fallar alternos, sí amplía pool acotado.
      assert.equal(calls.search, 1 + MAX_SABR_EXPANSION_QUERIES);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pool ampliado encuentra alterno y lo intenta con tope", async () => {
    origRun = Process.prototype.run;
    const calls = { search: 0, download: 0 };
    const sabr = new AppError("Only images are available", "PROCESS_EXIT_ERROR");
    sabr.stderr = "Only images are available";
    const generic = new AppError("yt-dlp sin salida", "PROCESS_EXIT_ERROR");
    generic.stderr = "yt-dlp sin salida";
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        const line =
          calls.search === 1
            ? "WC-BhOknFEQ|||Aunque Te Duela|||199|||Fidel Rueda|||129|||opus\n"
            : "ALT12345678|||Aunque Te Duela|||199|||Fidel Rueda|||130|||opus\n";
        return { code: 0, stdout: line, stderr: "" };
      }
      if (opts.timeoutMs === 25_000) {
        return {
          code: 0,
          stdout: JSON.stringify({ id: "WC-BhOknFEQ", formats: [{ vcodec: "none", acodec: "opus", abr: 129 }] }),
          stderr: "",
        };
      }
      calls.download++;
      // Primeras 5 descargas: video SABR (3 normales + 2 alternos).
      // Despues: el alterno del pool ampliado, que falla generico.
      throw calls.download <= 5 ? sabr : generic;
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sabr-alt-"));
    try {
      const fb = new YtDlpFallback({
        config: stubConfig(),
        logger: silentLogger,
        diskCache: fakeDiskCache(),
        pythonExecutable: "python3",
      });
      await assert.rejects(
        fb.searchAndDownload("Fidel Rueda - Aunque Te Duela", dir, meta),
        (err) => err.code === "YTDLP_SABR_ONLY",
      );
      // 5 del SABR + 3 extractores del unico alterno intentado.
      assert.equal(calls.download, 8);
      assert.ok(calls.search > 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
