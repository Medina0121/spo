// test/orchestrator-config.test.js
//
// [#ORQUESTADOR-PARALELO] Config y capabilities de los bloques
// `deezer_rescue` y `orchestrator` (DESIGN §2.9, plan Deezer §3.6
// y §3.8): defaults apagados, rangos, error duro si la ARL aparece
// en config.json (vive dentro de Deemix, nunca aquí), y
// config.example.json válido. Sin red.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";
import { buildCapabilities } from "../server/lib/apiV2.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const tempConfig = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-orch-config-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      ...overrides,
    }),
  );
  return configPath;
};

const CAPS_BASE = {
  maxPlaylistTracks: 100,
  jobTimeoutMs: 3600000,
  maxJobMb: 500,
  minFreeDiskMb: 100,
  authConfigured: true,
  multiplePrincipals: false,
};

describe("Orquestador: config deezer_rescue", () => {
  it("defaults: apagado, contenedor deemix, 5 resultados, 128 kbps, 2 intentos, 300 s, tope 100/corrida", () => {
    const config = new Config({ configPath: tempConfig() });
    assert.equal(config.get("deezer_rescue.enabled"), false);
    assert.equal(config.get("deezer_rescue.container"), "deemix");
    assert.equal(config.get("deezer_rescue.music_dir"), "~/deemix/music");
    assert.equal(config.get("deezer_rescue.search_count"), 5);
    assert.equal(config.get("deezer_rescue.min_bitrate_kbps"), 128);
    assert.equal(config.get("deezer_rescue.max_download_attempts"), 2);
    assert.equal(config.get("deezer_rescue.timeout_ms"), 300000);
    assert.equal(config.get("deezer_rescue.max_downloads_per_run"), 100);
  });

  it("config.example.json trae el bloque deezer_rescue válido", () => {
    const config = new Config({ configPath: path.join(REPO_ROOT, "config.example.json") });
    assert.equal(config.get("deezer_rescue.enabled"), false);
    assert.equal(config.get("deezer_rescue.container"), "deemix");
    assert.equal(config.get("deezer_rescue.timeout_ms"), 300000);
    assert.equal(config.get("deezer_rescue.max_downloads_per_run"), 100);
  });

  it("ARL en config.json: INVALID_CONFIG (la ARL vive dentro de Deemix)", () => {
    assert.throws(
      () => new Config({ configPath: tempConfig({ deezer_rescue: { arl: "x".repeat(192) } }) }),
      (err) => err.code === "INVALID_CONFIG" && /arl/i.test(err.message),
    );
  });

  it("rangos inválidos: INVALID_CONFIG", () => {
    for (const bad of [
      { deezer_rescue: { search_count: 0 } },
      { deezer_rescue: { search_count: 11 } },
      { deezer_rescue: { min_bitrate_kbps: 50 } },
      { deezer_rescue: { min_bitrate_kbps: 400 } },
      { deezer_rescue: { max_download_attempts: 0 } },
      { deezer_rescue: { max_download_attempts: 4 } },
      { deezer_rescue: { timeout_ms: 1000 } },
      { deezer_rescue: { timeout_ms: 999999999 } },
      { deezer_rescue: { max_downloads_per_run: -1 } },
      { deezer_rescue: { max_downloads_per_run: 301 } },
      { deezer_rescue: { container: "" } },
      { deezer_rescue: { music_dir: "   " } },
    ]) {
      assert.throws(
        () => new Config({ configPath: tempConfig(bad) }),
        (err) => err.code === "INVALID_CONFIG",
        JSON.stringify(bad),
      );
    }
  });

  it("max_downloads_per_run 0 = sin tope, es válido", () => {
    const config = new Config({ configPath: tempConfig({ deezer_rescue: { max_downloads_per_run: 0 } }) });
    assert.equal(config.get("deezer_rescue.max_downloads_per_run"), 0);
  });
});

