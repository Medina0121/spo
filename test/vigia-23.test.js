// [#MEJORAS-23] Vigía v1: diff, siembra, quitadas sin borrar,
// backoff, metadata que falla sin tocar estado y quality con
// reutilizadas separadas. Sin red: metadata/descarga/reloj fakes.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Config } from "../src/config.js";
import { run } from "../src/orchestrator.js";
import { parseCliArgs } from "../src/audit/runAudit.js";
import {
  backoffDaysForAttempt,
  diffPlaylist,
  loadWatchState,
  runWatch,
} from "../src/watch/watch.js";
import { buildQualityReport, formatQualityReport } from "../src/report/qualityReport.js";

const PLAYLIST = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";

const makeTrack = (overrides = {}) => ({
  name: "Mis Ojos Lloran Por Ti",
  artists: ["Big Boy", "Angel Lopez"],
  artist: "Big Boy",
  duration: 200,
  song_id: "song-bigboy",
  list_name: "In",
  ...overrides,
});

const makeEnv = ({ playlists = [] } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-watch-"));
  const musicDir = path.join(dir, "music");
  const logDir = path.join(dir, "logs");
  fs.mkdirSync(path.join(musicDir, "In"), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const values = {
    "paths.music": musicDir,
    "paths.log": logDir,
    "paths.cache": "",
    "watch.playlists": playlists,
  };
  const config = { get: (key, fallback) => values[key] ?? fallback };
  return { dir, musicDir, logDir, config };
};

const writeAudio = (musicDir, track, folder = "In") => {
  const name = `${track.artists.join(", ")} - ${track.name}.opus`;
  fs.mkdirSync(path.join(musicDir, folder), { recursive: true });
  fs.writeFileSync(path.join(musicDir, folder, name), "audio");
  return path.join(folder, name);
};

// runFn fake: registra onlySongIds, crea el archivo de las pistas
// que "descarga" y reporta missingTracks para las que fallan.
const makeRunFn = ({ musicDir, tracks, failKeys = new Set() }) => {
  const calls = [];
  const runFn = async (urls, opts) => {
    calls.push({ urls, onlySongIds: [...opts.onlySongIds] });
    const missingTracks = [];
    let reused = 0;
    for (const track of tracks) {
      if (!opts.onlySongIds.has(track.song_id)) continue;
      if (failKeys.has(track.song_id)) {
        missingTracks.push({ key: track.song_id, song_id: track.song_id, name: track.name, reason: "SABR simulado" });
      } else {
        writeAudio(musicDir, track);
      }
    }
    return {
      exitCode: missingTracks.length ? 1 : 0,
      summary: { reused, reusedTracks: [], missingTracks },
    };
  };
  return { runFn, calls };
};

describe("vigía: diff y backoff puros", () => {
  it("diff separa nuevas, quitadas y sin cambio", () => {
    const seen = {
      "song-a": { song_id: "song-a", title: "A", artist: "X" },
      "song-b": { song_id: "song-b", title: "B", artist: "X" },
    };
    const tracks = [
      makeTrack({ song_id: "song-a", name: "A" }),
      makeTrack({ song_id: "song-c", name: "C" }),
    ];
    const { added, removed, unchanged } = diffPlaylist(seen, tracks);
    assert.deepEqual(added.map((t) => t.song_id), ["song-c"]);
    assert.deepEqual(removed.map((r) => r.song_id), ["song-b"]);
    assert.deepEqual(unchanged.map((t) => t.song_id), ["song-a"]);
  });

  it("backoff 1d, 3d, 7d y luego semanal", () => {
    assert.equal(backoffDaysForAttempt(1), 1);
    assert.equal(backoffDaysForAttempt(2), 3);
    assert.equal(backoffDaysForAttempt(3), 7);
    assert.equal(backoffDaysForAttempt(9), 7);
  });
});

describe("vigía: reconciliación", () => {
  it("siembra sin descargar lo presente y la segunda corrida es sin cambios", async () => {
    const { musicDir, logDir, config } = makeEnv();
    const track = makeTrack();
    writeAudio(musicDir, track);
    const { runFn, calls } = makeRunFn({ musicDir, tracks: [track] });
    const deps = { metadata: { fetch: async () => [track] }, runFn };

    const first = await runWatch([PLAYLIST], { config, deps });
    assert.equal(first.exitCode, 0);
    assert.equal(first.report.playlists[0].seeded, true);
    assert.equal(calls.length, 0, "todo presente: no se invoca descarga");

    const second = await runWatch([PLAYLIST], { config, deps });
    assert.equal(second.exitCode, 0);
    assert.equal(second.report.playlists[0].unchanged, true);
    assert.equal(calls.length, 0);
    const state = loadWatchState(path.join(logDir, "watch-state.json"));
    assert.ok(state.playlists["playlist:59yYlQaqyjCwxtd87KdOWa"].seen["song-bigboy"]);
    assert.ok(fs.existsSync(path.join(logDir, "watch-report.json")));
  });

  it("nueva en Spotify se descarga solo esa; quitada se reporta una vez y no se borra", async () => {
    const { musicDir, config } = makeEnv();
    const old = makeTrack();
    const gone = makeTrack({ song_id: "song-gone", name: "La Que Se Fue" });
    writeAudio(musicDir, old);
    const goneFile = writeAudio(musicDir, gone);
    let current = [old, gone];
    const fresh = makeTrack({ song_id: "song-new", name: "La Nueva" });
    const { runFn, calls } = makeRunFn({ musicDir, tracks: [old, gone, fresh] });
    const deps = { metadata: { fetch: async () => current }, runFn };

    await runWatch([PLAYLIST], { config, deps });
    current = [old, fresh];
    const second = await runWatch([PLAYLIST], { config, deps });
    assert.equal(second.report.playlists[0].added, 1);
    assert.deepEqual(second.report.playlists[0].removed.map((r) => r.song_id), ["song-gone"]);
    assert.deepEqual(calls.at(-1).onlySongIds, ["song-new"]);
    assert.ok(fs.existsSync(path.join(musicDir, goneFile)), "quitada no se borra");

    const third = await runWatch([PLAYLIST], { config, deps });
    assert.deepEqual(third.report.playlists[0].removed, [], "no repite el aviso");
    assert.equal(third.report.playlists[0].unchanged, true);
  });

  it("faltante en disco aunque ya vista se repone solo esa", async () => {
    const { musicDir, config } = makeEnv();
    const track = makeTrack();
    const other = makeTrack({ song_id: "song-other", name: "Otra" });
    writeAudio(musicDir, track);
    writeAudio(musicDir, other);
    const { runFn, calls } = makeRunFn({ musicDir, tracks: [track, other] });
    const deps = { metadata: { fetch: async () => [track, other] }, runFn };
    await runWatch([PLAYLIST], { config, deps });
    fs.rmSync(path.join(musicDir, "In", "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti.opus"));
    const second = await runWatch([PLAYLIST], { config, deps });
    assert.deepEqual(calls.at(-1).onlySongIds, ["song-bigboy"]);
    assert.equal(second.report.playlists[0].downloaded, 1);
  });

  it("fallida entra en backoff: no reintenta antes, sí al vencer, éxito limpia", async () => {
    const { musicDir, logDir, config } = makeEnv();
    const track = makeTrack();
    const failKeys = new Set(["song-bigboy"]);
    const { runFn, calls } = makeRunFn({ musicDir, tracks: [track], failKeys });
    let now = new Date("2026-12-20T12:00:00Z");
    const deps = {
      metadata: { fetch: async () => [track] },
      runFn,
      now: () => now,
    };
    const first = await runWatch([PLAYLIST], { config, deps });
    assert.equal(first.exitCode, 1);
    assert.equal(first.report.playlists[0].failed[0].attempts, 1);
    assert.equal(first.report.playlists[0].failed[0].nextRetryAt, "2026-12-21T12:00:00.000Z");

    now = new Date("2026-12-20T18:00:00Z");
    const early = await runWatch([PLAYLIST], { config, deps });
    assert.equal(calls.length, 1, "backoff vigente: no reintenta");
    assert.equal(early.report.playlists[0].retryPending.length, 1);

    failKeys.clear();
    now = new Date("2026-12-21T12:00:01Z");
    const due = await runWatch([PLAYLIST], { config, deps });
    assert.equal(calls.length, 2, "vencido: reintenta");
    assert.equal(due.exitCode, 0);
    const state = loadWatchState(path.join(logDir, "watch-state.json"));
    assert.deepEqual(
      state.playlists["playlist:59yYlQaqyjCwxtd87KdOWa"].failed,
      {},
      "éxito limpia el registro",
    );
  });

  it("metadata que falla no toca el estado y sigue con la siguiente", async () => {
    const { musicDir, logDir, config } = makeEnv();
    const track = makeTrack();
    writeAudio(musicDir, track);
    const { runFn } = makeRunFn({ musicDir, tracks: [track] });
    await runWatch([PLAYLIST], {
      config,
      deps: { metadata: { fetch: async () => [track] }, runFn },
    });
    const stateBefore = fs.readFileSync(path.join(logDir, "watch-state.json"), "utf8");
    const other = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
    const result = await runWatch([PLAYLIST, other], {
      config,
      deps: {
        metadata: {
          fetch: async (url) => {
            if (url === PLAYLIST) throw new Error("Spotify no responde");
            return [track];
          },
        },
        runFn,
      },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.totals.metadataErrors, 1);
    const state = loadWatchState(path.join(logDir, "watch-state.json"));
    const before = JSON.parse(stateBefore);
    assert.deepEqual(
      state.playlists["playlist:59yYlQaqyjCwxtd87KdOWa"],
      before.playlists["playlist:59yYlQaqyjCwxtd87KdOWa"],
      "estado de la que falló intacto",
    );
    assert.ok(state.playlists["playlist:37i9dQZF1DXcBWIGoYBM5M"], "la siguiente sí reconcilia");
  });

  it("sin URLs ni config: error claro sin tocar nada", async () => {
    const { logDir, config } = makeEnv();
    await assert.rejects(
      () => runWatch([], { config, deps: {} }),
      /watch\.playlists/,
    );
    assert.equal(fs.existsSync(path.join(logDir, "watch-state.json")), false);
  });

  it("sin URLs usa watch.playlists de config", async () => {
    const { musicDir, config } = makeEnv({ playlists: [PLAYLIST] });
    const track = makeTrack();
    writeAudio(musicDir, track);
    const { runFn } = makeRunFn({ musicDir, tracks: [track] });
    const result = await runWatch([], {
      config,
      deps: { metadata: { fetch: async () => [track] }, runFn },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.totals.playlists, 1);
  });
});

describe("vigía: CLI y quality", () => {
  it("--watch se parsea y combinado con --audit el CLI sale con error", () => {
    const parsed = parseCliArgs(["--watch", PLAYLIST]);
    assert.equal(parsed.watch, true);
    assert.deepEqual(parsed.unknownFlags, []);
    let stderr = "";
    try {
      execFileSync(process.execPath, ["src/index.js", "--watch", "--audit"], {
        cwd: path.join(import.meta.dirname, ".."),
        encoding: "utf8",
      });
      assert.fail("debió salir con error");
    } catch (err) {
      stderr = String(err.stderr ?? "");
      assert.equal(err.status, 1);
    }
    assert.match(stderr, /--watch no se combina/);
  });

  it("quality separa reutilizadas de descargadas en JSON y texto", async () => {
    const { musicDir } = makeEnv();
    const reused = writeAudio(musicDir, makeTrack());
    const downloaded = writeAudio(
      musicDir,
      makeTrack({ song_id: "song-x", name: "Descargada" }),
    );
    const report = await buildQualityReport({
      musicDir,
      runFiles: [reused, downloaded],
      reusedFiles: [reused],
      libraryFiles: [reused, downloaded],
      probeFile: async () => ({ codec: "opus", bitrateKbps: 141, duration: 200, tags: {} }),
    });
    assert.equal(report.run.tracks, 2);
    assert.equal(report.run.downloaded, 1);
    assert.equal(report.run.reused, 1);
    assert.match(formatQualityReport(report), /Descargadas en esta corrida: 1 · reutilizadas: 1/);
  });

  it("run con onlySongIds solo procesa la pedida y reutiliza sin descargar", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-watch-run-"));
    const musicDir = path.join(dir, "music");
    const logDir = path.join(dir, "logs");
    fs.mkdirSync(path.join(musicDir, "Todo"), { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    const track = makeTrack();
    const other = makeTrack({ song_id: "song-other", name: "Otra Que No Va" });
    writeAudio(musicDir, track, "Todo");
    fs.writeFileSync(
      path.join(musicDir, "Todo", "Big Boy, Angel Lopez - Mis Ojos Lloran Por Ti.lrc"),
      "[00:00.00] a\n[00:01.00] b\n",
    );
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        paths: { music: musicDir, log: logDir },
        library: { reuse_local: true },
        watch: { playlists: [PLAYLIST] },
        spotify: {
          use_spotdl_download: false,
          sync_metadata: false,
          enrich_metadata_deezer: false,
          proxy: { enabled: false },
        },
        deezer: { enabled: false },
      }),
    );
    const downloads = [];
    const deps = {
      metadata: { fetch: async () => [track, other] },
      downloader: { download: async () => { throw new Error("spotdl no debe llamarse"); } },
      fallback: {
        searchAndDownload: async (fullName, destination) => {
          downloads.push(fullName);
          const file = path.join(destination, `${fullName}.opus`);
          fs.writeFileSync(file, "descargado");
          return { file, authority: 2, cover: null };
        },
        probeUrl: async () => null,
        retagAudio: () => ({}),
      },
      lyricsFetcher: {
        saveLrc: async (artist, title, destination, base) => {
          const lrcPath = path.join(destination, `${base}.lrc`);
          if (!fs.existsSync(lrcPath))
            fs.writeFileSync(lrcPath, "[00:00.00] a\n[00:01.00] b\n");
          return { provider: "lrclib", path: lrcPath };
        },
      },
      probeFile: async (file) => {
        const base = path.basename(file).replace(/\.[^.]+$/, "");
        const [artist, title] = base.split(" - ");
        return { duration: 201, bitrateKbps: 141, codec: "opus", tags: { title, artist, isrc: null } };
      },
      skipDependencyChecks: true,
    };
    const { exitCode, summary } = await run([PLAYLIST], {
      config: new Config({ configPath }),
      deps,
      onlySongIds: new Set(["song-bigboy"]),
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(downloads, [], "la no pedida no se descarga y la pedida se reutiliza");
    assert.equal(summary.totalPistas, 1);
    assert.equal(summary.reused, 1);
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.equal(report.summary.quality.run.downloaded, 0);
    assert.equal(report.summary.quality.run.reused, 1);
  });
});
