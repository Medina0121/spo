// test/calidad-audio-letra-version.test.js
// Casos reales 2026-12-13 ("El Amor", Tito El Bambino):
//  1) Audio: bajo del video oficial [El Patron] 253 s y sono pobre.
//     Calidad (abr/codec) y tipo de fuente (audio/Topic vs video
//     musical) deben desempatar entre versiones correctas sin
//     voltear la version original.
//  2) Letra: el .lrc era de la version feat. Jenni Rivera. Una
//     letra con invitado no pedido no debe ganar ni guardarse.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  candidateQualityScore,
  compareScoredCandidates,
  formatCandidateQuality,
  isMusicVideoCandidate,
  scoreCandidate,
  selectBestCandidate,
} from "../src/spotify/YtDlpFallback.js";
import LyricsFetcher, {
  inspectExistingLrcVersion,
  matchLyricsCandidate,
  rankLyricsCandidates,
  unexpectedLyricsGuests,
} from "../src/utils/LyricsFetcher.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  title: "El Amor",
  duration: 248,
  album: "El Patrón",
};
const scored = (cands, meta) =>
  cands
    .map((candidate) => ({ candidate, score: scoreCandidate(candidate, meta) }))
    .sort((a, b) => compareScoredCandidates(a, b, meta));

describe("calidad de audio en la eleccion", () => {
  it("official video pobre pierde contra Topic/audio con mejor abr", () => {
    const video = {
      title: "Tito El Bambino - El Amor (Official Video)",
      uploader: "Tito El Bambino",
      duration: 253,
      abr: 96,
      acodec: "mp4a.40.2",
    };
    const topic = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
      abr: 160,
      acodec: "opus",
    };
    const best = selectBestCandidate(scored([video, topic], elAmor), elAmor);
    assert.equal(best.candidate.uploader, "Tito El Bambino - Topic");
    assert.equal(isMusicVideoCandidate(video, elAmor), true);
  });

  it("misma version: mayor abr gana, y el desempate mira el bitrate", () => {
    const pobre = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
      abr: 64,
      acodec: "mp4a.40.2",
    };
    const buena = { ...pobre, abr: 192, acodec: "opus" };
    assert.ok(scoreCandidate(buena, elAmor) > scoreCandidate(pobre, elAmor));
    assert.ok(candidateQualityScore(buena) - candidateQualityScore(pobre) >= 50);
    const empate = [
      { candidate: pobre, score: 200 },
      { candidate: buena, score: 200 },
    ].sort((a, b) => compareScoredCandidates(a, b, elAmor));
    assert.equal(empate[0].candidate.abr, 192);
  });

  it("version incorrecta con gran abr no le gana a la original", () => {
    const duo = {
      title: "El Amor (feat. Jenni Rivera)",
      uploader: "Tito El Bambino",
      duration: 248,
      abr: 320,
      acodec: "opus",
    };
    const solo = {
      title: "Tito El Bambino - El Amor (Official Video)",
      uploader: "Tito El Bambino",
      duration: 262,
      abr: 96,
      acodec: "mp4a.40.2",
    };
    const best = selectBestCandidate(scored([duo, solo], elAmor), elAmor);
    assert.match(best.candidate.title, /Official Video/);
  });

  it("sin abr expuesto (busqueda plana) no se inventa calidad en el log", () => {
    assert.equal(formatCandidateQuality({ abr: null, acodec: null }), null);
    assert.equal(
      formatCandidateQuality({ abr: 159.6, acodec: "opus" }),
      "160 kbps opus",
    );
    assert.equal(candidateQualityScore({ abr: null, acodec: null }), 0);
  });

  it("official audio suma frente a video musical del mismo canal", () => {
    const audio = {
      title: "Tito El Bambino - El Amor (Official Audio)",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    const video = {
      title: "Tito El Bambino - El Amor (Official Video)",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    assert.ok(
      scoreCandidate(audio, elAmor) - scoreCandidate(video, elAmor) >= 50,
    );
  });
});

