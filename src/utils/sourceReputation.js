// src/utils/sourceReputation.js
//
// [#MEJORAS-26] Reputación local de canales de YouTube, aprendida de
// los intentos reales de descarga de este spo. Sin IA ni servicios
// externos: conteos por canal en logs/source-reputation.json
// (PersistentCache, escritura atómica).
//
// Regla dura: la reputación es DESEMPATE acotado (±25), nunca
// corrección de versión. El ajuste NO se suma al score que decide
// aceptabilidad/umbral (eso lo sigue mandando scoreCandidate) y solo
// ordena dentro del mismo nivel de versión (ver
// compareRankedCandidates en YtDlpFallback): un canal perfecto no
// rescata un dúo no pedido ni gana a la versión correcta de otro
// nivel. Caso El Amor: el bitrate ya hizo ganar otra canción una
// vez; el historial no repite ese error.

export const REPUTATION_MIN_ATTEMPTS = 3;
export const REPUTATION_MAX_ADJUSTMENT = 25;
// Prior bayesiano: con pocos intentos el ajuste se encoge hacia 0
// (3 éxitos perfectos = +11, no +25; 20 perfectos = +21).
const REPUTATION_PRIOR = 4;
// Decaimiento exponencial: el historial viejo pesa la mitad cada
// 180 días. Un canal que era SABR hace un año no queda condenado
// para siempre ni uno perfecto vive de rentas.
const REPUTATION_HALF_LIFE_DAYS = 180;

