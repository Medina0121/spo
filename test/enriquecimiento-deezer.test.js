// test/enriquecimiento-deezer.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  pickDeezerMatch,
  enrichTracksWithDeezer,
  needsEnrichment,
} from "../src/deezer/enrichMetadata.js";

const track = (over = {}) => ({
  name: "El Amor",
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  album_name: "El Patrón (La Victoria)",
  duration: 247,
  song_id: "7e6PEtKY008duLXsAJ3TVQ",
  isrc: null,
  genres: [],
  composer: null,
  composers: [],
  ...over,
});

const item = (over = {}) => ({
  id: 1,
  title: "El Amor",
  title_version: "",
  duration: 247,
  isrc: "USXX10000001",
  artist: { name: "Tito El Bambino" },
  album: { id: 9, title: "El Patrón" },
  ...over,
});

test("match estricto acepta la grabación exacta", () => {
  const { match } = pickDeezerMatch(track(), [item()]);
  assert.equal(match.isrc, "USXX10000001");
});

test("otra canción con el título contenido se rechaza", () => {
  const { match, reasons } = pickDeezerMatch(track(), [
    item({ title: "Llueve El Amor" }),
  ]);
  assert.equal(match, null);
  assert.match(reasons[0], /palabras extra/);
});

test("invitado no pedido descalifica (caso Jenni Rivera)", () => {
  const { match, reasons } = pickDeezerMatch(track(), [
    item({ title_version: "(feat. Jenni Rivera)" }),
  ]);
  assert.equal(match, null);
  assert.match(reasons[0], /invitado no pedido/);
});

test("duración lejos y versión distinta se rechazan", () => {
  assert.equal(pickDeezerMatch(track(), [item({ duration: 230 })]).match, null);
  assert.equal(
    pickDeezerMatch(track(), [item({ title: "El Amor (En Vivo)" })]).match,
    null,
  );
  assert.equal(
    pickDeezerMatch(track(), [item({ artist: { name: "Otro" } })]).match,
    null,
  );
});

test("empate con ISRC distinto es ambiguo y no enriquece", () => {
  const { match } = pickDeezerMatch(track(), [
    item({ id: 1, isrc: "USXX10000001" }),
    item({ id: 2, isrc: "USXX10000002" }),
  ]);
  assert.equal(match, null);
});

test("enriquece isrc/género/compositor y cachea sin re-consultar", async () => {
  let calls = 0;
  const fetchJson = async (url) => {
    calls++;
    if (url.includes("/search")) return { data: [item()] };
    if (url.includes("/album/"))
      return { genres: { data: [{ name: "Reggaeton" }] } };
    if (url.includes("/track/"))
      return {
        isrc: "USXX10000001",
        contributors: [
          { name: "Tito El Bambino", role: "Main" },
          { name: "Compositor X", role: "Composer" },
        ],
      };
    throw new Error("url inesperada");
  };
  const store = new Map();
  const cache = {
    get: (k) => store.get(k) ?? null,
    set: (k, v) => store.set(k, v),
  };
  const t1 = track();
  const stats = await enrichTracksWithDeezer([t1], { fetchJson, cache });
  assert.equal(stats.enriched, 1);
  assert.equal(t1.isrc, "USXX10000001");
  assert.deepEqual(t1.genres, ["Reggaeton"]);
  assert.equal(t1.composer, "Compositor X");
  const callsAfterFirst = calls;
  const t2 = track();
  await enrichTracksWithDeezer([t2], { fetchJson, cache });
  assert.equal(calls, callsAfterFirst, "caché: cero peticiones nuevas");
  assert.equal(t2.isrc, "USXX10000001");
});

test("fallo de Deezer no rompe la corrida ni toca la pista", async () => {
  const t = track();
  const stats = await enrichTracksWithDeezer([t], {
    fetchJson: async () => {
      throw new Error("Deezer HTTP 403");
    },
  });
  assert.equal(stats.failed, 1);
  assert.equal(t.isrc, null);
});

test("pista completa no se consulta", async () => {
  const t = track({ isrc: "X", genres: ["Pop"], composer: "Y" });
  assert.equal(needsEnrichment(t), false);
  const stats = await enrichTracksWithDeezer([t], {
    fetchJson: async () => {
      throw new Error("no debió consultar");
    },
  });
  assert.equal(stats.pending, 0);
});
