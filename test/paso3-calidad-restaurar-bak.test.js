// Paso 3: auto-restauración .bak sin reemplazo + reporte de
// calidad por corrida medido con ffprobe (fixtures, sin red).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFixBackups,
  restoreBackupsWithoutReplacement,
} from "../src/audit/libraryAudit.js";
import { runAudit } from "../src/audit/runAudit.js";
import {
  buildQualityReport,
  formatQualityReport,
  summarizeQuality,
  writeQualityReport,
} from "../src/report/qualityReport.js";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "spo-paso3-"));

describe("auto-restauración .bak", () => {
  it("sin reemplazo restaura audio y letra a su nombre original", () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, "Todo"));
    const audio = "Todo/La Santa Grifa - Amnesia.opus";
    const lrc = "Todo/La Santa Grifa - Amnesia.lrc";
    fs.writeFileSync(path.join(dir, audio), "audio-viejo");
    fs.writeFileSync(path.join(dir, lrc), "[00:01.00] hola");
    const moved = applyFixBackups(
      { audioToBackup: [audio], lyricsToBackup: [lrc] },
      dir,
    );
    assert.equal(moved.length, 2);
    const { restored, kept, failed } =
      restoreBackupsWithoutReplacement(moved, dir);
    assert.equal(restored.length, 2);
    assert.equal(kept.length, 0);
    assert.equal(failed.length, 0);
    assert.equal(fs.readFileSync(path.join(dir, audio), "utf8"), "audio-viejo");
    assert.ok(fs.existsSync(path.join(dir, lrc)));
    for (const m of moved) assert.ok(!fs.existsSync(path.join(dir, m.to)));
  });

  it("con reemplazo no restaura ni sobrescribe; el .bak queda de respaldo", () => {
    const dir = tmpDir();
    const audio = "A - B.opus";
    fs.writeFileSync(path.join(dir, audio), "viejo");
    const moved = applyFixBackups(
      { audioToBackup: [audio], lyricsToBackup: [] },
      dir,
    );
    fs.writeFileSync(path.join(dir, audio), "nuevo-mejor");
    const { restored, kept, failed } =
      restoreBackupsWithoutReplacement(moved, dir);
    assert.equal(restored.length, 0);
    assert.equal(kept.length, 1);
    assert.equal(failed.length, 0);
    assert.equal(fs.readFileSync(path.join(dir, audio), "utf8"), "nuevo-mejor");
    assert.equal(
      fs.readFileSync(path.join(dir, moved[0].to), "utf8"),
      "viejo",
    );
  });

  it("audio nuevo sin letra nueva: la letra vieja vuelve junto a él", () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, "A - B.opus"), "viejo");
    fs.writeFileSync(path.join(dir, "A - B.lrc"), "[00:01.00] hola");
    const moved = applyFixBackups(
      { audioToBackup: ["A - B.opus"], lyricsToBackup: ["A - B.lrc"] },
      dir,
    );
    fs.writeFileSync(path.join(dir, "A - B.opus"), "nuevo");
    const { restored, kept } = restoreBackupsWithoutReplacement(moved, dir);
    assert.deepEqual(restored.map((m) => m.from), ["A - B.lrc"]);
    assert.deepEqual(kept.map((m) => m.from), ["A - B.opus"]);
    assert.ok(fs.existsSync(path.join(dir, "A - B.lrc")));
  });

  it("respaldo desaparecido se reporta como fallo, no se inventa", () => {
    const dir = tmpDir();
    const { restored, failed } = restoreBackupsWithoutReplacement(
      [{ from: "A - B.opus", to: "A - B.opus.bak" }],
      dir,
    );
    assert.equal(restored.length, 0);
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /ya no existe/);
  });

  it("corrida --fix completa: re-descarga fallida deja la pista como estaba", async () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, "Comunes"));
    const file = "Comunes/Panteon Rococo - Vendedora de Caricias.opus";
    fs.writeFileSync(path.join(dir, file), "audio-original");
    fs.writeFileSync(
      path.join(dir, file.replace(".opus", ".lrc")),
      "[00:10.00] hola\n[05:29.57] otra versión\n",
    );
    const track = {
      artist: "Panteon Rococo",
      artists: ["Panteon Rococo"],
      name: "Vendedora de Caricias",
      duration: 225,
      list_name: "Comunes",
    };
    const { exitCode, restored, notRestored } = await runAudit(
      ["https://open.spotify.com/playlist/X"],
      {
        config: {
          get: (key, fallback) =>
            ({
              "paths.music": dir,
              "paths.log": path.join(dir, "logs"),
              concurrency: 2,
            })[key] ?? fallback,
        },
        fixDurations: true,
        fixLyrics: true,
        deps: {
          probeFile: async () => ({
            codec: "opus",
            bitrateKbps: 139,
            duration: 234,
            size: 4_000_000,
            tags: { title: "Vendedora de Caricias", artist: "Panteon Rococo" },
          }),
          metadata: {
            fetch: async () => [{ ...track }],
            fetchCollectionName: async () => "Comunes",
          },
          rerun: async () => {
            throw new Error("SABR sin formatos");
          },
        },
      },
    );
    assert.equal(exitCode, 1);
    assert.equal(notRestored.length, 0);
    assert.ok(restored.some((m) => m.from === file));
    assert.equal(
      fs.readFileSync(path.join(dir, file), "utf8"),
      "audio-original",
    );
    assert.ok(
      fs.existsSync(path.join(dir, file.replace(".opus", ".lrc"))),
      "letra restaurada también",
    );
  });
});

