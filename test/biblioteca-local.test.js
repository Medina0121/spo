// [#MEJORAS-19] Biblioteca local (Termux): al terminar un job, el
// servidor copia la música terminada (audio + .lrc de cada pista ok)
// a `server.local_library_dir` (la carpeta que S!Play escanea),
// preservando las rutas relativas. Desactivado por defecto ("") y
// solo en el servidor: el CLI ya escribe directo en paths.music.
// Un fallo de copia nunca marca el job como fallido ni lo rompe:
// queda registrado como aviso y el job sigue su estado normal.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Config } from "../src/config.js";
import { createApp } from "../server/app.js";
import {
  resolveLocalLibraryDir,
  copyFinishedTracksToLocalLibrary,
} from "../server/lib/runner.js";

const PLAYLIST = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";

// --- resolveLocalLibraryDir (puro) ---

describe("resolveLocalLibraryDir", () => {
  const home = path.join(os.tmpdir(), "spo-home-falso");

  it("ausente o vacío: null (desactivado)", () => {
    assert.equal(resolveLocalLibraryDir({ repoConfig: {} }), null);
    assert.equal(resolveLocalLibraryDir({ repoConfig: { server: {} } }), null);
    assert.equal(
      resolveLocalLibraryDir({ repoConfig: { server: { local_library_dir: "" } } }),
      null,
    );
    assert.equal(
      resolveLocalLibraryDir({ repoConfig: { server: { local_library_dir: "   " } } }),
      null,
    );
    assert.equal(
      resolveLocalLibraryDir({ repoConfig: { server: { local_library_dir: 42 } } }),
      null,
    );
  });

  it("expande ~ al homedir", () => {
    assert.equal(
      resolveLocalLibraryDir({
        repoConfig: { server: { local_library_dir: "~/storage/music/Spotify" } },
        homedir: home,
      }),
      path.join(home, "storage/music/Spotify"),
    );
  });

  it("ruta absoluta se respeta tal cual", () => {
    assert.equal(
      resolveLocalLibraryDir({
        repoConfig: { server: { local_library_dir: "/data/music/Spotify" } },
        homedir: home,
      }),
      "/data/music/Spotify",
    );
  });
});

// --- Config: la opción vive en config.json ---

function tempConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-biblio-cfg-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      ...overrides,
    }),
  );
  return { dir, configPath };
}

describe("Config: server.local_library_dir", () => {
  it("por defecto es '' (desactivado)", () => {
    const { configPath } = tempConfig();
    const config = new Config({ configPath });
    assert.equal(config.get("server.local_library_dir"), "");
  });

  it("expande ~ al homedir", () => {
    const { configPath } = tempConfig({
      server: { local_library_dir: "~/storage/music/Spotify" },
    });
    const config = new Config({ configPath });
    assert.equal(
      config.get("server.local_library_dir"),
      path.join(os.homedir(), "storage/music/Spotify"),
    );
  });

  it("valor no string: INVALID_CONFIG", () => {
    const { configPath } = tempConfig({ server: { local_library_dir: 42 } });
    assert.throws(
      () => new Config({ configPath }),
      (err) => err.code === "INVALID_CONFIG",
    );
  });

  it("clave desconocida dentro de server: warning, no error", () => {
    const { configPath } = tempConfig({ server: { local_library_dir: "", typo: 1 } });
    const config = new Config({ configPath });
    assert.ok(
      config.getWarnings().some((w) => w.includes("server.typo")),
      `falta warning de server.typo: ${config.getWarnings()}`,
    );
  });
});

// --- copyFinishedTracksToLocalLibrary (puro) ---

function makeJobDir() {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-biblio-job-"));
  fs.mkdirSync(path.join(jobDir, "Cumbia"), { recursive: true });
  fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo A - Uno.opus"), "audio-uno");
  fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo A - Uno.lrc"), "[00:01.00] uno");
  fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo B - Dos.opus"), "audio-dos");
  // Dos no tiene .lrc: pista sin letra.
  return jobDir;
}

const okTracks = [
  { title: "Uno", artists: ["Grupo A"], status: "ok", file: "Cumbia/Grupo A - Uno.opus" },
  { title: "Dos", artists: ["Grupo B"], status: "ok", file: "Cumbia/Grupo B - Dos.opus" },
  { title: "Tres", artists: ["Grupo C"], status: "failed", file: null },
];

