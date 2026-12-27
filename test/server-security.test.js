// test/server-security.test.js
//
// Tests de seguridad de la API web (server/): rate-limit de creación
// de jobs, tope de SSE, allowlist estricta de URLs de Spotify,
// validación del job id, headers de seguridad, errores sin stack
// trace, traversal en /files y nombres saneados en el ZIP.
// También cubre, de punta a punta, que las líneas y pistas que salen
// por SSE llegan sin emojis (server/lib/sanitize.js).

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import { parseAllowedSpotifyUrl } from "../server/lib/spotifyAllowlist.js";

const PLAYLIST = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
const TRACK = "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC";
const UNKNOWN_UUID = "11111111-1111-1111-1111-111111111111";

// Fake engine rápido: emite líneas CON emojis (como el motor real)
// y una pista con emojis en título/artista, y escribe 1 audio + .lrc.
function fakeEngine() {
  return async ({ jobDir, onProgress }) => {
    onProgress?.({ type: "line", text: "🔎 Buscando en YouTube...", level: "info" });
    onProgress?.({
      type: "track",
      track: {
        title: "🔥 Test Title",
        artists: ["Test 🎤 Artist"],
        status: "ok",
        source: "official",
        lyrics: true,
        file: "Test Artist - Test Title.opus",
        reason: null,
      },
    });
    onProgress?.({ type: "line", text: "  ✔ Encontrada y descargada", level: "info" });
    fs.writeFileSync(path.join(jobDir, "Test Artist - Test Title.opus"), "fake-opus-bytes");
    fs.writeFileSync(path.join(jobDir, "Test Artist - Test Title.lrc"), "[00:01.00] la la\n");
    fs.writeFileSync(
      path.join(jobDir, "last-run.json"),
      JSON.stringify({
        lyricsByFile: { "Test Artist - Test Title.opus": "lrclib" },
        perJob: [{ metadataTracks: [{ name: "Test Title", artists: ["Test Artist"] }] }],
      }),
    );
    return { exitCode: 0 };
  };
}

