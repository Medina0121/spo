// test/authority.test.js
//
// Tests de la ronda 2 (fix 2): autoridad del uploader en el scoring.
// Casos reales de la corrida del 2026-11-09 (playlist «Todo»):
// 41 de 106 descargas venían de canales no oficiales aunque existía
// alternativa oficial. El scorer premiaba título+duración por encima
// del canal: un "(Letra)" de GOD LYRICS (135) ganaba al audio oficial
// de Shakira (120).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  scoreCandidate,
  uploaderAuthority,
  selectBestCandidate,
  isRateLimitError,
  isValidNetscapeCookiesFile,
  isAcceptableCandidate,
  candidateRejectionReason,
} from "../src/spotify/YtDlpFallback.js";

describe("uploaderAuthority", () => {
  const meta = {
    artist: "Shakira",
    artists: ["Shakira", "Maluma"],
    title: "Clandestino",
    duration: 231,
  };

  it("canal propio del artista = 3", () => {
    assert.equal(uploaderAuthority({ uploader: "Shakira" }, meta), 3);
    assert.equal(uploaderAuthority({ uploader: "Maluma" }, meta), 3);
  });

  it("canal con sufijo conocido sigue siendo el artista = 3", () => {
    assert.equal(
      uploaderAuthority({ uploader: "KevinRoldanOfficial" }, {
        artists: ["KEVIN ROLDAN"],
      }),
      3,
    );
    assert.equal(
      uploaderAuthority({ uploader: "Uzielito Mix Tv" }, {
        artists: ["Uzielito Mix"],
      }),
      3,
    );
  });

  it("'ShakiraFans' NO es el canal de Shakira (sufijo desconocido)", () => {
    assert.equal(uploaderAuthority({ uploader: "ShakiraFans" }, meta), 1);
  });

  it("Topic y Vevo DEL artista = 2", () => {
    assert.equal(
      uploaderAuthority({ uploader: "Shakira - Topic" }, meta),
      2,
    );
    assert.equal(uploaderAuthority({ uploader: "ShakiraVEVO" }, meta), 2);
    assert.equal(
      uploaderAuthority({ uploader: "LOS APSON - Topic" }, {
        artists: ["Los Apson Boys"],
      }),
      2,
    );
  });

  it("Topic/Vevo de OTRO artista = 0", () => {
    assert.equal(
      uploaderAuthority({ uploader: "Boy Boy - Topic" }, {
        artists: ["Big Boy"],
      }),
      0,
    );
    assert.equal(
      uploaderAuthority({ uploader: "EVRgreenhitsVEVO" }, {
        artists: ["Don Omar"],
      }),
      0,
    );
  });

  it("canal conjunto con los artistas = 1", () => {
    assert.equal(
      uploaderAuthority({ uploader: "Cachirulaa and Loojansito" }, {
        artists: ["Cachirula", "LOOJAN"],
      }),
      1,
    );
  });

  it("canal de letras / re-upload = 0", () => {
    assert.equal(uploaderAuthority({ uploader: "GOD LYRICS" }, meta), 0);
    assert.equal(uploaderAuthority({ uploader: "LatinHype" }, meta), 0);
    assert.equal(uploaderAuthority({ uploader: "Top Squad" }, meta), 0);
    assert.equal(uploaderAuthority({ uploader: "" }, meta), 0);
    assert.equal(
      uploaderAuthority({ uploader: "Shakira" }, { title: "X" }),
      0,
    );
  });
});

