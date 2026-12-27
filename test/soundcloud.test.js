// test/soundcloud.test.js
//
// [#RESCATE-SOUNDCLOUD] Rescate con SoundCloud como segunda fuente
// tras YouTube: config, capabilities, scoring con los fixtures
// reales del 2026-12-27 (Animals rescatado, Las Manos DRM),
// downloader con Process stubbeado (sin red) y fase del
// orchestrator con downloader fake. Sin llamadas reales a
// SoundCloud: los mp3 de prueba se generan con ffmpeg local.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Config } from "../src/config.js";
import SoundcloudDownloader, {
  normalizeSoundcloudTitle,
  soundcloudAuthority,
  parseSearchOutput,
  appendSoundcloudRescueRecord,
} from "../src/soundcloud/SoundcloudDownloader.js";
import {
  scoreCandidate,
  candidateRejectionReason,
  selectBestCandidate,
  buildSearchArgs,
} from "../src/spotify/YtDlpFallback.js";
import { buildCapabilities } from "../server/lib/apiV2.js";
import { soundcloudRescuePhase, trackDisplayName } from "../src/orchestrator.js";
import Process from "../src/utils/Process.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const silentLogger = { info: () => {}, debug: () => {}, warn: () => {} };

// Fixtures reales de la corrida del 2026-12-27 (scsearch5, Debian).
const ANIMALS_SEARCH = [
  "aaa111|||Martin Garrix - Animals (Original Mix) OUT NOW!|||304.32|||martingarrix|||160|||aac|||NA|||Martin Garrix|||111|||https://soundcloud.com/martingarrix/martin-garrix-animals-original",
  "aaa222|||Animals|||304.251|||martingarrixmusic|||160|||aac|||NA|||Martin Garrix|||222|||https://soundcloud.com/martingarrixmusic/animals-original-mix",
  "aaa333|||Martin Garrix - Animals (Radio Edit)|||176.164|||martingarrix|||160|||aac|||NA|||Martin Garrix|||111|||https://soundcloud.com/martingarrix/animals-radio-edit",
  "aaa444|||Martin Garrix - Animals (Slowed + Reverb)|||183.347|||otrousuario|||160|||aac|||NA|||Martin Garrix|||444|||https://soundcloud.com/otrousuario/animals-slowed",
].join("\n");
const LAS_MANOS_SEARCH = [
  "bbb111|||Las Manos Quietas|||191.631|||carlosperezofficial|||160|||aac|||NA|||Carlos Pérez|||555|||https://soundcloud.com/carlosperezofficial/las-manos-quietas",
  "bbb222|||Las Manos Quietas (85 Versión)|||222.59|||carlosperez53173|||160|||aac|||NA|||Carlos Pérez|||666|||https://soundcloud.com/carlosperez53173/las-manos-quietas-85-version",
].join("\n");

const metaAnimals = {
  artists: ["Martin Garrix"],
  artist: "Martin Garrix",
  title: "Animals",
  duration: 304,
};
const metaLasManos = {
  artists: ["Carlos Pérez"],
  artist: "Carlos Pérez",
  title: "Las Manos Quietas (85 Versión)",
  duration: 222.59,
};

const stubConfig = (overrides = {}) => {
  const values = {
    "soundcloud.enabled": true,
    "soundcloud.search_count": 5,
    "soundcloud.min_bitrate_kbps": 128,
    "soundcloud.max_download_attempts": 2,
    "spotify.force_ipv4": true,
    "spotify.yt_dlp_executable": "",
    ...overrides,
  };
  return {
    get: (key, def) => (key in values && values[key] !== undefined ? values[key] : def),
  };
};

const tempConfig = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-config-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      ...overrides,
    }),
  );
  return configPath;
};

const makeMp3 = (file, { bitrateKbps = 128, durationSec = 5 } = {}) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = spawnSync("ffmpeg", [
    "-y",
    "-f", "lavfi",
    "-i", `sine=frequency=440:duration=${durationSec}`,
    "-b:a", `${bitrateKbps}k`,
    file,
  ], { stdio: "ignore" });
  assert.equal(r.status, 0, "ffmpeg debe generar el mp3 de prueba");
  return file;
};

