// Ítem 22: espectro de fuente pobre, SOLO hallazgo de auditoría.
// Regla combinada calibrada con la biblioteca real (398 opus):
// slope14to20 < -30 dB Y drop16to20 < -8 dB marcó 2/398 y cazó
// 4/12 MP3-128 degradadas. Nunca scoring, nunca --fix.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditExpectedTracks,
  auditTrack,
  auditWholeLibrary,
  planFix,
  spectrumFinding,
} from "../src/audit/libraryAudit.js";
import {
  isPoorSpectrum,
  measureSpectrumPcm,
} from "../src/utils/spectrumQuality.js";
import { Config } from "../src/config.js";

const POOR = { slope14to20: -54.85, drop16to20: -10.2, high16: -67.76 };
const FINE = { slope14to20: -10.35, drop16to20: -3.19, high16: -31.46 };

const makeLibrary = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-espectro-"));
  fs.mkdirSync(path.join(dir, "Todo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "Todo", "Artista - Tema.opus"), Buffer.alloc(200_000, 1));
  fs.writeFileSync(path.join(dir, "Todo", "Artista - Tema.lrc"), "[00:01.00]hola\n[00:05.00]mundo\n");
  fs.writeFileSync(path.join(dir, "Todo", "Otra - Cancion.opus"), Buffer.alloc(200_000, 2));
  fs.writeFileSync(path.join(dir, "Todo", "Otra - Cancion.lrc"), "[00:01.00]hola\n[00:05.00]mundo\n");
  return dir;
};

const probeOk = async () => ({
  codec: "opus",
  bitrateKbps: 141,
  duration: 200,
  size: 200_000,
  tags: { title: null, artist: null, album: null, albumArtist: null, isrc: null },
});
const noFingerprint = async () => ({
  skipped: true,
  unavailable: true,
  reason: "fpcalc no disponible",
});

const fakeCache = () => {
  const map = new Map();
  return {
    map,
    saves: 0,
    get: (key) => map.get(key) ?? null,
    set: (key, value) => map.set(key, value),
    save() {
      this.saves++;
    },
  };
};

describe("22 espectro: regla combinada", () => {
  it("marca solo cuando ambas caídas superan el umbral", () => {
    assert.equal(isPoorSpectrum(POOR), true);
    assert.equal(isPoorSpectrum(FINE), false);
    // Solo pendiente extrema (YouTube ya corta agudos): no marca.
    assert.equal(isPoorSpectrum({ slope14to20: -58, drop16to20: -5.9 }), false);
    // Solo caída 16→20: tampoco.
    assert.equal(isPoorSpectrum({ slope14to20: -20, drop16to20: -22 }), false);
    // Justo en el umbral no marca (estricto).
    assert.equal(isPoorSpectrum({ slope14to20: -30, drop16to20: -8 }), false);
    assert.equal(isPoorSpectrum(null), false);
    assert.equal(isPoorSpectrum({ skipped: true }), false);
  });

  it("umbrales configurables", () => {
    assert.equal(
      isPoorSpectrum(FINE, { slopeThresholdDb: -5, dropThresholdDb: -2 }),
      true,
    );
    assert.equal(
      isPoorSpectrum(POOR, { slopeThresholdDb: -60, dropThresholdDb: -8 }),
      false,
    );
  });

  it("hallazgo baja con métricas, y auditTrack lo incluye", () => {
    const finding = spectrumFinding(POOR);
    assert.equal(finding.severity, "baja");
    assert.equal(finding.code, "espectro-fuente-pobre");
    assert.deepEqual(finding.spectrum, POOR);
    assert.match(finding.message, /-54\.85/);
    const entry = auditTrack({
      track: { artist: "Artista", name: "Tema", duration: 200 },
      file: "Todo/Artista - Tema.opus",
      probe: { codec: "opus", bitrateKbps: 141, duration: 200, size: 200_000, tags: {} },
      lrcText: "[00:01.00]hola\n",
      spectrum: POOR,
    });
    assert.ok(entry.findings.some((f) => f.code === "espectro-fuente-pobre"));
    assert.deepEqual(entry.spectrum, POOR);
  });

  it("nunca entra a ningún plan --fix", () => {
    const report = {
      tracks: [
        {
          name: "Artista - Tema",
          file: "Todo/Artista - Tema.opus",
          findings: [spectrumFinding(POOR)],
        },
      ],
    };
    for (const opts of [
      {},
      { fixQuality: true },
      { fixDurations: true, fixDurationsAll: true, fixLyrics: true, fixQuality: true },
    ]) {
      const plan = planFix(report, opts);
      assert.equal(plan.actions.length, 0);
      assert.equal(plan.audioToBackup.length, 0);
    }
  });
});

describe("22 espectro: integración auditoría", () => {
  it("biblioteca completa: mide, marca, cachea y re-corre sin medir", async () => {
    const dir = makeLibrary();
    const cache = fakeCache();
    let calls = 0;
    const spectrum = {
      enabled: true,
      cache,
      measureFn: async (full) => {
        calls++;
        return full.includes("Tema") ? POOR : FINE;
      },
    };
    const args = {
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: noFingerprint,
      spectrum,
    };
    const report = await auditWholeLibrary(args);
    assert.equal(calls, 2);
    assert.equal(report.summary.spectrum.measured, 2);
    assert.equal(report.summary.spectrum.flagged, 1);
    assert.equal(report.summary.byCode["espectro-fuente-pobre"], 1);
    const flagged = report.tracks.find((t) => t.file.includes("Tema"));
    assert.deepEqual(flagged.spectrum, POOR);
    assert.ok(cache.saves >= 1);

    const again = await auditWholeLibrary(args);
    assert.equal(calls, 2); // todo de caché
    assert.equal(again.summary.spectrum.fromCache, 2);
    assert.equal(again.summary.spectrum.flagged, 1);

    // Archivo cambiado (tamaño distinto): solo ese se re-mide.
    fs.writeFileSync(path.join(dir, "Todo", "Artista - Tema.opus"), Buffer.alloc(210_000, 3));
    await auditWholeLibrary(args);
    assert.equal(calls, 3);
  });

  it("con URLs solo mide las pistas auditadas, no la biblioteca", async () => {
    const dir = makeLibrary();
    const measured = [];
    const report = await auditExpectedTracks({
      tracks: [{ artist: "Artista", artists: ["Artista"], name: "Tema", duration: 200, list_name: "Todo" }],
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: noFingerprint,
      spectrum: {
        enabled: true,
        cache: fakeCache(),
        measureFn: async (full) => {
          measured.push(full);
          return POOR;
        },
      },
    });
    assert.equal(measured.length, 1);
    assert.ok(measured[0].includes("Tema"));
    assert.equal(report.summary.spectrum.files, 1);
    assert.equal(report.summary.spectrum.flagged, 1);
  });

  it("sin ffmpeg: detecta en el primero, no insiste y no rompe", async () => {
    const dir = makeLibrary();
    let calls = 0;
    const report = await auditWholeLibrary({
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: noFingerprint,
      spectrum: {
        enabled: true,
        cache: fakeCache(),
        measureFn: async () => {
          calls++;
          return { skipped: true, unavailable: true, reason: "ffmpeg no disponible" };
        },
      },
    });
    assert.equal(calls, 1);
    assert.equal(report.summary.spectrum.unavailableReason, "ffmpeg no disponible");
    assert.equal(report.summary.spectrum.skipped, 2);
    assert.equal(report.summary.byCode["espectro-fuente-pobre"] ?? 0, 0);
  });

  it("error por pista (throw incluido) se cuenta y sigue", async () => {
    const dir = makeLibrary();
    const report = await auditWholeLibrary({
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: noFingerprint,
      spectrum: {
        enabled: true,
        cache: fakeCache(),
        measureFn: async (full) => {
          if (full.includes("Tema")) throw new Error("decode roto");
          return FINE;
        },
      },
    });
    assert.equal(report.summary.spectrum.skipped, 1);
    assert.equal(report.summary.spectrum.measured, 1);
  });

  it("apagado: no mide, sin resumen y sin hallazgo", async () => {
    const dir = makeLibrary();
    let calls = 0;
    const report = await auditWholeLibrary({
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: noFingerprint,
      spectrum: null,
    });
    assert.equal(calls, 0);
    assert.equal(report.summary.spectrum, null);
    assert.equal(report.summary.byCode["espectro-fuente-pobre"] ?? 0, 0);
  });
});

describe("22 espectro: FFT sintética y config", () => {
  it("ruido con agudos cortados cae más que ruido completo", () => {
    // Ruido determinista (LCG) 30 s a 48 kHz.
    let seed = 123456789;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648 - 0.5;
    };
    const full = new Int16Array(48000 * 30);
    for (let i = 0; i < full.length; i++) full[i] = Math.round(next() * 20000);
    // Lowpass fuerte: media móvil repetida mata los agudos.
    let cut = Float64Array.from(full);
    for (let pass = 0; pass < 16; pass++) {
      const out = new Float64Array(cut.length);
      for (let i = 0; i < cut.length; i++) {
        out[i] = ((cut[i - 1] ?? cut[i]) + cut[i] + (cut[i + 1] ?? cut[i])) / 3;
      }
      cut = out;
    }
    const cutPcm = Int16Array.from(cut, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 8))));
    const fullMetrics = measureSpectrumPcm(full);
    const cutMetrics = measureSpectrumPcm(cutPcm);
    assert.ok(fullMetrics && cutMetrics);
    assert.ok(cutMetrics.slope14to20 < fullMetrics.slope14to20 - 3,
      `${cutMetrics.slope14to20} vs ${fullMetrics.slope14to20}`);
    assert.ok(cutMetrics.drop16to20 < fullMetrics.drop16to20);
    assert.equal(isPoorSpectrum(fullMetrics), false);
  });

  it("config: defaults -30/-8 y validación de rango", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-espectro-config-"));
    const write = (extra) => {
      const file = path.join(dir, "config.json");
      fs.writeFileSync(file, JSON.stringify({
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
        ...extra,
      }));
      return file;
    };
    const config = new Config({ configPath: write({}) });
    assert.equal(config.get("spectrum.enabled"), true);
    assert.equal(config.get("spectrum.slope_threshold_db"), -30);
    assert.equal(config.get("spectrum.drop_threshold_db"), -8);
    assert.throws(
      () => new Config({ configPath: write({ spectrum: { slope_threshold_db: 5 } }) }),
      /spectrum\.slope_threshold_db/,
    );
    assert.throws(
      () => new Config({ configPath: write({ spectrum: { enabled: "si" } }) }),
      /spectrum\.enabled/,
    );
  });
});