describe("letra de la misma version", () => {
  const wanted = {
    title: "El Amor",
    artist: 'Tito "El Bambino"',
    artists: ['Tito "El Bambino"'],
    duration: 248,
    album: "El Patrón",
  };
  const duo = {
    title: "El Amor (feat. Jenni Rivera)",
    artist: "Tito El Bambino, Jenni Rivera",
    album: "El Patrón",
    duration: 248,
  };
  const solo = {
    title: "El Amor",
    artist: "Tito El Bambino",
    album: "El Patrón",
    duration: 247,
  };

  it("lrclib feat. Jenni 248 vs solo Tito: gana solo aunque el duo vaya primero", () => {
    const { acceptable, wrongVersion } = rankLyricsCandidates(
      [duo, solo],
      wanted,
    );
    assert.equal(acceptable[0].candidate.artist, "Tito El Bambino");
    assert.equal(wrongVersion.length, 1);
    assert.deepEqual(wrongVersion[0].match.unexpectedGuests, ["jenni rivera"]);
    assert.equal(matchLyricsCandidate(duo, wanted).ok, false);
  });

  it("feat. pedido en Spotify no penaliza", () => {
    const pedido = {
      ...wanted,
      title: "El Amor (feat. Jenni Rivera)",
      artists: ["Tito El Bambino", "Jenni Rivera"],
    };
    assert.deepEqual(unexpectedLyricsGuests(duo, pedido), []);
    assert.equal(matchLyricsCandidate(duo, pedido).ok, true);
  });

  it("unica candidata feat. no pedido: no aceptable, queda como otra version", () => {
    const { acceptable, wrongVersion } = rankLyricsCandidates([duo], wanted);
    assert.equal(acceptable.length, 0);
    assert.equal(wrongVersion.length, 1);
  });

  it("album coincidente y duracion cercana ordenan entre versiones solo", () => {
    const otroAlbum = { ...solo, album: "Grandes Exitos", duration: 244 };
    const { acceptable } = rankLyricsCandidates([otroAlbum, solo], wanted);
    assert.equal(acceptable[0].candidate.album, "El Patrón");
  });

  it(".lrc existente con invitado en metadata se reporta sospechoso", () => {
    const lrc = [
      "[ar:Tito El Bambino, Jenni Rivera]",
      "[ti:El Amor]",
      "[00:01.00]A ver, Tito",
      "[00:05.00]Cuentame",
      "[00:30.00]El amor es una magia",
      "[01:00.00]Una simple fantasia",
      "[01:30.00]Es como un sueno",
      "[02:00.00]Y al fin lo encontre",
      "[03:00.00]Asi es el amor",
      "[04:00.00]Fin",
    ].join("\n");
    assert.match(inspectExistingLrcVersion(lrc, wanted), /jenni rivera/);
    const limpio = lrc.replace(", Jenni Rivera", "");
    assert.equal(inspectExistingLrcVersion(limpio, wanted), null);
  });

  it("saveLrc no guarda letra de otra version y no es concluyente", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-lrc-version-"));
    try {
      const warnings = [];
      const fetcher = new LyricsFetcher(
        {
          debug() {},
          info() {},
          warn: (m) => warnings.push(m),
          error() {},
        },
        {
          get: (key, def) =>
            key === "spotify.lyrics_providers"
              ? ["qqmusic", "lrclib", "netease"]
              : def,
        },
      );
      const wrong = {
        text: null,
        wrongVersion: { unexpectedGuests: ["jenni rivera"] },
      };
      fetcher.fetchQQMusic = async () => wrong;
      fetcher.fetchLrc = async () => wrong;
      fetcher.fetchNetease = async () => null;
      const res = await fetcher.saveLrc(
        'Tito "El Bambino"',
        "El Amor",
        dir,
        "test",
        { duration: 248, album: "El Patrón", artists: ['Tito "El Bambino"'] },
      );
      assert.equal(res.provider, null);
      assert.equal(res.conclusive, false);
      assert.equal(fs.existsSync(path.join(dir, "test.lrc")), false);
      assert.ok(warnings.some((w) => /otra versión/.test(w)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