const originalRun = Process.prototype.run;
afterEach(() => {
  Process.prototype.run = originalRun;
});

describe("SoundCloud: config", () => {
  it("defaults: apagado, 5 resultados, 128 kbps, 2 intentos", () => {
    const config = new Config({ configPath: tempConfig() });
    assert.equal(config.get("soundcloud.enabled"), false);
    assert.equal(config.get("soundcloud.search_count"), 5);
    assert.equal(config.get("soundcloud.min_bitrate_kbps"), 128);
    assert.equal(config.get("soundcloud.max_download_attempts"), 2);
  });

  it("config.example.json trae el bloque soundcloud válido", () => {
    const config = new Config({ configPath: path.join(REPO_ROOT, "config.example.json") });
    assert.equal(config.get("soundcloud.enabled"), false);
    assert.equal(config.get("soundcloud.search_count"), 5);
  });

  it("rangos inválidos: INVALID_CONFIG", () => {
    for (const bad of [
      { soundcloud: { search_count: 0 } },
      { soundcloud: { search_count: 11 } },
      { soundcloud: { min_bitrate_kbps: 50 } },
      { soundcloud: { min_bitrate_kbps: 400 } },
      { soundcloud: { max_download_attempts: 0 } },
      { soundcloud: { max_download_attempts: 4 } },
    ]) {
      assert.throws(
        () => new Config({ configPath: tempConfig(bad) }),
        (err) => err.code === "INVALID_CONFIG",
        JSON.stringify(bad),
      );
    }
  });
});

describe("SoundCloud: capabilities (sin red)", () => {
  const base = {
    maxPlaylistTracks: 100,
    jobTimeoutMs: 3600000,
    maxJobMb: 500,
    minFreeDiskMb: 100,
    authConfigured: true,
    multiplePrincipals: false,
  };
  it("sin config: apagado con defaults", () => {
    const caps = buildCapabilities(base);
    assert.equal(caps.soundcloud.enabled, false);
    assert.equal(caps.soundcloud.searchCount, 5);
    assert.equal(caps.soundcloud.minBitrateKbps, 128);
    assert.equal(caps.soundcloud.maxDownloadAttempts, 2);
  });

  it("con config: refleja enabled y límites", () => {
    const caps = buildCapabilities({
      ...base,
      soundcloud: { enabled: true, search_count: 3, min_bitrate_kbps: 96, max_download_attempts: 1 },
    });
    assert.equal(caps.soundcloud.enabled, true);
    assert.equal(caps.soundcloud.searchCount, 3);
    assert.equal(caps.soundcloud.minBitrateKbps, 96);
    assert.equal(caps.soundcloud.maxDownloadAttempts, 1);
  });
});

describe("SoundCloud: buildSearchArgs (rama soundcloud)", () => {
  it("usa scsearchN, sin cookies/PO/proxy, con webpage_url", () => {
    const args = buildSearchArgs("Martin Garrix - Animals", 5, {
      source: "soundcloud",
      forceIpv4: true,
    });
    const joined = args.join(" ");
    assert.ok(joined.includes("scsearch5:Martin Garrix - Animals"), joined);
    assert.ok(joined.includes("%(webpage_url)s"), joined);
    assert.ok(!joined.toLowerCase().includes("cookie"), joined);
    assert.ok(!joined.includes("4416"), joined);
    assert.ok(!joined.includes("40000"), joined);
  });

  it("YouTube no cambia: ytsearch sin webpage_url", () => {
    const args = buildSearchArgs("Martin Garrix - Animals", 5, {});
    const joined = args.join(" ");
    assert.ok(joined.includes("ytsearch5:Martin Garrix - Animals"), joined);
    assert.ok(!joined.includes("%(webpage_url)s"), joined);
  });
});