describe("copyFinishedTracksToLocalLibrary", () => {
  let jobDir;
  let libraryDir;
  beforeEach(() => {
    jobDir = makeJobDir();
    libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-biblio-lib-"));
  });
  afterEach(() => {
    fs.rmSync(jobDir, { recursive: true, force: true });
    fs.rmSync(libraryDir, { recursive: true, force: true });
  });

  it("desactivado (sin opción): no copia nada ni crea carpetas", () => {
    const dest = path.join(os.tmpdir(), "spo-biblio-no-crear");
    fs.rmSync(dest, { recursive: true, force: true });
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: okTracks,
      localLibraryDir: undefined,
    });
    assert.deepEqual(result, { copied: [], errors: [] });
    assert.equal(fs.existsSync(dest), false);
  });

  it("copia audio + .lrc preservando subcarpetas; sin .lrc no es error", () => {
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: okTracks,
      localLibraryDir: libraryDir,
    });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.copied.sort(), [
      "Cumbia/Grupo A - Uno.lrc",
      "Cumbia/Grupo A - Uno.opus",
      "Cumbia/Grupo B - Dos.opus",
    ]);
    assert.equal(
      fs.readFileSync(path.join(libraryDir, "Cumbia", "Grupo A - Uno.opus"), "utf8"),
      "audio-uno",
    );
    assert.equal(
      fs.readFileSync(path.join(libraryDir, "Cumbia", "Grupo A - Uno.lrc"), "utf8"),
      "[00:01.00] uno",
    );
  });

  it("crea la carpeta destino si no existe", () => {
    const dest = path.join(libraryDir, "nueva", "biblioteca");
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: okTracks,
      localLibraryDir: dest,
    });
    assert.deepEqual(result.errors, []);
    assert.equal(fs.existsSync(path.join(dest, "Cumbia", "Grupo A - Uno.opus")), true);
  });

  it("no copia pistas fallidas ni rutas fuera del job", () => {
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: [
        ...okTracks,
        { title: "Fuga", artists: ["X"], status: "ok", file: "../fuga.opus" },
        { title: "Abs", artists: ["X"], status: "ok", file: "/tmp/abs.opus" },
      ],
      localLibraryDir: libraryDir,
    });
    assert.equal(fs.existsSync(path.join(libraryDir, "fuga.opus")), false);
    assert.equal(fs.existsSync(path.join(libraryDir, "tmp", "abs.opus")), false);
    assert.equal(result.copied.includes("../fuga.opus"), false);
  });

  it("audio ausente de una pista ok queda en errors, sin lanzar", () => {
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: [
        ...okTracks,
        { title: "Fantasma", artists: ["X"], status: "ok", file: "Cumbia/Fantasma.opus" },
      ],
      localLibraryDir: libraryDir,
    });
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].file, "Cumbia/Fantasma.opus");
    assert.equal(result.copied.length, 3);
  });

  it("un fallo de copia (destino es un archivo) no lanza y queda en errors", () => {
    const blocker = path.join(os.tmpdir(), "spo-biblio-bloqueador");
    fs.writeFileSync(blocker, "soy un archivo, no una carpeta");
    const result = copyFinishedTracksToLocalLibrary({
      jobDir,
      tracks: okTracks,
      localLibraryDir: blocker,
    });
    assert.equal(result.copied.length, 0);
    assert.ok(result.errors.length > 0);
    fs.rmSync(blocker, { force: true });
  });
});

// --- Integración: el servidor copia al terminar el job ---

// Engine falso: escribe 2 audios ok (uno con .lrc) y deja una tercera
// pista sin archivo; termina parcial (exitCode 1, 2/3).
function partialEngine() {
  return async ({ jobDir }) => {
    fs.mkdirSync(path.join(jobDir, "Cumbia"), { recursive: true });
    fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo A - Uno.opus"), "audio-uno");
    fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo A - Uno.lrc"), "[00:01.00] uno");
    fs.writeFileSync(path.join(jobDir, "Cumbia", "Grupo B - Dos.opus"), "audio-dos");
    fs.writeFileSync(
      path.join(jobDir, "last-run.json"),
      JSON.stringify({
        perJob: [
          {
            source: PLAYLIST,
            collectionName: "Cumbia",
            metadataTracks: [
              { name: "Uno", artists: ["Grupo A"] },
              { name: "Dos", artists: ["Grupo B"] },
              { name: "Tres", artists: ["Grupo C"] },
            ],
          },
        ],
        lyricsByFile: { "Cumbia/Grupo A - Uno.opus": "lrclib" },
      }),
    );
    return { exitCode: 1 };
  };
}

