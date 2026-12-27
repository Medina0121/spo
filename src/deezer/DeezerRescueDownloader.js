// src/deezer/DeezerRescueDownloader.js
//
// [#RESCATE-DEEZER] Segunda fuente principal vía Deemix en Docker.
// Distinto de src/deezer/DeezerDownloader.js (gerdur-core + ARL):
// el rescate NO tiene ARL — la ARL vive dentro de Deemix (su
// Settings), puesta por Toon; spo nunca la ve, ni en config, ni en
// código, ni en logs. Solo `docker exec` + leer `music_dir`.
//
// Por qué Deezer y por qué así:
// - YouTube está en bot-check (oleada desde el 2026-12-19) en las
//   dos salidas del servidor y el PO token ni se pide con el cliente
//   default. Deezer con cuenta gratuita da el catálogo comercial
//   completo en MP3 128 kbps (verificado 2026-12-27: Animals 304.27 s
//   / ~131 kbps, Las Manos 85 Versión 222.59 s / ~134 kbps, versiones
//   exactas). La búsqueda es API pública sin auth; la descarga la
//   hace Deemix con la ARL que ya tiene.
// - Búsqueda y descarga van por separado (§3.1): la búsqueda es
//   gratis y no gasta ARL; la descarga solo la hace el ganador que
//   elija el orquestador. El módulo nunca escribe en destino antes
//   de ganar (§4.1): la descarga va al staging de Deemix y solo
//   `commit` copia a destino, y `commit` solo lo llama el
//   orquestador para el ganador.
// - Puerta `readable` (lección del 78102439): un resultado no
//   legible no es un mal candidato, es otra cosa; si los únicos
//   matches son no legibles, el motivo es DEEZER_NOT_READABLE, no
//   NO_MATCH, y jamás se descarga.
// - Matching: se reutiliza `judgeDeezerCandidate` de
//   `enrichMetadata.js` tal cual (sin tocarlo), más dos puertas del
//   rescate: duración ±2 s dura (el enriquecimiento acepta ±3 s) e
//   ISRC distinto → rechazado (otra grabación).
// - Apagado por defecto (deezer_rescue.enabled=false). Sin cuentas
//   nuevas, sin credenciales en spo, gratis.
// - El módulo no asigna motivos de pista, no toca waiting_window,
//   no toca el pool de egresses, el PO token, el proxy ni el
//   circuito de bot-check de YouTube (§4.2, §4.6). Sus errores son
//   tipados y ninguno es fatal para el job (§3.5).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fetch from "node-fetch";
import AppError from "../errors/AppError.js";
import { sanitizeFileName } from "../utils/files.js";
import { sanitizeSecrets } from "../logger.js";
import Process from "../utils/Process.js";
import {
  verifyDownloadedAudio,
  retagAudioFile,
} from "../spotify/YtDlpFallback.js";
import {
  judgeDeezerCandidate,
  deezerCandidateOf,
} from "./enrichMetadata.js";
import { scoreDeezerResult } from "./scoring.js";

// [#RESCATE-DEEZER] Límite de búsqueda: 1 req/s, como SoundCloud.
// La API pública bloquea ~50 req/5s y sin control devuelve [].
const SEARCH_MIN_INTERVAL_MS = 1000;
// Búsqueda de la API: 8 s por petición, como el enriquecimiento.
const SEARCH_TIMEOUT_MS = 8000;
// Preflight del contenedor: 10 s, memoizado por instancia.
const PREFLIGHT_TIMEOUT_MS = 10_000;
// Estado del contenedor para capabilities: caché 30 s.
const STATUS_CACHE_TTL_MS = 30_000;
const DEEZER_API = "https://api.deezer.com";

// Clasificador PROVISIONAL de DEEZER_AUTH (§3.5, §6.4): los textos
// exactos de stderr de Deemix con la ARL caducada NO están
// verificados (no se va a romper la ARL que funciona para probarlo).
// Hasta capturar evidencia real con un contenedor de usar y tirar
// y ARL inválida, casa /\barl\b|login|session|unauthori|401|403/i
// sobre el stderr sanitizado. Si la captura real no casa, el
// clasificador se fija entonces; no se da por bueno a ciegas.
const AUTH_RE = /\barl\b|login|session|unauthori|401|403/i;

