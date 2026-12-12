// test/fase0-motor-precision.test.js
//
// Regresión Fase 0 (logs reales del celular, 4-6 dic 2026):
// alias de artista, falso positivo anti-mix, typo oficial, fallback
// SABR entre candidatos, circuit breaker de letras, reparación y
// validación de .lrc, variantes de búsqueda.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  scoreCandidate,
  isAcceptableCandidate,
  candidateRejectionReason,
  isMixCandidate,
  uploaderAuthority,
  artistNameVariants,
  downloadWithCandidateFallback,
  MAX_CANDIDATE_DOWNLOAD_ATTEMPTS,
} from "../src/spotify/YtDlpFallback.js";
import LyricsFetcher, {
  CircuitBreaker,
  repairLrc,
  validateLrc,
  buildLyricsSearchVariants,
} from "../src/utils/LyricsFetcher.js";

const bandaMs = {
  artist: "Banda MS de Sergio Lizárraga",
  artists: ["Banda MS de Sergio Lizárraga"],
  title: "A Lo Mejor",
  duration: 214,
};

describe("alias de artista (Banda MS)", () => {
  it("genera el alias corto sin hardcode", () => {
    assert.deepEqual(artistNameVariants(bandaMs), [
      "banda ms de sergio lizarraga",
      "banda ms",
    ]);
  });

  it("no genera alias de un solo token (Juan de Dios -> juan)", () => {
    assert.deepEqual(
      artistNameVariants({ artist: "Juan de Dios", artists: ["Juan de Dios"] }),
      ["juan de dios"],
    );
  });

  it("acepta el (LETRA) del sello Lizos Music con título+duración fuertes", () => {
    const c = {
      title: "BANDA MS - A LO MEJOR (LETRA)",
      uploader: "Lizos Music",
      duration: 214,
    };
    const s = scoreCandidate(c, bandaMs);
    assert.equal(candidateRejectionReason(c, bandaMs, s), null);
    assert.equal(isAcceptableCandidate(c, bandaMs, s), true);
  });

  it("el canal BANDA MS es oficial (autoridad 3) vía alias", () => {
    const c = {
      title: "BANDA MS - EL COLOR DE TUS OJOS (LETRA)",
      uploader: "BANDA MS",
      duration: 200,
    };
    const meta = { ...bandaMs, title: "El Color de Tus Ojos", duration: 200 };
    assert.equal(uploaderAuthority(c, meta), 3);
    assert.equal(isAcceptableCandidate(c, meta, scoreCandidate(c, meta)), true);
  });

  it("el alias no acepta un cover de otro artista", () => {
    const c = {
      title: "Otro Grupo - A Lo Mejor (Cover)",
      uploader: "Otro Grupo",
      duration: 214,
    };
    const s = scoreCandidate(c, bandaMs);
    assert.equal(isAcceptableCandidate(c, bandaMs, s), false);
    assert.equal(candidateRejectionReason(c, bandaMs, s), "el artista no coincide");
  });
});

describe("anti-mix sin castigar el nombre del artista (Alu Mix)", () => {
  const meta = {
    artist: "Alu Mix",
    artists: ["Alu Mix", "Los Menores"],
    title: "Nostalgia 2.0 ¿Qué Va A Pasar?",
    duration: 180,
  };

  it("el visualizer oficial de Alu Mix no es un mix", () => {
    const c = {
      title: "Alu Mix, Los Menores - Nostalgia 2.0 ¿Qué Va A Pasar? (Visualizer)",
      uploader: "Alu Mix",
      duration: 180,
    };
    assert.equal(isMixCandidate(c.title, meta.title, meta), false);
    assert.equal(isAcceptableCandidate(c, meta, scoreCandidate(c, meta)), true);
  });

  it("un DJ Mix real del mismo artista sigue vetado", () => {
    const c = {
      title: "Alu Mix - Nostalgia (DJ Mix 1 Hour)",
      uploader: "Alu Mix",
      duration: 3600,
    };
    assert.equal(isMixCandidate(c.title, meta.title, meta), true);
    assert.equal(
      candidateRejectionReason(c, meta, scoreCandidate(c, meta)),
      "es un mix/compilación",
    );
  });
});

