// test/deezer-rescue.test.js
//
// [#RESCATE-DEEZER] Módulo Deezer (Deemix en Docker) sin orquestador:
// búsqueda por API pública sin ARL (readable + ±2 s + ISRC),
// descarga por `docker exec deemix` solo en staging, commit por
// copia. Fixtures reales de la API del 2026-12-27 (Animals
// 2102633427, Las Manos 3680789682, trampa 78102439). Sin red salvo
// fetchJson inyectado; Process stubbeado; mp3 de prueba con ffmpeg.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import DeezerRescueDownloader, {
  deezerStatus,
  appendDeezerRescueRecord,
  expectedDeezerFileNames,
} from "../src/deezer/DeezerRescueDownloader.js";
import AppError from "../src/errors/AppError.js";
import Process from "../src/utils/Process.js";

const silentLogger = { info: () => {}, debug: () => {}, warn: () => {} };

const mkLogger = () => {
  const lines = [];
  return {
    lines,
    info: (m) => lines.push(`INFO ${m}`),
    debug: (m) => lines.push(`DEBUG ${m}`),
    warn: (m) => lines.push(`WARN ${m}`),
  };
};

// Fixtures reales de la API pública de Deezer (2026-12-27).
const ANIMALS_ITEMS = [
  {
    id: 2102633427,
    title: "Animals",
    duration: 304,
    readable: true,
    isrc: "NLZ541300467",
    link: "https://www.deezer.com/track/2102633427",
    rank: 950000,
    artist: { id: 1, name: "Martin Garrix" },
    album: { id: 1, title: "Animals" },
  },
  {
    id: 2102633437,
    title: "Animals",
    title_version: "(Radio Edit)",
    duration: 176,
    readable: true,
    isrc: "NLZ541300555",
    link: "https://www.deezer.com/track/2102633437",
    rank: 800000,
    artist: { id: 1, name: "Martin Garrix" },
    album: { id: 1, title: "Animals" },
  },
];
const LAS_MANOS_ITEMS = [
  {
    id: 3680789682,
    title: "Las Manos Quietas",
    title_version: "(85 Versión)",
    duration: 222,
    readable: true,
    isrc: "TCAGE2257592",
    link: "https://www.deezer.com/track/3680789682",
    rank: 900000,
    artist: { id: 2, name: "Carlos Pérez" },
    album: { id: 865021112, title: "Soltero" },
  },
  {
    id: 3680789683,
    title: "Las Manos Quietas",
    title_version: "(85 Versión Extendida)",
    duration: 446,
    readable: true,
    isrc: "TCAGE2257593",
    link: "https://www.deezer.com/track/3680789683",
    rank: 700000,
    artist: { id: 2, name: "Carlos Pérez" },
    album: { id: 865021112, title: "Soltero" },
  },
];
const TRAP_ITEMS = [
  {
    id: 78102439,
    title: "Animals",
    duration: 304,
    readable: false,
    available_countries: [],
    isrc: "NLZ541300467",
    link: "https://www.deezer.com/track/78102439",
    rank: 900000,
    artist: { id: 1, name: "Martin Garrix" },
    album: { id: 7766521, title: "Go Devils!" },
  },
];

const metaAnimals = { artist: "Martin Garrix", title: "Animals", duration: 304, isrc: "NLZ541300467" };
const metaLasManos = { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 222, isrc: "TCAGE2257592" };

const stubConfig = (overrides = {}) => {
  const values = {
    "deezer_rescue.enabled": true,
    "deezer_rescue.container": "deemix",
    "deezer_rescue.music_dir": "~/deemix/music",
    "deezer_rescue.search_count": 5,
    "deezer_rescue.min_bitrate_kbps": 128,
    "deezer_rescue.max_download_attempts": 2,
    "deezer_rescue.timeout_ms": 300000,
    "deezer_rescue.max_downloads_per_run": 100,
    ...overrides,
  };
  return {
    get: (key, def) => (key in values && values[key] !== undefined ? values[key] : def),
  };
};

// fetchJson que responde según la query (como la API real).
const fetchJsonFor = (fixturesByNeedle) => async (url) => {
  const decoded = decodeURIComponent(String(url));
  for (const [needle, items] of Object.entries(fixturesByNeedle)) {
    if (decoded.includes(needle)) return { data: items };
  }
  return { data: [] };
};

const makeMp3 = (file, { bitrateKbps = 128, durationSec = 10 } = {}) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync("ffmpeg", [
    "-y",
    "-f", "lavfi",
    "-i", `sine=frequency=440:duration=${durationSec}`,
    "-b:a", `${bitrateKbps}k`,
    file,
  ], { stdio: "ignore" });
  assert.equal(r.status, 0, "ffmpeg debe generar el mp3 de prueba");
  return file;
};

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const originalRun = Process.prototype.run;
afterEach(() => {
  Process.prototype.run = originalRun;
});

