// test/prediccion-fuente-26.test.js
// Ítem 26: reputación local de canales como desempate acotado y
// predicción SABR pre-descarga. Regla dura: nunca supera corrección
// de versión ni rescata vetados/umbral (caso El Amor).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, {
  annotateReputation,
  downloadWithCandidateFallback,
  selectBestCandidate,
} from "../src/spotify/YtDlpFallback.js";
import {
  channelKeyOf,
  createSourceReputation,
  createTrackOutcomeSession,
  isBotCheckError,
  reputationAdjustmentFromRecord,
} from "../src/utils/sourceReputation.js";
import PersistentCache from "../src/utils/PersistentCache.js";
import { Config } from "../src/config.js";

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
const meta = { artist: "Tito El Bambino", title: "El Amor", duration: 248 };

const fakeCache = () => {
  const map = new Map();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => map.set(k, v),
    save() {},
    map,
  };
};

const cand = (id, uploader, extra = {}) => ({
  id,
  title: "Tito El Bambino - El Amor",
  uploader,
  duration: 248,
  ...extra,
});

const seed = (reputation, candidate, outcome, times, opts) => {
  for (let i = 0; i < times; i++)
    reputation.recordOutcome(candidate, outcome, opts);
};

describe("26 reputación: ajuste acotado", () => {
  it("sin historial o con <3 intentos el ajuste es 0", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const c = cand("a", "Canal Nuevo");
    assert.equal(reputation.adjustmentFor(c), 0);
    seed(reputation, c, "success", 2);
    assert.equal(reputation.adjustmentFor(c), 0);
    seed(reputation, c, "success", 1);
    assert.ok(reputation.adjustmentFor(c) > 0);
    assert.ok(reputation.adjustmentFor(c) <= 25);
  });

  it("canal perfecto pesa más que desconocido con mismo título y score", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const bueno = cand("bueno", "Canal Bueno");
    const desconocido = cand("x", "Canal X");
    seed(reputation, bueno, "success", 20);
    const scored = annotateReputation(
      [
        { candidate: desconocido, score: 150 },
        { candidate: bueno, score: 150 },
      ],
      meta,
      reputation,
    );
    assert.equal(scored[0].candidate.id, "bueno");
    assert.ok(scored[0].reputationAdjustment > 15);
    assert.equal(scored[1].reputationAdjustment, 0);
    assert.equal(selectBestCandidate(scored, meta).candidate.id, "bueno");
  });

  it("SABR repetido penaliza más que fallo genérico y decae con el tiempo", () => {
    const now = Date.now();
    const sabr = reputationAdjustmentFromRecord(
      { successes: 0, failures: 0, sabr: 5, poorQuality: 0, lastAt: new Date(now).toISOString() },
      now,
    );
    const fallo = reputationAdjustmentFromRecord(
      { successes: 0, failures: 5, sabr: 0, poorQuality: 0, lastAt: new Date(now).toISOString() },
      now,
    );
    assert.ok(sabr < fallo);
    assert.ok(sabr >= -25);
    const viejo = reputationAdjustmentFromRecord(
      {
        successes: 0,
        failures: 0,
        sabr: 5,
        poorQuality: 0,
        lastAt: new Date(now - 3 * 365 * 86_400_000).toISOString(),
      },
      now,
    );
    assert.equal(viejo, 0);
  });

  it("channel_id manda como llave; sin canal no hay llave", () => {
    assert.equal(
      channelKeyOf({ uploader: "Nombre", channel_id: "UC123" }),
      "id:UC123",
    );
    assert.equal(channelKeyOf({ uploader: "Canal Ñandú" }), "name:canal nandu");
    assert.equal(channelKeyOf({ uploader: "" }), null);
  });
});

describe("26 reputación: nunca supera la versión correcta", () => {
  it("dúo no pedido de canal perfecto no gana a la versión solo", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const duo = cand("duo", "Canal Perfecto", {
      title: "Tito El Bambino - El Amor (feat. Jenni Rivera)",
    });
    const solo = cand("solo", "Canal X");
    seed(reputation, duo, "success", 30);
    const scored = annotateReputation(
      [
        { candidate: duo, score: 200 },
        { candidate: solo, score: 120 },
      ],
      meta,
      reputation,
    );
    assert.equal(scored[0].candidate.id, "solo");
    assert.equal(selectBestCandidate(scored, meta).candidate.id, "solo");
  });

  it("remix de canal perfecto no gana a la original de score menor", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const remix = cand("remix", "Canal Perfecto", {
      title: "Tito El Bambino - El Amor (Remix)",
    });
    const original = cand("orig", "Canal X");
    seed(reputation, remix, "success", 30);
    const scored = annotateReputation(
      [
        { candidate: remix, score: 220 },
        { candidate: original, score: 110 },
      ],
      meta,
      reputation,
    );
    assert.equal(scored[0].candidate.id, "orig");
  });

  it("no rescata vetado (mix) ni supera el umbral por sí sola", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const mix = cand("mix", "Canal Perfecto", {
      title: "Tito El Bambino - El Amor Mix Compilación",
      duration: 3600,
    });
    const debil = cand("debil", "Canal Perfecto");
    const bueno = cand("bueno", "Canal X");
    seed(reputation, mix, "success", 30);
    const scored = annotateReputation(
      [
        { candidate: mix, score: 300 },
        { candidate: debil, score: 60 },
        { candidate: bueno, score: 120 },
      ],
      meta,
      reputation,
    );
    // debil: 60 + ajuste > 80 de ranking, pero el umbral se juzga
    // con el score base (60 < 80 no oficial): no entra.
    assert.equal(selectBestCandidate(scored, meta).candidate.id, "bueno");
  });
});