describe("typo en título oficial (BiSCOCHOLOGO)", () => {
  const meta = {
    artist: "xosa",
    artists: ["xosa", "Tennessee Beats"],
    title: "BiSCOCHOLOGO",
    duration: 150,
  };

  it("acepta BISCCOCHOLOGO del canal oficial con duración clavada", () => {
    const c = {
      title: "BISCCOCHOLOGO - xosa, @TennesseeBeats",
      uploader: "xosa",
      duration: 150,
    };
    assert.equal(isAcceptableCandidate(c, meta, scoreCandidate(c, meta)), true);
  });

  it("el typo no salva a un re-upload de tercero", () => {
    const c = {
      title: "BISCCOCHOLOGO - xosa",
      uploader: "CanalRandom",
      duration: 150,
    };
    assert.equal(isAcceptableCandidate(c, meta, scoreCandidate(c, meta)), false);
  });
});

describe("fallback entre candidatos (SABR)", () => {
  const meta = { artist: "Pancho Barraza", artists: ["Pancho Barraza", "Grupo Firme"], title: "Música Romántica", duration: 200 };
  const mk = (id, uploader) => ({
    candidate: { id, title: "Pancho Barraza, Grupo Firme - Música Romántica", uploader, duration: 200 },
    score: 200,
  });

  it("si el elegido es SABR-only, descarga el siguiente aceptable", async () => {
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      [mk("a", "Pancho Barraza"), mk("b", "Grupo Firme")],
      meta,
      async ({ candidate }) => {
        tried.push(candidate.id);
        if (candidate.id === "a") {
          const err = new Error("SABR");
          err.sabrOnly = true;
          throw err;
        }
        return { file: "ok.opus" };
      },
    );
    assert.deepEqual(tried, ["a", "b"]);
    assert.equal(outcome.result.file, "ok.opus");
    assert.equal(outcome.attempts, 2);
  });

  it("respeta el límite de intentos", async () => {
    let calls = 0;
    const outcome = await downloadWithCandidateFallback(
      [mk("a", "Pancho Barraza"), mk("b", "Grupo Firme"), mk("c", "Pancho Barraza"), mk("d", "Grupo Firme")],
      meta,
      async () => {
        calls++;
        throw new Error("falla");
      },
    );
    assert.equal(calls, MAX_CANDIDATE_DOWNLOAD_ATTEMPTS);
    assert.equal(outcome.result, null);
  });

  it("rate-limit aborta sin probar más candidatos", async () => {
    let calls = 0;
    await assert.rejects(
      downloadWithCandidateFallback(
        [mk("a", "Pancho Barraza"), mk("b", "Grupo Firme")],
        meta,
        async () => {
          calls++;
          const err = new Error("429");
          err.rateLimited = true;
          throw err;
        },
      ),
      /429/,
    );
    assert.equal(calls, 1);
  });
});

describe("circuit breaker de letras", () => {
  const logger = { debug() {}, warn() {} };
  const mkBreaker = () =>
    new CircuitBreaker("qqmusic", {
      hardThreshold: 3,
      softThreshold: 15,
      cooldownMs: 60_000,
      logger,
    });

  it("20 'sin resultado' seguidos no abren el circuito", () => {
    const cb = mkBreaker();
    for (let i = 0; i < 20; i++) cb.recordEmptyResult();
    assert.equal(cb.isOpen(), false);
  });

  it("3 fallos duros sí abren; un vacío limpia la racha dura", () => {
    const cb = mkBreaker();
    cb.recordHardFailure("HTTP 500");
    cb.recordHardFailure("HTTP 500");
    cb.recordEmptyResult();
    cb.recordHardFailure("HTTP 500");
    cb.recordHardFailure("HTTP 500");
    assert.equal(cb.isOpen(), false);
    cb.recordHardFailure("HTTP 500");
    assert.equal(cb.isOpen(), true);
  });
});

