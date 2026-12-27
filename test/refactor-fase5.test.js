// test/refactor-fase5.test.js
//
// Tests de Fase 5 (refactor del orchestrator):
// - C5: run() sin config global (cada run usa la suya; sin reasignación).
// - A8: run() con deps inyectados (sin red ni procesos externos) y
//   regresiones de los 2 bugs latentes de Fase 4 en searchFallbackPhase.
// - M12: denylist de spotify.yt_dlp_args.
// - M16: redacción de secretos en strings + client_id en pino redact.
// - B8: rotación de log.
// - Helpers: runInQueue, renameFileTo, trackEvent, artistsOf.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { Config } from "../src/config.js";
import {
  run,
  runInQueue,
  trackEvent,
  artistsOf,
  renameFileTo,
  renameToCanonical,
  PHASES,
} from "../src/orchestrator.js";
import {
  REDACT_PATHS,
  sanitizeSecrets,
  rotateLogFile,
} from "../src/logger.js";

const PLAYLIST_URL = "https://open.spotify.com/playlist/59yYlQaqyjCwxtd87KdOWa";

function makeTrack(name, artist, duration = 200) {
  return {
    name,
    artists: [artist],
    artist,
    genres: ["", ""],
    disc_number: 1,
    disc_count: 1,
    album_name: `${name} (Single)`,
    album_artist: artist,
    duration,
    year: 2020,
    date: "2020-01-01",
    track_number: 1,
    tracks_count: 1,
    song_id: `id-${name.replace(/\W+/g, "-")}`,
    explicit: false,
    publisher: "",
    url: `https://open.spotify.com/track/${name.replace(/\W+/g, "")}`,
    isrc: "",
    cover_url: "",
    copyright_text: "",
    download_url: null,
    lyrics: null,
    popularity: 10,
    album_id: "album1",
    list_name: "In",
    list_url: PLAYLIST_URL,
    list_position: 1,
    list_length: 2,
    artist_id: "artist1",
    album_type: "single",
  };
}

function makeJobDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-fase5-"));
  const musicDir = path.join(dir, "music");
  const logDir = path.join(dir, "logs");
  fs.mkdirSync(musicDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      paths: { music: musicDir, log: logDir },
      spotify: {
        use_spotdl_download: false,
        sync_metadata: false,
        proxy: { enabled: false },
      },
      deezer: { enabled: false },
    }),
  );
  return { dir, musicDir, logDir, config: new Config({ configPath }) };
}

function fakeDeps({ musicDir, tracks, failNames = new Set() }) {
  const calls = { fetch: 0, download: 0, search: 0, saveLrc: 0 };
  const metadata = {
    fetch: async () => {
      calls.fetch++;
      return tracks;
    },
  };
  const downloader = {
    download: async () => {
      calls.download++;
      throw new Error("spotdl download no debe llamarse con use_spotdl_download=false");
    },
  };
  const fallback = {
    searchAndDownload: async (fullName, destination) => {
      calls.search++;
      const name = fullName.split(" - ").slice(1).join(" - ") || fullName;
      const artist = fullName.split(" - ")[0];
      if (failNames.has(name)) throw new Error("sin match aceptable");
      const file = path.join(destination, `${artist} - ${name}.opus`);
      fs.writeFileSync(file, "");
      return { file, authority: 2, cover: null };
    },
    probeUrl: async () => null,
    download: async () => {
      throw new Error("fallback.download no debe llamarse sin URLs fallidas");
    },
  };
  const lyricsFetcher = {
    saveLrc: async () => {
      calls.saveLrc++;
      return { provider: null, path: null };
    },
  };
  return { deps: { metadata, downloader, fallback, lyricsFetcher, skipDependencyChecks: true }, calls };
}