describe("26 predicción SABR: degradar, no descartar", () => {
  it("descargable gana: SABR predicho no gasta intento ni se registra", async () => {
    const sabr = { ...cand("sabr", "Canal SABR"), sabrOnly: true };
    const ok = cand("ok", "Canal X");
    const tried = [];
    const deferred = [];
    const outcome = await downloadWithCandidateFallback(
      [
        { candidate: sabr, score: 300 },
        { candidate: ok, score: 150 },
      ],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        return { file: "ok.opus" };
      },
      {
        onDeferred: (entry, reason) =>
          deferred.push([entry.candidate.id, reason]),
      },
    );
    assert.deepEqual(tried, ["ok"]);
    assert.deepEqual(deferred, [["sabr", "sabr-probe-deferred"]]);
    assert.deepEqual(outcome.skippedIds, ["sabr"]);
    assert.equal(outcome.sabrFailure, null);
    assert.equal(outcome.result.file, "ok.opus");
  });

  it("solo SABR predicho: se intenta como último recurso y rescata", async () => {
    const sabr = { ...cand("sabr", "Canal SABR"), sabrOnly: true };
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      [{ candidate: sabr, score: 300 }],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        return { file: "rescatada.opus" };
      },
    );
    assert.deepEqual(tried, ["sabr"]);
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.sabrFailure, null);
    assert.deepEqual(outcome.skippedIds, []);
    assert.equal(outcome.result.file, "rescatada.opus");
  });

  it("descargable falla: SABR predicho rescata después, en ese orden", async () => {
    const sabr = { ...cand("sabr", "Canal SABR"), sabrOnly: true };
    const ok = cand("ok", "Canal X");
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      [
        { candidate: sabr, score: 300 },
        { candidate: ok, score: 150 },
      ],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        if (candidate.id === "ok") throw new Error("fallo genérico");
        return { file: "rescatada.opus" };
      },
    );
    assert.deepEqual(tried, ["ok", "sabr"]);
    assert.equal(outcome.result.file, "rescatada.opus");
    assert.equal(outcome.sabrFailure, null);
  });

  it("límite normal agotado: el SABR predicho igual merece intento alterno", async () => {
    const sabr = { ...cand("sabr", "Canal SABR"), sabrOnly: true };
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      [
        { candidate: sabr, score: 300 },
        { candidate: cand("a", "Canal A"), score: 200 },
        { candidate: cand("b", "Canal B"), score: 190 },
        { candidate: cand("c", "Canal C"), score: 180 },
        { candidate: cand("d", "Canal D"), score: 170 },
      ],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        if (candidate.id !== "sabr") throw new Error("fallo genérico");
        return { file: "rescatada.opus" };
      },
    );
    // 3 descargables (límite) + rescate alterno; "d" no se prueba.
    assert.deepEqual(tried, ["a", "b", "c", "sabr"]);
    assert.equal(outcome.result.file, "rescatada.opus");
  });

  it("SABR predicho falla también en alternos: sabrFailure real para ampliar pool", async () => {
    const sabr = { ...cand("sabr", "Canal SABR"), sabrOnly: true };
    const failures = [];
    const outcome = await downloadWithCandidateFallback(
      [{ candidate: sabr, score: 300 }],
      meta,
      async () => {
        const err = new Error("Only images are available");
        err.sabrOnly = true;
        throw err;
      },
      {
        onFailure: (entry, err) => failures.push([entry.candidate.id, err.sabrOnly]),
      },
    );
    assert.equal(outcome.attempts, 1);
    assert.equal(outcome.result, null);
    assert.equal(outcome.sabrFailure.sabrOnly, true);
    assert.deepEqual(failures, [["sabr", true]]);
    assert.deepEqual(outcome.triedIds, ["sabr"]);
  });
});

