// test/scoring.test.js
//
// Tests del corazón del proyecto: el scoring de candidatos de YouTube.
// Aquí es donde se decide si se descarga la pista CORRECTA o un mix.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  scoreCandidate,
  isMixCandidate,
  isAcceptableCandidate,
  candidateRejectionReason,
  recentAudioMatches,
  trackMatchesFile,
  tokenizeArgs,
  splitArtistTitle,
  splitArtistNames,
  normalizeForMatch,
} from "../src/spotify/YtDlpFallback.js";

const meta = {
  artist: "Bad Bunny",
  artists: ["Bad Bunny"],
  title: "Dakiti",
  duration: 205,
};

describe("isMixCandidate", () => {
  it("detecta mixes y compilaciones", () => {
    assert.equal(isMixCandidate("Bad Bunny - Dakiti (1 Hour Mix)", "Dakiti"), true);
    assert.equal(isMixCandidate("Dakiti - Full Album", "Dakiti"), true);
    assert.equal(isMixCandidate("Bad Bunny Greatest Hits Playlist", "Dakiti"), true);
    assert.equal(isMixCandidate("Dakiti DJ Mix", "Dakiti"), true);
    assert.equal(isMixCandidate("Dakiti Nonstop Mix", "Dakiti"), true);
    assert.equal(isMixCandidate("Dakiti Megamix 2024", "Dakiti"), true);
  });

  it("no veta cuando el usuario sí pidió un mix", () => {
    assert.equal(isMixCandidate("Dakiti (DJ Mix)", "Dakiti (DJ Mix)"), false);
  });

  it("no veta la pista normal con extras inocentes", () => {
    assert.equal(
      isMixCandidate("Bad Bunny - Dakiti (Official Video)", "Dakiti"),
      false,
    );
    assert.equal(
      isMixCandidate("Bad Bunny - Dakiti (Letra/Lyrics)", "Dakiti"),
      false,
    );
  });
});

describe("scoreCandidate", () => {
  it("puntúa alto el match exacto con duración", () => {
    const s = scoreCandidate(
      { title: "Bad Bunny - Dakiti", uploader: "Bad Bunny", duration: 205 },
      meta,
    );
    assert.ok(s >= 150, `score ${s} debería ser >= 150`);
  });

  it("penaliza fuerte la duración muy distinta (mix de 1 hora)", () => {
    const exact = scoreCandidate(
      { title: "Bad Bunny - Dakiti", uploader: "Bad Bunny", duration: 205 },
      meta,
    );
    const mix = scoreCandidate(
      { title: "Bad Bunny - Dakiti", uploader: "Bad Bunny", duration: 3600 },
      meta,
    );
    assert.ok(mix < exact - 100, `mix ${mix} vs exacto ${exact}`);
  });

  it("penaliza el mix aunque el título coincida", () => {
    const s = scoreCandidate(
      {
        title: "Bad Bunny - Dakiti (1 Hour Mix)",
        uploader: "Mix Channel",
        duration: 3600,
      },
      meta,
    );
    assert.ok(s < 0, `score ${s} debería ser negativo`);
  });
});

