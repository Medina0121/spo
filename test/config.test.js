// test/config.test.js
//
// Tests de Fase 6: la suite de Config que pedía la auditoría
// (validación, config corrupta, defaults, ejemplo). La cobertura de
// JSON corrupto, claves desconocidas y rangos ya vive en
// test/robustez-fase4.test.js y la denylist de yt_dlp_args en
// test/refactor-fase5.test.js; aquí va lo que faltaba: el ejemplo
// válido, los defaults y el archivo ausente.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-config-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      ...overrides,
    }),
  );
  return configPath;
}

describe("Config: ejemplo y defaults", () => {
  it("config.example.json es válido y sin warnings", () => {
    const config = new Config({ configPath: path.join(REPO_ROOT, "config.example.json") });
    assert.deepEqual(config.getWarnings(), []);
    assert.equal(config.get("spotify.force_ipv4"), true);
    assert.equal(config.get("spotify.yt_dlp_args"), "");
  });

  it("sin valores explícitos, los defaults mandan", () => {
    const config = new Config({ configPath: tempConfig() });
    assert.equal(config.get("spotify.force_ipv4"), true);
    assert.equal(config.get("spotify.yt_dlp_args"), "");
    assert.equal(config.get("spotify.use_spotdl_download"), false);
    assert.equal(config.get("logging.level"), "info");
  });

  it("get() con fallback para claves ausentes", () => {
    const config = new Config({ configPath: tempConfig() });
    assert.equal(config.get("no.existe", "fallback"), "fallback");
    assert.equal(config.get("spotify.no_existe"), undefined);
  });

  it("archivo ausente: AppError CONFIG_NOT_FOUND, no defaults silenciosos", () => {
    const missing = path.join(os.tmpdir(), "spo-config-no-existe.json");
    assert.throws(
      () => new Config({ configPath: missing }),
      (err) => err.code === "CONFIG_NOT_FOUND",
    );
  });

  it("override por entorno: SPOTIFY_CLIENT_ID", () => {
    const config = new Config({
      configPath: tempConfig(),
      env: { SPOTIFY_CLIENT_ID: "id-de-prueba-123" },
    });
    assert.equal(config.get("spotify.client_id"), "id-de-prueba-123");
  });
});

describe("Config: detección de carpeta de música (fase pública)", () => {
  // config.json tal cual, sin paths explícitos: la detección decide.
  function tempConfigRaw(content) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-config-"));
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(configPath, JSON.stringify(content));
    return configPath;
  }

  function detectDeps(home) {
    return {
      homedir: home,
      platform: "linux",
      env: {},
      existsSync: fs.existsSync,
      readFileSync: fs.readFileSync,
    };
  }

  it("sin paths explícitos, detecta ~/Música y cuelga Spotify y logs ahí", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
    fs.mkdirSync(path.join(home, "Música"), { recursive: true });
    const config = new Config({
      configPath: tempConfigRaw({}),
      detectDeps: detectDeps(home),
    });
    assert.equal(config.get("paths.music"), path.join(home, "Música", "Spotify"));
    assert.equal(config.get("paths.log"), path.join(home, "Música", "Spotify", "logs"));
    assert.equal(fs.existsSync(path.join(home, "Música", "Spotify", "logs")), true);
  });

  it("sin paths explícitos y sin carpeta detectada: default ~/Music/Spotify", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
    const config = new Config({
      configPath: tempConfigRaw({}),
      detectDeps: detectDeps(home),
    });
    assert.equal(config.get("paths.music"), path.join(home, "Music", "Spotify"));
    assert.equal(config.get("paths.log"), path.join(home, "Music", "Spotify", "logs"));
  });

  it("paths explícitos mandan sobre la detección", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
    fs.mkdirSync(path.join(home, "Música"), { recursive: true });
    const custom = path.join(home, "mi-musica");
    const config = new Config({
      configPath: tempConfigRaw({
        paths: { music: custom, log: path.join(custom, "mis-logs") },
      }),
      detectDeps: detectDeps(home),
    });
    assert.equal(config.get("paths.music"), custom);
    assert.equal(config.get("paths.log"), path.join(custom, "mis-logs"));
  });

  it("valores del ejemplo se tratan como no puestos (bug 2026-11-28)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
    fs.mkdirSync(path.join(home, "Música"), { recursive: true });
    const config = new Config({
      configPath: tempConfigRaw({
        paths: { music: "~/Music/Spotify", log: "~/Music/Spotify/logs" },
      }),
      detectDeps: detectDeps(home),
    });
    assert.equal(config.get("paths.music"), path.join(home, "Música", "Spotify"));
    assert.equal(config.get("paths.log"), path.join(home, "Música", "Spotify", "logs"));
    // El bug: el log del ejemplo recreaba ~/Music solo para los logs.
    assert.equal(fs.existsSync(path.join(home, "Music")), false);
  });

  it("log del ejemplo sigue a una música explícita distinta", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-home-"));
    const custom = path.join(home, "mi-musica");
    const config = new Config({
      configPath: tempConfigRaw({
        paths: { music: custom, log: "~/Music/Spotify/logs" },
      }),
      detectDeps: detectDeps(home),
    });
    assert.equal(config.get("paths.music"), custom);
    assert.equal(config.get("paths.log"), path.join(custom, "logs"));
    assert.equal(fs.existsSync(path.join(home, "Music")), false);
  });
});