// [#SALTO-DEEMIX] Carpeta de respaldo dentro del staging (§3.4b):
// Deemix SALTA la descarga si el archivo destino ya existe en
// `music_dir` (verificado en el Debian 2026-12-27: "Download
// complete" sin progreso, sin escribir nada nuevo) y el módulo
// nunca reclama archivos viejos, así que la pista fallaba con
// "terminó sin dejar archivo en el staging" aunque el archivo
// estuviera ahí. Para que Deemix descargue siempre de cero, el
// archivo existente se aparta aquí antes del exec y se restaura si
// la descarga falla. El respaldo NUNCA se borra sin avisar: si la
// descarga tiene éxito se queda en su lugar y su ruta queda en el
// log. El staging es de Deemix y spo no lo limpia (DESIGN §2.8).
// Con versión en el título hay DOS nombres posibles (§3.4c, ver
// expectedDeezerFileNames): se apartan los dos si existen.
const BACKUP_DIR_NAME = ".spo-respaldo";

// [#VARIANTE-DEEMIX] Nombres de archivo que puede dejar Deemix para
// una pista (§3.4c). Deemix nombra con el título tal como lo reporta
// la API de Deezer — título base + title_version entre paréntesis —
// mientras spo calcula el nombre con el título de Spotify, donde la
// versión viene con " - " (verificado en el Debian 2026-12-27:
// spo "Las Manos Quietas - 85 Versión" vs Deemix "Las Manos
// Quietas (85 Versión)"). Sin la variante, el move-aside no se
// dispara para esas pistas y Deemix salta la descarga. Devuelve
// (a) estilo spo primero y (b) estilo Deemix después, sin
// duplicados. Sin versión, una sola variante: el comportamiento
// para pistas sin versión es idéntico al anterior.
export const expectedDeezerFileNames = (meta, candidate) => {
  const artist = sanitizeFileName(meta?.artist || "Unknown Artist");
  const spoTitle = sanitizeFileName(meta?.title || "Unknown Title");
  const names = [`${artist} - ${spoTitle}.mp3`];
  const add = (title) => {
    if (!title) return;
    const name = `${artist} - ${sanitizeFileName(title)}.mp3`;
    if (!names.includes(name)) names.push(name);
  };
  // (b1) Título tal como lo reporta Deezer (title + title_version,
  // ya compuesto en candidate.title): es el nombre exacto que usa
  // Deemix para el archivo.
  add(candidate?.title);
  // (b2) Título spo con versión " - X": base + " (X)". Cubre el
  // caso sin candidate.title (llamadas con { id } pelado) y
  // cualquier otra vía que no pase por searchCandidates.
  const dash = spoTitle.match(/^(.*?) - (.+)$/);
  if (dash && dash[1].trim()) add(`${dash[1].trim()} (${dash[2].trim()})`);
  return names;
};

const expandHome = (p) => {
  if (!p) return p;
  const str = String(p);
  if (str.startsWith("~/") || str === "~") return path.join(os.homedir(), str.slice(1));
  if (str.startsWith("~")) return path.join(os.homedir(), str.slice(1));
  return str;
};

// [#RESCATE-DEEZER] Registro durable del rescate (v1: con estos
// datos una corrida futura puede mejorar el rescate por YouTube).
// Best-effort: nunca tumba la descarga. El archivo vive en la
// carpeta de log del run (job en el servidor, logs/ en CLI).
export const appendDeezerRescueRecord = (logDir, record) => {
  try {
    const dir = logDir || "logs";
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "deezer-rescue.json");
    let entries = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Array.isArray(parsed)) entries = parsed;
    } catch {
      /* archivo nuevo o corrupto: se empieza de cero */
    }
    entries.push({ at: new Date().toISOString(), ...record });
    fs.writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  } catch {
    /* best-effort */
  }
};

