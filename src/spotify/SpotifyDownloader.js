// src/spotify/SpotifyDownloader.js
import path from "node:path";
import AppError from "../errors/AppError.js";
import { assertYoutubeProxyAvailable, youtubeProxyArgs } from "../utils/youtubeProxy.js";

const RE_YTDLP_ERROR =
  /AudioProviderError:\s*YT-DLP download error\s*-\s*(https?:\/\/\S+)/i;
const RE_DOWNLOADED = /Downloaded\s+"(.+?)"/i;
const RE_SKIPPED = /Skipping\s+"(.+?)"/i;
const RE_FAILED = /Failed to download\s+"?(.+?)"?$/i;

// [#FIX-TOKEN] SpotAPI/spotdl falla cuando Spotify bloquea el endpoint de
// client token (común desde 2024). Detectamos el patrón para hacer retry
// con backoff y mostrar un mensaje accionable al usuario.
const RE_CLIENT_TOKEN_FAIL =
  /Could not get client token|BaseClientError|RESPONSE_GRANTED_TOKEN/i;

const RE_NOISE =
  /^(Processing query:|Found \d+ songs|YouTube Music returned no usable|https?:\/\/www\.youtube\.com\/watch\?v=)/;

export default class SpotifyDownloader {
  constructor({ processFactory, config, logger }) {
    this.processFactory = processFactory;
    this.config = config;
    this.logger = logger;
  }

  #buildArgs(url, destination) {
    const cfg = this.config.get("spotify");
    const output = path.join(destination, cfg.output);

    const args = [
      "download",
      url,
      "--output",
      output,
      "--format",
      cfg.format,
      "--threads",
      String(cfg.threads),
      "--overwrite",
      cfg.overwrite,
      "--log-level",
      cfg.log_level ?? "INFO",
    ];

    if (cfg.bitrate) args.push("--bitrate", cfg.bitrate);
    if (cfg.cookie_file) args.push("--cookie-file", cfg.cookie_file);
    const ytArgs = [cfg.yt_dlp_args, ...youtubeProxyArgs(this.config.get("youtube.proxy_url", ""))].filter(Boolean).join(" ");
    if (ytArgs) args.push("--yt-dlp-args", ytArgs);

    for (const p of cfg.audio_providers ?? []) args.push("--audio", p);

