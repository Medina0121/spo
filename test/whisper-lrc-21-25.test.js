// Ítems 21+25: .lrc con Whisper y recorte de silencio de bordes.
// Sin Whisper ni red reales: fixtures de transcripción ruidosa y
// procesos inyectados. El caso «jodan/lloran» es la transcripción
// real del modelo base en Termux (20 dic 2026).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  alignLyrics,
  buildAlignedLrc,
  generateWhisperLrc,
  parsePlainLyrics,
  parseWhisperJson,
  phoneticToken,
  resolveWhisperPaths,
  tokenSimilarity,
  transcribeWithWhisper,
} from "../src/lyrics/whisperAlign.js";
import {
  applySilenceTrim,
  parseSilenceDetect,
  planSilenceTrim,
  shiftLrcText,
} from "../src/utils/trimSilence.js";
import { parseCliArgs } from "../src/audit/runAudit.js";

const PLAIN = [
  "Mis ojos lloran por ti",
  "Quisiera volver a amar",
  "No sé qué vaya a ser conmigo sin amor",
  "El mundo gira sobre mí",
  "Mis ojos lloran por ti siento un vacío",
  "Quisiera volver a amar otra vez",
  "No sé cuál sea mi destino sin amor",
  "El mundo gira sobre mí otra vez",
].join("\n");

const noisyTokens = (startAt = 10, step = 1.2) =>
  (
    "mis ojos jodan por ti quisiera volver a amar no se que vaya a ser " +
    "conmigo sin amor el mundo gira sobre mi mis ojos jodan por ti " +
    "siento un vacio quisiera volver a amar otra vez no se cual sea " +
    "mi destino sin amor el mundo gira sobre mi otra vez"
  )
    .split(" ")
    .map((w, i) => ({ raw: w, norm: phoneticToken(w), start: startAt + i * step }));

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "spo-test-21-"));

