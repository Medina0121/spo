// test/ledger.test.js
//
// [#ORQUESTADOR-PARALELO] Ledger de fiabilidad por fuente + contador
// persistente de fallos de primarios por pista (DESIGN §2.6, tests
// 9–13 de §2.11). Puro salvo I/O atómico del JSON; sin red.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  emptyLedger,
  loadLedger,
  saveLedger,
  reliability,
  recordAttempt,
  primaryFailures,
  recordTrackAttempt,
  bumpPrimaryFailures,
  resetPrimaryFailures,
  resolveLedgerPath,
  pruneLedger,
  RELIABILITY_WINDOW,
} from "../src/orchestrator/ledger.js";

const SONG = "spotify:track:animales123";

describe("Ledger: fiabilidad por fuente", () => {
  it("sin historia: reliability 1.0 (una fuente nueva no nace penalizada)", () => {
    const ledger = emptyLedger();
    assert.equal(reliability(ledger, "youtube"), 1.0);
    assert.equal(reliability(ledger, "deezer"), 1.0);
    assert.equal(reliability(ledger, "soundcloud"), 1.0);
  });

  it("20 intentos con 8 éxitos → 0.4", () => {
    const ledger = emptyLedger();
    for (let i = 0; i < 8; i++) recordAttempt(ledger, "youtube", "success");
    for (let i = 0; i < 12; i++) recordAttempt(ledger, "youtube", "failure");
    assert.equal(reliability(ledger, "youtube"), 0.4);
    assert.equal(ledger.sources.youtube.attempts, 20);
    assert.equal(ledger.sources.youtube.successes, 8);
    assert.equal(ledger.sources.youtube.failures, 12);
  });

  it("ventana deslizante de 20: el intento 21 saca al más viejo", () => {
    const ledger = emptyLedger();
    for (let i = 0; i < 20; i++) recordAttempt(ledger, "deezer", "failure");
    assert.equal(reliability(ledger, "deezer"), 0);
    for (let i = 0; i < 20; i++) recordAttempt(ledger, "deezer", "success");
    assert.equal(reliability(ledger, "deezer"), 1.0);
    assert.equal(ledger.sources.deezer.recent.length, RELIABILITY_WINDOW);
    // Los contadores agregados no se reescriben: son el total histórico.
    assert.equal(ledger.sources.deezer.attempts, 40);
  });

  it("outcome inválido o fuente desconocida no se registra", () => {
    const ledger = emptyLedger();
    recordAttempt(ledger, "youtube", "bot-check");
    recordAttempt(ledger, "audiomack", "failure");
    assert.equal(ledger.sources.youtube.attempts, 0);
    assert.equal(reliability(ledger, "youtube"), 1.0);
  });
});

describe("Ledger: primaryFailures por pista (umbral 2º nivel)", () => {
  it("0 → sin 2º nivel; 1 → sin 2º nivel; 2 → con 2º nivel; tras éxito → 0", () => {
    const ledger = emptyLedger();
    assert.equal(primaryFailures(ledger, SONG), 0);
    bumpPrimaryFailures(ledger, SONG);
    assert.equal(primaryFailures(ledger, SONG), 1);
    assert.ok(primaryFailures(ledger, SONG) < 2, "con 1 no entra al 2º nivel");
    bumpPrimaryFailures(ledger, SONG);
    assert.equal(primaryFailures(ledger, SONG), 2);
    assert.ok(primaryFailures(ledger, SONG) >= 2, "con 2 entra al 2º nivel");
    resetPrimaryFailures(ledger, SONG, "deezer");
    assert.equal(primaryFailures(ledger, SONG), 0);
    assert.equal(ledger.tracks[SONG].lastSource, "deezer");
  });

  it("la espera de YouTube no sube el contador (no hay bump sin intento)", () => {
    // El llamador no llama a bumpPrimaryFailures cuando la pista
    // queda pendiente solo por egress limitado: aquí se fija que el
    // contador no se mueve sin bump explícito.
    const ledger = emptyLedger();
    recordTrackAttempt(ledger, SONG, "youtube");
    assert.equal(primaryFailures(ledger, SONG), 0);
    assert.equal(ledger.tracks[SONG].attempts.youtube, 1);
  });

  it("doble terminal en una corrida = 2 de golpe (activación inmediata)", () => {
    const ledger = emptyLedger();
    bumpPrimaryFailures(ledger, SONG);
    bumpPrimaryFailures(ledger, SONG);
    assert.ok(primaryFailures(ledger, SONG) >= 2);
  });
});

