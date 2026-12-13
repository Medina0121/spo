// test/audio-quality.test.js
//
// Tests de la Fase 2 (calidad de audio): verificación ffprobe
// post-descarga (C1), --format explícito (A1), duración como veto
// (A2), umbral 80 para no oficiales (A4), scoring con bitrate/códec
// (M2) y normalización (M3).
//
// Los tests de verifyDownloadedAudio usan archivos reales generados
// con ffmpeg (tono sine, NO silencio: el silencio se comprime a casi
// nada y falsearía el bitrate). Si faltan ffmpeg/ffprobe, se saltan.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  verifyDownloadedAudio,
  buildYtDlpFormatSelector,
  scoreCandidate,
  candidateRejectionReason,
  isMixCandidate,
  isAcceptableCandidate,
} from "../src/spotify/YtDlpFallback.js";

const has = (cmd, args) =>
  spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const HAS_FFMPEG = has("ffmpeg", ["-version"]);
const HAS_FFPROBE = has("ffprobe", ["-version"]);
const HAS_AUDIO_TOOLS = HAS_FFMPEG && HAS_FFPROBE;

// Genera un tono real (sine 440 Hz) de `seconds` s. Un fixture de
// 30 s a 192 kbps ronda los 700 KB, muy por encima del mínimo de
// 100 KB; uno de 5 s a 128 kbps son ~80 KB y fallaría el chequeo de
// tamaño por eso (no usar fixtures cortos para el caso OK).
const makeTone = (
  dir,
  name,
  { seconds = 30, bitrate = "192k", codec = "libopus" } = {},
) => {
  const file = path.join(dir, name);
  const r = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-c:a",
      codec,
      "-b:a",
      bitrate,
      file,
    ],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, `ffmpeg falló: ${r.stderr}`);
  return file;
};

describe("verifyDownloadedAudio (C1)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spo-audio-quality-"));

  it(
    "acepta un opus 192k de 30 s con la duración esperada",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "ok.opus", {});
      const v = verifyDownloadedAudio(file, {
        expectedDuration: 30,
        expectedFormat: "opus",
      });
      assert.equal(v.ok, true);
      assert.equal(v.codec, "opus");
      assert.ok(v.bitrateKbps >= 96, `bitrate ${v.bitrateKbps}`);
      assert.ok(Math.abs(v.duration - 30) < 1);
    },
  );

  it(
    "acepta sin duración esperada (no hay contra qué comparar)",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "nodur.opus", {});
      const v = verifyDownloadedAudio(file, { expectedFormat: "opus" });
      assert.equal(v.ok, true);
    },
  );

  it("rechaza un archivo de 0 bytes", () => {
    const file = path.join(tmp, "empty.opus");
    fs.writeFileSync(file, "");
    const v = verifyDownloadedAudio(file, { expectedFormat: "opus" });
    assert.equal(v.ok, false);
    assert.match(v.reason, /chico/);
  });

  it(
    "rechaza un archivo truncado a 50 KB",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "trunc.opus", {});
      const buf = fs.readFileSync(file);
      const cut = path.join(tmp, "trunc50.opus");
      fs.writeFileSync(cut, buf.subarray(0, 50 * 1024));
      const v = verifyDownloadedAudio(cut, {
        expectedDuration: 30,
        expectedFormat: "opus",
      });
      assert.equal(v.ok, false);
      assert.match(v.reason, /chico/);
    },
  );

  it(
    "rechaza un opus a 48 kbps (bitrate < 96)",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "low.opus", { bitrate: "48k" });
      const v = verifyDownloadedAudio(file, {
        expectedDuration: 30,
        expectedFormat: "opus",
      });
      assert.equal(v.ok, false);
      assert.match(v.reason, /bitrate/);
    },
  );

  it(
    "rechaza un mp3 cuando se esperaba opus (códec distinto)",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "wrong.mp3", { codec: "libmp3lame" });
      const v = verifyDownloadedAudio(file, {
        expectedDuration: 30,
        expectedFormat: "opus",
      });
      assert.equal(v.ok, false);
      assert.match(v.reason, /códec/);
    },
  );

  it(
    "rechaza cuando la duración difiere > 15 s de la esperada",
    { skip: !HAS_AUDIO_TOOLS },
    () => {
      const file = makeTone(tmp, "short.opus", {});
      const v = verifyDownloadedAudio(file, {
        expectedDuration: 300,
        expectedFormat: "opus",
      });
      assert.equal(v.ok, false);
      assert.match(v.reason, /duración/);
    },
  );

  it("rechaza un archivo que no existe", () => {
    const v = verifyDownloadedAudio(path.join(tmp, "no-existe.opus"), {});
    assert.equal(v.ok, false);
    assert.match(v.reason, /no existe/);
  });
});

describe("buildYtDlpFormatSelector (A1)", () => {
  it("opus pide opus primero", () => {
    assert.equal(
      buildYtDlpFormatSelector("opus"),
      "bestaudio[ext=opus]/bestaudio[acodec=opus]/bestaudio",
    );
  });

  it("mp3 pide mp3 primero", () => {
    assert.equal(
      buildYtDlpFormatSelector("mp3"),
      "bestaudio[ext=mp3]/bestaudio[acodec=mp3]/bestaudio",
    );
  });

  it("m4a pide m4a/mp4a", () => {
    assert.equal(
      buildYtDlpFormatSelector("m4a"),
      "bestaudio[ext=m4a]/bestaudio[acodec=mp4a]/bestaudio",
    );
  });

  it("flac pide solo flac", () => {
    assert.equal(
      buildYtDlpFormatSelector("flac"),
      "bestaudio[ext=flac]/bestaudio",
    );
  });

  it("best cae a bestaudio/best", () => {
    assert.equal(buildYtDlpFormatSelector("best"), "bestaudio/best");
  });

  it("indefinido cae al default del proyecto (opus)", () => {
    assert.equal(
      buildYtDlpFormatSelector(undefined),
      "bestaudio[ext=opus]/bestaudio[acodec=opus]/bestaudio",
    );
  });
});

