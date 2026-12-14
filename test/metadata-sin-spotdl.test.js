// Metadata sin spotdl save: Pathfinder/embed mapean al shape que
// consume el motor; spotdl solo fallback. Fixture con el shape real
// verificado en vivo 2026-12-13 (Todo, 155 pistas).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const pfItem = (n) => ({ itemV2: { data: {
  __typename: "Track",
  uri: `spotify:track:${id(n)}`,
  name: `Canción ${n}`,
  artists: { items: [{ profile: { name: "Klasico" } }, { profile: { name: "Ozuna" } }] },
  albumOfTrack: {
    name: "Los Que Gustan",
    artists: { items: [{ profile: { name: "Klasico" } }] },
    date: { isoString: "2016-02-12T00:00:00Z", precision: "DAY" },
    coverArt: { sources: [
      { height: 300, width: 300, url: "https://img/300" },
      { height: 640, width: 640, url: "https://img/640" },
    ] },
  },
  discNumber: 1,
  trackNumber: 10,
  trackDuration: { totalMilliseconds: 186976 },
  contentRating: { label: "EXPLICIT" },
} } });
const embedPage = (entity) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> "accessToken":"tok-anon"`;
const factoryBoom = { create: () => ({ run: async () => { throw new Error("spotdl no debió llamarse"); } }) };

describe("metadata sin spotdl", () => {
  it("playlist: Pathfinder mapea campos completos sin llamar spotdl", async () => {
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo", title: "Todo" }) };
      }
      const body = JSON.parse(opts.body);
      assert.equal(body.operationName, "fetchPlaylistContents");
      const items = body.variables.offset === 0
        ? Array.from({ length: 100 }, (_, i) => pfItem(i + 1))
        : Array.from({ length: 55 }, (_, i) => pfItem(101 + i));
      return { ok: true, json: async () => ({ data: { playlistV2: { content: { items, totalCount: 155 } } } }) };
    };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const tracks = await meta.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    assert.equal(tracks.length, 155);
    assert.deepEqual(tracks[0], {
      name: "Canción 1", artists: ["Klasico", "Ozuna"], artist: "Klasico",
      album_name: "Los Que Gustan", album_artist: "Klasico", duration: 187,
      url: `https://open.spotify.com/track/${id(1)}`, song_id: id(1),
      list_name: "Todo", date: "2016-02-12", track_number: 10,
      tracks_count: null, disc_number: 1, disc_count: null, isrc: null,
      cover_url: "https://img/640", genres: [], composer: null,
      composers: [], explicit: true,
    });
  });

  it("álbum y track salen de la entidad embed sin spotdl", async () => {
    const fetchFn = async (url) => String(url).includes("/album/")
      ? { ok: true, text: async () => embedPage({
          type: "album", name: "Los Que Gustan", subtitle: "Klasico",
          visualIdentity: { image: [{ url: "https://img/a", maxWidth: 640 }] },
          trackList: [{ uri: `spotify:track:${id(7)}`, title: "Siete", subtitle: "Klasico, Ozuna", duration: 187000, isExplicit: false }],
        }) }
      : { ok: true, text: async () => embedPage({
          type: "track", title: "Siete", duration: 187000, isExplicit: true,
          artists: [{ name: "Klasico" }], releaseDate: { isoString: "2016-02-12T00:00:00Z" },
          visualIdentity: { image: [{ url: "https://img/t", maxWidth: 640 }] },
        }) };
    const meta = new SpotifyMetadata({ processFactory: factoryBoom, logger, fetchFn, progressMs: 0 });
    const album = await meta.fetch("https://open.spotify.com/album/303q7Gwd1npoNdMFtoAe9s");
    assert.equal(album[0].album_name, "Los Que Gustan");
    assert.deepEqual(album[0].artists, ["Klasico", "Ozuna"]);
    assert.equal(album[0].track_number, 1);
    assert.equal(album[0].tracks_count, 1);
    assert.equal(album[0].cover_url, "https://img/a");
    const track = await meta.fetch(`https://open.spotify.com/track/${id(7)}`);
    assert.equal(track[0].name, "Siete");
    assert.equal(track[0].duration, 187);
    assert.equal(track[0].explicit, true);
  });

  it("si Pathfinder falla, spotdl es fallback y nunca parcial", async () => {
    let calls = 0;
    const factory = { create: (args) => ({ run: async () => {
      calls++;
      const fs = await import("node:fs");
      const tmp = args[args.indexOf("--save-file") + 1];
      fs.writeFileSync(tmp, JSON.stringify([{ name: "X", artists: ["Y"], duration: 1 }]));
    } }) };
    const fetchFn = async (url) => String(url).includes("/embed/")
      ? { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) }
      : { ok: false, status: 412, json: async () => ({}) };
    const meta = new SpotifyMetadata({ processFactory: factory, logger, fetchFn, attempts: 1, progressMs: 0 });
    const tracks = await meta.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    assert.equal(calls, 1);
    assert.equal(tracks.length, 1);
  });
});