describe("reparación y validación de .lrc", () => {
  it("ordena timestamps, fusiona duplicados y descarta líneas rotas", () => {
    const repaired = repairLrc(
      "[ti:Tema]\n[00:10.00]Tercera\nlínea rota\n[00:01.00]Primera\n[00:05.00]Segunda\n[00:05.00]Segunda\n[00:15.00]Cuarta",
    );
    assert.equal(repaired.lines, 4);
    assert.equal(validateLrc(repaired.text, 20).ok, true);
    assert.match(repaired.text, /\[00:01\.00\]Primera/);
  });

  it("expande líneas con varios timestamps", () => {
    const repaired = repairLrc("[00:01.00][00:20.00]Estribillo\n[00:05.00]Verso\n[00:10.00]Otro");
    assert.equal(repaired.lines, 4);
  });

  it("texto plano no es reparable como sincronizado", () => {
    assert.equal(repairLrc("Primera\nSegunda"), null);
  });

  it("cobertura insuficiente en pista larga se rechaza", () => {
    const short = Array.from({ length: 10 }, (_, i) => `[00:${String(i * 3).padStart(2, "0")}.00]L${i}`).join("\n");
    const r = validateLrc(short, 240);
    assert.equal(r.ok, false);
    assert.match(r.reason, /cobertura/);
  });
});

describe("variantes de búsqueda de letras", () => {
  it("artista principal, alias y título limpio, acotadas", () => {
    const variants = buildLyricsSearchVariants(
      "Banda MS de Sergio Lizárraga, Alguien Más",
      "Mi Razón de Ser - REMASTERIZADO (feat. X)",
    );
    assert.ok(variants.length <= 4);
    assert.deepEqual(variants[1], {
      artist: "Banda MS de Sergio Lizárraga",
      title: "Mi Razón de Ser",
    });
    assert.ok(variants.some((v) => v.artist === "Banda MS"));
  });

  it("sin cambios no duplica variantes", () => {
    assert.equal(buildLyricsSearchVariants("Shakira", "Clandestino").length, 1);
  });
});

describe("saveLrc con variantes y reparación (stub, sin red)", () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  const config = {
    get: (key, def) => {
      if (key === "spotify.lyrics_providers") return ["qqmusic", "lrclib", "netease"];
      if (key === "spotify.lyrics_circuit_breaker") return {};
      return def;
    },
  };
  const lrcFor = (duration) =>
    Array.from({ length: 12 }, (_, i) => {
      const s = Math.floor((duration * 0.9 * i) / 11);
      return `[${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.00]Línea ${i}`;
    }).join("\n");

  it("la variante con alias encuentra la letra que la original no", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fase0-"));
    try {
      const fetcher = new LyricsFetcher(logger, config);
      const calls = [];
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchNetease = async () => null;
      fetcher.fetchLrc = async (artist) => {
        calls.push(artist);
        return artist === "Banda MS"
          ? { text: lrcFor(214), synced: true }
          : null;
      };
      const res = await fetcher.saveLrc(
        "Banda MS de Sergio Lizárraga",
        "A Lo Mejor",
        dir,
        "test",
        { duration: 214 },
      );
      assert.equal(res.provider, "lrclib");
      assert.equal(res.plain, false);
      assert.ok(calls.includes("Banda MS"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("un .lrc desordenado se repara y se guarda, no se descarta", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fase0-"));
    try {
      const fetcher = new LyricsFetcher(logger, config);
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchNetease = async () => null;
      const lines = lrcFor(214).split("\n").reverse().join("\n");
      fetcher.fetchLrc = async () => ({ text: lines, synced: true });
      const res = await fetcher.saveLrc("Shakira", "Clandestino", dir, "test", {
        duration: 214,
      });
      assert.equal(res.plain, false);
      const saved = fs.readFileSync(path.join(dir, "test.lrc"), "utf8");
      assert.equal(validateLrc(saved, 214).ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