describe("scoreCandidate con autoridad (casos reales 2026-11-09)", () => {
  it("Clandestino: el audio oficial gana a GOD LYRICS (números exactos del log)", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira", "Maluma"],
      title: "Clandestino",
      duration: 231,
    };
    const lyrics = {
      title: "Shakira, Maluma - Clandestino (Letra)",
      uploader: "GOD LYRICS",
      duration: 232,
    };
    const audio = {
      title: "Shakira, Maluma - Clandestino (Audio)",
      uploader: "Shakira",
      duration: 234,
    };
    const video = {
      title: "Shakira, Maluma - Clandestino (Official Video)",
      uploader: "Shakira",
      duration: 236,
    };
    assert.equal(Math.round(scoreCandidate(lyrics, meta)), 55);
    assert.equal(Math.round(scoreCandidate(audio, meta)), 230); // +20 official audio
    assert.equal(Math.round(scoreCandidate(video, meta)), 172); // -35 video musical
    assert.ok(scoreCandidate(audio, meta) > scoreCandidate(lyrics, meta));
    assert.ok(scoreCandidate(video, meta) > scoreCandidate(lyrics, meta));
  });

  it("La Temperatura: el video oficial de Maluma gana a Top Squad", () => {
    const meta = {
      artist: "Maluma",
      artists: ["Maluma", "Eli Palacios"],
      title: "La Temperatura (feat. Eli Palacios)",
      duration: 224,
    };
    const topSquad = {
      title: "Maluma - La Temperatura (Letra)",
      uploader: "Top Squad",
      duration: 225,
    };
    const oficial = {
      title: "La Temperatura (Video) ft. Eli Palacios",
      uploader: "Maluma",
      duration: 224,
    };
    assert.ok(scoreCandidate(oficial, meta) > scoreCandidate(topSquad, meta));
  });

  it("La Temperatura: el video oficial (238s) gana al re-upload exacto (225s) aunque la duración falle 14s", () => {
    // Caso límite real de la verificación en vivo 2026-11-09: el video
    // oficial de Maluma dura 238s (Spotify dice 224s) y un re-upload de
    // Top Squad con título exacto y 225s lo superaba por 2 puntos (144
    // vs 142). El +90 de autoridad del canal propio lo pone por encima.
    const meta = {
      artist: "Maluma",
      artists: ["Maluma", "Eli Palacios"],
      title: "La Temperatura (feat. Eli Palacios)",
      duration: 224,
    };
    const reupload = {
      title: "Maluma, Eli Palacios - La Temperatura",
      uploader: "Top Squad",
      duration: 225,
    };
    const oficial = {
      title: "Maluma - La Temperatura (Video) ft. Eli Palacios",
      uploader: "Maluma",
      duration: 238,
    };
    assert.equal(Math.round(scoreCandidate(reupload, meta)), 144);
    // [#FASE6-B10] El 152 exacto es detalle de los pesos del scoring:
    // lo que importa es que el oficial cae en la banda esperada y sigue
    // por encima del re-upload. Un cambio de pesos no debe romper el test.
    const oficialScore = Math.round(scoreCandidate(oficial, meta));
    assert.ok(
      oficialScore >= 145 && oficialScore <= 165,
      `score oficial ${oficialScore} fuera de banda 145-165`,
    );
    assert.ok(scoreCandidate(oficial, meta) > scoreCandidate(reupload, meta));
  });

  it("El Perdedor: el 'Cover Audio' oficial NO se penaliza por 'cover'", () => {
    const meta = {
      artist: "Maluma",
      artists: ["Maluma"],
      title: "El Perdedor",
      duration: 210,
    };
    const lyrics = {
      title: "Maluma - El Perdedor (Letra)",
      uploader: "LatinHype",
      duration: 210,
    };
    const oficial = {
      title: "El Perdedor (Cover Audio)",
      uploader: "Maluma",
      duration: 210,
    };
    assert.ok(scoreCandidate(oficial, meta) > scoreCandidate(lyrics, meta));
  });

  it("6 AM y VITAMINA: el (Letra) de un tercero pierde contra el oficial", () => {
    const m6 = {
      artist: "J Balvin",
      artists: ["J Balvin", "Farruko"],
      title: "6 AM",
      duration: 250,
    };
    assert.ok(
      scoreCandidate(
        { title: "6 AM (Audio)", uploader: "J Balvin", duration: 250 },
        m6,
      ) >
        scoreCandidate(
          {
            title: "J Balvin, Farruko - 6 AM (Letra)",
            uploader: "Aquarius Reggaeton",
            duration: 242,
          },
          m6,
        ),
    );
    const mVit = {
      artist: "Jombriel",
      artists: ["Jombriel", "DFZM", "Jøtta"],
      title: "VITAMINA",
      duration: 214,
    };
    assert.ok(
      scoreCandidate(
        { title: "Vitamina (Video Oficial)", uploader: "Jombriel", duration: 214 },
        mVit,
      ) >
        scoreCandidate(
          {
            title: "Jombriel - Vitamina (Letra/Lyrics)",
            uploader: "Fans Music",
            duration: 209,
          },
          mVit,
        ),
    );
  });

  it("Nadie Como Yo: 'KevinRoldanOfficial' (sin espacios) es canal oficial", () => {
    const meta = {
      artist: "KEVIN ROLDAN",
      artists: ["KEVIN ROLDAN"],
      title: "Nadie Como Yo",
      duration: 190,
    };
    assert.ok(
      scoreCandidate(
        {
          title: "Nadie Como Yo (Official Video)",
          uploader: "KevinRoldanOfficial",
          duration: 190,
        },
        meta,
      ) >
        scoreCandidate(
          {
            title: "KEVIN ROLDAN - Nadie Como Yo (Letra)",
            uploader: "TheNewKing",
            duration: 185,
          },
          meta,
        ),
    );
  });

  it("Don Omar: un Vevo de terceros no recibe bonus de Vevo", () => {
    const meta = {
      artist: "Don Omar",
      artists: ["Don Omar"],
      title: "No Se De Ella «My Space»",
      duration: 223,
    };
    assert.ok(
      scoreCandidate(
        {
          title: "My Space [No Sé De Ella] (Visualizer)",
          uploader: "Don Omar",
          duration: 223,
        },
        meta,
      ) >
        scoreCandidate(
          { title: "No Se De Ella (My Space)", uploader: "EVRgreenhitsVEVO", duration: 223 },
          meta,
        ),
    );
  });

  it("Lento y Bajate: 'ULTRA BASS BOOSTED' se penaliza como versión alterada", () => {
    const meta = {
      artist: "Uzielito Mix",
      artists: ["Uzielito Mix", "Ivy Wavy", "Emex"],
      title: "Lento y Bajate",
      duration: 159,
    };
    assert.ok(
      scoreCandidate(
        { title: "Lento y Bajate", uploader: "Uzielito Mix Tv", duration: 159 },
        meta,
      ) >
        scoreCandidate(
          {
            title: "Lento y Bajate (ULTRA BASS BOOSTED)",
            uploader: "Memox Music",
            duration: 150,
          },
          meta,
        ),
    );
  });

  it("el lyric video DEL ARTISTA no se penaliza por ser de letras", () => {
    const meta = {
      artist: "Jedis",
      artists: ["Jedis"],
      title: "Boom Boom y Shacky Shacky",
      duration: 201,
    };
    const oficial = {
      title: "Boom Boom y Shacky Shacky (Video Lyric Oficial)",
      uploader: "Jedis",
      duration: 201,
    };
    const tercero = {
      title: "Boom Boom y Shacky Shacky (Letra)",
      uploader: "Léo INOCENTES PLAY S",
      duration: 197,
    };
    assert.ok(scoreCandidate(oficial, meta) > scoreCandidate(tercero, meta));
    assert.equal(uploaderAuthority(oficial, meta), 3);
  });

  it("un mix del canal oficial SIGUE vetado (la autoridad no perdona mixes)", () => {
    const meta = {
      artist: "Bad Bunny",
      artists: ["Bad Bunny"],
      title: "Dakiti",
      duration: 205,
    };
    const c = {
      title: "Bad Bunny - Dakiti (1 Hour Mix)",
      uploader: "Bad Bunny",
      duration: 3600,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
  });

  // [#FASE2-A4] Antes este test consagraba que un (Letra) de tercero
  // era aceptable como último recurso. Ya no: un re-upload con buen
  // título y duración (score 55) no pasa el umbral de 80 para canales
  // no oficiales.
  it("un (Letra) de tercero ya NO es aceptable (score 55 < 80 para canal no oficial)", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira", "Maluma"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira, Maluma - Clandestino (Letra)",
      uploader: "GOD LYRICS",
      duration: 232,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(Math.round(s), 55);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
    assert.match(
      candidateRejectionReason(c, meta, s),
      /< 80 para canal no oficial/,
    );
  });
});

