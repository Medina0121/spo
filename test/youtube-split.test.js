// test/youtube-split.test.js
//
// [#ORQUESTADOR-PARALELO] Split de YouTube (DESIGN §2.8): evaluar
// sin descargar (search → veredicto), descargar un candidato ya
// evaluado (downloadCandidate → staging) y confirmar (commit).
// El camino viejo (searchAndDownload) queda pinchado por los tests
// existentes y por el test de regresión de aquí: mismo resultado
// antes y después del split. Process stubbeado (sin red); los audios
// de prueba son opus reales generados con ffmpeg local.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YtDlpFallback, {
  buildEffectiveMeta,
} from "../src/spotify/YtDlpFallback.js";
import Process from "../src/utils/Process.js";
import AppError from "../src/errors/AppError.js";
import { createYoutubeEgressManager } from "../src/utils/youtubeEgress.js";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const botError = () => {
  const err = new AppError(
    "ERROR: [youtube] abc: Sign in to confirm you're not a bot.",
    "PROCESS_EXIT_ERROR",
  );
  err.stderr = err.message;
  return err;
};
const poStub = {
  configure: () => {},
  status: async () => ({
    available: false,
    enabled: false,
    stateKey: "off",
    reasonCode: "PO_OFF",
    extractorArgs: [],
  }),
};
const configWith = (proxyUrl = "") => ({
  get: (key, fallback) => {
    const map = {
      "youtube.proxy_url": proxyUrl,
      "youtube.egress_min_interval_ms": 0,
      "youtube.egress_budget_per_hour": 60,
      "youtube.egress_state_path": "",
      "paths.log": "",
      "spotify.force_ipv4": true,
      "spotify.cookies_cache_ttl_ms": 0,
      "spotify.yt_dlp_args": "",
      "spotify.bot_check_cooldown_ms": 30 * 60_000,
      spotify: { yt_dlp_args: "", force_ipv4: true, cookies_cache_ttl_ms: 0, format: "opus" },
    };
    return key in map ? map[key] : fallback;
  },
});
const fakeDiskCache = (store = new Map()) => ({
  get: (k) => store.get(k),
  set: (k, v) => store.set(k, v),
  delete: (k) => store.delete(k),
});

const makeOpus = (file, { durationSec = 10 } = {}) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync("ffmpeg", [
    "-y",
    "-f", "lavfi",
    "-i", `sine=frequency=440:duration=${durationSec}`,
    "-c:a", "libopus",
    "-b:a", "192k",
    file,
  ], { stdio: "ignore" });
  assert.equal(r.status, 0, "ffmpeg debe generar el opus de prueba");
  return file;
};

const makeFallback = (overrides = {}) =>
  new YtDlpFallback({
    config: configWith(),
    logger: silent,
    diskCache: fakeDiskCache(),
    pythonExecutable: "python3",
    poTokenProvider: poStub,
    egressManager: createYoutubeEgressManager({ minIntervalMs: 0 }),
    ...overrides,
  });

const TOPIC_LINE =
  "abc123|||Martin Garrix - Animals|||10|||Martin Garrix - Topic|||129|||opus|||NA|||Martin Garrix|||chan1";

let origRun = null;
afterEach(() => {
  if (origRun) Process.prototype.run = origRun;
  origRun = null;
});

describe("YouTube split: buildEffectiveMeta", () => {
  it("lo de Spotify manda sobre el nombre; clean se conserva", () => {
    const meta = buildEffectiveMeta("Otro Artista - Otro Título", {
      artist: "Martin Garrix",
      title: "Animals",
      duration: 304,
      isrc: "NLZ541300467",
    });
    assert.equal(meta.artist, "Martin Garrix");
    assert.equal(meta.title, "Animals");
    assert.equal(meta.duration, 304);
    assert.equal(meta.isrc, "NLZ541300467");
    assert.equal(meta.clean, "Otro Artista - Otro Título");
  });

  it("sin meta, deduce del nombre", () => {
    const meta = buildEffectiveMeta("Martin Garrix - Animals", {});
    assert.equal(meta.artist, "Martin Garrix");
    assert.equal(meta.title, "Animals");
    assert.equal(meta.duration, null);
  });
});

