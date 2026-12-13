// Ronda 2026-12-13 tras PR #4: El Amor bajo el mismo video
// oficial [El Patron] 253 s, "calidad no expuesta". Probe real de
// formatos + fuente YouTube Music + letra por consenso.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSearchArgs,
  pickBestAudioFormat,
  probeTopCandidates,
  scoreCandidate,
  selectBestCandidate,
} from "../src/spotify/YtDlpFallback.js";
import {
  firstSyncedLineKey,
  rankLyricsCandidates,
} from "../src/utils/LyricsFetcher.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  title: "El Amor",
  duration: 248,
  album: "El Patrón (La Victoria)",
};
const scored = (cands) =>
  cands.map((candidate) => ({ candidate, score: scoreCandidate(candidate, elAmor) }));

describe("probe real de calidad", () => {
  it("pickBestAudioFormat elige el mejor solo-audio", () => {
    const best = pickBestAudioFormat([
      { format_id: "18", vcodec: "avc1", acodec: "mp4a.40.2", abr: 96, ext: "mp4" },
      { format_id: "251", vcodec: "none", acodec: "opus", abr: 160, ext: "webm" },
      { format_id: "140", vcodec: "none", acodec: "mp4a.40.2", abr: 128, ext: "m4a" },
      { format_id: "sb", vcodec: "none", acodec: "none", abr: null },
    ]);
    assert.equal(best.abr, 160);
    assert.equal(best.acodec, "opus");
    assert.equal(pickBestAudioFormat([]), null);
    assert.equal(pickBestAudioFormat(null), null);
  });

  it("probe reordena por abr real entre versiones correctas", async () => {
    const video = {
      id: "video1",
      title: "Tito ''El Bambino'' - El Amor [El Patrón]",
      uploader: 'Tito "El Bambino"',
      duration: 248,
    };
    const audio = {
      id: "audio1",
      title: "Tito El Bambino - El Amor (Audio)",
      uploader: 'Tito "El Bambino"',
      duration: 253,
    };
    const before = selectBestCandidate(scored([video, audio]), elAmor);
    assert.equal(before.candidate.id, "video1");
    const { scored: after, probed } = await probeTopCandidates(
      scored([video, audio]),
      elAmor,
      async (c) =>
        c.id === "video1"
          ? { abr: 64, acodec: "mp4a.40.2" }
          : { abr: 192, acodec: "opus" },
    );
    assert.equal(probed.length, 2);
    assert.equal(selectBestCandidate(after, elAmor).candidate.id, "audio1");
  });

  it("probe fallido no rompe: orden plano intacto", async () => {
    const a = { id: "a", title: "El Amor [El Patrón]", uploader: 'Tito "El Bambino"', duration: 253 };
    const b = { id: "b", title: "El Amor (Audio)", uploader: "Otro", duration: 247 };
    const { scored: after } = await probeTopCandidates(scored([a, b]), elAmor, async () => {
      throw new Error("yt-dlp caido");
    });
    assert.equal(selectBestCandidate(after, elAmor).candidate.id, "a");
  });

  it("duo con mejor abr sigue perdiendo y ni se sondea", async () => {
    const duo = {
      id: "duo",
      title: "El Amor (feat. Jenni Rivera)",
      uploader: 'Tito "El Bambino"',
      duration: 248,
    };
    const solo = {
      id: "solo",
      title: "El Amor [El Patrón]",
      uploader: 'Tito "El Bambino"',
      duration: 253,
    };
    const otro = { id: "otro", title: "El Amor (Audio)", uploader: "Otro", duration: 247 };
    const probedIds = [];
    const { scored: after } = await probeTopCandidates(
      scored([duo, solo, otro]),
      elAmor,
      async (c) => {
        probedIds.push(c.id);
        return { abr: 320, acodec: "opus" };
      },
    );
    assert.ok(!probedIds.includes("duo"));
    assert.notEqual(selectBestCandidate(after, elAmor).candidate.id, "duo");
  });

  it("YouTube Music entra como URL de busqueda #songs", () => {
    const args = buildSearchArgs("Tito El Bambino El Amor", 8, {
      source: "ytmusic",
    });
    assert.ok(
      args.includes(
        "https://music.youtube.com/search?q=Tito%20El%20Bambino%20El%20Amor#songs",
      ),
    );
    const plain = buildSearchArgs("x", 8);
    assert.ok(plain.includes("ytsearch8:x"));
  });
});

describe("letra por consenso de primera linea", () => {
  const duoText = "[00:04.54] A ver, Tito\n[00:06.27] Cuéntame, ¿qué es el amor?\n[00:12.59] El amor es una magia";
  const soloA = "[00:12.59] El amor es una magia\n[00:17.29] Una simple fantasía\n[00:20.00] Es como un sueño";
  const soloB = "[00:12.61] El amor es una magia\n[00:17.08] Una simple fantasía\n[00:21.00] Es como un sueño";
  const soloC = "[00:13.30]El amor es una magia\n[00:17.30]Una simple fantasía\n[00:22.00] Es como un sueño";
  const cand = (album, duration, syncedText) => ({
    title: "El Amor",
    artist: "Tito El Bambino",
    album,
    duration,
    syncedText,
  });

  it("copias identicas del duo no le ganan al consenso solo", () => {
    const { acceptable } = rankLyricsCandidates(
      [
        cand("El patrón: La victoria", 248, duoText),
        cand("El Patrón", 248, duoText),
        cand("Latin Urban Kingz 2", 248, duoText),
        cand("El patrón: La victoria", 247, soloA),
        cand("El patrón", 247.7, soloB),
        cand("El patrón", 249.8, soloC),
      ],
      { title: "El Amor", artist: "Tito El Bambino", artists: ["Tito El Bambino"], duration: 248, album: "El Patrón (La Victoria)" },
    );
    assert.equal(
      firstSyncedLineKey(acceptable[0].candidate.syncedText),
      "el amor es una magia",
    );
  });

  it("sin syncedText el ranking sigue como antes", () => {
    const { acceptable } = rankLyricsCandidates(
      [cand("El Patrón", 248, null), cand("Otro", 240, null)],
      { title: "El Amor", artist: "Tito El Bambino", duration: 248, album: "El Patrón" },
    );
    assert.equal(acceptable[0].candidate.duration, 248);
  });
});
