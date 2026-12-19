import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawn as realSpawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server/app.js";
import {
  CoverCache,
  coverCacheKey,
  resolveCoverTimeoutMs,
} from "../server/routes/cast.js";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

// ffmpeg falso: cuenta lanzamientos y muertes, y se comporta según
// lo que diga el test. Como un proceso real, matar dispara "close".
const makeFakeSpawn = (behavior) => {
  let calls = 0;
  const kills = [];
  const fn = (cmd, args) => {
    calls += 1;
    assert.equal(cmd, "ffmpeg");
    assert.deepEqual(args.slice(0, 3), ["-v", "error", "-i"]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = (signal) => {
      kills.push(signal);
      setImmediate(() => child.emit("close", null));
    };
    behavior(child, calls);
    return child;
  };
  fn.calls = () => calls;
  fn.kills = () => [...kills];
  return fn;
};

const emitJpeg = (child) => {
  setImmediate(() => {
    child.stdout.emit("data", JPEG);
    child.emit("close", 0);
  });
};
const hang = () => {};
const fail = (child) => {
  setImmediate(() => child.emit("close", 1));
};
const emptyOk = (child) => {
  setImmediate(() => child.emit("close", 0));
};

const makeMusicDir = (content = "audio") => {
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cover-"));
  fs.mkdirSync(path.join(musicDir, "Banda"));
  fs.writeFileSync(path.join(musicDir, "Banda", "A - B.opus"), content);
  return musicDir;
};

const startApp = async ({ musicDir, coverTimeoutMs, coverSpawnFn } = {}) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-data-"));
  const { app } = createApp({
    dataDir,
    musicDir,
    engine: async () => {},
    ...(coverTimeoutMs !== undefined ? { coverTimeoutMs } : {}),
    ...(coverSpawnFn ? { coverSpawnFn } : {}),
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
};

const coverUrl = (base) =>
  `${base}/api/cast/cover.jpg?collection=Banda&file=${encodeURIComponent("A - B.opus")}`;

test("la segunda petición de portada sirve del caché sin lanzar ffmpeg", async () => {
  const spawnFn = makeFakeSpawn(emitJpeg);
  const { server, base } = await startApp({ musicDir: makeMusicDir(), coverSpawnFn: spawnFn });
  try {
    const first = await fetch(coverUrl(base));
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "image/jpeg");
    const firstBody = Buffer.from(await first.arrayBuffer());
    assert.deepEqual(firstBody, JPEG);
    const second = await fetch(coverUrl(base));
    assert.equal(second.status, 200);
    assert.deepEqual(Buffer.from(await second.arrayBuffer()), JPEG);
    assert.equal(spawnFn.calls(), 1);
  } finally {
    server.close();
  }
});

test("un ffmpeg colgado se mata al timeout y responde 504 sin retener el servidor", async () => {
  const spawnFn = makeFakeSpawn(hang);
  const { server, base } = await startApp({ musicDir: makeMusicDir(), coverTimeoutMs: 50, coverSpawnFn: spawnFn });
  try {
    const start = Date.now();
    const res = await fetch(coverUrl(base));
    const elapsed = Date.now() - start;
    assert.equal(res.status, 504);
    assert.deepEqual(await res.json(), {
      errorCode: "COVER_TIMEOUT",
      errorDetail: "La portada tardó demasiado en generarse.",
    });
    assert.deepEqual(spawnFn.kills(), ["SIGKILL"]);
    assert.ok(elapsed < 2000, `tardó ${elapsed} ms; el timeout no liberó la petición`);
    // El servidor sigue respondiendo: la petición no lo retuvo.
    const again = await fetch(coverUrl(base));
    assert.equal(again.status, 504);
    assert.equal(spawnFn.calls(), 2);
  } finally {
    server.close();
  }
});

test("archivo inexistente responde 404 sin lanzar ffmpeg", async () => {
  const spawnFn = makeFakeSpawn(emitJpeg);
  const { server, base } = await startApp({ musicDir: makeMusicDir(), coverSpawnFn: spawnFn });
  try {
    const res = await fetch(`${base}/api/cast/cover.jpg?collection=Banda&file=${encodeURIComponent("Nope.opus")}`);
    assert.equal(res.status, 404);
    const traversal = await fetch(`${base}/api/cast/cover.jpg?collection=..&file=x.opus`);
    assert.equal(traversal.status, 404);
    assert.equal(spawnFn.calls(), 0);
  } finally {
    server.close();
  }
});

test("ffmpeg sin portada responde 404 y no se cachea el fallo", async () => {
  const spawnFn = makeFakeSpawn(fail);
  const { server, base } = await startApp({ musicDir: makeMusicDir(), coverSpawnFn: spawnFn });
  try {
    assert.equal((await fetch(coverUrl(base))).status, 404);
    assert.equal((await fetch(coverUrl(base))).status, 404);
    assert.equal(spawnFn.calls(), 2);
  } finally {
    server.close();
  }
  const spawnEmpty = makeFakeSpawn(emptyOk);
  const second = await startApp({ musicDir: makeMusicDir(), coverSpawnFn: spawnEmpty });
  try {
    assert.equal((await fetch(coverUrl(second.base))).status, 404);
    assert.equal((await fetch(coverUrl(second.base))).status, 404);
    assert.equal(spawnEmpty.calls(), 2);
  } finally {
    second.server.close();
  }
});

test("el caché se invalida si cambia el archivo", async () => {
  const musicDir = makeMusicDir();
  const spawnFn = makeFakeSpawn(emitJpeg);
  const { server, base } = await startApp({ musicDir, coverSpawnFn: spawnFn });
  try {
    assert.equal((await fetch(coverUrl(base))).status, 200);
    assert.equal(spawnFn.calls(), 1);
    assert.equal((await fetch(coverUrl(base))).status, 200);
    assert.equal(spawnFn.calls(), 1);
    // Cambia el archivo (otro tamaño): la clave cambia y se regenera.
    fs.writeFileSync(path.join(musicDir, "Banda", "A - B.opus"), "audio-mucho-mas-largo");
    assert.equal((await fetch(coverUrl(base))).status, 200);
    assert.equal(spawnFn.calls(), 2);
    assert.equal((await fetch(coverUrl(base))).status, 200);
    assert.equal(spawnFn.calls(), 2);
  } finally {
    server.close();
  }
});

test("resolveCoverTimeoutMs: default, config, env y basura", () => {
  assert.equal(resolveCoverTimeoutMs({}), 10_000);
  assert.equal(resolveCoverTimeoutMs({ repoConfig: { server: { cover_timeout_ms: 3000 } } }), 3000);
  assert.equal(
    resolveCoverTimeoutMs({ repoConfig: { server: { cover_timeout_ms: 3000 } }, env: { SPO_COVER_TIMEOUT_MS: "7000" } }),
    7000,
  );
  assert.equal(resolveCoverTimeoutMs({ repoConfig: { server: { cover_timeout_ms: "basura" } } }), 10_000);
  assert.equal(resolveCoverTimeoutMs({ repoConfig: { server: { cover_timeout_ms: 0 } } }), 10_000);
  assert.equal(resolveCoverTimeoutMs({ env: { SPO_COVER_TIMEOUT_MS: "" } }), 10_000);
});

test("CoverCache evicta por entradas y por bytes (LRU)", () => {
  const byEntries = new CoverCache({ maxEntries: 2, maxBytes: 1024 });
  byEntries.set("a", Buffer.alloc(10, 1));
  byEntries.set("b", Buffer.alloc(10, 2));
  assert.equal(byEntries.get("a")?.[0], 1); // "a" pasa a MRU
  byEntries.set("c", Buffer.alloc(10, 3));
  assert.equal(byEntries.get("b"), undefined); // "b" era la LRU
  assert.equal(byEntries.get("a")?.[0], 1);
  assert.equal(byEntries.get("c")?.[0], 3);

  const byBytes = new CoverCache({ maxEntries: 100, maxBytes: 25 });
  byBytes.set("a", Buffer.alloc(10, 1));
  byBytes.set("b", Buffer.alloc(10, 2));
  byBytes.set("c", Buffer.alloc(10, 3)); // 30 > 25: evicta "a"
  assert.equal(byBytes.get("a"), undefined);
  assert.equal(byBytes.get("b")?.[0], 2);
  assert.equal(byBytes.get("c")?.[0], 3);

  // La clave cambia si cambia el archivo (mtime o tamaño).
  const statA = { mtimeMs: 1000, size: 50 };
  const statB = { mtimeMs: 2000, size: 50 };
  const statC = { mtimeMs: 1000, size: 51 };
  assert.notEqual(coverCacheKey("/x/A.opus", statA), coverCacheKey("/x/A.opus", statB));
  assert.notEqual(coverCacheKey("/x/A.opus", statA), coverCacheKey("/x/A.opus", statC));
  assert.equal(coverCacheKey("/x/A.opus", statA), coverCacheKey("/x/A.opus", statA));
});

test("con ffmpeg real: la portada se genera y la segunda petición no lanza ffmpeg", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cover-real-"));
  const musicDir = path.join(dir, "music");
  fs.mkdirSync(path.join(musicDir, "Banda"), { recursive: true });
  const tone = path.join(dir, "tone.mp3");
  const cover = path.join(dir, "cover.png");
  const track = path.join(musicDir, "Banda", "A - B.mp3");
  try {
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-c:a", "libmp3lame", tone]);
    execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=1", "-frames:v", "1", cover]);
    execFileSync("ffmpeg", ["-y", "-v", "error", "-i", tone, "-i", cover, "-map", "0:a", "-map", "1", "-c", "copy", "-disposition:v", "attached_pic", track]);
  } catch {
    t.skip("sin ffmpeg para generar el archivo de prueba");
    return;
  }
  let calls = 0;
  const countingSpawn = (...args) => {
    calls += 1;
    return realSpawn(...args);
  };
  const { server, base } = await startApp({ musicDir, coverSpawnFn: countingSpawn });
  try {
    const url = `${base}/api/cast/cover.jpg?collection=Banda&file=${encodeURIComponent("A - B.mp3")}`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "image/jpeg");
    const firstBody = Buffer.from(await first.arrayBuffer());
    assert.ok(firstBody.length > 0);
    assert.equal(firstBody[0], 0xff);
    assert.equal(firstBody[1], 0xd8);
    const second = await fetch(url);
    assert.equal(second.status, 200);
    assert.deepEqual(Buffer.from(await second.arrayBuffer()), firstBody);
    assert.equal(calls, 1);
  } finally {
    server.close();
  }
});
