// src/config.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AppError from "./errors/AppError.js";
import { deepMerge } from "./utils/deepMerge.js";
import { tokenizeArgs } from "./utils/args.js";
import { detectSystemMusicDir } from "./utils/musicDir.js";
import { parseYoutubeProxyUrl } from "./utils/youtubeProxy.js";
import "dotenv/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, "..", "config.json");

// [#FASE5-M12] Flags prohibidos en spotify.yt_dlp_args: ejecución
// arbitraria o lectura de archivos fuera del proyecto. --downloader /
// --external-downloader NO están aquí (aria2c es una función soportada
// explícitamente) y --cookies-from-browser tampoco (es como se leen las
// cookies de Firefox/Chrome). --cookies (archivo) sí está prohibido:
// usa --cookies-from-browser en su lugar.
const YT_DLP_FORBIDDEN_FLAGS = Object.freeze([
  "--exec",
  "--exec-before-download",
  "--exec-after-download",
  "--config-location",
  "--batch-file",
  "--cookies",
  "--remote-components",
  "--plugin-dirs",
  "--postprocessor-args",
  "--downloader-args",
  // El proxy de YouTube se configura en youtube.proxy_url; un
  // --proxy suelto en yt_dlp_args pisaría esa salida sin validar.
  "--proxy",
]);