describe("reporte de calidad por corrida", () => {
  const makeLibrary = () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, "Todo"));
    for (const name of ["A.opus", "B.opus", "C.m4a", "D.opus"])
      fs.writeFileSync(path.join(dir, "Todo", name), "x");
    fs.writeFileSync(path.join(dir, "Todo", "A.lrc"), "[00:01.00] hola");
    fs.writeFileSync(path.join(dir, "Todo", "B.lyrics.txt"), "plana");
    return dir;
  };
  const probes = {
    "A.opus": { codec: "opus", bitrateKbps: 150, duration: 200 },
    "B.opus": { codec: "opus", bitrateKbps: 135, duration: 210 },
    "C.m4a": { codec: "aac", bitrateKbps: 129, duration: 190 },
    "D.opus": { codec: "opus", bitrateKbps: 96, duration: 180 },
  };
  const probeFile = async (full) => probes[path.basename(full)];

  it("distribución, promedio/mediana, códecs, peor pista y letras", async () => {
    const dir = makeLibrary();
    const report = await buildQualityReport({
      musicDir: dir,
      runFiles: ["Todo/A.opus", "Todo/B.opus", "Todo/C.m4a"],
      libraryFiles: ["Todo/A.opus", "Todo/B.opus", "Todo/C.m4a", "Todo/D.opus"],
      probeFile,
      enriched: { pending: 3, enriched: 2, failed: 0 },
      failed: [{ name: "X - Y", reason: "SABR" }],
    });
    assert.equal(report.ffprobeAvailable, true);
    assert.deepEqual(report.run.distribution, {
      gte140: 1,
      "130-139": 1,
      "110-129": 1,
      lt110: 0,
    });
    assert.equal(report.run.averageKbps, 138);
    assert.equal(report.run.medianKbps, 135);
    assert.deepEqual(report.run.codecs, { opus: 2, aac: 1 });
    assert.equal(report.run.worst.file, "Todo/C.m4a");
    assert.equal(report.run.worst.bitrateKbps, 129);
    assert.deepEqual(report.run.lyrics, {
      sincronizada: 1,
      plana: 1,
      ausente: 1,
    });
    assert.equal(report.library.tracks, 4);
    assert.equal(report.library.distribution.lt110, 1);
    assert.equal(report.library.worst.bitrateKbps, 96);
    const text = formatQualityReport(report);
    assert.match(text, /CALIDAD \(ffprobe\)/);
    assert.match(text, /Peor pista: Todo\/C\.m4a \(129 kbps aac\)/);
    assert.match(text, /Enriquecidas \(ISRC\/género\): 2\/3/);
    assert.match(text, /X - Y: SABR/);
    assert.match(text, /Biblioteca: 4 audios/);
    const file = writeQualityReport(report, path.join(dir, "logs"));
    assert.ok(file.endsWith("quality-report.json"));
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).run.tracks, 3);
  });

  it("sin ffprobe reporta sin bitrate, no inventa", async () => {
    const dir = makeLibrary();
    const report = await buildQualityReport({
      musicDir: dir,
      runFiles: ["Todo/A.opus"],
      libraryFiles: ["Todo/A.opus"],
      probeFile: async () => ({ skipped: true, reason: "ffprobe no disponible" }),
    });
    assert.equal(report.ffprobeAvailable, false);
    assert.equal(report.run.measured, 0);
    assert.equal(report.run.averageKbps, null);
    assert.equal(report.run.worst, null);
    assert.match(formatQualityReport(report), /ffprobe no disponible/);
  });

  it("summarizeQuality con mediana par y conjunto vacío", () => {
    const empty = summarizeQuality([]);
    assert.equal(empty.averageKbps, null);
    assert.equal(empty.medianKbps, null);
    const even = summarizeQuality([
      { file: "a", codec: "opus", bitrateKbps: 130, lyrics: "ausente" },
      { file: "b", codec: "opus", bitrateKbps: 141, lyrics: "ausente" },
    ]);
    assert.equal(even.medianKbps, 135.5);
  });
});
