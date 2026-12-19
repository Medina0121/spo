// [#MEJORAS-10+11+12] Seguridad del servidor, hechos juntos.
//
// Ítem 10 — trust proxy: `server.trust_proxy` (nº de saltos de
//   confianza, 1 detrás de Funnel) hace que `req.ip` sea la IP real
//   del cliente y el rate-limit de 10 jobs/hora se aplique por
//   cliente, no por proxy. Sin proxy (0), X-Forwarded-For se ignora.
// Ítem 11 — límite de intentos del código: tras N fallos
//   consecutivos desde una IP (default 5), esa IP queda bloqueada
//   (429 con Retry-After); un acierto limpia el contador.
// Ítem 12 — no arrancar expuesto sin código: con
//   `server.require_access_code` (o SPO_REQUIRE_ACCESS_CODE=1) y sin
//   código configurado, el servidor se niega a arrancar. Sin esa
//   marca, arranca igual (uso local en Termux) pero con aviso.
//   NUNCA se registra ni se muestra el valor del código en logs
//   ni en tests: aquí el código es "codigo-secreto" de prueba.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { createAuthAttemptLimiter } from "../server/lib/rateLimit.js";
import {
  DEFAULT_AUTH_BLOCK_MS,
  DEFAULT_AUTH_MAX_ATTEMPTS,
  DEFAULT_SERVER_HOST,
  DEFAULT_TRUST_PROXY,
  isLoopbackHost,
  resolveAuthAttempts,
  resolveRequireAccessCode,
  resolveServerHost,
  resolveTrustProxy,
  validateServerSecurity,
} from "../server/lib/serverSecurity.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- stubs para POST /api/jobs (mismo patrón que diagnostico-5-6) ---
const id = (n) => String(n).padStart(22, "A");
const PLAYLIST_ID = "1dBmDDY4ntKwRrP1Cbf07C";
const PLAYLIST = `https://open.spotify.com/playlist/${PLAYLIST_ID}`;
const embedHtml = ({ trackIds = [] } = {}) => {
  const data = JSON.stringify({ props: { pageProps: { state: { data: { entity: { type: "playlist", name: "Cumbia", title: "Cumbia" } } } } } });
  const ids = trackIds.map((t) => `spotify:track:${t}`).join(" ");
  return `<script id="__NEXT_DATA__" type="application/json">${data}</script> "accessToken":"tok-anon-123456" ${ids}`;
};
const preflightOk = async () => ({
  ok: true,
  text: async () => embedHtml({ trackIds: [id(1), id(2)] }),
});
const fakeEngine = async () => ({ exitCode: 0 });

const start = async (options = {}) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-seg-test-"));
  const { app } = createApp({ dataDir, engine: fakeEngine, metadataFetchFn: preflightOk, ...options });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      await new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
};
const postJob = (base, headers = {}) =>
  fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ url: PLAYLIST }),
  });

// --- Ítem 10: trust proxy (unitario: resolvers) ---

describe("ítem 10: trust proxy (resolvers)", () => {
  it("default 0, config y env con precedencia", () => {
    assert.equal(resolveTrustProxy({ repoConfig: {}, env: {} }), DEFAULT_TRUST_PROXY);
    assert.equal(resolveTrustProxy({ repoConfig: {}, env: {} }), 0);
    assert.equal(resolveTrustProxy({ repoConfig: { server: { trust_proxy: 1 } }, env: {} }), 1);
    assert.equal(resolveTrustProxy({ repoConfig: { server: { trust_proxy: 1 } }, env: { SPO_TRUST_PROXY: "2" } }), 2);
    assert.equal(resolveTrustProxy({ repoConfig: { server: { trust_proxy: "basura" } }, env: {} }), 0);
    assert.equal(resolveTrustProxy({ repoConfig: {}, env: { SPO_TRUST_PROXY: "basura" } }), 0);
  });
});

// --- Ítem 10: trust proxy (integración: rate-limit por IP real) ---