describe("Orquestador: config orchestrator", () => {
  it("defaults: apagado, paralelo, 2º nivel, umbral 2, tope 50, 2 intentos, sin ledger_path", () => {
    const config = new Config({ configPath: tempConfig() });
    assert.equal(config.get("orchestrator.enabled"), false);
    assert.equal(config.get("orchestrator.parallel_evaluation"), true);
    assert.equal(config.get("orchestrator.tier2_enabled"), true);
    assert.equal(config.get("orchestrator.tier2_min_primary_failures"), 2);
    assert.equal(config.get("orchestrator.tier2_max_tracks_per_run"), 50);
    assert.equal(config.get("orchestrator.max_download_attempts_per_track"), 2);
    assert.equal(config.get("orchestrator.ledger_path"), "");
  });

  it("config.example.json trae el bloque orchestrator válido", () => {
    const config = new Config({ configPath: path.join(REPO_ROOT, "config.example.json") });
    assert.equal(config.get("orchestrator.enabled"), false);
    assert.equal(config.get("orchestrator.tier2_min_primary_failures"), 2);
    assert.equal(config.get("orchestrator.tier2_max_tracks_per_run"), 50);
  });

  it("ARL bajo orchestrator: INVALID_CONFIG, igual que en deezer_rescue", () => {
    assert.throws(
      () => new Config({ configPath: tempConfig({ orchestrator: { arl: "x".repeat(192) } }) }),
      (err) => err.code === "INVALID_CONFIG" && /arl/i.test(err.message),
    );
  });

  it("rangos inválidos: INVALID_CONFIG", () => {
    for (const bad of [
      { orchestrator: { parallel_evaluation: "si" } },
      { orchestrator: { tier2_enabled: 1 } },
      { orchestrator: { tier2_min_primary_failures: 0 } },
      { orchestrator: { tier2_min_primary_failures: 6 } },
      { orchestrator: { tier2_max_tracks_per_run: 0 } },
      { orchestrator: { tier2_max_tracks_per_run: 301 } },
      { orchestrator: { max_download_attempts_per_track: 0 } },
      { orchestrator: { max_download_attempts_per_track: 3 } },
      { orchestrator: { ledger_path: 42 } },
    ]) {
      assert.throws(
        () => new Config({ configPath: tempConfig(bad) }),
        (err) => err.code === "INVALID_CONFIG",
        JSON.stringify(bad),
      );
    }
  });

  it("clave desconocida bajo orchestrator: aviso en getWarnings (checkKeys)", () => {
    const config = new Config({ configPath: tempConfig({ orchestrator: { inventada: true } }) });
    assert.ok(
      (config.getWarnings() ?? []).some((w) => String(w).includes("orchestrator.inventada")),
      `avisos: ${JSON.stringify(config.getWarnings())}`,
    );
  });
});

describe("Orquestador: capabilities (sin red)", () => {
  it("sin config: deezer y orchestrator apagados con defaults, sin ARL", () => {
    const caps = buildCapabilities(CAPS_BASE);
    assert.equal(caps.deezer.enabled, false);
    assert.equal(caps.deezer.container, "deemix");
    assert.equal(caps.deezer.musicDirConfigured, false);
    assert.equal(caps.deezer.available, null);
    assert.equal(caps.deezer.containerRunning, null);
    assert.equal(caps.deezer.reasonCode, null);
    assert.equal(caps.deezer.checkedAt, null);
    assert.equal(caps.orchestrator.enabled, false);
    assert.equal(caps.orchestrator.parallelEvaluation, true);
    assert.equal(caps.orchestrator.tier2Enabled, true);
    assert.equal(caps.orchestrator.tier2MinPrimaryFailures, 2);
    assert.deepEqual(caps.orchestrator.primaries, ["youtube", "deezer"]);
    assert.deepEqual(caps.orchestrator.tier2, ["soundcloud"]);
    assert.equal(caps.features.orchestratorParallel, true);
    assert.equal(caps.features.deezerRescue, true);
    assert.equal(caps.features.soundcloudRescue, true);
    assert.equal("arl" in caps.deezer, false);
    assert.ok(!JSON.stringify(caps).toLowerCase().includes("arl"));
  });

  it("con config y estado: refleja enabled, límites y estado Deemix", () => {
    const caps = buildCapabilities({
      ...CAPS_BASE,
      deezerRescue: { enabled: true, container: "deemix", music_dir: "~/deemix/music" },
      deezerStatus: { available: true, containerRunning: true, reasonCode: null, checkedAt: "2026-12-27T06:00:00.000Z" },
      orchestrator: { enabled: true, parallel_evaluation: false, tier2_enabled: false, tier2_min_primary_failures: 3 },
    });
    assert.equal(caps.deezer.enabled, true);
    assert.equal(caps.deezer.musicDirConfigured, true);
    assert.equal(caps.deezer.available, true);
    assert.equal(caps.deezer.containerRunning, true);
    assert.equal(caps.deezer.reasonCode, null);
    assert.equal(caps.deezer.checkedAt, "2026-12-27T06:00:00.000Z");
    assert.equal(caps.orchestrator.enabled, true);
    assert.equal(caps.orchestrator.parallelEvaluation, false);
    assert.equal(caps.orchestrator.tier2Enabled, false);
    assert.equal(caps.orchestrator.tier2MinPrimaryFailures, 3);
  });

  it("Deemix caído: available false con reasonCode DEEMIX_DOWN", () => {
    const caps = buildCapabilities({
      ...CAPS_BASE,
      deezerRescue: { enabled: true },
      deezerStatus: { available: false, containerRunning: false, reasonCode: "DEEMIX_DOWN", checkedAt: "2026-12-27T06:00:00.000Z" },
    });
    assert.equal(caps.deezer.available, false);
    assert.equal(caps.deezer.containerRunning, false);
    assert.equal(caps.deezer.reasonCode, "DEEMIX_DOWN");
  });
});