    return args;
  }

  // [#FIX-TOKEN] Envuelve un intento. Devuelve { tokenFail } en el stats
  // para que el retry externo decida si reintentar.
  async #attemptOnce(url, destination, signal = null) {
    await assertYoutubeProxyAvailable(this.config.get("youtube.proxy_url", ""), { timeoutMs: this.config.get("youtube.proxy_health_timeout_ms", 750) });
    const args = this.#buildArgs(url, destination);
    const stats = {
      downloaded: [],
      skipped: [],
      failed: [],
      failedUrls: [],
      clientTokenFailed: false,
    };

    const proc = this.processFactory.create(args, { cwd: destination });

    const startMs = Date.now();
    let lastActivityMs = Date.now();
    // [#MEJORA-8] El primer heartbeat (t=30s) va a INFO — útil para ver
    // que spotdl está vivo tras la espera inicial. Los siguientes pasan
    // a DEBUG para no llenar el log en runs largos (una playlist de 2h
    // generaba ~240 líneas de INFO con solo heartbeats).
    const HEARTBEAT_MS = 30_000;
    let heartbeatCount = 0;
    const heartbeat = setInterval(() => {
      heartbeatCount++;
      const silentSec = Math.round((Date.now() - lastActivityMs) / 1000);
      const elapsedSec = Math.round((Date.now() - startMs) / 1000);
      const msg = `  💓 spotdl sigue activo (${elapsedSec}s total, ${silentSec}s sin output)`;
      if (heartbeatCount === 1) {
        this.logger.info(msg);
      } else {
        this.logger.debug(msg);
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();

    proc.on("line", (line) => {
      lastActivityMs = Date.now();

      // [#FIX-TOKEN] Detección temprana del fallo de token.
      if (RE_CLIENT_TOKEN_FAIL.test(line)) {
        stats.clientTokenFailed = true;
      }

      if (RE_NOISE.test(line)) {
        this.logger.debug(line);
        return;
      }

      const notFoundMatch = line.match(
        /LookupError: No results found for song:\s*(.+)/i,
      );
      if (notFoundMatch) {
        const trackName = notFoundMatch[1].trim();
        stats.notFound = stats.notFound || [];
        stats.notFound.push(trackName);
        this.logger.warn(`  ⚠️ No encontrada: ${trackName}`);
        return;
      }

      const mDown = line.match(RE_DOWNLOADED);
      if (mDown) {
        stats.downloaded.push(mDown[1].trim());
        this.logger.info(`  ✔ ${mDown[1].trim()}`);
        return;
      }

      const mSkip = line.match(RE_SKIPPED);
      if (mSkip) {
        stats.skipped.push(mSkip[1].trim());
        this.logger.info(`  ⏭ ${mSkip[1].trim()} (ya existía)`);
        return;
      }

      const mYtdlp = line.match(RE_YTDLP_ERROR);
      if (mYtdlp) {
        stats.failedUrls.push({
          url: mYtdlp[1].trim(),
          trackHint: line.match(/for\s+(.+?):/)?.[1] || null,
        });
        this.logger.warn(`  ⚠️ SpotDL falló, se reintentará con yt-dlp`);
        return;
      }

      const mFail = line.match(RE_FAILED);
      if (mFail) {
        stats.failed.push(mFail[1].trim());
        this.logger.error(`  ✖ ${mFail[1].trim()}`);
        return;
      }

      if (/Traceback|KeyError|ERROR|CRITICAL/i.test(line)) {
        stats.generalErrors = stats.generalErrors || [];
        stats.generalErrors.push(line.trim());
        this.logger.error(`  ⚠️ ${line.trim()}`);
        return;
      }

      this.logger.debug(line);
    });

    try {
      const timeoutMs = this.config.get(
        "spotify.spotdl_timeout_ms",
        10 * 60_000,
      );
      // [#FIX-ABORT] La señal viene de DownloadQueue: si el timeout de
      // la tarea gana, el hijo muere en vez de seguir en background.
      const result = await proc.run({ timeoutMs, signal });
      return { ok: true, stats, result };
    } catch (error) {
      return { ok: false, stats, error };
    } finally {
      clearInterval(heartbeat);
    }
  }

  async download(url, destination, signal = null) {
    this.logger.info("Iniciando descarga con SpotDL.", { url, destination });

    // [#FIX-TOKEN] Retry con backoff exponencial ante fallo de client token.
    // El endpoint de Spotify es intermitente: 3 intentos con 5s/15s/30s
    // suelen ser suficientes para superar el bloqueo temporal.
    const maxAttempts = this.config.get("spotify.spotdl_token_retries", 3);
    const baseDelayMs = this.config.get(
      "spotify.spotdl_token_retry_delay_ms",
      5_000,
    );

    let lastStats = null;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const { ok, stats, result, error } = await this.#attemptOnce(
        url,
        destination,
        signal,
      );
      lastStats = stats;
      lastError = error;

      if (ok) {
        return {
          success: true,
          service: "spotify",
          url,
          destination,
          stats,
          ...result,
        };
      }

      // Solo reintentamos si fue por client token. Otros fallos → throw.
      const wasTokenFail =
        stats?.clientTokenFailed ||
        RE_CLIENT_TOKEN_FAIL.test(String(error?.message || ""));

      if (!wasTokenFail || attempt === maxAttempts) break;

      const delayMs = baseDelayMs * Math.pow(3, attempt - 1);
      this.logger.warn(
        `  ⚠️ Spotify rechazó el client token (intento ${attempt}/${maxAttempts}). Reintentando en ${Math.round(delayMs / 1000)}s...`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }

    // Si llegamos aquí, falló. Mensaje accionable.
    if (lastStats?.clientTokenFailed) {
      const err = new AppError(
        "Spotify bloqueó el endpoint de client token tras " +
          `${maxAttempts} intentos. Soluciones: ` +
          "(1) actualizar spotdl: `pip install --upgrade spotdl spotapi`, " +
          "(2) esperar 5-10 min y reintentar, " +
          "(3) usar un proxy/VPN si tu IP está bloqueada.",
        "SPOTIFY_CLIENT_TOKEN_FAILED",
      );
      err.stats = lastStats;
      err.url = url;
      throw err;
    }

    const err = new AppError(
      lastError?.message || "Error desconocido en spotdl",
      "SPOTIFY_DOWNLOAD_ERROR",
    );
    err.stats = lastStats;
    err.url = url;
    throw err;
  }
}
