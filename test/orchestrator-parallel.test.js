// test/orchestrator-parallel.test.js
//
// [#ORQUESTADOR-PARALELO] Fase paralela por pista (DESIGN §2.11,
// tests 14–22): evaluación YouTube + Deezer en paralelo, decisión,
// descarga serializada del ganador (+ subcampeón), SoundCloud como
// 2º nivel por umbral, motivo que manda y waiting_window. Módulos
// stubbeados (fakes con la misma forma del contrato SourceModule),
// sin red ni procesos externos; los archivos de audio son
// placeholders (completeTrack no verifica contenido, solo renombra
// y adjunta letra).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parallelOrchestratorPhase, buildPipeline } from "../src/orchestrator.js";
import { Config } from "../src/config.js";
import AppError from "../src/errors/AppError.js";
import { emptyLedger, bumpPrimaryFailures } from "../src/orchestrator/ledger.js";

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

const mkTrack = (overrides = {}) => ({
  name: "Animals",
  artists: ["Martin Garrix"],
  artist: "Martin Garrix",
  duration: 304,
  song_id: "spotify:track:animals",
  album_name: null,
  cover_url: null,
  list_name: null,
  ...overrides,
});

const ytVerdict = (overrides = {}) => ({
  source: "youtube",
  outcome: "evaluated",
  best: { id: "yt-animals", title: "Animals", artist: "Martin Garrix", duration: 304, uploader: "MartinGarrix", abr: 160 },
  sufficient: true,
  acceptable: true,
  durationDiff: 0,
  promisedBitrateKbps: 160,
  score: 200,
  authority: 3,
  nextAttemptAt: null,
  egressId: "direct",
  reasonCode: null,
  rejection: null,
  ...overrides,
});
const dzVerdict = (overrides = {}) => ({
  source: "deezer",
  outcome: "evaluated",
  best: { id: 2102633427, title: "Animals", artist: "Martin Garrix", duration: 304, isrc: "NLZ541300467", readable: true, link: "https://www.deezer.com/track/2102633427", score: 95, authority: 3 },
  sufficient: true,
  acceptable: true,
  durationDiff: 0,
  promisedBitrateKbps: 128,
  score: 95,
  authority: 3,
  nextAttemptAt: null,
  egressId: null,
  reasonCode: null,
  rejection: null,
  ...overrides,
});
const noMatchVerdict = (source, reasonCode) => ({
  source,
  outcome: "evaluated",
  best: null,
  sufficient: false,
  acceptable: false,
  durationDiff: null,
  promisedBitrateKbps: source === "deezer" ? 128 : null,
  score: null,
  authority: null,
  nextAttemptAt: null,
  egressId: null,
  reasonCode,
  rejection: "sin match",
});
const limitedVerdict = (nextAttemptAt) => ({
  source: "youtube",
  outcome: "limited",
  best: null,
  sufficient: false,
  acceptable: false,
  durationDiff: null,
  promisedBitrateKbps: null,
  score: null,
  authority: null,
  nextAttemptAt,
  egressId: "direct",
  reasonCode: "YOUTUBE_EGRESS_LIMITED",
  rejection: null,
});
const infraVerdict = (source, outcome, reasonCode) => ({
  source,
  outcome,
  best: null,
  sufficient: false,
  acceptable: false,
  durationDiff: null,
  promisedBitrateKbps: source === "deezer" ? 128 : null,
  score: null,
  authority: null,
  nextAttemptAt: null,
  egressId: null,
  reasonCode,
  rejection: null,
});

const botCheckError = () =>
  new AppError("Sign in to confirm you're not a bot", "YOUTUBE_EGRESS_LIMITED");

