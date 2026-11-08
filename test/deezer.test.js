// test/deezer.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  scoreDeezerResult,
  isAcceptableDeezerResult,
  effectiveQuality,
  extensionForQuality,
  MIN_DEEZER_SCORE,
} from "../src/deezer/scoring.js";
import { verifyReplacementFile } from "../src/deezer/verifyReplacement.js";

describe("Deezer: calidad gratuita", () => {
  it("FLAC (quality 9) se baja a MP3_320 porque exige HiFi de pago", () => {
    assert.equal(effectiveQuality(9), 3);
    assert.equal(effectiveQuality(3), 3);
    assert.equal(effectiveQuality(1), 1);
    assert.equal(effectiveQuality("9"), 3);
    assert.equal(effectiveQuality(99), 1);
  });

  it("la extensión depende de la calidad", () => {
    assert.equal(extensionForQuality(9), ".flac");
    assert.equal(extensionForQuality(3), ".mp3");
    assert.equal(extensionForQuality(1), ".mp3");
  });
});

describe("Deezer: scoring de resultados", () => {
  const artist = "Bad Bunny";
  const title = "Dakiti";
  const duration = 205;

  it("acepta el resultado correcto", () => {
    const r = {
      id: 1,
      title: "Dakiti",
      artist: { name: "Bad Bunny" },
      duration: 205,
    };
    assert.equal(isAcceptableDeezerResult(r, artist, title, duration), true);
    const { score, artistOk } = scoreDeezerResult(r, artist, title, duration);
    assert.equal(artistOk, true);
    assert.ok(score >= MIN_DEEZER_SCORE, `score ${score}`);
  });

  it("rechaza otro artista con el mismo título", () => {
    const r = {
      id: 2,
      title: "Dakiti",
      artist: { name: "Otro Artista" },
      duration: 205,
    };
    assert.equal(isAcceptableDeezerResult(r, artist, title, duration), false);
  });

  it("rechaza un título distinto aunque el artista coincida", () => {
    const r = {
      id: 3,
      title: "La Noche de Anoche",
      artist: { name: "Bad Bunny" },
      duration: 205,
    };
    assert.equal(isAcceptableDeezerResult(r, artist, title, duration), false);
  });

  it("el mejor de varios resultados es el correcto", () => {
    const results = [
      { id: 9, title: "Dakiti (Remix)", artist: { name: "DJ X" }, duration: 300 },
      { id: 1, title: "Dakiti", artist: { name: "Bad Bunny" }, duration: 205 },
      { id: 5, title: "Dakiti", artist: { name: "Bad Bunny Covers" }, duration: 200 },
    ];
    const scored = results
      .map((r) => ({ r, ...scoreDeezerResult(r, artist, title, duration) }))
      .sort((a, b) => b.score - a.score);
    assert.equal(scored[0].r.id, 1);
  });
});

describe("Deezer: verificación del reemplazo", () => {
  const makeFile = (dir, name, sizeBytes) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(sizeBytes, 0x41));
    return p;
  };

  it("rechaza el reemplazo con extensión equivocada (FLAC como .mp3)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      const orig = makeFile(dir, "orig.mp3", 500_000);
      const rep = makeFile(dir, "rep.mp3", 2_000_000);
      const check = verifyReplacementFile(rep, orig, 9);
      assert.equal(check.ok, false);
      assert.match(check.reason, /extensión/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rechaza el reemplazo sospechosamente chico", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      const orig = makeFile(dir, "orig.mp3", 500_000);
      const rep = makeFile(dir, "rep.mp3", 50_000);
      const check = verifyReplacementFile(rep, orig, 3);
      assert.equal(check.ok, false);
      assert.match(check.reason, /chico/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rechaza el downgrade (MP3_128 más chico que el opus original)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      const orig = makeFile(dir, "orig.opus", 1_000_000);
      const rep = makeFile(dir, "rep.mp3", 500_000); // ratio 0.5 < 0.8
      const check = verifyReplacementFile(rep, orig, 1);
      assert.equal(check.ok, false);
      assert.match(check.reason, /downgrade/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rechaza el reemplazo inexistente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      const orig = makeFile(dir, "orig.mp3", 500_000);
      const check = verifyReplacementFile(
        path.join(dir, "no-existe.mp3"),
        orig,
        3,
      );
      assert.equal(check.ok, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acepta un reemplazo válido (tamaño y extensión correctos)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      const orig = makeFile(dir, "orig.opus", 1_000_000);
      const rep = makeFile(dir, "rep.mp3", 2_500_000);
      const check = verifyReplacementFile(rep, orig, 3);
      assert.equal(check.ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detecta duración distinta con ffprobe (si está disponible)", (t) => {
    const probe = spawnSync("ffprobe", ["-version"], { timeout: 5000 });
    const ffmpeg = spawnSync("ffmpeg", ["-version"], { timeout: 5000 });
    if (probe.error || ffmpeg.error) {
      t.skip("ffprobe/ffmpeg no disponibles en este entorno");
      return;
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-dz-"));
    try {
      // Original de 120 KB: el mp3 generado (~120 KB a 320k) pasa el
      // ratio de tamaño y llega a la comprobación de duración.
      const orig = makeFile(dir, "orig.opus", 120_000);
      const rep = path.join(dir, "rep.mp3");
      // MP3 real de 3 s (tono) para que ffprobe lea duración.
      spawnSync(
        "ffmpeg",
        ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-b:a", "320k", rep],
        { timeout: 15000, stdio: "ignore" },
      );
      assert.ok(fs.existsSync(rep), "ffmpeg debería generar el mp3");
      const check = verifyReplacementFile(rep, orig, 3, 205);
      assert.equal(check.ok, false);
      assert.match(check.reason, /duración/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
