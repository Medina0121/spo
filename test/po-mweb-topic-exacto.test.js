import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PO_TOKEN_PLAYER_CLIENT_ARGS,
  SABR_ALT_EXTRACTOR_ARGS,
  buildDownloadExtractorAttempts,
  buildProbeArgs,
  candidateRejectionReason,
  isTopicExactCandidate,
  probeTopCandidates,
  scoreCandidate,
  topicExactArtistEvidence,
} from "../src/spotify/YtDlpFallback.js";

const po = [
  "--extractor-args",
  "youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
];

describe("PO GVS mweb primero", () => {
  it("probe con PO usa mweb solo antes del plugin", () => {
    const args = buildProbeArgs("https://www.youtube.com/watch?v=x", {
      poTokenArgs: po,
    });
    assert.deepEqual(args.slice(-5), [
      "--extractor-args",
      PO_TOKEN_PLAYER_CLIENT_ARGS,
      ...po,
      "https://www.youtube.com/watch?v=x",
    ]);
  });

  it("descarga con PO empieza mweb y conserva fallback/SABR", () => {
    const attempts = buildDownloadExtractorAttempts({ poAvailable: true });
    assert.equal(attempts[0], PO_TOKEN_PLAYER_CLIENT_ARGS);
    assert.ok(attempts.length > 1);
    assert.deepEqual(
      buildDownloadExtractorAttempts({ poAvailable: true, sabrPredicted: true }),
      SABR_ALT_EXTRACTOR_ARGS,
    );
    assert.deepEqual(
      buildDownloadExtractorAttempts({ poAvailable: true, userHasExtractorArgs: true }),
      [null],
    );
    assert.notEqual(
      buildDownloadExtractorAttempts({ poAvailable: false })[0],
      PO_TOKEN_PLAYER_CLIENT_ARGS,
    );
  });

  it("bot-check en probe se propaga, no se traga como sin calidad", async () => {
    const meta = { artist: "Martin Garrix", title: "Animals", duration: 304 };
    const candidate = {
      id: "x",
      title: "Martin Garrix - Animals (Audio)",
      uploader: "GATOGOUSZYT",
      duration: 304,
    };
    const scored = [{ candidate, score: scoreCandidate(candidate, meta) }];
    const bot = Object.assign(new Error("bot"), {
      code: "YOUTUBE_BOT_CHECK",
    });
    await assert.rejects(
      probeTopCandidates(scored, meta, async () => {
        throw bot;
      }),
      (err) => err.code === "YOUTUBE_BOT_CHECK",
    );
  });
});

describe("Topic exacto con artista distinto", () => {
  const meta = {
    artist: "Carlos Pérez",
    title: "Las Manos Quietas - 85 Versión",
    album: "Soltero",
    duration: 223,
  };
  const candidate = {
    id: "topic",
    title: "Las Manos Quietas (85 Versión)",
    uploader: "Adrian Oblanca - Topic",
    duration: 223,
  };

  it("sin evidencia del probe sigue rechazado aunque score sea alto", () => {
    assert.equal(isTopicExactCandidate(candidate, meta), true);
    assert.equal(topicExactArtistEvidence(candidate, meta), false);
    assert.equal(
      candidateRejectionReason(candidate, meta, 200),
      "el artista no coincide",
    );
  });

  it("probe con álbum y descripción de sello confirma la grabación", async () => {
    const scored = [{ candidate, score: scoreCandidate(candidate, meta) }];
    const { scored: after } = await probeTopCandidates(
      scored,
      meta,
      async () => ({
        abr: 160,
        acodec: "opus",
        album: "Soltero",
        artist: null,
        description:
          "Provided to YouTube by Long Music\nLas Manos Quietas (85 Versión) · Carlos Pérez\nSoltero",
      }),
    );
    assert.equal(after[0].candidate.artistMismatchVerified, true);
    assert.equal(
      candidateRejectionReason(after[0].candidate, meta, after[0].score),
      null,
    );
  });

  it("probe sin confirmación no relaja el artista", async () => {
    const scored = [{ candidate, score: scoreCandidate(candidate, meta) }];
    const { scored: after } = await probeTopCandidates(
      scored,
      meta,
      async () => ({ abr: 160, acodec: "opus", album: "Otro", artist: "Adrian Oblanca" }),
    );
    assert.equal(
      candidateRejectionReason(after[0].candidate, meta, after[0].score),
      "el artista no coincide",
    );
  });
});
