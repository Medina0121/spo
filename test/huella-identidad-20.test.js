// Ítem 20 A1: huella acústica + identidad en auditoría, report-only.
// Sin red ni fpcalc real: spawn inyectado y huellas sintéticas.
// Referencia Termux 2026-12-20: misma grabación 98.8%, otra 53.2%.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifySimilarity,
  fingerprintFile,
  fingerprintSimilarity,
  parseFpcalcOutput,
} from "../src/utils/audioFingerprint.js";
import { splitArtistTitle } from "../src/spotify/YtDlpFallback.js";
import {
  analyzeIdentity,
  auditTrack,
  auditWholeLibrary,
  fingerprintLibrary,
  planFix,
  probeAudioFile,
} from "../src/audit/libraryAudit.js";

// Huella pseudoaleatoria determinista (LCG) de n frames.
const makeFingerprint = (seed, n = 948) => {
  let state = seed >>> 0;
  return Array.from({ length: n }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  });
};
// Re-encode simulado: voltea ~1.2% de bits, como el 98.8% medido.
const reencode = (fp) =>
  fp.map((v, i) => (i % 8 === 0 ? (v ^ (1 << (i % 32))) >>> 0 : v));

const fakeSpawn = ({ stdout = "", stderr = "", status = 0, error = null, hang = false }) =>
  () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit("close", null);
    queueMicrotask(() => {
      if (error) {
        child.emit("error", error);
        return;
      }
      if (hang) return;
      if (stdout) child.stdout.emit("data", stdout);
      if (stderr) child.stderr.emit("data", stderr);
      child.emit("close", status);
    });
    return child;
  };

describe("huella: parseo y similitud", () => {
  it("parsea DURATION/FINGERPRINT con enteros con signo", () => {
    const parsed = parseFpcalcOutput("DURATION=181\nFINGERPRINT=1976989295,-123,0\n");
    assert.equal(parsed.duration, 181);
    assert.deepEqual(parsed.fingerprint, [1976989295, (-123) >>> 0, 0]);
    assert.equal(parseFpcalcOutput("basura"), null);
    assert.equal(parseFpcalcOutput(""), null);
  });

  it("idéntica 100%, re-encodeada ≥90%, otra canción <70%", () => {
    const a = makeFingerprint(42);
    assert.equal(fingerprintSimilarity(a, a).similarity, 100);
    const re = fingerprintSimilarity(a, reencode(a));
    assert.ok(re.similarity >= 90, `re-encodeada: ${re.similarity}`);
    assert.equal(re.classification, "misma-grabacion");
    const other = fingerprintSimilarity(a, makeFingerprint(777));
    assert.ok(other.similarity < 70, `otra: ${other.similarity}`);
    assert.equal(other.classification, "distinta");
  });

  it("intro desplazada se encuentra con offset", () => {
    const a = makeFingerprint(42);
    const shifted = [...makeFingerprint(9, 40), ...a.slice(0, 908)];
    const result = fingerprintSimilarity(a, shifted);
    assert.ok(result.similarity >= 90, `offset: ${result.similarity}`);
    assert.equal(result.offset, 40);
  });

  it("umbrales de clasificación", () => {
    assert.equal(classifySimilarity(98.8), "misma-grabacion");
    assert.equal(classifySimilarity(90), "misma-grabacion");
    assert.equal(classifySimilarity(89.9), "dudosa");
    assert.equal(classifySimilarity(70), "dudosa");
    assert.equal(classifySimilarity(53.2), "distinta");
    assert.equal(classifySimilarity(null), "sin-datos");
    assert.equal(fingerprintSimilarity([], [1, 2, 3]), null);
  });
});