describe("26 registro y persistencia", () => {
  it("registra éxito, fallo, SABR y calidad pobre; persiste en disco", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rep-"));
    const filePath = path.join(dir, "source-reputation.json");
    const cache = new PersistentCache({
      filePath,
      logger: silentLogger,
      ttlMs: 2 * 365 * 24 * 3600 * 1000,
      maxEntries: 5000,
    });
    const reputation = createSourceReputation({ cache });
    const c = cand("a", "Canal A", { channel_id: "UCA" });
    reputation.recordOutcome(c, "success", { poorQuality: true });
    reputation.recordOutcome(c, "failure");
    reputation.recordOutcome(c, "sabr");
    cache.save();
    assert.ok(fs.existsSync(filePath));

    const cache2 = new PersistentCache({
      filePath,
      logger: silentLogger,
      ttlMs: 2 * 365 * 24 * 3600 * 1000,
      maxEntries: 5000,
    });
    const reputation2 = createSourceReputation({ cache: cache2 });
    const info = reputation2.describe(c);
    assert.equal(info.successes, 1);
    assert.equal(info.failures, 1);
    assert.equal(info.sabr, 1);
    assert.equal(info.poorQuality, 1);
    assert.equal(info.attempts, 3);
  });

  it("apagada: annotate no cambia el orden y el fallback no registra", () => {
    const scored = [
      { candidate: cand("a", "Canal A"), score: 100 },
      { candidate: cand("b", "Canal B"), score: 150 },
    ];
    const annotated = annotateReputation(scored, meta, null);
    assert.deepEqual(
      annotated.map((e) => e.candidate.id),
      ["b", "a"],
    );
    assert.equal(annotated[0].reputationAdjustment, undefined);

    const fb = new YtDlpFallback({
      config: { get: (k, fallback) => fallback },
      logger: silentLogger,
      reputation: null,
    });
    fb.recordSourceOutcome(cand("a", "Canal A"), "success");
    assert.equal(fb.reputationReport(), null);
  });

  it("config: source_reputation.enabled default true y valida boolean", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rep-cfg-"));
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      }),
    );
    assert.equal(
      new Config({ configPath }).get("source_reputation.enabled"),
      true,
    );
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
        source_reputation: { enabled: "sí" },
      }),
    );
    assert.throws(() => new Config({ configPath }), /source_reputation/);
  });
});

describe("26 reputación: bot-check no castiga y una pista = una muestra", () => {
  const botError = () => {
    const err = new Error(
      "ERROR: [youtube] abc: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies for the authentication.",
    );
    err.tail = err.message;
    return err;
  };

  const makeFallback = (reputation) =>
    new YtDlpFallback({
      config: { get: (k, fallback) => fallback },
      logger: silentLogger,
      reputation,
    });

  it("clasifica bot-check (con cookies) pero no edad ni fallo genérico", () => {
    assert.equal(isBotCheckError(botError()), true);
    assert.equal(
      isBotCheckError("Sign in to confirm you’re not a bot"),
      true,
    );
    assert.equal(isBotCheckError("Sign in to confirm your age"), false);
    assert.equal(isBotCheckError("Video unavailable"), false);
  });

  it("bot-check no se registra en reputación", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const fb = makeFallback(reputation);
    const c = cand("a", "Cumbias Poblanas");
    assert.equal(fb.recordSourceFailure(c, botError()), false);
    assert.equal(reputation.describe(c).attempts, 0);
    assert.equal(fb.reputationReport().ignoredBotCheck, 1);
    assert.equal(fb.reputationReport().recordedFailure, 0);
  });

  it("bot-check con warning SABR tampoco registra SABR ni fallo", () => {
    const reputation = createSourceReputation({ cache: fakeCache() });
    const fb = makeFallback(reputation);
    const c = cand("a", "Cumbias Poblanas");
    const err = botError();
    err.sabrOnly = true;
    err.tail = `WARNING: SABR streaming\n${err.message}`;
    assert.equal(fb.recordSourceFailure(c, err), false);
    const info = reputation.describe(c);
    assert.equal(info.sabr, 0);
    assert.equal(info.failures, 0);
    assert.equal(info.attempts, 0);
  });

  it("3 candidatos del mismo canal y pista = 1 muestra", () => {
    const recorded = [];
    const session = createTrackOutcomeSession((candidate, outcome, opts) =>
      recorded.push({ id: candidate.id, outcome, ...opts }),
    );
    for (const id of ["a", "b", "c"])
      session.record(cand(id, "Cumbias Poblanas"), "failure");
    session.flush();
    session.flush();
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].outcome, "failure");
  });

  it("éxito posterior del mismo canal no deja fallo+éxito duplicados", () => {
    const recorded = [];
    const session = createTrackOutcomeSession((candidate, outcome, opts) =>
      recorded.push({ id: candidate.id, outcome, ...opts }),
    );
    session.record(cand("a", "Canal A"), "failure", { poorQuality: true });
    session.record(cand("b", "Canal A"), "sabr");
    session.record(cand("c", "Canal A"), "success");
    session.flush();
    assert.deepEqual(recorded, [
      { id: "c", outcome: "success", poorQuality: false },
    ]);
  });

  it("canales distintos en la misma pista sí cuentan cada uno", () => {
    const recorded = [];
    const session = createTrackOutcomeSession((candidate, outcome) =>
      recorded.push({ uploader: candidate.uploader, outcome }),
    );
    session.record(cand("a", "Canal A"), "failure");
    session.record(cand("b", "Canal B"), "failure");
    session.record(cand("c", "Canal A"), "failure");
    session.flush();
    assert.equal(recorded.length, 2);
    assert.deepEqual(
      recorded.map((r) => r.uploader).sort(),
      ["Canal A", "Canal B"],
    );
  });
});
