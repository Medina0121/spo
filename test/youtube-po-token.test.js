import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YtDlpFallback, {
  buildProbeArgs,
  buildSearchArgs,
  buildYtDlpCommand,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import { Config } from "../src/config.js";
import {
  createYoutubePoTokenProvider,
  detectPoTokenPlugin,
  detectPoTokenPluginArchive,
  normalizePoTokenConfig,
  poTokenExtractorArgs,
} from "../src/utils/youtubePoToken.js";
import { createYoutubeBotCheckCircuit } from "../src/utils/youtubeBotCheck.js";
import { buildCapabilities } from "../server/lib/apiV2.js";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const configStub = {
  get: (key, fallback) =>
    ({
      "youtube.po_token": { provider: "auto", url: "http://127.0.0.1:4416" },
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      "spotify.yt_dlp_executable": "",
      spotify: { yt_dlp_args: "", force_ipv4: true, format: "opus" },
    })[key] ?? fallback,
};

describe("youtube PO token local", () => {
  let origRun = null;
  afterEach(() => {
    if (origRun) Process.prototype.run = origRun;
    origRun = null;
  });

  it("solo acepta loopback y forma corta provider URL", () => {
    assert.equal(normalizePoTokenConfig({ provider: "http://localhost:4416/" }).validUrl, true);
    assert.equal(normalizePoTokenConfig({ url: "http://192.168.1.2:4416" }).validUrl, false);
    assert.equal(normalizePoTokenConfig({ url: "https://127.0.0.1:4416" }).validUrl, false);
    assert.deepEqual(poTokenExtractorArgs({ available: true, url: "http://127.0.0.1:4416" }), [
      "--extractor-args",
      "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
    ]);
  });

  it("health /ping + plugin, caché y degradación sin plugin", async () => {
    let fetches = 0;
    const provider = createYoutubePoTokenProvider({
      config: { provider: "auto", url: "http://127.0.0.1:4416", cache_ttl_ms: 30000 },
      fetchFn: async (url) => {
        fetches++;
        assert.equal(url, "http://127.0.0.1:4416/ping");
        return { ok: true, json: async () => ({ version: "2.0.2" }) };
      },
      pluginFn: async () => ({ available: true, version: "2.0.2", ytDlpVersion: "2026.12.12" }),
    });
    const first = await provider.status();
    const second = await provider.status();
    assert.equal(first.available, true);
    assert.equal(second.available, true);
    assert.equal(fetches, 1);
    assert.match(first.extractorArgs[1], /youtubepot-bgutilhttp:base_url=/);

    const noPlugin = createYoutubePoTokenProvider({
      config: { provider: "auto" },
      fetchFn: async () => ({ ok: true, json: async () => ({}) }),
      pluginFn: async () => ({ available: false, reasonCode: "PO_TOKEN_PLUGIN_UNAVAILABLE" }),
    });
    const degraded = await noPlugin.status();
    assert.equal(degraded.available, false);
    assert.deepEqual(degraded.extractorArgs, []);
  });

  it("off no sondea", async () => {
    let fetches = 0;
    const provider = createYoutubePoTokenProvider({
      config: { provider: "off" },
      fetchFn: async () => { fetches++; throw new Error("no"); },
      pluginFn: async () => ({ available: true }),
    });
    assert.equal((await provider.status()).reasonCode, "PO_TOKEN_DISABLED");
    assert.equal(fetches, 0);
  });

  it("circuito se reinicia una vez al aparecer provider disponible", () => {
    const circuit = createYoutubeBotCheckCircuit({ cooldownMs: 1800000 });
    circuit.open("download", "unavailable:http://127.0.0.1:4416:x");
    assert.equal(circuit.assertClosed("download", {
      available: true,
      stateKey: "available:http://127.0.0.1:4416:2.0.2",
    }), null);
    assert.equal(circuit.isOpen(), false);
    circuit.open("download", "available:http://127.0.0.1:4416:2.0.2");
    assert.throws(
      () => circuit.assertClosed("download", {
        available: true,
        stateKey: "available:http://127.0.0.1:4416:2.0.2",
      }),
      /bot/,
    );
  });

  it("args de búsqueda/probe llevan provider sin tocar clientes SABR", () => {
    const po = poTokenExtractorArgs({ available: true, url: "http://127.0.0.1:4416" });
    assert.ok(buildSearchArgs("x", 5, { poTokenArgs: po }).includes(po[1]));
    assert.ok(buildProbeArgs("https://www.youtube.com/watch?v=x", { poTokenArgs: po }).includes(po[1]));
  });

  it("YtDlpFallback expone estado provider para búsqueda/probe/descarga", async () => {
    const provider = createYoutubePoTokenProvider({
      config: { provider: "auto" },
      fetchFn: async () => ({ ok: true, json: async () => ({ version: "2.0.2" }) }),
      pluginFn: async () => ({ available: true, version: "2.0.2" }),
    });
    const fb = new YtDlpFallback({
      config: configStub,
      logger,
      diskCache: { get: () => undefined, set: () => {}, delete: () => {} },
      pythonExecutable: "python3",
      botCheckCircuit: createYoutubeBotCheckCircuit(),
      poTokenProvider: provider,
    });
    const status = await fb.poTokenStatus();
    assert.equal(status.available, true);
    assert.ok(buildSearchArgs("x", 5, { poTokenArgs: status.extractorArgs }).includes(status.extractorArgs[1]));
    assert.ok(buildProbeArgs("https://www.youtube.com/watch?v=x", { poTokenArgs: status.extractorArgs }).includes(status.extractorArgs[1]));
  });

  it("capabilities expone provider/plugin sin token", () => {
    const caps = buildCapabilities({
      maxPlaylistTracks: 300,
      jobTimeoutMs: 1000,
      maxJobMb: 1,
      minFreeDiskMb: 1,
      authConfigured: true,
      multiplePrincipals: false,
      youtubePoToken: {
        provider: "auto", enabled: true, available: true,
        providerHealthy: true, providerVersion: "2.0.2",
        pluginAvailable: true, pluginVersion: "2.0.2",
        ytDlpVersion: "2026.12.12", url: "http://127.0.0.1:4416",
      },
    });
    assert.equal(caps.features.youtubePoTokenLocal, true);
    assert.equal(caps.youtube.poToken.available, true);
    assert.doesNotMatch(JSON.stringify(caps), /poTokenValue|token=/i);
  });


  it("standalone yt-dlp usa binario directo y plugin archive en plugin-dir", () => {
    assert.deepEqual(
      buildYtDlpCommand({ pythonExecutable: "python3", args: ["--version"] }),
      { command: "python3", args: ["-m", "yt_dlp", "--version"] },
    );
    assert.deepEqual(
      buildYtDlpCommand({
        pythonExecutable: "python3",
        ytDlpExecutable: "/usr/local/bin/yt-dlp",
        args: ["--version"],
      }),
      { command: "/usr/local/bin/yt-dlp", args: ["--version"] },
    );
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "spo-pot-plugin-"));
    try {
      const pluginDir = path.join(home, ".config", "yt-dlp", "plugins");
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, "bgutil-ytdlp-pot-provider-2.0.2.whl"), "wheel");
      assert.deepEqual(
        detectPoTokenPluginArchive({ homeDir: home, ytDlpExecutable: "/usr/local/bin/yt-dlp" }),
        { available: true, version: "2.0.2", pluginDir },
      );
      const detected = detectPoTokenPlugin({
        ytDlpExecutable: "/usr/local/bin/yt-dlp",
        homeDir: home,
        forceRefresh: true,
        spawnSyncFn: () => ({ status: 0, stdout: "2026.12.12\n" }),
      });
      assert.equal(detected.available, true);
      assert.equal(detected.version, "2.0.2");
      assert.equal(detected.ytDlpVersion, "2026.12.12");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("config rechaza URL no loopback", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-pot-config-"));
    try {
      const file = path.join(dir, "config.json");
      fs.writeFileSync(file, JSON.stringify({
        paths: { music: dir, log: path.join(dir, "logs") },
        youtube: { po_token: { provider: "auto", url: "http://example.com:4416" } },
      }));
      assert.throws(() => new Config({ configPath: file, env: {} }), /loopback/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("instalador Debian fija versión, loopback, systemd y plugin mismo Python", () => {
    const script = fs.readFileSync(
      new URL("../scripts/install-po-token-debian.sh", import.meta.url),
      "utf8",
    );
    assert.match(script, /VERSION="2\.0\.2"/);
    assert.match(script, /--host 127\.0\.0\.1 --port/);
    assert.match(script, /bgutil-ytdlp-pot-provider==\$VERSION/);
    assert.match(script, /systemctl enable --now bgutil-pot-provider/);
    assert.match(script, /ffmpeg/);
    assert.match(script, /MainPID viejo=/);
    assert.match(script, /\/api\/capabilities/);
    assert.match(script, /PO token no activo/);
    assert.match(script, /git -c "safe\.directory=\$INSTALL_DIR"/);
    assert.doesNotMatch(script, /git config --global[^\n]*safe\.directory/);
    assert.doesNotMatch(script, /REMOTE="\$\(git -C/);
    assert.match(script, /Provider \$VERSION ya instalado y compilado; se omite clone\/fetch\/npm ci/);
    assert.match(script, /Plugin Python \$VERSION ya instalado; se omite pip/);
    assert.ok(
      script.indexOf('chown -R "$PROVIDER_USER:$PROVIDER_USER" "$INSTALL_DIR"')
        < script.indexOf('REMOTE="$(provider_git remote get-url origin)"'),
    );
    assert.doesNotMatch(script, /--cookies|cookies-from-browser/);
    // Caso Debian real: yt_dlp en ~/.local del usuario del servicio.
    // Validar como root daba "No module named yt_dlp" y moría antes
    // de reiniciar spo; todo candidato se prueba como SPO_USER.
    assert.match(script, /run_as_spo\(\)/);
    assert.match(script, /sudo -u "\$SPO_USER" env/);
    assert.match(script, /validate_python_candidate/);
    assert.match(script, /shebang de/);
    assert.match(script, /\.local\/pipx\/venvs\/yt-dlp/);
    assert.match(script, /\.local\/bin\/\$name/);
    assert.match(script, /ExecStart\/proceso spo/);
    assert.match(script, /config\.spotify\.python_executable = process\.env\.DETECTED_PYTHON/);
    assert.match(script, /--user --upgrade --break-system-packages/);
    assert.match(script, /yt-dlp\/plugins/);
    assert.match(script, /bgutil-ytdlp-pot-provider-\$VERSION\.whl/);
    assert.match(script, /config\.spotify\.yt_dlp_executable = process\.env\.STANDALONE_YTDLP/);
    assert.doesNotMatch(script, /pasa --python con el Python real/);
    assert.doesNotMatch(script, /curl -fsS[^\n]*\/ping/);
    assert.match(script, /curl -fs --max-time 2[^\n]*2>\/dev\/null/);
    assert.ok(
      script.indexOf("Reinicio SIEMPRE") > script.indexOf("PLUGIN_ERROR="),
    );
  });

  it("instalador parsea capabilities JSON real sin extensión y por stdin", () => {
    const script = fs.readFileSync(
      new URL("../scripts/install-po-token-debian.sh", import.meta.url),
      "utf8",
    );
    const fn = script.match(
      /# BEGIN check_capabilities_po\n([\s\S]*?)\n# END check_capabilities_po/,
    )?.[1];
    assert.ok(fn, "falta check_capabilities_po en el instalador");
    assert.doesNotMatch(fn, /require\(process\.argv|eval\(/);
    // Recorte del JSON real del Debian (25 dic): PO activo, circuito cerrado.
    const caps = JSON.stringify({
      apiVersion: 2,
      features: { youtubePoTokenLocal: true },
      youtube: {
        poToken: {
          provider: "auto", enabled: true, available: true,
          providerHealthy: true, providerVersion: "2.0.2",
          pluginAvailable: true, pluginVersion: "2.0.2",
          ytDlpVersion: "2026.12.12", url: "http://127.0.0.1:4416",
          reasonCode: null,
        },
        botCheck: { circuitOpen: false, retryAfterSec: 0, retryAt: null },
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-caps-"));
    try {
      // mktemp sin .json: el bug era require() ejecutándolo como JS.
      const file = path.join(dir, "tmp.AMjilfqRgb");
      fs.writeFileSync(file, caps);
      const fromFile = spawnSync(
        "bash", ["-c", `${fn}\ncheck_capabilities_po "$1"`, "bash", file],
        { encoding: "utf8" },
      );
      assert.equal(fromFile.status, 0, fromFile.stderr);
      assert.match(fromFile.stdout, /capabilities OK: PO token activo provider 2\.0\.2 \/ plugin 2\.0\.2/);
      const fromStdin = spawnSync(
        "bash", ["-c", `${fn}\ncheck_capabilities_po -`],
        { input: caps, encoding: "utf8" },
      );
      assert.equal(fromStdin.status, 0, fromStdin.stderr);
      assert.match(fromStdin.stdout, /capabilities OK/);
      const broken = spawnSync(
        "bash", ["-c", `${fn}\ncheck_capabilities_po -`],
        { input: "{no-json", encoding: "utf8" },
      );
      assert.equal(broken.status, 1);
      assert.match(broken.stderr, /no se pudo leer JSON/);
      assert.doesNotMatch(broken.stderr, /SyntaxError|at wrapSafe/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
