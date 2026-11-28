// test/server-proxy.test.js
//
// Tests del proxy del lado del servidor (server/lib/runner.js):
// resolución (env gana a config.json), health-check TCP compartido
// con el CLI (src/utils/proxyHealth.js) y el comportamiento de
// realEngine: usa el proxy cuando responde y emite la línea
// correspondiente; si no responde o no hay proxy, sigue sin él y
// también avisa. El _run inyectado sustituye al orchestrator real.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { checkProxyHealth } from "../src/utils/proxyHealth.js";
import {
  realEngine,
  resolveServerProxy,
  buildJobProxyConfig,
} from "../server/lib/runner.js";

const PROXY_OFF_LINE = "Sin proxy: las letras usan lrclib";
const PROXY_ON_LINE = "Proxy activo: las letras usan qqmusic y lrclib";

// Servidor TCP local de juguete: acepta conexiones y las cierra.
// Sirve como "proxy que responde" para el health-check.
async function startTcpServer() {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function freePort() {
  const srv = await startTcpServer();
  const port = srv.port;
  await srv.close();
  return port;
}

describe("resolveServerProxy", () => {
  it("SPOTIFY_PROXY_URL del entorno gana al config.json", () => {
    const resolved = resolveServerProxy({
      env: { SPOTIFY_PROXY_URL: "http://127.0.0.1:20808" },
      repoConfig: {
        spotify: { proxy: { enabled: true, url: "http://127.0.0.1:9999" } },
      },
    });
    assert.deepEqual(resolved, { url: "http://127.0.0.1:20808", source: "env" });
  });

  it("sin env, usa spotify.proxy del config.json si está habilitado", () => {
    const resolved = resolveServerProxy({
      env: {},
      repoConfig: {
        spotify: { proxy: { enabled: true, url: "http://127.0.0.1:20808" } },
      },
    });
    assert.deepEqual(resolved, { url: "http://127.0.0.1:20808", source: "config" });
  });

  it("devuelve null si no hay proxy: deshabilitado, sin url o vacío", () => {
    const cases = [
      { env: {}, repoConfig: { spotify: { proxy: { enabled: false, url: "http://127.0.0.1:20808" } } } },
      { env: {}, repoConfig: { spotify: { proxy: { enabled: true, url: "" } } } },
      { env: {}, repoConfig: { spotify: { proxy: { enabled: true } } } },
      { env: {}, repoConfig: {} },
      { env: { SPOTIFY_PROXY_URL: "   " }, repoConfig: {} },
    ];
    for (const c of cases) {
      assert.equal(resolveServerProxy(c), null, JSON.stringify(c));
    }
  });
});

describe("buildJobProxyConfig", () => {
  it("proxy activo: enabled, url y providers del repo (o qqmusic por defecto)", () => {
    assert.deepEqual(
      buildJobProxyConfig({
        repoConfig: { spotify: { proxy: { providers: ["qqmusic"] } } },
        proxyUrl: "http://127.0.0.1:20808",
        proxyActive: true,
      }),
      { enabled: true, url: "http://127.0.0.1:20808", providers: ["qqmusic"] },
    );
    assert.deepEqual(
      buildJobProxyConfig({ repoConfig: {}, proxyUrl: "http://x:1", proxyActive: true }),
      { enabled: true, url: "http://x:1", providers: ["qqmusic"] },
    );
  });

  it("proxy inactivo: apagado aunque haya url configurada", () => {
    assert.deepEqual(
      buildJobProxyConfig({
        repoConfig: { spotify: { proxy: { providers: ["qqmusic"] } } },
        proxyUrl: "http://127.0.0.1:20808",
        proxyActive: false,
      }),
      { enabled: false, url: "", providers: [] },
    );
    assert.deepEqual(
      buildJobProxyConfig({ repoConfig: {}, proxyUrl: undefined, proxyActive: false }),
      { enabled: false, url: "", providers: [] },
    );
  });
});

describe("checkProxyHealth", () => {
  it("ok:true si algo escucha en el puerto; ok:false si no", async () => {
    const up = await startTcpServer();
    try {
      assert.deepEqual(await checkProxyHealth(up.url), { ok: true });
    } finally {
      await up.close();
    }
    const down = await checkProxyHealth(`http://127.0.0.1:${await freePort()}`);
    assert.equal(down.ok, false);
    assert.ok(typeof down.reason === "string" && down.reason.length > 0);
  });

  it("URL inválida → ok:false sin lanzar", async () => {
    const res = await checkProxyHealth("no-es-una-url");
    assert.equal(res.ok, false);
  });
});

describe("realEngine con proxy", () => {
  it("proxy configurado pero inalcanzable (puerto cerrado): sigue sin proxy y avisa", async () => {
    // [#FASE6] Antes el test borraba SPOTIFY_PROXY_URL y dependía del
    // config.json del repo (proxy a 20808) + que nada escuchara ahí.
    // Eso es doble dependencia del entorno: en Fedora el config.json
    // de Arturo tiene el proxy activado (v2rayN) y v2rayN escucha en
    // 20808, así que el health-check pasaba y el test fallaba; en el
    // sandbox pasaba por la razón contraria (proxy desactivado en el
    // config de la copia). Ahora apunta a un puerto cerrado de verdad
    // (freePort) vía SPOTIFY_PROXY_URL: ni el config del repo ni lo
    // que escuche en 20808 deciden el resultado.
    const deadPort = await freePort();
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-proxy-off-"));
    try {
      const lines = [];
      let seenConfig = null;
      const fakeRun = async (urls, { config }) => {
        seenConfig = config;
        return { exitCode: 0 };
      };
      const prev = process.env.SPOTIFY_PROXY_URL;
      process.env.SPOTIFY_PROXY_URL = `http://127.0.0.1:${deadPort}`;
      try {
        await realEngine({
          url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
          jobDir,
          onProgress: (e) => {
            if (e.type === "line") lines.push(e.text);
          },
          _run: fakeRun,
        });
      } finally {
        if (prev === undefined) delete process.env.SPOTIFY_PROXY_URL;
        else process.env.SPOTIFY_PROXY_URL = prev;
      }
      assert.ok(lines.includes(PROXY_OFF_LINE), `líneas: ${JSON.stringify(lines)}`);
      assert.ok(!lines.some((t) => t.includes("Proxy activo")));
      // La config del job lleva el proxy apagado y el run lo recibió así.
      const written = JSON.parse(fs.readFileSync(path.join(jobDir, "config.json"), "utf8"));
      assert.equal(written.spotify.proxy.enabled, false);
      assert.equal(written.spotify.proxy.url, "");
      assert.equal(seenConfig.get("spotify.proxy.enabled"), false);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
    }
  });

  it("proxy que responde (vía SPOTIFY_PROXY_URL): el job lo usa y avisa", async () => {
    const proxy = await startTcpServer();
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-proxy-on-"));
    try {
      const lines = [];
      let seenConfig = null;
      const fakeRun = async (urls, { config }) => {
        seenConfig = config;
        return { exitCode: 0 };
      };
      const prev = process.env.SPOTIFY_PROXY_URL;
      process.env.SPOTIFY_PROXY_URL = proxy.url;
      try {
        await realEngine({
          url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
          jobDir,
          onProgress: (e) => {
            if (e.type === "line") lines.push(e.text);
          },
          _run: fakeRun,
        });
      } finally {
        if (prev === undefined) delete process.env.SPOTIFY_PROXY_URL;
        else process.env.SPOTIFY_PROXY_URL = prev;
      }
      assert.ok(lines.includes(PROXY_ON_LINE), `líneas: ${JSON.stringify(lines)}`);
      const written = JSON.parse(fs.readFileSync(path.join(jobDir, "config.json"), "utf8"));
      assert.equal(written.spotify.proxy.enabled, true);
      assert.equal(written.spotify.proxy.url, proxy.url);
      assert.deepEqual(written.spotify.proxy.providers, ["qqmusic"]);
      assert.equal(seenConfig.get("spotify.proxy.enabled"), true);
      assert.equal(seenConfig.get("spotify.proxy.url"), proxy.url);
    } finally {
      fs.rmSync(jobDir, { recursive: true, force: true });
      await proxy.close();
    }
  });
});