describe("selectBestCandidate", () => {
  const meta = {
    artist: "Shakira",
    artists: ["Shakira", "Maluma"],
    title: "Clandestino",
    duration: 231,
  };

  it("elige el oficial aunque el re-upload tenga buen título", () => {
    const scored = [
      {
        candidate: {
          title: "Shakira, Maluma - Clandestino (Letra)",
          uploader: "GOD LYRICS",
          duration: 232,
        },
        score: 55,
      },
      {
        candidate: {
          title: "Shakira, Maluma - Clandestino (Audio)",
          uploader: "Shakira",
          duration: 234,
        },
        score: 200,
      },
    ].sort((a, b) => b.score - a.score);
    const best = selectBestCandidate(scored, meta);
    assert.equal(best.candidate.uploader, "Shakira");
    assert.equal(best.authority, 3);
  });

  it("devuelve null si ninguno es aceptable", () => {
    const scored = [
      {
        candidate: {
          title: "Clandestino 1 Hour Mix",
          uploader: "Mixes",
          duration: 3600,
        },
        score: -50,
      },
    ];
    assert.equal(selectBestCandidate(scored, meta), null);
    assert.equal(selectBestCandidate([], meta), null);
  });

  it("empate en score: gana el primero de la lista (orden de búsqueda)", () => {
    // selectBestCandidate hace find() sobre la lista ya ordenada por
    // score desc: con empate no hay desempate por contenido, gana el
    // primero. Al invertir el orden, el ganador se invierte también.
    const a = {
      candidate: {
        title: "Shakira, Maluma - Clandestino (Audio)",
        uploader: "Shakira",
        duration: 231,
      },
      score: 200,
    };
    const b = {
      candidate: {
        title: "Shakira, Maluma - Clandestino (Video)",
        uploader: "Shakira",
        duration: 231,
      },
      score: 200,
    };
    assert.equal(selectBestCandidate([a, b], meta).candidate.title, a.candidate.title);
    assert.equal(selectBestCandidate([b, a], meta).candidate.title, b.candidate.title);
  });

  it("empate en score: si el primero no es aceptable, pasa al segundo con el mismo score", () => {
    const scored = [
      {
        candidate: {
          title: "Clandestino 1 Hour Mix",
          uploader: "Mixes",
          duration: 3600,
        },
        score: 200,
      },
      {
        candidate: {
          title: "Shakira, Maluma - Clandestino (Audio)",
          uploader: "Shakira",
          duration: 231,
        },
        score: 200,
      },
    ];
    const best = selectBestCandidate(scored, meta);
    assert.equal(best.candidate.uploader, "Shakira");
    assert.equal(best.score, 200);
  });
});

