// test/robustez-fase4.test.js
//
// Tests de la Fase 4 (robustez):
// - DownloadQueue: el signal externo aborta también las tareas en curso
//   (A17) y timeoutMs: 0 ya no significa "sin timeout" (M19).
// - Process: killAllChildren escala a SIGKILL (M20) y run() tiene piso
//   de timeout (M19).
// - Config: JSON corrupto / no-objeto → AppError (A14); claves
//   desconocidas → warning (M13); rangos inválidos → error (M19/M13).
// - Orchestrator: decideExitCode, trackDisplayName y run() con signal
//   ya abortado (C2, A13, M7).
// - files: cleanOrphanPartFiles (M14).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import DownloadQueue from "../src/queue/DownloadQueue.js";
import Process, { killAllChildren } from "../src/utils/Process.js";
import { Config } from "../src/config.js";
import {
  decideExitCode,
  trackDisplayName,
  run,
} from "../src/orchestrator.js";
import { cleanOrphanPartFiles } from "../src/utils/files.js";

const makeConfigFile = (obj) => {
  const dir = mkdtempSync(path.join(tmpdir(), "spo-f4-"));
  const configPath = path.join(dir, "config.json");
  writeFileSync(
    configPath,
    typeof obj === "string" ? obj : JSON.stringify(obj),
  );
  return { dir, configPath };
};

const minimalConfig = (extra = {}) => ({
  paths: {
    music: mkdtempSync(path.join(tmpdir(), "spo-f4-music-")),
    log: mkdtempSync(path.join(tmpdir(), "spo-f4-log-")),
  },
  ...extra,
});

describe("DownloadQueue (Fase 4: A17 + M19)", () => {
  it("el signal externo aborta una tarea en curso, no solo las encoladas", async () => {
    const controller = new AbortController();
    const queue = new DownloadQueue(1, { signal: controller.signal });
    let handlerAborted = false;
    const p = queue.add(async (signal) => {
      await new Promise((_, rej) => {
        signal.addEventListener("abort", () => {
          handlerAborted = true;
          rej(new Error("handler aborted"));
        });
      });
    });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(p, /handler aborted/);
    assert.equal(handlerAborted, true);
  });

  it("el signal externo rechaza lo encolado y deja terminar lo que ignora el signal", async () => {
    const controller = new AbortController();
    const queue = new DownloadQueue(1, { signal: controller.signal });
    const running = queue.add(
      () => new Promise((res) => setTimeout(res, 100)),
    );
    const queued = queue.add(() => Promise.resolve("nunca"));
    controller.abort();
    await assert.rejects(queued, /Queue aborted/);
    await running;
  });

  it("signal ya abortado al construir: add() rechaza de inmediato", async () => {
    const controller = new AbortController();
    controller.abort();
    const queue = new DownloadQueue(1, { signal: controller.signal });
    await assert.rejects(queue.add(() => Promise.resolve(1)), /Queue aborted/);
  });

  it("timeoutMs: 0 usa el default en vez de colgar (M19)", async () => {
    const queue = new DownloadQueue(1, { defaultTimeoutMs: 60 });
    const start = Date.now();
    await assert.rejects(
      queue.add(() => new Promise(() => {}), { timeoutMs: 0 }),
      /Task timeout 60ms/,
    );
    assert.ok(Date.now() - start < 5000, "debió fallar por timeout, no colgar");
  });
});

describe("Process (Fase 4: M19 + M20)", () => {
  it("run() con timeoutMs: 0 tiene piso de 1 s, no cuelga ni mata al instante", async () => {
    const proc = new Process("node", [
      "-e",
      "setTimeout(() => {}, 10000);",
    ]);
    const start = Date.now();
    await assert.rejects(proc.run({ timeoutMs: 0 }), (err) => {
      assert.equal(err.code, "PROCESS_TIMEOUT");
      return true;
    });
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 800, `muy rápido (${elapsed}ms), el piso no aplicó`);
    assert.ok(elapsed < 5000, `muy lento (${elapsed}ms)`);
  });

  it("killAllChildren escala a SIGKILL con un hijo que ignora SIGTERM", async () => {
    const proc = new Process("node", [
      "-e",
      "process.on('SIGTERM', () => {}); setTimeout(() => {}, 10000);",
    ]);
    const p = proc.run({ timeoutMs: 30000 });
    // Dar tiempo a que el hijo arranque y se registre.
    await new Promise((r) => setTimeout(r, 300));
    const start = Date.now();
    killAllChildren("SIGTERM", { escalateMs: 100 });
    await assert.rejects(p);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 5000, `el hijo no murió (${elapsed}ms)`);
  });
});