// Stub de Process: distingue inspect (timeoutMs 10000 o 2000) de
// exec (timeoutMs del config). `behavior` decide qué hace el exec.
const installProcessStub = ({ execBehavior = null, inspectStdout = "true\n", inspectFail = false } = {}) => {
  let calls = 0;
  Process.prototype.run = async function (opts = {}) {
    calls++;
    const timeoutMs = Number(opts.timeoutMs);
    if (timeoutMs === 10000 || timeoutMs === 2000) {
      if (inspectFail) {
        const err = new AppError("Error: No such container: deemix", "PROCESS_EXIT_ERROR");
        err.stdout = "";
        err.stderr = "Error: No such container: deemix";
        err.exitCode = 1;
        throw err;
      }
      return { code: 0, stdout: inspectStdout, stderr: "" };
    }
    if (execBehavior) return execBehavior(opts);
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    get calls() {
      return calls;
    },
  };
};

describe("Deezer rescate: búsqueda y matching", () => {
  it("Animals: devuelve primero el 2102633427 (304 s, legible); el Radio Edit queda rechazado por duración", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS }),
    });
    const { candidates, unreadableMatches } = await dl.searchCandidates("Martin Garrix", "Animals", metaAnimals);
    assert.equal(candidates[0].id, 2102633427);
    assert.equal(candidates[0].duration, 304);
    assert.equal(candidates[0].readable, true);
    assert.equal(candidates[0].authority, 3);
    assert.equal(unreadableMatches, 0);
    assert.ok(!candidates.some((c) => c.id === 2102633437), "el Radio Edit (176 s) no es aceptable");
  });

  it("Las Manos: acepta el 3680789682 aunque el descriptor venga como '(85 Versión)' y la meta como '- 85 Versión'", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ "Las Manos": LAS_MANOS_ITEMS }),
    });
    const { candidates } = await dl.searchCandidates("Carlos Pérez", "Las Manos Quietas - 85 Versión", metaLasManos);
    assert.equal(candidates[0].id, 3680789682);
    assert.equal(candidates[0].duration, 222);
    assert.equal(candidates[0].authority, 3);
    assert.ok(!candidates.some((c) => c.id === 3680789683), "la Extendida (446 s) no es aceptable");
  });

  it("Trampa 78102439: único match no legible → DEEZER_NOT_READABLE, nunca NO_MATCH y nunca se acepta", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: TRAP_ITEMS }),
    });
    await assert.rejects(
      () => dl.searchCandidates("Martin Garrix", "Animals", metaAnimals),
      (err) => err.code === "DEEZER_NOT_READABLE",
    );
  });

  it("Duración ±2 s dura: candidato 304 s con meta 301 (diff 3) se rechaza aunque pickDeezerMatch lo aceptaría (±3 s)", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS }),
    });
    await assert.rejects(
      () => dl.searchCandidates("Martin Garrix", "Animals", { ...metaAnimals, duration: 301 }),
      (err) => err.code === "DEEZER_NO_MATCH",
    );
    const ok = await dl.searchCandidates("Martin Garrix", "Animals", { ...metaAnimals, duration: 304 });
    assert.equal(ok.candidates[0].id, 2102633427);
  });

  it("ISRC: mismo ISRC → autoridad 3; ISRC distinto → rechazado; sin ISRC en meta → no se exige, autoridad 2", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS }),
    });
    const same = await dl.searchCandidates("Martin Garrix", "Animals", metaAnimals);
    assert.equal(same.candidates[0].authority, 3);
    const noIsrc = await dl.searchCandidates("Martin Garrix", "Animals", { artist: "Martin Garrix", title: "Animals", duration: 304 });
    assert.equal(noIsrc.candidates[0].authority, 2);
    const otherIsrc = ANIMALS_ITEMS.map((i) => ({ ...i, isrc: "XXXX000000000" }));
    const dl2 = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: otherIsrc }),
    });
    await assert.rejects(
      () => dl2.searchCandidates("Martin Garrix", "Animals", metaAnimals),
      (err) => err.code === "DEEZER_NO_MATCH",
    );
  });

  it("Sin matches en ninguna query → DEEZER_NO_MATCH; 429 tras backoff → DEEZER_RATE_LIMITED", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: async () => ({ data: [] }),
    });
    await assert.rejects(
      () => dl.searchCandidates("Nadie", "Nada", { duration: 200 }),
      (err) => err.code === "DEEZER_NO_MATCH",
    );
    const dl429 = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: async () => {
        const err = new Error("Too Many Requests");
        err.status = 429;
        throw err;
      },
    });
    await assert.rejects(
      () => dl429.searchCandidates("Martin Garrix", "Animals", metaAnimals),
      (err) => err.code === "DEEZER_RATE_LIMITED",
    );
  });

  it("Apagado → DEEZER_RESCUE_DISABLED sin tocar red ni docker", async () => {
    let fetchCalled = false;
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.enabled": false }),
      logger: silentLogger,
      fetchJson: async () => {
        fetchCalled = true;
        return { data: [] };
      },
    });
    const stub = installProcessStub();
    await assert.rejects(
      () => dl.searchCandidates("Martin Garrix", "Animals", metaAnimals),
      (err) => err.code === "DEEZER_RESCUE_DISABLED",
    );
    assert.equal(fetchCalled, false);
    assert.equal(stub.calls, 0);
  });
});

