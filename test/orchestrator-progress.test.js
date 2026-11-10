// test/orchestrator-progress.test.js
//
// Tests del callback onProgress de run() (fase web):
// - El emisor es no-op sin callback y nunca tumba el run si el
//   callback lanza.
// - sourceFromAuthority traduce la autoridad del uploader.
// - Sin URLs válidas, run() lanza y onProgress no recibe nada.
//
// El test de integración real (un track de verdad, con descargas) es
// opt-in: SPO_TEST_LIVE=1 pnpm test. Tarda ~1 min y necesita red
// (Spotify + YouTube) y spotdl/yt-dlp en el PATH (p. ej. .venv/bin).

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  run,
  createProgressEmitter,
  sourceFromAuthority,
} from "../src/orchestrator.js";

describe("createProgressEmitter", () => {
  it("sin callback es un no-op que no lanza", () => {
    const emit = createProgressEmitter(undefined);
    assert.doesNotThrow(() => emit({ type: "line", text: "x" }));
    const emit2 = createProgressEmitter(null);
    assert.doesNotThrow(() => emit2({ type: "phase", name: "download" }));
  });

  it("reenvía los eventos al callback", () => {
    const seen = [];
    const emit = createProgressEmitter((e) => seen.push(e));
    emit({ type: "line", text: "hola", level: "info" });
    emit({ type: "phase", name: "lyrics" });
    assert.deepEqual(seen, [
      { type: "line", text: "hola", level: "info" },
      { type: "phase", name: "lyrics" },
    ]);
  });

  it("si el callback lanza, el emisor lo traga (el progreso nunca tumba el run)", () => {
    const emit = createProgressEmitter(() => {
      throw new Error("boom");
    });
    assert.doesNotThrow(() => emit({ type: "line", text: "x" }));
  });
});

describe("sourceFromAuthority", () => {
  it("autoridad >= 2 (canal propio / Topic / Vevo del artista) → official", () => {
    assert.equal(sourceFromAuthority(3), "official");
    assert.equal(sourceFromAuthority(2), "official");
  });

  it("autoridad 0 (tercero sin relación) → reupload", () => {
    assert.equal(sourceFromAuthority(0), "reupload");
  });

  it("autoridad 1 (menciona a un artista) y valores raros → unknown", () => {
    assert.equal(sourceFromAuthority(1), "unknown");
    assert.equal(sourceFromAuthority(undefined), "unknown");
    assert.equal(sourceFromAuthority(null), "unknown");
    assert.equal(sourceFromAuthority("2"), "unknown");
  });
});

describe("run() con onProgress", () => {
  it("sin URLs válidas lanza y onProgress no recibe ningún evento", async () => {
    const seen = [];
    await assert.rejects(
      run(["https://example.com/no-spotify"], {
        onProgress: (e) => seen.push(e),
      }),
      /Ninguna URL válida/,
    );
    assert.deepEqual(seen, []);
  });

  it("con lista vacía lanza y onProgress no recibe ningún evento", async () => {
    const seen = [];
    await assert.rejects(
      run([], { onProgress: (e) => seen.push(e) }),
      /Ninguna URL válida/,
    );
    assert.deepEqual(seen, []);
  });

  it("sin onProgress el comportamiento es idéntico (lanza igual)", async () => {
    await assert.rejects(
      run(["https://example.com/no-spotify"]),
      /Ninguna URL válida/,
    );
  });
});

// Integración real: un track de verdad por el pipeline completo.
// Opt-in (SPO_TEST_LIVE=1) porque descarga de YouTube y tarda ~1 min.
describe("run() en vivo (opt-in)", { skip: !process.env.SPO_TEST_LIVE }, () => {
  it("un track emite phase/track/summary y termina con exitCode 0", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { Config } = await import("../src/config.js");

    // spotdl/yt-dlp viven en .venv/bin si existe; si no, usa el PATH.
    const venvBin = path.join(process.cwd(), ".venv", "bin");
    const { existsSync } = await import("node:fs");
    if (existsSync(venvBin)) {
      process.env.PATH = `${venvBin}:${process.env.PATH}`;
    }

    const jobDir = mkdtempSync(path.join(tmpdir(), "spo-live-"));
    const jobConfigPath = path.join(jobDir, "config.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      jobConfigPath,
      JSON.stringify({
        paths: { music: jobDir, log: jobDir },
        spotify: { proxy: { enabled: false } },
        deezer: { enabled: false },
      }),
    );
    const config = new Config({ configPath: jobConfigPath });

    const events = [];
    const { exitCode } = await run(
      ["https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"],
      { config, onProgress: (e) => events.push(e) },
    );
    assert.equal(exitCode, 0);

    const types = new Set(events.map((e) => e.type));
    assert.ok(types.has("phase"), "falta evento phase");
    assert.ok(types.has("track"), "falta evento track");
    assert.ok(types.has("summary"), "falta evento summary");
    const summary = events.find((e) => e.type === "summary")?.summary;
    assert.equal(summary.total, 1);
    assert.equal(summary.ok, 1);
    // Regresión: la autoridad del elegido debe llegar al evento de pista
    // (antes se perdía en el return de la tarea y source salía "unknown"
    // aunque el video fuera del canal oficial).
    const trackEvent = events.find(
      (e) => e.type === "track" && e.track?.status === "ok",
    );
    assert.equal(
      trackEvent?.track?.source,
      "official",
      "el track del canal oficial debe clasificarse official",
    );
    assert.equal(summary.official, 1);
  });
});