async function startTestServer(engine) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sec-test-"));
  // [#MEJORAS-13] Disco falso de 100 GB: el tmpfs del sandbox (/tmp, 512 MB)
  // no da para el piso de 100 pistas (500 MB estimados) y el camino A
  // rechazaría todos los POST. En producción la medición es real.
  const { app, jobStore, runner } = createApp({ dataDir, engine, statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dataDir,
    jobStore,
    runner,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function postJob(base, url, extra = {}) {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
    ...extra,
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* cuerpo no-JSON (no debería pasar) */
  }
  return { res, body, text };
}

async function waitForStatus(base, id, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetch(`${base}/api/jobs/${id}`);
    const job = await res.json();
    if (job.status === status) return job;
    if (Date.now() > deadline) {
      throw new Error(`job ${id} no llegó a ${status} (último: ${job.status})`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("rate-limit de POST /api/jobs", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("10 creaciones/hora por IP pasan; la 11ª → 429 con Retry-After", async () => {
    for (let i = 0; i < 10; i++) {
      const { res } = await postJob(srv.base, PLAYLIST);
      assert.equal(res.status, 201, `creación ${i + 1} debería ser 201`);
    }
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 429);
    assert.ok(res.headers.get("retry-after"), "falta header Retry-After");
    assert.ok(Number(res.headers.get("retry-after")) > 0);
    assert.equal(body.retryAfterSec, Number(res.headers.get("retry-after")));
    assert.match(body.error, /Demasiados jobs/);

    // Drenar la cola antes de cerrar para no borrar el dataDir con
    // el engine a mitad de escritura.
    const deadline = Date.now() + 10000;
    for (;;) {
      const list = await (await fetch(`${srv.base}/api/jobs`)).json();
      if (list.every((j) => j.status === "done" || j.status === "failed" || j.status === "error")) break;
      if (Date.now() > deadline) throw new Error("la cola no drenó a tiempo");
      await new Promise((r) => setTimeout(r, 100));
    }
  });
});

describe("allowlist de URLs de Spotify", () => {
  it("parseAllowedSpotifyUrl: hosts y paths permitidos, resto fuera", () => {
    assert.equal(
      parseAllowedSpotifyUrl("https://www.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").canonical,
      PLAYLIST,
    );
    assert.equal(
      parseAllowedSpotifyUrl("https://spotify.com/track/4uLU6hMCjMI75M1A2tKUQC").canonical,
      TRACK,
    );
    assert.equal(
      parseAllowedSpotifyUrl(`${TRACK}?si=abc123`).canonical,
      TRACK,
    );
    assert.equal(
      parseAllowedSpotifyUrl("https://open.spotify.com/album/1A2GTWbDk8y0FZt5X0Zx1w").type,
      "album",
    );
    for (const bad of [
      "https://open.spotify.com.evil.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
      "https://open.spotify.com.evil.com/track/4uLU6hMCjMI75M1A2tKUQC",
      "https://www.youtube.com/watch?v=abc12345678",
      "https://open.spotify.com/playlist/abc-123!",
      "https://open.spotify.com/playlist/short",
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M/extra",
      "https://open.spotify.com/episode/abc123456789",
      "https://open.spotify.com/track/",
      "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
      "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
      "no-es-una-url",
      "",
    ]) {
      assert.throws(() => parseAllowedSpotifyUrl(bad), undefined, `debería rechazar ${bad}`);
    }
  });

  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("POST acepta www.spotify.com y spotify.com; rechaza resto con 400", async () => {
    for (const ok of [
      "https://www.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
      "https://spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
    ]) {
      const { res } = await postJob(srv.base, ok);
      assert.equal(res.status, 201, ok);
    }
    for (const bad of [
      "https://open.spotify.com.evil.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
      "https://open.spotify.com/playlist/abc-123!",
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M/extra",
      "spotify:track:4uLU6hMCjMI75M1A2tKUQC",
      "https://open.spotify.com/artist/4q3ewBCX7sLwd24euuV69X",
    ]) {
      const { res } = await postJob(srv.base, bad);
      assert.equal(res.status, 400, bad);
    }
  });
});

describe("validación del job id", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("id con formato inválido → 400; UUID desconocido → 404", async () => {
    for (const badId of [
      "no-existe",
      "abc",
      "..%2Fstate.json",
      "%2e%2e%2fstate.json",
      "zzzzzzzz-0000-0000-0000-000000000000",
      "37i9dQZF1DXcBWIGoYBM5M",
    ]) {
      for (const suffix of ["", "/events", "/download", "/files/x.opus"]) {
        const res = await fetch(`${srv.base}/api/jobs/${badId}${suffix}`);
        assert.equal(res.status, 400, `${badId}${suffix} → ${res.status}`);
      }
    }
    for (const suffix of ["", "/events", "/download", "/files/x.opus"]) {
      const res = await fetch(`${srv.base}/api/jobs/${UNKNOWN_UUID}${suffix}`);
      assert.equal(res.status, 404, suffix);
    }
  });
});

describe("headers de seguridad y errores sin stack trace", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it("CSP, nosniff, referrer-policy y X-Frame-Options en API y SPA", async () => {
    for (const p of ["/api/jobs", "/"]) {
      const res = await fetch(`${srv.base}${p}`);
      assert.match(res.headers.get("content-security-policy"), /default-src 'self'/, p);
      assert.match(res.headers.get("content-security-policy"), /script-src 'self'/, p);
      assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/, p);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", p);
      assert.equal(res.headers.get("referrer-policy"), "no-referrer", p);
      assert.equal(res.headers.get("x-frame-options"), "DENY", p);
    }
  });

  it("JSON inválido → 400 y body de jobs >256kb → 413, sin stack trace en el cuerpo", async () => {
    const badJson = await fetch(`${srv.base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{no es json",
    });
    assert.equal(badJson.status, 400);
    const badBody = await badJson.json();
    assert.equal(badBody.error, "JSON inválido.");
    assert.ok(!("stack" in badBody));
    assert.ok(!JSON.stringify(badBody).includes("    at "));

    const big = await fetch(`${srv.base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // API v2: /api/jobs admite 256 KB (manifiesto); el resto de
      // la API sigue en 10 KB. Aquí se supera el de jobs.
      body: JSON.stringify({ url: PLAYLIST, relleno: "x".repeat(300 * 1024) }),
    });
    assert.equal(big.status, 413);
    const bigBody = await big.json();
    assert.match(bigBody.error, /demasiado grande/);
    assert.ok(!("stack" in bigBody));

    const notFound = await fetch(`${srv.base}/api/ruta-que-no-existe`);
    assert.equal(notFound.status, 404);
    const nfBody = await notFound.json();
    assert.ok(!("stack" in nfBody));
    assert.ok(!JSON.stringify(nfBody).includes("    at "));
  });
});