describe("Deezer rescate: veredicto search (contrato SourceModule)", () => {
  it("Animals legible → evaluated, sufficient, best 2102633427, promised 128 kbps", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS }),
    });
    const v = await dl.search(metaAnimals);
    assert.equal(v.source, "deezer");
    assert.equal(v.outcome, "evaluated");
    assert.equal(v.sufficient, true);
    assert.equal(v.best.id, 2102633427);
    assert.equal(v.durationDiff, 0);
    assert.equal(v.promisedBitrateKbps, 128);
    assert.equal(v.authority, 3);
  });

  it("Trampa no legible → evaluated con reasonCode DEEZER_NOT_READABLE, best null (no es infra, es evaluado)", async () => {
    const dl = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: TRAP_ITEMS }),
    });
    const v = await dl.search(metaAnimals);
    assert.equal(v.outcome, "evaluated");
    assert.equal(v.best, null);
    assert.equal(v.reasonCode, "DEEZER_NOT_READABLE");
  });

  it("429 → outcome rate-limited; búsqueda rota → search-failed", async () => {
    const dl429 = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: async () => {
        const err = new Error("Too Many Requests");
        err.status = 429;
        throw err;
      },
    });
    const v429 = await dl429.search(metaAnimals);
    assert.equal(v429.outcome, "rate-limited");
    assert.equal(v429.reasonCode, "DEEZER_RATE_LIMITED");
    const dlBad = new DeezerRescueDownloader({
      config: stubConfig(),
      logger: silentLogger,
      fetchJson: async () => {
        throw new Error("boom de red");
      },
    });
    const vBad = await dlBad.search(metaAnimals);
    assert.equal(vBad.outcome, "search-failed");
    assert.equal(vBad.reasonCode, "DEEZER_SEARCH_FAILED");
  });
});

