// Regresión 2026-12-25 WARP+PO: Las Manos (score 203, probe
// 139 kbps) se perdió porque Animals corría en paralelo, su probe
// dio bot-check y abrió el circuito antes de descargar Las Manos.
// Además se gastaron queries topic/audio/plain con aceptable exacto.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import YtDlpFallback, {
  isSufficientSearchCandidate,
  probeTopCandidates,
  scoreCandidate,
} from "../src/spotify/YtDlpFallback.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const configWith = (proxy) => ({
  get: (key, fallback) =>
    key === "youtube.proxy_url" ? proxy : key === "spotify" ? { yt_dlp_args: "" } : fallback,
});

describe("early-stop WARP", () => {
  it("Las Manos y Animals exactos son suficientes; video/duración no", () => {
    const manosMeta = { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 223 };
    const manos = { id: "a", title: "Las Manos Quietas (85 Versión) : Carlos Pérez", uploader: "AMOR por la Musica", duration: 223 };
    assert.equal(isSufficientSearchCandidate({ candidate: manos, score: 203 }, manosMeta), true);

    const animalsMeta = { artist: "Martin Garrix", title: "Animals", duration: 304 };
    const animals = { id: "b", title: "Martin Garrix - Animals (Audio)", uploader: "GATOGOUSZYT", duration: 304 };
    assert.equal(isSufficientSearchCandidate({ candidate: animals, score: 170 }, animalsMeta), true);
    assert.equal(
      isSufficientSearchCandidate(
        { candidate: { ...animals, title: "Martin Garrix - Animals (Official Video)", duration: 188 }, score: 170 },
        animalsMeta,
      ),
      false,
    );
    assert.equal(isSufficientSearchCandidate({ candidate: animals, score: 120 }, animalsMeta), false);
  });

  it("con proxy la concurrencia YouTube es 1; sin proxy sigue 2", () => {
    const po = { configure() {}, status: async () => ({ available: false, enabled: false, stateKey: "off" }) };
    const withProxy = new YtDlpFallback({ config: configWith("socks5h://127.0.0.1:40000"), logger: silent, poTokenProvider: po });
    const direct = new YtDlpFallback({ config: configWith(""), logger: silent, poTokenProvider: po });
    assert.equal(withProxy.youtubeConcurrency(), 1);
    assert.equal(direct.youtubeConcurrency(), 2);
  });

  it("probe serial para tras el primer bueno y no sondea el que daría bot-check", async () => {
    const meta = { artist: "Carlos Pérez", title: "Las Manos Quietas - 85 Versión", duration: 223 };
    const good = { id: "good", title: "Las Manos Quietas (85 Versión) : Carlos Pérez", uploader: "AMOR por la Musica", duration: 223 };
    const other = { id: "other", title: "Las Manos Quietas (85 Versión) Carlos Pérez audio", uploader: "Otro", duration: 223 };
    const scored = [good, other].map((candidate) => ({ candidate, score: scoreCandidate(candidate, meta) }));
    const probedIds = [];
    const { probed } = await probeTopCandidates(
      scored,
      meta,
      async (candidate) => {
        probedIds.push(candidate.id);
        if (candidate.id === "other") throw new Error("Sign in to confirm you're not a bot");
        return { abr: 139, acodec: "opus" };
      },
      { concurrency: 1 },
    );
    assert.deepEqual(probedIds, ["good"]);
    assert.equal(probed[0].probe.abr, 139);
  });
});