describe("YouTube split: search (evaluar sin descargar)", () => {
  it("Topic exacto → veredicto evaluated, sufficient, sin tocar descarga", async () => {
    let calls = 0;
    origRun = Process.prototype.run;
    Process.prototype.run = async function (opts) {
      calls++;
      assert.equal(opts.timeoutMs, 60_000, "la evaluación solo busca, no descarga");
      return { code: 0, stdout: `${TOPIC_LINE}\n`, stderr: "" };
    };
    const fb = makeFallback();
    const verdict = await fb.search({
      trackName: "Martin Garrix - Animals",
      artist: "Martin Garrix",
      title: "Animals",
      duration: 10,
    });
    assert.equal(verdict.source, "youtube");
    assert.equal(verdict.outcome, "evaluated");
    assert.equal(verdict.sufficient, true);
    assert.equal(verdict.acceptable, true);
    assert.equal(verdict.best.id, "abc123");
    assert.equal(verdict.authority, 2);
    assert.equal(verdict.durationDiff, 0);
    assert.equal(verdict.promisedBitrateKbps, 129);
    assert.ok(verdict.score >= 160, `score ${verdict.score}`);
    assert.ok(calls >= 1);
  });

  it("bot-check en búsqueda → outcome limited con nextAttemptAt, sin lanzar", async () => {
    origRun = Process.prototype.run;
    Process.prototype.run = async () => {
      throw botError();
    };
    const fb = makeFallback();
    const verdict = await fb.search({
      trackName: "Martin Garrix - Animals",
      artist: "Martin Garrix",
      title: "Animals",
      duration: 10,
    });
    assert.equal(verdict.source, "youtube");
    assert.equal(verdict.outcome, "limited");
    assert.equal(verdict.best, null);
    assert.equal(verdict.reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.ok(verdict.nextAttemptAt, "programa la siguiente ventana");
    assert.equal(verdict.egressId, "direct");
  });

  it("sin candidatos → evaluated con best null y YTDLP_NO_MATCH, sin lanzar", async () => {
    origRun = Process.prototype.run;
    Process.prototype.run = async () => ({ code: 0, stdout: "", stderr: "" });
    const fb = makeFallback();
    const verdict = await fb.search({
      trackName: "Artista Raro - Tema Raro",
      artist: "Artista Raro",
      title: "Tema Raro",
      duration: 200,
    });
    assert.equal(verdict.outcome, "evaluated");
    assert.equal(verdict.best, null);
    assert.equal(verdict.sufficient, false);
    assert.equal(verdict.acceptable, false);
    assert.equal(verdict.reasonCode, "YTDLP_NO_MATCH");
  });
});

describe("YouTube split: downloadCandidate + commit", () => {
  it("descarga un candidato a staging, verifica y confirma a destino", async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "spo-yt-staging-"));
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-yt-dest-"));
    origRun = Process.prototype.run;
    Process.prototype.run = async function (opts) {
      assert.notEqual(opts.timeoutMs, 60_000, "download no busca");
      makeOpus(path.join(staging, "Martin Garrix - Animals.opus"), { durationSec: 10 });
      return { code: 0, stdout: "", stderr: "" };
    };
    const fb = makeFallback();
    const candidate = {
      id: "abc123",
      title: "Martin Garrix - Animals",
      duration: 10,
      uploader: "Martin Garrix - Topic",
      abr: 129,
      acodec: "opus",
      album: null,
      artist: "Martin Garrix",
      channel_id: "chan1",
    };
    const meta = {
      trackName: "Martin Garrix - Animals",
      artist: "Martin Garrix",
      title: "Animals",
      duration: 10,
    };
    const result = await fb.downloadCandidate(candidate, staging, meta);
    assert.equal(result.success, true);
    assert.ok(fs.existsSync(result.file));
    assert.equal(result.authority, 2);
    assert.equal(result.verification.ok, true);
    assert.ok(result.verification.bitrateKbps >= 96, `bitrate ${result.verification.bitrateKbps}`);
    // Nada en destino antes del commit (R3).
    assert.deepEqual(fs.readdirSync(dest), []);
    const { file } = await fb.commit(result.file, dest, meta);
    assert.equal(file, path.join(dest, "Martin Garrix - Animals.opus"));
    assert.ok(fs.existsSync(file));
    assert.equal(fs.existsSync(result.file), false, "el temporal se movió, no se copió");
  });

  it("download con bot-check: lanza el error tipado (el orquestador decide el subcampeón)", async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "spo-yt-dlbot-"));
    origRun = Process.prototype.run;
    Process.prototype.run = async () => {
      throw botError();
    };
    const fb = makeFallback();
    await assert.rejects(
      fb.downloadCandidate(
        { id: "abc123", title: "Martin Garrix - Animals", duration: 10, uploader: "Martin Garrix - Topic" },
        staging,
        { trackName: "Martin Garrix - Animals", artist: "Martin Garrix", title: "Animals", duration: 10 },
      ),
      (err) => err.code === "YOUTUBE_EGRESS_LIMITED" || err.reasonCode === "YOUTUBE_EGRESS_LIMITED",
    );
  });
});

describe("YouTube split: invalidateSearchCache", () => {
  it("borra solo las queries de la pista, una vez", () => {
    const store = new Map();
    store.set("search::ytsearch::8::Martin Garrix Animals", [{ id: "abc123" }]);
    store.set("search::ytsearch::8::Otro Artista Otro Tema", [{ id: "zzz" }]);
    const fb = makeFallback({ diskCache: fakeDiskCache(store) });
    const deleted = fb.invalidateSearchCache("Martin Garrix - Animals", {
      artist: "Martin Garrix",
      title: "Animals",
    });
    assert.ok(deleted >= 1, `borradas ${deleted}`);
    assert.equal(store.has("search::ytsearch::8::Martin Garrix Animals"), false);
    assert.equal(store.has("search::ytsearch::8::Otro Artista Otro Tema"), true);
  });
});

describe("YouTube split: regresión del camino viejo", () => {
  it("searchAndDownload sigue funcionando igual tras el split", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-yt-old-"));
    origRun = Process.prototype.run;
    Process.prototype.run = async function (opts) {
      if (opts.timeoutMs === 60_000) {
        return { code: 0, stdout: `${TOPIC_LINE}\n`, stderr: "" };
      }
      makeOpus(path.join(dest, "Martin Garrix - Animals.opus"), { durationSec: 10 });
      return { code: 0, stdout: "", stderr: "" };
    };
    const fb = makeFallback();
    const result = await fb.searchAndDownload("Martin Garrix - Animals", dest, {
      artist: "Martin Garrix",
      title: "Animals",
      duration: 10,
    });
    assert.equal(result.success, true);
    assert.ok(fs.existsSync(result.file));
    assert.equal(result.authority, 2);
  });
});