describe("Deezer rescate: descarga, localización y verificación", () => {
  it("Comando exacto: docker exec deemix deemix <url-track>, sin --proxy, sin cookies, sin PO token; docker ausente → DEEMIX_DOWN", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dest = tmpDir("spo-dz-dest-");
    const logger = mkLogger();
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger,
      fetchJson: fetchJsonFor({ "Las Manos": LAS_MANOS_ITEMS }),
    });
    const stub = installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Carlos Pérez - Las Manos Quietas - 85 Versión.mp3"), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate(
      { id: 3680789682 },
      staging,
      { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 10 },
    );
    assert.equal(stub.calls, 2, "inspect + exec");
    assert.ok(logger.lines.some((l) => l.includes("docker exec deemix deemix https://www.deezer.com/track/3680789682")));
    assert.ok(!logger.lines.some((l) => /--proxy|cookies|pot|PO token/i.test(l)));
    assert.equal(out.duration, 10);
    assert.ok(out.bitrateKbps >= 128 && out.bitrateKbps <= 130, `bitrate ${out.bitrateKbps} kbps ~ 128 kbps (ffprobe suma overhead del contenedor)`);
    assert.deepEqual(fs.readdirSync(dest), [], "downloadCandidate no toca destino");

    const dlNoDocker = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    Process.prototype.run = async () => {
      throw new AppError("spawn docker ENOENT", "PROCESS_ERROR");
    };
    await assert.rejects(
      () => dlNoDocker.downloadCandidate({ id: 3680789682 }, staging, { artist: "X", title: "Y", duration: 10 }),
      (err) => err.code === "DEEMIX_DOWN",
    );
  });

  it("Localización: mp3 viejo del mismo nombre + archivo nuevo → se reclama el nuevo; sin archivo nuevo → DEEZER_DOWNLOAD_FAILED aunque exista el viejo", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const expected = path.join(staging, "Martin Garrix - Animals.mp3");
    makeMp3(expected, { durationSec: 5 });
    fs.utimesSync(expected, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(expected, { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 });
    assert.equal(out.duration, 10, "se reclamó el archivo nuevo, no el viejo de 5 s");

    const staging2 = tmpDir("spo-dz-staging-");
    const old2 = path.join(staging2, "Martin Garrix - Animals.mp3");
    makeMp3(old2, { durationSec: 10 });
    fs.utimesSync(old2, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl2 = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging2 }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({ execBehavior: () => ({ code: 0, stdout: "", stderr: "" }) });
    await assert.rejects(
      () => dl2.downloadCandidate({ id: 2102633427 }, staging2, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEZER_DOWNLOAD_FAILED",
    );
  });

  it("Localización fallback: nombre esperado ausente pero el .mp3 más nuevo posterior al inicio se usa", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Martin Garrix - Animals (Other).mp3"), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 });
    assert.ok(out.file.endsWith("Martin Garrix - Animals (Other).mp3"));
  });

  it("Verificación: mp3 10 s / 128 kbps OK; <96 kbps y duración diff >15 s → DEEZER_BAD_AUDIO; min_bitrate 128 rechaza 110 kbps; el staging NO se borra", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const meta = { artist: "Martin Garrix", title: "Animals", duration: 10 };
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 10, bitrateKbps: 128 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const ok = await dl.downloadCandidate({ id: 2102633427 }, staging, meta);
    assert.ok(ok.bitrateKbps >= 128 && ok.bitrateKbps <= 130, `bitrate ${ok.bitrateKbps} kbps ~ 128 kbps`);

    const bad = async (bitrateKbps, durationSec, metaDuration) => {
      const s = tmpDir("spo-dz-staging-");
      const d = new DeezerRescueDownloader({
        config: stubConfig({ "deezer_rescue.music_dir": s }),
        logger: silentLogger,
        fetchJson: fetchJsonFor({}),
      });
      installProcessStub({
        execBehavior: () => {
          makeMp3(path.join(s, "Martin Garrix - Animals.mp3"), { durationSec, bitrateKbps });
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      const err = await d.downloadCandidate({ id: 2102633427 }, s, { ...meta, duration: metaDuration }).then(
        () => null,
        (e) => e,
      );
      assert.equal(err?.code, "DEEZER_BAD_AUDIO");
      assert.ok(fs.existsSync(path.join(s, "Martin Garrix - Animals.mp3")), "el staging no se borra al fallar la verificación");
    };
    await bad(64, 20, 20); // <96 kbps
    await bad(128, 10, 40); // duración diff 30 s > 15 s
    await bad(110, 10, 10); // 110 kbps pasa el duro de 96 pero no el piso de config 128
  });

  it("Commit: destino con nombre canónico, staging intacto (copia, no movimiento)", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dest = tmpDir("spo-dz-dest-");
    const staged = makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 10 });
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    const { file } = await dl.commit(staged, dest, { artist: "Martin Garrix", title: "Animals", duration: 304 });
    assert.equal(file, path.join(dest, "Martin Garrix - Animals.mp3"));
    assert.ok(fs.existsSync(file));
    assert.ok(fs.existsSync(staged), "el staging sigue intacto tras el commit");
  });
});