// Fake YouTube con la forma del contrato SourceModule.
const makeYoutubeFake = ({ searchByTitle = {}, downloadFn = null, commitThrows = false } = {}) => {
  const calls = { search: [], download: [], commit: [], invalidate: 0, retag: 0 };
  return {
    calls,
    youtubeConcurrency: () => 1,
    retagAudio: () => {
      calls.retag++;
    },
    search: async (meta) => {
      calls.search.push(meta.title);
      const v = searchByTitle[meta.title];
      if (typeof v === "function") return v(meta);
      return v ?? ytVerdict();
    },
    downloadCandidate: async (candidate, stagingDir, meta) => {
      calls.download.push(candidate.id);
      if (typeof downloadFn === "function") return downloadFn(candidate, stagingDir, meta);
      const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.opus`);
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.writeFileSync(file, "fake-opus");
      return {
        file,
        verification: { bitrateKbps: 140, duration: meta.duration ?? 304 },
        authority: 3,
        cover: null,
        candidate,
      };
    },
    commit: async (stagedFile, destination) => {
      calls.commit.push(path.basename(stagedFile));
      if (commitThrows) throw new AppError("commit roto", "COMMIT_FAILED");
      fs.mkdirSync(destination, { recursive: true });
      const file = path.join(destination, path.basename(stagedFile));
      fs.renameSync(stagedFile, file);
      return { file };
    },
    invalidateSearchCache: () => {
      calls.invalidate++;
      return 1;
    },
  };
};

// Fake Deezer (music_dir = staging de Deemix, como el módulo real).
const makeDeezerFake = ({ enabled = true, staging, searchByTitle = {}, downloadFn = null } = {}) => {
  const calls = { search: [], download: [], commit: [] };
  return {
    calls,
    isEnabled: () => enabled,
    musicDir: () => staging,
    search: async (meta) => {
      calls.search.push(meta.title);
      const v = searchByTitle[meta.title];
      if (typeof v === "function") return v(meta);
      return v ?? dzVerdict();
    },
    downloadCandidate: async (candidate, stagingDir, meta) => {
      calls.download.push(candidate.id);
      if (typeof downloadFn === "function") return downloadFn(candidate, stagingDir, meta);
      const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.mp3`);
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.writeFileSync(file, "fake-mp3");
      return { file, bitrateKbps: 131, duration: meta.duration ?? 304, candidate };
    },
    commit: async (stagedFile, destination, meta) => {
      calls.commit.push(path.basename(stagedFile));
      fs.mkdirSync(destination, { recursive: true });
      const file = path.join(destination, `${meta.artist} - ${meta.title}.mp3`);
      fs.copyFileSync(stagedFile, file);
      return { file };
    },
  };
};

