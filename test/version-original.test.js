// test/version-original.test.js
// [#VERSION-ORIGINAL] Caso real 2026-12-12: "El Amor" de Tito
// "El Bambino" (El Patron, 4:08) bajo sin la voz de mujer del intro:
// otra version con mismo titulo/artista/duracion. La defensa es
// preferir la fuente del album (Topic / Provided to YouTube by /
// album coincidente) y penalizar versiones alternas etiquetadas.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compareScoredCandidates,
  isAcceptableCandidate,
  scoreCandidate,
  selectBestCandidate,
} from "../src/spotify/YtDlpFallback.js";

const elAmor = {
  artist: 'Tito "El Bambino"',
  artists: ['Tito "El Bambino"'],
  title: "El Amor",
  duration: 248,
  album: "El Patrón",
};

const scored = (cands, meta) =>
  cands
    .map((candidate) => ({ candidate, score: scoreCandidate(candidate, meta) }))
    .sort((a, b) => compareScoredCandidates(a, b, meta));

describe("version original vs alterna (El Amor)", () => {
  it("el Topic gana al re-upload exacto con 'Official Audio' en el titulo", () => {
    const topic = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 250,
    };
    const reupload = {
      title: "Tito El Bambino - El Amor (Official Audio)",
      uploader: "Musica Latina",
      duration: 248,
    };
    const best = selectBestCandidate(scored([reupload, topic], elAmor), elAmor);
    assert.equal(best.candidate.uploader, "Tito El Bambino - Topic");
    assert.ok(scoreCandidate(topic, elAmor) > scoreCandidate(reupload, elAmor));
  });

  it("'Version Solo' del propio Topic pierde contra el Topic limpio", () => {
    const limpio = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
    };
    const solo = {
      title: "El Amor (Version Solo)",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
    };
    assert.ok(scoreCandidate(limpio, elAmor) - scoreCandidate(solo, elAmor) >= 70);
    const best = selectBestCandidate(scored([solo, limpio], elAmor), elAmor);
    assert.equal(best.candidate.title, "El Amor");
  });

  it("acustica/regrabada/tributo penalizan aunque el canal sea oficial", () => {
    const base = {
      title: "El Amor",
      uploader: "Tito El Bambino",
      duration: 248,
    };
    for (const extra of ["(Versión Acústica)", "(Regrabada)", "(Tributo)"]) {
      const alt = { ...base, title: `El Amor ${extra}` };
      assert.ok(
        scoreCandidate(base, elAmor) - scoreCandidate(alt, elAmor) >= 70,
        extra,
      );
    }
  });

  it("si Spotify pide la version acustica, no se penaliza", () => {
    const meta = { ...elAmor, title: "El Amor (Versión Acústica)" };
    const c = {
      title: "El Amor (Versión Acústica)",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
    };
    const sinEtiqueta = { ...c, title: "El Amor" };
    assert.ok(scoreCandidate(c, meta) >= scoreCandidate(sinEtiqueta, meta));
  });

  it("album coincidente y 'Provided to YouTube by' suman como origen del album", () => {
    const generico = {
      title: "Tito El Bambino - El Amor",
      uploader: "Canal X",
      duration: 248,
    };
    const delAlbum = {
      ...generico,
      album: "El Patrón",
      description: "Provided to YouTube by Universal Music Latino",
    };
    assert.equal(
      scoreCandidate(delAlbum, elAmor) - scoreCandidate(generico, elAmor),
      70,
    );
  });

  it("invitado en artists[] ausente del candidato penaliza (sin voz invitada)", () => {
    const meta = {
      artist: "Artista Uno",
      artists: ["Artista Uno", "Invitada Dos"],
      title: "Cancion Juntos",
      duration: 200,
    };
    const conInvitada = {
      title: "Artista Uno, Invitada Dos - Cancion Juntos",
      uploader: "Canal X",
      duration: 200,
    };
    const sinInvitada = {
      title: "Artista Uno - Cancion Juntos",
      uploader: "Canal X",
      duration: 200,
    };
    // -40 de penalizacion, parcialmente compensado por el Jaccard
    // que premia el titulo mas corto: diferencia neta >= 25.
    assert.ok(
      scoreCandidate(conInvitada, meta) - scoreCandidate(sinInvitada, meta) >= 25,
    );
  });

  it("empate de score: desempata autoridad y luego duracion exacta", () => {
    const reupload = {
      candidate: { title: "El Amor", uploader: "Musica Latina", duration: 248 },
      score: 200,
    };
    const topic = {
      candidate: {
        title: "El Amor",
        uploader: "Tito El Bambino - Topic",
        duration: 250,
      },
      score: 200,
    };
    assert.ok(compareScoredCandidates(topic, reupload, elAmor) < 0);
    assert.ok(compareScoredCandidates(reupload, topic, elAmor) > 0);
  });

  it("el Topic sigue siendo aceptable (no se rompe Fase 0)", () => {
    const topic = {
      title: "El Amor",
      uploader: "Tito El Bambino - Topic",
      duration: 248,
    };
    assert.equal(
      isAcceptableCandidate(topic, elAmor, scoreCandidate(topic, elAmor)),
      true,
    );
  });
});
