// Código de acceso spo-server: con SPO_ACCESS_CODE, toda /api exige
// header x-spo-access-code; sin código, comportamiento local igual.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";

const start = async (accessCode) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-auth-test-"));
  const { app } = createApp({ dataDir, engine: async () => ({ exitCode: 0 }), accessCode });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
};

describe("código de acceso spo-server", () => {
  let srv;
  afterEach(async () => { await srv?.close(); srv = null; });

  it("sin código configurado, /api responde como siempre", async () => {
    srv = await start("");
    const res = await fetch(`${srv.base}/api/jobs`);
    assert.equal(res.status, 200);
  });

  it("con código, sin header o con header malo da 401 en jobs y cast", async () => {
    srv = await start("codigo-secreto");
    for (const route of ["/api/jobs", "/api/cast/media?file=x.opus"]) {
      assert.equal((await fetch(`${srv.base}${route}`)).status, 401);
      const bad = await fetch(`${srv.base}${route}`, { headers: { "x-spo-access-code": "malo" } });
      assert.equal(bad.status, 401);
    }
    const post = await fetch(`${srv.base}/api/jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC" }),
    });
    assert.equal(post.status, 401);
  });

  it("con el código correcto pasa", async () => {
    srv = await start("codigo-secreto");
    const res = await fetch(`${srv.base}/api/jobs`, {
      headers: { "x-spo-access-code": "codigo-secreto" },
    });
    assert.equal(res.status, 200);
  });
});