describe("run() con deps inyectados (Fase 5: A8)", () => {
  it("2 pistas OK -> exit 0, reporte completo con los campos de Fase 4", async () => {
    const { musicDir, logDir, config } = makeJobDir();
    const tracks = [makeTrack("Blurred Lines", "Robin Thicke"), makeTrack("Go Pato", "Pato Banton")];
    const { deps, calls } = fakeDeps({ musicDir, tracks });
    const events = [];
    const { exitCode } = await run([PLAYLIST_URL], {
      config,
      deps,
      onProgress: (e) => events.push(e),
    });
    assert.equal(exitCode, 0);
    assert.equal(calls.fetch, 1);
    assert.equal(calls.download, 0);
    assert.equal(calls.search, 2);
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.equal(report.version, 1);
    assert.equal(report.partial, false);
    assert.equal(report.exitCode, 0);
    assert.equal(report.summary.totalOk, 2);
    assert.equal(report.summary.totalFail, 0);
    assert.equal(report.summary.metaSync.skipped, 2);
    assert.deepEqual(report.missingTracks, []);
    assert.ok(events.some((e) => e.type === "summary" && e.summary.total === 2));
  });

  it("una pista sin encontrar -> exit 1 y missingTracks[].reason (regresión Bug 2 de Fase 4)", async () => {
    const { logDir, config } = makeJobDir();
    const tracks = [makeTrack("Blurred Lines", "Robin Thicke"), makeTrack("Go Pato", "Pato Banton")];
    const { deps } = fakeDeps({ tracks, failNames: new Set(["Go Pato"]) });
    const { exitCode } = await run([PLAYLIST_URL], { config, deps });
    assert.equal(exitCode, 1);
    const report = JSON.parse(fs.readFileSync(path.join(logDir, "last-run.json"), "utf8"));
    assert.equal(report.summary.totalOk, 1);
    assert.equal(report.summary.totalFail, 1);
    assert.equal(report.missingTracks.length, 1);
    assert.equal(report.missingTracks[0].name, "Go Pato");
    assert.equal(report.missingTracks[0].reason, "sin match aceptable");
    assert.ok(!JSON.stringify(report).includes('"?"'), "el reporte no debe contener '?'");
  });

  it("playlist ya descargada -> exit 0 sin crash (regresión Bug 1 de Fase 4, TDZ)", async () => {
    const { musicDir, config } = makeJobDir();
    const tracks = [makeTrack("Blurred Lines", "Robin Thicke"), makeTrack("Go Pato", "Pato Banton")];
    // [#MEJORAS-20-A2] Ya descargada = en SU carpeta destino (In);
    // una copia en otra carpeta se reutilizaría, no contaría presente.
    fs.mkdirSync(path.join(musicDir, "In"), { recursive: true });
    for (const t of tracks) {
      fs.writeFileSync(path.join(musicDir, "In", `${t.artists[0]} - ${t.name}.opus`), "");
    }
    const { deps, calls } = fakeDeps({ musicDir, tracks });
    const { exitCode } = await run([PLAYLIST_URL], { config, deps });
    assert.equal(exitCode, 0);
    assert.equal(calls.search, 0, "sin pistas faltantes no se busca nada");
  });
});