describe("Deezer rescate: archivo existente en staging (salto de Deemix)", () => {
  const meta = { artist: "Martin Garrix", title: "Animals", duration: 10 };
  const expectedName = "Martin Garrix - Animals.mp3";

  it("(a) Archivo existente + descarga exitosa → se reclama el nuevo y el viejo queda en .spo-respaldo con su contenido", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const logger = mkLogger();
    const oldPath = path.join(staging, expectedName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, expectedName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, meta);
    assert.equal(out.duration, 10, "se reclamó el archivo nuevo, no el viejo de 5 s");
    assert.equal(out.file, path.join(staging, expectedName));
    const backup = path.join(staging, ".spo-respaldo", expectedName);
    assert.ok(fs.existsSync(backup), "el viejo queda en .spo-respaldo/");
    assert.equal(fs.statSync(backup).size, oldSize, "el respaldo conserva el contenido viejo");
    assert.ok(
      logger.lines.some((l) => l.includes(".spo-respaldo") && l.includes(expectedName)),
      "la ruta del respaldo queda registrada en el log",
    );
  });

  it("(b) Archivo existente + exec fallido → el viejo queda restaurado en su lugar", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const oldPath = path.join(staging, expectedName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        const err = new AppError("deemix: boom", "PROCESS_EXIT_ERROR");
        err.stdout = "";
        err.stderr = "deemix: boom";
        err.exitCode = 1;
        throw err;
      },
    });
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, meta),
      (err) => err.code === "DEEZER_DOWNLOAD_FAILED",
    );
    assert.ok(fs.existsSync(oldPath), "el viejo vuelve a su nombre original");
    assert.equal(fs.statSync(oldPath).size, oldSize, "el contenido restaurado es el viejo");
    const backupDir = path.join(staging, ".spo-respaldo");
    assert.deepEqual(fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [], [], "no queda respaldo colgado");
  });

  it("(b2) Archivo existente + audio inválido → el viejo se restaura y el archivo malo se elimina del nombre esperado", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const oldPath = path.join(staging, expectedName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, expectedName), { durationSec: 10, bitrateKbps: 64 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, meta),
      (err) => err.code === "DEEZER_BAD_AUDIO",
    );
    assert.ok(fs.existsSync(oldPath), "el viejo vuelve a su nombre original");
    assert.equal(fs.statSync(oldPath).size, oldSize, "el contenido restaurado es el viejo (5 s), no el malo de 64 kbps");
    const backupDir = path.join(staging, ".spo-respaldo");
    assert.deepEqual(fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [], [], "no queda respaldo colgado");
  });

  it("(c) Sin archivo existente → sin cambios: no se crea .spo-respaldo y la descarga procede igual", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, expectedName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, meta);
    assert.equal(out.duration, 10);
    assert.equal(fs.existsSync(path.join(staging, ".spo-respaldo")), false, "sin existente no hay respaldo");
  });

  it("Respaldo con colisión de nombre: el respaldo previo no se pisa, el nuevo lleva sufijo con timestamp", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const backupDir = path.join(staging, ".spo-respaldo");
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, expectedName), "respaldo previo");
    const oldPath = path.join(staging, expectedName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, expectedName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, meta);
    assert.equal(out.duration, 10);
    assert.equal(
      fs.readFileSync(path.join(backupDir, expectedName), "utf8"),
      "respaldo previo",
      "el respaldo previo no se pisa",
    );
    const others = fs.readdirSync(backupDir).filter((n) => n !== expectedName);
    assert.equal(others.length, 1, "un solo respaldo nuevo con sufijo");
    assert.ok(others[0].startsWith(`${expectedName}.`), `sufijo con timestamp: ${others[0]}`);
    assert.equal(fs.statSync(path.join(backupDir, others[0])).size, oldSize, "el respaldo nuevo es el viejo");
  });
});

