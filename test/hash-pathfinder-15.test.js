// Ítem 15: detección de rotación del hash de Pathfinder.
// Si Spotify rota el hash de la query persistida fetchPlaylistContents,
// Apollo responde PersistedQueryNotFound (HTTP 200 con data nula, o
// 400 con el error en el cuerpo). Sin detección, el fallo caía en el
// genérico "Pathfinder sin contenido" y nadie sabía que el hash rotó.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import SpotifyMetadata, { PATHFINDER_HASH } from "../src/spotify/SpotifyMetadata.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const id = (n) => String(n).padStart(22, "A");
const pfItem = (n) => ({ itemV2: { data: {
  uri: `spotify:track:${id(n)}`,
  name: `Canción ${n}`,
  artists: { items: [{ profile: { name: "X" } }] },
  albumOfTrack: { name: "A", artists: { items: [] }, coverArt: { sources: [] } },
  trackDuration: { totalMilliseconds: 1000 },
} } });
const embedPage = (entity, trackIds = []) =>
  `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps: { state: { data: { entity } } } } })}</script> "accessToken":"tok-anon" ${trackIds.map((t) => `"spotify:track:${t}"`).join(" ")}`;
const pfOk = (items, totalCount) => ({
  ok: true,
  json: async () => ({ data: { playlistV2: { content: { items, totalCount } } } }),
});
const pfHashInvalid = () => ({
  ok: true,
  json: async () => ({
    errors: [{ message: "PersistedQueryNotFound", extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }],
    data: null,
  }),
});
const factoryBoom = { create: () => ({ run: async () => { throw new Error("spotdl no debió llamarse"); } }) };
const factoryFail = { create: () => ({ run: async () => { throw new Error("spotdl boom"); } }) };
const factoryOk = { create: (args) => ({ run: async () => {
  const tmp = args[args.indexOf("--save-file") + 1];
  fs.writeFileSync(tmp, JSON.stringify([{ name: "X", artists: ["Y"], duration: 1 }]));
} }) };
const playlistUrl = "https://open.spotify.com/playlist/1dBmDDY4ntKwRrP1Cbf07C";