describe("SoundCloud: normalización de título y autoridad", () => {
  it("(Original Mix) + OUT NOW! se quitan solo al final", () => {
    assert.equal(
      normalizeSoundcloudTitle("Martin Garrix - Animals (Original Mix) OUT NOW!"),
      "Martin Garrix - Animals",
    );
    assert.equal(
      normalizeSoundcloudTitle("Animals (Original Mix)"),
      "Animals",
    );
    assert.equal(
      normalizeSoundcloudTitle("Las Manos Quietas (85 Versión)"),
      "Las Manos Quietas (85 Versión)",
    );
  });

  it("autoridad por usuario: oficial 3, sufijo numérico 0", () => {
    assert.equal(soundcloudAuthority({ uploader: "martingarrix" }, metaAnimals), 3);
    assert.equal(soundcloudAuthority({ uploader: "martingarrixmusic" }, metaAnimals), 3);
    assert.equal(soundcloudAuthority({ uploader: "carlosperezofficial" }, metaLasManos), 3);
    assert.equal(soundcloudAuthority({ uploader: "carlosperez53173" }, metaLasManos), 0);
    assert.equal(soundcloudAuthority({ uploader: "otrousuario" }, metaAnimals), 0);
    assert.equal(soundcloudAuthority({ uploader: "" }, metaAnimals), 0);
  });

  it("parseSearchOutput lee los 10 campos, NA a null", () => {
    const parsed = parseSearchOutput(ANIMALS_SEARCH);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].id, "aaa111");
    assert.equal(parsed[0].duration, 304.32);
    assert.equal(parsed[0].abr, 160);
    assert.equal(parsed[0].album, null);
    assert.equal(
      parsed[0].url,
      "https://soundcloud.com/martingarrix/martin-garrix-animals-original",
    );
    assert.equal(parsed[1].uploader, "martingarrixmusic");
    assert.deepEqual(parseSearchOutput(""), []);
  });
});

describe("SoundCloud: scoring con fixtures reales", () => {
  const norm = (c) => ({ ...c, title: normalizeSoundcloudTitle(c.title) });
  const scored = (lines, meta) =>
    parseSearchOutput(lines).map((c) => {
      const n = norm(c);
      return { candidate: n, score: scoreCandidate(n, meta, soundcloudAuthority) };
    });

  it("Animals oficial 304.32 s aceptado; Radio Edit y slowed rechazados", () => {
    const s = scored(ANIMALS_SEARCH, metaAnimals);
    assert.equal(candidateRejectionReason(s[0].candidate, metaAnimals, s[0].score, soundcloudAuthority), null);
    assert.ok(s[0].score >= 160, `score oficial ${s[0].score}`);
    assert.match(
      candidateRejectionReason(s[2].candidate, metaAnimals, s[2].score, soundcloudAuthority),
      /otra canción|duración/,
    );
    assert.equal(
      candidateRejectionReason(s[3].candidate, metaAnimals, s[3].score, soundcloudAuthority),
      "la duración no coincide",
    );
    const best = selectBestCandidate(s, metaAnimals, soundcloudAuthority);
    assert.ok(best, "hay mejor candidato");
    assert.ok(Math.abs(best.candidate.duration - 304) <= 2, "el elegido dura lo pedido");
  });

  it("Las Manos 3:11 oficial no pasa por la excepción de duración (cobertura 0.75)", () => {
    const s = scored(LAS_MANOS_SEARCH, metaLasManos);
    assert.equal(
      candidateRejectionReason(s[0].candidate, metaLasManos, s[0].score, soundcloudAuthority),
      "la duración no coincide",
    );
    // La 85 Versión sí pasa el scoring (su fallo real es DRM, en descarga).
    assert.equal(candidateRejectionReason(s[1].candidate, metaLasManos, s[1].score, soundcloudAuthority), null);
    assert.ok(s[1].score >= 160, `score 85 Versión ${s[1].score}`);
  });
});