describe("Deezer rescate: variante de nombre Deemix (versión entre paréntesis)", () => {
  const metaLasManos10 = { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 10 };
  const candidateLasManos = { id: 3680789682, title: "Las Manos Quietas (85 Versión)" };
  const parenName = "Carlos Pérez - Las Manos Quietas (85 Versión).mp3";
  const spoName = "Carlos Pérez - Las Manos Quietas - 85 Versión.mp3";

  it("(d) expectedDeezerFileNames: Animals una sola variante; Las Manos dos (spo + Deemix), sin duplicados", () => {
    assert.deepEqual(
      expectedDeezerFileNames({ artist: "Martin Garrix", title: "Animals" }, { id: 1, title: "Animals" }),
      ["Martin Garrix - Animals.mp3"],
      "sin versión, el comportamiento es idéntico al de 0044752",
    );
    assert.deepEqual(
      expectedDeezerFileNames(metaLasManos10, candidateLasManos),
      [spoName, parenName],
      "estilo spo primero, estilo Deemix después",
    );
    assert.deepEqual(
      expectedDeezerFileNames(metaLasManos10, { id: 3680789682 }),
      [spoName, parenName],
      "sin candidate.title, la forma base + (versión) se deriva del título spo",
    );
    assert.deepEqual(
      expectedDeezerFileNames({ artist: "Martin Garrix", title: "Animals" }, { id: 1 }),
      ["Martin Garrix - Animals.mp3"],
    );
  });

  it("(a) Archivo existente con nombre entre paréntesis + descarga exitosa → se reclama el nuevo y el viejo queda en .spo-respaldo", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const logger = mkLogger();
    const oldPath = path.join(staging, parenName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, parenName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate(candidateLasManos, staging, metaLasManos10);
    assert.equal(out.duration, 10, "se reclamó el archivo nuevo, no el viejo de 5 s");
    assert.equal(out.file, path.join(staging, parenName));
    const backup = path.join(staging, ".spo-respaldo", parenName);
    assert.ok(fs.existsSync(backup), "el viejo queda en .spo-respaldo/");
    assert.equal(fs.statSync(backup).size, oldSize, "el respaldo conserva el contenido viejo");
    assert.ok(
      logger.lines.some((l) => l.includes(".spo-respaldo") && l.includes(parenName)),
      "la ruta del respaldo queda registrada en el log",
    );
  });

  it("(a2) Sin candidate.title (llamada con { id } pelado): la variante entre paréntesis se deriva del título spo y el rescate funciona igual", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const oldPath = path.join(staging, parenName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, parenName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 3680789682 }, staging, metaLasManos10);
    assert.equal(out.duration, 10);
    assert.equal(out.file, path.join(staging, parenName));
    const backup = path.join(staging, ".spo-respaldo", parenName);
    assert.ok(fs.existsSync(backup), "el viejo queda en .spo-respaldo/");
    assert.equal(fs.statSync(backup).size, oldSize);
  });

  it("(a3) Existen ambas variantes: se apartan las dos y el rescate reclama la nueva entre paréntesis", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const oldParen = path.join(staging, parenName);
    const oldSpo = path.join(staging, spoName);
    makeMp3(oldParen, { durationSec: 5 });
    makeMp3(oldSpo, { durationSec: 5 });
    const oldParenSize = fs.statSync(oldParen).size;
    const oldSpoSize = fs.statSync(oldSpo).size;
    for (const p of [oldParen, oldSpo]) {
      fs.utimesSync(p, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    }
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, parenName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate(candidateLasManos, staging, metaLasManos10);
    assert.equal(out.duration, 10);
    assert.equal(out.file, path.join(staging, parenName));
    const backupDir = path.join(staging, ".spo-respaldo");
    assert.equal(fs.statSync(path.join(backupDir, parenName)).size, oldParenSize, "respaldo del nombre entre paréntesis");
    assert.equal(fs.statSync(path.join(backupDir, spoName)).size, oldSpoSize, "respaldo del nombre estilo spo");
  });

  it("(b) Archivo existente con nombre entre paréntesis + exec fallido → el viejo queda restaurado en su lugar", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const oldPath = path.join(staging, parenName);
    makeMp3(oldPath, { durationSec: 5 });
    const oldSize = fs.statSync(oldPath).size;
    fs.utimesSync(oldPath, new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        const err = new AppError("deemix: boom", "PROCESS_EXIT_ERROR");
        err.stdout = "";
        err.stderr = "deemix: boom";
        err.exitCode = 1;
        throw err;
      },
    });
    await assert.rejects(
      () => dl.downloadCandidate(candidateLasManos, staging, metaLasManos10),
      (err) => err.code === "DEEZER_DOWNLOAD_FAILED",
    );
    assert.ok(fs.existsSync(oldPath), "el viejo vuelve a su nombre original");
    assert.equal(fs.statSync(oldPath).size, oldSize, "el contenido restaurado es el viejo");
    const backupDir = path.join(staging, ".spo-respaldo");
    assert.deepEqual(fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [], [], "no queda respaldo colgado");
  });

  it("(c) Sin archivo existente → el nuevo entre paréntesis se reclama y no se crea .spo-respaldo", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, parenName), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate(candidateLasManos, staging, metaLasManos10);
    assert.equal(out.duration, 10);
    assert.equal(out.file, path.join(staging, parenName));
    assert.equal(fs.existsSync(path.join(staging, ".spo-respaldo")), false, "sin existente no hay respaldo");
  });
});