// Estado del contenedor para capabilities (§3.8): `docker inspect`
// con timeout corto (~2 s) y caché de 30 s. Sin llamadas de red y
// sin tocar la ARL: solo dice si el contenedor corre, no si la
// sesión es válida. `cache` es inyectable para tests.
const _statusCache = new Map();
export const deezerStatus = async (container = "deemix", { cacheTtlMs = STATUS_CACHE_TTL_MS, cache = _statusCache } = {}) => {
  const name = String(container || "deemix");
  const now = Date.now();
  const cached = cache.get(name);
  if (cached && now - cached.at < cacheTtlMs) return cached.status;
  const checkedAt = new Date().toISOString();
  let status;
  try {
    const proc = new Process("docker", ["inspect", "-f", "{{.State.Running}}", name]);
    const { stdout } = await proc.run({ timeoutMs: 2000 });
    const running = String(stdout ?? "").trim() === "true";
    status = running
      ? { available: true, containerRunning: true, reasonCode: null, checkedAt }
      : { available: false, containerRunning: false, reasonCode: "DEEMIX_DOWN", checkedAt };
  } catch {
    status = { available: false, containerRunning: false, reasonCode: "DEEMIX_DOWN", checkedAt };
  }
  cache.set(name, { at: now, status });
  return status;
};

