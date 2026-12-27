// src/orchestrator/ledger.js
//
// [#ORQUESTADOR-PARALELO] Ledger de fiabilidad por fuente + contador
// persistente de fallos de primarios por pista (DESIGN §2.6).
//
// Archivo: `source-reliability.json`, version 1, escritura atómica
// (tmp + rename) y best-effort: si no se puede leer o escribir, el
// orquestador decide sin historial (nunca tumba el job por esto).
//
// Qué cuenta como intento/éxito/fracaso por fuente: intento =
// descarga ejecutada (no evaluación); éxito = descarga + verificación
// OK; fracaso = descarga fallida con error tipado. NO cuentan:
// bot-check (muro de IP, no culpa de la fuente), rate-limit, abort
// o timeout de pista. El llamador filtra; este módulo solo registra
// lo que le dicen.
//
// `reliability(source)` = éxitos / intentos sobre una ventana
// deslizante de los últimos 20 intentos; 1.0 por defecto sin
// historia (una fuente nueva no nace penalizada). La ventana exige
// guardar los últimos 20 resultados: campo interno `recent` por
// fuente (aditivo al esquema del diseño; los contadores agregados
// se mantienen tal cual para lectores del JSON).
import fs from "node:fs";
import path from "node:path";

export const LEDGER_VERSION = 1;
export const LEDGER_MAX_TRACKS = 2000;
export const LEDGER_TRACK_TTL_MS = 90 * 24 * 3600 * 1000; // 90 días
export const RELIABILITY_WINDOW = 20;
export const SOURCES = ["youtube", "deezer", "soundcloud"];

const emptySourceEntry = () => ({
  attempts: 0,
  successes: 0,
  failures: 0,
  lastSuccessAt: null,
  lastFailureAt: null,
  reliability: 1.0,
  recent: [],
});

export const emptyLedger = () => ({
  version: LEDGER_VERSION,
  updatedAt: null,
  sources: {
    youtube: emptySourceEntry(),
    deezer: emptySourceEntry(),
    soundcloud: emptySourceEntry(),
  },
  tracks: {},
});

const isObject = (v) => v && typeof v === "object" && !Array.isArray(v);

// Normaliza un JSON leído de disco al esquema: entradas de fuente
// incompletas o corruptas se rellenan con defaults en vez de
// tumbar la lectura.
export const normalizeLedger = (raw) => {
  const ledger = emptyLedger();
  if (!isObject(raw)) return ledger;
  if (raw.updatedAt) ledger.updatedAt = String(raw.updatedAt);
  for (const source of SOURCES) {
    const entry = raw.sources?.[source];
    if (!isObject(entry)) continue;
    const target = ledger.sources[source];
    for (const key of ["attempts", "successes", "failures"]) {
      const n = Number(entry[key]);
      if (Number.isInteger(n) && n >= 0) target[key] = n;
    }
    if (entry.lastSuccessAt) target.lastSuccessAt = String(entry.lastSuccessAt);
    if (entry.lastFailureAt) target.lastFailureAt = String(entry.lastFailureAt);
    if (Array.isArray(entry.recent)) {
      target.recent = entry.recent
        .filter((o) => o === "success" || o === "failure")
        .slice(-RELIABILITY_WINDOW);
    }
    target.reliability = reliabilityOfEntry(target);
  }
  if (isObject(raw.tracks)) {
    for (const [songId, t] of Object.entries(raw.tracks)) {
      if (!isObject(t)) continue;
      const attempts = {};
      for (const source of SOURCES) {
        const n = Number(t.attempts?.[source]);
        if (Number.isInteger(n) && n >= 0) attempts[source] = n;
      }
      ledger.tracks[songId] = {
        primaryFailures: Number.isInteger(Number(t.primaryFailures)) && Number(t.primaryFailures) >= 0
          ? Number(t.primaryFailures)
          : 0,
        lastFailureAt: t.lastFailureAt ? String(t.lastFailureAt) : null,
        lastSuccessAt: t.lastSuccessAt ? String(t.lastSuccessAt) : null,
        lastSource: SOURCES.includes(t.lastSource) ? t.lastSource : null,
        attempts,
      };
    }
  }
  return ledger;
};

// Fiabilidad de una entrada de fuente: éxitos / intentos en la
// ventana deslizante; 1.0 sin historia.
export const reliabilityOfEntry = (entry) => {
  const recent = Array.isArray(entry?.recent) ? entry.recent : [];
  if (recent.length === 0) return 1.0;
  const successes = recent.filter((o) => o === "success").length;
  return successes / recent.length;
};

export const reliability = (ledger, source) => {
  if (!SOURCES.includes(source)) return 1.0;
  return reliabilityOfEntry(ledger?.sources?.[source]);
};

// Lee el ledger de disco. Corrupto o ausente → vacío, sin lanzar.
export const loadLedger = (filePath) => {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return normalizeLedger(raw);
  } catch {
    return emptyLedger();
  }
};