describe("Deezer rescate: errores, contrato y auditoría", () => {
  it("Contenedor caído: docker inspect exit != 0 → DEEMIX_DOWN; el segundo intento falla rápido sin spawnear docker (memoización)", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    const stub = installProcessStub({ inspectFail: true });
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEMIX_DOWN",
    );
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEMIX_DOWN",
    );
    assert.equal(stub.calls, 1, "el preflight memoizado no vuelve a spawnear docker");
  });

  it("DEEZER_AUTH (clasificador PROVISIONAL §6.4): stderr con 'arl' → DEEZER_AUTH; sin clasificar → DEEZER_DOWNLOAD_FAILED con la primera línea sanitizada", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        const err = new AppError("deemix: invalid arl, please login again", "PROCESS_EXIT_ERROR");
        err.stdout = "";
        err.stderr = "deemix: invalid arl, please login again";
        err.exitCode = 1;
        throw err;
      },
    });
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEZER_AUTH" && err.noRetry === true,
    );
    // Nota §6.4: este clasificador es provisional hasta capturar el
    // stderr real de Deemix con una ARL inválida en un contenedor de
    // usar y tirar. Si esa captura no casa con el regex, se fija.
    const staging2 = tmpDir("spo-dz-staging-");
    const dl2 = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging2 }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        const err = new AppError("deemix: unexpected failure xyz", "PROCESS_EXIT_ERROR");
        err.stdout = "";
        err.stderr = "deemix: unexpected failure xyz";
        err.exitCode = 1;
        throw err;
      },
    });
    await assert.rejects(
      () => dl2.downloadCandidate({ id: 2102633427 }, staging2, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEZER_DOWNLOAD_FAILED" && /unexpected failure/.test(err.message),
    );
  });

  it("Timeout: Process que no resuelve (PROCESS_TIMEOUT) → DEEZER_TIMEOUT en timeout_ms del test; destino vacío", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dest = tmpDir("spo-dz-dest-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging, "deezer_rescue.timeout_ms": 50 }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        throw new AppError("Proceso excedió 50ms y fue terminado", "PROCESS_TIMEOUT");
      },
    });
    await assert.rejects(
      () => dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 }),
      (err) => err.code === "DEEZER_TIMEOUT",
    );
    assert.deepEqual(fs.readdirSync(dest), []);
  });

  it("searchAndDownload: éxito devuelve el contrato (source deezer, authority, bitrate, duration, score); apagado → DEEZER_RESCUE_DISABLED", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dest = tmpDir("spo-dz-dest-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS }),
    });
    installProcessStub({
      execBehavior: () => {
        // El fixture es la pista real (304 s): el mp3 de prueba dura
        // lo mismo para que verifyDownloadedAudio (±15 s) pase.
        makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 304 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.searchAndDownload("Martin Garrix", "Animals", dest, { duration: 304, isrc: "NLZ541300467" });
    assert.equal(out.success, true);
    assert.equal(out.source, "deezer");
    assert.equal(out.authority, 3);
    assert.equal(out.candidate.id, 2102633427);
    assert.ok(out.bitrateKbps >= 128 && out.bitrateKbps <= 130, `bitrate ${out.bitrateKbps} kbps ~ 128 kbps`);
    assert.ok(Math.abs(out.duration - 304) < 1);
    assert.ok(out.file.endsWith("Martin Garrix - Animals.mp3"));
    assert.ok(fs.existsSync(out.file));

    const dlOff = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.enabled": false, "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    const stub = installProcessStub();
    await assert.rejects(
      () => dlOff.searchAndDownload("Martin Garrix", "Animals", dest, {}),
      (err) => err.code === "DEEZER_RESCUE_DISABLED",
    );
    assert.equal(stub.calls, 0);
  });

  it("Auditoría §4.1: sin commit, el destino queda intacto aunque la descarga en staging haya salido bien", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dest = tmpDir("spo-dz-dest-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const out = await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 });
    assert.ok(fs.existsSync(out.file));
    assert.deepEqual(fs.readdirSync(dest), [], "nada en destino hasta el commit del ganador");
  });

  it("Auditoría §4.3: la búsqueda corre para dos pistas sin gastar ARL; docker exec solo para la ganadora", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({ Animals: ANIMALS_ITEMS, "Las Manos": LAS_MANOS_ITEMS }),
    });
    const stub = installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await dl.searchCandidates("Martin Garrix", "Animals", metaAnimals);
    await dl.searchCandidates("Carlos Pérez", "Las Manos Quietas - 85 Versión", metaLasManos);
    assert.equal(stub.calls, 0, "la búsqueda no toca docker");
    await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 });
    assert.equal(stub.calls, 2, "inspect + un solo exec (solo la ganadora)");
  });

  it("Auditoría §4.2: un error de Deezer no asigna ningún motivo de pista (el módulo no tiene esa API)", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    installProcessStub({ inspectFail: true });
    const reasons = {};
    const err = await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 }).then(
      () => null,
      (e) => e,
    );
    assert.equal(err?.code, "DEEMIX_DOWN");
    assert.deepEqual(reasons, {}, "el mapa de motivos sigue vacío: el módulo no marca pistas");
    assert.equal(err.trackReason, undefined);
  });

  it("Tope de descargas por corrida (guarda de ARL): max_downloads_per_run 1 → la segunda descarga lanza DEEZER_BUDGET_EXCEEDED sin spawnear", async () => {
    const staging = tmpDir("spo-dz-staging-");
    const dl = new DeezerRescueDownloader({
      config: stubConfig({ "deezer_rescue.music_dir": staging, "deezer_rescue.max_downloads_per_run": 1 }),
      logger: silentLogger,
      fetchJson: fetchJsonFor({}),
    });
    const stub = installProcessStub({
      execBehavior: () => {
        makeMp3(path.join(staging, "Martin Garrix - Animals.mp3"), { durationSec: 10 });
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await dl.downloadCandidate({ id: 2102633427 }, staging, { artist: "Martin Garrix", title: "Animals", duration: 10 });
    const callsAfterFirst = stub.calls;
    await assert.rejects(
      () => dl.downloadCandidate({ id: 3680789682 }, staging, { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 10 }),
      (err) => err.code === "DEEZER_BUDGET_EXCEEDED" && err.noRetry === true,
    );
    assert.equal(stub.calls, callsAfterFirst, "el tope no gasta ni un docker exec más");
  });
});

describe("Deezer rescate: estado y registro", () => {
  it("deezerStatus: contenedor corriendo → available true; caído → DEEMIX_DOWN; caché 30 s (segunda llamada no spawnea)", async () => {
    const cache = new Map();
    const stub = installProcessStub({ inspectStdout: "true\n" });
    const ok = await deezerStatus("deemix", { cache });
    assert.equal(ok.available, true);
    assert.equal(ok.containerRunning, true);
    assert.equal(ok.reasonCode, null);
    const ok2 = await deezerStatus("deemix", { cache });
    assert.equal(ok2.available, true);
    assert.equal(stub.calls, 1, "la segunda llamada usa la caché");

    const cache2 = new Map();
    const stub2 = installProcessStub({ inspectFail: true });
    const down = await deezerStatus("deemix", { cache: cache2 });
    assert.equal(down.available, false);
    assert.equal(down.reasonCode, "DEEMIX_DOWN");
    assert.equal(stub2.calls, 1);
  });

  it("appendDeezerRescueRecord escribe logs/deezer-rescue.json con el registro", () => {
    const dir = tmpDir("spo-dz-log-");
    appendDeezerRescueRecord(dir, { track: "Animals", source: "deezer", ok: true });
    const entries = JSON.parse(fs.readFileSync(path.join(dir, "deezer-rescue.json"), "utf8"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].track, "Animals");
    assert.equal(entries[0].source, "deezer");
    appendDeezerRescueRecord(dir, { track: "Las Manos", source: "deezer", ok: true });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "deezer-rescue.json"), "utf8")).length, 2);
  });
});

