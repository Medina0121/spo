// src/soundcloud/SoundcloudDownloader.js
//
// [#RESCATE-SOUNDCLOUD] Segunda fuente de audio tras YouTube.
// Espejo de src/deezer/DeezerDownloader.js: mismo contrato
// searchAndDownload(artist, title, destination, opts) y mismos
// errores tipados con AppError.
//
// Por qué SoundCloud y por qué así:
// - YouTube está en bot-check (oleada desde el 2026-12-19) en las
//   dos salidas del servidor (directa y WARP) y el PO token ni se
//   pide con el cliente default. SoundCloud no necesita login,
//   cookies, PO token ni proxy: yt-dlp acuña su propio client_id
//   y los tracks públicos se descargan (verificado 2026-12-27:
//   Animals completo, 5:04, ~129 kbps, formato hls_aac_160k).
// - Secuencial y solo para pistas que YouTube dejó pendientes
//   (fase soundcloudRescuePhase en el orchestrator): no corre en
//   paralelo con YouTube para no gastar la salida ni dejar que la
//   ruta peor gane a la buena.
// - El scoring y la verificación se REUTILIZAN de YtDlpFallback
//   (scoreCandidate / candidateRejectionReason /
//   selectBestCandidate / verifyDownloadedAudio / retagAudioFile):
//   misma exigencia de versión exacta, anti-mix y calidad.
//   Solo cambian dos cosas, acotadas: la autoridad se mide por el
//   nombre de usuario de SoundCloud (no hay canales de YouTube) y
//   el título se normaliza antes de puntuar ("(Original Mix)" es
//   la versión original, no un mix; "OUT NOW!" es marketing).
// - DRM: un candidato con DRM se salta y se prueba el siguiente;
//   si todos son DRM, la pista queda pendiente con el motivo
//   tipado SOUNDCLOUD_DRM, sin tumbar el job ni entrar en
//   waiting_window (verificado 2026-12-27: Las Manos Quietas
//   85 Versión es DRM en SoundCloud).
// - Apagado por defecto (soundcloud.enabled=false). Sin cuentas,
//   sin credenciales, gratis.
import fs from "node:fs";
import path from "node:path";
import AppError from "../errors/AppError.js";
import { sanitizeFileName, renameWithRetry } from "../utils/files.js";
import { resolvePythonExecutable } from "../utils/python.js";
import Process from "../utils/Process.js";
import {
  buildSearchArgs,
  buildYtDlpCommand,
  compareRankedCandidates,
  candidateRejectionReason,
  ipv4Args,
  isSufficientSearchCandidate,
  retagAudioFile,
  scoreCandidate,
  selectBestCandidate,
  splitArtistNames,
  verifyDownloadedAudio,
} from "../spotify/YtDlpFallback.js";

// [#RESCATE-SOUNDCLOUD] Límite de búsqueda: 1 req/s, como Deezer.
// SoundCloud limita por IP (429) y sin control las búsquedas en
// serie de una playlist grande lo disparan.
const SEARCH_MIN_INTERVAL_MS = 1000;
// Búsqueda de candidatos: 2 min de sobra (scsearch responde en
// segundos; sin techo un cuelgue de red pararía la fase).
const SEARCH_TIMEOUT_MS = 120_000;
// Descarga de un track: el default de Process (10 min).
const DOWNLOAD_TIMEOUT_MS = 600_000;

// Sufijos conocidos de cuentas oficiales en SoundCloud
// ("martingarrix" / "martingarrixmusic" son del artista;
// "carlosperez53173" es otro usuario con sufijo numérico).
const OFFICIAL_SUFFIXES = new Set([
  "official",
  "oficial",
  "music",
  "musica",
  "tv",
  "records",
  "label",
  "hq",
]);