describe("ítem 10: trust proxy (rate-limit por IP real)", () => {
  let srv;
  afterEach(async () => { await srv?.close(); srv = null; });

  it("con trust proxy 1, cada X-Forwarded-For tiene su propio cupo de 10", async () => {
    srv = await start({ trustProxy: 1 });
    for (let i = 0; i < 10; i++) {
      assert.equal((await postJob(srv.base, { "X-Forwarded-For": "203.0.113.1" })).status, 201);
    }
    const blocked = await postJob(srv.base, { "X-Forwarded-For": "203.0.113.1" });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("Retry-After"), "3600");
    // Otra IP detrás del mismo proxy tiene su cupo intacto.
    assert.equal((await postJob(srv.base, { "X-Forwarded-For": "198.51.100.2" })).status, 201);
  });

  it("sin trust proxy, X-Forwarded-For se ignora: todo cuenta contra la IP del socket", async () => {
    srv = await start({ trustProxy: 0 });
    for (let i = 0; i < 10; i++) {
      // IPs distintas en el header, misma conexión real (127.0.0.1).
      assert.equal((await postJob(srv.base, { "X-Forwarded-For": `203.0.113.${i + 1}` })).status, 201);
    }
    const blocked = await postJob(srv.base, { "X-Forwarded-For": "198.51.100.99" });
    assert.equal(blocked.status, 429);
  });
});

// --- Ítem 11: límite de intentos (unitario) ---

describe("ítem 11: límite de intentos del código (unitario)", () => {
  it("bloquea tras N fallos seguidos y se libera al pasar el tiempo", async () => {
    const limiter = createAuthAttemptLimiter({ maxFailures: 3, blockMs: 60 });
    assert.equal(limiter.isBlocked("1.2.3.4"), null);
    // Los N fallos aún responden 401 (blocked: false); el bloqueo
    // aplica desde el intento siguiente.
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    const blocked = limiter.isBlocked("1.2.3.4");
    assert.equal(blocked.retryAfterSec, 1);
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: true, retryAfterSec: 1 });
    // Otra IP no está bloqueada.
    assert.equal(limiter.isBlocked("5.6.7.8"), null);
    await sleep(80);
    assert.equal(limiter.isBlocked("1.2.3.4"), null);
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
  });

  it("un acierto limpia el contador de fallos", () => {
    const limiter = createAuthAttemptLimiter({ maxFailures: 3, blockMs: 60000 });
    limiter.recordFailure("1.2.3.4");
    limiter.recordFailure("1.2.3.4");
    limiter.recordSuccess("1.2.3.4");
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    assert.deepEqual(limiter.recordFailure("1.2.3.4"), { blocked: false });
    assert.equal(limiter.isBlocked("1.2.3.4").retryAfterSec, 60);
  });
});

// --- Ítem 11: límite de intentos (integración: 401 → 429) ---