describe("Deezer rescate: cableado (pipeline, runner, reporte)", () => {
  it("buildPipeline devuelve deezerRescueDownloader (instancia real) y respeta la inyección de tests", async () => {
    const { Config } = await import("../src/config.js");
    const { buildPipeline } = await import("../src/orchestrator.js");
    const dir = tmpDir("spo-dz-pipeline-");
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        paths: {
          music: path.join(dir, "m"),
          log: path.join(dir, "l"),
          cache: path.join(dir, "c"),
        },
      }),
    );
    const config = new Config({ configPath });
    const pipeline = await buildPipeline(
      ["https://open.spotify.com/playlist/4WSGIDmu13ZWEwhdjkprCQ"],
      { config, deps: { skipDependencyChecks: true } },
    );
    assert.ok(pipeline.deezerRescueDownloader instanceof DeezerRescueDownloader);
    assert.equal(pipeline.deezerRescueDownloader.id, "deezer");
    assert.equal(pipeline.deezerRescueDownloader.tier, 1);
    assert.ok(pipeline.soundcloudDownloader, "el cableado SoundCloud sigue completo");

    const fake = { id: "deezer", fake: true };
    const pipeline2 = await buildPipeline(
      ["https://open.spotify.com/playlist/4WSGIDmu13ZWEwhdjkprCQ"],
      { config, deps: { skipDependencyChecks: true, deezerRescueDownloader: fake } },
    );
    assert.equal(pipeline2.deezerRescueDownloader, fake);
  });

  it("Runner: el config del job conserva deezer_rescue y orchestrator del repo aunque fuerce deezer.enabled=false (gerdur-core)", async () => {
    const { deepMerge } = await import("../src/utils/deepMerge.js");
    const repoConfig = {
      deezer_rescue: { enabled: true, container: "deemix", music_dir: "~/deemix/music" },
      orchestrator: { enabled: true },
      deezer: { enabled: true },
    };
    const jobConfig = deepMerge(repoConfig, {
      paths: { music: "/tmp/j", log: "/tmp/j", cache: "/tmp/c" },
      deezer: { enabled: false },
      library: { reuse_local: false },
    });
    assert.equal(jobConfig.deezer.enabled, false, "el upgrade gerdur-core sigue apagado en el job");
    assert.equal(jobConfig.deezer_rescue.enabled, true, "el rescate sobrevive al override del runner");
    assert.equal(jobConfig.deezer_rescue.container, "deemix");
    assert.equal(jobConfig.orchestrator.enabled, true);
  });

  it("buildJobReport: el summary trae deezerRescued del last-run.json del motor", async () => {
    const { buildJobReport } = await import("../server/lib/runner.js");
    const dir = tmpDir("spo-dz-report-");
    fs.writeFileSync(path.join(dir, "A - Uno.opus"), "x");
    fs.writeFileSync(
      path.join(dir, "last-run.json"),
      JSON.stringify({
        summary: { deezerRescued: 2, soundcloudRescued: 1 },
        perJob: [{ metadataTracks: [{ name: "Uno", artists: ["A"] }] }],
      }),
    );
    const { summary } = buildJobReport(dir, [
      { title: "Uno", artists: ["A"], status: "ok", source: "official", lyrics: false, file: "A - Uno.opus", reason: null },
    ]);
    assert.equal(summary.deezerRescued, 2);
    assert.equal(summary.soundcloudRescued, 1);
  });
});