const squash = (s) =>
  String(s ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");

// [#RESCATE-SOUNDCLOUD] Título de SoundCloud normalizado para
// puntuar. Dos casos reales (2026-12-27):
// - "Martin Garrix - Animals (Original Mix) OUT NOW!": "(Original
//   Mix)" es la versión original del track, no un mix/compilación;
//   sin quitarlo, isMixCandidate lo veta y extraTitleWords rechaza
//   por "original/mix/out/now".
// - "OUT NOW!" es marketing de lanzamiento, no parte del título.
// Solo se tocan los sufijos finales; el resto del título queda
// intacto para que el scoring anti-mix siga juzgando el original.
export const normalizeSoundcloudTitle = (title) => {
  let t = String(title ?? "");
  t = t.replace(/\s+out\s+now\s*!?\s*$/i, "");
  t = t.replace(/\s*[([].*original\s+mix\s*[)\]]\s*$/i, "");
  return t.trim();
};

// [#RESCATE-SOUNDCLOUD] Autoridad del uploader de SoundCloud (0-3),
// espejo de uploaderAuthority de YouTube pero sobre el nombre de
// usuario (no hay canales Topic/Vevo aquí):
//   3 = usuario del artista ("martingarrix", "carlosperezofficial")
//   1 = el nombre del artista aparece en el usuario
//   0 = tercero sin relación, o sufijo solo numérico
//       ("carlosperez53173": otro usuario, no el artista).
export const soundcloudAuthority = (candidate, meta) => {
  const user = squash(candidate?.uploader ?? candidate?.channel_id ?? "");
  if (!user) return 0;
  const artists = (splitArtistNames(meta) || []).map(squash).filter(Boolean);
  if (artists.length === 0) return 0;
  for (const artist of artists) {
    if (user === artist) return 3;
    if (user.startsWith(artist)) {
      const rest = user.slice(artist.length);
      if (OFFICIAL_SUFFIXES.has(rest)) return 3;
      if (/^\d+$/.test(rest)) continue;
      return 1;
    }
    if (user.includes(artist)) return 1;
  }
  return 0;
};

// [#RESCATE-SOUNDCLOUD] Parsea la salida de `yt-dlp --print` con el
// template de buildSearchArgs (source soundcloud): los mismos 9
// campos que YouTube + webpage_url como décimo (la URL canónica
// del track; %(id)s no es fiable como URL).
export const parseSearchOutput = (stdout) => {
  const candidates = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("|||")) continue;
    const parts = trimmed.split("|||");
    if (parts.length < 4) continue;
    const [id, title, duration, uploader, abr, acodec, album, artist, channelId, url] =
      parts;
    candidates.push({
      id: id?.trim() || "",
      title: title?.trim() || "",
      duration: duration === "NA" ? null : parseFloat(duration) || null,
      uploader: uploader?.trim() === "NA" ? "" : uploader?.trim() || "",
      abr: abr === undefined || abr === "NA" ? null : parseFloat(abr) || null,
      acodec: acodec && acodec !== "NA" ? acodec.trim() : null,
      album: album && album.trim() !== "NA" ? album.trim() : null,
      artist: artist && artist.trim() !== "NA" ? artist.trim() : null,
      channel_id:
        channelId && channelId.trim() !== "NA" ? channelId.trim() : null,
      url: url && url.trim() !== "NA" ? url.trim() : null,
    });
  }
  return candidates;
};