describe("ítem 11: límite de intentos del código (API)", () => {
  let srv;
  afterEach(async () => { await srv?.close(); srv = null; });

  it("tras N 401 seguidos responde 429, y el acierto tras el bloqueo vuelve a pasar", async () => {
    srv = await start({ accessCode: "codigo-secreto", authMaxAttempts: 3, authBlockMs: 150 });
    const wrong = { "x-spo-access-code": "malo" };
    // 3 fallos: 401 cada uno; el 4º intento ya encuentra la IP
    // bloqueada: 429.
    for (let i = 0; i < 3; i++) {
      assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: wrong })).status, 401);
    }
    const blocked = await fetch(`${srv.base}/api/jobs`, { headers: wrong });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers.get("Retry-After"));
    assert.equal((await blocked.json()).retryAfterSec, 1);
    // Ni con el código correcto pasa mientras está bloqueada.
    const goodWhileBlocked = await fetch(`${srv.base}/api/jobs`, { headers: { "x-spo-access-code": "codigo-secreto" } });
    assert.equal(goodWhileBlocked.status, 429);
    await sleep(200);
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: { "x-spo-access-code": "codigo-secreto" } })).status, 200);
  });

  it("un acierto entre fallos resetea el contador: no se bloquea a quien se equivoca y acierta", async () => {
    srv = await start({ accessCode: "codigo-secreto", authMaxAttempts: 3, authBlockMs: 60000 });
    const wrong = { "x-spo-access-code": "malo" };
    const good = { "x-spo-access-code": "codigo-secreto" };
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: good })).status, 200);
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${srv.base}/api/jobs`, { headers: wrong })).status, 401);
  });
});

// --- Ítem 12: no arrancar expuesto sin código ---

describe("ítem 12: no arrancar expuesto sin código (resolvers y validación)", () => {
  it("defaults: host 0.0.0.0, sin exigir código", () => {
    assert.equal(resolveServerHost({ repoConfig: {}, env: {} }), DEFAULT_SERVER_HOST);
    assert.equal(resolveServerHost({ repoConfig: {}, env: {} }), "0.0.0.0");
    assert.equal(resolveRequireAccessCode({ repoConfig: {}, env: {} }), false);
    assert.deepEqual(resolveAuthAttempts({ repoConfig: {}, env: {} }), {
      maxAttempts: DEFAULT_AUTH_MAX_ATTEMPTS,
      blockMs: DEFAULT_AUTH_BLOCK_MS,
    });
  });

  it("config y env con precedencia del env", () => {
    assert.equal(resolveServerHost({ repoConfig: { server: { host: "127.0.0.1" } }, env: {} }), "127.0.0.1");
    assert.equal(resolveServerHost({ repoConfig: { server: { host: "127.0.0.1" } }, env: { SPO_HOST: "0.0.0.0" } }), "0.0.0.0");
    assert.equal(resolveRequireAccessCode({ repoConfig: { server: { require_access_code: true } }, env: {} }), true);
    assert.equal(resolveRequireAccessCode({ repoConfig: { server: { require_access_code: true } }, env: { SPO_REQUIRE_ACCESS_CODE: "0" } }), false);
    assert.deepEqual(
      resolveAuthAttempts({ repoConfig: { server: { access_code_max_attempts: 3, access_code_block_ms: 60000 } }, env: {} }),
      { maxAttempts: 3, blockMs: 60000 },
    );
    assert.deepEqual(
      resolveAuthAttempts({ repoConfig: {}, env: { SPO_ACCESS_CODE_MAX_ATTEMPTS: "2", SPO_ACCESS_CODE_BLOCK_MS: "5000" } }),
      { maxAttempts: 2, blockMs: 5000 },
    );
  });

  it("isLoopbackHost distingue localhost de red", () => {
    assert.equal(isLoopbackHost("127.0.0.1"), true);
    assert.equal(isLoopbackHost("::1"), true);
    assert.equal(isLoopbackHost("localhost"), true);
    assert.equal(isLoopbackHost("0.0.0.0"), false);
    assert.equal(isLoopbackHost("192.168.1.5"), false);
  });

  it("exigir código sin código configurado lanza; con código pasa", () => {
    assert.throws(
      () => validateServerSecurity({ host: "0.0.0.0", accessCode: "", requireAccessCode: true }),
      /no hay código de acceso configurado/,
    );
    assert.doesNotThrow(
      () => validateServerSecurity({ host: "0.0.0.0", accessCode: "codigo-secreto", requireAccessCode: true }),
    );
  });

  it("sin exigir código, arranca con aviso (nunca con el valor del código)", () => {
    const { warnings } = validateServerSecurity({ host: "127.0.0.1", accessCode: "", requireAccessCode: false });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /sin código de acceso/);
    assert.match(warnings[0], /solo es accesible desde este equipo/);
    assert.doesNotMatch(warnings.join(" "), /codigo-secreto/);
    const exposed = validateServerSecurity({ host: "0.0.0.0", accessCode: "", requireAccessCode: false });
    assert.match(exposed.warnings[0], /abierta a quien alcance este equipo/);
    assert.equal(validateServerSecurity({ host: "0.0.0.0", accessCode: "codigo-secreto", requireAccessCode: false }).warnings.length, 0);
  });
});

describe("ítem 12: no arrancar expuesto sin código (app)", () => {
  let srv;
  afterEach(async () => { await srv?.close(); srv = null; });

  it("createApp con requireAccessCode y sin código lanza", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-seg-test-"));
    assert.throws(
      () => createApp({ dataDir, engine: fakeEngine, requireAccessCode: true }),
      /no hay código de acceso configurado/,
    );
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it("sin código, uso local en localhost sigue funcionando", async () => {
    srv = await start({});
    assert.equal((await fetch(`${srv.base}/api/jobs`)).status, 200);
  });
});
