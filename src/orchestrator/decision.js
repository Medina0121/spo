// src/orchestrator/decision.js
//
// [#ORQUESTADOR-PARALELO] Regla de decisión por pista (DESIGN §2.4),
// pura y testeable: sin I/O, sin red. Devuelve {winner, runnerUp,
// reason, decision}.
//
// Veredicto normalizado que recibe (uno por fuente):
//   {
//     source,               // "youtube" | "deezer" | "soundcloud"
//     outcome,              // "evaluated" | "limited" | "down" | "auth"
//                           // | "rate-limited" | "timeout" | "search-failed"
//     best,                 // mejor candidato o null
//     sufficient,           // best pasa las puertas duras de su fuente
//     acceptable,           // best pasa aceptabilidad (no suficiente)
//     durationDiff,         // |duración best - pedida| en s (null sin best)
//     promisedBitrateKbps,  // bitrate prometido (null si no se sabe)
//     nextAttemptAt,        // solo YouTube limited
//     egressId,
//     reasonCode,           // motivo tipado si no hay best
//   }
//
// Orden de decisión (determinista, cada paso con motivo):
//   1. Se descartan los veredictos de infraestructura (limited,
//      down, auth, rate-limited, timeout, search-failed): no son
//      candidatos, son "esta fuente no pudo evaluarse".
//   2. Suficientes: si hay uno, gana. Si hay dos (YouTube y Deezer):
//      gana YouTube si el egress está sano; la excepción es la
//      fiabilidad (§2.6): si reliability(youtube) < 0.5 y
//      reliability(deezer) >= 0.8, gana Deezer y el log dice por qué.
//   3. Sin suficientes: aceptables. Gana el de menor durationDiff;
//      en empate (±1 s), el de mayor promisedBitrateKbps; en empate,
//      YouTube si el egress está sano y si no Deezer. Un aceptable
//      nunca le gana a un suficiente.
//   4. Sin aceptables: sin ganador (la pista va al 2º nivel o queda
//      pendiente).
// La fiabilidad solo desempata: nunca se suma al score del candidato
// (mezclarla contaminaría el anti-mix).

export const INFRA_OUTCOMES = new Set([
  "limited",
  "down",
  "auth",
  "rate-limited",
  "timeout",
  "search-failed",
]);

// Bitrate prometido por fuente (solo ordena aceptables; el real se
// mide tras descargar con ffprobe): YouTube usa el abr del candidato
// si viene (null si la búsqueda plana no lo expone); Deezer 128
// (MP3 de cuenta gratuita, verificado 131–134 kbps); SoundCloud 129
// (AAC 160k → mp3, verificado).
export const promisedBitrateKbpsFor = (source, candidate) => {
  if (source === "deezer") return 128;
  if (source === "soundcloud") return 129;
  if (source === "youtube") {
    const abr = candidate?.abr;
    return typeof abr === "number" && Number.isFinite(abr) && abr > 0 ? abr : null;
  }
  return null;
};

// ¿La pista podría resolverla YouTube en un reintento futuro?
// Solo si YouTube no se pudo evaluar por egress limitado (el
// bot-check ocurre en la descarga, no en la evaluación; el caso
// "suficiente pero la descarga dio bot-check" lo marca la fase al
// clasificar el error de descarga, no esta función).
export const youtubeRetryableFromVerdict = (verdict) =>
  verdict?.source === "youtube" && verdict?.outcome === "limited";

const sourceOf = (verdict) => verdict?.source ?? null;