describe("Config (Fase 4: A14 + M13)", () => {
  it("JSON corrupto lanza AppError INVALID_CONFIG, no SyntaxError crudo", () => {
    const { configPath } = makeConfigFile("{ esto no es json");
    assert.throws(
      () => new Config({ configPath }),
      (err) => {
        assert.equal(err.code, "INVALID_CONFIG");
        assert.match(err.message, /config\.json inválido/);
        return true;
      },
    );
  });

  it("JSON no-objeto (array o string) lanza INVALID_CONFIG", () => {
    for (const bad of ['[1, 2, 3]', '"solo un string"', "42"]) {
      const { configPath } = makeConfigFile(bad);
      assert.throws(
        () => new Config({ configPath }),
        (err) => err.code === "INVALID_CONFIG",
      );
    }
  });

  it("clave desconocida (typo) queda en getWarnings() sin romper el run", () => {
    const { configPath } = makeConfigFile(
      minimalConfig({ spotify: { thread: 4 } }),
    );
    const config = new Config({ configPath });
    assert.ok(
      config.getWarnings().some((w) => w.includes("spotify.thread")),
      `avisos: ${JSON.stringify(config.getWarnings())}`,
    );
    // La clave real sigue con su default: el typo no tuvo efecto.
    assert.equal(config.get("spotify.threads"), 4);
  });

  it("config válida y sin typos: sin warnings", () => {
    const { configPath } = makeConfigFile(minimalConfig());
    const config = new Config({ configPath });
    assert.deepEqual(config.getWarnings(), []);
  });

  it("rangos inválidos en valores escritos por el usuario → INVALID_CONFIG", () => {
    const cases = [
      [{ concurrency: 0 }, "concurrency 0"],
      [{ concurrency: 99 }, "concurrency 99"],
      [{ concurrency: "abc" }, 'concurrency "abc" (antes caía a 2 en silencio)'],
      [{ spotify: { threads: 0 } }, "threads 0"],
      [{ spotify: { threads: 99 } }, "threads 99"],
      [{ spotify: { spotdl_timeout_ms: 0 } }, "timeout 0"],
      [{ spotify: { ytdlp_timeout_ms: -5 } }, "timeout negativo"],
      [{ spotify: { known_failed_urls_max: 0 } }, "max 0"],
      [{ deezer: { quality: 5 } }, "deezer quality 5"],
    ];
    for (const [extra, label] of cases) {
      const { configPath } = makeConfigFile(minimalConfig(extra));
      assert.throws(
        () => new Config({ configPath }),
        (err) => err.code === "INVALID_CONFIG",
        label,
      );
    }
  });

  it("cookies_cache_ttl_ms: 0 es válido (0 = desactivado)", () => {
    const { configPath } = makeConfigFile(
      minimalConfig({ spotify: { cookies_cache_ttl_ms: 0 } }),
    );
    assert.doesNotThrow(() => new Config({ configPath }));
  });
});

describe("decideExitCode (Fase 4: A13)", () => {
  const base = {
    validInputs: [{}, {}],
    totalPistas: 2,
    totalFail: 0,
    metadataFailedEverywhere: false,
  };
  it("todo OK → 0", () => {
    assert.equal(decideExitCode(base), 0);
  });
  it("alguna pista sin archivo → 1", () => {
    assert.equal(decideExitCode({ ...base, totalFail: 1 }), 1);
  });
  it("metadata falló en todas → 1", () => {
    assert.equal(
      decideExitCode({
        ...base,
        totalPistas: 0,
        metadataFailedEverywhere: true,
      }),
      1,
    );
  });
  it("playlist vacía con metadata OK → 2 (no es éxito)", () => {
    assert.equal(decideExitCode({ ...base, totalPistas: 0 }), 2);
  });
  it("sin entradas válidas no es playlist vacía → 0 (el throw de NO_VALID_INPUTS manda)", () => {
    assert.equal(
      decideExitCode({ ...base, validInputs: [], totalPistas: 0 }),
      0,
    );
  });
});

describe("trackDisplayName (Fase 4: M7)", () => {
  it("multi-artista se une con coma", () => {
    assert.equal(
      trackDisplayName({ artists: ["A", "B"], name: "Tema" }),
      "A, B - Tema",
    );
  });
  it("sin artists usa artist, sin ninguno usa Unknown", () => {
    assert.equal(
      trackDisplayName({ artist: "Solo", name: "Tema" }),
      "Solo - Tema",
    );
    assert.equal(trackDisplayName({ name: "Tema" }), "Unknown - Tema");
  });
});

describe("run() con signal ya abortado (Fase 4: C2)", () => {
  it("no arranca nada y lanza PROCESS_ABORTED", async () => {
    const { configPath } = makeConfigFile(minimalConfig());
    const config = new Config({ configPath });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      run(
        ["https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"],
        { config, signal: controller.signal },
      ),
      (err) => err.code === "PROCESS_ABORTED",
    );
  });
});

describe("cleanOrphanPartFiles (Fase 4: M14)", () => {
  it("borra solo los .part y cuenta cuántos", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "spo-f4-part-"));
    writeFileSync(path.join(dir, "a.opus.part"), "x");
    writeFileSync(path.join(dir, "b.mp3.part"), "x");
    writeFileSync(path.join(dir, "c.mp3"), "x");
    writeFileSync(path.join(dir, "nota.txt"), "x");
    assert.equal(cleanOrphanPartFiles(dir), 2);
    assert.equal(existsSync(path.join(dir, "a.opus.part")), false);
    assert.equal(existsSync(path.join(dir, "b.mp3.part")), false);
    assert.equal(existsSync(path.join(dir, "c.mp3")), true);
    assert.equal(existsSync(path.join(dir, "nota.txt")), true);
  });
});