describe("isAcceptableCandidate", () => {
  it("acepta el video oficial", () => {
    const c = {
      title: "Bad Bunny - Dakiti (Video Oficial)",
      uploader: "Bad Bunny",
      duration: 207,
    };
    assert.equal(isAcceptableCandidate(c, meta, scoreCandidate(c, meta)), true);
    assert.equal(candidateRejectionReason(c, meta, scoreCandidate(c, meta)), null);
  });

  it("rechaza el mix con su motivo", () => {
    const c = {
      title: "Bad Bunny - Dakiti 1 Hour Mix",
      uploader: "Mixes",
      duration: 3600,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
    assert.equal(candidateRejectionReason(c, meta, s), "es un mix/compilación");
  });

  it("rechaza otro artista con el mismo título", () => {
    const c = { title: "Dakiti (Cover)", uploader: "Otro Artista", duration: 205 };
    const s = scoreCandidate(c, meta);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
    assert.equal(candidateRejectionReason(c, meta, s), "el artista no coincide");
  });

  it("rechaza una duración muy distinta", () => {
    const c = { title: "Bad Bunny - Dakiti", uploader: "Bad Bunny", duration: 400 };
    const s = scoreCandidate(c, meta);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
    assert.equal(candidateRejectionReason(c, meta, s), "la duración no coincide");
  });

  it("rechaza un título que no tiene nada que ver", () => {
    const c = { title: "Otra Canción Diferente", uploader: "Bad Bunny", duration: 205 };
    const s = scoreCandidate(c, meta);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
  });

  it("umbral mínimo: un oficial con score 40 pasa y con 39 no", () => {
    // [#FASE6-B10] Antes el test usaba la constante bajo test como
    // expectativa (`MIN_ACCEPT_SCORE > 0`), así que pasaba aunque el
    // valor cambiara. Los literales 40/80 fijan la decisión de Fase 2:
    // si alguien cambia el umbral, este test debe cambiar con él.
    const c = { title: "Bad Bunny - Dakiti", uploader: "Bad Bunny", duration: 205 };
    assert.equal(candidateRejectionReason(c, meta, 40), null);
    assert.match(candidateRejectionReason(c, meta, 39), /score 39 < 40/);
  });

  it("umbral no oficial: score 80 pasa y 79 no", () => {
    const c = { title: "Bad Bunny - Dakiti", uploader: "RandomChannel", duration: 205 };
    assert.equal(candidateRejectionReason(c, meta, 80), null);
    assert.match(
      candidateRejectionReason(c, meta, 79),
      /score 79 < 80 para canal no oficial/,
    );
  });
});

describe("recentAudioMatches", () => {
  it("acepta el archivo correcto", () => {
    assert.equal(
      recentAudioMatches("Bad Bunny - Dakiti.opus", "Dakiti", "Bad Bunny"),
      true,
    );
  });

  it("rechaza el archivo de otra pista aunque comparta artista", () => {
    assert.equal(
      recentAudioMatches(
        "Bad Bunny - La Noche de Anoche.opus",
        "Dakiti",
        "Bad Bunny",
      ),
      false,
    );
  });

  it("rechaza sin título ni artista (mejor fallar que adivinar)", () => {
    assert.equal(recentAudioMatches("algo.mp3", "", ""), false);
  });
});

describe("helpers de yt-dlp", () => {
  it("tokenizeArgs respeta comillas y escapes", () => {
    assert.deepEqual(tokenizeArgs('--a 1 --b "x y" --c \'z w\''), [
      "--a",
      "1",
      "--b",
      "x y",
      "--c",
      "z w",
    ]);
    assert.deepEqual(tokenizeArgs('-S "abr,acodec:opus" -N 4'), [
      "-S",
      "abr,acodec:opus",
      "-N",
      "4",
    ]);
  });

  it("splitArtistTitle separa artista y título", () => {
    assert.deepEqual(splitArtistTitle("Bad Bunny - Dakiti"), {
      artist: "Bad Bunny",
      title: "Dakiti",
      clean: "Bad Bunny - Dakiti",
    });
    assert.equal(splitArtistTitle("Dakiti").title, "Dakiti");
  });

  it("normalizeForMatch quita acentos, feat y puntuación", () => {
    assert.equal(normalizeForMatch("Desnúdate (feat. X)"), "desnudate");
    assert.equal(normalizeForMatch("¡Quédate! [Remaster]"), "quedate");
  });

  it("trackMatchesFile exige título y artista", () => {
    const track = { name: "Dakiti", artists: ["Bad Bunny"] };
    assert.equal(trackMatchesFile(track, "Bad Bunny - Dakiti.opus"), true);
    assert.equal(
      trackMatchesFile(track, "Bad Bunny - La Noche de Anoche.opus"),
      false,
    );
    assert.equal(trackMatchesFile(track, "Otro - Dakiti.opus"), false);
  });

  it("trackMatchesFile cubre títulos cortos", () => {
    const track = { name: "Ai", artists: ["Artista"] };
    assert.equal(trackMatchesFile(track, "Artista - Ai.opus"), true);
  });
});

describe("falsos negativos del artista (casos reales de la playlist)", () => {
  it("normalizeForMatch pliega ligaduras: Mœnia -> moenia", () => {
    assert.equal(normalizeForMatch("Mœnia"), "moenia");
    assert.equal(normalizeForMatch("Cœur de pirate"), "coeur de pirate");
    assert.equal(normalizeForMatch("Æsop Rock"), "aesop rock");
  });

  it("splitArtistNames separa 'A & B' en dos artistas", () => {
    assert.deepEqual(
      splitArtistNames({ artists: ["Enrique Guzmán & Teen Tops"] }),
      ["enrique guzman", "teen tops"],
    );
    assert.deepEqual(
      splitArtistNames({
        artists: ["Enrique Iglesias", "Juan Luis Guerra"],
        artist: "Enrique Iglesias",
      }),
      ["enrique iglesias", "juan luis guerra"],
    );
  });

  it("acepta 'Moenia - Ni Tú Ni Nadie' para Mœnia (ligadura)", () => {
    const m = {
      title: "Ni Tú Ni Nadie",
      artist: "Mœnia",
      artists: ["Mœnia"],
      duration: 226,
    };
    const c = {
      title: "Moenia - Ni Tú Ni Nadie (Audio)",
      uploader: "Luis Fernando Flores",
      duration: 226,
    };
    const s = scoreCandidate(c, m);
    assert.equal(isAcceptableCandidate(c, m, s), true);
    assert.equal(candidateRejectionReason(c, m, s), null);
  });

  it("acepta 'La Plaga' del canal ENRIQUE GUZMAN Y LOS TEEN TOPS - Topic", () => {
    const m = {
      title: "La plaga - Remastered",
      artist: "Enrique Guzmán & Teen Tops",
      artists: ["Enrique Guzmán & Teen Tops"],
      duration: 130,
    };
    const c = {
      title: "La Plaga (2002 REMASTERIZADO)",
      uploader: "ENRIQUE GUZMAN Y LOS TEEN TOPS - Topic",
      duration: 130,
    };
    const s = scoreCandidate(c, m);
    assert.equal(isAcceptableCandidate(c, m, s), true);
    assert.equal(candidateRejectionReason(c, m, s), null);
  });

  it("acepta 'Fue en un Café' del canal LOS APSON - Topic (fallback por palabras)", () => {
    const m = {
      title: "Fue en un Café",
      artist: "Los Apson Boys",
      artists: ["Los Apson Boys"],
      duration: 184,
    };
    const c = {
      title: "Fue en un Café",
      uploader: "LOS APSON - Topic",
      duration: 184,
    };
    const s = scoreCandidate(c, m);
    assert.equal(isAcceptableCandidate(c, m, s), true);
    assert.equal(candidateRejectionReason(c, m, s), null);
  });

  it("el fallback por palabras NO acepta por un solo artículo común", () => {
    const m = {
      title: "La Puerta Negra",
      artist: "Los Bukis",
      artists: ["Los Bukis"],
      duration: 200,
    };
    const c = {
      title: "Los Tigres del Norte - La Puerta Negra",
      uploader: "Los Tigres del Norte - Topic",
      duration: 200,
    };
    const s = scoreCandidate(c, m);
    assert.equal(isAcceptableCandidate(c, m, s), false);
    assert.equal(candidateRejectionReason(c, m, s), "el artista no coincide");
  });
});
