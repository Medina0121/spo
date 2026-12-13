// Caso real 2026-12-13: buscando "El Amor" (Tito El Bambino), el
// probe eligio "Llueve El Amor" (otra cancion) con score 246 tras
// partir de 175: +16 de calidad y +55 re-sumados de album/artista
// que la busqueda plana no traia. Dos defensas: palabras extra de
// otra cancion descalifican, y el probe solo aplica delta de
// calidad sobre el score plano.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  candidateRejectionReason,
  extraTitleWords,
  isAcceptableCandidate,
  probeTopCandidates,
  scoreCandidate,
  selectBestCandidate,
} from "../src/spotify/YtDlpFallback.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  title: "El Amor",
  duration: 248,
  album: "El Patrón (La Victoria)",
};

// Pool exacto del log de Arturo, con scores planos y abr reales.
const pool = [
  {
    candidate: {
      id: "patron",
      title: "Tito ''El Bambino'' - El Amor [El Patrón]",
      uploader: 'Tito "El Bambino"',
      duration: 253,
    },
    score: 185,
    probe: { abr: 129, acodec: "mp4a.40.2" },
  },
  {
    candidate: {
      id: "llueve",
      title: "Llueve El Amor",
      uploader: 'Tito "El Bambino"',
      duration: 238,
    },
    score: 175,
    probe: { abr: 141, acodec: "opus" },
  },
  {
    candidate: {
      id: "generico",
      title: "Tito El Bambino - El Amor (Audio)",
      uploader: "Fernando Sacha Barrera Espinosa",
      duration: 247,
    },
    score: 164,
    probe: { abr: 138, acodec: "opus" },
  },
  {
    candidate: {
      id: "invencible",
      title: 'Tito "El Bambino" - Llueve el amor [INVENCIBLE - 2011]',
      uploader: 'Tito "El Bambino"',
      duration: 232,
    },
    score: 159,
    probe: { abr: 142, acodec: "opus" },
  },
];

describe("otra cancion que contiene el titulo no gana ni se sondea", () => {
  it("Llueve El Amor y El Amor De Su Vida traen palabras de otra cancion", () => {
    assert.deepEqual(extraTitleWords(pool[1].candidate, elAmor), ["llueve"]);
    assert.deepEqual(extraTitleWords(pool[3].candidate, elAmor), ["llueve"]);
    assert.match(
      candidateRejectionReason(pool[1].candidate, elAmor, 175),
      /palabras de otra canción \(llueve\)/,
    );
    assert.equal(isAcceptableCandidate(pool[1].candidate, elAmor, 175), false);
    const deSuVida = {
      title: "El Amor De Su Vida",
      uploader: 'Tito "El Bambino"',
      duration: 248,
    };
    assert.deepEqual(extraTitleWords(deSuVida, elAmor), ["vida"]);
    assert.equal(
      isAcceptableCandidate(deSuVida, elAmor, scoreCandidate(deSuVida, elAmor)),
      false,
    );
  });

  it("coletillas legitimas no son otra cancion", () => {
    const legitimos = [
      "Tito El Bambino - El Amor [El Patrón]",
      "Tito El Bambino - El Amor (El Patrón)",
      "El Amor (Official Audio)",
      "El Amor (Remasterizado 2011)",
      "El Amor (Letra)",
    ];
    for (const title of legitimos) {
      assert.deepEqual(
        extraTitleWords({ title, uploader: 'Tito "El Bambino"' }, elAmor),
        [],
        title,
      );
    }
    // En vivo pedido en Spotify: palabra del target, pasa.
    const enVivo = { ...elAmor, title: "El Amor (En Vivo)" };
    assert.deepEqual(
      extraTitleWords({ title: "El Amor (En Vivo)" }, enVivo),
      [],
    );
  });

  it("pool exacto: gana [El Patron], Llueve ni se sondea", async () => {
    const probedIds = [];
    const { scored: after } = await probeTopCandidates(
      pool.map(({ candidate, score }) => ({ candidate, score })),
      elAmor,
      async (candidate) => {
        probedIds.push(candidate.id);
        const entry = pool.find((e) => e.candidate.id === candidate.id);
        // El probe trae ademas album/artista/provided-to: nada de
        // eso debe re-puntuar (era el +55 del doble conteo).
        return {
          ...entry.probe,
          album: elAmor.album,
          artist: elAmor.artist,
          description: "Provided to YouTube by Universal Music Latino",
        };
      },
    );
    assert.deepEqual(probedIds.sort(), ["generico", "patron"]);
    const byId = Object.fromEntries(after.map((e) => [e.candidate.id, e.score]));
    // 185 + delta calidad (129 mp4a = +11); 164 + 16 (138 opus).
    assert.equal(byId.patron, 196);
    assert.equal(byId.generico, 180);
    // Sin sondear: score plano intacto, y rechazada al elegir.
    assert.equal(byId.llueve, 175);
    assert.equal(byId.invencible, 159);
    assert.equal(selectBestCandidate(after, elAmor).candidate.id, "patron");
  });

  it("delta de calidad: 175 con 141 kbps opus no pasa de ~203", async () => {
    const legitimo = {
      id: "legitimo",
      title: "El Amor [El Patrón]",
      uploader: 'Tito "El Bambino"',
      duration: 253,
    };
    const otro = {
      id: "otro",
      title: "Tito El Bambino - El Amor (Audio)",
      uploader: "Otro",
      duration: 247,
    };
    const { scored: after } = await probeTopCandidates(
      [
        { candidate: legitimo, score: 175 },
        { candidate: otro, score: 164 },
      ],
      elAmor,
      async (candidate) =>
        candidate.id === "legitimo"
          ? {
              abr: 141,
              acodec: "opus",
              album: elAmor.album,
              artist: elAmor.artist,
              description: "Provided to YouTube by Universal Music Latino",
            }
          : { abr: 138, acodec: "opus" },
    );
    const score = after.find((e) => e.candidate.id === "legitimo").score;
    // Solo +16 de calidad (141 opus): album/artista/provided-to
    // del probe no re-suman sus +35/+20/+35.
    assert.equal(score, 191);
    assert.ok(score <= 203);
  });
});
