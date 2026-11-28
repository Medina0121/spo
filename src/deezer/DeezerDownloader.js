// src/deezer/DeezerDownloader.js
import fs from "node:fs";
import path from "node:path";
import fetch from "node-fetch";
import {
  createSession,
  getTrackInfo,
  downloadTrackBuffer,
  addTrackTags,
  decryptDownload,
} from "gerdur-core";
import AppError from "../errors/AppError.js";
// [#11] sanitizador centralizado
import { sanitizeFileName } from "../utils/files.js";
// [#FASE5-M16] Sanitizador de secretos en strings (ARL en errores externos).
import { sanitizeSecrets } from "../logger.js";
// [#FIX-DEEZER-SCORE] Scoring de resultados y tope de calidad gratuita.
import {
  scoreDeezerResult,
  isAcceptableDeezerResult,
  effectiveQuality,
  extensionForQuality,
} from "./scoring.js";

const QUALITY_MAP = {
  1: "MP3_128",
  3: "MP3_320",
  9: "FLAC",
};

// [#10] Rate limiter mínimo para no reventar la API pública de Deezer.
// Deezer bloquea agresivamente por IP (~50 req/5s) y sin control las
// búsquedas concurrentes devolvían [] silenciosamente.
class RateLimiter {
  #lastCall = 0;
  #minIntervalMs;
  constructor(minIntervalMs) {
    this.#minIntervalMs = minIntervalMs;
  }
  async wait() {
    const now = Date.now();
    const wait = Math.max(0, this.#minIntervalMs - (now - this.#lastCall));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.#lastCall = Date.now();
  }
}

export default class DeezerDownloader {
  #config;
  #logger;
  #session = null;
  // [#10] 1 req/seg es conservador y seguro para la API pública.
  #searchLimiter = new RateLimiter(1000);

  constructor({ config, logger }) {
    this.#config = config;
    this.#logger = logger;
  }

  async #ensureSession() {
    if (this.#session) return this.#session;

    const arl = this.#config.get("deezer.arl");
    if (!arl) {
      throw new AppError(
        "Falta la cookie ARL de Deezer (config.json → deezer.arl o env CLAVE_ARL).",
        "DEEZER_ARL_MISSING",
      );
    }

    try {
      this.#session = await createSession(arl);
      this.#logger.info("  🎧 Sesión de Deezer inicializada.");
      return this.#session;
    } catch (err) {
      // [#FASE5-M16] El mensaje de gerdur-core puede traer el ARL: se
      // sanitiza antes de interpolarlo (el AppError viaja al log y al
      // reporte parcial; pino `redact` no cubre strings).
      throw new AppError(
        `No se pudo crear la sesión de Deezer: ${sanitizeSecrets(err.message)}`,
        "DEEZER_INIT_FAILED",
      );
    }
  }

