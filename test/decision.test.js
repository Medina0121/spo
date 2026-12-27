// test/decision.test.js
//
// [#ORQUESTADOR-PARALELO] Regla de decisión por pista (DESIGN §2.4,
// tests 1–8 de §2.11). Puro, sin red, sin disco.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decide,
  promisedBitrateKbpsFor,
  youtubeRetryableFromVerdict,
} from "../src/orchestrator/decision.js";

const yt = (overrides = {}) => ({
  source: "youtube",
  outcome: "evaluated",
  best: { id: "yt1", duration: 304, abr: 160 },
  sufficient: true,
  acceptable: true,
  durationDiff: 0,
  promisedBitrateKbps: 160,
  nextAttemptAt: null,
  egressId: "direct",
  reasonCode: null,
  ...overrides,
});
const dz = (overrides = {}) => ({
  source: "deezer",
  outcome: "evaluated",
  best: { id: 2102633427, duration: 304, isrc: "NLZ541300467" },
  sufficient: true,
  acceptable: true,
  durationDiff: 0,
  promisedBitrateKbps: 128,
  nextAttemptAt: null,
  egressId: null,
  reasonCode: null,
  ...overrides,
});
const sc = (overrides = {}) => ({
  source: "soundcloud",
  outcome: "evaluated",
  best: { id: "sc1", duration: 304 },
  sufficient: true,
  acceptable: true,
  durationDiff: 0,
  promisedBitrateKbps: 129,
  nextAttemptAt: null,
  egressId: null,
  reasonCode: null,
  ...overrides,
});

describe("Decisión: suficientes", () => {
  it("1. ambos suficientes, egress sano → gana YouTube", () => {
    const r = decide([yt(), dz()], { youtubeHealthy: true, reliability: { youtube: 1.0, deezer: 1.0 } });
    assert.equal(r.winner, "youtube");
    assert.equal(r.runnerUp, "deezer");
    assert.equal(r.reason, "youtube-sufficient-healthy");
    assert.equal(r.decision.winner, "youtube");
  });

  it("2. ambos suficientes, egress limitado → gana Deezer (YouTube ni se evalúa)", () => {
    const limited = yt({ outcome: "limited", best: null, sufficient: false, acceptable: false, nextAttemptAt: "2026-12-26T06:53:39.631Z", egressId: "warp", reasonCode: "YOUTUBE_EGRESS_LIMITED" });
    const r = decide([limited, dz()], { youtubeHealthy: false, reliability: { youtube: 1.0, deezer: 1.0 } });
    assert.equal(r.winner, "deezer");
    assert.equal(r.runnerUp, null);
    assert.match(r.reason, /deezer/);
  });

  it("3. solo Deezer suficiente → gana Deezer aunque el egress esté sano", () => {
    const noMatch = yt({ best: null, sufficient: false, acceptable: false, reasonCode: "YOUTUBE_NO_MATCH" });
    const r = decide([noMatch, dz()], { youtubeHealthy: true, reliability: { youtube: 1.0, deezer: 1.0 } });
    assert.equal(r.winner, "deezer");
    assert.equal(r.reason, "sufficient-deezer-only");
  });

  it("5. fiabilidad desempata: YouTube 0.42 y Deezer 0.91 → gana Deezer; sin historial → YouTube", () => {
    const r = decide([yt(), dz()], {
      youtubeHealthy: true,
      reliability: { youtube: 0.42, deezer: 0.91 },
    });
    assert.equal(r.winner, "deezer");
    assert.match(r.reason, /reliability/);
    assert.equal(r.decision.reliability.youtube, 0.42);
    assert.equal(r.decision.reliability.deezer, 0.91);
    const r2 = decide([yt(), dz()], {
      youtubeHealthy: true,
      reliability: { youtube: 1.0, deezer: 1.0 },
    });
    assert.equal(r2.winner, "youtube");
  });

  it("fiabilidad no desempata si Deezer no llega a 0.8", () => {
    const r = decide([yt(), dz()], {
      youtubeHealthy: true,
      reliability: { youtube: 0.42, deezer: 0.79 },
    });
    assert.equal(r.winner, "youtube");
  });
});

describe("Decisión: aceptables (sin suficientes)", () => {
  it("4. gana el de menor durationDiff", () => {
    const r = decide(
      [yt({ sufficient: false, durationDiff: 4 }), dz({ sufficient: false, durationDiff: 1 })],
      { youtubeHealthy: true },
    );
    assert.equal(r.winner, "deezer");
    assert.equal(r.runnerUp, "youtube");
  });

  it("4. empate de diff (±1 s) → mayor promisedBitrateKbps", () => {
    const r = decide(
      [
        yt({ sufficient: false, durationDiff: 3, promisedBitrateKbps: 128 }),
        dz({ sufficient: false, durationDiff: 4, promisedBitrateKbps: 128 }),
      ],
      { youtubeHealthy: true },
    );
    // diff 3 vs 4 (±1 s): desempata el bitrate; aquí empatan → preferencia fija.
    assert.equal(r.winner, "youtube");
    const r2 = decide(
      [
        yt({ sufficient: false, durationDiff: 3, promisedBitrateKbps: null }),
        dz({ sufficient: false, durationDiff: 3, promisedBitrateKbps: 128 }),
      ],
      { youtubeHealthy: true },
    );
    assert.equal(r2.winner, "deezer", "bitrate conocido gana al desconocido");
  });

  it("4. empate total → YouTube sano, Deezer limitado", () => {
    const a = yt({ sufficient: false, durationDiff: 2, promisedBitrateKbps: 128 });
    const b = dz({ sufficient: false, durationDiff: 2, promisedBitrateKbps: 128 });
    assert.equal(decide([a, b], { youtubeHealthy: true }).winner, "youtube");
    assert.equal(decide([a, b], { youtubeHealthy: false }).winner, "deezer");
  });

  it("un aceptable nunca le gana a un suficiente", () => {
    const r = decide(
      [yt({ sufficient: false, durationDiff: 0 }), dz({ sufficient: true, durationDiff: 2 })],
      { youtubeHealthy: true },
    );
    assert.equal(r.winner, "deezer");
  });
});

