// Auditoría de biblioteca: casos reales de El Amor (dúo feat. no
// pedido, Llueve con nombre esperado, bitrate pobre, .lrc dúo) y
// canción correcta sin falsos positivos.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFixBackups,
  auditExpectedTracks,
  auditTrack,
  auditWholeLibrary,
  formatAuditReport,
  planFix,
  qualityFinding,
} from "../src/audit/libraryAudit.js";
import { parseCliArgs, runAudit } from "../src/audit/runAudit.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  name: "El Amor",
  duration: 248,
  album_name: "El Patrón (La Victoria)",
  list_name: "Comunes",
};
const goodLrc = [
  "[ar:Tito El Bambino]",
  "[ti:El Amor]",
  "[00:12.60] El amor es una magia",
  "[00:30.00] Una simple fantasía",
  "[01:00.00] Es como un sueño",
  "[01:30.00] Y al fin lo encontré",
  "[02:00.00] Y va creciendo",
  "[02:30.00] Como nubes en el cielo",
  "[03:00.00] Dando vueltas por el mundo",
  "[03:40.00] Así es el amor",
].join("\n");
const codes = (entry) => entry.findings.map((f) => f.code);

describe("auditoría: clasificación por pista", () => {
  it("canción correcta sin falsos positivos", () => {
    const entry = auditTrack({
      track: elAmor,
      file: "Comunes/Tito _El Bambino_ - El Amor.opus",
      probe: {
        codec: "opus",
        bitrateKbps: 141,
        duration: 248,
        size: 4_000_000,
        tags: { title: "El Amor", artist: 'Tito "El Bambino"' },
      },
      lrcText: goodLrc,
    });
    assert.deepEqual(entry.findings, []);
  });

  it("dúo feat. no pedido en tags y .lrc dúo se detectan", () => {
    const entry = auditTrack({
      track: elAmor,
      file: "Comunes/Tito _El Bambino_ - El Amor.opus",
      probe: {
        codec: "opus",
        bitrateKbps: 141,
        duration: 248,
        size: 4_000_000,
        tags: {
          title: "El Amor (feat. Jenni Rivera)",
          artist: 'Tito "El Bambino"',
        },
      },
      lrcText: goodLrc.replace(
        "[ar:Tito El Bambino]",
        "[ar:Tito El Bambino feat. Jenni Rivera]",
      ),
    });
    assert.ok(codes(entry).includes("invitado-no-pedido"));
    assert.ok(codes(entry).includes("lrc-otra-version"));
  });

  it("Llueve con nombre esperado: duración distinta; con su nombre: otra canción", () => {
    const renamed = auditTrack({
      track: elAmor,
      file: "Comunes/Tito _El Bambino_ - El Amor.opus",
      probe: {
        codec: "opus",
        bitrateKbps: 141,
        duration: 238,
        size: 4_000_000,
        tags: { title: "El Amor", artist: 'Tito "El Bambino"' },
      },
      lrcText: goodLrc,
    });
    assert.ok(codes(renamed).includes("duracion-distinta"));
    const named = auditTrack({
      track: elAmor,
      file: "Comunes/Tito _El Bambino_ - Llueve El Amor.opus",
      probe: {
        codec: "opus",
        bitrateKbps: 141,
        duration: 238,
        size: 4_000_000,
        tags: { title: "Llueve El Amor", artist: 'Tito "El Bambino"' },
      },
      lrcText: goodLrc,
    });
    assert.ok(codes(named).includes("posible-otra-cancion"));
  });

  it("bitrate pobre por códec: 129 mp4a sí, 141 opus no", () => {
    assert.equal(qualityFinding({ codec: "aac", bitrateKbps: 129 }).code, "bitrate-pobre");
    assert.equal(qualityFinding({ codec: "opus", bitrateKbps: 141 }), null);
    assert.equal(qualityFinding({ codec: "opus", bitrateKbps: 80 }).severity, "media");
    assert.equal(qualityFinding({ skipped: true, bitrateKbps: null }), null);
  });

  it("ausente, sin .lrc y letra plana", () => {
    assert.deepEqual(codes(auditTrack({ track: elAmor, file: null })), [
      "archivo-ausente",
    ]);
    const base = {
      track: elAmor,
      file: "Comunes/Tito _El Bambino_ - El Amor.opus",
      probe: { codec: "opus", bitrateKbps: 141, duration: 248, size: 4_000_000, tags: {} },
    };
    assert.ok(codes(auditTrack({ ...base, lrcText: null })).includes("lrc-ausente"));
    assert.ok(
      codes(auditTrack({ ...base, lrcText: null, plainLyrics: true })).includes(
        "lrc-plana",
      ),
    );
  });
});