const normalizeChannelName = (name) =>
  String(name || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

// Llave estable del canal: channel_id/uploader_id si yt-dlp lo trae
// (búsqueda/probe), si no el nombre normalizado. null = sin canal
// identificable, no se registra ni se ajusta.
export const channelKeyOf = (candidate) => {
  const id =
    candidate?.channel_id || candidate?.channelId || candidate?.uploader_id;
  if (id && String(id).trim() && String(id).trim() !== "NA")
    return `id:${String(id).trim()}`;
  const name = normalizeChannelName(candidate?.uploader);
  return name ? `name:${name}` : null;
};

const emptyRecord = (candidate) => ({
  name: String(candidate?.uploader || "").trim() || null,
  successes: 0,
  failures: 0,
  sabr: 0,
  poorQuality: 0,
  lastAt: null,
  lastOutcome: null,
});

const decayFactor = (record, nowMs) => {
  const last = record?.lastAt ? new Date(record.lastAt).getTime() : NaN;
  if (!Number.isFinite(last) || nowMs <= last) return 1;
  const days = (nowMs - last) / 86_400_000;
  return 0.5 ** (days / REPUTATION_HALF_LIFE_DAYS);
};

const decayedCounts = (record, nowMs) => {
  const f = decayFactor(record, nowMs);
  return {
    successes: (record?.successes || 0) * f,
    failures: (record?.failures || 0) * f,
    sabr: (record?.sabr || 0) * f,
    poorQuality: (record?.poorQuality || 0) * f,
  };
};

// Ajuste puro desde un registro: 0 sin muestras suficientes
// (intentos efectivos tras decaimiento < 3). SABR pesa doble que un
// fallo genérico (es el fallo que más tiempo quema) y la calidad
// pobre medida resta medio punto extra sin contar como fallo.
export const reputationAdjustmentFromRecord = (record, nowMs = Date.now()) => {
  if (!record) return 0;
  const c = decayedCounts(record, nowMs);
  const attempts = c.successes + c.failures + c.sabr;
  if (attempts < REPUTATION_MIN_ATTEMPTS) return 0;
  const weighted = c.successes - c.failures - 2 * c.sabr - 0.5 * c.poorQuality;
  const raw =
    (REPUTATION_MAX_ADJUSTMENT * weighted) / (attempts + REPUTATION_PRIOR);
  const clamped = Math.max(
    -REPUTATION_MAX_ADJUSTMENT,
    Math.min(REPUTATION_MAX_ADJUSTMENT, raw),
  );
  return Math.round(clamped * 10) / 10;
};

// [#MEJORAS-26] Bot-check de YouTube ("Sign in to confirm you're
// not a bot", con o sin pedido de cookies): es un muro de IP/sesión,
// no una propiedad del canal. Como rate-limit/abort, NO se registra
// en reputación: en la prueba real de Cumbia castigó con 3 fallos
// al canal oficial correcto y alcanzó solo el mínimo de muestras.
// Si el error trae warning SABR pero el error final es bot, manda
// bot. Ojo: "Sign in to confirm your age" NO es bot-check (es edad
// del vídeo) y sí cuenta como fallo.
const BOT_CHECK_RE =
  /sign in to confirm (?:you['’]re|you are) not a bot|confirm (?:you['’]re|you are) not a bot|not a bot[^\n]*(?:cookies|sign in)|(?:cookies|sign in)[^\n]*not a bot|bot[- ]?check/i;

export const isBotCheckError = (err) => {
  const text =
    typeof err === "string"
      ? err
      : `${err?.message || ""} ${err?.tail || ""} ${err?.stderr || ""}`;
  return BOT_CHECK_RE.test(text);
};

// [#MEJORAS-26] Sesión de outcomes de UNA pista: varios candidatos
// del mismo canal para la misma pista son UNA muestra, no N (tres
// vídeos del canal oficial caídos por el mismo muro no son tres
// evidencias). Se acumula en memoria local de la llamada —sin
// estado global, seguro con jobs concurrentes del servidor— y se
// vuelca una vez al resolver la pista: éxito manda sobre fallo/SABR
// previo del mismo canal (si un candidato rescata, no queda el
// fallo duplicado), SABR manda sobre fallo genérico, y canales
// distintos cuentan cada uno lo suyo.
const OUTCOME_PRIORITY = { failure: 1, sabr: 2, success: 3 };

export const createTrackOutcomeSession = (recordFn) => {
  const pending = new Map();
  let flushed = false;
  return {
    record: (candidate, outcome, { poorQuality = false } = {}) => {
      if (!candidate || flushed) return;
      const key =
        channelKeyOf(candidate) || `candidate:${candidate.id || "?"}`;
      const previous = pending.get(key);
      if (!previous || OUTCOME_PRIORITY[outcome] > OUTCOME_PRIORITY[previous.outcome]) {
        pending.set(key, { candidate, outcome, poorQuality });
      } else if (outcome === previous.outcome && poorQuality) {
        previous.poorQuality = true;
      }
    },
    flush: () => {
      if (flushed) return;
      flushed = true;
      for (const { candidate, outcome, poorQuality } of pending.values())
        recordFn(candidate, outcome, { poorQuality });
      pending.clear();
    },
  };
};

export const createSourceReputation = ({ cache, now = () => Date.now() } = {}) => {
  if (!cache) return null;
  const keyFor = (candidate) => {
    const key = channelKeyOf(candidate);
    return key ? `channel::${key}` : null;
  };
  const recordOf = (candidate) => {
    const key = keyFor(candidate);
    return key ? cache.get(key) : null;
  };

  return {
    // { adjustment, attempts, successes, failures, sabr, poorQuality,
    //   name } — attempts efectivos (con decaimiento, redondeados).
    describe: (candidate) => {
      const record = recordOf(candidate);
      if (!record)
        return {
          adjustment: 0,
          attempts: 0,
          successes: 0,
          failures: 0,
          sabr: 0,
          poorQuality: 0,
          name: candidate?.uploader || null,
        };
      const c = decayedCounts(record, now());
      return {
        adjustment: reputationAdjustmentFromRecord(record, now()),
        attempts: Math.round(c.successes + c.failures + c.sabr),
        successes: Math.round(c.successes),
        failures: Math.round(c.failures),
        sabr: Math.round(c.sabr),
        poorQuality: Math.round(c.poorQuality),
        name: record.name || candidate?.uploader || null,
      };
    },
    adjustmentFor: (candidate) =>
      reputationAdjustmentFromRecord(recordOf(candidate), now()),
    // outcome: "success" | "failure" | "sabr". poorQuality marca
    // calidad pobre MEDIDA (ffprobe) además del resultado: un éxito
    // a 110 kbps cuenta éxito y marca; un fallo por bitrate bajo
    // cuenta fallo y marca. Solo resultados reales de intentos de
    // descarga: reutilizadas/existentes nunca llegan aquí.
    recordOutcome: (candidate, outcome, { poorQuality = false } = {}) => {
      const key = keyFor(candidate);
      if (!key) return null;
      const nowMs = now();
      const previous = cache.get(key) || emptyRecord(candidate);
      const decayed = decayedCounts(previous, nowMs);
      const record = {
        name:
          String(candidate?.uploader || "").trim() || previous.name || null,
        successes: decayed.successes,
        failures: decayed.failures,
        sabr: decayed.sabr,
        poorQuality: decayed.poorQuality,
        lastAt: new Date(nowMs).toISOString(),
        lastOutcome: outcome,
      };
      if (outcome === "success") record.successes += 1;
      else if (outcome === "sabr") record.sabr += 1;
      else record.failures += 1;
      if (poorQuality) record.poorQuality += 1;
      // Redondeo a 3 decimales: el decaimiento no necesita más y el
      // JSON queda legible.
      for (const field of ["successes", "failures", "sabr", "poorQuality"])
        record[field] = Math.round(record[field] * 1000) / 1000;
      cache.set(key, record);
      return record;
    },
  };
};