describe("SoundCloud: downloader con Process stubbeado", () => {
  it("flujo completo: busca, puntúa, descarga, verifica y re-etiqueta", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-dl-"));
    const fixture = makeMp3(path.join(os.tmpdir(), "spo-sc-fixture-128.mp3"), { bitrateKbps: 128, durationSec: 8 });
    const shortSearch = "ccc111|||Artista Prueba - Corta|||5.02|||artistaprueba|||128|||mp3|||NA|||Artista Prueba|||777|||https://soundcloud.com/artistaprueba/corta";
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      if (calls === 1) return { code: 0, stdout: shortSearch, stderr: "" };
      fs.copyFileSync(fixture, path.join(dest, "Artista Prueba - Corta.mp3"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const result = await dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 });
    assert.equal(result.success, true);
    assert.equal(result.source, "soundcloud");
    assert.equal(result.file, path.join(dest, "Artista Prueba - Corta.mp3"));
    assert.ok(fs.existsSync(result.file));
    assert.ok(result.bitrateKbps >= 128, `bitrate ${result.bitrateKbps}`);
    assert.equal(calls, 2);
  });

  it("DRM en el primer candidato: salta al siguiente y rescata", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-drm-"));
    const fixture = makeMp3(path.join(os.tmpdir(), "spo-sc-fixture-drm.mp3"), { bitrateKbps: 128, durationSec: 8 });
    const twoCandidates = [
      "ddd111|||Artista Prueba - Corta|||5.02|||artistaprueba|||128|||mp3|||NA|||Artista Prueba|||777|||https://soundcloud.com/artistaprueba/corta",
      "ddd222|||Artista Prueba - Corta|||5.0|||artistapruebamusic|||128|||mp3|||NA|||Artista Prueba|||888|||https://soundcloud.com/artistapruebamusic/corta",
    ].join("\n");
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      if (calls === 1) return { code: 0, stdout: twoCandidates, stderr: "" };
      if (calls === 2) {
        const err = new Error("ERROR: [soundcloud] 111: This video is DRM protected");
        err.stderr = "ERROR: [soundcloud] 111: This video is DRM protected";
        err.stdout = "";
        throw err;
      }
      fs.copyFileSync(fixture, path.join(dest, "Artista Prueba - Corta.mp3"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const result = await dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 });
    assert.equal(result.success, true);
    assert.ok(fs.existsSync(result.file));
    assert.equal(calls, 3);
  });

  it("todos DRM: SOUNDCLOUD_DRM, sin tumbar con otro código", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-alldrm-"));
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      if (calls === 1) return { code: 0, stdout: LAS_MANOS_SEARCH, stderr: "" };
      const err = new Error("ERROR: [soundcloud] 2234918417: This video is DRM protected");
      err.stderr = "ERROR: [soundcloud] 2234918417: This video is DRM protected";
      err.stdout = "";
      throw err;
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    await assert.rejects(
      dl.searchAndDownload("Carlos Pérez", "Las Manos Quietas (85 Versión)", dest, { duration: 222.59 }),
      (err) => err.code === "SOUNDCLOUD_DRM" && err.noRetry === true,
    );
  });

  it("bitrate bajo: SOUNDCLOUD_BAD_AUDIO y borra el archivo", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-lowbr-"));
    const low = makeMp3(path.join(os.tmpdir(), "spo-sc-fixture-64.mp3"), { bitrateKbps: 64, durationSec: 13 });
    const shortSearch = "ccc111|||Artista Prueba - Corta|||5.02|||artistaprueba|||64|||mp3|||NA|||Artista Prueba|||777|||https://soundcloud.com/artistaprueba/corta";
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      if (calls === 1) return { code: 0, stdout: shortSearch, stderr: "" };
      fs.copyFileSync(low, path.join(dest, "Artista Prueba - Corta.mp3"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    await assert.rejects(
      dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 }),
      (err) => err.code === "SOUNDCLOUD_BAD_AUDIO",
    );
    assert.equal(fs.existsSync(path.join(dest, "Artista Prueba - Corta.mp3")), false);
  });

  it("deshabilitado: SOUNDCLOUD_DISABLED sin tocar yt-dlp", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-off-"));
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({
      config: stubConfig({ "soundcloud.enabled": false }),
      logger: silentLogger,
    });
    await assert.rejects(
      dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 }),
      (err) => err.code === "SOUNDCLOUD_DISABLED",
    );
    assert.equal(calls, 0);
  });

  it("sin candidatos: SOUNDCLOUD_NO_MATCH; rate-limit: SOUNDCLOUD_RATE_LIMITED", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-nomatch-"));
    Process.prototype.run = async function () {
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    await assert.rejects(
      dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 }),
      (err) => err.code === "SOUNDCLOUD_NO_MATCH",
    );
    Process.prototype.run = async function () {
      throw new Error("ERROR: HTTP Error 429: Too Many Requests");
    };
    await assert.rejects(
      dl.searchAndDownload("Artista Prueba", "Corta", dest, { duration: 5 }),
      (err) => err.code === "SOUNDCLOUD_RATE_LIMITED",
    );
  });
});