describe("scoreCandidate con abr/acodec (M2)", () => {
  const meta = {
    artist: "Shakira",
    artists: ["Shakira"],
    title: "Clandestino",
    duration: 231,
  };
  const base = {
    title: "Shakira - Clandestino",
    uploader: "shakiraVEVO",
    duration: 231,
  };

  it("abr 160 + opus puntúa más que abr 48", () => {
    const hi = scoreCandidate({ ...base, abr: 160, acodec: "opus" }, meta);
    const lo = scoreCandidate({ ...base, abr: 48, acodec: "mp3" }, meta);
    // [#CALIDAD-AUDIO] +15 (abr>=160) +8 (opus) frente a -50 (abr<64):
    // 73 de diferencia.
    assert.equal(hi - lo, 73);
  });

  it("sin abr/acodec el score no cambia", () => {
    const plain = scoreCandidate({ ...base }, meta);
    const nulled = scoreCandidate(
      { ...base, abr: null, acodec: null },
      meta,
    );
    assert.equal(plain, nulled);
  });
});

describe("duración como veto (A2)", () => {
  it("diff 31 con autoridad 3 + título exacto sigue aceptable", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "Shakira",
      duration: 262,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(candidateRejectionReason(c, meta, s), null);
    assert.equal(isAcceptableCandidate(c, meta, s), true);
  });

  it("diff 60 con autoridad 3 + título exacto sigue aceptable (intro/outro)", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "Shakira",
      duration: 291,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(candidateRejectionReason(c, meta, s), null);
  });

  it("diff 31 con autoridad 0 se rechaza", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "Random Channel",
      duration: 262,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(
      candidateRejectionReason(c, meta, s),
      "la duración no coincide",
    );
  });

  it("duration null con autoridad 2 + cobertura 1 sigue aceptable", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "Shakira - Topic",
      duration: null,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(candidateRejectionReason(c, meta, s), null);
  });

  it("duration null con autoridad 0 se rechaza", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "Random Channel",
      duration: null,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(
      candidateRejectionReason(c, meta, s),
      "duración desconocida",
    );
  });
});

describe("umbral 80 para no oficiales (A4)", () => {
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

  it("lyrics re-upload con score 55 ya no es aceptable", () => {
    const s = scoreCandidate(c, meta);
    assert.equal(Math.round(s), 55);
    assert.equal(isAcceptableCandidate(c, meta, s), false);
  });

  it("el mismo candidato con score 85 sí pasaría, con 79 no", () => {
    assert.equal(isAcceptableCandidate(c, meta, 85), true);
    assert.equal(isAcceptableCandidate(c, meta, 79), false);
  });
});

describe("normalización (M3)", () => {
  it("isMixCandidate cubre '2 Hour Mix' y '3 hours'", () => {
    assert.equal(isMixCandidate("Artist - Song (2 Hour Mix)", "Song"), true);
    assert.equal(isMixCandidate("3 hours of hits", "Song"), true);
    assert.equal(isMixCandidate("Artist - Song (1 Hour Mix)", "Song"), true);
  });

  it("feat ausente puntúa 30 menos que feat presente", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino (feat. Maluma)",
      duration: 231,
    };
    const withFeat = {
      title: "Shakira - Clandestino (feat. Maluma)",
      uploader: "Shakira",
      duration: 231,
    };
    const withoutFeat = {
      title: "Shakira - Clandestino",
      uploader: "Shakira",
      duration: 231,
    };
    const otherFeat = {
      title: "Shakira - Clandestino (feat. J Balvin)",
      uploader: "Shakira",
      duration: 231,
    };
    const sWith = scoreCandidate(withFeat, meta);
    assert.equal(sWith - scoreCandidate(withoutFeat, meta), 30);
    // [#FEAT-NO-PEDIDO] Otro invitado: -30 por el pedido ausente
    // y -180 por el invitado extra que Spotify no pide.
    assert.equal(sWith - scoreCandidate(otherFeat, meta), 210);
  });

  it("uploader de mixes veta aunque el título sea limpio", () => {
    const meta = {
      artist: "Shakira",
      artists: ["Shakira"],
      title: "Clandestino",
      duration: 231,
    };
    const c = {
      title: "Shakira - Clandestino",
      uploader: "DJ Mix Channel",
      duration: 231,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(
      candidateRejectionReason(c, meta, s),
      "es un mix/compilación",
    );
  });

  it("uploader con el nombre del artista no se veta ('Uzielito Mix Tv')", () => {
    const meta = {
      artist: "Uzielito Mix",
      artists: ["Uzielito Mix"],
      title: "La Bebé",
      duration: 180,
    };
    const c = {
      title: "La Bebé",
      uploader: "Uzielito Mix Tv",
      duration: 180,
    };
    const s = scoreCandidate(c, meta);
    assert.equal(candidateRejectionReason(c, meta, s), null);
  });
});