describe("traversal en GET /files/:name", () => {
  let srv;
  beforeEach(async () => {
    srv = await startTestServer(fakeEngine());
  });
  afterEach(async () => {
    await srv.close();
    fs.rmSync(srv.dataDir, { recursive: true, force: true });
  });

  it(".. , %2e%2e, rutas absolutas y state.json directo → 400/404", async () => {
    const { body } = await postJob(srv.base, PLAYLIST);
    await waitForStatus(srv.base, body.id, "done");

    // El archivo bueno sí se sirve (control de que el job terminó bien).
    const ok = await fetch(`${srv.base}/api/jobs/${body.id}/files/Test%20Artist%20-%20Test%20Title.opus`);
    assert.equal(ok.status, 200);

    for (const bad of [
      "state.json",
      "config.json",
      "last-run.json",
      "../state.json",
      "..%2Fstate.json",
      "%2e%2e%2fstate.json",
      "%2E%2E%2Fstate.json",
      "..%2f..%2fstate.json",
      "%2e%2e%5cstate.json",
      "..%5cstate.json",
      "....%2F%2Fstate.json",
      "%2Fetc%2Fpasswd",
      "%2Ftmp%2Fevil.opus",
    ]) {
      const res = await fetch(`${srv.base}/api/jobs/${body.id}/files/${bad}`);
      assert.ok([400, 404].includes(res.status), `${bad} → ${res.status}`);
      const text = await res.text();
      assert.ok(!text.includes("fake-opus-bytes"), `${bad} filtró contenido`);
    }
  });
});

describe("nombres de entradas del ZIP saneados", () => {
  it("un archivo con caracteres de control o backslash entra con nombre limpio", async () => {
    const weirdEngine = async ({ jobDir }) => {
      fs.writeFileSync(path.join(jobDir, "weird\x01name.opus"), "x");
      fs.writeFileSync(path.join(jobDir, "back\\slash.opus"), "x");
      fs.writeFileSync(
        path.join(jobDir, "last-run.json"),
        JSON.stringify({ perJob: [], lyricsByFile: {} }),
      );
      return { exitCode: 0 };
    };
    const srv = await startTestServer(weirdEngine);
    try {
      const { body } = await postJob(srv.base, PLAYLIST);
      await waitForStatus(srv.base, body.id, "done");
      const res = await fetch(`${srv.base}/api/jobs/${body.id}/download`);
      assert.equal(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(0, 2).toString(), "PK");
      assert.ok(!buf.includes("weird\x01name"), "el ZIP lleva el nombre con control char");
      assert.ok(!buf.includes("back\\slash"), "el ZIP lleva el nombre con backslash");
      assert.ok(buf.includes("weirdname.opus"), "falta el nombre saneado weirdname.opus");
      assert.ok(buf.includes("back_slash.opus"), "falta el nombre saneado back_slash.opus");
    } finally {
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
    }
  });
});

describe("tope de conexiones SSE simultáneas", () => {
  it("5 conexiones por IP pasan; la 6ª → 429", async () => {
    let releaseSlow;
    const slowEngine = async (args) => {
      await new Promise((r) => {
        releaseSlow = r;
      });
      return fakeEngine()(args);
    };
    const srv = await startTestServer(slowEngine);
    try {
      const { body } = await postJob(srv.base, PLAYLIST);
      await new Promise((r) => setTimeout(r, 100)); // el job ya corre

      const streams = [];
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${srv.base}/api/jobs/${body.id}/events`);
        assert.equal(res.status, 200, `SSE ${i + 1} debería ser 200`);
        streams.push(res);
      }
      const sixth = await fetch(`${srv.base}/api/jobs/${body.id}/events`);
      assert.equal(sixth.status, 429);
      assert.equal(sixth.headers.get("retry-after"), "30");
      await sixth.text();

      for (const res of streams) {
        try {
          await res.body.cancel();
        } catch {
          /* ignorar */
        }
      }
      releaseSlow();
      await waitForStatus(srv.base, body.id, "done");
    } finally {
      releaseSlow?.();
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
    }
  });
});

describe("terminal cero emojis de punta a punta", () => {
  it("líneas y pistas del job llegan sin emojis (el motor emitió con emojis)", async () => {
    const srv = await startTestServer(fakeEngine());
    try {
      const { body } = await postJob(srv.base, PLAYLIST);
      await waitForStatus(srv.base, body.id, "done");
      const stored = srv.jobStore.get(body.id);
      const texts = stored.terminalLines.map((l) => l.text);
      assert.ok(texts.length > 0);
      assert.ok(texts.includes("Buscando en YouTube..."));
      assert.ok(texts.includes("Encontrada y descargada"));
      for (const t of texts) {
        assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(t), `emoji en línea: ${t}`);
      }
      assert.equal(stored.tracks[0].title, "Test Title");
      assert.deepEqual(stored.tracks[0].artists, ["Test Artist"]);
    } finally {
      await srv.close();
      fs.rmSync(srv.dataDir, { recursive: true, force: true });
    }
  });
});