// Fake SoundCloud (2º nivel): searchCandidates + downloadCandidate.
const makeSoundcloudFake = ({ enabled = true, candidatesByTitle = {}, downloadFn = null } = {}) => {
  const calls = { searchCandidates: [], download: [], commit: [] };
  return {
    calls,
    isEnabled: () => enabled,
    searchCandidates: async (artist, title) => {
      calls.searchCandidates.push(title);
      const v = candidatesByTitle[title];
      if (typeof v === "function") return v(artist, title);
      return v ?? [];
    },
    downloadCandidate: async (candidate, stagingDir, meta) => {
      calls.download.push(candidate.id);
      if (typeof downloadFn === "function") return downloadFn(candidate, stagingDir, meta);
      const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.mp3`);
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.writeFileSync(file, "fake-mp3");
      return { file, bitrateKbps: 129, duration: meta.duration ?? 304, candidate, score: 180, authority: 2 };
    },
    commit: async (stagedFile, destination) => {
      calls.commit.push(path.basename(stagedFile));
      fs.mkdirSync(destination, { recursive: true });
      const file = path.join(destination, path.basename(stagedFile));
      fs.renameSync(stagedFile, file);
      return { file };
    },
  };
};

const makeLyricsFake = () => ({
  saveLrc: async (artist, title, dir, base) => {
    const p = path.join(dir, `${base}.lrc`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(p, "[00:01.00] la la\n");
    return { provider: "test", path: p };
  },
});
const lyricsMissingCacheFake = { remove: () => {}, set: () => {}, get: () => null };

const stubConfig = (overrides = {}) => {
  const values = {
    "orchestrator.enabled": true,
    "orchestrator.parallel_evaluation": true,
    "orchestrator.tier2_enabled": true,
    "orchestrator.tier2_min_primary_failures": 2,
    "orchestrator.tier2_max_tracks_per_run": 50,
    "orchestrator.max_download_attempts_per_track": 2,
    "deezer_rescue.enabled": true,
    "soundcloud.enabled": true,
    "soundcloud.max_download_attempts": 2,
    ...overrides,
  };
  return { get: (key, def) => (key in values && values[key] !== undefined ? values[key] : def) };
};

// Candidatos SoundCloud con la forma de parseSearchOutput (fixtures
// reales del 2026-12-27: Animals oficial 304.32 s y 304.251 s).
const scAnimalsCandidates = () => [
  { id: "aaa111", title: "Martin Garrix - Animals (Original Mix) OUT NOW!", duration: 304.32, uploader: "martingarrix", webpage_url: "https://soundcloud.com/martingarrix/martin-garrix-animals-original" },
  { id: "aaa222", title: "Animals", duration: 304.251, uploader: "martingarrixmusic", webpage_url: "https://soundcloud.com/martingarrixmusic/animals-original-mix" },
];

const runPhase = async (tracks, deps = {}) => {
  const destination = deps.destination ?? tmpDir("spo-par-dest-");
  const logDir = deps.logDir ?? tmpDir("spo-par-log-");
  const staging = deps.staging ?? tmpDir("spo-par-staging-");
  const notFoundReasons = deps.notFoundReasons ?? new Map();
  const notFoundReasonCodes = deps.notFoundReasonCodes ?? new Map();
  const recoveredFiles = new Set();
  const sourceByFile = new Map();
  const lyricsMap = new Map();
  const events = [];
  const result = await parallelOrchestratorPhase(tracks, {
    fallback: deps.fallback,
    deezerRescueDownloader: deps.deezer,
    soundcloudDownloader: deps.soundcloud,
    destination,
    lyricsFetcher: deps.lyrics ?? makeLyricsFake(),
    lyricsMissingCache: lyricsMissingCacheFake,
    recoveredFiles,
    sourceByFile,
    lyricsMap,
    coverMap: new Map(),
    plainLyricsMap: new Map(),
    lyricsMissingReasons: new Map(),
    notFoundReasons,
    notFoundReasonCodes,
    onProgress: (e) => events.push(e),
    signal: undefined,
    logDir,
    config: deps.config ?? stubConfig(deps.configOverrides ?? {}),
    ledger: deps.ledger ?? null,
    ...(deps.evalCeilings ? { evalCeilings: deps.evalCeilings } : {}),
  });
  return {
    result,
    notFoundReasons,
    notFoundReasonCodes,
    recoveredFiles,
    sourceByFile,
    lyricsMap,
    events,
    destination,
    logDir,
    staging,
  };
};

describe("Orquestador paralelo: apagado y cableado", () => {
  it("14. Orquestador apagado (default): buildPipeline no crea ledger (comportamiento idéntico a la base)", async () => {
    const dir = tmpDir("spo-par-pipeline-");
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        // Sin paths.cache: en el CLI cae a paths.log y el ledger vive ahí.
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
      }),
    );
    const config = new Config({ configPath });
    assert.equal(config.get("orchestrator.enabled"), false);
    const ctx = await buildPipeline(
      ["https://open.spotify.com/playlist/4WSGIDmu13ZWEwhdjkprCQ"],
      { config, deps: { skipDependencyChecks: true } },
    );
    assert.equal(ctx.ledger, null);
    assert.equal(ctx.ledgerPath, null);
    assert.equal(fs.existsSync(path.join(dir, "l", "source-reliability.json")), false);

    const configPath2 = path.join(dir, "config2.json");
    fs.writeFileSync(
      configPath2,
      JSON.stringify({
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
        orchestrator: { enabled: true },
      }),
    );
    const config2 = new Config({ configPath: configPath2 });
    const ctx2 = await buildPipeline(
      ["https://open.spotify.com/playlist/4WSGIDmu13ZWEwhdjkprCQ"],
      { config: config2, deps: { skipDependencyChecks: true } },
    );
    assert.ok(ctx2.ledger);
    assert.equal(ctx2.ledgerPath, path.join(dir, "l", "source-reliability.json"));
  });
});

describe("Orquestador paralelo: evaluación y decisión", () => {
  it("15. Evaluación paralela sin descarga: YouTube limited, Deezer gana; docker/exec solo para la ganadora (YouTube no descarga)", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(new Date(Date.now() + 2 * 3600_000).toISOString()) },
    });
    const dz = makeDeezerFake({ staging });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result, recoveredFiles, destination, logDir, events } = await runPhase(
      [mkTrack()],
      { fallback: yt, deezer: dz, soundcloud: sc, staging },
    );
    assert.equal(result.recovered, 1);
    assert.equal(result.stillNotFoundTracks.length, 0);
    assert.equal(yt.calls.search.length, 1, "YouTube sí se evaluó");
    assert.equal(yt.calls.download.length, 0, "YouTube no descargó nada");
    assert.equal(dz.calls.download.length, 1, "Deezer descargó solo a la ganadora");
    assert.ok(fs.existsSync(path.join(destination, "Martin Garrix - Animals.mp3")));
    assert.equal(recoveredFiles.size, 1);
    assert.ok(fs.existsSync(path.join(destination, "Martin Garrix - Animals.lrc")));
    const records = JSON.parse(fs.readFileSync(path.join(logDir, "deezer-rescue.json"), "utf8"));
    assert.equal(records.length, 1);
    assert.equal(records[0].track, "Martin Garrix - Animals");
    assert.equal(records[0].deezerTrackId, 2102633427);
    const okEvent = events.find((e) => e.type === "track" && e.track.status === "ok");
    assert.equal(okEvent.track.source, "deezer");
  });

  it("15b. Evaluación en serie (parallel_evaluation=false): misma decisión, mismo ganador", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(new Date(Date.now() + 2 * 3600_000).toISOString()) },
    });
    const dz = makeDeezerFake({ staging });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result } = await runPhase([mkTrack()], {
      fallback: yt,
      deezer: dz,
      soundcloud: sc,
      staging,
      config: stubConfig({ "orchestrator.parallel_evaluation": false }),
    });
    assert.equal(result.recovered, 1);
    assert.equal(yt.calls.download.length, 0);
    assert.equal(dz.calls.download.length, 1);
  });

  it("16. Ganador YouTube que bot-checkea → subcampeón Deezer en la misma corrida; la siguiente pista sigue evaluándose por Deezer", async () => {
    const staging = tmpDir("spo-par-staging-");
    const nextAttemptAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const yt = makeYoutubeFake({
      downloadFn: (candidate, stagingDir, meta) => {
        if (meta.title === "Animals") throw botCheckError();
        const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.opus`);
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(file, "fake-opus");
        return { file, verification: { bitrateKbps: 140, duration: meta.duration ?? 304 }, authority: 3, cover: null, candidate };
      },
    });
    const dz = makeDeezerFake({
      staging,
      downloadFn: (candidate, stagingDir, meta) => {
        if (meta.title === "Las Manos Quietas - 85 Versión") {
          throw new AppError("Deezer: audio inválido (bitrate 40 kbps < 96 kbps).", "DEEZER_BAD_AUDIO");
        }
        const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.mp3`);
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(file, "fake-mp3");
        return { file, bitrateKbps: 131, duration: meta.duration ?? 222, candidate };
      },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    // Motivo YouTube preexistente para Animals: al rescatarse se borra.
    const notFoundReasons = new Map([["Martin Garrix - Animals", "YouTube limitado por bot-check"]]);
    const notFoundReasonCodes = new Map([
      ["Martin Garrix - Animals", { reasonCode: "YOUTUBE_EGRESS_LIMITED", retryAfterSec: 7200, nextAttemptAt, egressId: "direct" }],
    ]);
    const tracks = [
      mkTrack(),
      mkTrack({
        name: "Las Manos Quietas - 85 Versión",
        artists: ["Carlos Pérez"],
        artist: "Carlos Pérez",
        duration: 222,
        song_id: "spotify:track:lasmanos",
      }),
    ];
    // Las Manos: YouTube solo aceptable, Deezer suficiente → gana
    // Deezer con subcampeón YouTube; Deezer falla al descargar y
    // YouTube rescata.
    yt.search = async (meta) => {
      yt.calls.search.push(meta.title);
      if (meta.title === "Animals") return ytVerdict();
      return ytVerdict({ sufficient: false, acceptable: true, durationDiff: 1, score: 120 });
    };
    dz.search = async (meta) => {
      dz.calls.search.push(meta.title);
      if (meta.title === "Animals") return dzVerdict();
      return dzVerdict({
        best: { id: 3680789682, title: "Las Manos Quietas (85 Versión)", artist: "Carlos Pérez", duration: 222, isrc: "TCAGE2257592", readable: true, score: 95, authority: 3 },
        score: 95,
      });
    };
    const { result, notFoundReasonCodes: codes, destination, events } = await runPhase(tracks, {
      fallback: yt,
      deezer: dz,
      soundcloud: sc,
      staging,
      notFoundReasons,
      notFoundReasonCodes,
    });
    assert.equal(result.recovered, 2);
    assert.equal(result.stillNotFoundTracks.length, 0);
    assert.equal(codes.has("Martin Garrix - Animals"), false, "el motivo YouTube se borra al rescatarse");
    assert.equal(codes.has("Carlos Pérez - Las Manos Quietas - 85 Versión"), false);
    assert.ok(fs.existsSync(path.join(destination, "Martin Garrix - Animals.mp3")));
    assert.ok(fs.existsSync(path.join(destination, "Carlos Pérez - Las Manos Quietas - 85 Versión.opus")), "YouTube rescata en .opus");
    assert.equal(yt.calls.invalidate, 1, "solo la descarga fallida de YouTube invalida el caché, una vez");
    const okEvents = events.filter((e) => e.type === "track" && e.track.status === "ok");
    assert.deepEqual(okEvents.map((e) => e.track.source).sort(), ["deezer", "official"]);
  });

  it("16b. Bot-check en la DESCARGA de YouTube (sin subcampeón): motivo YOUTUBE_EGRESS_LIMITED con la ventana del error, pista reintentable", async () => {
    const staging = tmpDir("spo-par-staging-");
    const logDir = tmpDir("spo-par-log-");
    const destination = tmpDir("spo-par-dest-");
    const nextAttemptAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const yt = makeYoutubeFake({
      downloadFn: () => {
        const err = botCheckError();
        err.nextAttemptAt = nextAttemptAt;
        throw err;
      },
    });
    // Deezer sin coincidencia: no hay subcampeón.
    const dz = makeDeezerFake({
      staging,
      searchByTitle: { "Animals": dzVerdict({ outcome: "evaluated", best: null, reasonCode: "DEEZER_NO_MATCH" }) },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result, notFoundReasonCodes, events } = await runPhase([mkTrack()], {
      fallback: yt,
      deezer: dz,
      soundcloud: sc,
      logDir,
      destination,
    });
    assert.equal(result.recovered, 0);
    assert.equal(result.stillNotFoundTracks.length, 1);
    const entry = notFoundReasonCodes.get("Martin Garrix - Animals");
    assert.equal(entry.reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.equal(entry.nextAttemptAt, nextAttemptAt, "la ventana es la del error de descarga");
    assert.equal(entry.youtubeRetryable, true);
    assert.equal(result.orchestratorStats.youtubeRetryable, 1);
    assert.equal(events.filter((e) => e.type === "track" && e.track.status === "failed").length, 0, "sin evento failed: la pista espera, no falló");
  });

  it("17. Destino intacto sin commit: descarga fallida no escribe en destino; commit roto tampoco deja archivo ni staging", async () => {
    const staging = tmpDir("spo-par-staging-");
    const dz = makeDeezerFake({
      staging,
      downloadFn: (candidate, stagingDir, meta) => {
        const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.mp3`);
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(file, "fake-mp3");
        throw new AppError("Deezer: audio inválido (bitrate 40 kbps < 96 kbps).", "DEEZER_BAD_AUDIO");
      },
    });
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(new Date(Date.now() + 2 * 3600_000).toISOString()) },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    const destA = tmpDir("spo-par-dest-");
    const rA = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, destination: destA,
    });
    assert.equal(rA.result.recovered, 0);
    assert.deepEqual(fs.readdirSync(destA), [], "destino vacío tras descarga fallida");
    // Con espera activa de YouTube, el motivo que manda es la espera
    // (R4), no el fallo de Deezer: la pista es reintentable.
    assert.equal(rA.notFoundReasonCodes.get("Martin Garrix - Animals").reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.equal(rA.notFoundReasonCodes.get("Martin Garrix - Animals").youtubeRetryable, true);

    // Commit roto: la descarga llegó al temporal pero no a destino.
    const yt2 = makeYoutubeFake({ commitThrows: true });
    const dz2 = makeDeezerFake({
      staging,
      searchByTitle: { Animals: () => noMatchVerdict("deezer", "DEEZER_NO_MATCH") },
    });
    const destB = tmpDir("spo-par-dest-");
    const logB = tmpDir("spo-par-log-");
    const rB = await runPhase([mkTrack()], {
      fallback: yt2, deezer: dz2, soundcloud: sc, staging, destination: destB, logDir: logB,
    });
    assert.equal(rB.result.recovered, 0);
    assert.deepEqual(fs.readdirSync(destB), [], "destino vacío tras commit roto");
    assert.deepEqual(
      fs.readdirSync(logB).filter((f) => f.startsWith(".staging-")),
      [],
      "sin temporales huérfanos en el log",
    );
  });

  it("18. Motivo que manda: espera activa de YouTube + DEEMIX_DOWN → YOUTUBE_EGRESS_LIMITED con el mismo nextAttemptAt; sin evento failed", async () => {
    const staging = tmpDir("spo-par-staging-");
    const nextAttemptAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(nextAttemptAt) },
    });
    const dz = makeDeezerFake({
      staging,
      searchByTitle: { Animals: () => infraVerdict("deezer", "down", "DEEMIX_DOWN") },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result, notFoundReasonCodes: codes, events } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging,
    });
    assert.equal(result.recovered, 0);
    const entry = codes.get("Martin Garrix - Animals");
    assert.equal(entry.reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.equal(entry.nextAttemptAt, nextAttemptAt);
    assert.equal(entry.youtubeRetryable, true);
    assert.equal(result.orchestratorStats.youtubeRetryable, 1);
    const failedEvents = events.filter((e) => e.type === "track" && e.track.status === "failed");
    assert.equal(failedEvents.length, 0, "con espera activa no se emite failed (la pista espera, no falló)");
  });

  it("19. waiting_window con datos: 1 pendiente reintentable + 1 terminal → solo la primera cuenta como reintentable", async () => {
    const staging = tmpDir("spo-par-staging-");
    const nextAttemptAt = new Date(Date.now() + 2 * 3600_000).toISOString();
    const yt = makeYoutubeFake({
      searchByTitle: {
        Animals: () => limitedVerdict(nextAttemptAt),
        "Las Manos Quietas - 85 Versión": () => noMatchVerdict("youtube", "YTDLP_NO_MATCH"),
      },
    });
    const dz = makeDeezerFake({
      staging,
      searchByTitle: {
        Animals: () => infraVerdict("deezer", "down", "DEEMIX_DOWN"),
        "Las Manos Quietas - 85 Versión": () => noMatchVerdict("deezer", "DEEZER_NO_MATCH"),
      },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    const tracks = [
      mkTrack(),
      mkTrack({
        name: "Las Manos Quietas - 85 Versión",
        artists: ["Carlos Pérez"],
        artist: "Carlos Pérez",
        duration: 222,
        song_id: "spotify:track:lasmanos",
      }),
    ];
    const { result, notFoundReasonCodes: codes } = await runPhase(tracks, {
      fallback: yt, deezer: dz, soundcloud: sc, staging,
    });
    assert.equal(result.recovered, 0);
    assert.equal(result.orchestratorStats.youtubeRetryable, 1);
    const a = codes.get("Martin Garrix - Animals");
    const b = codes.get("Carlos Pérez - Las Manos Quietas - 85 Versión");
    assert.equal(a.youtubeRetryable, true);
    assert.equal(a.reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.equal(b.youtubeRetryable, false);
    assert.equal(b.reasonCode, "DEEZER_NO_MATCH");
  });
});

describe("Orquestador paralelo: 2º nivel (SoundCloud)", () => {
  const tier2Setup = (ledgerFailures, { scCandidates = scAnimalsCandidates, scDownloadFn = null } = {}) => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => infraVerdict("youtube", "timeout", "TRACK_SEARCH_TIMEOUT") },
    });
    const dz = makeDeezerFake({
      staging,
      searchByTitle: { Animals: () => noMatchVerdict("deezer", "DEEZER_NO_MATCH") },
    });
    const sc = makeSoundcloudFake({
      candidatesByTitle: { Animals: scCandidates },
      downloadFn: scDownloadFn,
    });
    const ledger = emptyLedger();
    for (let i = 0; i < ledgerFailures; i++) bumpPrimaryFailures(ledger, "spotify:track:animals");
    return { staging, yt, dz, sc, ledger };
  };

  it("20a. primaryFailures 2 → SoundCloud evaluado en la misma corrida y rescata", async () => {
    const { staging, yt, dz, sc, ledger } = tier2Setup(2);
    const { result } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, ledger,
    });
    assert.equal(result.recovered, 1);
    assert.equal(result.orchestratorStats.tier2Tracks, 1);
    assert.equal(sc.calls.searchCandidates.length, 1);
    assert.equal(sc.calls.download.length, 1);
  });

  it("20b. primaryFailures 1 → SoundCloud NO se evalúa; la pista queda pendiente", async () => {
    const { staging, yt, dz, sc, ledger } = tier2Setup(1);
    const { result, notFoundReasonCodes: codes } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, ledger,
    });
    assert.equal(result.recovered, 0);
    assert.equal(result.orchestratorStats.tier2Tracks, 0);
    assert.equal(sc.calls.searchCandidates.length, 0);
    assert.equal(codes.get("Martin Garrix - Animals").youtubeRetryable, false);
  });

  it("20c. Presupuesto tier2_max_tracks_per_run: con 2 pistas que cumplen, solo la de mayor primaryFailures entra", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: {
        Animals: () => infraVerdict("youtube", "timeout", "TRACK_SEARCH_TIMEOUT"),
        "Las Manos Quietas - 85 Versión": () => infraVerdict("youtube", "timeout", "TRACK_SEARCH_TIMEOUT"),
      },
    });
    const dz = makeDeezerFake({
      staging,
      searchByTitle: {
        Animals: () => noMatchVerdict("deezer", "DEEZER_NO_MATCH"),
        "Las Manos Quietas - 85 Versión": () => noMatchVerdict("deezer", "DEEZER_NO_MATCH"),
      },
    });
    const sc = makeSoundcloudFake({ candidatesByTitle: { Animals: scAnimalsCandidates } });
    const ledger = emptyLedger();
    bumpPrimaryFailures(ledger, "spotify:track:lasmanos");
    bumpPrimaryFailures(ledger, "spotify:track:lasmanos");
    bumpPrimaryFailures(ledger, "spotify:track:animals");
    bumpPrimaryFailures(ledger, "spotify:track:animals");
    bumpPrimaryFailures(ledger, "spotify:track:animals");
    const tracks = [
      mkTrack(),
      mkTrack({
        name: "Las Manos Quietas - 85 Versión",
        artists: ["Carlos Pérez"],
        artist: "Carlos Pérez",
        duration: 222,
        song_id: "spotify:track:lasmanos",
      }),
    ];
    const { result, notFoundReasonCodes: codes } = await runPhase(tracks, {
      fallback: yt,
      deezer: dz,
      soundcloud: sc,
      staging,
      ledger,
      config: stubConfig({ "orchestrator.tier2_max_tracks_per_run": 1 }),
    });
    assert.equal(result.recovered, 1, "solo Animals (3 fallos) entró al 2º nivel");
    assert.equal(sc.calls.searchCandidates.length, 1);
    assert.equal(sc.calls.searchCandidates[0], "Animals");
    assert.equal(codes.has("Carlos Pérez - Las Manos Quietas - 85 Versión"), true, "Las Manos queda pendiente sin evaluar SoundCloud");
  });

  it("20d. Doble terminal en la misma corrida (YouTube NO_MATCH + Deezer NO_MATCH) activa el 2º nivel ya, con primaryFailures 0", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => noMatchVerdict("youtube", "YTDLP_NO_MATCH") },
    });
    const dz = makeDeezerFake({
      staging,
      searchByTitle: { Animals: () => noMatchVerdict("deezer", "DEEZER_NO_MATCH") },
    });
    const sc = makeSoundcloudFake({ candidatesByTitle: { Animals: scAnimalsCandidates } });
    const ledger = emptyLedger();
    const { result } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, ledger,
    });
    assert.equal(result.recovered, 1);
    assert.equal(result.orchestratorStats.tier2Tracks, 1);
    assert.equal(sc.calls.searchCandidates.length, 1);
  });

  it("20e. DRM por candidato: se salta al siguiente aceptable y rescata", async () => {
    let first = true;
    const { staging, yt, dz, sc, ledger } = tier2Setup(2, {
      scDownloadFn: (candidate, stagingDir, meta) => {
        if (first) {
          first = false;
          const drm = new AppError("SoundCloud: pista con DRM, sin audio descargable.", "SOUNDCLOUD_DRM");
          drm.noRetry = true;
          throw drm;
        }
        const file = path.join(stagingDir, `${meta.artist} - ${meta.title}.mp3`);
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.writeFileSync(file, "fake-mp3");
        return { file, bitrateKbps: 129, duration: meta.duration ?? 304, candidate, score: 180, authority: 2 };
      },
    });
    const { result } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, ledger,
    });
    assert.equal(result.recovered, 1);
    assert.equal(sc.calls.download.length, 2, "DRM salta al siguiente aceptable");
  });
});