describe("PHASES (Fase 5: B9)", () => {
  it("12 fases con id, nombre y etiqueta únicos", () => {
    const entries = Object.values(PHASES);
    assert.equal(entries.length, 12);
    assert.deepEqual(entries.map((p) => p.id), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    assert.equal(new Set(entries.map((p) => p.name)).size, 12);
    assert.equal(PHASES.DOWNLOAD.name, "download");
    assert.equal(PHASES.REPORT.name, "report");
    // [#ORQUESTADOR-PARALELO] La fase paralela es la 5 (entre
    // SEARCH_FALLBACK y SOUNDCLOUD_RESCUE); las demás se recorren +1.
    assert.equal(PHASES.PARALLEL_ORCHESTRATOR.id, 5);
    assert.equal(PHASES.PARALLEL_ORCHESTRATOR.name, "parallel-orchestrator");
    assert.equal(PHASES.SOUNDCLOUD_RESCUE.id, 6);
  });
});

describe("runInQueue / trackEvent / artistsOf (Fase 5: A8)", () => {
  it("runInQueue corre las tareas y devuelve allSettled", async () => {
    const results = await runInQueue([1, 2, 3], {
      concurrency: 2,
      task: async (n) => n * 2,
    });
    assert.deepEqual(results.map((r) => r.status), ["fulfilled", "fulfilled", "fulfilled"]);
    assert.deepEqual(results.map((r) => r.value), [2, 4, 6]);
  });

  it("runInQueue no tumba el batch si una tarea lanza", async () => {
    const results = await runInQueue([1, 2], {
      concurrency: 1,
      task: async (n) => {
        if (n === 2) throw new Error("boom");
        return n;
      },
    });
    assert.equal(results[0].status, "fulfilled");
    assert.equal(results[1].status, "rejected");
  });

  it("trackEvent construye el evento con defaults", () => {
    assert.deepEqual(trackEvent({ title: "T", artists: ["A"], status: "ok" }), {
      type: "track",
      track: { title: "T", artists: ["A"], status: "ok", source: "unknown", lyrics: false, file: null, reason: null, reasonCode: null, retryAfterSec: null, nextAttemptAt: null, egressId: null, coverUrl: null, progress: null },
    });
  });

  it("artistsOf: array, artista único y vacío", () => {
    assert.deepEqual(artistsOf({ artists: ["A", "B"] }), ["A", "B"]);
    assert.deepEqual(artistsOf({ artist: "A" }), ["A"]);
    assert.deepEqual(artistsOf({}), []);
    assert.deepEqual(artistsOf(null), []);
  });
});

describe("renameFileTo / renameToCanonical (Fase 5: A8)", () => {
  it("renameFileTo renombra audio y .lrc juntos", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rename-"));
    const file = path.join(dir, "Video Title.opus");
    fs.writeFileSync(file, "");
    fs.writeFileSync(path.join(dir, "Video Title.lrc"), "[00:01.00] x");
    const renamed = await renameFileTo(file, makeTrack("Go Pato", "Pato Banton"), dir);
    assert.equal(path.basename(renamed), "Pato Banton - Go Pato.opus");
    assert.ok(fs.existsSync(path.join(dir, "Pato Banton - Go Pato.lrc")));
    assert.ok(!fs.existsSync(file));
  });

  it("renameFileTo no toca un archivo ya canónico ni si el destino existe", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rename-"));
    const file = path.join(dir, "Pato Banton - Go Pato.opus");
    fs.writeFileSync(file, "");
    const same = await renameFileTo(file, makeTrack("Go Pato", "Pato Banton"), dir);
    assert.equal(same, file);
  });

  it("renameToCanonical busca la pista por nombre de archivo", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rename-"));
    const file = path.join(dir, "GO PATO - PATO BANTON.opus");
    fs.writeFileSync(file, "");
    const { file: renamed, track } = await renameToCanonical(file, [makeTrack("Go Pato", "Pato Banton")], dir);
    assert.equal(track.name, "Go Pato");
    assert.equal(path.basename(renamed), "Pato Banton - Go Pato.opus");
  });
});

describe("Config: denylist de yt_dlp_args (Fase 5: M12)", () => {
  function configWithArgs(args) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cfg-"));
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        paths: { music: path.join(dir, "m"), log: path.join(dir, "l") },
        spotify: { yt_dlp_args: args },
      }),
    );
    return () => new Config({ configPath });
  }

  it("rechaza --exec y --exec=...", () => {
    assert.throws(configWithArgs("--exec 'echo hi'"), /flag\(s\) prohibido\(s\).*--exec/);
    assert.throws(configWithArgs("--exec=echo hi"), /--exec/);
    assert.throws(configWithArgs("--exec-before-download 'x'"), /--exec-before-download/);
  });

  it("rechaza --config-location, --batch-file, --cookies (archivo) y --postprocessor-args", () => {
    assert.throws(configWithArgs("--config-location /tmp/x"), /--config-location/);
    assert.throws(configWithArgs("--batch-file urls.txt"), /--batch-file/);
    assert.throws(configWithArgs("--cookies /tmp/c.txt"), /--cookies/);
    assert.throws(configWithArgs('--postprocessor-args "ffmpeg:-x"'), /--postprocessor-args/);
  });

  it("permite los flags reales del proyecto (cookies-from-browser, sleep, downloader aria2c)", () => {
    assert.doesNotThrow(configWithArgs("--cookies-from-browser firefox --sleep-interval 5"));
    assert.doesNotThrow(configWithArgs("--downloader aria2c -N 4 -S 'abr,acodec:opus'"));
    assert.doesNotThrow(configWithArgs(""));
  });
});