describe("huella: fingerprintFile degrada sin tumbar", () => {
  it("éxito parsea la salida", async () => {
    const result = await fingerprintFile("/x.opus", {
      spawnFn: fakeSpawn({ stdout: "DURATION=181\nFINGERPRINT=1,2,3\n" }),
    });
    assert.equal(result.skipped, false);
    assert.deepEqual(result.fingerprint, [1, 2, 3]);
  });

  it("ENOENT: skipped + unavailable", async () => {
    const err = Object.assign(new Error("spawn fpcalc ENOENT"), { code: "ENOENT" });
    const result = await fingerprintFile("/x.opus", { spawnFn: fakeSpawn({ error: err }) });
    assert.equal(result.skipped, true);
    assert.equal(result.unavailable, true);
    assert.match(result.reason, /fpcalc no disponible/);
  });

  it("timeout duro mata y degrada", async () => {
    const result = await fingerprintFile("/x.opus", {
      spawnFn: fakeSpawn({ hang: true }),
      timeoutMs: 20,
    });
    assert.equal(result.skipped, true);
    assert.match(result.reason, /excedió/);
  });

  it("exit != 0 y salida ilegible degradan", async () => {
    const bad = await fingerprintFile("/x.opus", {
      spawnFn: fakeSpawn({ status: 1, stderr: "nope" }),
    });
    assert.equal(bad.skipped, true);
    const garbage = await fingerprintFile("/x.opus", {
      spawnFn: fakeSpawn({ stdout: "hola" }),
    });
    assert.equal(garbage.skipped, true);
  });
});

describe("probe: tags stream+format e ISRC", () => {
  const probeSpawn = (payload) => (cmd, args) => {
    assert.ok(args.some((a) => a.includes("stream_tags=")));
    assert.ok(args.some((a) => a.includes("format_tags=")));
    return fakeSpawn({ stdout: JSON.stringify(payload) })();
  };

  it("opus: tags en stream, ISRC normalizado", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-probe-"));
    const file = path.join(dir, "x.opus");
    fs.writeFileSync(file, "audio");
    const probe = await probeAudioFile(file, {
      spawnFn: probeSpawn({
        streams: [{
          codec_type: "audio",
          codec_name: "opus",
          bit_rate: "141000",
          tags: { title: "El Amor", artist: "Tito", isrc: " usxx10000001 " },
        }],
        format: { duration: "248", bit_rate: "141000", tags: {} },
      }),
    });
    assert.equal(probe.tags.title, "El Amor");
    assert.equal(probe.tags.isrc, "USXX10000001");
  });

  it("mp3: tags en format siguen funcionando", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-probe-"));
    const file = path.join(dir, "x.mp3");
    fs.writeFileSync(file, "audio");
    const probe = await probeAudioFile(file, {
      spawnFn: probeSpawn({
        streams: [{ codec_type: "audio", codec_name: "mp3", bit_rate: "320000", tags: {} }],
        format: {
          duration: "200",
          bit_rate: "320000",
          tags: { title: "Tema", artist: "Artista", ISRC: "MX0000000001" },
        },
      }),
    });
    assert.equal(probe.tags.title, "Tema");
    assert.equal(probe.tags.isrc, "MX0000000001");
  });
});