  // [#2] Wrapper de sesión que renueva el ARL si detecta un 401/403.
  // Antes la sesión se cacheaba para siempre: si expiraba a mitad de
  // un batch grande, todas las pistas posteriores fallaban.
  async #withSession(fn) {
    try {
      return await fn(await this.#ensureSession());
    } catch (err) {
      const msg = String(err?.message || "");
      if (
        !err.noRetry &&
        /401|403|unauthorized|session|token|invalid/i.test(msg)
      ) {
        this.#logger.warn("  🔄 Sesión Deezer inválida, renovando…");
        this.#session = null;
        return fn(await this.#ensureSession());
      }
      throw err;
    }
  }

  /**
   * Busca una pista en Deezer por artista + título usando la API pública.
   *
   * [#FIX-DEEZER-SCORE] Antes devolvía results[0] SIN verificar nada:
   * con títulos comunes descargaba la pista equivocada y el upgrade
   * sobrescribía el archivo correcto. Ahora se puntúan los 5
   * resultados (artista + título + duración) y solo se acepta el mejor
   * si pasa el umbral. Si ninguno pasa, devuelve null: mejor no
   * mejorar que mejorar con la pista equivocada.
   */
  async searchTrack(artist, title, duration = null) {
    const queries = [
      `artist:"${artist}" track:"${title}"`,
      `${artist} ${title}`,
      title,
    ];

    for (const q of queries) {
      // [#10] Hasta 3 intentos con backoff exponencial ante 429.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.#searchLimiter.wait();
          const url = `https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=5`;
          const res = await fetch(url, {
            headers: { "User-Agent": "SpotifyDL-Enhancer/1.0" },
          });

          if (res.status === 429) {
            const wait = 2000 * Math.pow(2, attempt);
            this.#logger.debug(`  ⏳ Deezer 429, esperando ${wait}ms`);
            await new Promise((r) => setTimeout(r, wait));
            continue;
          }
          if (!res.ok) break;

          const data = await res.json();
          const results = data?.data ?? [];
          if (results.length === 0) break;

          const scored = results
            .map((r) => ({
              result: r,
              ...scoreDeezerResult(r, artist, title, duration),
            }))
            .sort((a, b) => b.score - a.score);
          for (const s of scored.slice(0, 3)) {
            this.#logger.debug(
              `  🔍 Deezer candidato [${Math.round(s.score)}]: "${s.result.artist?.name}" - "${s.result.title}" (id=${s.result.id})`,
            );
          }

          const best = scored[0];
          if (
            best &&
            isAcceptableDeezerResult(best.result, artist, title, duration)
          ) {
            const match = best.result;
            this.#logger.debug(
              `  🔍 Deezer: "${match.artist?.name}" - "${match.title}" (id=${match.id}, score ${Math.round(best.score)})`,
            );
            return {
              id: String(match.id),
              title: match.title,
              artist: match.artist?.name ?? "",
              duration: match.duration,
            };
          }
          this.#logger.debug(
            `  ⚠️ Deezer: ningún resultado aceptable para "${artist} - ${title}" (mejor score ${best ? Math.round(best.score) : "n/a"}). Probando siguiente query.`,
          );
          // [#FASE3] Antes se abandonaba aquí (return null):
          // si la primera query traía un homónimo, las
          // demás queries ni se probaban. break sale del loop
          // de intentos y la siguiente query se intenta.
          break;
        } catch (err) {
          this.#logger.debug(`  ⚠️ Error buscando en Deezer: ${err.message}`);
          if (attempt === 2) break;
        }
      }
    }

    return null;
  }

  /**
   * Descarga una pista de Deezer por su ID y la guarda con tags ID3.
   */
  async downloadById(deezerTrackId, destination, meta = {}) {
    if (!this.#config.get("deezer.enabled", false)) {
      throw new AppError("Deezer deshabilitado.", "DEEZER_DISABLED");
    }

    // [#11] Sanitizador unificado
    const safeArtist = sanitizeFileName(meta.artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(meta.title || "Unknown Title");

    // [#29] Forzamos a número; si "quality" venía como string "1", antes
    // QUALITY_MAP[quality] caía al ?? y mostraba el string literal.
    const requestedQuality = Number(this.#config.get("deezer.quality", 3)) || 3;
    // [#FIX-DEEZER-FREE] FLAC (quality 9) exige Deezer HiFi (de pago).
    // El proyecto es 100% gratis: se baja a MP3_320 con aviso.
    const quality = effectiveQuality(requestedQuality);
    if (quality !== requestedQuality) {
      this.#logger.warn(
        `  ⚠️ Deezer quality 9 (FLAC) requiere HiFi de pago. El proyecto es gratis: usando MP3_320.`,
      );
    }
    // [#FIX-DEEZER-EXT] La extensión depende de la calidad: antes un
    // FLAC quedaba guardado como .mp3 y mentía sobre su contenido.
    const ext = extensionForQuality(quality);
    const expectedFileName = `${safeArtist} - ${safeTitle}${ext}`;
    const expectedFilePath = path.join(destination, expectedFileName);

    this.#logger.info(
      `  ⬇ Deezer (${QUALITY_MAP[quality] ?? quality}): ${expectedFileName}`,
    );

    try {
      // [#2] Envolvemos toda la operación en el wrapper de sesión.
      return await this.#withSession(async (session) => {
        // 1) Info completa del track
        const track = await getTrackInfo(deezerTrackId);
        if (!track?.SNG_ID) {
          throw new AppError(
            "Deezer no devolvió info de la pista.",
            "DEEZER_NO_INFO",
          );
        }

        // 2) Buffer cifrado
        const encryptedBuffer = await downloadTrackBuffer(track, quality, {
          session,
        });
        if (!encryptedBuffer || encryptedBuffer.length === 0) {
          throw new AppError(
            `Buffer vacío. Puede que ${QUALITY_MAP[quality]} no esté disponible para esta pista.`,
            "DEEZER_EMPTY_BUFFER",
          );
        }
        this.#logger.debug(
          `  📦 Buffer cifrado: ${encryptedBuffer.length} bytes`,
        );

        // 3) Descifrar
        const decryptedBuffer = decryptDownload(encryptedBuffer, track.SNG_ID);
        if (!decryptedBuffer || decryptedBuffer.length === 0) {
          throw new AppError(
            "Fallo al descifrar el audio.",
            "DEEZER_DECRYPT_FAILED",
          );
        }

        // 4) Tags ID3
        let finalBuffer = decryptedBuffer;
        let model = {};
        try {
          const tagResult = await addTrackTags(decryptedBuffer, track);
          if (tagResult?.buffer) finalBuffer = tagResult.buffer;
          if (tagResult?.model) model = tagResult.model;
        } catch (err) {
          // [#18] Subido de debug a warn: si los tags fallan en producción
          // (con level=info), antes no nos enterábamos.
          this.#logger.warn(
            `  ⚠️ No se pudieron añadir tags ID3: ${err.message}. Guardando sin tags.`,
          );
        }

        // 5) Guardar archivo final
        fs.writeFileSync(expectedFilePath, finalBuffer);

        // 6) Letra sincronizada
        if (model.lyricsSynced) {
          const lrcPath = path.join(
            destination,
            `${safeArtist} - ${safeTitle}.lrc`,
          );
          fs.writeFileSync(lrcPath, model.lyricsSynced, "utf8");
          this.#logger.info(`  📝 Letra (Deezer): ${path.basename(lrcPath)}`);
        }

        this.#logger.info(`  ✔ Deezer guardó: ${expectedFileName}`);
        return { file: expectedFilePath, success: true };
      });
    } catch (err) {
      if (
        err.name === "WrongLicense" ||
        err.message?.includes("WrongLicense") ||
        err.message?.includes("can't stream") ||
        err.message?.includes("unavailable at quality")
      ) {
        const upgradeErr = new AppError(
          `Tu cuenta de Deezer no permite ${QUALITY_MAP[quality] ?? quality}.`,
          "DEEZER_WRONG_LICENSE",
        );
        upgradeErr.noRetry = true;
        throw upgradeErr;
      }

      throw new AppError(
        `Falló descarga Deezer (id=${deezerTrackId}): ${err.message}`,
        "DEEZER_DOWNLOAD_FAILED",
      );
    }
  }

  /**
   * Método de conveniencia: busca + descarga.
   * [#3] Documentado: LANZA en fallo. El caller (orchestrator) captura
   * la excepción. Antes existía una rama `result.success=false` que
   * nunca se ejecutaba porque el método siempre lanzaba.
   */
  async searchAndDownload(artist, title, destination, opts = {}) {
    const safeArtist = sanitizeFileName(artist || "Unknown Artist");
    const safeTitle = sanitizeFileName(title || "Unknown Title");
    // [#FIX-DEEZER-EXT] Extensión según la calidad efectiva (ver
    // downloadById): un FLAC nunca debe nacer como .mp3.
    const quality = effectiveQuality(
      Number(this.#config.get("deezer.quality", 3)) || 3,
    );
    const ext = extensionForQuality(quality);
    const expectedFilePath = path.join(
      destination,
      `${safeArtist} - ${safeTitle}${ext}`,
    );

    if (fs.existsSync(expectedFilePath) && !opts.overwrite) {
      this.#logger.info(
        `  ⏭ Deezer: ya existe ${safeArtist} - ${safeTitle}${ext}`,
      );
      return { file: expectedFilePath, success: true, skipped: true };
    }

    const found = await this.searchTrack(artist, title, opts.duration ?? null);
    if (!found) {
      throw new AppError(
        `Sin coincidencias en Deezer para "${artist} - ${title}"`,
        "DEEZER_NO_MATCH",
      );
    }

    const result = await this.downloadById(found.id, destination, {
      artist,
      title,
    });
    return { ...result, skipped: false };
  }
}
