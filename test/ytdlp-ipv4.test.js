// test/ytdlp-ipv4.test.js
//
// Tests del fix IPv4: --force-ipv4 en las 3 llamadas a yt-dlp
// (búsqueda, descarga, probeUrl). En redes con IPv6 roto (Infinitum)
// yt-dlp se cuelga ~60 s en "Downloading web client config" y la
// búsqueda falla con 0 candidatos; con --force-ipv4 responde al instante.
//
// La descarga ya llevaba el flag hardcodeado; ahora es configurable con
// spotify.force_ipv4 (default true) y la búsqueda y probeUrl también lo
// llevan. probeUrl además llamaba a Process.run estático, que no existe:
// lanzaba TypeError siempre y el scoring previo de urlFallbackPhase
// nunca sondeaba nada (fail-open silencioso).
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YtDlpFallback, {
  ipv4Args,
  buildSearchArgs,
  buildProbeArgs,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import { Config } from "../src/config.js";

const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

// Config stub mínima: solo lo que tocan los métodos probados.
// cookies_cache_ttl_ms: 0 -> #ensureCookiesFile devuelve null sin
// intentar extraer cookies del navegador.
const stubConfig = (forceIpv4) => ({
  get: (key, fallback) => {
    const map = {
      "spotify.force_ipv4": forceIpv4,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
    };
    return key in map ? map[key] : fallback;
  },
});

describe("ipv4Args", () => {
  it("true -> [--force-ipv4]", () => {
    assert.deepEqual(ipv4Args(true), ["--force-ipv4"]);
  });
  it("sin argumento -> [--force-ipv4] (default activado)", () => {
    assert.deepEqual(ipv4Args(), ["--force-ipv4"]);
  });
  it('acepta "true" y 1 como activado', () => {
    assert.deepEqual(ipv4Args("true"), ["--force-ipv4"]);
    assert.deepEqual(ipv4Args(1), ["--force-ipv4"]);
  });
  it('false, "false", 0 y "0" -> [] (desactivado)', () => {
    assert.deepEqual(ipv4Args(false), []);
    assert.deepEqual(ipv4Args("false"), []);
    assert.deepEqual(ipv4Args(0), []);
    assert.deepEqual(ipv4Args("0"), []);
  });
});

describe("buildSearchArgs", () => {
  it("lleva --force-ipv4 por defecto, antes del ytsearch", () => {
    const args = buildSearchArgs("Bad Bunny - Tití Me Preguntó", 5);
    assert.equal(args[0], "--force-ipv4");
    assert.ok(args.includes("--flat-playlist"));
    assert.ok(args.includes("ytsearch5:Bad Bunny - Tití Me Preguntó"));
  });
  it("sin --force-ipv4 cuando forceIpv4 es false", () => {
    const args = buildSearchArgs("x", 5, { forceIpv4: false });
    assert.ok(!args.includes("--force-ipv4"));
    assert.ok(args.includes("ytsearch5:x"));
  });
  it("añade --cookies al final cuando hay cookiesPath", () => {
    const args = buildSearchArgs("x", 5, {
      cookiesPath: "/tmp/cookies.txt",
    });
    assert.deepEqual(args.slice(-2), ["--cookies", "/tmp/cookies.txt"]);
  });
});

describe("buildProbeArgs", () => {
  const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  it("lleva --force-ipv4 por defecto y la URL al final", () => {
    const args = buildProbeArgs(url);
    assert.equal(args[0], "--force-ipv4");
    assert.ok(args.includes("--dump-json"));
    assert.ok(args.includes("--no-download"));
    assert.equal(args[args.length - 1], url);
  });
  it("sin --force-ipv4 cuando forceIpv4 es false", () => {
    const args = buildProbeArgs(url, { forceIpv4: false });
    assert.ok(!args.includes("--force-ipv4"));
    assert.equal(args[args.length - 1], url);
  });
  it("pone --cookies antes de la URL", () => {
    const args = buildProbeArgs(url, { cookiesPath: "/tmp/cookies.txt" });
    assert.ok(args.includes("--cookies"));
    assert.ok(args.indexOf("--cookies") < args.indexOf(url));
  });
});

describe("probeUrl", () => {
  let origRun = null;
  let calls = [];
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
    calls = [];
  });

  const stubRun = (stdout) => {
    origRun = Process.prototype.run;
    Process.prototype.run = async function (opts) {
      calls.push(opts);
      return { code: 0, stdout, stderr: "" };
    };
  };

  it("ejecuta yt-dlp (instancia) y devuelve la info parseada", async () => {
    stubRun(
      JSON.stringify({
        id: "abc123",
        title: "Go Pato",
        duration: 275,
        uploader: "Natanael Cano",
        abr: 128,
        acodec: "opus",
      }),
    );
    const fb = new YtDlpFallback({
      config: stubConfig(true),
      logger: silentLogger,
      pythonExecutable: "python3",
    });
    const info = await fb.probeUrl(
      "https://www.youtube.com/watch?v=abc123",
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].timeoutMs, 60_000);
    assert.deepEqual(info, {
      sabrOnly: false,
      id: "abc123",
      title: "Go Pato",
      duration: 275,
      uploader: "Natanael Cano",
      channel_id: null,
      abr: 128,
      acodec: "opus",
      ext: null,
      album: null,
      artist: null,
      description: null,
    });
  });

  it("sin stdout -> null (no lanza)", async () => {
    stubRun("");
    const fb = new YtDlpFallback({
      config: stubConfig(true),
      logger: silentLogger,
      pythonExecutable: "python3",
    });
    assert.equal(
      await fb.probeUrl("https://www.youtube.com/watch?v=abc123"),
      null,
    );
  });

  it("stdout no-JSON -> null (no lanza)", async () => {
    stubRun("no es json");
    const fb = new YtDlpFallback({
      config: stubConfig(true),
      logger: silentLogger,
      pythonExecutable: "python3",
    });
    assert.equal(
      await fb.probeUrl("https://www.youtube.com/watch?v=abc123"),
      null,
    );
  });
});

describe("Config force_ipv4", () => {
  const withConfig = (spotify) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-ipv4-"));
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        spotify,
        paths: {
          music: path.join(dir, "music"),
          log: path.join(dir, "logs"),
        },
      }),
    );
    try {
      return new Config({ configPath, env: {} }).get("spotify.force_ipv4");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("default true cuando no está en config.json", () => {
    assert.equal(withConfig({}), true);
  });
  it('"false" y false -> false', () => {
    assert.equal(withConfig({ force_ipv4: "false" }), false);
    assert.equal(withConfig({ force_ipv4: false }), false);
  });
  it('"true", true y 1 -> true', () => {
    assert.equal(withConfig({ force_ipv4: "true" }), true);
    assert.equal(withConfig({ force_ipv4: true }), true);
    assert.equal(withConfig({ force_ipv4: 1 }), true);
  });
});
