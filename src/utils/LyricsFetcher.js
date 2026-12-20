// src/utils/LyricsFetcher.js
import fs from "node:fs";
import path from "node:path";
import fetch from "node-fetch";
import { HttpsProxyAgent } from "https-proxy-agent";
import crypto from "node:crypto";

// ─────────────────────────────────────────────────────────────
// Constantes públicas del cliente web de Netease (WEAPI).
// Overrideables por env vars si se quiere rotar.
// ─────────────────────────────────────────────────────────────
const NET_EASE_PRESET_KEY =
  process.env.NET_EASE_PRESET_KEY || "0CoJUm6Qyw8W8jud";
const NET_EASE_IV = process.env.NET_EASE_IV || "0102030405060708";
const NET_EASE_PUBLIC_KEY = process.env.NET_EASE_PUBLIC_KEY || "010001";
const NET_EASE_MODULUS =
  process.env.NET_EASE_MODULUS ||
  "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7";

function weapiAesEncrypt(text, key) {
  const cipher = crypto.createCipheriv(
    "aes-128-cbc",
    Buffer.from(key, "utf8"),
    Buffer.from(NET_EASE_IV, "utf8"),
  );
  let enc = cipher.update(text, "utf8", "base64");
  enc += cipher.final("base64");
  return enc;
}

function weapiRsaEncrypt(text) {
  const reversed = text.split("").reverse().join("");
  const hex = Buffer.from(reversed, "utf8").toString("hex");
  const a = BigInt("0x" + hex);
  const b = BigInt("0x" + NET_EASE_PUBLIC_KEY);
  const c = BigInt("0x" + NET_EASE_MODULUS);
  let result = 1n;
  let base = a % c;
  let exp = b;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % c;
    exp >>= 1n;
    base = (base * base) % c;
  }
  return result.toString(16).padStart(256, "0");
}

function weapiRandomKey() {
  // [#FIX-CRYPTO] La clave AES efímera del WEAPI se generaba con
  // Math.random (predecible). Ahora con crypto.randomBytes.
  const chars =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const bytes = crypto.randomBytes(16);
  let s = "";
  for (const b of bytes) s += chars[b % chars.length];
  return s;
}

function weapiEncrypt(payload) {
  const text = JSON.stringify(payload);
  const secret = weapiRandomKey();
  const params = weapiAesEncrypt(
    weapiAesEncrypt(text, NET_EASE_PRESET_KEY),
    secret,
  );
  const encSecKey = weapiRsaEncrypt(secret);
  return new URLSearchParams({ params, encSecKey }).toString();
}

// ─────────────────────────────────────────────────────────────
// Circuit breaker por proveedor
// ─────────────────────────────────────────────────────────────
export class CircuitBreaker {
  #name;
  #logger;
  #hardThreshold;
  #softThreshold;
  #cooldownMs;
  #hardFailures = 0;
  #softFailures = 0;
  #openUntil = 0;
  #halfOpenProbe = false;
  // [#MEJORAS-18] Motivo del último fallo duro: permite distinguir un
  // circuito abierto por rate-limit (429) de uno abierto por fallos de
  // red. Sin esto, una pista saltada por "circuito abierto" no se
  // puede clasificar.
  #lastHardFailureReason = null;

  constructor(name, { hardThreshold, softThreshold, cooldownMs, logger }) {
    this.#name = name;
    this.#logger = logger;
    this.#hardThreshold = hardThreshold;
    this.#softThreshold = softThreshold;
    this.#cooldownMs = cooldownMs;
  }

  isOpen() {
    if (this.#openUntil === 0) return false;
    if (Date.now() >= this.#openUntil) {
      this.#openUntil = 0;
      this.#halfOpenProbe = true;
      this.#logger.debug(`  🔌 [${this.#name}] half-open (probe)`);
      return false;
    }
    return true;
  }

  recordSuccess() {
    if (this.#halfOpenProbe) {
      this.#logger.debug(`  🔌 [${this.#name}] cerrado (probe OK)`);
    } else if (this.#hardFailures || this.#softFailures) {
      this.#logger.debug(
        `  🔌 [${this.#name}] contadores reseteados (hard=${this.#hardFailures}, soft=${this.#softFailures})`,
      );
    }
    this.#hardFailures = 0;
    this.#softFailures = 0;
    this.#openUntil = 0;
    this.#halfOpenProbe = false;
  }