describe("SoundCloud: registro durable", () => {
  it("appendSoundcloudRescueRecord acumula entradas sin tumbar", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-log-"));
    appendSoundcloudRescueRecord(dir, { track: "Martin Garrix - Animals", bitrateKbps: 128 });
    appendSoundcloudRescueRecord(dir, { track: "X - Y", bitrateKbps: 160 });
    const entries = JSON.parse(fs.readFileSync(path.join(dir, "soundcloud-rescue.json"), "utf8"));
    assert.equal(entries.length, 2);
    assert.equal(entries[0].track, "Martin Garrix - Animals");
    assert.ok(entries[0].at);
  });
});

describe("SoundCloud: contrato SourceModule (search/downloadCandidate/commit)", () => {
  it("search: Animals oficial → evaluated, sufficient, sin descargar", async () => {
    let calls = 0;
    Process.prototype.run = async function () {
      calls++;
      return { code: 0, stdout: ANIMALS_SEARCH, stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const verdict = await dl.search({ artist: "Martin Garrix", title: "Animals", duration: 304 });
    assert.equal(dl.id, "soundcloud");
    assert.equal(dl.tier, 2);
    assert.equal(dl.isEnabled(), true);
    assert.equal(verdict.source, "soundcloud");
    assert.equal(verdict.outcome, "evaluated");
    assert.equal(verdict.sufficient, true);
    assert.equal(verdict.acceptable, true);
    // Los dos uploads oficiales empatan en score/autoridad; gana el
    // de duración más exacta (304.251 frente a 304.32).
    assert.ok(["martingarrix", "martingarrixmusic"].includes(verdict.best.uploader));
    assert.ok(Math.abs(verdict.best.duration - 304) <= 1);
    assert.equal(verdict.authority, 3);
    assert.equal(verdict.promisedBitrateKbps, 129);
    assert.ok(Math.abs(verdict.durationDiff) <= 1);
    assert.equal(calls, 1, "la evaluación solo busca");
  });

  it("search: sin candidatos → evaluated con best null y SOUNDCLOUD_NO_MATCH", async () => {
    Process.prototype.run = async function () {
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const verdict = await dl.search({ artist: "Nadie", title: "Nada", duration: 200 });
    assert.equal(verdict.outcome, "evaluated");
    assert.equal(verdict.best, null);
    assert.equal(verdict.reasonCode, "SOUNDCLOUD_NO_MATCH");
  });

  it("search: 429 → outcome rate-limited, sin lanzar", async () => {
    Process.prototype.run = async function () {
      throw new Error("ERROR: HTTP Error 429: Too Many Requests");
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const verdict = await dl.search({ artist: "Martin Garrix", title: "Animals", duration: 304 });
    assert.equal(verdict.outcome, "rate-limited");
    assert.equal(verdict.reasonCode, "SOUNDCLOUD_RATE_LIMITED");
  });

  it("downloadCandidate + commit: a staging, verifica y confirma a destino", async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-split-staging-"));
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-split-dest-"));
    const fixture = makeMp3(path.join(os.tmpdir(), "spo-sc-split-fixture.mp3"), { bitrateKbps: 128, durationSec: 8 });
    Process.prototype.run = async function () {
      fs.copyFileSync(fixture, path.join(staging, "Artista Prueba - Corta.mp3"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    const candidate = {
      id: "ccc111",
      title: "Artista Prueba - Corta",
      duration: 5.02,
      uploader: "artistaprueba",
      abr: 128,
      acodec: "mp3",
      url: "https://soundcloud.com/artistaprueba/corta",
    };
    const meta = { artist: "Artista Prueba", title: "Corta", duration: 5 };
    const result = await dl.downloadCandidate(candidate, staging, meta);
    assert.equal(result.success, true);
    assert.ok(fs.existsSync(result.file));
    assert.ok(result.bitrateKbps >= 128);
    assert.deepEqual(fs.readdirSync(dest), [], "nada en destino antes del commit");
    const { file } = await dl.commit(result.file, dest, meta);
    assert.equal(file, path.join(dest, "Artista Prueba - Corta.mp3"));
    assert.ok(fs.existsSync(file));
    assert.equal(fs.existsSync(result.file), false);
  });

  it("downloadCandidate con DRM: lanza SOUNDCLOUD_DRM noRetry", async () => {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-split-drm-"));
    Process.prototype.run = async function () {
      const err = new Error("ERROR: [soundcloud] 111: This video is DRM protected");
      err.stderr = "ERROR: [soundcloud] 111: This video is DRM protected";
      throw err;
    };
    const dl = new SoundcloudDownloader({ config: stubConfig(), logger: silentLogger });
    await assert.rejects(
      dl.downloadCandidate(
        { id: "111", title: "X", duration: 5, uploader: "u", url: "https://soundcloud.com/u/x" },
        staging,
        { artist: "Artista Prueba", title: "Corta", duration: 5 },
      ),
      (err) => err.code === "SOUNDCLOUD_DRM" && err.noRetry === true,
    );
  });
});

describe("SoundCloud: fase del orchestrator", () => {
  const trackAnimals = {
    name: "Animals",
    artists: ["Martin Garrix"],
    artist: "Martin Garrix",
    duration: 304,
    album_name: null,
    list_name: null,
    cover_url: null,
  };
  const baseArgs = (overrides = {}) => ({
    fallback: { retagAudio: () => ({ ok: true }) },
    destination: overrides.destination,
    lyricsFetcher: { saveLrc: async () => ({ provider: null, path: null }) },
    lyricsMissingCache: { remove: () => {} },
    recoveredFiles: new Set(),
    lyricsMap: new Map(),
    coverMap: new Map(),
    plainLyricsMap: new Map(),
    lyricsMissingReasons: new Map(),
    notFoundReasons: new Map([[trackDisplayName(trackAnimals), "bot-check de YouTube"]]),
    notFoundReasonCodes: new Map([[trackDisplayName(trackAnimals), { reasonCode: "YOUTUBE_EGRESS_LIMITED", retryAfterSec: 7200, nextAttemptAt: "2026-12-26T06:53:39.631Z", egressId: "warp" }]]),
    onProgress: overrides.onProgress ?? null,
    signal: undefined,
    logDir: overrides.logDir,
    config: stubConfig({ "soundcloud.enabled": overrides.enabled ?? true }),
    ...overrides.extra,
  });

  it("rescatada: rescued 1, motivo de YouTube borrado, evento source soundcloud, registro escrito", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-"));
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-log-"));
    const events = [];
    const mp3 = makeMp3(path.join(os.tmpdir(), "spo-sc-phase-fixture.mp3"), { bitrateKbps: 128, durationSec: 5 });
    const fakeDownloader = {
      searchAndDownload: async (artist, title, folder) => {
        const file = path.join(folder, "Martin Garrix - Animals.mp3");
        fs.copyFileSync(mp3, file);
        return { file, success: true, source: "soundcloud", bitrateKbps: 128, score: 268 };
      },
    };
    const args = baseArgs({
      destination: dest,
      logDir,
      onProgress: (e) => events.push(e),
      extra: { soundcloudDownloader: fakeDownloader },
    });
    const stats = await soundcloudRescuePhase([trackAnimals], args);
    assert.equal(stats.rescued, 1);
    assert.deepEqual(stats.stillNotFoundTracks, []);
    assert.equal(args.notFoundReasons.has(trackDisplayName(trackAnimals)), false);
    assert.equal(args.notFoundReasonCodes.has(trackDisplayName(trackAnimals)), false);
    assert.ok(events.some((e) => e.type === "track" && e.track?.source === "soundcloud" && e.track?.status === "ok"));
    const entries = JSON.parse(fs.readFileSync(path.join(logDir, "soundcloud-rescue.json"), "utf8"));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].track, "Martin Garrix - Animals");
  });

  it("DRM con espera de YouTube activa: queda pendiente y la espera manda", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-wait-"));
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-wait-log-"));
    const drmErr = new Error("SoundCloud: pista con DRM, sin audio descargable (666).");
    drmErr.code = "SOUNDCLOUD_DRM";
    drmErr.noRetry = true;
    const fakeDownloader = { searchAndDownload: async () => { throw drmErr; } };
    const args = baseArgs({
      destination: dest,
      logDir,
      extra: { soundcloudDownloader: fakeDownloader },
    });
    const stats = await soundcloudRescuePhase([trackAnimals], args);
    assert.equal(stats.rescued, 0);
    assert.deepEqual(stats.stillNotFoundTracks, ["Martin Garrix - Animals"]);
    assert.equal(
      args.notFoundReasonCodes.get(trackDisplayName(trackAnimals)).reasonCode,
      "YOUTUBE_EGRESS_LIMITED",
    );
    assert.equal(
      args.notFoundReasonCodes.get(trackDisplayName(trackAnimals)).nextAttemptAt,
      "2026-12-26T06:53:39.631Z",
    );
  });

  it("DRM sin espera activa: el motivo SoundCloud sustituye al de YouTube", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-drm-"));
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-drm-log-"));
    const drmErr = new Error("SoundCloud: pista con DRM, sin audio descargable (666).");
    drmErr.code = "SOUNDCLOUD_DRM";
    drmErr.noRetry = true;
    const fakeDownloader = { searchAndDownload: async () => { throw drmErr; } };
    const args = baseArgs({
      destination: dest,
      logDir,
      extra: { soundcloudDownloader: fakeDownloader },
    });
    args.notFoundReasonCodes.set(trackDisplayName(trackAnimals), {
      reasonCode: "YOUTUBE_NO_MATCH",
      retryAfterSec: null,
      nextAttemptAt: null,
      egressId: null,
    });
    const stats = await soundcloudRescuePhase([trackAnimals], args);
    assert.equal(stats.rescued, 0);
    assert.equal(
      args.notFoundReasonCodes.get(trackDisplayName(trackAnimals)).reasonCode,
      "SOUNDCLOUD_DRM",
    );
  });

  it("deshabilitado: no toca nada ni llama al downloader", async () => {
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-off-"));
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-sc-phase-off-log-"));
    let called = 0;
    const fakeDownloader = { searchAndDownload: async () => { called++; return {}; } };
    const args = baseArgs({
      destination: dest,
      logDir,
      enabled: false,
      extra: { soundcloudDownloader: fakeDownloader },
    });
    const stats = await soundcloudRescuePhase([trackAnimals], args);
    assert.equal(stats.rescued, 0);
    assert.deepEqual(stats.stillNotFoundTracks, ["Martin Garrix - Animals"]);
    assert.equal(called, 0);
  });
});