describe("hash de Pathfinder (ítem 15)", () => {
  it("hash inválido (200 + PersistedQueryNotFound) se detecta con su código", async () => {
    let pfCalls = 0;
    const events = [];
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      pfCalls++;
      return pfHashInvalid();
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl, null, { onProgress: (e) => events.push(e) }),
      (err) => {
        assert.equal(err.code, "METADATA_PATHFINDER_HASH_INVALID");
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        return true;
      },
    );
    assert.equal(meta.lastMetadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
    assert.ok(
      events.some((e) => e.type === "metadata" && e.status === "failed" && e.code === "METADATA_PATHFINDER_HASH_INVALID"),
      "el SSE debe emitir el failed con el código del hash",
    );
    assert.equal(pfCalls, 1, "sin alternativo configurado hay un solo intento");
  });

  it("hash inválido en HTTP 400 con el error en el cuerpo también se detecta", async () => {
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      return {
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ errors: [{ extensions: { code: "PERSISTED_QUERY_NOT_FOUND" } }] }),
      };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl),
      (err) => {
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        return true;
      },
    );
  });

  it("con hash alternativo configurado que vale, se usa el alternativo y no se llama spotdl", async () => {
    const alt = "a".repeat(64);
    const hashesUsed = [];
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      const body = JSON.parse(opts.body);
      hashesUsed.push(body.extensions.persistedQuery.sha256Hash);
      if (body.extensions.persistedQuery.sha256Hash === alt) {
        return pfOk([pfItem(1), pfItem(2)], 2);
      }
      return pfHashInvalid();
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryBoom, logger, fetchFn, attempts: 1, progressMs: 0, pathfinderHash: alt,
    });
    const tracks = await meta.fetch(playlistUrl);
    assert.equal(tracks.length, 2);
    assert.deepEqual(hashesUsed, [alt], "el alternativo se prueba primero y basta");
  });

  it("si el alternativo también está roto, se prueba el default y el error es hash inválido", async () => {
    const alt = "b".repeat(64);
    const hashesUsed = [];
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      hashesUsed.push(JSON.parse(opts.body).extensions.persistedQuery.sha256Hash);
      return pfHashInvalid();
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0, pathfinderHash: alt,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl),
      (err) => {
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        return true;
      },
    );
    assert.deepEqual(hashesUsed, [alt, PATHFINDER_HASH], "primero el configurado, luego el default");
  });

  it("un 429 sigue siendo 429, nunca hash inválido", async () => {
    const events = [];
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      return { ok: false, status: 429, json: async () => ({}) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl, null, { onProgress: (e) => events.push(e) }),
      (err) => {
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_429");
        return true;
      },
    );
    assert.ok(
      events.some((e) => e.type === "metadata" && e.status === "failed" && e.code === "METADATA_PATHFINDER_429"),
      "el SSE primario sigue siendo 429",
    );
  });

  it("un timeout en Pathfinder no es hash inválido", async () => {
    const events = [];
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      throw new Error("The operation timed out");
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl, null, { onProgress: (e) => events.push(e) }),
      (err) => {
        assert.notEqual(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        return true;
      },
    );
    assert.ok(
      events.some((e) => e.type === "metadata" && e.status === "failed" && e.code === "METADATA_TIMEOUT"),
      "el SSE primario dice timeout, no hash",
    );
  });

  it("un error GraphQL que no es de persisted query no se confunde con hash roto", async () => {
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      return { ok: true, json: async () => ({ errors: [{ message: "Something went wrong" }], data: null }) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl),
      (err) => {
        assert.notEqual(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        assert.ok(
          String(err.metadataError?.detail ?? "").includes("Pathfinder sin contenido"),
          "la causa sigue siendo el genérico sin contenido",
        );
        return true;
      },
    );
  });

  it("el fallback a spotdl sigue funcionando cuando Pathfinder falla por otra causa", async () => {
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }, [id(1), id(2)]) };
      }
      return { ok: false, status: 500, text: async () => "{}", json: async () => ({}) };
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryOk, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    const tracks = await meta.fetch(playlistUrl);
    assert.equal(tracks.length, 1);
    assert.equal(meta.lastMetadataError, null, "en éxito no queda causa pendiente");
  });

  it("el hash vive en un solo sitio: la constante exportada es la que se manda", async () => {
    const hashesUsed = [];
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      hashesUsed.push(JSON.parse(opts.body).extensions.persistedQuery.sha256Hash);
      return pfOk([pfItem(1)], 1);
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryBoom, logger, fetchFn, attempts: 1, progressMs: 0,
    });
    await meta.fetch(playlistUrl);
    assert.deepEqual(hashesUsed, [PATHFINDER_HASH]);
    const src = fs.readFileSync(new URL("../src/spotify/SpotifyMetadata.js", import.meta.url), "utf8");
    const occurrences = src.split(PATHFINDER_HASH).length - 1;
    assert.equal(occurrences, 1, "el literal del hash aparece una sola vez en el archivo");
  });

  it("override inválido se ignora con aviso y se usa el default", async () => {
    const warns = [];
    const warnLogger = { debug() {}, info() {}, warn: (m) => warns.push(m), error() {} };
    const fetchFn = async (url, opts) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      if (JSON.parse(opts.body).extensions.persistedQuery.sha256Hash === PATHFINDER_HASH) {
        return pfOk([pfItem(1), pfItem(2)], 2);
      }
      return pfHashInvalid();
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryBoom, logger: warnLogger, fetchFn, attempts: 1, progressMs: 0, pathfinderHash: "basura",
    });
    const tracks = await meta.fetch(playlistUrl);
    assert.equal(tracks.length, 2);
    assert.ok(warns.some((w) => String(w).includes("pathfinder_hash inválido")), "avisa del override inválido");
  });

  it("override igual al default es un solo intento", async () => {
    let pfCalls = 0;
    const fetchFn = async (url) => {
      if (String(url).includes("/embed/")) {
        return { ok: true, text: async () => embedPage({ type: "playlist", name: "Todo" }) };
      }
      pfCalls++;
      return pfHashInvalid();
    };
    const meta = new SpotifyMetadata({
      processFactory: factoryFail, logger, fetchFn, attempts: 1, progressMs: 0, pathfinderHash: PATHFINDER_HASH,
    });
    await assert.rejects(
      () => meta.fetch(playlistUrl),
      (err) => {
        assert.equal(err.metadataError?.code, "METADATA_PATHFINDER_HASH_INVALID");
        return true;
      },
    );
    assert.equal(pfCalls, 1, "sin duplicados: un override igual al default es un solo intento");
  });
});