  recordHardFailure(reason) {
    this.#lastHardFailureReason = reason;
    if (this.#halfOpenProbe) return this.#trip(`probe falló: ${reason}`);
    this.#hardFailures++;
    if (this.#hardFailures >= this.#hardThreshold) {
      this.#trip(`${this.#hardFailures} fallos duros consecutivos`);
    }
  }

  // [#MEJORAS-18] ¿El circuito se abrió por rate-limit? Se mira el
  // motivo del último fallo duro (p. ej. "HTTP 429"). Si el último
  // fallo fue de red/timeout, no se puede atribuir al rate-limit y
  // se devuelve false (la pista queda como motivo desconocido).
  lastHardFailureWasRateLimit() {
    return /429/.test(this.#lastHardFailureReason ?? "");
  }

  recordEmptyResult() {
    // [#FASE0-CIRCUIT] "Sin resultado" NO es un fallo del proveedor:
    // es la respuesta correcta para musica sin letra publicada
    // (guaracha/electronica). Antes 15 vacios abrian el circuito 5
    // min y las pistas siguientes ni se consultaban: 32 pistas sin
    // letra generaron 159 avisos, la mayoria "circuito abierto".
    // El proveedor respondio, asi que ademas limpia fallos duros.
    this.#softFailures++;
    this.#hardFailures = 0;
    this.#halfOpenProbe = false;
  }

  #trip(reason) {
    this.#openUntil = Date.now() + this.#cooldownMs;
    this.#hardFailures = 0;
    this.#softFailures = 0;
    this.#halfOpenProbe = false;
    this.#logger.warn(
      `  🔌 [${this.#name}] CIRCUITO ABIERTO (${reason}). Cooldown ${Math.round(
        this.#cooldownMs / 1000,
      )}s.`,
    );
  }
}

// [#MEJORA-2] Patrones de error transitorio que ameritan 1 reintento
// antes de contar como "hard failure". Un simple hiccup de red no debe
// abrir el circuit breaker 5 min.
const TRANSIENT_ERROR_RE =
  /timeout|ECONNRESET|ENOTFOUND|ETIMEDOUT|socket hang up|aborted/i;

// [#FASE3-C4/A5] Funciones puras, exportadas para testearlas sin red.

// Normaliza texto para comparar canciones: minúsculas, sin acentos,
// sin puntuación. Misma idea que normalizeForMatch de YtDlpFallback.
export const normalizeLyricsIdentity = (text) =>
  String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// ¿La letra candidata es de la canción pedida? Título por cobertura
// de palabras (como scoreCandidate), artista por inclusión y duración
// ±5 s cuando se conoce en ambos lados. Devuelve el detalle para
// [#LETRA-VERSION] Invitados que la letra candidata anuncia y la
// pista pedida NO trae. Caso real 2026-12-13: "El Amor" solo Tito
// en Spotify, pero el .lrc era de la version feat. Jenni Rivera:
// empezaba con las lineas de ella y desfazaba toda la cancion. La
// misma regla que el feat en audio, aplicada a la letra.
const splitLyricsNames = (raw) =>
  String(raw ?? "")
    .split(/\s*(?:,|&|\+|\/|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bcon\b|\bwith\b|\bx\b)\s*/i)
    .map((a) => normalizeLyricsIdentity(a))
    .filter((a) => a.length > 2);