describe("Ledger: persistencia", () => {
  it("roundtrip save/load conserva fiabilidad y primaryFailures", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ledger-"));
    const file = path.join(dir, "source-reliability.json");
    const ledger = emptyLedger();
    recordAttempt(ledger, "youtube", "success");
    recordAttempt(ledger, "youtube", "failure");
    bumpPrimaryFailures(ledger, SONG);
    bumpPrimaryFailures(ledger, SONG);
    assert.equal(saveLedger(file, ledger), true);
    const loaded = loadLedger(file);
    assert.equal(reliability(loaded, "youtube"), 0.5);
    assert.equal(primaryFailures(loaded, SONG), 2);
    assert.equal(loaded.version, 1);
    assert.ok(loaded.updatedAt);
  });

  it("ausente o corrupto → vacío, sin lanzar", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ledger-bad-"));
    assert.equal(reliability(loadLedger(path.join(dir, "no-existe.json")), "youtube"), 1.0);
    const bad = path.join(dir, "roto.json");
    fs.writeFileSync(bad, "{esto no es json");
    assert.equal(reliability(loadLedger(bad), "deezer"), 1.0);
    const wrong = path.join(dir, "tipo.json");
    fs.writeFileSync(wrong, JSON.stringify([1, 2, 3]));
    assert.equal(primaryFailures(loadLedger(wrong), SONG), 0);
  });

  it("escritura atómica: no deja .tmp y el archivo queda completo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ledger-atom-"));
    const file = path.join(dir, "source-reliability.json");
    saveLedger(file, emptyLedger());
    assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")).length, 0);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, "utf8")));
  });

  it("save en carpeta inexistente la crea; en ruta imposible devuelve false sin lanzar", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ledger-mkdir-"));
    assert.equal(saveLedger(path.join(dir, "sub", "source-reliability.json"), emptyLedger()), true);
    // Padre que es un archivo: mkdir falla con ENOTDIR de inmediato.
    const blocker = path.join(dir, "bloqueador");
    fs.writeFileSync(blocker, "no soy carpeta");
    assert.equal(saveLedger(path.join(blocker, "source-reliability.json"), emptyLedger()), false);
  });

  it("pruning: >2000 pistas o >90 días se borran las viejas", () => {
    const ledger = emptyLedger();
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString();
    for (let i = 0; i < 2005; i++) {
      ledger.tracks[`song:${i}`] = {
        primaryFailures: 2,
        lastFailureAt: old,
        lastSuccessAt: null,
        lastSource: null,
        attempts: {},
      };
    }
    ledger.tracks["song:fresca"] = {
      primaryFailures: 2,
      lastFailureAt: new Date().toISOString(),
      lastSuccessAt: null,
      lastSource: null,
      attempts: {},
    };
    pruneLedger(ledger);
    assert.ok(Object.keys(ledger.tracks).length <= 2000);
    assert.ok(ledger.tracks["song:fresca"], "la fresca sobrevive");
    assert.equal(ledger.tracks["song:0"], undefined, "las viejas se podan por TTL");
  });
});

describe("Ledger: ruta (DESIGN §2.6)", () => {
  it("explícita manda; si no, dataDir (servidor); si no, logDir (CLI)", () => {
    assert.equal(
      resolveLedgerPath({ ledgerPath: "/x/mi-ledger.json", dataDir: "/d", logDir: "/l" }),
      "/x/mi-ledger.json",
    );
    assert.equal(
      resolveLedgerPath({ ledgerPath: "", dataDir: "/srv/data", logDir: "/l" }),
      path.join("/srv/data", "source-reliability.json"),
    );
    assert.equal(
      resolveLedgerPath({ ledgerPath: "", dataDir: null, logDir: "/home/a/logs" }),
      path.join("/home/a/logs", "source-reliability.json"),
    );
  });
});