describe("21 alineación Whisper", () => {
  it("similitud fonética: jodan calza con lloran, otra palabra no", () => {
    assert.ok(tokenSimilarity(phoneticToken("jodan"), phoneticToken("lloran")) >= 0.6);
    assert.equal(tokenSimilarity(phoneticToken("casa"), phoneticToken("perro")), 0);
    assert.equal(phoneticToken("Quisiera"), phoneticToken("kisiera"));
  });

  it("genera .lrc con el texto plano real y tiempos de la transcripción ruidosa", () => {
    const built = buildAlignedLrc({
      plainText: PLAIN,
      transcriptTokens: noisyTokens(),
      duration: 120,
    });
    assert.equal(built.ok, true);
    assert.match(built.lrc, /\[by:spo-whisper\]/);
    assert.match(built.lrc, /\[00:10\.00\] Mis ojos lloran por ti/);
    assert.doesNotMatch(built.lrc, /jodan/);
    const stamps = [...built.lrc.matchAll(/\[(\d+):([\d.]+)\]/g)].map(
      (m) => Number(m[1]) * 60 + Number(m[2]),
    );
    for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] > stamps[i - 1]);
    assert.ok(built.coverage >= 0.9);
  });

  it("interpola monótono las líneas sin ancla", () => {
    const lines = parsePlainLyrics(PLAIN);
    const tokens = noisyTokens().filter(
      (t) => !["mundo", "gira", "sobre"].includes(t.raw),
    );
    const built = buildAlignedLrc({
      plainText: PLAIN,
      transcriptTokens: tokens,
      duration: 120,
    });
    assert.equal(built.ok, true);
    const stamps = [...built.lrc.matchAll(/\[(\d+):([\d.]+)\]/g)].map(
      (m) => Number(m[1]) * 60 + Number(m[2]),
    );
    assert.equal(stamps.length, lines.length);
    for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] > stamps[i - 1]);
  });

  it("la puerta rechaza letra de otra versión", () => {
    const other = [
      "Baila conmigo esta noche entera",
      "La fiesta sigue hasta el amanecer",
      "Todos cantando bajo la luna llena",
      "Sin parar de mover los pies",
      "Baila conmigo esta noche entera",
      "La fiesta sigue hasta el amanecer",
      "Todos cantando bajo la luna llena",
      "Sin parar de mover los pies",
    ].join("\n");
    const built = buildAlignedLrc({
      plainText: other,
      transcriptTokens: noisyTokens(),
      duration: 120,
    });
    assert.equal(built.ok, false);
    assert.match(built.reason, /cobertura/);
  });

  it("parsea JSON de whisper.cpp con tokens y con segmentos", () => {
    const withTokens = parseWhisperJson({
      transcription: [
        {
          offsets: { from: 10000, to: 13000 },
          text: " Mis ojos lloran",
          tokens: [
            { text: " Mis", offsets: { from: 10000, to: 10400 } },
            { text: " ojos", offsets: { from: 10400, to: 11000 } },
            { text: "[_BEG_]", offsets: { from: 11000, to: 11000 } },
          ],
        },
      ],
    });
    assert.deepEqual(
      withTokens.map((t) => [t.raw, t.start]),
      [["Mis", 10], ["ojos", 10.4]],
    );
    const segmentsOnly = parseWhisperJson({
      transcription: [
        { offsets: { from: 0, to: 4000 }, text: " [Música]" },
        { offsets: { from: 4000, to: 8000 }, text: " Mis ojos" },
      ],
    });
    assert.equal(segmentsOnly.length, 2);
    assert.equal(segmentsOnly[0].start, 4);
  });

  it("degrada sin binario/modelo y respeta enabled=false", () => {
    assert.equal(
      resolveWhisperPaths({}, { homedir: "/no-existe", existsSync: () => false }),
      null,
    );
    assert.equal(
      resolveWhisperPaths(
        { enabled: false },
        { homedir: "/home/x", existsSync: () => true },
      ),
      null,
    );
    const found = resolveWhisperPaths(
      {},
      { homedir: "/home/x", existsSync: () => true },
    );
    assert.equal(found.binary, "/home/x/whisper.cpp/build/bin/whisper-cli");
    assert.equal(found.model, "/home/x/whisper.cpp/models/ggml-base.bin");
  });

  it("generateWhisperLrc: no pisa .lrc, exige plana y escribe con procedencia", async () => {
    const dir = tmpDir();
    const audio = path.join(dir, "Artista - Tema.opus");
    fs.writeFileSync(audio, "audio");
    const transcribeFn = async () => noisyTokens();
    const whisperConfig = { binary: "/bin/whisper-cli", model: "/m.bin" };
    const existsSync = (p) => fs.existsSync(p) || p === "/bin/whisper-cli" || p === "/m.bin";

    const noPlain = await generateWhisperLrc({
      audioPath: audio, whisperConfig, duration: 120, transcribeFn, existsSync,
    });
    assert.equal(noPlain.generated, false);
    assert.match(noPlain.reason, /sin letra plana/);

    fs.writeFileSync(path.join(dir, "Artista - Tema.lyrics.txt"), PLAIN);
    const done = await generateWhisperLrc({
      audioPath: audio, whisperConfig, duration: 120, transcribeFn, existsSync,
    });
    assert.equal(done.generated, true);
    const lrc = fs.readFileSync(path.join(dir, "Artista - Tema.lrc"), "utf8");
    assert.match(lrc, /Mis ojos lloran por ti/);

    const again = await generateWhisperLrc({
      audioPath: audio, whisperConfig, duration: 120, transcribeFn, existsSync,
    });
    assert.equal(again.generated, false);
    assert.match(again.reason, /ya hay .lrc/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("transcribeWithWhisper usa tmpdir, timeout proporcional y limpia", async () => {
    const calls = [];
    const runProcess = async (command, args, opts) => {
      calls.push({ command, args, opts });
      if (command === "ffmpeg") {
        fs.writeFileSync(args.at(-1), "wav");
        assert.ok(args.at(-1).startsWith(os.tmpdir()));
      } else {
        const outBase = args[args.indexOf("-of") + 1];
        fs.writeFileSync(
          `${outBase}.json`,
          JSON.stringify({
            transcription: [
              { offsets: { from: 0, to: 2000 }, text: " Mis ojos" },
            ],
          }),
        );
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const tokens = await transcribeWithWhisper({
      audioPath: "/musica/tema.opus",
      binary: "/bin/whisper-cli",
      model: "/m.bin",
      duration: 100,
      runProcess,
    });
    assert.equal(tokens.length, 2);
    const whisperCall = calls.find((c) => c.command === "/bin/whisper-cli");
    assert.equal(whisperCall.opts.timeoutMs, 100 * 2 * 1000 + 60_000);
    assert.ok(whisperCall.args.includes("-ojf"));
    const workDir = path.dirname(whisperCall.args[whisperCall.args.indexOf("-f") + 1]);
    assert.equal(fs.existsSync(workDir), false);
  });

  it("alineación acotada: sin tokens no explota", () => {
    const result = alignLyrics(parsePlainLyrics(PLAIN), []);
    assert.equal(result.coverage, 0);
    assert.equal(result.matched, 0);
  });
});

describe("25 recorte de silencio", () => {
  it("parsea silencedetect y planea solo bordes", () => {
    const stderr = [
      "[silencedetect @ 0x1] silence_start: 0",
      "[silencedetect @ 0x1] silence_end: 3.5 | silence_duration: 3.5",
      "[silencedetect @ 0x1] silence_start: 100",
      "[silencedetect @ 0x1] silence_end: 102 | silence_duration: 2",
      "[silencedetect @ 0x1] silence_start: 196",
    ].join("\n");
    const intervals = parseSilenceDetect(stderr);
    assert.equal(intervals.length, 3);
    const plan = planSilenceTrim({ duration: 200, intervals });
    assert.equal(plan.trimStart, 3.4);
    assert.equal(plan.trimEnd, 3.9);
    assert.equal(plan.expectedDuration, 192.7);
  });

  it("intro musical o silencio interno no se recorta", () => {
    // Silencio interno largo, bordes con música: nada que recortar.
    assert.equal(
      planSilenceTrim({
        duration: 200,
        intervals: [{ start: 50, end: 60 }],
      }),
      null,
    );
    // Borde corto (< mínimo): tampoco.
    assert.equal(
      planSilenceTrim({
        duration: 200,
        intervals: [{ start: 0, end: 1 }],
      }),
      null,
    );
    // Casi todo silencio: no se recorta a la nada.
    assert.equal(
      planSilenceTrim({
        duration: 10,
        intervals: [{ start: 0, end: 9 }],
      }),
      null,
    );
  });

  it("desplaza el .lrc lo recortado al inicio, monótono", () => {
    const shifted = shiftLrcText(
      "[ti:Tema]\n[00:03.50] Primera\n[00:08.00] Segunda\n",
      3.4,
    );
    assert.match(shifted, /\[ti:Tema\]/);
    assert.match(shifted, /\[00:00\.10\] Primera/);
    assert.match(shifted, /\[00:04\.60\] Segunda/);
  });

  it("aplica con .bak, verifica duración y desplaza la letra", async () => {
    const dir = tmpDir();
    const audio = path.join(dir, "Tema.opus");
    fs.writeFileSync(audio, "original");
    fs.writeFileSync(path.join(dir, "Tema.lrc"), "[00:03.50] Primera\n[00:08.00] Segunda\n");
    const probeFile = async (p) =>
      p.includes(".trim-")
        ? { duration: 192.7, bitrateKbps: 141, codec: "opus" }
        : { duration: 200, bitrateKbps: 141, codec: "opus" };
    const runProcess = async (command, args) => {
      fs.writeFileSync(args.at(-1), "recortado");
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await applySilenceTrim({
      audioPath: audio,
      plan: { trimStart: 3.4, trimEnd: 3.9, start: 3.4, end: 196.1, expectedDuration: 192.7 },
      probeFile,
      runProcess,
    });
    assert.equal(result.trimmed, true);
    assert.equal(fs.readFileSync(audio, "utf8"), "recortado");
    assert.equal(fs.readFileSync(`${audio}.bak`, "utf8"), "original");
    assert.match(fs.readFileSync(path.join(dir, "Tema.lrc"), "utf8"), /\[00:00\.10\]/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restaura audio y letra si el recorte falla la verificación", async () => {
    const dir = tmpDir();
    const audio = path.join(dir, "Tema.opus");
    fs.writeFileSync(audio, "original");
    fs.writeFileSync(path.join(dir, "Tema.lrc"), "[00:03.50] Primera\n");
    const probeFile = async (p) =>
      p.includes(".trim-")
        ? { duration: 50, bitrateKbps: 141, codec: "opus" }
        : { duration: 200, bitrateKbps: 141, codec: "opus" };
    const runProcess = async (command, args) => {
      fs.writeFileSync(args.at(-1), "malo");
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await applySilenceTrim({
      audioPath: audio,
      plan: { trimStart: 3.4, trimEnd: 0, start: 3.4, end: 200, expectedDuration: 196.6 },
      probeFile,
      runProcess,
    });
    assert.equal(result.trimmed, false);
    assert.match(result.reason, /restauró/);
    assert.equal(fs.readFileSync(audio, "utf8"), "original");
    assert.equal(fs.readFileSync(path.join(dir, "Tema.lrc"), "utf8"), "[00:03.50] Primera\n");
    assert.equal(fs.existsSync(`${audio}.bak`), false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("--fix-silence se parsea aparte, sin implicar --fix", () => {
    const parsed = parseCliArgs(["--audit", "--fix-silence"]);
    assert.equal(parsed.fixSilence, true);
    assert.equal(parsed.fix, false);
    assert.deepEqual(parsed.unknownFlags, []);
  });
});
