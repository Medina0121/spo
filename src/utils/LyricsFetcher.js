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
class CircuitBreaker {
  #name;
  #logger;
  #hardThreshold;
  #softThreshold;
  #cooldownMs;
  #hardFailures = 0;
  #softFailures = 0;
  #openUntil = 0;
  #halfOpenProbe = false;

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
    if (this.#halfOpenProbe) return this.#trip(`probe falló: ${reason}`);
    this.#hardFailures++;
    if (this.#hardFailures >= this.#hardThreshold) {
      this.#trip(`${this.#hardFailures} fallos duros consecutivos`);
    }
  }

  recordEmptyResult() {
    if (this.#halfOpenProbe) return this.#trip("probe devolvió vacío");
    this.#softFailures++;
    if (this.#softFailures >= this.#softThreshold) {
      this.#trip(`${this.#softFailures} respuestas vacías consecutivas`);
    }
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
      return await this.#fetchOnce(url, options, provider);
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
    const { duration } = opts;
    const providers = this.#config.get("spotify.lyrics_providers", [
      "qqmusic",
      "lrclib",
      "netease",
    ]);

    const errors = [];
    let winner = null;

    for (const provider of providers) {
      const cb = this.#getBreaker(provider);
      if (cb.isOpen()) {
        this.#logger.debug(`  🔌 [${provider}] circuito abierto, saltando`);
        errors.push(`${provider}: circuito abierto`);
        continue;
      }

      try {
        let lrc = null;
        switch (provider) {
          case "qqmusic":
            lrc = await this.fetchQQMusic(title, artist);
            break;
          case "lrclib":
            lrc = await this.fetchLrc(artist, title, duration);
            break;
          case "netease":
            lrc = await this.fetchNetease(title, artist);
            break;
          default:
            errors.push(`${provider}: proveedor desconocido`);
            continue;
        }

        if (lrc && String(lrc).trim().length > 0) {
          cb.recordSuccess();
          winner = { provider, lrc: String(lrc) };
          break;
        }

        cb.recordEmptyResult();
        errors.push(`${provider}: sin resultado`);
      } catch (err) {
        cb.recordHardFailure(err.message);
        errors.push(`${provider}: ${String(err.message).split("\n")[0]}`);
      }
    }

    if (winner) {
      const lrcPath = path.join(outputDir, `${audioBasename}.lrc`);
      fs.writeFileSync(lrcPath, winner.lrc, "utf8");
      this.#logger.info(`  📝 Letra (${winner.provider}): ${lrcPath}`);
      return { provider: winner.provider, path: lrcPath };
    }

    this.#logger.warn(
      `  ⚠️ Sin letra para "${artist} - ${title}": ${errors.join(" | ")}`,
    );
    return { provider: null, path: null };
  }

  // ─────────────────────────────────────────────────────────────
  // QQMusic
  // ─────────────────────────────────────────────────────────────
  async fetchQQMusic(title, artist) {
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

    const song = searchData?.data?.song?.itemlist?.[0];
    if (!song?.mid) return null;

    const lyricUrl = `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${song.mid}&format=json&nobase64=1`;
    const lyricRes = await this.#fetchWithTimeout(
      lyricUrl,
      { headers },
      "qqmusic",
    );
    if (!lyricRes.ok) throw new Error(`HTTP ${lyricRes.status}`);

    const lyricData = await lyricRes.json();
    if (lyricData?.code !== 0) throw new Error(`lyric code=${lyricData?.code}`);
    if (!lyricData?.lyric) return null;

    return lyricData.lyric
      .replace(/&apos;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
  }

  // ─────────────────────────────────────────────────────────────
  // LRCLIB
  // ─────────────────────────────────────────────────────────────
  async fetchLrc(artist, title, duration) {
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
        if (data.syncedLyrics) return data.syncedLyrics;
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const results = await res.json();
    return results.find((r) => r.syncedLyrics)?.syncedLyrics || null;
  }

  // ─────────────────────────────────────────────────────────────
  // Netease — WEAPI
  // ─────────────────────────────────────────────────────────────
  async fetchNetease(title, artist) {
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

    const song = searchData?.result?.songs?.[0];
    if (!song?.id) return null;

    const lyricBody = weapiEncrypt({ id: song.id, lv: -1, kv: -1, tv: -1 });
    const lyricRes = await this.#fetchWithTimeout(
      "https://music.163.com/weapi/song/lyric",
      { method: "POST", headers, body: lyricBody },
      "netease",
    );
    if (!lyricRes.ok) throw new Error(`HTTP ${lyricRes.status}`);

    const lyricData = await lyricRes.json();
    if (lyricData?.code !== 200) throw new Error(`API code=${lyricData?.code}`);

    return lyricData?.lrc?.lyric || null;
  }
}