async function startTestServer({ localLibraryDir } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-biblio-test-"));
  const { app, jobStore } = createApp({
    dataDir,
    engine: partialEngine(),
    ...(localLibraryDir ? { localLibraryDir } : {}),
    statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }), // disco falso de 100 GB (ítem 13: el tmpfs del sandbox no da para el piso de 100 pistas),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    dataDir,
    jobStore,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function postJob(base, url) {
  const res = await fetch(`${base}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  return { res, body: await res.json() };
}

async function waitForStatus(base, id, status, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await (await fetch(`${base}/api/jobs/${id}`)).json();
    if (job.status === status) return job;
    if (Date.now() > deadline)
      throw new Error(`job ${id} no llegó a ${status} (último: ${job.status})`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("server: copia a la biblioteca local al terminar el job", () => {
  let srv;
  let libraryDir;
  beforeEach(() => {
    libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-biblio-int-"));
  });
  afterEach(async () => {
    await srv?.close();
    if (srv) fs.rmSync(srv.dataDir, { recursive: true, force: true });
    fs.rmSync(libraryDir, { recursive: true, force: true });
    srv = null;
  });

  it("job parcial 2/3: copia solo las ok (audio + .lrc), la carpeta del job queda intacta", async () => {
    srv = await startTestServer({ localLibraryDir: libraryDir });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.status, "failed");
    assert.equal(job.summary.ok, 2);
    assert.equal(job.summary.failed, 1);
    assert.equal(
      fs.readFileSync(path.join(libraryDir, "Cumbia", "Grupo A - Uno.opus"), "utf8"),
      "audio-uno",
    );
    assert.equal(
      fs.readFileSync(path.join(libraryDir, "Cumbia", "Grupo A - Uno.lrc"), "utf8"),
      "[00:01.00] uno",
    );
    assert.equal(
      fs.existsSync(path.join(libraryDir, "Cumbia", "Grupo B - Dos.opus")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(libraryDir, "Cumbia", "Grupo C - Tres.opus")),
      false,
    );
    // La carpeta del job queda intacta para la descarga por API.
    const jobDir = path.join(srv.dataDir, "jobs", body.id);
    assert.equal(
      fs.existsSync(path.join(jobDir, "Cumbia", "Grupo A - Uno.opus")),
      true,
    );
    const lines = srv.jobStore.get(body.id).terminalLines.map((l) => l.text);
    assert.ok(lines.some((t) => t.includes("Biblioteca local: 3 archivo(s) copiados")));
  });

  it("sin la opción: no hay copia ni líneas de biblioteca local", async () => {
    srv = await startTestServer();
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    await waitForStatus(srv.base, body.id, "failed");
    const lines = srv.jobStore.get(body.id).terminalLines.map((l) => l.text);
    assert.equal(lines.some((t) => t.includes("Biblioteca local")), false);
  });

  it("destino imposible (es un archivo): el job sigue failed, no error, y queda el aviso", async () => {
    const blocker = path.join(libraryDir, "bloqueador");
    fs.writeFileSync(blocker, "soy un archivo");
    srv = await startTestServer({ localLibraryDir: blocker });
    const { res, body } = await postJob(srv.base, PLAYLIST);
    assert.equal(res.status, 201);
    const job = await waitForStatus(srv.base, body.id, "failed");
    assert.equal(job.status, "failed");
    const lines = srv.jobStore.get(body.id).terminalLines;
    assert.ok(
      lines.some(
        (l) => l.level === "warn" && l.text.includes("Biblioteca local: no se pudieron copiar"),
      ),
      `falta el aviso de copia: ${JSON.stringify(lines)}`,
    );
  });
});