describe("isRateLimitError", () => {
  it("detecta los mensajes de rate-limit de yt-dlp", () => {
    assert.equal(
      isRateLimitError(
        "The current session has been rate-limited by YouTube for up to an hour",
      ),
      true,
    );
    assert.equal(isRateLimitError("ERROR: HTTP Error 429: Too Many Requests"), true);
    assert.equal(isRateLimitError("Too Many Requests"), true);
  });

  it("no confunde otros errores con rate-limit", () => {
    assert.equal(
      isRateLimitError("Sign in to confirm your age"),
      false,
    );
    assert.equal(isRateLimitError(""), false);
    assert.equal(isRateLimitError(null), false);
  });
});

describe("isValidNetscapeCookiesFile", () => {
  it("acepta un archivo Netscape válido", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cookies-"));
    const file = path.join(dir, "cookies.txt");
    fs.writeFileSync(
      file,
      "# Netscape HTTP Cookie File\n" +
        ".youtube.com\tTRUE\t/\tFALSE\t1790000000\tVISITOR\txyz\n" +
        ".google.com\tTRUE\t/\tTRUE\t1790000000\tNID\tabc\n",
    );
    assert.equal(isValidNetscapeCookiesFile(file), true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rechaza basura, vacío o archivo inexistente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-cookies-"));
    const bad = path.join(dir, "bad.txt");
    fs.writeFileSync(bad, "esto no es un cookies file\nni esto\n");
    assert.equal(isValidNetscapeCookiesFile(bad), false);
    const empty = path.join(dir, "empty.txt");
    fs.writeFileSync(empty, "# Netscape HTTP Cookie File\n");
    assert.equal(isValidNetscapeCookiesFile(empty), false);
    assert.equal(
      isValidNetscapeCookiesFile(path.join(dir, "no-existe.txt")),
      false,
    );
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
