// test/lyrics-validation.test.js
//
// Tests de Fase 3 (C4/A5/M9): verificación de canción en letras,
// validación de .lrc y fallback a letra plana. Las funciones puras se
// prueban directo; saveLrc con los fetchers stubbeados (sin red).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import LyricsFetcher, {
  validateLrc,
  matchLyricsCandidate,
} from "../src/utils/LyricsFetcher.js";

const VALID_LRC = [
  "[00:01.00]Primera línea",
  "[00:05.50]Segunda línea",
  "[00:10.25]Tercera línea",
  "[00:15.00]Cuarta línea",
].join("\n");

const fakeLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};
const fakeConfig = {
  get: (key, def) => {
    if (key === "spotify.lyrics_providers")
      return ["qqmusic", "lrclib", "netease"];
    if (key === "spotify.lyrics_circuit_breaker") return {};
    if (key === "spotify.lyrics_timeout_ms") return 10000;
    return def;
  },
};

const makeFetcher = () => new LyricsFetcher(fakeLogger, fakeConfig);

describe("validateLrc", () => {
  it("acepta un .lrc válido", () => {
    const r = validateLrc(VALID_LRC, 20);
    assert.equal(r.ok, true);
    assert.equal(r.lines, 4);
    assert.equal(r.lastTimestamp, 15);
  });

  it("rechaza texto plano (sin timestamps)", () => {
    const r = validateLrc("Primera línea\nSegunda línea\nTercera línea", 20);
    assert.equal(r.ok, false);
    assert.equal(r.lines, 0);
  });

  it("rechaza menos de 3 líneas con timestamp", () => {
    const r = validateLrc("[00:01.00]Una\n[00:05.00]Dos", 20);
    assert.equal(r.ok, false);
  });

  it("rechaza timestamps no crecientes", () => {
    const r = validateLrc(
      "[00:05.00]A\n[00:01.00]B\n[00:10.00]C",
      20,
    );
    assert.equal(r.ok, false);
    assert.match(r.reason, /crecientes/);
  });

  it("rechaza último timestamp mayor que duración + 15 s", () => {
    // último timestamp 15 s; duración 0 s -> tope 15 s, no pasa por
    // igualdad estricta: usar un .lrc con último timestamp 40 s.
    const late = VALID_LRC + "\n[00:40.00]Tarde";
    const r = validateLrc(late, 20);
    assert.equal(r.ok, false);
    assert.match(r.reason, /último timestamp/);
  });

  it("sin duración conocida no aplica el tope de último timestamp", () => {
    const r = validateLrc(VALID_LRC, null);
    assert.equal(r.ok, true);
  });
});

describe("matchLyricsCandidate", () => {
  const wanted = { title: "Clandestino", artist: "Shakira", duration: 218 };

  it("acepta la canción exacta", () => {
    const r = matchLyricsCandidate(
      { title: "Clandestino", artist: "Shakira", duration: 218 },
      wanted,
    );
    assert.equal(r.ok, true);
    assert.equal(r.coverage, 1);
  });

  it("rechaza otra canción del mismo artista", () => {
    const r = matchLyricsCandidate(
      { title: "La La La", artist: "Shakira", duration: 218 },
      wanted,
    );
    assert.equal(r.ok, false);
    assert.equal(r.coverage, 0);
  });

  it("rechaza duración fuera de ±5 s", () => {
    const r = matchLyricsCandidate(
      { title: "Clandestino", artist: "Shakira", duration: 300 },
      wanted,
    );
    assert.equal(r.ok, false);
    assert.equal(r.durationOk, false);
  });

  it("acepta duración dentro de ±5 s y título parcial (cobertura >= 0.5)", () => {
    const r = matchLyricsCandidate(
      { title: "Clandestino Remix", artist: "Shakira", duration: 220 },
      wanted,
    );
    assert.equal(r.ok, true);
  });

  it("rechaza cobertura de título menor a 0.5", () => {
    const r = matchLyricsCandidate(
      { title: "Clandestino de mi corazón", artist: "Shakira", duration: 218 },
      { title: "Clandestino amor prohibido", artist: "Shakira", duration: 218 },
    );
    assert.ok(r.coverage < 0.5); // 1 de 3 palabras
    assert.equal(r.ok, false);
  });
});

describe("saveLrc (fetchers stubbeados)", () => {
  it("letra plana: escribe .lyrics.txt, no .lrc, y marca plain:true", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-lrc-"));
    try {
      const fetcher = makeFetcher();
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchNetease = async () => null;
      fetcher.fetchLrc = async () => ({
        text: "Primera línea\nSegunda línea\nSin timestamps",
        synced: false,
      });
      const res = await fetcher.saveLrc("Shakira", "Clandestino", dir, "test");
      assert.equal(res.provider, "lrclib");
      assert.equal(res.plain, true);
      assert.equal(path.extname(res.path), ".txt");
      assert.equal(fs.existsSync(path.join(dir, "test.lrc")), false);
      assert.equal(fs.existsSync(path.join(dir, "test.lyrics.txt")), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("letra sincronizada inválida: no se escribe .lrc y se agota sin proveedor", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-lrc-"));
    try {
      const fetcher = makeFetcher();
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchNetease = async () => null;
      fetcher.fetchLrc = async () => ({
        text: "[00:05.00]A\n[00:01.00]B\n[00:10.00]C",
        synced: true,
      });
      const res = await fetcher.saveLrc("Shakira", "Clandestino", dir, "test", {
        duration: 218,
      });
      assert.equal(res.provider, null);
      assert.equal(fs.existsSync(path.join(dir, "test.lrc")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("letra sincronizada válida: escribe .lrc con plain:false", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-lrc-"));
    try {
      const fetcher = makeFetcher();
      fetcher.fetchQQMusic = async () => null;
      fetcher.fetchNetease = async () => null;
      fetcher.fetchLrc = async () => ({ text: VALID_LRC, synced: true });
      const res = await fetcher.saveLrc("Shakira", "Clandestino", dir, "test", {
        duration: 20,
      });
      assert.equal(res.provider, "lrclib");
      assert.equal(res.plain, false);
      assert.equal(fs.readFileSync(path.join(dir, "test.lrc"), "utf8"), VALID_LRC);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