export const decide = (verdicts, { youtubeHealthy = true, reliability = {} } = {}) => {
  const rel = {
    youtube: typeof reliability.youtube === "number" ? reliability.youtube : 1.0,
    deezer: typeof reliability.deezer === "number" ? reliability.deezer : 1.0,
    soundcloud: typeof reliability.soundcloud === "number" ? reliability.soundcloud : 1.0,
  };
  const evaluated = (Array.isArray(verdicts) ? verdicts : []).filter(
    (v) => v?.outcome === "evaluated" && v?.best,
  );
  const finish = (winner, runnerUp, reason) => ({
    winner,
    runnerUp,
    reason,
    decision: {
      winner,
      runnerUp,
      reason,
      reliability: { youtube: rel.youtube, deezer: rel.deezer },
    },
  });

  // Paso 2: suficientes. Los primarios mandan sobre el 2º nivel.
  const sufficient = evaluated.filter((v) => v.sufficient === true);
  const sufficientPrimaries = sufficient.filter((v) => v.source !== "soundcloud");
  const sufficientTier2 = sufficient.filter((v) => v.source === "soundcloud");
  if (sufficientPrimaries.length > 0) {
    const yt = sufficientPrimaries.find((v) => v.source === "youtube") ?? null;
    const dz = sufficientPrimaries.find((v) => v.source === "deezer") ?? null;
    if (yt && dz) {
      if (youtubeHealthy && !(rel.youtube < 0.5 && rel.deezer >= 0.8)) {
        return finish("youtube", "deezer", "youtube-sufficient-healthy");
      }
      if (youtubeHealthy && rel.youtube < 0.5 && rel.deezer >= 0.8) {
        return finish("deezer", "youtube", "reliability-deezer-over-youtube");
      }
      return finish("deezer", "youtube", "deezer-sufficient-youtube-limited");
    }
    const only = sufficientPrimaries[0];
    // Subcampeón: el mejor alternativo que aún puede descargar.
    // Si el otro primario es aceptable, es el plan B cuando el
    // ganador falla al descargar (§2.3 paso 4); si no, el 2º nivel
    // suficiente (solo aparece si el llamador pasa veredictos SC).
    const otherAcceptable = evaluated.find(
      (v) => v.source !== only.source && v.source !== "soundcloud" && v.acceptable === true,
    );
    const runnerUp = otherAcceptable
      ? otherAcceptable.source
      : sufficientTier2[0]
        ? "soundcloud"
        : null;
    return finish(
      only.source,
      runnerUp,
      only.source === "youtube"
        ? "sufficient-youtube-only"
        : "sufficient-deezer-only",
    );
  }
  if (sufficientTier2.length > 0) {
    return finish("soundcloud", null, "sufficient-soundcloud-only");
  }

  // Paso 3: aceptables. Menor durationDiff; empate (±1 s) por
  // bitrate prometido; empate por preferencia fija.
  const acceptable = evaluated.filter((v) => v.acceptable === true);
  if (acceptable.length > 0) {
    const diffOf = (v) =>
      typeof v.durationDiff === "number" && Number.isFinite(v.durationDiff)
        ? v.durationDiff
        : Number.POSITIVE_INFINITY;
    const bitrateOf = (v) =>
      typeof v.promisedBitrateKbps === "number" && Number.isFinite(v.promisedBitrateKbps)
        ? v.promisedBitrateKbps
        : -1;
    const sorted = [...acceptable].sort((a, b) => {
      const diffDiff = diffOf(a) - diffOf(b);
      if (Math.abs(diffDiff) > 1) return diffDiff;
      const bitDiff = bitrateOf(b) - bitrateOf(a);
      if (bitDiff !== 0) return bitDiff;
      // Preferencia fija como último desempate.
      const rank = (v) => {
        if (v.source === "youtube") return youtubeHealthy ? 0 : 2;
        if (v.source === "deezer") return youtubeHealthy ? 1 : 0;
        return 3;
      };
      return rank(a) - rank(b);
    });
    const winner = sorted[0];
    const runnerUp = sorted[1] ? sourceOf(sorted[1]) : null;
    return finish(
      winner.source,
      runnerUp,
      `acceptable-${winner.source}-duration-diff-${diffOf(winner)}`,
    );
  }

  // Paso 4: sin ganador en primarios.
  return finish(null, null, "no-acceptable");
};