describe("Orquestador paralelo: techos y completeTrack", () => {
  it("21. Timeout: búsqueda Deezer que nunca resuelve → timeout en su techo; YouTube sigue ganando; destino con el archivo", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake();
    const dz = makeDeezerFake({
      staging,
      searchByTitle: { Animals: () => new Promise(() => {}) },
    });
    const sc = makeSoundcloudFake({ enabled: false });
    const started = Date.now();
    const { result, destination } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging, evalCeilings: { deezer: 50 },
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10_000, `la fase no debe colgarse esperando a Deezer (tardó ${elapsed}ms)`);
    assert.equal(result.recovered, 1);
    assert.equal(dz.calls.search.length, 1, "Deezer sí se evaluó (y agotó su techo)");
    assert.ok(fs.existsSync(path.join(destination, "Martin Garrix - Animals.opus")));
  });

  it("22. completeTrack: rescatada por Deezer aparece en recoveredFiles, con .lrc y en logs/deezer-rescue.json", async () => {
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(new Date(Date.now() + 2 * 3600_000).toISOString()) },
    });
    const dz = makeDeezerFake({ staging });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result, recoveredFiles, lyricsMap, destination, logDir } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging,
    });
    assert.equal(result.recovered, 1);
    const file = path.join(destination, "Martin Garrix - Animals.mp3");
    assert.ok(recoveredFiles.has(file));
    assert.ok(fs.existsSync(path.join(destination, "Martin Garrix - Animals.lrc")));
    assert.equal(lyricsMap.get("Martin Garrix - Animals.mp3"), "test");
    const records = JSON.parse(fs.readFileSync(path.join(logDir, "deezer-rescue.json"), "utf8"));
    assert.equal(records[0].bitrateKbps, 131);
    assert.equal(records[0].duration, 304);
    assert.equal(records[0].score, 95);
  });

  it("22b. quality-report.json marca source: 'deezer' por pista (f) — sourceByFile de la fase", async () => {
    const { buildQualityReport, formatQualityReport } = await import("../src/report/qualityReport.js");
    const staging = tmpDir("spo-par-staging-");
    const yt = makeYoutubeFake({
      searchByTitle: { Animals: () => limitedVerdict(new Date(Date.now() + 2 * 3600_000).toISOString()) },
    });
    const dz = makeDeezerFake({ staging });
    const sc = makeSoundcloudFake({ enabled: false });
    const { result, sourceByFile, destination } = await runPhase([mkTrack()], {
      fallback: yt, deezer: dz, soundcloud: sc, staging,
    });
    assert.equal(result.recovered, 1);
    assert.deepEqual(sourceByFile.get("Martin Garrix - Animals.mp3"), { source: "deezer", score: 95 });
    const report = await buildQualityReport({
      musicDir: destination,
      runFiles: ["Martin Garrix - Animals.mp3"],
      libraryFiles: ["Martin Garrix - Animals.mp3"],
      probeFile: async () => ({ codec: "mp3", bitrateKbps: 131, duration: 304 }),
      sourceByFile,
    });
    assert.equal(report.run.details[0].source, "deezer");
    assert.equal(report.run.details[0].score, 95);
    assert.equal(report.run.sources.deezer, 1);
    assert.match(formatQualityReport(report), /Fuentes: deezer 1/);
  });
});