const extractLyricsGuests = (text) => {
  const guests = [];
  const push = (raw) => {
    for (const name of splitLyricsNames(raw)) {
      if (!guests.includes(name)) guests.push(name);
    }
  };
  for (const m of String(text ?? "").matchAll(
    /[([]\s*(?:feat|ft|featuring|with|con)\.?\s+([^)\]]+)[)\]]/gi,
  )) push(m[1]);
  for (const m of String(text ?? "").matchAll(
    /\b(?:feat|ft|featuring)\.?\s+([^\-–—()[\]]+?)(?=\s*(?:\(|\[|$))/gi,
  )) push(m[1]);
  return guests;
};
const lyricsNameMatches = (name, expected) =>
  expected.some(
    (e) =>
      name === e ||
      (name.length > 3 && e.includes(name)) ||
      (e.length > 3 && name.includes(e)),
  );
// Valores genericos de compilacion/desconocido en metadata del
// proveedor: "Various Artists" en el [ar:] de un .lrc no es un
// invitado de otra version (caso Suavemente en la auditoria de
// Comunes), es que el proveedor no acredito a nadie.
const GENERIC_LYRICS_ARTISTS = new Set([
  "various artists",
  "various artist",
  "varios artistas",
  "unknown artist",
  "unknown artists",
  "artista desconocido",
  "artistas desconocidos",
]);
export const unexpectedLyricsGuests = (candidate, wanted = {}) => {
  const expected = [
    ...splitLyricsNames(
      Array.isArray(wanted.artists) ? wanted.artists.join(", ") : wanted.artist,
    ),
    ...extractLyricsGuests(wanted.title),
  ];
  const guests = [
    ...extractLyricsGuests(candidate?.title),
    ...extractLyricsGuests(candidate?.album),
  ];
  // Artista de la candidata separado en nombres: cualquiera que no
  // sea de los esperados es invitado de otra version. Solo si hay
  // esperados contra que comparar (sin artista pedido no se inventa).
  if (expected.length > 0 && candidate?.artist) {
    for (const name of splitLyricsNames(
      Array.isArray(candidate.artist)
        ? candidate.artist.join(", ")
        : candidate.artist,
    )) {
      if (!guests.includes(name)) guests.push(name);
    }
  }
  return guests.filter(
    (g) => !GENERIC_LYRICS_ARTISTS.has(g) && !lyricsNameMatches(g, expected),
  );
};

// ¿La letra candidata es de la canción pedida Y de la misma
// version? Titulo por cobertura, artista por inclusion, duracion
// +-5 s cuando se conoce, sin invitados no pedidos. Devuelve score
// para ordenar candidatas: duracion cercana y album coincidente
// pesan; invitado extra es otra version (ok=false, wrongVersion).
export const matchLyricsCandidate = (candidate, wanted = {}) => {
  const { title, artist, duration, album } = wanted;
  const targetTitle = normalizeLyricsIdentity(title);
  const targetArtist = normalizeLyricsIdentity(
    Array.isArray(wanted.artists) ? wanted.artists.join(" ") : artist,
  );
  const candTitle = normalizeLyricsIdentity(candidate?.title);
  const candArtist = normalizeLyricsIdentity(
    Array.isArray(candidate?.artist)
      ? candidate.artist.join(" ")
      : candidate?.artist,
  );
  const words = targetTitle.split(" ").filter((w) => w.length > 2);
  const hits = words.filter((w) => candTitle.includes(w)).length;
  const coverage = words.length ? hits / words.length : 0;
  const artistOk =
    !targetArtist ||
    !candArtist ||
    candArtist.includes(targetArtist) ||
    targetArtist.includes(candArtist) ||
    splitLyricsNames(artist).some((a) => candArtist.includes(a));
  const candDuration = candidate?.duration ?? null;
  const durationDiff =
    duration != null && candDuration != null
      ? Math.abs(candDuration - duration)
      : null;
  const durationOk = durationDiff === null || durationDiff <= 5;
  const unexpectedGuests = unexpectedLyricsGuests(candidate, wanted);
  const wrongVersion = unexpectedGuests.length > 0;
  const wantAlbum = normalizeLyricsIdentity(album);
  const candAlbum = normalizeLyricsIdentity(candidate?.album);
  const albumMatch =
    Boolean(wantAlbum && candAlbum) &&
    (candAlbum === wantAlbum ||
      candAlbum.includes(wantAlbum) ||
      wantAlbum.includes(candAlbum));
  let score = coverage * 40;
  if (artistOk && candArtist) score += 20;
  if (durationDiff !== null) {
    if (durationDiff <= 2) score += 30;
    else if (durationDiff <= 5) score += 20;
    else if (durationDiff <= 10) score += 5;
    else score -= 20;
  }
  if (albumMatch) score += 25;
  else if (wantAlbum && candAlbum) score -= 10;
  if (wrongVersion) score -= 100;
  return {
    ok: coverage >= 0.5 && artistOk && durationOk && !wrongVersion,
    coverage,
    artistOk,
    durationOk,
    durationDiff,
    albumMatch,
    unexpectedGuests,
    wrongVersion,
    score,
  };
};

// [#LETRA-VERSION] Ordena candidatas de un proveedor: aceptables por
// score desc; las de otra version (invitado no pedido) aparte, para
// registrarlas en vez de guardarlas como buenas en silencio.
// [#LETRA-CONSENSO] Primera linea sincronizada de una candidata:
// texto normalizado de la primera linea con timestamp.
export const firstSyncedLineKey = (syncedText) => {
  for (const line of String(syncedText ?? "").split(/\r?\n/)) {
    const m = line.match(/^\[\d{2}:\d{2}(?:\.\d{2,3})?\]\s*(.+)$/);
    if (m) return normalizeLyricsIdentity(m[1]);
  }
  return null;
};

export const rankLyricsCandidates = (candidates, wanted) => {
  const evaluated = (candidates || []).map((candidate) => ({
    candidate,
    match: matchLyricsCandidate(candidate, wanted),
  }));
  // [#LETRA-CONSENSO] Caso El Amor 2026-12-13: la letra duo y la
  // solo tienen misma duracion y album en lrclib, sin invitado en
  // metadata; la duo son copias identicas repetidas ("A ver, Tito"
  // a los 4.54 s) y la solo son subidas independientes que coinciden
  // en la primera linea ("El amor es una magia" ~12.6 s). Contar
  // textos UNICOS por primera linea: el consenso independiente
  // suma, las copias no. Tope +18, no voltea duracion/album claros.
  const uniqueByFirstLine = new Map();
  for (const { candidate } of evaluated) {
    const key = firstSyncedLineKey(candidate.syncedText);
    if (!key) continue;
    if (!uniqueByFirstLine.has(key)) uniqueByFirstLine.set(key, new Set());
    uniqueByFirstLine
      .get(key)
      .add(normalizeLyricsIdentity(candidate.syncedText));
  }
  for (const entry of evaluated) {
    const key = firstSyncedLineKey(entry.candidate.syncedText);
    const unique = key ? uniqueByFirstLine.get(key)?.size || 0 : 0;
    if (unique > 1) entry.match.score += Math.min(unique - 1, 3) * 6;
    entry.match.firstLineKey = key;
    entry.match.consensusUnique = unique;
  }
  const acceptable = evaluated
    .filter(({ match }) => match.ok)
    .sort((a, b) => b.match.score - a.match.score);
  const wrongVersion = evaluated.filter(
    ({ match }) => match.wrongVersion && match.coverage >= 0.5,
  );
  return { acceptable, wrongVersion };
};

// [#LETRA-VERSION] .lrc ya en disco sospechoso de otra version:
// solo se reporta, nunca se borra nada del usuario. Senales: tags
// [ar:]/[ti:] con invitado no pedido, o span que no calza con la
// duracion (ultima linea muy antes/despues). Sin metadata ni span
// raro no se puede saber: null.
export const inspectExistingLrcVersion = (text, wanted = {}) => {
  const meta = {};
  for (const line of String(text ?? "").split(/\r?\n/).slice(0, 12)) {
    const m = line.match(/^\[(ar|ti|al):\s*(.+?)\]\s*$/i);
    if (m) meta[m[1].toLowerCase()] = m[2];
  }
  if (meta.ar || meta.ti || meta.al) {
    const guests = unexpectedLyricsGuests(
      { title: meta.ti, artist: meta.ar, album: meta.al },
      wanted,
    );
    if (guests.length > 0)
      return `invitado no pedido en metadata del .lrc: ${guests.join(", ")}`;
  }
  const check = validateLrc(text, wanted.duration ?? null);
  if (!check.ok && wanted.duration)
    return `span no calza con la duracion (${check.reason})`;
  return null;
};

// [#FASE3-A5] Valida un .lrc: ≥3 líneas con timestamp [mm:ss.xx],
// timestamps estrictamente crecientes y último timestamp ≤ duración
// + 15 s (cuando se conoce la duración). Un .lrc plano o roto no es
// una letra sincronizada: se descarta y se prueba otro proveedor.
export const LRC_TIMESTAMP_RE = /^\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\]/;
export const MIN_LRC_LINES = 3;
export const LRC_LAST_TIMESTAMP_TOLERANCE_S = 15;

