import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import SpotifyMetadata from "../src/spotify/SpotifyMetadata.js";
import PersistentCache from "../src/utils/PersistentCache.js";
import os from "node:os";
import path from "node:path";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const embedHtml = (n) => Array.from({length:n},(_,i)=>`spotify:track:${id(i+1)}`).join(" ");
const makeCache = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-meta-"));
  return new PersistentCache({ filePath: path.join(dir,"c.json"), logger, ttlMs: 86400000 });
};

describe("metadata por chunks con reanudación", () => {
  it("chunk parcial cacheado: reanuda solo bloques faltantes", async () => {
    const diskCache = makeCache();
    let calls = 0;
    let failSecond = true;
    const factory = { create: (args) => ({ run: async () => {
      calls++;
      const urls = args.slice(1, args.indexOf("--save-file"));
      if (failSecond && urls.some((u) => u.includes(id(26)))) throw new Error("Proceso excedió 300000ms");
      const tmp = args[args.indexOf("--save-file") + 1];
      fs.writeFileSync(tmp, JSON.stringify(urls.map((u) => ({ name: u, artists: ["X"], duration: 1 }))));
    } }) };
    const fetchFn = async () => ({ ok: true, text: async () => embedHtml(30) });
    const meta = new SpotifyMetadata({ processFactory: factory, logger, diskCache, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    await assert.rejects(() => meta.fetch("https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H"), /rate-limit/);
    assert.equal(calls, 2);
    failSecond = false;
    const meta2 = new SpotifyMetadata({ processFactory: factory, logger, diskCache, fetchFn, chunkSize: 25, attempts: 1, progressMs: 0 });
    const tracks = await meta2.fetch("https://open.spotify.com/playlist/6d5KMZKSzfxRhST1KQre0H");
    assert.equal(tracks.length, 30);
    assert.equal(calls, 3); // solo el chunk faltante
  });

  it("playlist completa cacheada corta: segunda instancia no re-pide", async () => {
    const diskCache = makeCache();
    let calls = 0;
    const factory = { create: (args) => ({ run: async () => {
      calls++;
      const tmp = args[args.indexOf("--save-file") + 1];
      fs.writeFileSync(tmp, JSON.stringify([{ name: "X", artists: ["Y"], duration: 1 }]));
    } }) };
    const fetchFn = async () => ({ ok: false, text: async () => "" });
    const a = new SpotifyMetadata({ processFactory: factory, logger, diskCache, fetchFn, progressMs: 0 });
    await a.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    const b = new SpotifyMetadata({ processFactory: factory, logger, diskCache, fetchFn, progressMs: 0 });
    await b.fetch("https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C");
    assert.equal(calls, 1);
  });
});

import { runAudit } from "../src/audit/runAudit.js";
describe("fallo de metadata en fix", () => {
  it("no aparta archivos si metadata falla", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-audit-"));
    const music = path.join(dir, "music"); const logs = path.join(dir, "logs");
    fs.mkdirSync(music); fs.mkdirSync(logs);
    fs.writeFileSync(path.join(music, "X - Y.opus"), "audio");
    const config = { get: (k, d) => ({ "paths.music": music, "paths.log": logs, concurrency: 1 })[k] ?? d };
    await assert.rejects(() => runAudit(["https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C"], {
      config, fixDurations: true,
      deps: { metadata: { fetch: async () => { throw new Error("timeout metadata"); } } },
    }), /nada que auditar/);
    assert.equal(fs.existsSync(path.join(music, "X - Y.opus")), true);
    assert.equal(fs.existsSync(path.join(music, "X - Y.opus.bak")), false);
  });
});