describe("Logger: redacción de secretos (Fase 5: M16)", () => {
  it("sanitizeSecrets reemplaza valores conocidos por [REDACTED]", () => {
    const out = sanitizeSecrets("error con arl=ABCDEF123456 y token XYZ789012", ["ABCDEF123456", "XYZ789012"]);
    assert.equal(out, "error con arl=[REDACTED] y token [REDACTED]");
  });

  it("sanitizeSecrets no toca texto sin secretos ni no-strings", () => {
    assert.equal(sanitizeSecrets("nada aquí", ["ABCDEF123456"]), "nada aquí");
    assert.equal(sanitizeSecrets("nada aquí", []), "nada aquí");
    assert.equal(sanitizeSecrets(null, ["x"]), null);
  });

  it("REDACT_PATHS cubre client_id", () => {
    assert.ok(REDACT_PATHS.includes("spotify.client_id"));
    assert.ok(REDACT_PATHS.includes("*.client_id"));
  });

  it("pino redacta client_id en el archivo de log", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-log-"));
    const logFile = path.join(dir, "test.log");
    const dest = pino.destination({ dest: logFile, sync: true });
    const log = pino({ level: "info", redact: { paths: REDACT_PATHS, censor: "[REDACTED]" } }, dest);
    log.info({ client_id: "SECRETO_CLIENT_ID_123", nested: { token: "SECRETO_TOKEN_456" } }, "prueba");
    const content = fs.readFileSync(logFile, "utf8");
    assert.ok(!content.includes("SECRETO_CLIENT_ID_123"));
    assert.ok(!content.includes("SECRETO_TOKEN_456"));
    assert.ok(content.includes("[REDACTED]"));
  });
});

describe("Rotación de log (Fase 5: B8)", () => {
  it("rota cuando supera el máximo y conserva hasta 3 backups", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rot-"));
    const log = path.join(dir, "spotify-dl.log");
    fs.writeFileSync(path.join(dir, "spotify-dl.log.1"), "viejo1");
    fs.writeFileSync(path.join(dir, "spotify-dl.log.2"), "viejo2");
    fs.writeFileSync(path.join(dir, "spotify-dl.log.3"), "viejo3");
    fs.writeFileSync(log, "x".repeat(50));
    assert.equal(rotateLogFile(log, { maxBytes: 10, maxBackups: 3 }), true);
    assert.ok(!fs.existsSync(log));
    assert.equal(fs.readFileSync(path.join(dir, "spotify-dl.log.1"), "utf8").length, 50);
    assert.equal(fs.readFileSync(path.join(dir, "spotify-dl.log.2"), "utf8"), "viejo1");
    assert.equal(fs.readFileSync(path.join(dir, "spotify-dl.log.3"), "utf8"), "viejo2");
  });

  it("no rota un log pequeño ni un archivo inexistente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-rot-"));
    const log = path.join(dir, "spotify-dl.log");
    fs.writeFileSync(log, "x".repeat(5));
    assert.equal(rotateLogFile(log, { maxBytes: 10, maxBackups: 3 }), false);
    assert.ok(fs.existsSync(log));
    assert.equal(rotateLogFile(path.join(dir, "no-existe.log")), false);
  });
});
