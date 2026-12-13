// test/feat-no-pedido.test.js
// [#FEAT-NO-PEDIDO] Caso real 2026-12-13: "El Amor" de Tito
// "El Bambino" (Spotify: solo Tito, original sin mujer) bajo como
// "El Amor (feat. Jenni Rivera)" del canal oficial, 248 s, score
// 275, sobre el oficial solo de 262 s (112) y un generico solo de
// 250 s (104). La invitada extra que Spotify no pide es otra
// grabacion: penaliza fuerte y cualquier version solo aceptable
// gana; si es la unica opcion, se acepta con aviso en el log.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compareScoredCandidates,
  downloadWithCandidateFallback,
  isAcceptableCandidate,
  scoreCandidate,
  selectBestCandidate,
  unexpectedFeatArtists,
} from "../src/spotify/YtDlpFallback.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  title: "El Amor",
  duration: 248,
  album: "El Patrón",
};

const featOficial = {
  title: "El Amor (feat. Jenni Rivera) (feat. Jenni Rivera)",
  uploader: "Tito El Bambino",
  duration: 248,
};
const oficialSolo = {
  title: "El Amor (Official video)",
  uploader: "Tito El Bambino",
  duration: 262,
};
const genericoSolo = {
  title: "Tito El Bambino - El Amor",
  uploader: "Musica Latina",
  duration: 250,
};

const scored = (cands, meta) =>
  cands
    .map((candidate) => ({ candidate, score: scoreCandidate(candidate, meta) }))
    .sort((a, b) => compareScoredCandidates(a, b, meta));

describe("invitado no pedido (El Amor feat. Jenni Rivera)", () => {
  it("detecta a la invitada extra una sola vez pese al feat duplicado", () => {
    assert.deepEqual(unexpectedFeatArtists(featOficial, elAmor), [
      "jenni rivera",
    ]);
    assert.deepEqual(unexpectedFeatArtists(oficialSolo, elAmor), []);
    assert.deepEqual(unexpectedFeatArtists(genericoSolo, elAmor), []);
  });

  it("penaliza -180: el feat oficial exacto pierde contra versiones solo", () => {
    const sinPenalizar = { ...featOficial, title: "El Amor" };
    assert.equal(
      scoreCandidate(sinPenalizar, elAmor) - scoreCandidate(featOficial, elAmor),
      180,
    );
    assert.ok(scoreCandidate(featOficial, elAmor) < scoreCandidate(oficialSolo, elAmor));
    assert.ok(scoreCandidate(featOficial, elAmor) < scoreCandidate(genericoSolo, elAmor));
  });

  it("gana una version solo aunque el feat sea oficial y exacto", () => {
    const best = selectBestCandidate(
      scored([featOficial, oficialSolo, genericoSolo], elAmor),
      elAmor,
    );
    assert.deepEqual(unexpectedFeatArtists(best.candidate, elAmor), []);
    assert.notEqual(best.candidate.title, featOficial.title);
  });

  it("el orden de descarga prueba primero las versiones solo", async () => {
    const tried = [];
    const outcome = await downloadWithCandidateFallback(
      scored([featOficial, oficialSolo], elAmor),
      elAmor,
      async ({ candidate }) => {
        tried.push(candidate.title);
        throw new Error("sabr simulado");
      },
    );
    assert.equal(outcome.result, null);
    assert.deepEqual(tried, [oficialSolo.title, featOficial.title]);
  });

  it("unico candidato con feat extra: se acepta (mejor que nada)", () => {
    const s = scoreCandidate(featOficial, elAmor);
    assert.equal(isAcceptableCandidate(featOficial, elAmor, s), true);
    const best = selectBestCandidate(scored([featOficial], elAmor), elAmor);
    assert.equal(best.candidate.title, featOficial.title);
  });

  it("feat pedido en Spotify (artists[] y titulo) no penaliza", () => {
    const meta = {
      artist: "Tito El Bambino",
      artists: ["Tito El Bambino", "Jenni Rivera"],
      title: "El Amor (feat. Jenni Rivera)",
      duration: 248,
    };
    assert.deepEqual(unexpectedFeatArtists(featOficial, meta), []);
    assert.ok(scoreCandidate(featOficial, meta) > scoreCandidate(oficialSolo, meta));
  });

  it("feat pedido solo en el titulo Spotify tampoco penaliza (acentos)", () => {
    const meta = {
      artist: "José José",
      artists: ["José José"],
      title: "Cancion (feat. Jose Jose)",
      duration: 200,
    };
    const c = {
      title: "Cancion (feat. José José)",
      uploader: "Jose Jose - Topic",
      duration: 200,
    };
    assert.deepEqual(unexpectedFeatArtists(c, meta), []);
  });

  it("invitado distinto al pedido tambien es extra", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino (feat. Maluma)",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino (feat. J Balvin)",
      uploader: "Shakira",
      duration: 231,
    };
    assert.deepEqual(unexpectedFeatArtists(c, meta), ["j balvin"]);
  });

  it("candidate.artist con invitado extra cuenta aunque el titulo no lo diga", () => {
    const c = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
      artist: "Tito El Bambino, Jenni Rivera",
    };
    assert.deepEqual(unexpectedFeatArtists(c, elAmor), ["jenni rivera"]);
    const limpio = { ...c, artist: 'Tito "El Bambino"' };
    assert.deepEqual(unexpectedFeatArtists(limpio, elAmor), []);
  });

  it("'(con X)' con nombre propio cuenta; coletillas y 'con' suelto no", () => {
    const conInvitada = {
      title: "El Amor (con Jenni Rivera)",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    assert.deepEqual(unexpectedFeatArtists(conInvitada, elAmor), [
      "jenni rivera",
    ]);
    const coletilla = {
      title: "El Amor (con amor)",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    assert.deepEqual(unexpectedFeatArtists(coletilla, elAmor), []);
    const meta = { artist: "Artista", artists: ["Artista"], title: "Bailando con Amor", duration: 200 };
    const suelto = {
      title: "Artista - Bailando con Amor",
      uploader: "Artista",
      duration: 200,
    };
    assert.deepEqual(unexpectedFeatArtists(suelto, meta), []);
  });

  it("artista con 'con' pegado no inventa invitados", () => {
    const meta = {
      artist: "Conjunto Primavera",
      artists: ["Conjunto Primavera"],
      title: "Necesito Decirte",
      duration: 200,
    };
    const c = {
      title: "Necesito Decirte",
      uploader: "Conjunto Primavera - Topic",
      duration: 200,
      artist: "Conjunto Primavera",
    };
    assert.deepEqual(unexpectedFeatArtists(c, meta), []);
  });

  it("feat sin parentesis tambien cuenta", () => {
    const c = {
      title: "El Amor feat. Jenni Rivera (Official Audio)",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    assert.deepEqual(unexpectedFeatArtists(c, elAmor), ["jenni rivera"]);
  });
});