describe("identidad: clusters y conflictos report-only", () => {
  const a = makeFingerprint(42);
  const records = [
    { file: "Guar/Tema.opus", isrc: "USXX10000001", fingerprint: a },
    { file: "Todo/Otro Nombre.opus", isrc: "USXX10000001", fingerprint: reencode(a) },
    { file: "Todo/Distinta.opus", isrc: "USXX10000001", fingerprint: makeFingerprint(777) },
    { file: "In/Sin Isrc.opus", isrc: null, fingerprint: makeFingerprint(1234) },
  ];

  it("duplicado por huella, conflicto mismo ISRC y cobertura", () => {
    const identity = analyzeIdentity(records);
    assert.equal(identity.summary.duplicateClusters, 1);
    assert.equal(identity.summary.duplicateFiles, 2);
    assert.ok(identity.summary.isrcConflicts >= 1);
    assert.deepEqual(identity.summary.isrc, { withIsrc: 3, total: 4, percent: 75 });
    const codes = (file) =>
      (identity.findingsByFile.get(file) || []).map((f) => f.code);
    assert.ok(codes("Guar/Tema.opus").includes("duplicado-huella"));
    assert.ok(codes("Todo/Distinta.opus").includes("isrc-conflicto"));
    assert.deepEqual(codes("In/Sin Isrc.opus"), []);
  });

  it("misma huella con ISRC distintos es conflicto", () => {
    const identity = analyzeIdentity([
      { file: "A/x.opus", isrc: "USXX10000001", fingerprint: a },
      { file: "B/x.opus", isrc: "USXX10000002", fingerprint: reencode(a) },
    ]);
    const codes = (identity.findingsByFile.get("A/x.opus") || []).map((f) => f.code);
    assert.ok(codes.includes("duplicado-huella"));
    assert.ok(codes.includes("isrc-conflicto"));
  });

  it("los hallazgos nuevos nunca entran a --fix", () => {
    const report = {
      tracks: [{
        name: "Tema",
        file: "Guar/Tema.opus",
        findings: [
          { severity: "baja", code: "duplicado-huella", message: "x" },
          { severity: "media", code: "isrc-conflicto", message: "y" },
        ],
      }],
    };
    for (const opts of [{}, { fixQuality: true, fixLyrics: true, fixDurationsAll: true }]) {
      const plan = planFix(report, opts);
      assert.deepEqual(plan.actions, []);
      assert.deepEqual(plan.audioToBackup, []);
    }
  });
});

describe("identidad: caché y auditoría completa", () => {
  const makeLibrary = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-huella-"));
    for (const sub of ["Guar", "Todo"]) {
      fs.mkdirSync(path.join(dir, sub));
      fs.writeFileSync(path.join(dir, sub, "Artista - Tema.opus"), "audio");
      fs.writeFileSync(path.join(dir, sub, "Artista - Tema.lrc"), "[00:01.00] hola\n");
    }
    return dir;
  };
  const probeOk = async () => ({
    codec: "opus",
    bitrateKbps: 141,
    duration: 200,
    size: 4_000_000,
    tags: { title: "Tema", artist: "Artista", isrc: "USXX10000001" },
  });

  it("caché hit: la segunda corrida no llama fpcalc", async () => {
    const dir = makeLibrary();
    const store = new Map();
    const cache = {
      get: (k) => store.get(k) ?? null,
      set: (k, v) => store.set(k, v),
      save: () => {},
    };
    let calls = 0;
    const fingerprintFileFn = async () => {
      calls++;
      return { skipped: false, duration: 200, fingerprint: makeFingerprint(42) };
    };
    const args = {
      musicDir: dir,
      relativeFiles: ["Guar/Artista - Tema.opus", "Todo/Artista - Tema.opus"],
      fingerprintCache: cache,
      fingerprintFileFn,
    };
    await fingerprintLibrary(args);
    assert.equal(calls, 2);
    const second = await fingerprintLibrary(args);
    assert.equal(calls, 2);
    assert.ok(second.records.every((r) => r.fromCache));
  });

  it("sin fpcalc: aviso info y la auditoría sigue", async () => {
    const dir = makeLibrary();
    let calls = 0;
    const report = await auditWholeLibrary({
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: async () => {
        calls++;
        return { skipped: true, unavailable: true, reason: "fpcalc no disponible" };
      },
    });
    assert.equal(calls, 1); // detecta en el primero y no insiste
    assert.equal(report.summary.identity.fingerprinted, 0);
    assert.equal(report.summary.byCode["sin-fpcalc"], 2);
    assert.equal(report.summary.identity.isrc.withIsrc, 2);
  });

  it("duplicados entre carpetas en el reporte", async () => {
    const dir = makeLibrary();
    const report = await auditWholeLibrary({
      musicDir: dir,
      probeFile: probeOk,
      fingerprintFileFn: async () => ({
        skipped: false,
        duration: 200,
        fingerprint: makeFingerprint(42),
      }),
    });
    assert.equal(report.summary.identity.duplicateClusters, 1);
    assert.equal(report.summary.byCode["duplicado-huella"], 2);
    assert.equal(report.tracks[0].probe.isrc, "USXX10000001");
  });
});

