import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import PersistentCache from "../src/utils/PersistentCache.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const makeCache = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-meta-grande-"));
  return new PersistentCache({ filePath: path.join(dir, "c.json"), logger, ttlMs: 86400000 });
};
const factoryOk = (counter) => ({ create: (args) => ({ run: async () => {
  counter.calls++;
  const urls = args.slice(1, args.indexOf("--save-file"));
  counter.sizes.push(urls.length);
  const tmp = args[args.indexOf("--save-file") + 1];
  fs.writeFileSync(tmp, JSON.stringify(urls.map((u) => ({ name: u, artists: ["X"], duration: 1 }))));
} }) });
// Embed trunca a 100 y trae token anónimo en su estado.
const embed100 = () => `${Array.from({ length: 100 }, (_, i) => `spotify:track:${id(i + 1)}`).join(" ")} "accessToken":"tok-anon"`;

describe("playlist >100 por chunks vía Pathfinder", () => {
  it("pagina el resto y procesa 155 en chunks de 25", async () => {
    const counter = { calls: 0, sizes: [] };
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) return { ok: true, text: async () => embed100() };
      const body = JSON.parse(opts.body);
      assert.equal(body.operationName, "fetchPlaylistContents");
      assert.equal(body.variables.offset, 100);
      assert.equal(opts.headers.Authorization, "Bearer tok-anon");
      const items = Array.from({ length: 55 }, (_, i) => ({
        itemV2: { data: { uri: `spotify:track:${id(101 + i)}` } },
      }));
      return { ok: true, json: async () => ({ data: { playlistV2: { content: { items, totalCount: 155, pagingInfo: { offset: 100, limit: 100 } } } } }) };
    };
    const meta = new SpotifyMetadata({ processFactory: factoryOk(counter), logger, diskCache: makeCache(), fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks = await meta.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    assert.equal(tracks.length, 155);
    assert.deepEqual(counter.sizes, [25, 25, 25, 25, 25, 25, 5]);
  });

  it("si Pathfinder falla, cae a spotdl save completo, nunca parcial", async () => {
    const counter = { calls: 0, sizes: [] };
    const fetchFn = async (url) => String(url).includes("/embed/")
      ? { ok: true, text: async () => embed100() }
      : { ok: false, status: 412, json: async () => ({}) };
    const meta = new SpotifyMetadata({ processFactory: factoryOk(counter), logger, diskCache: makeCache(), fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks = await meta.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    // Una sola llamada con la URL de la playlist (save completo).
    assert.equal(counter.calls, 1);
    assert.equal(counter.sizes[0], 1);
    assert.equal(tracks.length, 1);
  });
});