describe("auditoría: biblioteca en disco y fix", () => {
  const makeLibrary = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-audit-"));
    const comunes = path.join(dir, "Comunes");
    fs.mkdirSync(comunes);
    fs.writeFileSync(path.join(comunes, "Tito _El Bambino_ - El Amor.opus"), "audio");
    fs.writeFileSync(
      path.join(comunes, "Tito _El Bambino_ - El Amor.lrc"),
      goodLrc.replace("[ar:Tito El Bambino]", "[ar:Tito El Bambino feat. Jenni Rivera]"),
    );
    return dir;
  };
  const probeDuo = async () => ({
    codec: "aac",
    bitrateKbps: 129,
    duration: 248,
    size: 4_000_000,
    tags: { title: "El Amor (feat. Jenni Rivera)", artist: 'Tito "El Bambino"' },
  });

  it("reporte con severidades y plan de fix sin calidad por defecto", async () => {
    const dir = makeLibrary();
    const report = await auditExpectedTracks({
      tracks: [elAmor],
      musicDir: dir,
      probeFile: probeDuo,
    });
    assert.equal(report.summary.tracks, 1);
    assert.ok(report.summary.byCode["invitado-no-pedido"] >= 1);
    assert.ok(report.summary.byCode["bitrate-pobre"] >= 1);
    assert.match(formatAuditReport(report), /invitado que Spotify no pide/);
    const plan = planFix(report);
    assert.equal(plan.audioToBackup.length, 1);
    assert.equal(plan.lyricsToBackup.length, 1);
    const moved = applyFixBackups(plan, dir);
    assert.equal(moved.length, 2);
    assert.ok(fs.existsSync(path.join(dir, moved[0].to)));
    assert.ok(!fs.existsSync(path.join(dir, "Comunes/Tito _El Bambino_ - El Amor.opus")));
  });

  it("toda la biblioteca sin Spotify: calidad y letra, sin inventar feat", async () => {
    const dir = makeLibrary();
    const report = await auditWholeLibrary({ musicDir: dir, probeFile: probeDuo });
    assert.equal(report.mode, "biblioteca");
    assert.equal(report.summary.tracks, 1);
    assert.ok(report.summary.byCode["bitrate-pobre"] >= 1);
  });

  it("runAudit --fix aparta a .bak y re-descarga vía rerun inyectado", async () => {
    const dir = makeLibrary();
    const logDir = path.join(dir, "logs");
    const config = {
      get: (key, fallback) =>
        ({ "paths.music": dir, "paths.log": logDir, concurrency: 2 })[key] ??
        fallback,
    };
    let rerunInputs = null;
    const { exitCode, moved } = await runAudit(
      ["https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H"],
      {
        config,
        fix: true,
        deps: {
          probeFile: probeDuo,
          metadata: {
            fetch: async () => [{ ...elAmor }],
            fetchCollectionName: async () => "Comunes",
          },
          rerun: async (inputs) => {
            rerunInputs = inputs;
            return { exitCode: 0 };
          },
        },
      },
    );
    assert.equal(exitCode, 0);
    assert.equal(moved.length, 2);
    assert.equal(rerunInputs.length, 1);
    assert.ok(fs.existsSync(path.join(logDir, "audit-report.json")));
  });

  it("parseCliArgs separa flags de URLs", () => {
    assert.deepEqual(
      parseCliArgs(["--audit", "--fix", "https://open.spotify.com/playlist/X"]),
      {
        audit: true,
        watch: false,
        fix: true,
        fixDurations: false,
        fixDurationsAll: false,
        fixLyrics: false,
        fixQuality: false,
        fixSilence: false,
        refreshMetadata: false,
        whisperLibrary: false,
        inputs: ["https://open.spotify.com/playlist/X"],
        unknownFlags: [],
      },
    );
  });
});