// Poda: máx. LEDGER_MAX_TRACKS (se quedan las más recientes por
// lastFailureAt/lastSuccessAt) y TTL 90 días.
export const pruneLedger = (ledger, { maxTracks = LEDGER_MAX_TRACKS, ttlMs = LEDGER_TRACK_TTL_MS, now = Date.now() } = {}) => {
  const tracks = ledger.tracks ?? {};
  const entries = Object.entries(tracks);
  const fresh = entries.filter(([, t]) => {
    const last = Math.max(
      Date.parse(t.lastFailureAt ?? "") || 0,
      Date.parse(t.lastSuccessAt ?? "") || 0,
    );
    return last === 0 || now - last <= ttlMs;
  });
  fresh.sort(([, a], [, b]) => {
    const lastA = Math.max(Date.parse(a.lastFailureAt ?? "") || 0, Date.parse(a.lastSuccessAt ?? "") || 0);
    const lastB = Math.max(Date.parse(b.lastFailureAt ?? "") || 0, Date.parse(b.lastSuccessAt ?? "") || 0);
    return lastB - lastA;
  });
  ledger.tracks = Object.fromEntries(fresh.slice(0, maxTracks));
  return ledger;
};

// Guarda el ledger atómicamente (tmp + rename). Best-effort:
// devuelve false si no se pudo escribir, sin lanzar.
export const saveLedger = (filePath, ledger) => {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    pruneLedger(ledger);
    const payload = { ...ledger, updatedAt: new Date().toISOString() };
    const tmp = path.join(dir, `.source-reliability.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
};

// Registra un intento de descarga de una fuente. `outcome` es
// "success" o "failure"; bot-check, rate-limit, abort y timeout no
// se registran (el llamador no los pasa). Mutación in-place.
export const recordAttempt = (ledger, source, outcome, { now = new Date().toISOString() } = {}) => {
  if (!SOURCES.includes(source)) return ledger;
  if (outcome !== "success" && outcome !== "failure") return ledger;
  const entry = ledger.sources[source];
  entry.attempts += 1;
  entry.recent.push(outcome);
  if (entry.recent.length > RELIABILITY_WINDOW) entry.recent.shift();
  if (outcome === "success") {
    entry.successes += 1;
    entry.lastSuccessAt = now;
  } else {
    entry.failures += 1;
    entry.lastFailureAt = now;
  }
  entry.reliability = reliabilityOfEntry(entry);
  return ledger;
};

// Entrada de pista (la crea si no existe). `songId` es el id
// estable de Spotify de la pista.
export const trackEntry = (ledger, songId) => {
  if (!ledger.tracks[songId]) {
    ledger.tracks[songId] = {
      primaryFailures: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      lastSource: null,
      attempts: {},
    };
  }
  return ledger.tracks[songId];
};

// Contador persistente de fallos de primarios por pista (§2.5).
export const primaryFailures = (ledger, songId) =>
  Number(ledger?.tracks?.[songId]?.primaryFailures ?? 0) || 0;

// Un intento de descarga de un primario para esta pista (para el
// detalle `attempts` por pista del reporte).
export const recordTrackAttempt = (ledger, songId, source) => {
  if (!SOURCES.includes(source)) return ledger;
  const entry = trackEntry(ledger, songId);
  entry.attempts[source] = (entry.attempts[source] ?? 0) + 1;
  return ledger;
};

// +1 al contador, una sola vez por corrida en la que la pista fue
// intentada por al menos un primario y quedó pendiente. La espera
// de YouTube (egress limitado sin intento) NO sube el contador:
// el llamador no llama aquí en ese caso.
export const bumpPrimaryFailures = (ledger, songId, { now = new Date().toISOString() } = {}) => {
  const entry = trackEntry(ledger, songId);
  entry.primaryFailures += 1;
  entry.lastFailureAt = now;
  return entry.primaryFailures;
};

// Éxito por cualquier fuente: el contador vuelve a 0.
export const resetPrimaryFailures = (ledger, songId, source, { now = new Date().toISOString() } = {}) => {
  const entry = trackEntry(ledger, songId);
  entry.primaryFailures = 0;
  entry.lastSuccessAt = now;
  entry.lastSource = SOURCES.includes(source) ? source : null;
  return ledger;
};

// Ruta del ledger: config explícita manda; si no, server/data en
// servidor (dataDir) y paths.log en CLI (logDir). La implementación
// fija la ruta con un test (DESIGN §2.6).
export const resolveLedgerPath = ({ ledgerPath = "", dataDir = null, logDir = null } = {}) => {
  const explicit = String(ledgerPath ?? "").trim();
  if (explicit) return explicit;
  if (dataDir) return path.join(dataDir, "source-reliability.json");
  if (logDir) return path.join(logDir, "source-reliability.json");
  return path.join(process.cwd(), "source-reliability.json");
};
