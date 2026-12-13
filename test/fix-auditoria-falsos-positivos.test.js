// Falsos positivos de la primera auditoría real (Comunes, 84
// pistas, 2026-12-13): subtítulo entre paréntesis marcado como otra
// canción, duplicados que eran el archivo de otra pista de la
// playlist, y "Various Artists" en el .lrc como invitado.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditExpectedTracks,
  auditTrack,
  qualityFinding,
} from "../src/audit/libraryAudit.js";
import { unexpectedLyricsGuests } from "../src/utils/LyricsFetcher.js";

const codes = (entry) => entry.findings.map((f) => f.code);
const lrcFor = (artist, title, duration) => {
  const stamp = (s) =>
    `[${String(Math.floor(s / 60)).padStart(2, "0")}:${String(
      Math.floor(s % 60),
    ).padStart(2, "0")}.00]`;
  const lines = [`[ar:${artist}]`, `[ti:${title}]`];
  for (let i = 1; i <= 8; i++) {
    lines.push(`${stamp((duration * i) / 10)} línea ${i}`);
  }
  return lines.join("\n");
};
const probeFor = (duration, tags) => ({
  codec: "opus",
  bitrateKbps: 139,
  duration,
  size: 4_000_000,
  tags,
});

describe("auditoría: subtítulo entre paréntesis no es otra canción", () => {
  // Casos exactos del reporte: Spotify trae el subtítulo, el
  // nombre de archivo lo trae también pero splitArtistTitle lo
  // quita, y la cobertura castigaba la diferencia.
  const cases = [
    {
      artist: "Los Auténticos Decadentes",
      name: "Loco (Tu Forma De Ser)",
      file: "Comunes/Los Auténticos Decadentes - Loco (Tu Forma De Ser).opus",
      duration: 313,
    },
    {
      artist: "Rostros Ocultos",
      name: "El Final (bonus Track)",
      file: "Comunes/Rostros Ocultos - El Final (bonus Track).opus",
      duration: 148,
    },
    {
      artist: "Carlos Baute, Marta Sánchez",
      artists: ["Carlos Baute", "Marta Sánchez"],
      name: "Colgando en tus manos (con Marta Sánchez)",
      file: "Comunes/Carlos Baute, Marta Sánchez - Colgando en tus manos (con Marta Sánchez).opus",
      duration: 232,
    },
    {
      artist: "A.B. Quintanilla III Y Los Kumbia Kings",
      name: "Na Na Na (Dulce Niña)",
      file: "Comunes/A.B. Quintanilla III Y Los Kumbia Kings - Na Na Na (Dulce Niña).opus",
      duration: 207,
    },
  ];
  for (const c of cases) {
    it(`"${c.name}" no marca posible-otra-cancion`, () => {
      const track = {
        artist: c.artist,
        artists: c.artists || [c.artist],
        name: c.name,
        duration: c.duration,
        list_name: "Comunes",
      };
      const entry = auditTrack({
        track,
        file: c.file,
        probe: probeFor(c.duration, { title: c.name, artist: c.artist }),
        lrcText: lrcFor(c.artist, c.name, c.duration),
      });
      assert.ok(
        !codes(entry).includes("posible-otra-cancion"),
        JSON.stringify(entry.findings),
      );
      assert.deepEqual(entry.findings, []);
    });
  }

  it("al revés también: esperado sin subtítulo, archivo con subtítulo", () => {
    const entry = auditTrack({
      track: {
        artist: "Los Auténticos Decadentes",
        artists: ["Los Auténticos Decadentes"],
        name: "Loco",
        duration: 313,
        list_name: "Comunes",
      },
      file: "Comunes/Los Auténticos Decadentes - Loco (Tu Forma De Ser).opus",
      probe: probeFor(313, {
        title: "Loco (Tu Forma De Ser)",
        artist: "Los Auténticos Decadentes",
      }),
      lrcText: lrcFor("Los Auténticos Decadentes", "Loco", 313),
    });
    assert.deepEqual(entry.findings, []);
  });

  it("Llueve El Amor sigue descalificando (palabra extra fuera de paréntesis)", () => {
    const entry = auditTrack({
      track: {
        artist: 'Tito "El Bambino"',
        artists: ['Tito "El Bambino"'],
        name: "El Amor",
        duration: 248,
        list_name: "Comunes",
      },
      file: "Comunes/Tito _El Bambino_ - Llueve El Amor.opus",
      probe: probeFor(248, {
        title: "Llueve El Amor",
        artist: 'Tito "El Bambino"',
      }),
      lrcText: lrcFor("Tito El Bambino", "El Amor", 248),
    });
    assert.ok(codes(entry).includes("posible-otra-cancion"));
  });

  it("feat. entre paréntesis sigue siendo invitado no pedido", () => {
    const entry = auditTrack({
      track: {
        artist: 'Tito "El Bambino"',
        artists: ['Tito "El Bambino"'],
        name: "El Amor",
        duration: 248,
        list_name: "Comunes",
      },
      file: "Comunes/Tito _El Bambino_ - El Amor.opus",
      probe: probeFor(248, {
        title: "El Amor (feat. Jenni Rivera)",
        artist: 'Tito "El Bambino"',
      }),
      lrcText: lrcFor("Tito El Bambino", "El Amor", 248),
    });
    assert.ok(codes(entry).includes("invitado-no-pedido"));
    assert.ok(!codes(entry).includes("posible-otra-cancion"));
  });
});