const defaultFetchJson = async (url, signal) => {
  const res = await fetch(url, {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)])
      : AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    headers: { "User-Agent": "spo (deezer rescue)" },
  });
  if (!res.ok) {
    const err = new Error(`Deezer HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  if (data?.error) throw new Error(`Deezer: ${data.error.message ?? "error"}`);
  return data;
};

export default class DeezerRescueDownloader {
  #config;
  #logger;
  #fetchJson;
  #pythonExecutable;
  #lastSearchAt = 0;
  #preflightDone = false;
  #preflightOk = false;
  #downloadsThisRun = 0;

  constructor({ config, logger, fetchJson = null, pythonExecutable = null } = {}) {
    this.#config = config;
    this.#logger = logger;
    this.#fetchJson = fetchJson ?? defaultFetchJson;
    this.#pythonExecutable = pythonExecutable;
    // [#ORQUESTADOR-PARALELO] Contrato SourceModule (DESIGN §2.8):
    // id y tier del módulo (1 = primario, compite con YouTube).
    this.id = "deezer";
    this.tier = 1;
  }

  // [#ORQUESTADOR-PARALELO] Guarda del contrato: apagado no se invoca.
  isEnabled() {
    return Boolean(this.#config.get("deezer_rescue.enabled", false));
  }

  musicDir() {
    return expandHome(this.#config.get("deezer_rescue.music_dir", "~/deemix/music"));
  }

  container() {
    return String(this.#config.get("deezer_rescue.container", "deemix") || "deemix");
  }

  #python() {
    if (this.#pythonExecutable) return this.#pythonExecutable;
    return "python3";
  }

  async #waitSearchSlot() {
    const now = Date.now();
    const wait = Math.max(0, SEARCH_MIN_INTERVAL_MS - (now - this.#lastSearchAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.#lastSearchAt = Date.now();
  }

  // Una query con backoff ×3 ante 429 (2000 * 2^attempt ms, como
  // DeezerDownloader). Devuelve { data } o lanza el error tipado
  // de búsqueda (DEEZER_RATE_LIMITED tras agotar, resto
  // DEEZER_SEARCH_FAILED en el llamador).
  async #fetchSearchPage(query, signal) {
    const limit = Number(this.#config.get("deezer_rescue.search_count", 5)) || 5;
    const url = `${DEEZER_API}/search?q=${encodeURIComponent(query)}&limit=${limit}`;
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.#waitSearchSlot();
        const data = await this.#fetchJson(url, signal);
        return data;
      } catch (err) {
        lastErr = err;
        const status = err?.status ?? null;
        const is429 = status === 429 || /429|Too Many Requests/i.test(String(err?.message ?? ""));
        if (is429 && attempt < 2) {
          const wait = 2000 * Math.pow(2, attempt);
          this.#logger.debug(`  ⏳ Deezer 429, esperando ${wait}ms`);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (is429) {
          throw new AppError(
            "Deezer: rate-limit (429) en la búsqueda tras backoff.",
            "DEEZER_RATE_LIMITED",
          );
        }
        throw err;
      }
    }
    throw lastErr ?? new AppError("Deezer: falló la búsqueda.", "DEEZER_SEARCH_FAILED");
  }

  // Puertas del rescate sobre un candidato ya juzgado aceptable por
  // judgeDeezerCandidate: duración ±2 s dura + ISRC. Devuelve el
  // motivo de rechazo o null si pasa.
  #rescueGate(candidate, meta) {
    if (meta.duration && candidate.duration) {
      const diff = Math.abs(candidate.duration - meta.duration);
      if (diff > 2) return `la duración difiere ${diff}s (>2 s)`;
    }
    if (meta.isrc && candidate.isrc && candidate.isrc !== meta.isrc) {
      return `ISRC distinto (${candidate.isrc} != ${meta.isrc}): otra grabación`;
    }
    return null;
  }

  // Busca candidatos en Deezer con la API pública (SIN ARL, SIN
  // descarga). Barato, siempre. Devuelve { candidates, unreadableMatches }:
  // aceptables ordenados (menor diff de duración, luego rank de
  // Deezer) + cuántos matches no legibles habrían calzado.
  // Lanza DEEZER_NO_MATCH / DEEZER_NOT_READABLE / DEEZER_RATE_LIMITED /
  // DEEZER_SEARCH_FAILED (§3.5). `meta` trae artist/title/duration/isrc.
  async searchCandidates(artist, title, meta = {}) {
    if (!this.isEnabled()) {
      throw new AppError("Rescate Deezer deshabilitado.", "DEEZER_RESCUE_DISABLED");
    }
    const track = {
      name: meta.title || title,
      artist: meta.artist || artist,
      artists: meta.artists ?? (meta.artist ? [meta.artist] : []),
      album_name: meta.album ?? null,
      duration: meta.duration ?? null,
      isrc: meta.isrc ?? null,
    };
    const queries = [
      `artist:"${artist}" track:"${title}"`,
      `${artist} ${title}`,
      `${title}`,
    ];
    const seen = new Set();
    const acceptable = [];
    let unreadableMatches = 0;
    let sawSearchError = false;
    for (const q of queries) {
      let data;
      try {
        data = await this.#fetchSearchPage(q);
      } catch (err) {
        if (err?.code === "DEEZER_RATE_LIMITED") throw err;
        sawSearchError = true;
        this.#logger.debug(`  ⚠️ Deezer: falló la query "${q}" (${String(err?.message ?? err).split("\n")[0]}). Probando siguiente.`);
        continue;
      }
      const items = data?.data ?? [];
      if (items.length === 0) continue;
      for (const item of items) {
        const candidate = deezerCandidateOf(item);
        if (!candidate.id || seen.has(candidate.id)) continue;
        seen.add(candidate.id);
        // Puerta readable ANTES de puntuar: un no legible no es un
        // mal candidato, es otra cosa (trampa 78102439).
        if (item?.readable !== true) {
          const judged = judgeDeezerCandidate(track, item);
          if (!judged.reason && !this.#rescueGate(candidate, track)) unreadableMatches++;
          continue;
        }
        const judged = judgeDeezerCandidate(track, item);
        if (judged.reason) continue;
        const gateReason = this.#rescueGate(candidate, track);
        if (gateReason) {
          this.#logger.debug(`  🔍 Deezer rechaza ${candidate.id} (${gateReason}).`);
          continue;
        }
        const { score } = scoreDeezerResult(item, artist, title, track.duration);
        const authority = track.isrc && candidate.isrc === track.isrc ? 3 : 2;
        acceptable.push({
          ...candidate,
          readable: true,
          link: item?.link ?? null,
          score,
          authority,
        });
      }
      // Primera query con aceptables: basta (espejo de searchTrack,
      // que vuelve con el primer aceptable). Las demás queries solo
      // se intentan si esta no trajo nada aceptable.
      if (acceptable.length > 0) break;
    }
    if (acceptable.length > 0) {
      acceptable.sort((a, b) => {
        const diffA = track.duration && a.duration ? Math.abs(a.duration - track.duration) : Number.POSITIVE_INFINITY;
        const diffB = track.duration && b.duration ? Math.abs(b.duration - track.duration) : Number.POSITIVE_INFINITY;
        return diffA - diffB;
      });
      return { candidates: acceptable, unreadableMatches };
    }
    if (unreadableMatches > 0) {
      throw new AppError(
        `Deezer: "${artist} - ${title}" está en Deezer pero no disponible para descargar (readable: false).`,
        "DEEZER_NOT_READABLE",
      );
    }
    if (sawSearchError) {
      throw new AppError(
        `Deezer: falló la búsqueda de "${artist} - ${title}".`,
        "DEEZER_SEARCH_FAILED",
      );
    }
    throw new AppError(
      `Sin coincidencias en Deezer para "${artist} - ${title}"`,
      "DEEZER_NO_MATCH",
    );
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule (DESIGN §2.8):
  // evaluar sin descargar. Devuelve el veredicto normalizado.
  // Los candidatos de searchCandidates ya pasaron readable + ±2 s
  // + ISRC + judgeDeezerCandidate: son suficientes por definición
  // (§2.4). La infraestructura fallida es outcome, no excepción.
  async search(meta = {}, { signal = null } = {}) {
    if (!this.isEnabled()) {
      throw new AppError("Rescate Deezer deshabilitado.", "DEEZER_RESCUE_DISABLED");
    }
    const artist = meta.artist || (meta.artists ?? [])[0] || "";
    const title = meta.title || "";
    const base = {
      source: "deezer",
      best: null,
      sufficient: false,
      acceptable: false,
      durationDiff: null,
      promisedBitrateKbps: 128,
      score: null,
      authority: null,
      nextAttemptAt: null,
      egressId: null,
      rejection: null,
    };
    let result;
    try {
      result = await this.searchCandidates(artist, title, meta);
    } catch (err) {
      const outcomeByCode = {
        DEEZER_RATE_LIMITED: "rate-limited",
        DEEMIX_DOWN: "down",
        DEEZER_AUTH: "auth",
        DEEZER_SEARCH_FAILED: "search-failed",
      };
      return {
        ...base,
        outcome: outcomeByCode[err?.code] ?? "evaluated",
        reasonCode: err?.code ?? "DEEZER_NO_MATCH",
      };
    }
    const best = result.candidates[0];
    const durationDiff =
      meta.duration && best.duration ? Math.abs(best.duration - meta.duration) : null;
    return {
      ...base,
      outcome: "evaluated",
      best,
      sufficient: true,
      acceptable: true,
      durationDiff,
      score: best.score ?? null,
      authority: best.authority ?? 2,
      reasonCode: null,
    };
  }

  // Preflight del contenedor (lazy, memoizado por instancia): antes
  // del primer downloadCandidate de la corrida. Exit != 0 o salida
  // != "true" → DEEMIX_DOWN. El módulo no intenta levantar el
  // contenedor solo: eso es decisión del operador.
  async #preflight() {
    if (this.#preflightDone) {
      if (!this.#preflightOk) {
        throw new AppError(
          `Deemix: el contenedor "${this.container()}" no corre.`,
          "DEEMIX_DOWN",
        );
      }
      return;
    }
    this.#preflightDone = true;
    try {
      const proc = new Process("docker", [
        "inspect",
        "-f",
        "{{.State.Running}}",
        this.container(),
      ]);
      const { stdout } = await proc.run({ timeoutMs: PREFLIGHT_TIMEOUT_MS });
      this.#preflightOk = String(stdout ?? "").trim() === "true";
    } catch {
      this.#preflightOk = false;
    }
    if (!this.#preflightOk) {
      throw new AppError(
        `Deemix: el contenedor "${this.container()}" no corre.`,
        "DEEMIX_DOWN",
      );
    }
  }

  // Clasifica un fallo de `docker exec deemix` (§3.5). El stderr se
  // sanitiza antes de loguearse o de viajar al reporte: la ARL no
  // debe aparecer jamás (cinturón y tirantes).
  #classifyDownloadError(err) {
    const text = sanitizeSecrets(`${err?.message ?? ""}\n${err?.stderr ?? ""}\n${err?.stdout ?? ""}`);
    const firstLine = text.split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
    if (err?.code === "PROCESS_TIMEOUT") {
      const timeout = new AppError(
        `Deemix: la descarga colgó más de ${this.#config.get("deezer_rescue.timeout_ms", 300000)} ms.`,
        "DEEZER_TIMEOUT",
      );
      return timeout;
    }
    if (AUTH_RE.test(text)) {
      const auth = new AppError(
        "Deezer: la sesión de Deemix caducó: vuelve a pegar la ARL en Deemix.",
        "DEEZER_AUTH",
      );
      auth.noRetry = true;
      return auth;
    }
    const failed = new AppError(
      `Deemix: falló la descarga${firstLine ? ` (${firstLine.slice(0, 120)})` : ""}.`,
      "DEEZER_DOWNLOAD_FAILED",
    );
    return failed;
  }

  // Instantánea de .mp3 con mtime en el staging, para la regla de
  // localización por mtime (§3.4).
  #snapshotMp3(dir) {
    const out = new Map();
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.mp3$/i.test(name)) continue;
        try {
          out.set(name, fs.statSync(path.join(dir, name)).mtimeMs);
        } catch {
          /* ignorar */
        }
      }
    } catch {
      /* carpeta ausente: sin instantánea */
    }
    return out;
  }

  // Localiza el archivo que dejó Deemix (§3.4): 1) cualquiera de
  // los nombres esperados (estilo spo o estilo Deemix, §3.4c), en
  // orden, 2) .mp3 más nuevo con mtime posterior al inicio. Un
  // archivo con mtime anterior al inicio nunca se reclama (es de
  // otra corrida).
  #locateFile(stagingDir, before, startMs, expectedNames) {
    for (const expectedName of expectedNames) {
      const expectedPath = path.join(stagingDir, expectedName);
      try {
        if (fs.existsSync(expectedPath)) {
          const mtime = fs.statSync(expectedPath).mtimeMs;
          // Nuevo si su mtime es posterior al inicio, o si ni siquiera
          // estaba en la instantánea previa (creado durante la descarga).
          if (mtime > startMs || !before.has(expectedName)) return expectedPath;
          // Si existe pero es viejo y ya estaba: no es nuestro; cae al fallback.
        }
      } catch {
        /* ignorar */
      }
    }
    let best = null;
    let bestTime = startMs;
    try {
      for (const name of fs.readdirSync(stagingDir)) {
        if (!/\.mp3$/i.test(name)) continue;
        if (expectedNames.includes(name)) continue;
        try {
          const mtime = fs.statSync(path.join(stagingDir, name)).mtimeMs;
          if (mtime > bestTime) {
            bestTime = mtime;
            best = path.join(stagingDir, name);
          }
        } catch {
          /* ignorar */
        }
      }
    } catch {
      /* ignorar */
    }
    return best;
  }

  // [#SALTO-DEEMIX] Ruta del respaldo para un archivo existente:
  // mismo nombre en `.spo-respaldo/`; si ya hay un respaldo con
  // ese nombre (de una corrida anterior), sufijo único con
  // timestamp para no pisarlo jamás.
  #backupPathFor(stagingDir, expectedName) {
    const dir = path.join(stagingDir, BACKUP_DIR_NAME);
    let candidate = path.join(dir, expectedName);
    if (!fs.existsSync(candidate)) return candidate;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let n = 0;
    while (fs.existsSync(candidate)) {
      n += 1;
      candidate = path.join(dir, `${expectedName}.${stamp}${n > 1 ? `-${n}` : ""}`);
    }
    return candidate;
  }

  // [#SALTO-DEEMIX] Aparta CADA variante existente con los nombres
  // esperados (§3.4c) ANTES de invocar a Deemix. Mismo filesystem
  // (rename atómico). Devuelve la lista de { backupPath,
  // expectedPath } o [] si no había archivo. Si un move falla, se
  // restauran best-effort los ya apartados y se falla fuerte: seguir
  // adelante reproduciría el salto de Deemix.
  #moveAsideExisting(stagingDir, expectedNames) {
    const backups = [];
    for (const expectedName of expectedNames) {
      const expectedPath = path.join(stagingDir, expectedName);
      if (!fs.existsSync(expectedPath)) continue;
      const dir = path.join(stagingDir, BACKUP_DIR_NAME);
      fs.mkdirSync(dir, { recursive: true });
      const backupPath = this.#backupPathFor(stagingDir, expectedName);
      try {
        fs.renameSync(expectedPath, backupPath);
      } catch (err) {
        for (const done of backups.reverse()) {
          try {
            fs.renameSync(done.backupPath, done.expectedPath);
          } catch {
            /* best-effort: el respaldo queda en su lugar */
          }
        }
        throw new AppError(
          `Deezer: no se pudo apartar el archivo existente ${expectedName} (${err?.message ?? err}).`,
          "DEEZER_DOWNLOAD_FAILED",
        );
      }
      this.#logger.info(`  ↩ Deezer: el archivo existente se aparta a ${backupPath} (Deemix lo saltaría)`);
      backups.push({ backupPath, expectedPath });
    }
    return backups;
  }

  // [#SALTO-DEEMIX] Restaura los respaldos tras una descarga
  // fallida. Si la corrida dejó un archivo nuevo en un nombre
  // esperado (p. ej. audio inválido), se elimina antes de restaurar;
  // cualquier otro archivo del staging no se toca. Best-effort:
  // nunca enmascara el error original de la descarga.
  #restoreBackup(backups, locatedFile) {
    if (!backups?.length) return;
    for (const { backupPath, expectedPath } of backups) {
      try {
        if (locatedFile && locatedFile === expectedPath && fs.existsSync(expectedPath)) {
          fs.rmSync(expectedPath, { force: true });
        }
        if (fs.existsSync(backupPath)) {
          fs.renameSync(backupPath, expectedPath);
          this.#logger.info(`  ↩ Deezer: descarga fallida, se restauró el respaldo a ${expectedPath}`);
        }
      } catch (err) {
        this.#logger.warn(`  ⚠️ Deezer: no se pudo restaurar el respaldo ${backupPath} (${err?.message ?? err})`);
      }
    }
  }

  // Descarga UN candidato (gasta ARL: solo lo llama el ganador).
  // Escribe solo en staging (music_dir de Deemix), nunca en destino.
  // Lanza DEEMIX_DOWN / DEEZER_AUTH / DEEZER_DOWNLOAD_FAILED /
  // DEEZER_BAD_AUDIO / DEEZER_TIMEOUT (§3.5). El staging es de
  // Deemix: si la verificación falla, el archivo se queda ahí (no se
  // borra) y simplemente no se copia a destino.
  async downloadCandidate(candidate, stagingDir, meta, { signal = null } = {}) {
    if (!this.isEnabled()) {
      throw new AppError("Rescate Deezer deshabilitado.", "DEEZER_RESCUE_DISABLED");
    }
    const maxPerRun = Number(this.#config.get("deezer_rescue.max_downloads_per_run", 100)) || 0;
    if (maxPerRun > 0 && this.#downloadsThisRun >= maxPerRun) {
      const budget = new AppError(
        `Deezer: tope de ${maxPerRun} descargas Deemix por corrida alcanzado (guarda de ARL).`,
        "DEEZER_BUDGET_EXCEEDED",
      );
      budget.noRetry = true;
      throw budget;
    }
    await this.#preflight();
    const url = `https://www.deezer.com/track/${candidate.id}`;
    const timeoutMs = Number(this.#config.get("deezer_rescue.timeout_ms", 300000)) || 300000;
    const expectedNames = expectedDeezerFileNames(meta, candidate);
    // [#SALTO-DEEMIX] Apartar los existentes ANTES de la instantánea
    // y del exec: si Deemix los ve, salta la descarga y el módulo
    // falla sin archivo nuevo. Sin archivo existente, no-op.
    const backups = this.#moveAsideExisting(stagingDir, expectedNames);
    const before = this.#snapshotMp3(stagingDir);
    const startMs = Date.now();
    const args = ["exec", this.container(), "deemix", url];
    this.#logger.debug(`  ⬇ Deezer (Deemix): docker ${args.join(" ")}`);
    const proc = new Process("docker", args);
    // Cualquier fallo a partir de aquí restaura el respaldo (si lo
    // hubo) y re-lanza el error original, sin enmascararlo.
    let locatedFile = null;
    try {
      try {
        await proc.run({ timeoutMs, signal });
      } catch (err) {
        throw this.#classifyDownloadError(err);
      }
      this.#downloadsThisRun += 1;
      const file = this.#locateFile(stagingDir, before, startMs, expectedNames);
      if (!file) {
        throw new AppError(
          "Deemix: terminó sin dejar archivo en el staging.",
          "DEEZER_DOWNLOAD_FAILED",
        );
      }
      locatedFile = file;
      const check = verifyDownloadedAudio(file, {
        expectedDuration: meta.duration ?? null,
        expectedFormat: "mp3",
      });
      if (!check.ok) {
        throw new AppError(
          `Deezer: audio inválido (${check.reason}).`,
          "DEEZER_BAD_AUDIO",
        );
      }
      const minBitrateKbps =
        Number(this.#config.get("deezer_rescue.min_bitrate_kbps", 128)) || 128;
      if (check.bitrateKbps !== null && check.bitrateKbps < minBitrateKbps) {
        throw new AppError(
          `Deezer: bitrate ${check.bitrateKbps} kbps < ${minBitrateKbps} kbps.`,
          "DEEZER_BAD_AUDIO",
        );
      }
      return {
        file,
        bitrateKbps: check.bitrateKbps ?? null,
        duration: check.duration ?? null,
        candidate,
      };
    } catch (err) {
      this.#restoreBackup(backups, locatedFile);
      throw err;
    }
  }

  // Confirmar al ganador: copiar a destino con el nombre canónico
  // + retag best-effort. Copia, no movimiento: el staging sigue
  // intacto (es la biblioteca de Deemix de Toon).
  async commit(stagedFile, destination, meta = {}) {
    const safeArtist = sanitizeFileName(meta.artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(meta.title || "Unknown Title");
    const file = path.join(destination, `${safeArtist} - ${safeTitle}.mp3`);
    fs.mkdirSync(destination, { recursive: true });
    fs.copyFileSync(stagedFile, file);
    try {
      retagAudioFile(file, meta, this.#logger, this.#python());
    } catch {
      /* best-effort: quedan los tags de Deezer */
    }
    return { file };
  }

  /**
   * Busca + descarga + confirma. Mismo contrato que
   * SoundCloud.searchAndDownload: LANZA en fallo; el caller
   * (orquestador) captura la excepción. Devuelve { file, success,
   * skipped, source: "deezer", authority, candidate, bitrateKbps,
   * duration, score }.
   */
  async searchAndDownload(artist, title, destination, opts = {}) {
    if (!this.isEnabled()) {
      throw new AppError("Rescate Deezer deshabilitado.", "DEEZER_RESCUE_DISABLED");
    }
    const safeArtist = sanitizeFileName(artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(title || "Unknown Title");
    const expectedFilePath = path.join(destination, `${safeArtist} - ${safeTitle}.mp3`);
    if (fs.existsSync(expectedFilePath) && !opts.overwrite) {
      this.#logger.info(`  ⏭ Deezer: ya existe ${safeArtist} - ${safeTitle}.mp3`);
      return { file: expectedFilePath, success: true, skipped: true, source: "deezer" };
    }
    const meta = {
      artist,
      artists: [artist],
      title,
      duration: opts.duration ?? null,
      album: opts.album ?? null,
      isrc: opts.isrc ?? null,
    };
    const { candidates } = await this.searchCandidates(artist, title, meta);
    const maxAttempts =
      Number(this.#config.get("deezer_rescue.max_download_attempts", 2)) || 2;
    const stagingDir = this.musicDir();
    let lastError = null;
    for (const candidate of candidates.slice(0, maxAttempts)) {
      try {
        const downloaded = await this.downloadCandidate(candidate, stagingDir, meta);
        const { file } = await this.commit(downloaded.file, destination, meta);
        this.#logger.info(`  ✔ Deezer guardó: ${path.basename(file)}`);
        return {
          file,
          success: true,
          skipped: false,
          source: "deezer",
          authority: candidate.authority ?? 2,
          candidate,
          bitrateKbps: downloaded.bitrateKbps ?? null,
          duration: downloaded.duration ?? null,
          score: candidate.score ?? null,
        };
      } catch (err) {
        // DEEMIX_DOWN / DEEZER_AUTH / RATE_LIMITED / BUDGET: parar
        // Deezer en la corrida, no probar otro candidato.
        if (err?.noRetry === true) throw err;
        if (["DEEMIX_DOWN", "DEEZER_AUTH", "DEEZER_RATE_LIMITED", "DEEZER_BUDGET_EXCEEDED"].includes(err?.code)) {
          throw err;
        }
        lastError = err;
      }
    }
    throw (
      lastError ??
      new AppError(`Deezer: no se pudo descargar "${artist} - ${title}".`, "DEEZER_DOWNLOAD_FAILED")
    );
  }
}