// [#RESCATE-SOUNDCLOUD] Registro durable del rescate (v1.1: con
// estos datos una corrida futura puede mejorar el rescate por
// YouTube). Best-effort: nunca tumba la descarga. El archivo vive
// en la carpeta de log del run (job en el servidor, logs/ en CLI).
export const appendSoundcloudRescueRecord = (logDir, record) => {
  try {
    const dir = logDir || "logs";
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "soundcloud-rescue.json");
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

const isDrmText = (text) => /DRM protected/i.test(String(text ?? ""));
const isRateLimitText = (text) =>
  /\b429\b|Too Many Requests/i.test(String(text ?? ""));

export default class SoundcloudDownloader {
  #config;
  #logger;
  #ytDlpExecutable;
  #pythonExecutable;
  #lastSearchAt = 0;

  constructor({ config, logger, ytDlpExecutable = "", pythonExecutable = null } = {}) {
    this.#config = config;
    this.#logger = logger;
    this.#ytDlpExecutable =
      ytDlpExecutable || config?.get?.("spotify.yt_dlp_executable", "") || "";
    this.#pythonExecutable = pythonExecutable;
    // [#ORQUESTADOR-PARALELO] Contrato SourceModule (DESIGN §2.8):
    // id y tier del módulo (2 = segundo nivel, solo tras fallar los
    // primarios con primaryFailures >= umbral).
    this.id = "soundcloud";
    this.tier = 2;
  }

  // [#ORQUESTADOR-PARALELO] Guarda del contrato: apagado no se invoca.
  isEnabled() {
    return Boolean(this.#config.get("soundcloud.enabled", false));
  }

  #python() {
    this.#pythonExecutable ??= resolvePythonExecutable(null, {
      logger: this.#logger,
    });
    return this.#pythonExecutable;
  }

  #command(args) {
    return buildYtDlpCommand({
      pythonExecutable: this.#ytDlpExecutable
        ? this.#pythonExecutable
        : this.#python(),
      ytDlpExecutable: this.#ytDlpExecutable,
      args,
    });
  }

  async #waitSearchSlot() {
    const now = Date.now();
    const wait = Math.max(0, SEARCH_MIN_INTERVAL_MS - (now - this.#lastSearchAt));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.#lastSearchAt = Date.now();
  }

  // Busca candidatos en SoundCloud con scsearchN (sin cookies, sin
  // PO token, sin proxy: yt-dlp acuña su propio client_id).
  async searchCandidates(artist, title, meta) {
    const count = Number(this.#config.get("soundcloud.search_count", 5)) || 5;
    const query = `${artist} - ${title}`;
    await this.#waitSearchSlot();
    const args = buildSearchArgs(query, count, {
      source: "soundcloud",
      forceIpv4: this.#config.get("spotify.force_ipv4", true),
    });
    const { command, args: cmdArgs } = this.#command(args);
    const proc = new Process(command, cmdArgs);
    let stdout;
    try {
      ({ stdout } = await proc.run({ timeoutMs: SEARCH_TIMEOUT_MS }));
    } catch (err) {
      const text = `${err.message}\n${err.stderr ?? ""}`;
      if (isRateLimitText(text)) {
        throw new AppError(
          "SoundCloud: rate-limit (429) en la búsqueda.",
          "SOUNDCLOUD_RATE_LIMITED",
        );
      }
      throw new AppError(
        `SoundCloud: falló la búsqueda (${String(err.message).split("\n")[0]}).`,
        "SOUNDCLOUD_SEARCH_FAILED",
      );
    }
    return parseSearchOutput(stdout);
  }

  // Puntúa con el scoring de YouTube (título normalizado +
  // autoridad SoundCloud) y elige el mejor aceptable.
  #selectBest(candidates, meta) {
    const scored = candidates.map((c) => {
      const normalized = { ...c, title: normalizeSoundcloudTitle(c.title) };
      return {
        candidate: normalized,
        rawTitle: c.title,
        score: scoreCandidate(normalized, meta, soundcloudAuthority),
      };
    });
    const best = selectBestCandidate(scored, meta, soundcloudAuthority);
    const acceptable = scored
      .filter(
        ({ candidate, score }) =>
          candidateRejectionReason(candidate, meta, score, soundcloudAuthority) ===
          null,
      )
      .sort((a, b) =>
        compareRankedCandidates(a, b, meta, soundcloudAuthority),
      );
    return { scored, best, acceptable };
  }

  // Descarga un candidato a destino con el nombre canónico
  // "Artista - Título.mp3" (misma convención que Deezer). Args
  // exactos verificados 2026-12-27: -x --audio-format mp3.
  async #downloadCandidate(candidate, destination, meta) {
    const url =
      candidate.url || `https://soundcloud.com/${candidate.id}`;
    const safeArtist = sanitizeFileName(meta.artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(meta.title || "Unknown Title");
    const outPath = path.join(destination, `${safeArtist} - ${safeTitle}.mp3`);
    const args = [
      ...ipv4Args(this.#config.get("spotify.force_ipv4", true)),
      "-x",
      "--audio-format",
      "mp3",
      "--no-playlist",
      "--no-warnings",
      "-o",
      path.join(destination, `${safeArtist} - ${safeTitle}.%(ext)s`),
      url,
    ];
    const { command, args: cmdArgs } = this.#command(args);
    this.#logger.debug(`  ⬇ SoundCloud: ${url}`);
    const proc = new Process(command, cmdArgs);
    try {
      await proc.run({ timeoutMs: DOWNLOAD_TIMEOUT_MS });
    } catch (err) {
      const text = `${err.message}\n${err.stderr ?? ""}\n${err.stdout ?? ""}`;
      if (isDrmText(text)) {
        const drm = new AppError(
          `SoundCloud: pista con DRM, sin audio descargable (${candidate.id}).`,
          "SOUNDCLOUD_DRM",
        );
        drm.noRetry = true;
        throw drm;
      }
      if (isRateLimitText(text)) {
        throw new AppError(
          "SoundCloud: rate-limit (429) en la descarga.",
          "SOUNDCLOUD_RATE_LIMITED",
        );
      }
      throw new AppError(
        `SoundCloud: falló la descarga (${String(err.message).split("\n")[0]}).`,
        "SOUNDCLOUD_DOWNLOAD_FAILED",
      );
    }
    if (!fs.existsSync(outPath)) {
      throw new AppError(
        "SoundCloud: yt-dlp terminó sin dejar archivo.",
        "SOUNDCLOUD_DOWNLOAD_FAILED",
      );
    }
    return outPath;
  }

  // [#RESCATE-SOUNDCLOUD] Verifica el audio descargado con la misma
  // vara que YouTube: formato mp3, duración coherente (±15 s) y
  // bitrate >= 96 kbps (verifyDownloadedAudio) + el piso de config
  // (min_bitrate_kbps, default 128). Si no pasa, se borra y se
  // prueba el siguiente candidato aceptable.
  #verify(file, meta, minBitrateKbps) {
    const check = verifyDownloadedAudio(file, {
      expectedDuration: meta.duration ?? null,
      expectedFormat: "mp3",
    });
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
    if (
      check.bitrateKbps !== null &&
      check.bitrateKbps < minBitrateKbps
    ) {
      return {
        ok: false,
        reason: `bitrate ${check.bitrateKbps} kbps < ${minBitrateKbps} kbps`,
      };
    }
    return { ok: true, ...check };
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule (DESIGN §2.8):
  // evaluar sin descargar. Devuelve el veredicto normalizado
  // {source, outcome, best, sufficient, acceptable, durationDiff,
  // promisedBitrateKbps, score, authority, nextAttemptAt, egressId,
  // reasonCode, rejection}. `meta` trae artist/title/duration.
  // Nunca lanza por "sin match" (outcome "evaluated" con best null);
  // la infraestructura fallida es outcome ("rate-limited" /
  // "search-failed"), no excepción. Lanza SOUNDCLOUD_DISABLED si
  // está apagado (el orquestador no lo invoca entonces).
  async search(meta = {}, { signal = null } = {}) {
    if (!this.isEnabled()) {
      throw new AppError("SoundCloud deshabilitado.", "SOUNDCLOUD_DISABLED");
    }
    const artist = meta.artist || (meta.artists ?? [])[0] || "";
    const title = meta.title || "";
    const base = {
      source: "soundcloud",
      best: null,
      sufficient: false,
      acceptable: false,
      durationDiff: null,
      promisedBitrateKbps: 129,
      score: null,
      authority: null,
      nextAttemptAt: null,
      egressId: null,
      rejection: null,
    };
    let candidates;
    try {
      candidates = await this.searchCandidates(artist, title, meta);
    } catch (err) {
      if (err?.code === "SOUNDCLOUD_RATE_LIMITED") {
        return { ...base, outcome: "rate-limited", reasonCode: "SOUNDCLOUD_RATE_LIMITED" };
      }
      return { ...base, outcome: "search-failed", reasonCode: "SOUNDCLOUD_SEARCH_FAILED" };
    }
    if (!candidates || candidates.length === 0) {
      return { ...base, outcome: "evaluated", reasonCode: "SOUNDCLOUD_NO_MATCH" };
    }
    const { scored, best, acceptable } = this.#selectBest(candidates, meta);
    if (!best || acceptable.length === 0) {
      const top = [...scored].sort((a, b) => b.score - a.score)[0];
      const rejection = top
        ? candidateRejectionReason(top.candidate, meta, top.score, soundcloudAuthority)
        : "sin candidato";
      return { ...base, outcome: "evaluated", reasonCode: "SOUNDCLOUD_NO_MATCH", rejection };
    }
    const durationDiff =
      meta.duration && best.candidate.duration
        ? Math.abs(best.candidate.duration - meta.duration)
        : null;
    return {
      ...base,
      outcome: "evaluated",
      best: best.candidate,
      sufficient: isSufficientSearchCandidate(best, meta),
      acceptable: true,
      durationDiff,
      score: Math.round(best.score),
      authority: best.authority ?? soundcloudAuthority(best.candidate, meta),
      reasonCode: null,
    };
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule: descargar UN
  // candidato ya evaluado a su temporal propio. Nunca escribe en
  // destino. Verifica con la misma vara que YouTube (mp3, duración
  // ±15 s, piso de config) y re-etiqueta best-effort. DRM por
  // candidato (SOUNDCLOUD_DRM, noRetry): el llamador prueba el
  // siguiente. Audio inválido: se borra y lanza SOUNDCLOUD_BAD_AUDIO.
  async downloadCandidate(candidate, stagingDir, meta, { signal = null } = {}) {
    const file = await this.#downloadCandidate(candidate, stagingDir, meta);
    const minBitrateKbps =
      Number(this.#config.get("soundcloud.min_bitrate_kbps", 128)) || 128;
    const check = this.#verify(file, meta, minBitrateKbps);
    if (!check.ok) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* ignorar */
      }
      throw new AppError(
        `SoundCloud: audio inválido (${check.reason}).`,
        "SOUNDCLOUD_BAD_AUDIO",
      );
    }
    // Re-etiqueta con los metadatos de Spotify (misma vía que
    // YouTube). Best-effort: si mutagen falta, se queda con los
    // tags de SoundCloud y no se tumba el rescate.
    try {
      retagAudioFile(file, meta, this.#logger, this.#python());
    } catch {
      /* ignorar */
    }
    this.#logger.info(`  ✔ SoundCloud guardó: ${path.basename(file)}`);
    return {
      file,
      success: true,
      source: "soundcloud",
      authority: soundcloudAuthority(candidate, meta),
      candidate,
      bitrateKbps: check.bitrateKbps ?? null,
      duration: check.duration ?? null,
      score: Math.round(
        scoreCandidate(
          { ...candidate, title: normalizeSoundcloudTitle(candidate.title) },
          meta,
          soundcloudAuthority,
        ),
      ),
    };
  }

  // [#ORQUESTADOR-PARALELO] Contrato SourceModule: confirmar al
  // ganador moviendo el temporal a destino con el nombre canónico
  // ("Artista - Título.mp3", el que #downloadCandidate ya le puso).
  // El re-etiquetado ya ocurrió en downloadCandidate. Devuelve {file}.
  async commit(stagingFile, destination, meta = {}) {
    const file = path.join(destination, path.basename(stagingFile));
    fs.mkdirSync(destination, { recursive: true });
    if (path.resolve(stagingFile) !== path.resolve(file)) {
      await renameWithRetry(stagingFile, file);
    }
    return { file };
  }

  /**
   * Busca + descarga. Espejo de DeezerDownloader.searchAndDownload:
   * LANZA en fallo; el caller (orchestrator) captura la excepción.
   * Devuelve { file, success, source: "soundcloud", authority,
   * candidate, bitrateKbps, duration, score }.
   */
  async searchAndDownload(artist, title, destination, opts = {}) {
    if (!this.#config.get("soundcloud.enabled", false)) {
      throw new AppError("SoundCloud deshabilitado.", "SOUNDCLOUD_DISABLED");
    }
    const safeArtist = sanitizeFileName(artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(title || "Unknown Title");
    const expectedFilePath = path.join(
      destination,
      `${safeArtist} - ${safeTitle}.mp3`,
    );
    if (fs.existsSync(expectedFilePath) && !opts.overwrite) {
      this.#logger.info(
        `  ⏭ SoundCloud: ya existe ${safeArtist} - ${safeTitle}.mp3`,
      );
      return {
        file: expectedFilePath,
        success: true,
        skipped: true,
        source: "soundcloud",
      };
    }

    const meta = {
      artist,
      artists: [artist],
      title,
      duration: opts.duration ?? null,
      album: opts.album ?? null,
    };
    const candidates = await this.searchCandidates(artist, title, meta);
    if (candidates.length === 0) {
      throw new AppError(
        `Sin coincidencias en SoundCloud para "${artist} - ${title}"`,
        "SOUNDCLOUD_NO_MATCH",
      );
    }
    const { scored, best, acceptable } = this.#selectBest(candidates, meta);
    if (!best || acceptable.length === 0) {
      const top = [...scored].sort((a, b) => b.score - a.score)[0];
      const reason = top
        ? candidateRejectionReason(
            top.candidate,
            meta,
            top.score,
            soundcloudAuthority,
          )
        : "sin candidato";
      throw new AppError(
        `Sin coincidencias en SoundCloud para "${artist} - ${title}" (${reason ?? "score insuficiente"}).`,
        "SOUNDCLOUD_NO_MATCH",
      );
    }
    for (const entry of scored.slice(0, 3)) {
      this.#logger.debug(
        `  🔍 SoundCloud candidato [${Math.round(entry.score)}]: "${entry.candidate.uploader}" - "${entry.rawTitle}" (id=${entry.candidate.id})`,
      );
    }
    this.#logger.debug(
      `  🔍 SoundCloud: "${best.candidate.uploader}" - "${best.candidate.title}" (id=${best.candidate.id}, score ${Math.round(best.score)}, autoridad ${best.authority})`,
    );

    const maxAttempts =
      Number(this.#config.get("soundcloud.max_download_attempts", 2)) || 2;
    let lastError = null;
    for (const entry of acceptable.slice(0, maxAttempts)) {
      const candidate = entry.candidate;
      try {
        // [#ORQUESTADOR-PARALELO] El split downloadCandidate +
        // commit: aquí staging y destino coinciden, así que commit
        // es no-op; el camino viejo no cambia.
        const result = await this.downloadCandidate(candidate, destination, meta);
        const { file } = await this.commit(result.file, destination, meta);
        return {
          ...result,
          file,
          skipped: false,
          score: Math.round(entry.score),
        };
      } catch (err) {
        // DRM: se salta este candidato y se prueba el siguiente.
        // Rate-limit: no tiene sentido probar otro candidato ahora.
        if (err?.code === "SOUNDCLOUD_RATE_LIMITED") throw err;
        if (err?.code === "SOUNDCLOUD_DRM") {
          this.#logger.debug(
            `  ⚠️ SoundCloud DRM en "${candidate.title}" (${candidate.id}): se prueba el siguiente candidato.`,
          );
        }
        lastError = err;
      }
    }
    throw (
      lastError ??
      new AppError(
        `SoundCloud: no se pudo descargar "${artist} - ${title}".`,
        "SOUNDCLOUD_DOWNLOAD_FAILED",
      )
    );
  }
}