describe("Runner + reporte (DESIGN §2.13 (f))", () => {
  it("23a. shouldWaitForEgress: solo espera si hay pista reintentable con código de egress; sin el campo, conducta anterior", async () => {
    const { shouldWaitForEgress } = await import("../server/lib/runner.js");
    const egress = { reasonCode: "YOUTUBE_EGRESS_LIMITED", nextAttemptAt: new Date(Date.now() + 3600_000).toISOString() };
    // Reintentable + código de egress → espera.
    assert.equal(shouldWaitForEgress({
      tracks: [{ reasonCode: "YOUTUBE_EGRESS_LIMITED", youtubeRetryable: true }],
      egressWait: egress,
    }), true);
    // Reintentable + motivo terminal → no espera (el egress no es el motivo).
    assert.equal(shouldWaitForEgress({
      tracks: [{ reasonCode: "DEEZER_NO_MATCH", youtubeRetryable: true }],
      egressWait: egress,
    }), false);
    // No reintentable aunque el summary diga egress → no espera.
    assert.equal(shouldWaitForEgress({
      tracks: [{ reasonCode: "DEEZER_NO_MATCH", youtubeRetryable: false }],
      egressWait: egress,
    }), false);
    // Sin el campo (jobs viejos / legacy): código de egress en la pista → espera.
    assert.equal(shouldWaitForEgress({
      tracks: [{ reasonCode: "YOUTUBE_EGRESS_LIMITED" }],
    }), true);
    // Sin el campo: código de egress en el summary → espera.
    assert.equal(shouldWaitForEgress({ tracks: [], egressWait: egress }), true);
    // Sin el campo y sin egress → no espera.
    assert.equal(shouldWaitForEgress({ tracks: [{ reasonCode: "DEEZER_NO_MATCH" }] }), false);
  });

  it("23b. buildJobReport: el summary trae orchestrator + youtubeRetryable y cada pista su youtubeRetryable", async () => {
    const { buildJobReport } = await import("../server/lib/runner.js");
    const dir = tmpDir("spo-par-report-");
    const nextAttemptAt = new Date(Date.now() + 3600_000).toISOString();
    fs.writeFileSync(
      path.join(dir, "last-run.json"),
      JSON.stringify({
        summary: {
          orchestrator: { enabled: true, decisions: 2, tier2Tracks: 1 },
          youtubeRetryable: 1,
          deezerRescued: 1,
        },
        perJob: [{ metadataTracks: [
          { name: "Animals", artists: ["Martin Garrix"] },
          { name: "Las Manos Quietas - 85 Versión", artists: ["Carlos Pérez"] },
        ] }],
        missingTracks: [
          { name: "Animals", artists: ["Martin Garrix"], reasonCode: "YOUTUBE_EGRESS_LIMITED", retryAfterSec: 3600, nextAttemptAt, egressId: "warp", youtubeRetryable: true },
          { name: "Las Manos Quietas - 85 Versión", artists: ["Carlos Pérez"], reasonCode: "DEEZER_NO_MATCH", youtubeRetryable: false },
        ],
      }),
    );
    const { summary, tracks } = buildJobReport(dir, []);
    assert.deepEqual(summary.orchestrator, { enabled: true, decisions: 2, tier2Tracks: 1 });
    assert.equal(summary.youtubeRetryable, 1);
    assert.equal(summary.deezerRescued, 1);
    assert.equal(tracks.find((t) => t.title === "Animals").youtubeRetryable, true);
    assert.equal(tracks.find((t) => t.title === "Animals").reasonCode, "YOUTUBE_EGRESS_LIMITED");
    assert.equal(tracks.find((t) => t.title === "Las Manos Quietas - 85 Versión").youtubeRetryable, false);
    // Sin el campo (reporte viejo): null y el summary no cambia de forma.
    fs.writeFileSync(
      path.join(dir, "last-run.json"),
      JSON.stringify({
        perJob: [{ metadataTracks: [{ name: "Animals", artists: ["Martin Garrix"] }] }],
        missingTracks: [{ name: "Animals", artists: ["Martin Garrix"], reasonCode: "YOUTUBE_EGRESS_LIMITED" }],
      }),
    );
    const old = buildJobReport(dir, []);
    assert.equal(old.tracks[0].youtubeRetryable, null);
    assert.equal(old.summary.orchestrator, undefined);
    assert.equal(old.summary.youtubeRetryable, undefined);
  });

  it("23c. summarizeQuality cuenta fuentes; buildQualityReport estampa source + score por pista", async () => {
    const { summarizeQuality, buildQualityReport } = await import("../src/report/qualityReport.js");
    const summary = summarizeQuality([
      { file: "A.mp3", source: "deezer" },
      { file: "B.opus", source: "official" },
      { file: "C.opus" },
    ]);
    assert.deepEqual(summary.sources, { deezer: 1, official: 1, unknown: 1 });
    const dir = tmpDir("spo-par-quality-");
    fs.writeFileSync(path.join(dir, "A.mp3"), "x");
    const report = await buildQualityReport({
      musicDir: dir,
      runFiles: ["A.mp3"],
      libraryFiles: ["A.mp3"],
      probeFile: async () => ({ codec: "mp3", bitrateKbps: 131, duration: 304 }),
      sourceByFile: new Map([["A.mp3", { source: "deezer", score: 95 }]]),
    });
    assert.equal(report.run.details[0].source, "deezer");
    assert.equal(report.run.details[0].score, 95);
    // Sin sourceByFile: unknown, sin romper la forma anterior.
    const report2 = await buildQualityReport({
      musicDir: dir,
      runFiles: ["A.mp3"],
      libraryFiles: ["A.mp3"],
      probeFile: async () => ({ codec: "mp3", bitrateKbps: 131, duration: 304 }),
    });
    assert.equal(report2.run.details[0].source, "unknown");
    assert.equal(report2.run.details[0].score, null);
    assert.equal(report2.run.sources.unknown, 1);
  });
});
