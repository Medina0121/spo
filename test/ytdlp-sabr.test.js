// test/ytdlp-sabr.test.js
//
// Tests de Fase 7 (SABR-only):
// - isSabrOnlyError: detector estrecho de los textos de yt-dlp.
// - searchAndDownload: si el mejor candidato es SABR-only, se prueba el
//   resto del pool (es por vídeo, no global) y, si se agota, el error
//   final es YTDLP_SABR_ONLY con la pista de nightly/reintento, no un
//   genérico "sin match aceptable".

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, { isSabrOnlyError } from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import AppError from "../src/errors/AppError.js";

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const stubConfig = () => ({
  get: (key, fallback) => {
    const map = {
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      // #run/#buildArgs leen el objeto "spotify" entero.
      spotify: { yt_dlp_args: "", force_ipv4: true, cookies_cache_ttl_ms: 0, format: "opus" },
    };
    return key in map ? map[key] : fallback;
  },
});

const fakeDiskCache = () => ({
  get: () => undefined,
  set() {},
  delete() {},
});

describe("isSabrOnlyError", () => {
  it("Only images are available -> true", () => {
    assert.equal(
      isSabrOnlyError("ERROR: [youtube] ga5Bo4YdgH4: Only images are available"),
      true,
    );
  });

  it("nsig extraction failed -> true", () => {
    assert.equal(
      isSabrOnlyError("WARNING: [youtube] ga5Bo4YdgH4: nsig extraction failed: ..."),
      true,
    );
  });

  it("texto genérico / vacío / rate-limit -> false", () => {
    assert.equal(isSabrOnlyError("yt-dlp sin salida"), false);
    assert.equal(isSabrOnlyError(""), false);
    assert.equal(isSabrOnlyError(null), false);
    assert.equal(isSabrOnlyError("HTTP Error 429: Too Many Requests"), false);
  });
});

describe("searchAndDownload con SABR-only", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  // Búsqueda (timeout 60 s): un candidato oficial. Descarga (timeout de
  // ytdlp, 300 s por defecto): el error que recibe cada test.
  const stubProcess = (downloadError) => {
    origRun = Process.prototype.run;
    const calls = { search: 0, download: 0 };
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 25_000) {
        // Probe de calidad/SABR: formatos de audio presentes.
        return { code: 0, stdout: JSON.stringify({ id: "ga5Bo4YdgH4", formats: [{ vcodec: "none", acodec: "opus", abr: 160 }] }), stderr: "" };
      }
      if (opts.timeoutMs === 60_000) {
        calls.search++;
        return {
          code: 0,
          stdout: "ga5Bo4YdgH4|||Hasta Que Te Conocí|||400|||Juan Gabriel|||160|||opus\n",
          stderr: "",
        };
      }
      calls.download++;
      throw downloadError;
    };
    return calls;
  };

  const makeFallback = () =>
    new YtDlpFallback({
      config: stubConfig(),
      logger: silentLogger,
      diskCache: fakeDiskCache(),
      pythonExecutable: "python3",
    });

  const meta = { artist: "Juan Gabriel", title: "Hasta Que Te Conocí", duration: 400 };

  it("candidato oficial SABR-only -> error YTDLP_SABR_ONLY con pista de nightly", async () => {
    const sabr = new AppError(
      "ERROR: [youtube] ga5Bo4YdgH4: Only images are available",
      "PROCESS_EXIT_ERROR",
    );
    sabr.stderr = "ERROR: [youtube] ga5Bo4YdgH4: Only images are available";
    sabr.exitCode = 1;
    const calls = stubProcess(sabr);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sabr-"));
    try {
      const fb = makeFallback();
      await assert.rejects(
        fb.searchAndDownload("Juan Gabriel - Hasta Que Te Conocí", dir, meta),
        (err) => {
          assert.equal(err.code, "YTDLP_SABR_ONLY");
          assert.match(err.message, /SABR/);
          assert.match(err.message, /nightly/);
          assert.equal(err.sabrOnly, true);
          return true;
        },
      );
      // 1 busqueda + 3 de ampliacion SABR; 3 clientes + 2 alternos.
      assert.equal(calls.search, 4);
      assert.equal(calls.download, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fallo genérico de descarga -> sigue siendo YTDLP_NO_MATCH (sin regresión)", async () => {
    const generic = new AppError("yt-dlp sin salida", "PROCESS_EXIT_ERROR");
    generic.stderr = "yt-dlp sin salida";
    generic.exitCode = 1;
    const calls = stubProcess(generic);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sabr-"));
    try {
      const fb = makeFallback();
      await assert.rejects(
        fb.searchAndDownload("Juan Gabriel - Hasta Que Te Conocí", dir, meta),
        (err) => {
          assert.equal(err.code, "YTDLP_NO_MATCH");
          assert.equal(err.sabrOnly, undefined);
          // [#MEJORAS-26] Hubo intentos reales: el motivo es el
          // fallo de descarga, no un rechazo del pool.
          assert.match(err.message, /Descarga falló/);
          return true;
        },
      );
      assert.equal(calls.download, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
