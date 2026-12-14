// Autocorrección selectiva: cada categoría ambigua pide su bandera.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditExpectedTracks,
  formatFixPlan,
  planFix,
} from "../src/audit/libraryAudit.js";
import { parseCliArgs, runAudit } from "../src/audit/runAudit.js";

const track = {
  artist: "Panteon Rococo",
  artists: ["Panteon Rococo"],
  name: "Vendedora de Caricias",
  duration: 225,
  list_name: "Comunes",
};
const file = "Comunes/Panteon Rococo - Vendedora de Caricias.opus";
const reportWith = (findings) => ({
  tracks: [{ name: "Panteon Rococo - Vendedora de Caricias", file, findings }],
});
const duration = (severity) => ({
  severity,
  code: "duracion-distinta",
  message: "duración distinta",
});
const invalidLrc = {
  severity: "media",
  code: "lrc-invalida",
  message: ".lrc inválido",
};

describe("fix selectivo: plan por categoría", () => {
  it("duración media solo se corrige con --fix-durations; baja solo con -all", () => {
    const media = reportWith([duration("media")]);
    assert.equal(planFix(media).audioToBackup.length, 0);
    assert.equal(planFix(media, { fixDurations: true }).audioToBackup.length, 1);
    const baja = reportWith([duration("baja")]);
    assert.equal(planFix(baja, { fixDurations: true }).audioToBackup.length, 0);
    assert.equal(
      planFix(baja, { fixDurationsAll: true }).audioToBackup.length,
      1,
    );
    const alta = reportWith([duration("alta")]);
    assert.equal(planFix(alta).audioToBackup.length, 1);
  });

  it(".lrc inválido solo con --fix-lyrics y sin tocar el audio bueno", () => {
    const report = reportWith([invalidLrc]);
    assert.equal(planFix(report).lyricsToBackup.length, 0);
    const plan = planFix(report, { fixLyrics: true });
    assert.equal(plan.audioToBackup.length, 0);
    assert.deepEqual(plan.lyricsToBackup, [
      "Comunes/Panteon Rococo - Vendedora de Caricias.lrc",
    ]);
    assert.deepEqual(plan.lyricsFiles, [file]);
    assert.match(formatFixPlan(plan), /audio intacto/);
  });

  it("letra plana aparta .lrc y .lyrics.txt; ausente re-busca sin apartar audio", () => {
    const plana = planFix(
      reportWith([{ severity: "media", code: "lrc-plana", message: "plana" }]),
      { fixLyrics: true },
    );
    assert.equal(plana.lyricsToBackup.length, 2);
    assert.equal(plana.audioToBackup.length, 0);
    const ausente = planFix(
      reportWith([{ severity: "media", code: "lrc-ausente", message: "sin .lrc" }]),
      { fixLyrics: true },
    );
    assert.deepEqual(ausente.lyricsFiles, [file]);
    assert.equal(ausente.audioToBackup.length, 0);
  });

  it("banderas selectivas implican --fix y se combinan", () => {
    const parsed = parseCliArgs([
      "--audit",
      "--fix-durations",
      "--fix-lyrics",
      "https://open.spotify.com/playlist/X",
    ]);
    assert.equal(parsed.fix, true);
    assert.equal(parsed.fixDurations, true);
    assert.equal(parsed.fixLyrics, true);
    assert.deepEqual(parsed.unknownFlags, []);
  });
});

describe("fix selectivo: corrida completa con fixtures", () => {
  const makeLibrary = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fix-sel-"));
    fs.mkdirSync(path.join(dir, "Comunes"));
    fs.writeFileSync(path.join(dir, file), "audio-bueno");
    // .lrc inválido real: último timestamp muy pasado de la duración.
    fs.writeFileSync(
      path.join(dir, file.replace(".opus", ".lrc")),
      "[00:10.00] hola\n[05:29.57] otra versión\n",
    );
    return dir;
  };
  const probe = async () => ({
    codec: "opus",
    bitrateKbps: 139,
    duration: 234,
    size: 4_000_000,
    tags: { title: "Vendedora de Caricias", artist: "Panteon Rococo" },
  });
  const configFor = (dir) => ({
    get: (key, fallback) =>
      ({ "paths.music": dir, "paths.log": path.join(dir, "logs"), concurrency: 2 })[
        key
      ] ?? fallback,
  });
  const deps = (rerun) => ({
    probeFile: probe,
    metadata: {
      fetch: async () => [{ ...track }],
      fetchCollectionName: async () => "Comunes",
    },
    rerun,
  });

  it("--fix solo no toca duración media ni .lrc inválido", async () => {
    const dir = makeLibrary();
    let rerunCalled = false;
    const { moved } = await runAudit(
      ["https://open.spotify.com/playlist/X"],
      {
        config: configFor(dir),
        fix: true,
        deps: deps(async () => {
          rerunCalled = true;
          return { exitCode: 0 };
        }),
      },
    );
    assert.equal(moved.length, 0);
    assert.equal(rerunCalled, false);
    assert.ok(fs.existsSync(path.join(dir, file)));
  });

  it("--fix-lyrics aparta solo la letra y fuerza re-búsqueda", async () => {
    const dir = makeLibrary();
    let forced = null;
    const { exitCode, moved } = await runAudit(
      ["https://open.spotify.com/playlist/X"],
      {
        config: configFor(dir),
        fixLyrics: true,
        deps: deps(async (inputs, opts) => {
          forced = opts.forceLyricsFiles;
          return { exitCode: 0 };
        }),
      },
    );
    assert.equal(exitCode, 0);
    assert.equal(moved.length, 1);
    assert.ok(moved[0].to.endsWith(".lrc.bak"));
    assert.ok(fs.existsSync(path.join(dir, file)), "audio intacto");
    assert.deepEqual(forced, [file]);
  });

  it("fallo de re-descarga restaura solo el original (sin renombrar .bak)", async () => {
    const dir = makeLibrary();
    const { exitCode, moved, restored, notRestored } = await runAudit(
      ["https://open.spotify.com/playlist/X"],
      {
        config: configFor(dir),
        fixDurations: true,
        fixLyrics: true,
        deps: deps(async () => {
          throw new Error("red caída");
        }),
      },
    );
    assert.equal(exitCode, 1);
    assert.ok(moved.length >= 2);
    // Sin reemplazo, todo vuelve a su nombre original solo.
    assert.equal(notRestored.length, 0);
    assert.ok(restored.some((m) => m.from === file));
    for (const m of moved) {
      assert.ok(fs.existsSync(path.join(dir, m.from)), m.from);
      assert.ok(!fs.existsSync(path.join(dir, m.to)), m.to);
    }
  });

  it("auditoría previa detecta el caso Vendedora (media + inválida)", async () => {
    const dir = makeLibrary();
    const report = await auditExpectedTracks({
      tracks: [track],
      musicDir: dir,
      probeFile: probe,
    });
    const codes = report.tracks[0].findings.map((f) => `${f.code}:${f.severity}`);
    assert.ok(codes.includes("duracion-distinta:media"));
    assert.ok(codes.includes("lrc-invalida:media"));
  });
});