const DEFAULTS = {
  concurrency: 2,
  spotify: {
    threads: 4,
    format: "opus",
    // [#FIX-BITRATE-DISABLE] "disable" es un valor especial que spotdl
    // interpreta como "no re-codificar": guarda el stream de origen tal
    // cual. Con format=opus (recomendado por el proyecto), esto evita la
    // doble compresión (YouTube Music → re-encode → archivo final) y
    // preserva exactamente la calidad del stream fuente. Un valor
    // numérico como "192k" fuerza re-encode con pérdida.
    bitrate: "disable",
    output: "{artists} - {title}.{output-ext}",
    overwrite: "skip",
    log_level: "INFO",
    audio_providers: ["youtube-music"],
    lyrics_providers: ["qqmusic", "lrclib", "netease"],
    lyrics_timeout_ms: 10000,
    lyrics_timeout_by_provider: {},
    lyrics_circuit_breaker: {
      hard_threshold: 3,
      soft_threshold: 15,
      cooldown_ms: 5 * 60_000,
    },
    // [#FASE0-SIN-LETRA] Cache negativo de letras: una busqueda
    // concluyente sin .lrc (o solo plana) no se repite hasta que
    // venza este TTL. 0 = deshabilitado (re-buscar cada corrida).
    lyrics_missing_cache_ttl_ms: 30 * 24 * 3600 * 1000,
    yt_dlp_args: "",
    // [#FIX-IPV4] Forzar IPv4 en todas las llamadas a yt-dlp
    // (búsqueda, descarga, probeUrl). En redes con IPv6 roto
    // (Infinitum) yt-dlp se cuelga 60 s en "Downloading web client
    // config" y la búsqueda falla con 0 candidatos. true por defecto.
    force_ipv4: true,
    python_executable: "python",
    // Binario yt-dlp standalone (zipapp/ELF). Vacío = python -m yt_dlp.
    // El instalador PO lo rellena solo si no hay módulo yt_dlp usable.
    yt_dlp_executable: "",
    cookies_cache_ttl_ms: 6 * 3600 * 1000,
    known_unavailable_urls: [],
    // [#NEW-OPT3] Auto-blacklist persistente de URLs irreparables
    known_failed_urls_ttl_ms: 30 * 24 * 3600 * 1000,
    known_failed_urls_max: 500,
    // [#FIX] Timeouts configurables (evita cuelgues eternos)
    spotdl_timeout_ms: 10 * 60_000,
    // Probe de arranque `python -m spotdl --version`: en HDD viejo
    // importar spotdl tarda ~9 s en caliente y >10 s en frío.
    spotdl_probe_timeout_ms: 30_000,
    ytdlp_timeout_ms: 5 * 60_000,
    cookies_extract_timeout_ms: 60_000,
    proxy: { enabled: false, url: "", providers: [] },
    // [#FIX-TOKEN] Retries ante el fallo del client token de Spotify.
    // Antes estas claves se leían en SpotifyDownloader pero NO estaban
    // en DEFAULTS, así que no estaban documentadas en ningún lado.
    spotdl_token_retries: 3,
    spotdl_token_retry_delay_ms: 5000,
    // [#FIX2-RATELIMIT] Espera tras un rate-limit de YouTube antes de
    // reintentar el mismo vídeo (una sola vez por descarga).
    rate_limit_sleep_ms: 90_000,
    // Bot-check de YouTube ("confirm you're not a bot"): circuito
    // abierto este tiempo en el proceso/corrida. Sin más búsquedas,
    // probe, clientes alternos ni pool ampliado mientras dure; las
    // pistas quedan YOUTUBE_BOT_CHECK y se reintentan luego. No se
    // usa cookies ni cuenta como rescate.
    bot_check_cooldown_ms: 30 * 60_000,
    // [#FIX-CREDS] client_id/client_secret se mantienen por compatibilidad
    // pero HOY NO SE USAN: spotdl tiene un bug interno y los ignora al
    // llamar a `spotdl meta`. El proyecto no los pasa por argv (antes el
    // secret era visible con `ps`). Ver README, sección "Credenciales".
    client_id: "",
    client_secret: "",
    use_official_api: false,
    sync_metadata: false, // [#FIX] default OFF: spotdl meta se cuelga en muchos entornos
    // [#NEW-SPOTDL-SKIP] Flag para saltar la fase de spotdl download.
    // Cuando false (default), no invocamos `spotdl download` y dejamos
    // que la fase 4 (fallback por búsqueda con yt-dlp) se encargue de
    // TODAS las pistas. Ahorro medido: ~1:30-2 min por run cuando spotdl
    // no aporta nada (cae siempre a fallback interno de YouTube Music).
    use_spotdl_download: false,
    // [#ENRIQUECIMIENTO-DEEZER] ISRC/género/compositor desde la API
    // pública de Deezer (sin cuenta, solo lectura). Default ON: solo
    // pistas a descargar con campos faltantes, match estricto y
    // caché en disco; si falla, los tags quedan como hoy.
    enrich_metadata_deezer: true,
    // [#MEJORAS-15] Hash alternativo de la query persistida
    // fetchPlaylistContents (Pathfinder). "" = sin alternativo:
    // se usa el hash por defecto del código. Si Spotify rota el
    // hash, el error METADATA_PATHFINDER_HASH_INVALID lo avisa y
    // este valor (o SPO_PATHFINDER_HASH) permite seguir sin
    // tocar código.
    pathfinder_hash: "",
  },
  // [#MEJORAS-20-A2] Reutilización local entre carpetas de la
  // biblioteca: si la misma grabación ya vive en otra playlist, se
  // copia en vez de re-descargar. Default ON solo en biblioteca
  // local; el runner del servidor lo fuerza a false en cada job
  // (nunca reutilizar entre jobs/usuarios ni registrar rutas de job).
  library: { reuse_local: true },
  // PO token local (bgutil) para yt-dlp: auto detecta servidor
  // loopback + plugin Python; off no sondea ni pasa extractor-args.
  // La URL debe ser http loopback: el proveedor no tiene auth.
  youtube: {
    // Proxy local opcional SOLO para yt-dlp (WARP modo proxy).
    // Vacío = directo. Loopback con puerto obligatorio.
    proxy_url: "",
    proxy_health_timeout_ms: 750,
    egress_min_interval_ms: 20000,
    egress_budget_per_hour: 60,
    egress_state_path: "",
    po_token: {
      provider: "auto",
      url: "http://127.0.0.1:4416",
      health_timeout_ms: 750,
      cache_ttl_ms: 30000,
      // auto = cliente default de yt-dlp (puede no pedir PO);
      // mweb = ruta que sí pide PO GVS, solo si se elige aquí.
      player_client: "auto",
    },
  },
  // [#MEJORAS-23] Vigía v1: playlists seguidas para reconciliar
  // con --watch sin pasar URLs (cron/systemd/Termux). Vacío =
  // solo URLs por CLI.
  watch: { playlists: [] },
  // [#MEJORAS-26] Reputación local de canales YouTube: desempate
  // acotado aprendido de intentos reales, en
  // logs/source-reputation.json. false = comportamiento anterior
  // exacto y no se escribe el archivo.
  source_reputation: { enabled: true },
  // [#MEJORAS-21] .lrc generado alineando letra plana con
  // whisper.cpp local. enabled=true pero degrada sin binario o
  // modelo: autodetecta ~/whisper.cpp (validado en Termux, base
  // multilingüe a 0.62× tiempo real); en el Debian se apunta con
  // binary/model. max_tracks_per_run acota el coste CPU por
  // corrida; min_coverage es la puerta anti-otra-versión.
  whisper: {
    enabled: true,
    // Alcance: "run" (default) solo pistas descargadas/reutilizadas
    // en esta corrida; "library" también existentes con letra plana.
    // Una corrida normal de relleno no debe quemar CPU en viejas:
    // biblioteca solo explícito (--whisper-library/--fix-lyrics).
    scope: "run",
    binary: "",
    model: "",
    threads: 4,
    language: "es",
    max_tracks_per_run: 3,
    min_coverage: 0.45,
    timeout_factor: 2,
  },
  // [#MEJORAS-25] Recorte de silencio casi total en bordes. Solo
  // se aplica con --audit --fix-silence explícito; enabled=false
  // lo apaga incluso con la bandera.
  silence: { enabled: true, threshold_db: -50, min_seconds: 2 },
  // [#MEJORAS-22] Espectro de fuente pobre, solo hallazgo de
  // auditoría (nunca scoring ni --fix). Regla combinada calibrada
  // con la biblioteca real: slope < -30 dB y drop < -8 dB marcó
  // 2/398. Caché en logs/spectrum-cache.json; enabled=false =
  // comportamiento anterior exacto, sin medir ni escribir caché.
  spectrum: { enabled: true, slope_threshold_db: -30, drop_threshold_db: -8 },
  deezer: {
    enabled: false,
    arl: "",
    // [#FASE3] Default 3 (MP3_320): 1 (MP3_128) es peor que el opus
    // que ya se descarga; 9 (FLAC) exige HiFi de pago.
    quality: 3,
  },
  // [#RESCATE-SOUNDCLOUD] Segunda fuente de audio tras YouTube.
  // Sin login, sin cookies, sin cuenta: yt-dlp acuña su propio
  // client_id. Apagado por defecto: solo corre si Toon lo enciende
  // (reversible con restart). Sin credenciales que guardar.
  soundcloud: {
    enabled: false,
    search_count: 5,
    min_bitrate_kbps: 128,
    max_download_attempts: 2,
  },
  // [#RESCATE-DEEZER] Segunda fuente principal vía Deemix en
  // Docker (imagen ghcr.io/bambanah/deemix, contenedor "deemix",
  // UI local en 6595). La ARL vive DENTRO de Deemix (su Settings),
  // nunca en este config ni en código ni en logs: ponerla aquí es
  // error duro de config (ver #validate). Apagado por defecto.
  // max_downloads_per_run: tope de descargas Deemix por corrida,
  // guarda de ARL (0 = sin tope).
  deezer_rescue: {
    enabled: false,
    container: "deemix",
    music_dir: "~/deemix/music",
    search_count: 5,
    min_bitrate_kbps: 128,
    max_download_attempts: 2,
    timeout_ms: 300000,
    max_downloads_per_run: 100,
    // Fecha en que se pegó la ARL en Deemix ("YYYY-MM-DD"), SOLO la
    // fecha, nunca el valor. Con ella spo estima el vencimiento
    // (~90-120 días) y avisa antes (server/lib/arlExpiry.js).
    // "" = sin aviso. Al renovar la ARL, actualizar esta fecha.
    arl_installed_at: "",
    arl_valid_days: 90,
    arl_warn_days: 14,
  },
  // [#ORQUESTADOR-PARALELO] Evaluación en paralelo por pista:
  // YouTube + Deezer como primarios, SoundCloud solo 2º nivel
  // (umbral tier2_min_primary_failures). Apagado por defecto: con
  // enabled:false el pipeline clásico queda intacto. ledger_path
  // vacío = default por entorno (server/data en servidor,
  // paths.log en CLI).
  orchestrator: {
    enabled: false,
    parallel_evaluation: true,
    tier2_enabled: true,
    tier2_min_primary_failures: 2,
    tier2_max_tracks_per_run: 50,
    max_download_attempts_per_track: 2,
    ledger_path: "",
  },
  logging: { level: "info", file: "spotify-dl.log" },
  // [#MEJORAS-7] paths.cache: carpeta de los cachés de disco
  // (metadata/search/enriquecimiento). "" = no configurada → cae a
  // paths.log (comportamiento de hoy en el CLI). El servidor la fija
  // a server/data/cache/ en el config de cada job, así los chunks ya
  // leídos sobreviven entre jobs y reintentos.
  paths: { music: "~/Music/Spotify", log: "~/Music/Spotify/logs", cache: "" },
  // [#MEJORAS-19] Biblioteca local del servidor: cuando el servidor
  // corre en Termux, al terminar un job copia la musica terminada
  // (audio + .lrc) a esta carpeta, que es la que S!Play escanea, para
  // que la biblioteca la vea sin descargar por la API. "" (default) =
  // desactivado: en el Debian no se configura y no cambia nada.
  // [#MEJORAS-4+16] Limites del job: max. pistas por playlist (300)
  // y timeout global del job (360 min = 6 h; el calculo esta en
  // server/lib/limits.js). Ver tambien ese modulo, que resuelve
  // estos mismos valores desde el JSON crudo del repo.
  server: {
    local_library_dir: "",
    max_playlist_tracks: 300,
    job_timeout_ms: 360 * 60_000,
    // [#MEJORAS-10+11+12] Seguridad del servidor: host de escucha
    // (0.0.0.0 = todas las interfaces; el Cast necesita la LAN),
    // saltos de proxy de confianza (1 detras de Funnel, 0 sin proxy),
    // negarse a arrancar expuesto sin codigo, y tope de intentos del
    // codigo de acceso (5 fallos seguidos -> bloqueo 15 min).
    host: "0.0.0.0",
    trust_proxy: 0,
    require_access_code: false,
    access_code_max_attempts: 5,
    access_code_block_ms: 15 * 60_000,
    // [#MEJORAS-14] Portada del Cast: timeout duro del ffmpeg por
    // petición (10 s; extraer un frame de un archivo local tarda
    // < 1 s). Ver server/routes/cast.js.
    cover_timeout_ms: 10_000,
    // [#MEJORAS-13] Tope de disco: máx. MB por job (2048) y reserva
    // mínima de MB libres tras el job estimado (256). Ver
    // server/lib/limits.js para la fórmula de estimación.
    max_job_mb: 2048,
    min_free_disk_mb: 256,
    // Tope de jobs activos+en cola por principal (código de acceso)
    // y global: la cola corre de 1 en 1, esto acota cuánto puede
    // encolar cada quien (ver server/lib/limits.js).
    max_active_jobs_per_principal: 2,
    max_active_jobs_global: 6,
    // [#MEJORAS-17] Techo de búsqueda por pista (10 min) y timeout
    // del enriquecimiento Deezer (180 s), solo servidor: null = sin
    // techo (default en el CLI, que no cambia). El servidor inyecta
    // su valor resuelto (server/lib/limits.js) en el config de cada
    // job; si se escribe aquí un número, también aplica al CLI.
    max_track_search_ms: null,
    deezer_enrich_timeout_ms: null,
  },
};