describe("correcciones tras primera auditoría real", () => {
  it("splitArtistTitle respeta guion en el artista", () => {
    for (const [name, artist, title] of [
      ["Haus-A-Holics - Que Pasa", "Haus-A-Holics", "Que Pasa"],
      ["In-Grid - Tu Es Foutu - Radio Edit", "In-Grid", "Tu Es Foutu - Radio Edit"],
      ["C-Kan - Viajando en una Nube", "C-Kan", "Viajando en una Nube"],
      ["MC Magic, C-Kan - Loco", "MC Magic, C-Kan", "Loco"],
    ]) {
      const parsed = splitArtistTitle(name);
      assert.equal(parsed.artist, artist, name);
      assert.equal(parsed.title, title, name);
    }
  });

  it("splitArtistTitle cae a guion pegado sin separador espaciado", () => {
    const parsed = splitArtistTitle("Artista-Título");
    assert.equal(parsed.artist, "Artista");
    assert.equal(parsed.title, "Título");
  });

  it("interna: descalce tags/nombre es media, sin falsos alta", () => {
    const entry = auditTrack({
      track: {
        artist: "Rauw Alejandro, Chencho Corleone, KEVVO",
        artists: ["Rauw Alejandro", "Chencho Corleone", "KEVVO"],
        name: "El Efecto - Remix",
        duration: 200,
      },
      file: "Todo/Rauw Alejandro - El Efecto - Remix.opus",
      probe: {
        codec: "opus", bitrateKbps: 141, duration: 200, size: 4_000_000,
        tags: { title: "El Efecto", artist: "Rauw Alejandro" },
      },
      lrcText: "[00:01.00] hola\n",
      internal: true,
    });
    const codes = entry.findings.map((f) => f.code);
    assert.ok(codes.includes("descalce-tags-nombre"));
    assert.ok(!codes.includes("posible-otra-cancion"));
    assert.ok(!codes.includes("invitado-no-pedido"));
    assert.ok(!codes.includes("mix-no-pedido"));
    assert.ok(entry.findings.every((f) => f.severity !== "alta"));
    assert.match(entry.findings[0].message, /sin referencia Spotify/);
  });

  it("Spotify: el mismo descalce conserva alta", () => {
    const entry = auditTrack({
      track: {
        artist: "Rauw Alejandro",
        artists: ["Rauw Alejandro"],
        name: "El Amor",
        duration: 200,
      },
      file: "Todo/Rauw Alejandro - Llueve El Amor.opus",
      probe: {
        codec: "opus", bitrateKbps: 141, duration: 200, size: 4_000_000,
        tags: { title: "Llueve El Amor", artist: "Rauw Alejandro" },
      },
      lrcText: "[00:01.00] hola\n",
    });
    assert.ok(entry.findings.some(
      (f) => f.code === "posible-otra-cancion" && f.severity === "alta",
    ));
  });

  it("duplicado-huella muestra similitud en mensaje y cluster JSON", () => {
    const a = makeFingerprint(42);
    const identity = analyzeIdentity([
      { file: "Todo/El Clavo.opus", isrc: null, fingerprint: a },
      { file: "Todo/El Clavo - Remix.opus", isrc: null, fingerprint: reencode(a) },
    ]);
    const finding = (identity.findingsByFile.get("Todo/El Clavo.opus") || [])
      .find((f) => f.code === "duplicado-huella");
    assert.match(finding.message, /\(\d+(\.\d+)?%\)/);
    assert.equal(identity.duplicateClusters.length, 1);
    assert.deepEqual(identity.duplicateClusters[0], [
      "Todo/El Clavo.opus",
      "Todo/El Clavo - Remix.opus",
    ]);
    assert.ok(identity.duplicateClusterSimilarities[0][0].similarity >= 90);
  });
});
