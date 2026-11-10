// test/spotify-url.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import SpotifyUrl from "../src/spotify/SpotifyUrl.js";

describe("SpotifyUrl", () => {
  it("parsea un track y canonical() ignora los query params (?si=...)", () => {
    const u = new SpotifyUrl(
      "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc123",
    );
    assert.equal(u.type, "track");
    assert.equal(u.id, "4uLU6hMCjMI75M1A2tKUQC");
    assert.equal(u.isSingle, true);
    assert.equal(
      u.canonical(),
      "https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC",
    );
  });

  it("parsea playlist, album y artist", () => {
    assert.equal(
      new SpotifyUrl("https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M").type,
      "playlist",
    );
    assert.equal(
      new SpotifyUrl("https://open.spotify.com/album/1A2GTWbDk8y0FZt5X0Zx1w").type,
      "album",
    );
    assert.equal(
      new SpotifyUrl("https://open.spotify.com/artist/4q3ewBCX7sLwd24euuV69X").type,
      "artist",
    );
  });

  it("acepta URIs spotify: y el formato legacy con usuario", () => {
    const u = new SpotifyUrl("spotify:track:4uLU6hMCjMI75M1A2tKUQC");
    assert.equal(u.type, "track");
    assert.equal(u.id, "4uLU6hMCjMI75M1A2tKUQC");
    const legacy = new SpotifyUrl(
      "spotify:user:alguien:playlist:37i9dQZF1DXcBWIGoYBM5M",
    );
    assert.equal(legacy.type, "playlist");
    assert.equal(legacy.id, "37i9dQZF1DXcBWIGoYBM5M");
  });

  it("rechaza hosts que no son Spotify", () => {
    assert.throws(
      () => new SpotifyUrl("https://www.youtube.com/watch?v=abc"),
      /No es una URL de Spotify/,
    );
  });

  it("rechaza URLs sin ID y tipos no soportados", () => {
    assert.throws(
      () => new SpotifyUrl("https://open.spotify.com/track/"),
      /sin ID/,
    );
    assert.throws(
      () => new SpotifyUrl("https://open.spotify.com/episode/abc123"),
      /no soportado/,
    );
  });

  it("rechaza strings que no son URL", () => {
    assert.throws(() => new SpotifyUrl("no-es-una-url"), /URL inválida/);
    assert.throws(() => new SpotifyUrl(""), /URL inválida/);
  });

  // El parser del CLI es deliberadamente MÁS permisivo que el
  // allowlist de la API (server/lib/spotifyAllowlist.js): acepta
  // play.spotify.com y URIs spotify:, que la API rechaza; y NO acepta
  // www.spotify.com ni spotify.com, que la API sí acepta. Estos tests
  // fijan esa divergencia para que un cambio sea deliberado.
  it("CLI: acepta play.spotify.com y URIs spotify: (la API no)", () => {
    assert.equal(
      new SpotifyUrl("https://play.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC").type,
      "track",
    );
    assert.equal(new SpotifyUrl("spotify:track:4uLU6hMCjMI75M1A2tKUQC").type, "track");
  });

  it("CLI: rechaza www.spotify.com y spotify.com (la API los acepta)", () => {
    assert.throws(
      () => new SpotifyUrl("https://www.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"),
      /No es una URL de Spotify/,
    );
    assert.throws(
      () => new SpotifyUrl("https://spotify.com/track/4uLU6hMCjMI75M1A2tKUQC"),
      /No es una URL de Spotify/,
    );
  });
});