function expandPath(p, homedir = os.homedir()) {
  if (!p) return p;
  if (p.startsWith("~")) return path.join(homedir, p.slice(1));
  return path.resolve(p);
}

export class Config {
  #config;
  // [#FASE4-M13] Copia cruda del config.json del usuario (antes de
  // normalizar) para validar tipos/rangos sin que la coerción
  // silenciosa los tape, y avisos de claves desconocidas.
  #rawUser = {};
  #warnings = [];
  // [#PUBLICA-MUSICA] Deps inyectables para la detección de la carpeta
  // de música (tests). Por defecto, el sistema real.
  #detectDeps = null;

  constructor({ configPath = CONFIG_PATH, env = process.env, detectDeps = null } = {}) {
    this.#detectDeps = detectDeps ?? {
      homedir: os.homedir(),
      platform: process.platform,
      env,
      existsSync: fs.existsSync,
      readFileSync: (p, enc) => fs.readFileSync(p, enc),
    };
    this.#load(configPath);
    this.#applyEnvOverrides(env);
    this.#normalizeTypes();
    this.#validate();
    this.#normalizePaths();
  }

  #load(configPath) {
    if (!fs.existsSync(configPath)) {
      throw new AppError("No se encontró config.json", "CONFIG_NOT_FOUND");
    }
    // [#FASE4-A14] JSON corrupto antes lanzaba SyntaxError crudo con
    // stack; un array o un string pasaba a deepMerge y resultaba en
    // defaults silenciosos. Ahora ambos son AppError INVALID_CONFIG.
    let user;
    try {
      user = JSON.parse(fs.readFileSync(configPath, "utf8"));
    } catch (err) {
      throw new AppError(
        `config.json inválido (JSON no parseable): ${err.message}`,
        "INVALID_CONFIG",
      );
    }
    if (!user || typeof user !== "object" || Array.isArray(user)) {
      throw new AppError(
        "config.json inválido: debe ser un objeto JSON, no un array ni un valor simple",
        "INVALID_CONFIG",
      );
    }
    this.#rawUser = user;
    this.#config = deepMerge(DEFAULTS, user);
  }

  #applyEnvOverrides(env) {
    if (env.SPOTIFY_CLIENT_ID)
      this.#config.spotify.client_id = env.SPOTIFY_CLIENT_ID;
    if (env.SPOTIFY_CLIENT_SECRET)
      this.#config.spotify.client_secret = env.SPOTIFY_CLIENT_SECRET;
    if (env.SPOTIFY_PROXY_URL) {
      this.#config.spotify.proxy.enabled = true;
      this.#config.spotify.proxy.url = env.SPOTIFY_PROXY_URL;
      // [#FASE3-M11] Con proxy activo pero sin providers, la
      // lista quedaba vacía y ningún proveedor usaba el proxy.
      // Por defecto, QQMusic (el único que lo necesita).
      const providers = this.#config.spotify.proxy.providers;
      if (!providers || providers.length === 0)
        this.#config.spotify.proxy.providers = ["qqmusic"];
    }
    if (env.SPO_PATHFINDER_HASH)
      this.#config.spotify.pathfinder_hash = env.SPO_PATHFINDER_HASH;
    if (env.LOG_LEVEL) this.#config.logging.level = env.LOG_LEVEL;
    if (env.CLAVE_ARL) this.#config.deezer.arl = env.CLAVE_ARL;
  }

  #validate() {
    for (const key of ["spotify", "paths", "logging", "deezer", "soundcloud", "server", "library", "youtube", "watch", "source_reputation", "whisper", "silence", "spectrum"]) {
      if (!this.#config[key]) {
        throw new AppError(`Falta la sección "${key}"`, "INVALID_CONFIG");
      }
    }

    const errors = [];
    if (!Array.isArray(this.#config.spotify.audio_providers))
      errors.push("spotify.audio_providers debe ser array");
    if (!Array.isArray(this.#config.spotify.lyrics_providers))
      errors.push("spotify.lyrics_providers debe ser array");
    if (!Array.isArray(this.#config.spotify.known_unavailable_urls))
      errors.push("spotify.known_unavailable_urls debe ser array");
    if (!Array.isArray(this.#config.spotify.proxy?.providers))
      errors.push("spotify.proxy.providers debe ser array");

    if (
      !["mp3", "m4a", "opus", "ogg", "flac"].includes(
        this.#config.spotify.format,
      )
    )
      errors.push(`spotify.format inválido: ${this.#config.spotify.format}`);

    // [#FIX-BITRATE-DISABLE] Validación de spotify.bitrate. Aceptamos:
    //   - "disable" (pass-through, sin re-encode)
    //   - cualquier string terminado en "k" (ej. "128k", "192k", "320k")
    //   - vacío / null (equivalente a "disable" en la práctica)
    // Cualquier otro valor dispara error de config para no caer en
    // comportamientos silenciosos que rompan la calidad del audio.
    const bitrate = this.#config.spotify.bitrate;
    if (bitrate !== undefined && bitrate !== null && bitrate !== "") {
      const isDisable = bitrate === "disable";
      const isKbps = typeof bitrate === "string" && /^\d+k$/.test(bitrate);
      if (!isDisable && !isKbps) {
        errors.push(
          `spotify.bitrate inválido: ${bitrate} (usa "disable" o "NNNk", ej. "192k")`,
        );
      }
    }

    // [#MEJORAS-15] spotify.pathfinder_hash: vacío = sin alternativo.
    // Si se escribe, debe ser un SHA-256 hex de 64 caracteres; un
    // valor con otra forma nunca valdría y solo haría perder un
    // intento por página antes de caer al hash por defecto.
    const pfHash = this.#config.spotify.pathfinder_hash;
    if (pfHash !== undefined && pfHash !== null && pfHash !== "") {
      if (typeof pfHash !== "string" || !/^[0-9a-f]{64}$/i.test(pfHash.trim())) {
        errors.push(
          `spotify.pathfinder_hash inválido: debe ser un hash SHA-256 hex de 64 caracteres`,
        );
      }
    }

    if (this.#config.spotify.proxy.enabled && !this.#config.spotify.proxy.url)
      errors.push("proxy habilitado pero url vacía");

    // [#FASE5-M12] spotify.yt_dlp_args es inyección de argv en yt-dlp
    // por diseño: quien controle config.json puede meter --exec y
    // ejecutar comandos. Se rechazan los flags peligrosos con error
    // claro (no warn silencioso: un --exec accidental no debe pasar).
    {
      const rawArgs = this.#rawUser.spotify?.yt_dlp_args;
      if (typeof rawArgs === "string" && rawArgs.trim() !== "") {
        const bad = tokenizeArgs(rawArgs).filter((t) =>
          YT_DLP_FORBIDDEN_FLAGS.some(
            (f) => t === f || t.startsWith(`${f}=`),
          ),
        );
        if (bad.length > 0) {
          errors.push(
            `spotify.yt_dlp_args usa flag(s) prohibido(s): ${[...new Set(bad)].join(", ")} ` +
              `(ejecución arbitraria o archivos fuera del proyecto; quítalos de config.json)`,
          );
        }
      }
    }

    // [#FASE4-M13] Claves desconocidas: un typo (spotify.thread)
    // se aceptaba en silencio y el valor real nunca se aplicaba.
    // Solo warn (no error) para no romper configs con claves de
    // futuro. Config no puede importar el logger (ciclo: logger
    // importa config), así que los avisos se exponen con
    // getWarnings() y los loguea el run() al arrancar.
    const spotifyKnown = [
      ...Object.keys(DEFAULTS.spotify),
      // Claves reales fuera de DEFAULTS (se leen con fallback):
      "metadata_cache_ttl_ms",
      "search_cache_ttl_ms",
      // B3: funcional pero sin documentar (se lee en SpotifyDownloader).
      "cookie_file",
    ];
    const unknownKeys = [];
    const checkKeys = (obj, known, prefix) => {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
      for (const k of Object.keys(obj)) {
        if (!known.includes(k)) unknownKeys.push(`${prefix}${k}`);
      }
    };
    checkKeys(this.#rawUser, Object.keys(DEFAULTS), "");
    checkKeys(this.#rawUser.spotify, spotifyKnown, "spotify.");
    checkKeys(this.#rawUser.deezer, Object.keys(DEFAULTS.deezer), "deezer.");
    checkKeys(this.#rawUser.soundcloud, Object.keys(DEFAULTS.soundcloud), "soundcloud.");
    checkKeys(this.#rawUser.deezer_rescue, Object.keys(DEFAULTS.deezer_rescue), "deezer_rescue.");
    checkKeys(this.#rawUser.orchestrator, Object.keys(DEFAULTS.orchestrator), "orchestrator.");
    checkKeys(this.#rawUser.paths, Object.keys(DEFAULTS.paths), "paths.");
    checkKeys(this.#rawUser.logging, Object.keys(DEFAULTS.logging), "logging.");
    checkKeys(this.#rawUser.server, Object.keys(DEFAULTS.server), "server.");
    checkKeys(this.#rawUser.library, Object.keys(DEFAULTS.library), "library.");
    checkKeys(this.#rawUser.youtube, Object.keys(DEFAULTS.youtube), "youtube.");
    checkKeys(this.#rawUser.youtube?.po_token, Object.keys(DEFAULTS.youtube.po_token), "youtube.po_token.");
    checkKeys(this.#rawUser.watch, Object.keys(DEFAULTS.watch), "watch.");
    checkKeys(
      this.#rawUser.source_reputation,
      Object.keys(DEFAULTS.source_reputation),
      "source_reputation.",
    );
    checkKeys(this.#rawUser.whisper, Object.keys(DEFAULTS.whisper), "whisper.");
    checkKeys(this.#rawUser.silence, Object.keys(DEFAULTS.silence), "silence.");
    checkKeys(this.#rawUser.spectrum, Object.keys(DEFAULTS.spectrum), "spectrum.");
    for (const [section, key] of [["whisper", "enabled"], ["silence", "enabled"], ["spectrum", "enabled"]]) {
      if (
        this.#rawUser[section]?.[key] !== undefined &&
        typeof this.#rawUser[section][key] !== "boolean"
      ) {
        errors.push(`${section}.${key} debe ser true o false`);
      }
    }
    if (
      this.#rawUser.whisper?.scope !== undefined &&
      !["run", "library"].includes(this.#rawUser.whisper.scope)
    ) {
      errors.push('whisper.scope debe ser "run" o "library"');
    }
    for (const key of ["binary", "model", "language"]) {
      if (
        this.#rawUser.whisper?.[key] !== undefined &&
        typeof this.#rawUser.whisper[key] !== "string"
      ) {
        errors.push(`whisper.${key} debe ser string`);
      }
    }
    if (
      this.#rawUser.source_reputation?.enabled !== undefined &&
      typeof this.#rawUser.source_reputation.enabled !== "boolean"
    ) {
      errors.push("source_reputation.enabled debe ser true o false");
    }
    if (
      this.#rawUser.watch?.playlists !== undefined &&
      (!Array.isArray(this.#rawUser.watch.playlists) ||
        this.#rawUser.watch.playlists.some((u) => typeof u !== "string"))
    ) {
      errors.push("watch.playlists debe ser un array de URLs (strings)");
    }
    if (
      this.#rawUser.library?.reuse_local !== undefined &&
      typeof this.#rawUser.library.reuse_local !== "boolean"
    ) {
      errors.push("library.reuse_local debe ser true o false");
    }
    if (
      this.#rawUser.server?.local_library_dir !== undefined &&
      typeof this.#rawUser.server.local_library_dir !== "string"
    ) {
      errors.push("server.local_library_dir debe ser una ruta (string)");
    }
    if (
      this.#rawUser.server?.host !== undefined &&
      typeof this.#rawUser.server.host !== "string"
    ) {
      errors.push("server.host debe ser una direccion (string)");
    }
    if (
      this.#rawUser.server?.require_access_code !== undefined &&
      typeof this.#rawUser.server.require_access_code !== "boolean"
    ) {
      errors.push("server.require_access_code debe ser true o false");
    }
    checkKeys(this.#rawUser.spotify?.proxy, Object.keys(DEFAULTS.spotify.proxy), "spotify.proxy.");
    checkKeys(
      this.#rawUser.spotify?.lyrics_circuit_breaker,
      Object.keys(DEFAULTS.spotify.lyrics_circuit_breaker),
      "spotify.lyrics_circuit_breaker.",
    );
    for (const k of unknownKeys) {
      this.#warnings.push(
        `Clave desconocida en config.json: ${k} (revisa el typo; no tiene efecto)`,
      );
    }

    // [#FASE4-M13] Rangos y tipos sobre los valores CRUDOS del
    // usuario: #normalizeTypes ya los coaccionó en silencio
    // (concurrency "abc" → 2, timeout 0 → default). Si el usuario
    // escribió un valor, debe ser válido; si no lo escribió, aplica
    // el default. Las cadenas numéricas ("5") se aceptan.
    const rawNum = (pathStr, { integer = false, min = null, max = null } = {}) => {
      let v = this.#rawUser;
      for (const part of pathStr.split(".")) v = v?.[part];
      if (v === undefined) return;
      const n = Number(v);
      const bad =
        !Number.isFinite(n) ||
        (integer && !Number.isInteger(n)) ||
        (min !== null && n < min) ||
        (max !== null && n > max);
      if (bad) {
        errors.push(
          `${pathStr} inválido: ${JSON.stringify(v)} (debe ser ${
            integer ? "entero" : "número"
          }${min !== null ? ` >= ${min}` : ""}${max !== null ? ` <= ${max}` : ""})`,
        );
      }
    };
    rawNum("concurrency", { integer: true, min: 1, max: 8 });
    rawNum("whisper.threads", { integer: true, min: 1, max: 16 });
    rawNum("whisper.max_tracks_per_run", { integer: true, min: 0 });
    rawNum("whisper.min_coverage", { min: 0, max: 1 });
    rawNum("whisper.timeout_factor", { min: 0.5 });
    rawNum("silence.threshold_db", { min: -90, max: -20 });
    rawNum("silence.min_seconds", { min: 0.5 });
    rawNum("spectrum.slope_threshold_db", { min: -80, max: 0 });
    rawNum("spectrum.drop_threshold_db", { min: -40, max: 0 });
    rawNum("spotify.threads", { integer: true, min: 1, max: 16 });
    rawNum("spotify.lyrics_timeout_ms", { min: 1 });
    rawNum("spotify.lyrics_missing_cache_ttl_ms", { min: 0 });
    rawNum("spotify.spotdl_timeout_ms", { min: 1 });
    rawNum("spotify.spotdl_probe_timeout_ms", { min: 1 });
    rawNum("spotify.ytdlp_timeout_ms", { min: 1 });
    rawNum("spotify.cookies_extract_timeout_ms", { min: 1 });
    rawNum("spotify.spotdl_token_retry_delay_ms", { min: 1 });
    rawNum("spotify.rate_limit_sleep_ms", { min: 0 });
    rawNum("spotify.bot_check_cooldown_ms", { min: 1, max: 6 * 3600_000 });
    rawNum("youtube.proxy_health_timeout_ms", { min: 1, max: 10000 });
    if (this.#rawUser.youtube?.proxy_url !== undefined) {
      const v = this.#rawUser.youtube.proxy_url;
      if (typeof v !== "string" || (v.trim() && parseYoutubeProxyUrl(v)?.invalid)) errors.push("youtube.proxy_url debe ser vacío o http/https/socks5/socks5h loopback con puerto, sin credenciales ni ruta");
    }
    rawNum("youtube.po_token.health_timeout_ms", { min: 1, max: 10000 });
    rawNum("youtube.po_token.cache_ttl_ms", { min: 0, max: 300000 });
    {
      const provider = this.#rawUser.youtube?.po_token?.provider;
      const url = this.#rawUser.youtube?.po_token?.url;
      if (provider !== undefined && typeof provider !== "string") errors.push("youtube.po_token.provider debe ser string (auto/off/http o URL loopback)");
      if (typeof provider === "string" && !["auto", "off", "http"].includes(provider.trim().toLowerCase()) && !/^https?:\/\//i.test(provider.trim())) errors.push('youtube.po_token.provider debe ser "auto", "off", "http" o una URL loopback');
      if (url !== undefined && typeof url !== "string") errors.push("youtube.po_token.url debe ser string");
      const pc = this.#rawUser.youtube?.po_token?.player_client;
      if (pc !== undefined && !["auto", "default", "mweb"].includes(String(pc).trim().toLowerCase())) errors.push('youtube.po_token.player_client debe ser "auto", "default" o "mweb"');
      const candidate = typeof url === "string" && url.trim() ? url.trim() : (typeof provider === "string" && /^https?:\/\//i.test(provider.trim()) ? provider.trim() : null);
      if (candidate) {
        try {
          const parsed = new URL(candidate);
          if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname.toLowerCase()) || parsed.username || parsed.password) errors.push("youtube.po_token.url debe ser http loopback (127.0.0.1/localhost/::1), sin credenciales");
        } catch { errors.push("youtube.po_token.url no es una URL válida"); }
      }
    }
    rawNum("spotify.cookies_cache_ttl_ms", { min: 0 });
    rawNum("spotify.known_failed_urls_ttl_ms", { min: 1 });
    rawNum("spotify.metadata_cache_ttl_ms", { min: 1 });
    rawNum("spotify.search_cache_ttl_ms", { min: 1 });
    rawNum("spotify.known_failed_urls_max", { integer: true, min: 1 });
    rawNum("server.max_playlist_tracks", { integer: true, min: 1 });
    rawNum("server.job_timeout_ms", { min: 1 });
    rawNum("server.trust_proxy", { integer: true, min: 0 });
    rawNum("server.access_code_max_attempts", { integer: true, min: 1 });
    rawNum("server.access_code_block_ms", { min: 1 });
    rawNum("server.max_job_mb", { integer: true, min: 1 });
    rawNum("server.min_free_disk_mb", { integer: true, min: 1 });
    rawNum("server.cover_timeout_ms", { min: 1 });
    // [#MEJORAS-17] null = sin techo (default); un valor escrito debe
    // ser >= 1. No usa rawNum: ese helper rechaza null y aquí null
    // es el default legítimo del CLI.
    for (const pathStr of ["server.max_track_search_ms", "server.deezer_enrich_timeout_ms"]) {
      let v = this.#rawUser;
      for (const part of pathStr.split(".")) v = v?.[part];
      if (v === undefined || v === null) continue;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 1) {
        errors.push(
          `${pathStr} inválido: ${JSON.stringify(v)} (debe ser un número >= 1 o null)`,
        );
      }
    }
    rawNum("spotify.spotdl_token_retries", { integer: true, min: 0 });
    rawNum("spotify.lyrics_circuit_breaker.hard_threshold", { integer: true, min: 1 });
    rawNum("spotify.lyrics_circuit_breaker.soft_threshold", { integer: true, min: 1 });
    rawNum("spotify.lyrics_circuit_breaker.cooldown_ms", { min: 0 });
    if (
      this.#rawUser.deezer?.quality !== undefined &&
      ![1, 3, 9].includes(Number(this.#rawUser.deezer.quality))
    ) {
      errors.push(
        `deezer.quality inválido: ${JSON.stringify(this.#rawUser.deezer.quality)} (usa 1, 3, o 9)`,
      );
    }

    if (this.#config.deezer.enabled && !this.#config.deezer.arl) {
      errors.push(
        "deezer.enabled=true pero falta el ARL (variable de entorno CLAVE_ARL; no lo escribas en config.json)",
      );
    }
    if (![1, 3, 9].includes(Number(this.#config.deezer.quality))) {
      errors.push(
        `deezer.quality inválido: ${this.#config.deezer.quality} (usa 1, 3, o 9)`,
      );
    }

    // [#RESCATE-SOUNDCLOUD] Rangos del bloque soundcloud.
    const scCount = Number(this.#config.soundcloud.search_count);
    if (!Number.isInteger(scCount) || scCount < 1 || scCount > 10) {
      errors.push(
        `soundcloud.search_count inválido: ${this.#config.soundcloud.search_count} (usa un entero 1-10)`,
      );
    }
    const scBitrate = Number(this.#config.soundcloud.min_bitrate_kbps);
    if (!Number.isInteger(scBitrate) || scBitrate < 96 || scBitrate > 320) {
      errors.push(
        `soundcloud.min_bitrate_kbps inválido: ${this.#config.soundcloud.min_bitrate_kbps} (usa un entero 96-320)`,
      );
    }
    const scAttempts = Number(this.#config.soundcloud.max_download_attempts);
    if (!Number.isInteger(scAttempts) || scAttempts < 1 || scAttempts > 3) {
      errors.push(
        `soundcloud.max_download_attempts inválido: ${this.#config.soundcloud.max_download_attempts} (usa un entero 1-3)`,
      );
    }

    // [#RESCATE-DEEZER] Rangos del bloque deezer_rescue. La ARL
    // NUNCA va en config.json: vive dentro de Deemix (su Settings).
    // Si alguien la escribe aquí, el arranque falla a propósito.
    const dz = this.#config.deezer_rescue ?? {};
    if (dz.arl !== undefined && String(dz.arl).trim() !== "") {
      errors.push(
        "deezer_rescue.arl no debe ir en config.json: la ARL vive dentro de Deemix (su Settings), no en este archivo ni en logs",
      );
    }
    const dzCount = Number(dz.search_count);
    if (!Number.isInteger(dzCount) || dzCount < 1 || dzCount > 10) {
      errors.push(
        `deezer_rescue.search_count inválido: ${dz.search_count} (usa un entero 1-10)`,
      );
    }
    const dzBitrate = Number(dz.min_bitrate_kbps);
    if (!Number.isInteger(dzBitrate) || dzBitrate < 96 || dzBitrate > 320) {
      errors.push(
        `deezer_rescue.min_bitrate_kbps inválido: ${dz.min_bitrate_kbps} (usa un entero 96-320)`,
      );
    }
    const dzAttempts = Number(dz.max_download_attempts);
    if (!Number.isInteger(dzAttempts) || dzAttempts < 1 || dzAttempts > 3) {
      errors.push(
        `deezer_rescue.max_download_attempts inválido: ${dz.max_download_attempts} (usa un entero 1-3)`,
      );
    }
    const dzTimeout = Number(dz.timeout_ms);
    if (!Number.isInteger(dzTimeout) || dzTimeout < 60_000 || dzTimeout > 900_000) {
      errors.push(
        `deezer_rescue.timeout_ms inválido: ${dz.timeout_ms} (usa un entero 60000-900000)`,
      );
    }
    const dzMaxRun = Number(dz.max_downloads_per_run);
    if (!Number.isInteger(dzMaxRun) || dzMaxRun < 0 || dzMaxRun > 300) {
      errors.push(
        `deezer_rescue.max_downloads_per_run inválido: ${dz.max_downloads_per_run} (usa un entero 0-300, 0 = sin tope)`,
      );
    }
    if (typeof dz.container !== "string" || dz.container.trim() === "") {
      errors.push("deezer_rescue.container inválido: usa el nombre del contenedor Deemix (p. ej. \"deemix\")");
    }
    if (
      dz.arl_installed_at !== undefined &&
      String(dz.arl_installed_at).trim() !== "" &&
      !/^\d{4}-\d{2}-\d{2}$/.test(String(dz.arl_installed_at).trim())
    ) {
      errors.push(
        `deezer_rescue.arl_installed_at inválido: ${dz.arl_installed_at} (usa la fecha en que pegaste la ARL en Deemix, "YYYY-MM-DD", nunca el valor de la ARL)`,
      );
    }
    const dzValidDays = Number(dz.arl_valid_days);
    if (!Number.isInteger(dzValidDays) || dzValidDays < 30 || dzValidDays > 180) {
      errors.push(
        `deezer_rescue.arl_valid_days inválido: ${dz.arl_valid_days} (usa un entero 30-180)`,
      );
    }
    const dzWarnDays = Number(dz.arl_warn_days);
    if (!Number.isInteger(dzWarnDays) || dzWarnDays < 1 || dzWarnDays > 60) {
      errors.push(
        `deezer_rescue.arl_warn_days inválido: ${dz.arl_warn_days} (usa un entero 1-60)`,
      );
    }
    if (typeof dz.music_dir !== "string" || dz.music_dir.trim() === "") {
      errors.push("deezer_rescue.music_dir inválido: usa la carpeta de música de Deemix (p. ej. \"~/deemix/music\")");
    }

    // [#ORQUESTADOR-PARALELO] Rangos del bloque orchestrator. La
    // ARL tampoco va aquí: cualquier clave de credencial bajo
    // orchestrator es error duro, igual que en deezer_rescue.
    const oc = this.#config.orchestrator ?? {};
    if (oc.arl !== undefined && String(oc.arl).trim() !== "") {
      errors.push(
        "orchestrator.arl no debe ir en config.json: la ARL vive dentro de Deemix (su Settings), no en este archivo ni en logs",
      );
    }
    for (const flag of ["parallel_evaluation", "tier2_enabled"]) {
      if (typeof oc[flag] !== "boolean") {
        errors.push(
          `orchestrator.${flag} inválido: ${oc[flag]} (usa true o false)`,
        );
      }
    }
    const ocThreshold = Number(oc.tier2_min_primary_failures);
    if (!Number.isInteger(ocThreshold) || ocThreshold < 1 || ocThreshold > 5) {
      errors.push(
        `orchestrator.tier2_min_primary_failures inválido: ${oc.tier2_min_primary_failures} (usa un entero 1-5)`,
      );
    }
    const ocTier2Tracks = Number(oc.tier2_max_tracks_per_run);
    if (!Number.isInteger(ocTier2Tracks) || ocTier2Tracks < 1 || ocTier2Tracks > 300) {
      errors.push(
        `orchestrator.tier2_max_tracks_per_run inválido: ${oc.tier2_max_tracks_per_run} (usa un entero 1-300)`,
      );
    }
    const ocAttempts = Number(oc.max_download_attempts_per_track);
    if (!Number.isInteger(ocAttempts) || ocAttempts < 1 || ocAttempts > 2) {
      errors.push(
        `orchestrator.max_download_attempts_per_track inválido: ${oc.max_download_attempts_per_track} (usa un entero 1-2)`,
      );
    }
    if (typeof oc.ledger_path !== "string") {
      errors.push(
        `orchestrator.ledger_path inválido: ${oc.ledger_path} (usa una ruta o "" para el default)`,
      );
    }

    if (errors.length) {
      throw new AppError(
        `Config inválido:\n  - ${errors.join("\n  - ")}`,
        "INVALID_CONFIG",
      );
    }
  }

  // [#PUBLICA-MUSICA] Resuelve paths.music y paths.log.
  // Música: el config explícito manda siempre; si el usuario no pone
  // nada, se detecta la carpeta real del sistema (XDG/localizada/
  // Termux, ver src/utils/musicDir.js) y se usa <detectada>/Spotify;
  // si no se detecta ninguna, el default ~/Music/Spotify.
  // Antes se creaba el default con mkdirSync sin mirar nada, y en un
  // sistema con locale español aparecía un ~/Music nuevo junto al
  // ~/Música real del usuario.
  // Logs: el config explícito manda; si no, <music>/logs, anclado a la
  // raíz compartida (nunca dentro de una subcarpeta por playlist).
  // [#PUBLICA-LOG] Los valores del ejemplo (~/Music/Spotify y
  // ~/Music/Spotify/logs) se tratan como NO puestos: quien copió el
  // ejemplo sin editarlo no eligió esas rutas. Sin esto, un log del
  // ejemplo recreaba ~/Music solo para los logs aunque la música ya
  // viviera en ~/Música (bug reportado 2026-11-28).
  #normalizePaths() {
    const rawPaths = this.#rawUser.paths ?? {};
    const home = this.#detectDeps.homedir;
    const defaultMusic = path.join(home, "Music", "Spotify");
    const defaultLog = path.join(home, "Music", "Spotify", "logs");
    const isExplicit = (raw, def) =>
      typeof raw === "string" &&
      raw.trim() !== "" &&
      path.resolve(expandPath(raw, home)) !== path.resolve(def);

    let music;
    if (isExplicit(rawPaths.music, defaultMusic)) {
      music = expandPath(rawPaths.music, home);
    } else {
      const detected = detectSystemMusicDir(this.#detectDeps);
      music = detected ? path.join(detected, "Spotify") : defaultMusic;
    }
    fs.mkdirSync(music, { recursive: true });
    this.#config.paths.music = music;

    let log;
    if (isExplicit(rawPaths.log, defaultLog)) {
      log = expandPath(rawPaths.log, home);
    } else {
      log = path.join(music, "logs");
    }
    fs.mkdirSync(log, { recursive: true });
    this.#config.paths.log = log;

    // [#MEJORAS-7] Caché compartida: "" = no configurada → cae a
    // paths.log (comportamiento de hoy). Si hay ruta explícita, se
    // expande ~ y se resuelve a absoluta.
    const rawCache = rawPaths.cache;
    const cache =
      typeof rawCache === "string" && rawCache.trim() !== ""
        ? expandPath(rawCache.trim(), home)
        : log;
    fs.mkdirSync(cache, { recursive: true });
    this.#config.paths.cache = cache;

    // [#MEJORAS-19] Biblioteca local: "" = desactivado. Si hay ruta,
    // se expande ~ y se resuelve a absoluta; el mkdir lo hace la
    // copia al terminar el job, no la carga de config.
    const rawLocal = this.#config.server?.local_library_dir;
    this.#config.server.local_library_dir =
      typeof rawLocal === "string" && rawLocal.trim() !== ""
        ? expandPath(rawLocal.trim(), home)
        : "";

    for (const key of Object.keys(this.#config.paths)) {
      if (key === "music" || key === "log" || key === "cache") continue;
      const resolved = expandPath(this.#config.paths[key]);
      fs.mkdirSync(resolved, { recursive: true });
      this.#config.paths[key] = resolved;
    }
  }

  #normalizeTypes() {
    const c = Number(this.#config.concurrency);
    this.#config.concurrency = Number.isFinite(c) && c >= 1 ? Math.floor(c) : 2;

    const t = Number(this.#config.spotify.threads);
    this.#config.spotify.threads =
      Number.isFinite(t) && t >= 1 ? Math.floor(t) : 4;

    const q = Number(this.#config.deezer.quality);
    this.#config.deezer.quality = [1, 3, 9].includes(q) ? q : 3;

    const ltm = Number(this.#config.spotify.lyrics_timeout_ms);
    this.#config.spotify.lyrics_timeout_ms =
      Number.isFinite(ltm) && ltm > 0 ? ltm : 10000;

    const byProv = this.#config.spotify.lyrics_timeout_by_provider;
    if (!byProv || typeof byProv !== "object" || Array.isArray(byProv)) {
      this.#config.spotify.lyrics_timeout_by_provider = {};
    } else {
      const norm = {};
      for (const [k, v] of Object.entries(byProv)) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) norm[k] = n;
      }
      this.#config.spotify.lyrics_timeout_by_provider = norm;
    }

    // [#FIX] Normalizar los 3 nuevos timeouts
    const spotdlT = Number(this.#config.spotify.spotdl_timeout_ms);
    this.#config.spotify.spotdl_timeout_ms =
      Number.isFinite(spotdlT) && spotdlT > 0 ? spotdlT : 10 * 60_000;
    const probeT = Number(this.#config.spotify.spotdl_probe_timeout_ms);
    this.#config.spotify.spotdl_probe_timeout_ms =
      Number.isFinite(probeT) && probeT > 0 ? probeT : 30_000;

    const ytdlpT = Number(this.#config.spotify.ytdlp_timeout_ms);
    this.#config.spotify.ytdlp_timeout_ms =
      Number.isFinite(ytdlpT) && ytdlpT > 0 ? ytdlpT : 5 * 60_000;

    const cookiesT = Number(this.#config.spotify.cookies_extract_timeout_ms);
    this.#config.spotify.cookies_extract_timeout_ms =
      Number.isFinite(cookiesT) && cookiesT > 0 ? cookiesT : 60_000;

    // [#FIX-TOKEN] Normalizar retries del client token (ver DEFAULTS).
    const tokR = Number(this.#config.spotify.spotdl_token_retries);
    this.#config.spotify.spotdl_token_retries =
      Number.isFinite(tokR) && tokR >= 1 ? Math.floor(tokR) : 3;
    const tokD = Number(this.#config.spotify.spotdl_token_retry_delay_ms);
    this.#config.spotify.spotdl_token_retry_delay_ms =
      Number.isFinite(tokD) && tokD > 0 ? tokD : 5000;
    const botCooldown = Number(
      this.#config.spotify.bot_check_cooldown_ms,
    );
    this.#config.spotify.bot_check_cooldown_ms =
      Number.isFinite(botCooldown) && botCooldown > 0
        ? Math.min(Math.floor(botCooldown), 6 * 3600_000)
        : 30 * 60_000;

    const cb = this.#config.spotify.lyrics_circuit_breaker ?? {};
    this.#config.spotify.lyrics_circuit_breaker = {
      hard_threshold:
        Number.isFinite(Number(cb.hard_threshold)) &&
        Number(cb.hard_threshold) > 0
          ? Number(cb.hard_threshold)
          : 3,
      soft_threshold:
        Number.isFinite(Number(cb.soft_threshold)) &&
        Number(cb.soft_threshold) > 0
          ? Number(cb.soft_threshold)
          : 15,
      cooldown_ms:
        Number.isFinite(Number(cb.cooldown_ms)) && Number(cb.cooldown_ms) >= 0
          ? Number(cb.cooldown_ms)
          : 5 * 60_000,
    };

    // [#FASE0-SIN-LETRA] 0 es valido (deshabilitado); basura -> 30d.
    const lmcTtl = Number(this.#config.spotify.lyrics_missing_cache_ttl_ms);
    this.#config.spotify.lyrics_missing_cache_ttl_ms =
      Number.isFinite(lmcTtl) && lmcTtl >= 0
        ? lmcTtl
        : 30 * 24 * 3600 * 1000;

    // [#NEW-OPT3] Normalizar TTL y max de known-failed-urls
    const kfuTtl = Number(this.#config.spotify.known_failed_urls_ttl_ms);
    this.#config.spotify.known_failed_urls_ttl_ms =
      Number.isFinite(kfuTtl) && kfuTtl > 0 ? kfuTtl : 30 * 24 * 3600 * 1000;

    const kfuMax = Number(this.#config.spotify.known_failed_urls_max);
    this.#config.spotify.known_failed_urls_max =
      Number.isFinite(kfuMax) && kfuMax >= 1 ? Math.floor(kfuMax) : 500;

    // [#NEW-SPOTDL-SKIP] Normalizar flag booleano. Aceptamos true/false,
    // "true"/"false", 1/0 y "1"/"0" para tolerar config.json escrito a
    // mano. Cualquier otro valor cae a false (default seguro: usar spotdl).
    const rawUsd = this.#config.spotify.use_spotdl_download;
    this.#config.spotify.use_spotdl_download =
      rawUsd === true || rawUsd === "true" || rawUsd === 1 || rawUsd === "1";

    // [#FIX-IPV4] Normalizar flag booleano (mismo patrón que
    // use_spotdl_download). Solo true/"true"/1/"1" activan
    // --force-ipv4; cualquier otro valor lo desactiva.
    const rawEnrich = this.#config.spotify.enrich_metadata_deezer;
    this.#config.spotify.enrich_metadata_deezer = !(
      rawEnrich === false || rawEnrich === "false" || rawEnrich === 0 || rawEnrich === "0"
    );

    const rawF4 = this.#config.spotify.force_ipv4;
    this.#config.spotify.force_ipv4 =
      rawF4 === true || rawF4 === "true" || rawF4 === 1 || rawF4 === "1";

    // [#MEJORAS-4+16] Normalizar limites del job (ver DEFAULTS y
    // server/lib/limits.js): entero >= 1 o default.
    const mpt = Number(this.#config.server?.max_playlist_tracks);
    this.#config.server.max_playlist_tracks =
      Number.isInteger(mpt) && mpt >= 1 ? mpt : 300;
    const jto = Number(this.#config.server?.job_timeout_ms);
    this.#config.server.job_timeout_ms =
      Number.isFinite(jto) && jto >= 1 ? jto : 360 * 60_000;
    const mjm = Number(this.#config.server?.max_job_mb);
    this.#config.server.max_job_mb =
      Number.isInteger(mjm) && mjm >= 1 ? mjm : 2048;
    const mfd = Number(this.#config.server?.min_free_disk_mb);
    this.#config.server.min_free_disk_mb =
      Number.isInteger(mfd) && mfd >= 1 ? mfd : 256;
    const cto = Number(this.#config.server?.cover_timeout_ms);
    this.#config.server.cover_timeout_ms =
      Number.isFinite(cto) && cto >= 1 ? cto : 10_000;
  }

  get(key, fallback) {
    const value = key.split(".").reduce((o, p) => o?.[p], this.#config);
    return value ?? fallback;
  }

  // [#FASE4-M13] Avisos de claves desconocidas (ver #validate).
  // Los loguea el run() al arrancar; Config no importa el logger.
  getWarnings() {
    return [...this.#warnings];
  }
}

// [#FIX-TESTS] Sin instancia eager. Antes, `export default new Config()`
// corría al importar el módulo: leía config.json (lanzaba si faltaba) y
// creaba los directorios de música/logs. Eso impedía importar CUALQUIER
// módulo que dependiera de config en un test sin un config.json válido.
// Ahora la instancia se crea bajo demanda con getConfig(); los módulos
// puros (scoring, URLs, utils) ya no arrastran ese side effect.
export { deepMerge };

let _defaultConfig = null;
export function getConfig() {
  if (!_defaultConfig) _defaultConfig = new Config();
  return _defaultConfig;
}

export default getConfig;