describe("auditoría: duplicado solo si no es principal de otra pista", () => {
  it("Desesperado/Revisitado y ¿Y Qué?/El Amar no son duplicados; copia sí", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-audit-fix-"));
    const comunes = path.join(dir, "Comunes");
    fs.mkdirSync(comunes);
    const tracks = [
      { name: "Desesperado", duration: 218 },
      { name: "Desesperado - Revisitado", duration: 220 },
      { name: "¿Y Qué?", duration: 185 },
      { name: "El Amar y el Querer", duration: 190 },
    ].map((t) => ({
      ...t,
      artist: "José José",
      artists: ["José José"],
      list_name: "Comunes",
    }));
    const files = [
      "José José - Desesperado.opus",
      "José José - Desesperado - Revisitado.opus",
      "José José - ¿Y Qué_.opus",
      "José José - El Amar y el Querer.opus",
      // Copia extra de Desesperado: no es principal de ninguna pista.
      "José José - Desesperado (copia).opus",
    ];
    for (const f of files) {
      fs.writeFileSync(path.join(comunes, f), "audio");
      const title = f.replace("José José - ", "").replace(".opus", "");
      fs.writeFileSync(
        path.join(comunes, f.replace(".opus", ".lrc")),
        lrcFor("José José", title, 218),
      );
    }
    const durations = {
      Desesperado: 218,
      "Desesperado - Revisitado": 220,
      "¿Y Qué_": 185,
      "El Amar y el Querer": 190,
      "Desesperado (copia)": 218,
    };
    const probeFile = async (full) => {
      const title = path
        .basename(full)
        .replace("José José - ", "")
        .replace(".opus", "");
      return probeFor(durations[title] ?? 218, {
        title,
        artist: "José José",
      });
    };
    const report = await auditExpectedTracks({
      tracks,
      musicDir: dir,
      probeFile,
    });
    const byName = Object.fromEntries(report.tracks.map((t) => [t.name, t]));
    const dupOf = (name) =>
      byName[name].findings.filter((f) => f.code === "duplicado");
    // La copia extra sí es duplicado de Desesperado, y solo ella:
    // el archivo de Revisitado ya no cuenta como duplicado suyo.
    assert.equal(dupOf("José José - Desesperado").length, 1);
    assert.match(
      dupOf("José José - Desesperado")[0].message,
      /Desesperado \(copia\)/,
    );
    assert.ok(
      !dupOf("José José - Desesperado")[0].message.includes("Revisitado"),
    );
    assert.deepEqual(dupOf("José José - Desesperado - Revisitado"), []);
    assert.deepEqual(dupOf("José José - ¿Y Qué?"), []);
    assert.deepEqual(dupOf("José José - El Amar y el Querer"), []);
  });
});

describe("auditoría: Various Artists no es invitado", () => {
  it("Suavemente con [ar:Various Artists] no marca lrc-otra-version", () => {
    const entry = auditTrack({
      track: {
        artist: "Elvis Crespo",
        artists: ["Elvis Crespo"],
        name: "Suavemente",
        duration: 267,
        list_name: "Comunes",
      },
      file: "Comunes/Elvis Crespo - Suavemente.opus",
      probe: probeFor(268, { title: "Suavemente", artist: "Elvis Crespo" }),
      lrcText: lrcFor("Various Artists", "Suavemente", 267),
    });
    assert.deepEqual(entry.findings, []);
  });

  it("unexpectedLyricsGuests ignora genéricos pero no invitados reales", () => {
    const wanted = { title: "El Amor", artist: "Tito El Bambino" };
    assert.deepEqual(
      unexpectedLyricsGuests({ artist: "Various Artists" }, wanted),
      [],
    );
    assert.deepEqual(
      unexpectedLyricsGuests({ artist: "Unknown Artist" }, wanted),
      [],
    );
    assert.deepEqual(
      unexpectedLyricsGuests(
        { artist: "Tito El Bambino feat. Jenni Rivera" },
        wanted,
      ),
      ["jenni rivera"],
    );
  });

  it("opus ~139 kbps no es bitrate pobre", () => {
    assert.equal(qualityFinding({ codec: "opus", bitrateKbps: 139 }), null);
    assert.equal(qualityFinding({ codec: "opus", bitrateKbps: 128 }), null);
  });
});