describe("Decisión: sin ganador", () => {
  it("6. ningún aceptable → winner null", () => {
    const r = decide(
      [
        yt({ best: null, sufficient: false, acceptable: false, reasonCode: "YOUTUBE_NO_MATCH" }),
        dz({ best: null, sufficient: false, acceptable: false, reasonCode: "DEEZER_NO_MATCH" }),
      ],
      { youtubeHealthy: true },
    );
    assert.equal(r.winner, null);
    assert.equal(r.runnerUp, null);
    assert.equal(r.reason, "no-acceptable");
  });

  it("veredictos de infraestructura se descartan (no son candidatos)", () => {
    const r = decide(
      [
        yt({ outcome: "limited", best: null, sufficient: false, acceptable: false }),
        dz({ outcome: "down", best: null, sufficient: false, acceptable: false, reasonCode: "DEEMIX_DOWN" }),
      ],
      { youtubeHealthy: false },
    );
    assert.equal(r.winner, null);
  });
});

describe("Decisión: fixtures del caso de prueba", () => {
  it("7. Animals: YouTube limited + Deezer 2102633427 suficiente → Deezer", () => {
    const limited = yt({
      outcome: "limited",
      best: null,
      sufficient: false,
      acceptable: false,
      nextAttemptAt: "2026-12-26T06:53:39.631Z",
      egressId: "warp",
      reasonCode: "YOUTUBE_EGRESS_LIMITED",
    });
    const animals = dz({ best: { id: 2102633427, duration: 304, isrc: "NLZ541300467" }, durationDiff: 0 });
    const r = decide([limited, animals], { youtubeHealthy: false });
    assert.equal(r.winner, "deezer");
    assert.equal(youtubeRetryableFromVerdict(limited), true);
  });

  it("7. Radio Edit 176 s rechazado: no es suficiente ni aceptable en ninguna fuente", () => {
    const radio = dz({
      best: { id: 2102633437, duration: 176, isrc: "NLZ541300555" },
      sufficient: false,
      acceptable: false,
      durationDiff: 128,
      reasonCode: "DEEZER_NO_MATCH",
    });
    const r = decide([radio], { youtubeHealthy: true });
    assert.equal(r.winner, null);
  });

  it("8. trampa 78102439: Deezer not-readable → nunca gana; no se descarga", () => {
    const trap = dz({
      outcome: "evaluated",
      best: { id: 78102439, duration: 304, readable: false },
      sufficient: false,
      acceptable: false,
      reasonCode: "DEEZER_NOT_READABLE",
    });
    const r = decide([trap], { youtubeHealthy: true });
    assert.equal(r.winner, null);
    assert.equal(r.reason, "no-acceptable");
  });

  it("2º nivel: SoundCloud suficiente solo gana si ningún primario es suficiente", () => {
    const r = decide(
      [
        yt({ best: null, sufficient: false, acceptable: false, reasonCode: "YOUTUBE_NO_MATCH" }),
        dz({ best: null, sufficient: false, acceptable: false, reasonCode: "DEEZER_NO_MATCH" }),
        sc(),
      ],
      { youtubeHealthy: true },
    );
    assert.equal(r.winner, "soundcloud");
    const r2 = decide([yt(), sc()], { youtubeHealthy: true });
    assert.equal(r2.winner, "youtube");
  });
  it("un solo suficiente + otro primario aceptable → el aceptable es el subcampeón (plan B si el ganador falla al descargar)", () => {
    const r = decide(
      [
        yt({ best: { id: "yt1" }, sufficient: false, acceptable: true, durationDiff: 1 }),
        dz({ best: { id: 3680789682 }, sufficient: true, acceptable: true, durationDiff: 0 }),
      ],
      { youtubeHealthy: true },
    );
    assert.equal(r.winner, "deezer");
    assert.equal(r.runnerUp, "youtube");
    assert.equal(r.reason, "sufficient-deezer-only");
    const r2 = decide(
      [
        yt({ best: { id: "yt1" }, sufficient: true, acceptable: true, durationDiff: 0 }),
        dz({ best: { id: 1 }, sufficient: false, acceptable: true, durationDiff: 2 }),
      ],
      { youtubeHealthy: true },
    );
    assert.equal(r2.winner, "youtube");
    assert.equal(r2.runnerUp, "deezer");
  });
});

describe("Decisión: helpers", () => {
  it("promisedBitrateKbpsFor: YouTube abr o null; Deezer 128; SoundCloud 129", () => {
    assert.equal(promisedBitrateKbpsFor("youtube", { abr: 160 }), 160);
    assert.equal(promisedBitrateKbpsFor("youtube", { abr: null }), null);
    assert.equal(promisedBitrateKbpsFor("youtube", {}), null);
    assert.equal(promisedBitrateKbpsFor("deezer", {}), 128);
    assert.equal(promisedBitrateKbpsFor("soundcloud", {}), 129);
  });

  it("youtubeRetryableFromVerdict: solo YouTube limited", () => {
    assert.equal(youtubeRetryableFromVerdict(yt({ outcome: "limited" })), true);
    assert.equal(youtubeRetryableFromVerdict(yt({ outcome: "evaluated" })), false);
    assert.equal(youtubeRetryableFromVerdict(dz({ outcome: "limited" })), false);
    assert.equal(youtubeRetryableFromVerdict(null), false);
  });
});