export const validateLrc = (text, duration = null) => {
  const lines = String(text ?? "").split(/\r?\n/);
  const stamps = [];
  for (const line of lines) {
    const m = line.match(LRC_TIMESTAMP_RE);
    if (!m) continue;
    const seconds =
      Number(m[1]) * 60 +
      Number(m[2]) +
      (m[3] ? Number(m[3]) / (m[3].length === 3 ? 1000 : 100) : 0);
    stamps.push(seconds);
  }
  if (stamps.length < MIN_LRC_LINES)
    return { ok: false, reason: `solo ${stamps.length} líneas con timestamp (mínimo ${MIN_LRC_LINES})`, lines: stamps.length, lastTimestamp: stamps.at(-1) ?? null };
  for (let i = 1; i < stamps.length; i++) {
    if (stamps[i] <= stamps[i - 1])
      return { ok: false, reason: "timestamps no crecientes", lines: stamps.length, lastTimestamp: stamps.at(-1) };
  }
  const last = stamps.at(-1);
  // [#FASE0-LRC] Cobertura minima en pistas largas: una letra de
  // otra version (radio edit contra album) o truncada termina muy
  // antes que la pista. Umbral leniente (45%) para no castigar
  // outros instrumentales largos.
  if (duration != null && duration >= 90) {
    if (stamps.length < 8)
      return { ok: false, reason: `solo ${stamps.length} líneas para una pista de ${duration}s`, lines: stamps.length, lastTimestamp: last };
    if (last < duration * 0.45)
      return { ok: false, reason: `cobertura insuficiente: última línea ${last.toFixed(0)}s en pista de ${duration}s`, lines: stamps.length, lastTimestamp: last };
  }
  if (duration != null && last > duration + LRC_LAST_TIMESTAMP_TOLERANCE_S)
    return { ok: false, reason: `último timestamp ${last.toFixed(2)}s > duración ${duration}s + 15s`, lines: stamps.length, lastTimestamp: last };
  return { ok: true, reason: null, lines: stamps.length, lastTimestamp: last };
};

// [#FASE0-LRC] Repara un .lrc en vez de descartarlo entero:
// ordena timestamps, expande lineas con varios timestamps, fusiona
// duplicados del mismo instante, descarta lineas rotas/vacias y
// conserva metadatos [ti:]/[ar:]... Devuelve null si no hay ninguna
// linea con timestamp (eso es letra plana, no sincronizada).
const LRC_LINE_RE = /^((?:\[\d{2}:\d{2}(?:\.\d{2,3})?\])+)\s*(.*)$/;
const LRC_META_RE = /^\[(ti|ar|al|by|offset|length):/i;
export const repairLrc = (text) => {
  const meta = [];
  const entries = [];
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (LRC_META_RE.test(line)) { meta.push(line); continue; }
    const m = line.match(LRC_LINE_RE);
    if (!m) continue;
    const lyric = m[2].trim();
    if (!lyric) continue;
    for (const stamp of m[1].matchAll(/\[(\d{2}):(\d{2})(?:\.(\d{2,3}))?\]/g)) {
      const seconds =
        Number(stamp[1]) * 60 + Number(stamp[2]) +
        (stamp[3] ? Number(stamp[3]) / (stamp[3].length === 3 ? 1000 : 100) : 0);
      entries.push({ seconds, lyric });
    }
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => a.seconds - b.seconds);
  const merged = [];
  for (const e of entries) {
    const prev = merged.at(-1);
    if (prev && Math.abs(prev.seconds - e.seconds) < 0.01) {
      if (!prev.lyric.includes(e.lyric)) prev.lyric = `${prev.lyric} / ${e.lyric}`;
    } else merged.push({ ...e });
  }
  const fmt = (s) => {
    const mm = String(Math.floor(s / 60)).padStart(2, "0");
    const ss = (s % 60).toFixed(2).padStart(5, "0");
    return `[${mm}:${ss}]`;
  };
  const out = [...meta, ...merged.map((e) => `${fmt(e.seconds)}${e.lyric}`)].join("\n");
  return { text: out, lines: merged.length, changed: out !== String(text).trim() };
};

// [#FASE0-LRC] Variantes de busqueda de letras, acotadas y en orden
// de precision: original, artista principal + titulo limpio (sin
// feat./remaster/radio edit), alias corto + titulo limpio. Maximo 4,
// secuenciales en saveLrc: en Termux no se disparan peticiones.
export const buildLyricsSearchVariants = (artist, title) => {
  const cleanTitle = String(title ?? "")
    .replace(/\((?:feat|ft)\.?[^)]*\)/gi, "")
    .replace(/\([^)]*(?:remaster|radio edit|single version|version)[^)]*\)/gi, "")
    .replace(/\s*-\s*(?:remaster\w*|radio edit|single version).*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const primaryArtist = String(artist ?? "")
    .split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b)\s*/i)[0]
    .trim();
  const deMatch = primaryArtist.match(/^(.+?)\s+de\s+.+$/i);
  const aliasArtist =
    deMatch && deMatch[1].trim().split(/\s+/).length >= 2
      ? deMatch[1].trim()
      : null;
  const variants = [
    { artist: String(artist ?? ""), title: String(title ?? "") },
    { artist: primaryArtist, title: cleanTitle },
    ...(aliasArtist ? [{ artist: aliasArtist, title: cleanTitle }] : []),
    { artist: String(artist ?? ""), title: cleanTitle },
  ];
  const seen = new Set();
  return variants
    .filter((v) => v.artist && v.title)
    .filter((v) => {
      const key = `${v.artist.toLowerCase()}|${v.title.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 4);
};

export default class LyricsFetcher {
  #logger;
  #config;
  #breakers = new Map();
  #baseUrl = "https://lrclib.net/api";
  #proxyAgent = null;

  constructor(logger, config) {
    this.#logger = logger;
    this.#config = config;
  }

  #getBreaker(provider) {
    let cb = this.#breakers.get(provider);
    if (cb) return cb;

    const cfg = this.#config.get("spotify.lyrics_circuit_breaker", {}) || {};
    cb = new CircuitBreaker(provider, {
      hardThreshold: cfg.hard_threshold ?? 3,
      softThreshold: cfg.soft_threshold ?? 15,
      cooldownMs: cfg.cooldown_ms ?? 5 * 60_000,
      logger: this.#logger,
    });
    this.#breakers.set(provider, cb);
    return cb;
  }

  #getAgent(provider) {
    const proxyCfg = this.#config.get("spotify.proxy", {});
    if (!proxyCfg.enabled) return null;
    if (!proxyCfg.providers?.includes(provider)) return null;
    if (this.#proxyAgent) return this.#proxyAgent;

    this.#proxyAgent = new HttpsProxyAgent(proxyCfg.url);
    this.#logger.debug(`  🔀 Proxy activo para ${provider}: ${proxyCfg.url}`);
    return this.#proxyAgent;
  }

  #invalidateAgent() {
    if (this.#proxyAgent) {
      this.#logger.debug("  ♻️ Invalidando agente proxy tras fallo de red");
      this.#proxyAgent = null;
    }
  }

  #timeoutFor(provider) {
    const byProvider = this.#config.get(
      "spotify.lyrics_timeout_by_provider",
      {},
    );
    return (
      byProvider[provider] ??
      this.#config.get("spotify.lyrics_timeout_ms", 10000)
    );
  }

  async #fetchOnce(url, options = {}, provider = null) {
    const timeout = provider
      ? this.#timeoutFor(provider)
      : this.#config.get("spotify.lyrics_timeout_ms", 10000);
    const agent = provider ? this.#getAgent(provider) : null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const res = await fetch(url, {
        ...options,
        agent: agent || undefined,
        signal: controller.signal,
      });
      return res;
    } catch (err) {
      const msg = String(err?.message || "");
      if (
        err?.name === "AbortError" ||
        err?.code === "ABORT_ERR" ||
        /aborted|timeout/i.test(msg)
      ) {
        throw new Error(`timeout ${timeout}ms`);
      }
      if (
        /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|proxy|socket/i.test(msg)
      ) {
        this.#invalidateAgent();
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // [#MEJORA-2] Envuelve #fetchOnce con 1 reintento para errores
  // transitorios (timeout, connection reset, etc.). Backoff 500ms.
  async #fetchWithTimeout(url, options = {}, provider = null) {
    try {
      const res = await this.#fetchOnce(url, options, provider);
      // [#FASE0-LRC] 429 (lrclib en logs reales: 17 veces): esperar
      // Retry-After acotado a 3s y reintentar una vez, en vez de
      // contar fallo duro y abrir el circuito del mejor proveedor.
      if (res.status === 429) {
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        const waitMs = Math.min(
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000,
          3000,
        );
        this.#logger.debug(`  ⏳ [${provider ?? "fetch"}] HTTP 429, reintentando en ${waitMs}ms`);
        await new Promise((r) => setTimeout(r, waitMs));
        return this.#fetchOnce(url, options, provider);
      }
      return res;
    } catch (err) {
      if (!TRANSIENT_ERROR_RE.test(String(err?.message || ""))) throw err;
      this.#logger.debug(
        `  ↻ [${provider ?? "fetch"}] error transitorio, reintentando en 500ms: ${err.message}`,
      );
      await new Promise((r) => setTimeout(r, 500));
      return this.#fetchOnce(url, options, provider);
    }
  }

  async saveLrc(artist, title, outputDir, audioBasename, opts = {}) {
    const { duration, album = null, artists = null } = opts;
    const wanted = { title, artist, artists, duration, album };
    const providers = this.#config.get("spotify.lyrics_providers", [
      "qqmusic",
      "lrclib",
      "netease",
    ]);

    const errors = [];
    // [#MEJORAS-18] ¿Algún proveedor devolvió 429 (tras reintentos)
    // o su circuito está abierto por 429? Decide la clasificación
    // "sin letra por rate-limit" del resultado.
    let sawRateLimit = false;
    let winner = null;
    let plainFallback = null;
    // [#FASE0-LRC] Variantes secuenciales (ver
    // buildLyricsSearchVariants). Un proveedor con fallo duro no se
    // reintenta en variantes; netease solo va en la primera: en los
    // logs reales dio 0 exitos y API code=50000005 siempre, asi que
    // multiplicarlo por variantes solo retrasa en Termux. Su fallo
    // duro sigue abriendo el circuito tras 3 seguidos.
    const variants = buildLyricsSearchVariants(artist, title);
    const downProviders = new Set();
    // [#FASE0-SIN-LETRA] Resultado concluyente para el cache
    // negativo: los proveedores principales configurados (qqmusic,
    // lrclib) fueron consultados y respondieron (vacio, plano o
    // invalido). Circuito abierto o error = no concluyente, se
    // reintenta la proxima corrida. Netease no cuenta: esta
    // degradado (0 exitos en logs reales) y esperarlo impediria
    // cachear nunca.
    const mainProviders = providers.filter(
      (p) => p === "qqmusic" || p === "lrclib",
    );
    const consultedOk = new Set();
    const failedProviders = new Set();

    for (const [variantIdx, variant] of variants.entries()) {
      if (winner) break;
      for (const provider of providers) {
        if (downProviders.has(provider)) continue;
        if (provider === "netease" && variantIdx > 0) continue;
        const cb = this.#getBreaker(provider);
        if (cb.isOpen()) {
          this.#logger.debug(`  🔌 [${provider}] circuito abierto, saltando`);
          if (cb.lastHardFailureWasRateLimit()) sawRateLimit = true;
          if (variantIdx === 0) errors.push(`${provider}: circuito abierto`);
          downProviders.add(provider);
          failedProviders.add(provider);
          continue;
        }
        try {
          let result = null;
          switch (provider) {
            case "qqmusic":
              result = await this.fetchQQMusic(variant.title, variant.artist, duration, wanted);
              break;
            case "lrclib":
              result = await this.fetchLrc(variant.artist, variant.title, duration, wanted);
              break;
            case "netease":
              result = await this.fetchNetease(variant.title, variant.artist, duration, wanted);
              break;
            default:
              if (variantIdx === 0)
                errors.push(`${provider}: proveedor desconocido`);
              downProviders.add(provider);
              failedProviders.add(provider);
              continue;
          }
          consultedOk.add(provider);

          // [#LETRA-VERSION] Solo habia letra de otra version
          // (invitado no pedido): NO se guarda. Una letra de otra
          // version desfasa y engana; ninguna letra es mejor y se
          // reintenta en la proxima corrida (no concluyente, no
          // entra al cache de sin-letra).
          if (result?.wrongVersion && !result?.text) {
            const guests = result.wrongVersion.unexpectedGuests?.join(", ");
            this.#logger.warn(
              `  ⚠️ [${provider}] letra de otra versión para "${artist} - ${title}" (invitado no pedido: ${guests}); no se guarda.`,
            );
            errors.push(`${provider}: solo letra de otra versión (${guests})`);
            failedProviders.add(provider);
            continue;
          }

          const text = result?.text ? String(result.text) : "";
          if (!text.trim()) {
            cb.recordEmptyResult();
            if (variantIdx === variants.length - 1)
              errors.push(`${provider}: sin resultado`);
            continue;
          }

          // [#FASE0-LRC] Reparar antes de juzgar: timestamps no
          // crecientes ya no descartan la letra entera. Si no hay
          // timestamps, es letra plana (fallback explicito).
          const repaired = repairLrc(text);
          if (!repaired) {
            if (!plainFallback) plainFallback = { provider, text };
            cb.recordSuccess();
            if (variantIdx === variants.length - 1)
              errors.push(`${provider}: solo letra plana`);
            continue;
          }
          const check = validateLrc(repaired.text, duration);
          if (!check.ok) {
            cb.recordEmptyResult();
            errors.push(`${provider}: letra inválida (${check.reason})`);
            continue;
          }
          cb.recordSuccess();
          winner = { provider, text: repaired.text, synced: true };
          break;
        } catch (err) {
          cb.recordHardFailure(err.message);
          if (/429/.test(String(err?.message ?? ""))) sawRateLimit = true;
          downProviders.add(provider);
          failedProviders.add(provider);
          errors.push(`${provider}: ${String(err.message).split("\n")[0]}`);
        }
      }
    }

    const conclusive =
      mainProviders.length > 0 &&
      mainProviders.every(
        (p) => consultedOk.has(p) && !failedProviders.has(p),
      );

    // [#MEJORAS-18] Motivo de la falta de letra. rate-limited: un 429
    // tras reintentos, o circuito abierto por 429 (reintentable más
    // tarde). not-found: concluyente, los proveedores respondieron y
    // no hay letra en ninguno. unknown: resto (red, timeout, solo
    // letra de otra versión...). Nunca se inventa el motivo.
    const noLyricsReason = sawRateLimit
      ? "rate-limited"
      : conclusive
        ? "not-found"
        : "unknown";

    if (winner) {
      const lrcPath = path.join(outputDir, `${audioBasename}.lrc`);
      fs.writeFileSync(lrcPath, winner.text, "utf8");
      this.#logger.info(`  📝 Letra (${winner.provider}): ${lrcPath}`);
      return { provider: winner.provider, path: lrcPath, plain: false, conclusive: true, noLyricsReason: null };
    }

    if (plainFallback) {
      const txtPath = path.join(outputDir, `${audioBasename}.lyrics.txt`);
      fs.writeFileSync(txtPath, plainFallback.text, "utf8");
      this.#logger.info(
        `  📝 Letra plana (${plainFallback.provider}, sin sincronizar): ${txtPath}`,
      );
      return { provider: plainFallback.provider, path: txtPath, plain: true, conclusive, noLyricsReason: null };
    }

    this.#logger.warn(
      `  ⚠️ Sin letra para "${artist} - ${title}": ${errors.join(" | ")}`,
    );
    return { provider: null, path: null, plain: false, conclusive, noLyricsReason };
  }

  // ─────────────────────────────────────────────────────────────
  // QQMusic
  // ─────────────────────────────────────────────────────────────
  async fetchQQMusic(title, artist, duration = null, wanted = null) {
    const headers = {
      Referer: "https://y.qq.com/",
      Origin: "https://y.qq.com",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    };

    const searchUrl = `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(
      `${artist} ${title}`,
    )}&format=json`;
    const searchRes = await this.#fetchWithTimeout(
      searchUrl,
      { headers },
      "qqmusic",
    );
    if (!searchRes.ok) throw new Error(`HTTP ${searchRes.status}`);

    const searchData = await searchRes.json();
    if (searchData?.code !== 0) throw new Error(`API code=${searchData?.code}`);

    // [#FASE3-C4] Antes solo se probaba itemlist[0]: si era otra canción
    // (cover, homónimo), la letra era de la canción equivocada. Ahora se
    // verifican los 3 primeros candidatos y se descarta el que no cuadre.
    const items = (searchData?.data?.song?.itemlist?.slice(0, 5) ?? []).filter(
      (song) => song?.mid,
    );
    const asCandidate = (song) => ({
      title: song.name,
      artist: Array.isArray(song.singer)
        ? song.singer.map((x) => x?.name).filter(Boolean).join(", ")
        : song.singer || "",
      album: song.albumname || song.album?.name || null,
      duration: song.interval || null,
      song,
    });
    const { acceptable, wrongVersion } = rankLyricsCandidates(
      items.map(asCandidate),
      wanted || { title, artist, duration },
    );
    for (const { candidate } of acceptable) {
      const song = candidate.song;
      const lyricUrl = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${song.mid}&format=json&nobase64=1`;
      const lyricRes = await this.#fetchWithTimeout(
        lyricUrl,
        { headers },
        "qqmusic",
      );
      if (!lyricRes.ok) throw new Error(`HTTP ${lyricRes.status}`);

      const lyricData = await lyricRes.json();
      if (lyricData?.code !== 0) throw new Error(`lyric code=${lyricData?.code}`);
      if (!lyricData?.lyric) continue; // [#FASE0-LRC] probar siguiente candidato

      const text = lyricData.lyric
        .replace(/&apos;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">");
      return { text, synced: validateLrc(text, duration).ok, candidate };
    }
    if (wrongVersion.length > 0)
      return { text: null, wrongVersion: wrongVersion[0].match };
    return null;
  }

  // ─────────────────────────────────────────────────────────────
  // LRCLIB
  // ─────────────────────────────────────────────────────────────
  async fetchLrc(artist, title, duration, wanted = null) {
    let plainFallback = null;
    let wrongVersion = null;
    let exactCandidate = null;
    const want = wanted || { title, artist, duration };
    if (duration) {
      const exact = await this.#fetchWithTimeout(
        `${this.#baseUrl}/get?artist_name=${encodeURIComponent(
          artist,
        )}&track_name=${encodeURIComponent(title)}&duration=${Math.round(
          duration,
        )}`,
        { headers: { "User-Agent": "SpotifyDL-Enhancer/1.0" } },
        "lrclib",
      );

      if (exact.ok) {
        const data = await exact.json();
        // [#LETRA-VERSION] El exacto por duracion puede ser la
        // version a duo (misma duracion): si anuncia invitado no
        // pedido, no se acepta y se busca la version pedida.
        const exactMatch = matchLyricsCandidate(
          {
            title: data.trackName,
            artist: data.artistName,
            album: data.albumName,
            duration: data.duration,
          },
          want,
        );
        if (exactMatch.wrongVersion) {
          wrongVersion = exactMatch;
        } else {
          // [#FASE0-LRC] Exacto invalido o solo plano: no conformarse,
          // la busqueda puede traer la sincronizada de otra entrada.
          if (data.syncedLyrics) {
            // [#LETRA-CONSENSO] El exacto por duracion puede ser la
            // version duo sin invitado en metadata (El Amor: mismo
            // album y duracion que la solo). No se acepta a ciegas:
            // entra al ranking con las candidatas de busqueda y el
            // consenso de primera linea decide. Si la busqueda
            // falla, el exacto sigue siendo el respaldo.
            const repaired = repairLrc(data.syncedLyrics);
            if (repaired && validateLrc(repaired.text, duration).ok)
              exactCandidate = {
                title: data.trackName,
                artist: data.artistName,
                album: data.albumName,
                duration: data.duration,
                syncedText: data.syncedLyrics,
                raw: data,
              };
          }
          if (data.plainLyrics)
            plainFallback = { text: data.plainLyrics, synced: false };
        }
      } else if (exact.status >= 500) {
        throw new Error(`HTTP ${exact.status}`);
      }
    }

    const query = encodeURIComponent(`${artist} ${title}`);
    const res = await this.#fetchWithTimeout(
      `${this.#baseUrl}/search?q=${query}`,
      { headers: { "User-Agent": "SpotifyDL-Enhancer/1.0" } },
      "lrclib",
    );
    if (!res.ok) {
      if (exactCandidate)
        return { text: exactCandidate.syncedText, synced: true, candidate: exactCandidate };
      throw new Error(`HTTP ${res.status}`);
    }

    const results = await res.json();
    // [#LETRA-VERSION] Ordenar por version/duracion/album, no por
    // orden de la API: la primera con syncedLyrics podia ser el duo.
    const ranked = rankLyricsCandidates(
      [
        ...(exactCandidate ? [exactCandidate] : []),
        ...(Array.isArray(results) ? results : []).slice(0, 20).map((r) => ({
          title: r.trackName,
          artist: r.artistName,
          album: r.albumName,
          duration: r.duration,
          syncedText: r.syncedLyrics || null,
          raw: r,
        })),
      ],
      want,
    );
    if (!wrongVersion && ranked.wrongVersion.length > 0)
      wrongVersion = ranked.wrongVersion[0].match;
    for (const { candidate } of ranked.acceptable) {
      const r = candidate.raw;
      if (r.syncedLyrics)
        return { text: r.syncedLyrics, synced: true, candidate };
      if (r.plainLyrics && !plainFallback)
        plainFallback = { text: r.plainLyrics, synced: false };
    }
    if (plainFallback) return plainFallback;
    if (wrongVersion) return { text: null, wrongVersion };
    return null;
  }

  // ─────────────────────────────────────────────────────────────
  // Netease — WEAPI
  // ─────────────────────────────────────────────────────────────
  async fetchNetease(title, artist, duration = null, wanted = null) {
    const query = `${artist} ${title}`;
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: "https://music.163.com/",
      Origin: "https://music.163.com",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: "os=pc; appver=2.9.7;",
    };

    const searchBody = weapiEncrypt({
      s: query,
      type: 1,
      offset: 0,
      limit: 5,
      total: true,
    });
    const searchRes = await this.#fetchWithTimeout(
      "https://music.163.com/weapi/cloudsearch/get/web",
      { method: "POST", headers, body: searchBody },
      "netease",
    );
    if (!searchRes.ok) throw new Error(`HTTP ${searchRes.status}`);

    const searchData = await searchRes.json();
    if (searchData?.code !== 200)
      throw new Error(`API code=${searchData?.code}`);

    // [#FASE3-C4] Antes solo se probaba songs[0]; ahora se verifican
    // los 3 primeros y se descarta el que no sea la canción pedida.
    const songs = (searchData?.result?.songs?.slice(0, 5) ?? []).filter(
      (song) => song?.id,
    );
    const { acceptable, wrongVersion } = rankLyricsCandidates(
      songs.map((song) => ({
        title: song.name,
        artist: song.artists?.map((x) => x.name).join(", ") ?? "",
        album: song.album?.name || null,
        duration: song.duration ? song.duration / 1000 : null,
        song,
      })),
      wanted || { title, artist, duration },
    );
    for (const { candidate } of acceptable) {
      const song = candidate.song;
      const lyricBody = weapiEncrypt({ id: song.id, lv: -1, kv: -1, tv: -1 });
      const lyricRes = await this.#fetchWithTimeout(
        "https://music.163.com/weapi/song/lyric",
        { method: "POST", headers, body: lyricBody },
        "netease",
      );
      if (!lyricRes.ok) throw new Error(`HTTP ${lyricRes.status}`);

      const lyricData = await lyricRes.json();
      if (lyricData?.code !== 200) throw new Error(`API code=${lyricData?.code}`);

      const text = lyricData?.lrc?.lyric || null;
      if (!text) continue;
      return { text, synced: validateLrc(text, duration).ok, candidate };
    }
    if (wrongVersion.length > 0)
      return { text: null, wrongVersion: wrongVersion[0].match };
    return null;
  }
}
