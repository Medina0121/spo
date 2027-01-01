# download-spo

CLI en Node.js para descargar música desde Spotify: la pista **correcta**, en la mejor calidad gratuita posible, con metadatos completos y letra sincronizada (`.lrc`).

**Regla del proyecto: todo gratis.** Nada de cuentas premium ni servicios de pago. Si una función exige pagar, no entra (o se capa a la versión gratuita).

## Cómo funciona

1. Lee la metadata sin spotdl: playlist vía Pathfinder con el token anónimo del embed público, álbum/track desde la entidad embed (artista, título, álbum, duración, portada, fecha, track/disco). `spotdl save` queda solo como fallback si esa ruta falla, porque con credenciales compartidas se rate-limita y cuelga minutos por bloque.
2. Descarga el audio: por defecto con `yt-dlp` buscando en YouTube (spotdl download está deshabilitado por defecto, ver `spotify.use_spotdl_download`).
3. Si la pista no se encuentra, la busca con scoring estricto (ver "La pista correcta").
4. Si YouTube no la entrega, el **orquestador paralelo** evalúa en paralelo YouTube y Deezer por pista y el sistema decide quién descarga (ver "Orquestador paralelo"); SoundCloud entra solo como segundo nivel para pistas con 2+ fallos de los primarios. Todo apagado por defecto: con los rescates apagados el comportamiento es el de siempre.
5. Opcionalmente, mejora la calidad con Deezer (**deshabilitado por defecto**, ver "Deezer").
6. Busca la letra sincronizada en qqmusic → lrclib → netease y la guarda como `.lrc`.
7. Escribe un reporte JSON en `last-run.json`.

## Requisitos

- Node.js 22.13+ y pnpm
- Python 3.10+ con:
  - `pip install spotdl`
  - `pip install yt-dlp` (o el binario `yt-dlp`)
  - `pip install mutagen` (obligatorio para el re-etiquetado; o `python3 -m pip install -r requirements.txt`)
- `ffmpeg` **y** `ffprobe` en el PATH (el paquete `ffmpeg` de Debian/Ubuntu/Fedora/Termux trae ambos; comprueba con `ffmpeg -version && ffprobe -version`). Sin `ffmpeg`, yt-dlp/spotdl no extraen ni convierten audio. Sin `ffprobe`, spo descarga degradado: no verifica duración/códec/bitrate ni mide calidad (`quality.bitrateKbps: null`, `FFPROBE_UNAVAILABLE` en capabilities/reporte), nunca inventa el dato.

## Instalación

```bash
pnpm install
cp .env.example .env   # y rellena tus valores (ver abajo)
```

> El `.env` real **nunca** se commitea (está en `.gitignore`).

### Instalación en Fedora

```bash
sudo dnf install python3-pip ffmpeg
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
pnpm install
cp config.example.json config.json   # y ajusta rutas si hace falta
```

Notas:
- En Fedora el binario es `python3`, no `python`: spo lo resuelve solo
  (`spotify.python_executable`, con fallback `python3 → python → py`),
  pero el `.venv` se crea con `python3 -m venv`.
- `config.json` es local de cada máquina (está en `.gitignore`): no se
  commitea. Parte de `config.example.json`.
- `pnpm install` regenera `pnpm-lock.yaml` (que hoy no incluye
  `express`/`archiver`): tras instalar en Fedora, commitea el lock
  resultante.

### Instalación en Windows

```powershell
py -m venv .venv
.venv\Scripts\activate
py -m pip install -r requirements.txt
pnpm install
copy config.example.json config.json
```

El ejecutable de Python se resuelve solo (`py` es el último fallback).
Node.js 22.13+ se descarga desde nodejs.org.

### Instalación en Termux (Android)

```bash
pkg install nodejs python ffmpeg
pip install -r requirements.txt
pnpm install
cp config.example.json config.json
```

Notas:
- En Termux el ejecutable de Python es `python` (así viene por defecto en `spotify.python_executable`).
- La música va a la carpeta compartida de Android: corre `termux-setup-storage` una vez y deja que spo detecte `~/storage/music` (ver "Dónde cae cada descarga"). Sin eso, la música cae en la carpeta de la app.
- Si `pkg` no trae `pnpm`, instálalo con `npm i -g pnpm`.

### Instalación en Kali / Debian / Ubuntu

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install nodejs python3-pip ffmpeg
ffmpeg -version && ffprobe -version
python3 -m venv .venv
source .venv/bin/activate
python3 -m pip install -r requirements.txt
pnpm install
cp config.example.json config.json
```

Notas:
- El `nodejs` de apt en Debian estable es viejo y no cumple el mínimo (22.13+): por eso se instala Node 22 desde NodeSource. Otra opción es `nvm`.
- `pip install` directo en el sistema pide `--break-system-packages`; mejor usa el venv como arriba.

## Uso

```bash
# Una canción
node src/index.js https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC

# Una playlist entera
node src/index.js https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M

# Varias entradas (también valen URIs spotify:track:...)
pnpm start https://open.spotify.com/track/XXX https://open.spotify.com/album/YYY

# Forzar re-fetch de la lista (ignora el disco-caché de metadatos)
node src/index.js --refresh https://open.spotify.com/playlist/XXX
# Auditoría de biblioteca ya descargada (solo reporta, no toca nada)
node src/index.js --audit https://open.spotify.com/playlist/XXX
# Varias playlists, o toda la carpeta configurada sin URLs
node src/index.js --audit https://open.spotify.com/playlist/XXX https://open.spotify.com/playlist/YYY
node src/index.js --audit
# Autocorrección explícita: aparta lo accionable a .bak (nunca borra)
# y re-descarga con el motor actual. Antes de tocar nada imprime el
# plan (qué se aparta/descarga y por qué); si la re-descarga no trae
# reemplazo, el original se restaura solo a su nombre y se aclara que
# esa pista no se pudo recuperar/mejorar (nadie renombra .bak a mano).
node src/index.js --audit --fix https://open.spotify.com/playlist/XXX
# Selectiva por categoría (cada bandera implica --fix, exige --audit
# y URLs; se pueden combinar):
#   --fix-durations      duraciones distintas media y alta
#   --fix-durations-all  también las baja (posibles intros de video)
#   --fix-lyrics         .lrc ausente/plana/inválida/de otra versión,
#                        sin tocar el audio si está bien; re-busca
#                        aunque la caché de sin-letra la tenga marcada
#   --fix-quality        bitrate pobre
#   --fix-silence        recorta silencio casi total en bordes (aparte, sin re-descargar)
node src/index.js --audit --fix-durations --fix-lyrics https://open.spotify.com/playlist/XXX
# Vigía: reconcilia playlists seguidas, descarga solo lo nuevo/faltante
node src/index.js --watch https://open.spotify.com/playlist/XXX
node src/index.js --watch   # sin URLs usa watch.playlists de config.json
```

La auditoría compara la metadata esperada de Spotify contra los archivos en disco y reporta en consola y en `logs/audit-report.json`: archivo ausente, posible otra canción, invitado feat. no pedido, duración distinta, bitrate/códec pobre medido con ffprobe, mix no pedido, `.lrc` ausente/plano/inválido/de otra versión y, si `fpcalc` (Chromaprint) está instalado, duplicados por huella acústica entre carpetas y conflictos ISRC↔huella con cobertura ISRC de la biblioteca (solo reporte: la huella nunca entra a `--fix`; sin `fpcalc` la auditoría sigue con aviso). Las huellas se cachean en `fingerprint-cache.json` junto a los demás cachés. También reporta sospecha de fuente pobre por espectro (`espectro-fuente-pobre`, ver `spectrum.enabled`), solo reporte y fuera de `--fix`. Sin URLs audita toda la carpeta contra sí misma (calidad, letra, descalces nombre/tags), sin poder saber si un feat. era pedido, y sin URLs no autocorrige nada. `--fix` solo corrige lo accionable sin ambigüedad (ausente, otra canción, invitado no pedido, mix, corrupto, duración alta, `.lrc` de otra versión en alta); duraciones media/baja, letras y bitrate pobre piden su bandera selectiva porque pueden ser legítimos (intro de video, instrumental sin letra, fuente pobre que re-descargar no mejora). Código de salida de `--audit`: `0` sin hallazgos alta/media, `2` con hallazgos, `1` error fatal. Límite: nombre/tags re-etiquetados desde Spotify pueden esconder otra grabación con la misma duración; eso no se detecta sin escuchar el audio.


### Modo vigía (`--watch`)

Reconciliación one-shot de las playlists seguidas contra tu biblioteca local: no es un daemon ni trae scheduler, se corre a mano o desde cron/systemd timer/Termux y termina. Recuerda en `logs/watch-state.json` qué pistas vio en cada playlist; en cada corrida descarga solo las nuevas, las que falten en disco y los reintentos vencidos (con reutilización entre carpetas), y si no hay cambios termina tras leer la metadata, sin reprocesar letras ni calidad de toda la biblioteca. Las pistas quitadas de Spotify se reportan una vez y el archivo local **nunca** se borra. Una pista que falla (SABR, rate-limit, sin match) entra en backoff de 1, 3 y 7 días y luego semanal: no se reintenta en cada corrida del cron. Si Spotify no responde, el estado de esa playlist queda intacto. La primera corrida siembra el estado y solo descarga lo que falte. Resumen en consola y `logs/watch-report.json`; exit `0` sin fallos, `1` con fallidas o errores de metadata. No se combina con `--audit`/`--fix`. Todavía no hay vigía en el servidor ni upgrade automático de fuente/calidad.

Programarlo (ejemplos; ajusta rutas y horario):

```cron
# cron: diario 03:17
17 3 * * * cd /ruta/a/spo && pnpm start --watch >> /ruta/a/spo/watch.log 2>&1
```

```ini
# systemd: spo-watch.service + spo-watch.timer (OnCalendar=daily)
[Service]
Type=oneshot
WorkingDirectory=/ruta/a/spo
ExecStart=/usr/bin/pnpm start --watch
```

En Termux sirve cualquier programador que corra el comando (p. ej. cron si lo tienes instalado): `cd ~/spo && pnpm start --watch`.

Al final de cada corrida se imprime el reporte de calidad medido con ffprobe sobre el archivo final (no el estimado de búsqueda): bitrate/códec de lo descargado en la corrida, distribución ≥140 / 130–139 / 110–129 / <110 kbps, promedio y mediana, peor pista, opus vs mp4a/aac, letras sincronizadas/planas/ausentes, enriquecidas ISRC/género, fallidas con motivo y estado de la biblioteca. El detalle por pista queda en `logs/quality-report.json` y un resumen compacto en `last-run.json`. Sin ffprobe se reporta sin bitrate, no se inventa.

Códigos de salida: `0` = todas las pistas tienen archivo; `1` = alguna pista sin archivo, o no se pudo leer la metadata de ninguna entrada, o error fatal. Un run que no descarga nada **no** reporta éxito.

## Variables de entorno (`.env`)

| Variable | Para qué | ¿Obligatoria? |
|---|---|---|
| `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` | App gratuita de Spotify | No (hoy no se usan, ver "Credenciales") |
| `CLAVE_ARL` | Cookie ARL de Deezer (cuenta gratuita) | Solo si activas Deezer |
| `SPOTIFY_PROXY_URL` | Proxy local para las letras | Solo si usas proxy |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | No (default `info`) |

## Configuración (`config.json`)

Los valores importantes:

- `concurrency`: tareas en paralelo en la fase principal (default `2`).
- `spotify.threads`: threads de spotdl por tarea (default `4`).
- `spotify.format`: `opus` (recomendado, pass-through sin re-encode), `mp3`, `m4a`, `ogg`, `flac`.
- `spotify.bitrate`: `"disable"` (pass-through, sin re-encode) o `"192k"`, `"320k"`. Se pasa tal cual a yt-dlp.
- `spotify.use_spotdl_download`: `false` por defecto. Cuando es `false`, no se invoca `spotdl download` y **todas** las pistas se resuelven vía yt-dlp con búsqueda. Ahorra ~1:30–2 min por run cuando spotdl no aporta nada.
- `spotify.sync_metadata`: `false` por defecto. Si es `true`, corre `spotdl meta` por archivo (20 s c/u). Tras 3 timeouts seguidos, el sync se deshabilita 7 días (ver `logs/meta-sync-failures.json`).
- `spotify.yt_dlp_args`: argumentos extra para yt-dlp (cookies, fragmentos, etc.). Hay denylist: `--exec`, `--config-location`, `--batch-file`, `--cookies` (archivo), `--remote-components`, `--plugin-dirs`, `--postprocessor-args`, `--downloader-args` y `--proxy` se rechazan con error de config. `--cookies-from-browser` y `--downloader`/`--external-downloader` (aria2c) sí están permitidos.
- `spotify.bot_check_cooldown_ms`: `1800000` (30 min) por defecto, máx. 6 h. Es la base del cooldown por salida (ver "Salidas de YouTube"): al primer bot-check de una salida, su espera escala desde este valor duplicando hasta 6 h; el pool completo tiene un mínimo de 2 h y una sola hora de reintento para todas las salidas. Las pistas afectadas quedan con `reasonCode: YOUTUBE_EGRESS_LIMITED` (código viejo `YOUTUBE_BOT_CHECK`) y `retryAfterSec`; reintenta solo las faltantes tras la espera.
- `youtube.po_token.provider`: `"auto"` por defecto (también `"off"`/`"http"` o una URL loopback), `youtube.po_token.url`: `"http://127.0.0.1:4416"`. spo sondea `/ping` con timeout corto y caché, comprueba el plugin en el mismo entorno que yt-dlp (módulo Python o plugin-dir si es binario standalone) y solo entonces pasa `--extractor-args youtubepot-bgutilhttp:base_url=...` a búsqueda, probe y descarga. Nunca ve ni loguea el token. Solo se aceptan URLs `http` loopback porque el proveedor no tiene autenticación. Sin proveedor/plugin degrada al comportamiento anterior. En Debian sin Docker: `sudo ./scripts/install-po-token-debian.sh --spo-dir ~/spo` instala bgutil provider+plugin 2.0.2 fijados, servicio systemd solo en `127.0.0.1:4416`, ffmpeg y la config `auto`; autodetecta el Python real de yt-dlp como usuario del servicio (config, venv/pipx, shebang de `yt-dlp`/`spotdl`, `~/.local/bin`, PATH/ExecStart de systemd) y alinea `spotify.python_executable`, o deja el wheel del plugin en `~/.config/yt-dlp/plugins/` y `spotify.yt_dlp_executable` si yt-dlp es standalone. Siempre reinicia spo y verifica MainPID + `/api/capabilities`. Requiere Node >=22 y yt-dlp >=2025.05.22. Un PO token ayuda a parecer cliente legítimo, pero no garantiza vencer un bloqueo duro de IP/sesión.
- `youtube.proxy_url`: `""` por defecto (directo). Proxy local opcional solo para yt-dlp, p. ej. Cloudflare WARP en modo proxy: `"socks5h://127.0.0.1:40000"`. Solo loopback con puerto, sin credenciales; se aplica a búsqueda Music/ytsearch, probe, descarga, clientes alternos, pool y spotdl. Si no responde, error `YOUTUBE_PROXY_UNAVAILABLE` sin caer a directo. Con proxy se ignora descargador externo aria2c/ffmpeg de `yt_dlp_args` porque puede no heredar SOCKS y mezclar IPs; ffmpeg de extracción/postproceso sigue local. Instalador opcional Debian: `sudo ./scripts/install-warp-proxy-debian.sh --spo-dir ~/spo` fija `mode proxy` y puerto antes de conectar, verifica `warp=on`, ruta/DNS intactos y capabilities; nunca túnel completo. La IP WARP compartida también puede estar marcada: es prueba reversible, no garantía.
- `youtube.egress_min_interval_ms`: `20000` (20 s) por defecto. Intervalo mínimo entre intentos por salida.
- `youtube.egress_budget_per_hour`: `60` por defecto. Tope de intentos por salida y por hora.
- `youtube.egress_state_path`: `""` por defecto. Estado persistente de las salidas (`youtube-egress.json`); en el servidor cae en la carpeta de log. El estado sobrevive a reinicios: el cooldown no se pierde al reiniciar spo.
- `youtube.po_token.player_client`: `"auto"` por defecto (también `"default"` o `"mweb"`). Con `auto`, yt-dlp usa su cliente por defecto, que puede no pedir PO token; con `mweb`, el cliente sí lo pide (ver "PO token y Deno"). Solo se cambia con decisión explícita: `mweb` no es gratis en diciembre de 2026, sus formatos pueden salir SABR-only sin URL descargable.
- `orchestrator`: bloque del orquestador paralelo (ver "Orquestador paralelo"). `enabled: false` por defecto. `parallel_evaluation: true`, `tier2_enabled: true`, `tier2_min_primary_failures: 2`, `tier2_max_tracks_per_run: 50`, `max_download_attempts_per_track: 2`, `ledger_path: ""` (vacío = `logs/source-reliability.json`).
- `deezer_rescue`: bloque del rescate Deezer (ver "Rescate Deezer"). `enabled: false` por defecto. `container: "deemix"`, `music_dir: "~/deemix/music"`, `search_count: 5`, `min_bitrate_kbps: 128`, `max_download_attempts: 2`, `timeout_ms: 300000` (5 min por descarga), `max_downloads_per_run: 100`.
- **La ARL no va en `config.json`**: si `deezer_rescue.arl` u `orchestrator.arl` aparecen en el archivo, spo rechaza la config con error duro. La ARL vive dentro de Deemix (su Settings), nunca en este archivo, ni en logs ni en el repo.
- `spotify.force_ipv4`: `true` por defecto. Pasa `--force-ipv4` a yt-dlp en búsqueda, descarga y probeUrl. En redes con IPv6 roto (Infinitum) sin esto la búsqueda se cuelga 60 s y falla con 0 candidatos; ponlo en `false` solo si tu red tiene IPv6 sano y quieres desactivarlo.
- `spotify.enrich_metadata_deezer`: `true` por defecto. Recupera ISRC, género y compositor (que la metadata sin spotdl no trae) desde la API pública de Deezer, sin cuenta y solo lectura de metadata, no audio. Solo pistas a descargar con campos faltantes, match estricto (título sin palabras extra, sin invitado no pedido, artista y duración ±3 s) y caché en `logs/deezer-enrich-cache.json`. Si Deezer falla o no calza, los tags quedan como hoy. Ponlo en `false` para desactivarlo.
- `deezer.enabled`: `false` por defecto. Ver "Deezer".
- `spotify.spotdl_probe_timeout_ms`: timeout del probe de arranque `python -m spotdl --version` (default `30000`). En HDD viejo importar spotdl tarda ~9 s en caliente y más en frío; el éxito se cachea por proceso y no se re-prueba en cada job.
- `spotify.python_executable`: qué Python usar (`"python"` por defecto; en Fedora suele ser `python3`, se resuelve solo con fallback `python3 → python → py`). El instalador PO de Debian lo alinea con el Python que realmente importa `yt_dlp` como usuario del servicio.
- `spotify.yt_dlp_executable`: binario yt-dlp standalone opcional (`""` por defecto = `python -m yt_dlp`). Solo hace falta si no hay módulo `yt_dlp` usable; el plugin PO va entonces como archivo en el plugin-dir de yt-dlp.
- `watch.playlists`: URLs de playlist/álbum/track que el vigía (`--watch`) reconcilia cuando se corre sin URLs. Vacío por defecto.
- `source_reputation.enabled`: `true` por defecto. Reputación local de canales de YouTube aprendida de tus intentos reales (éxitos verificados, fallos, SABR, calidad pobre medida) en `logs/source-reputation.json`: desempate acotado (±25, con decaimiento) entre candidatos de la misma versión; nunca rescata un mix/dúo/remix contra la versión correcta ni supera el umbral de aceptación. Un candidato que el probe marca SABR se degrada al final de la cola y solo se intenta con clientes alternos (`tv_embedded`/`default`) si ningún descargable funciona; la predicción sola no se registra como SABR, solo el resultado real tras alternos. Bot-check ("sign in to confirm you're not a bot"), rate-limit y abort no se registran: son muro de IP/sesión, no culpa del canal; y varios candidatos del mismo canal para una pista cuentan una sola muestra. En `false` no se ajusta ni se escribe el archivo.
- `whisper.enabled`: `true` por defecto, pero degrada si no hay binario/modelo. Si una pista de la corrida queda solo con letra plana (`.lyrics.txt`) y sin `.lrc`, spo transcribe el audio con [whisper.cpp](https://github.com/ggml-org/whisper.cpp) local y alinea la letra plana real contra la transcripción (Needleman-Wunsch con similitud fonética) para generar el `.lrc`. La transcripción solo aporta tiempos, nunca el texto: el modelo base confunde fonéticamente («jodan» por «lloran», medido en Termux el 20 dic 2026: pista de 296 s en 183 s con 4 hilos, 0.62× tiempo real). Autodetecta `~/whisper.cpp/build/bin/whisper-cli` y `~/whisper.cpp/models/ggml-base.bin`; en otro sitio se apunta con `whisper.binary`/`whisper.model`. Concurrencia 1 y tope `whisper.max_tracks_per_run` (3) para no convertir una playlist en horas; `whisper.min_coverage` (0.45) es la puerta anti-otra-versión: si la letra plana no calza con el audio, no se escribe `.lrc`. Nunca pisa un `.lrc` de proveedor y el generado se marca `[by:spo-whisper]`. Sin letra plana no se inventa letra desde la transcripción. Alcance por defecto `whisper.scope: "run"`: solo pistas descargadas, recuperadas o reutilizadas en esa corrida (en el servidor, solo lo del job); las existentes con letra plana se omiten y se cuentan en el log/reporte, para que una corrida de relleno no queme CPU en viejas. Biblioteca solo explícito: `--whisper-library` en una corrida normal, `--audit --fix-lyrics`, o `whisper.scope: "library"` en config.
- `spectrum.enabled`: `true` por defecto. Hallazgo de auditoría `espectro-fuente-pobre` (severidad baja, solo reporte): mide la caída de agudos con ffmpeg+FFT y marca la pista si la pendiente 14→20 kHz es menor que `spectrum.slope_threshold_db` (-30) **y** la caída 16→20 kHz menor que `spectrum.drop_threshold_db` (-8). Calibrado con una biblioteca real de 398 opus: marcó 2 y cazó 4/12 copias MP3-128 re-encodeadas; un re-encode desde opus 96 no se distingue. Solo corre en `--audit` (con URLs, solo las pistas auditadas), con caché en `logs/spectrum-cache.json` (la primera auditoría completa decodifica todo y tarda minutos; luego manda la caché). Nunca entra a `--fix` ni al scoring de candidatos. En `false` no se mide ni se escribe la caché.
- `silence.enabled`: `true` por defecto. Recorte de silencio casi total en los bordes (`silencedetect` a `silence.threshold_db`, -50 dB, mínimo `silence.min_seconds`, 2 s): solo se aplica explícito con `--audit --fix-silence [urls...]` (sin URLs, toda la biblioteca), nunca en una corrida normal. Deja `.bak` del original, verifica la duración recortada con ffprobe, desplaza el `.lrc` lo recortado al inicio y restaura todo si algo falla. Las intros musicales no son silencio a -50 dB y no se tocan.
- `library.reuse_local`: `true` por defecto solo en biblioteca local. Si la misma grabación ya vive en otra carpeta de playlist, spo la copia (con su `.lrc`) en vez de re-descargarla: por `song_id` registrado en `logs/identity-index.json` o, para biblioteca vieja sin índice, mismo artista+título con duración/tags compatibles y sin marcadores de versión (remix/live/acústica/etc. nunca por nombre). En jobs del servidor va apagado siempre: nunca se reutiliza entre jobs o usuarios ni se registran rutas temporales. Ponlo en `false` para desactivarlo también en local.
- `paths.music` / `paths.log`: dónde van la música y los logs/estado. Si no pones nada (o dejas los valores del ejemplo), spo detecta la carpeta real de música del sistema y los logs van a `<music>/logs`. Ver "Dónde cae cada descarga".

`config.json` no se commitea (está en `.gitignore`): copia `config.example.json` como punto de partida. El ARL de Deezer **no** va en `config.json`: usa la variable de entorno `CLAVE_ARL`.

### Concurrencia real

El número de `concurrency` **no** es el número de descargas simultáneas: cada tarea de la fase 1 corre spotdl con `threads` hilos, y yt-dlp usa sus propios fragmentos (`-N 4` en `yt_dlp_args`). Con `concurrency: 4` y `threads: 8` son hasta 32 descargas simultáneas contra YouTube. El run lo loguea al arrancar para que no haya sorpresas. Si te rate-limitean, baja `concurrency` y `threads` antes que tocar otra cosa.

## Dónde cae cada descarga

La música se organiza sola por colección:

- **Playlist / álbum / artista** → `<music>/Spotify/<Nombre>/` con todas sus pistas y sus `.lrc` al lado del audio. Dos playlists en un mismo run van a dos carpetas, sin mezclarse.
- **Track suelto** → plano en `<music>/Spotify/`, sin subcarpeta.
- El nombre de la carpeta es el nombre real de la playlist (sale de `spotdl save`; si las pistas no lo traen, se consulta el oEmbed de Spotify sin auth) sanitizado para Windows (`<>:\"/\\|?*` → `_`, máx. 100 caracteres).
- **Los logs, los cachés y el reporte** quedan en la raíz compartida (`<music>/Spotify/logs`), nunca dentro de una subcarpeta: `last-run.json`, `quality-report.json`, `metadata-cache.json`, `search-cache.json`, `known-failed-urls.json`, `lyrics-providers.json`, `lyrics-missing.json`, `cookies.txt`, `spotify-dl.log`.
- En el reporte (`last-run.json`), cada archivo se registra con su ruta relativa (`"In/Big Metra - Desnudate.opus"`) y cada job con su `collectionName`.

### Cómo se resuelve la carpeta de música

Si no pones `paths.music` en `config.json` (o lo dejas con el valor del ejemplo), spo detecta la carpeta real de música del sistema y usa `<detectada>/Spotify`:

1. `XDG_MUSIC_DIR` de `~/.config/user-dirs.dirs` (Linux).
2. La primera que exista: `~/Music`, `~/Música`, `~/Musica`, `~/music`.
3. En Termux: `~/storage/music` (requiere `termux-setup-storage`).
4. En Windows: `%USERPROFILE%\Music`.

En Fedora con locale español eso es `~/Música/Spotify`, no un `~/Music` nuevo. Si `paths.music` trae una ruta distinta al ejemplo, esa manda siempre. **Ojo:** los valores del ejemplo (`~/Music/Spotify` y `~/Music/Spotify/logs`) se tratan como "no puestos": copiar el ejemplo sin editarlo no te fija esas rutas. Y `paths.log`, si es el del ejemplo, sigue a la música resuelta en vez de recrear `~/Music` solo para los logs.

## La pista correcta (anti-mix)

El bug principal del proyecto era descargar **mixes** que nadie pidió. Ahora un candidato de YouTube solo se descarga si pasa TODAS estas reglas:

1. **No es un mix/compilación**: se rechazan títulos con `mix`, `megamix`, `DJ mix`, `compilation`, `full album`, `1 hour`, `playlist`, `nonstop`, `greatest hits`… salvo que el título pedido ya contenga esos términos.
2. **El artista coincide**: debe aparecer en el título o en el uploader del video.
3. **El título coincide**: al menos la mitad de las palabras significativas del título pedido están en el candidato.
4. **La duración coincide**: diferencia mayor a 90 s con la duración de Spotify = otra versión (mix, live, extendido).
5. **Score mínimo**: 40 puntos (un match exacto con duración ronda 150–200).

Si ningún candidato pasa, la pista queda como **no encontrada** en vez de descargar la pista equivocada. El fallback "clásico" (primer resultado de `ytsearch1` sin scoring) se eliminó por este mismo motivo: ahora el último intento también puntúa.

Además, cuando yt-dlp no devuelve el path del archivo, el fallback heurístico exige cobertura del título ≥ 60% **y** al menos una palabra del artista: antes bastaba una sola palabra del título y con 2 tareas concurrentes se agarraba el archivo de la otra pista.

### La fuente más oficial, no solo el mejor título

El título y la duración ya no bastan: un canal de letras puede clavar el título y la duración y aun así no ser la fuente correcta. Por eso cada candidato lleva un nivel de **autoridad del uploader** (ver `uploaderAuthority` en `YtDlpFallback.js`):

- **3 — canal propio del artista** (exacto, o con sufijo conocido: `Official`, `TV`, `VEVO`…). Gana +80 puntos.
- **2 — Topic / Vevo DEL artista** (`Shakira - Topic`, `ShakiraVEVO`): +40 / +25. Un Vevo de terceros (`EVRgreenhitsVEVO`) no recibe bonus: el nombre tiene que coincidir con el artista.
- **1 — el uploader menciona a un artista** (canal conjunto, p. ej. `Cachirulaa and Loojansito`): +25.
- **0 — tercero sin relación** (canales de letras, re-uploads): +0.

Y dos reglas que evitan que un re-upload gane por el título:

- **Penalización de letras (−80)**: si el título o el uploader contiene `(Letra)` / `(Lyrics)` y la autoridad es < 2, el candidato pierde 80 puntos. El lyric video **oficial** del artista no se penaliza.
- **Exención de BAD_TERMS para oficiales**: términos como `cover`, `audio` o `remix` ya no penalizan cuando la autoridad es ≥ 2. Antes el `El Perdedor (Cover Audio)` oficial de Maluma (49) perdía contra el `(Letra)` de LatinHype (160).

Además la búsqueda ya no se queda con la primera query que devuelve algo aceptable: los candidatos de **todas** las queries se juntan en un pool (sin duplicados) y la búsqueda solo para cuando el mejor aceptable es oficial (autoridad ≥ 2). Si la descarga del elegido falla, se prueba el siguiente aceptable del pool en vez de rendirse. Y hay una cuarta query (solo el título) para casos como `Fanática Sensual`, que no devolvía nada con las 3 queries anteriores.

Ejemplo real (corrida del 2026-11-09, antes → después): `Shakira, Maluma - Clandestino`: GOD LYRICS 135 → 55; audio oficial de Shakira 120 → 210; video oficial 117 → 207. El audio ahora viene del canal oficial.

Los mixes no se descargan por diseño: si de una pista solo existen versiones mix/compilación, queda como no encontrada y se reintenta en la próxima corrida. Ojo: si "mix" es parte del nombre del artista (Alu Mix, Uzielito Mix), no se veta: el nombre del artista se quita del título antes de juzgar.

## Letras y el proxy local

Las letras se buscan en qqmusic → lrclib → netease, con circuit breaker por proveedor (3 fallos duros seguidos = circuito abierto 5 min). Un "sin resultado" no abre el circuito: es la respuesta correcta para música sin letra publicada, y castigarlo dejaba pistas sin consultar. Si la primera búsqueda falla, se prueban variantes acotadas (artista principal, alias corto, título sin feat./remaster) de forma secuencial. El .lrc se repara (orden de timestamps, duplicados) y se valida contra la duración de la pista antes de guardarse como bueno.

Netease hoy devuelve `API code=50000005` y 0 éxitos en los logs reales (dic 2026): queda último, solo se intenta en la primera variante y su circuito se abre tras 3 fallos duros, para que no bloquee ni retrase. Si vuelve a funcionar, entra solo.

**El proxy:** QQMusic se caía en cada petición sin él. El proxy es un servicio **local que tú levantas** (por defecto `http://127.0.0.1:20808`, configurado en `spotify.proxy`) y solo se usa para qqmusic. Al arrancar, el programa hace un health-check TCP al proxy: si no responde, avisa con un mensaje claro y sigue (las letras intentan lrclib/netease). Si no tienes proxy, desactívalo en `config.json` (`spotify.proxy.enabled=false`) y quita `SPOTIFY_PROXY_URL` del `.env`.

En la web el proxy lo usa el servidor (ver "Proxy del servidor" en la sección Web): el mismo proxy de Arturo beneficia a todos los usuarios del despliegue, y el visitante no configura nada.

## Credenciales de Spotify (el bug de spotdl)

Las credenciales `SPOTIFY_CLIENT_ID` / `SPOTIFY_CLIENT_SECRET` **hoy no se usan**: spotdl tiene un bug interno y no las pasa a su librería al invocar `spotdl meta`, así que `spotdl meta` corre sin ellas. Antes se pasaban por argv (`--client-id ... --client-secret ...`), lo cual era inútil **y** peligroso: el secret quedaba visible con `ps` para cualquier proceso local. Se mantienen en config/`.env` por si la librería lo corrige en el futuro.

## Metadatos (siempre de Spotify)

El artista, título, álbum, año, número de pista y portada del archivo **siempre vienen de Spotify**, nunca del video de YouTube. Antes los tags del video se colaban: la descripción del canal de letras quedaba en `comment`, los keywords en `genre`, la fecha de subida del video en `date` y la URL de YouTube en `purl`.

Cómo funciona ahora:

- yt-dlp sigue incrustando los metadatos del video (`--embed-metadata`), pero el artista y el título se sobreescriben con los de Spotify (`--postprocessor-args ffmpeg:-metadata`).
- Después de descargar, `YtDlpFallback` re-etiqueta el archivo con **mutagen** (`src/utils/retag.py`, Python): borra TODOS los tags salvo la portada y escribe artista/título/álbum/fecha/número de pista desde Spotify. Si `cover_url` está disponible, descarga la portada de Spotify y la incrusta; si falla, conserva la portada que ya tenía el archivo. El re-etiquetado nunca tumba una descarga: si algo falla, avisa una sola vez y sigue.
- El fallback por URL (`urlFallbackPhase`) también re-etiqueta cuando identifica la pista de Spotify por el nombre del archivo.
- Requisito: `mutagen` instalado (`pip install mutagen`). Si no está, el programa avisa y descarga igual, pero sin el re-etiquetado.

### Por qué `sync_metadata` está apagado

`spotify.sync_metadata` sigue en `false`: el sync con `spotdl meta` se colgaba y no aportaba nada que el re-etiquetado no haga ya. El log ahora lo dice en nivel `info` (antes era `debug`, invisible). Y `meta-sync-failures.json` con `{"version": 1, "failures": 0, ...}` es simplemente el archivo base que se crea al arrancar: con el sync apagado no hay fallos que registrar, no es un error silencioso.

## Rate-limit de YouTube

YouTube rate-limitea las descargas por IP cuando se le pega muy seguido. En la corrida del 2026-11-09 eso tumbó 31 de 41 pistas sin archivo. El código ahora:

- Detecta el rate-limit en la salida de yt-dlp (`rate-limited`, `HTTP Error 429`, `Too Many Requests`).
- Al detectarlo, espera **90 s** (`spotify.rate_limit_sleep_ms`) y reintenta **una sola vez** ese vídeo. Si sigue, aborta la descarga de esa pista sin quemar más intentos ni queries: la pista reintenta en la próxima corrida (la caché de búsqueda dura 7 días).
- `yt_dlp_args` incluye `--sleep-interval 5`: 5 s de pausa entre descargas, que es lo que el propio yt-dlp recomienda cuando aparece el rate-limit.

Si te rate-limitean mucho, baja `concurrency` y `threads` (ver "Concurrencia real") y vuelve a correr más tarde. No hay forma gratuita de evitarlo del todo: es un límite de YouTube, no un bug del código.

## Bot-check de YouTube

Distinto del rate-limit: YouTube responde `Sign in to confirm you're not a bot` (a veces pidiendo cookies). Es un muro de IP/sesión del servidor, no que la pista no exista ni que el candidato sea otra versión. Al primer bot-check —en búsqueda de YouTube Music, ytsearch, probe o descarga del elegido— la salida queda limitada y el pool entero entra en cooldown (ver "Salidas de YouTube"): no se repite la búsqueda por la otra vía, no se prueba el siguiente candidato, no se cambia a clientes alternos (`tv_embedded`/`default`, que son solo para SABR), no se amplía el pool y no se usan cookies ni cuenta como rescate. Las pistas afectadas quedan con `reasonCode: YOUTUBE_EGRESS_LIMITED` (código viejo `YOUTUBE_BOT_CHECK`), mensaje humano y `retryAfterSec` en API, SSE, `last-run.json` y `quality-report.json`; la operación lo resume en `operation.reasonCode`/`operation.youtubeBotCheck` (parcial con entregas: `errorCode: OPERATION_PARTIAL`; sin entregas por bot-check: `errorCode: YOUTUBE_BOT_CHECK`). La caché de búsqueda no se invalida: el candidato era válido. Reintento seguro: espera el `retryAfterSec` y vuelve a pedir solo las faltantes (`refresh`/`repair download-missing`), sin borrar cookies ni cambiar de cuenta.

Desde el 19 dic 2026 hay una oleada de bot-check que bloquea antes de que el PO token importe: afecta también a IPs caseras, no solo a servidores. Un token PO sano no vence ese muro; lo que cambia el resultado es otra IP limpia (ver "Límites conocidos").

## Salidas de YouTube (egresses)

Cada salida es una identidad completa: proxy, PO token acuñado por esa misma salida, circuito y presupuesto propios. Hay dos salidas:

- `direct`: la IP del propio servidor, sin proxy.
- `warp`: Cloudflare WARP en modo proxy local (`socks5h://127.0.0.1:40000`), solo para yt-dlp, nunca túnel completo.

Reglas del pool (`src/utils/youtubeEgress.js`, estado persistente en `youtube-egress.json`):

- Un intento por salida y por trabajo; la concurrencia de YouTube es 1.
- Al bot-check de una salida, su espera escala desde `spotify.bot_check_cooldown_ms` (30 min por defecto) duplicando hasta 6 h.
- **El pool tiene un mínimo de 2 h**: si una salida repite el bot-check o el episodio ya ocurrió, todas las salidas quedan a la misma hora (`nextAttemptAt` único). No se alternan salidas cada pocos minutos.
- Presupuesto: `youtube.egress_budget_per_hour` (60 por defecto) y un intervalo mínimo entre intentos (`youtube.egress_min_interval_ms`, 20 s).
- Un éxito resetea el pool y los fallos.
- El job no se marca `failed` por un pool limitado: queda `waiting_window` con su hora y reintenta solo en la siguiente ventana (ver "waiting_window" en la sección del servidor). Solo cuando nada es reintentable por YouTube el job cierra `failed`.

El estado de las salidas se expone en `GET /api/capabilities` (`youtube.egresses[]` con `id`, `kind`, `state`, `nextAttemptAt`, `poAvailable`, `proxyConfigured`), sin IP, host ni proxy crudo.

## PO token y Deno

spo corre un proveedor local de PO token (bgutil 2.0.2) en `http://127.0.0.1:4416`, sin cuenta ni cookies: yt-dlp le pide el token cuando el cliente lo exige. El proveedor se sondea con `/ping`, se comprueba el plugin en el mismo entorno que yt-dlp y solo entonces se pasa `--extractor-args youtubepot-bgutilhttp:base_url=...` a búsqueda, probe y descarga. spo nunca ve ni loguea el token. Solo se aceptan URLs `http` loopback porque el proveedor no tiene autenticación.

- `youtube.po_token.player_client`: `"auto"` por defecto. Con `auto`, yt-dlp usa su cliente por defecto, que en yt-dlp 2026.12.12 puede no pedir PO token: el proveedor sano no prueba que el token se usara. Con `"mweb"`, el cliente sí pide PO token para GVS. `generationConfirmed` solo es `true` cuando una corrida imprime `Generating a... PO Token`; el resto del tiempo es `false` por diseño, aunque el proveedor esté sano.
- **mweb no es una cura**: en diciembre de 2026, con `mweb` el PO token por fin se genera, pero la descarga sigue fallando porque YouTube sirve formatos SABR-only sin URL descargable (`Some mweb client https formats have been skipped as they are missing a URL`). El PO no era el bloqueo.
- **JS runtime**: yt-dlp solo habilita Deno por defecto; Node requiere `--js-runtimes node` explícito. spo detecta el runtime (`deno --version`, `node --version`, `yt-dlp-ejs` en Python) y lo expone como `youtube.jsRuntime` en capabilities, con aviso si falta runtime o EJS. spo no instala nada. En el Debian, Deno 2.9.10 está en `/usr/local/bin/deno` y `yt-dlp-ejs 0.9.0` está instalado; sin Deno, probar `mweb` es otra prueba a ciegas.
- Instalador Debian (sin Docker): `sudo ./scripts/install-po-token-debian.sh --spo-dir ~/spo` instala bgutil provider+plugin 2.0.2 fijados, servicio systemd solo en `127.0.0.1:4416`, ffmpeg y la config `auto`; autodetecta el Python real de yt-dlp como usuario del servicio y alinea `spotify.python_executable`. Siempre reinicia spo y verifica MainPID + `/api/capabilities`.

## Vídeos SABR-only de YouTube

Algunos vídeos existen y son el candidato correcto, pero YouTube no entrega formatos de audio descargables (`Only images are available`) o falla el challenge de firma (nsig). El reporte los marca con el motivo `vídeo solo disponible en SABR, sin formatos de audio descargables` (código `YTDLP_SABR_ONLY`). No es un problema de scoring ni de red: reintentarlo con los mismos clientes no ayuda. Antes de rendirse, spo prueba un camino alterno acotado y sin cuenta: marca el SABR en el probe sin bloquear la selección, prueba clientes distintos (`tv_embedded` y `default` solos, una vez cada uno) y amplía el pool con hasta 3 queries extra bajo las mismas reglas estrictas; si todo falla, la pista queda como estaba. Opciones: instalar el canal nightly de yt-dlp (`pip install -U --pre "yt-dlp[default]"`) y reintentar, o esperar a que YouTube rote el challenge y correr de nuevo.

## Deezer (deshabilitado)

Deezer está **deshabilitado por defecto** (`deezer.enabled=false`) porque fallaba. Si lo reactivas algún día, ten en cuenta:

- **Calidad máxima gratuita: MP3_320.** FLAC (`quality: 9`) exige Deezer HiFi (de pago), así que el código lo baja automáticamente a 3 con un aviso.
- La búsqueda puntúa los 5 resultados (artista + título + duración) y solo acepta si artista y título coinciden. Antes tomaba el primer resultado a ciegas.
- La extensión del archivo depende de la calidad (`.flac` para FLAC, `.mp3` para MP3). Antes un FLAC quedaba guardado como `.mp3`.
- El original **no se borra** hasta verificar que el reemplazo es audio válido: extensión correcta, tamaño razonable (≥ 100 KB y no más chico que el original en proporción) y duración coherente (con ffprobe, si está disponible). Un MP3_128 más chico que el opus original es un downgrade, no un upgrade: se descarta y se conserva el original.

Para activarlo: `deezer.enabled=true` en `config.json` y `CLAVE_ARL` en el `.env`.

### Rescate Deezer (`deezer_rescue`, apagado por defecto)

Distinto del upgrade de arriba: el rescate descarga el audio completo de una pista que YouTube no pudo entregar, usando Deemix en Docker con la ARL de una cuenta gratuita de Deezer. Lo usa el orquestador paralelo (ver "Orquestador paralelo"); con `orchestrator.enabled=false` no corre.

- **Deemix**: contenedor `deemix` (imagen `ghcr.io/bambanah/deemix:latest`), web en el puerto 6595 solo en red local, carpetas `~/deemix/config` y `~/deemix/music`. **La ARL la pega el usuario en el Settings de Deemix, nunca en el repo, ni en el chat, ni en `config.json`** (si aparece ahí, spo rechaza la config). En la versión actual de Deemix, la ARL es la única forma de entrar (el login por email/contraseña ya no funciona). La ARL dura ~90–120 días y se invalida al cerrar sesión o cambiar la contraseña.
- **Búsqueda gratis, ARL solo para el ganador**: la búsqueda usa la API pública de Deezer (`api.deezer.com/search`), sin ARL: devuelve `readable`, `isrc`, duración y `title_version`. Solo el candidato ganador gasta la ARL (staging + commit solo del ganador). La puerta `readable` se aplica antes de puntuar: un track con `readable: false` no se descarga aunque la página diga la duración correcta (caso real: el track 78102439 de Animals marca 5:04 pero no es legible y Deemix sirvió el Radio Edit de 2:56 en su lugar; el correcto es el 2102633427, 304 s, `readable: true`).
- **Misma exigencia que YouTube**: duración ±2 s dura, ISRC distinto = otra grabación, versión exacta. Calidad: MP3 128 kbps de cuenta gratuita (verificado 131–134 kbps en las dos pistas de prueba). Verificación con ffprobe (mp3, ≥96 kbps de piso duro) y re-etiquetado con los datos de Spotify; la letra va por el bloque normal de letras.
- **Si el archivo ya existe, Deemix lo salta**: antes de llamar a Deemix, el módulo aparta el archivo existente a `music_dir/.spo-respaldo/` (rename atómico, mismo filesystem; sufijo con timestamp si ya hay un respaldo con ese nombre; la ruta queda en el log), Deemix descarga en fresco y spo reclama el archivo nuevo. Si la descarga falla, el viejo se restaura; si tiene éxito, el respaldo se queda (nunca se borra un archivo del usuario en silencio). El nombre esperado se prueba en dos variantes: estilo spo (`Las Manos Quietas - 85 Versión`) y estilo Deemix (`Las Manos Quietas (85 Versión)`, con el `title_version` entre paréntesis); si existen ambas, se apartan las dos. El módulo nunca reclama un archivo viejo: solo vale el de mtime posterior al inicio de la corrida.
- **Errores tipados, ninguno tumba el job**: `DEEZER_RESCUE_DISABLED`, `DEEMIX_DOWN`, `DEEZER_AUTH` (ARL expirada; el clasificador es provisional hasta capturar un stderr real con ARL inválida), `DEEZER_NO_MATCH`, `DEEZER_NOT_READABLE`, `DEEZER_RATE_LIMITED`, `DEEZER_SEARCH_FAILED`, `DEEZER_DOWNLOAD_FAILED`, `DEEZER_BAD_AUDIO`, `DEEZER_TIMEOUT`. `DEEMIX_DOWN` / `DEEZER_AUTH` / `DEEZER_RATE_LIMITED` son "dejar de intentar Deezer en esta corrida", no fallos por pista.
- El rescate queda marcado con `source: "deezer"` en los eventos, `deezerRescued` en el resumen y el registro durable en `logs/deezer-rescue.json`. El estado de Deemix se expone en capabilities (`deezer.enabled`, `available`, `containerRunning`, `reasonCode`, `checkedAt`, vía `docker inspect` + caché de 30 s, sin red y sin ARL).

Para activarlo: `"deezer_rescue": {"enabled": true, "container": "deemix", "music_dir": "~/deemix/music", "search_count": 5, "min_bitrate_kbps": 128, "max_download_attempts": 2, "timeout_ms": 300000}` en `config.json` y reiniciar spo.

**Aviso de vencimiento de la sesión**: la ARL dura ~90–120 días, así que spo avisa antes de que muera en silencio. Al pegar la ARL en Deemix, anota solo la fecha en `config.json`: `"arl_installed_at": "2026-12-25"` dentro de `deezer_rescue` (nunca el valor de la ARL). Con `arl_valid_days: 90` (estimación conservadora) y `arl_warn_days: 14`, el servidor avisa en el log al arrancar cuando falten 14 días o ya haya vencido la estimación, y lo expone en capabilities (`deezer.session.state`: `ok`/`expiring`/`expired`; S!Play lo muestra en lenguaje llano). Sin fecha configurada no hay aviso (`not-configured`). Al renovar la ARL en Deemix, actualiza `arl_installed_at` a la fecha nueva y reinicia spo. Ojo: cerrar sesión o cambiar la contraseña invalida la ARL antes de la estimación; eso se detecta al descargar (`DEEZER_AUTH`), no con la fecha.

## SoundCloud (segundo nivel, deshabilitado)

SoundCloud es la segunda fuente de audio, solo para pistas que los primarios (YouTube y Deezer) dejaron pendientes con varios fallos. Está **deshabilitado por defecto** (`soundcloud.enabled=false`): con el rescate apagado, el comportamiento es idéntico al de siempre.

- Sin login, sin cookies, sin cuenta: yt-dlp acuña su propio `client_id` y descarga los tracks públicos (160 kbps, mp3). La misma exigencia que YouTube: versión exacta, anti-mix y bitrate mínimo 128 kbps.
- Con el orquestador activado, SoundCloud es el **2º nivel**: entra en la misma corrida solo para pistas con `primaryFailures >= 2` (persistente, una vez por corrida; doble terminal en una corrida lo activa de inmediato; la espera de YouTube no cuenta), con su propio presupuesto (máx. 2 intentos, 50 pistas por corrida). Sin orquestador, corre como fase secuencial tras el fallback de YouTube, solo para pistas pendientes.
- DRM: si el track solo está con DRM (caso real: Las Manos Quietas 85 Versión), se salta ese candidato y se prueba el siguiente; si todos son DRM, la pista queda pendiente con el motivo `SOUNDCLOUD_DRM`, sin tumbar el job ni entrar en `waiting_window`.
- El rescate queda marcado con `source: "soundcloud"` en los eventos y `soundcloudRescued` en el resumen; el registro durable vive en `soundcloud-rescue.json` en la carpeta de log.

Para activarlo: `soundcloud.enabled=true` en `config.json` y reiniciar spo.

## Orquestador paralelo

Cuando `orchestrator.enabled=true`, la fase `parallel-orchestrator` (id 5, reemplaza a `search-fallback` + `soundcloud-rescue`) resuelve las pistas faltantes con una evaluación en paralelo por pista: YouTube y Deezer se evalúan a la vez, y el **sistema decide** quién descarga cada pista. SoundCloud queda como 2º nivel. La idea es que Deezer nunca robe ni bloquee una pista que yt-dlp podría haber descargado: si YouTube puede descargarla, YouTube la descarga.

- **Evaluación separada de descarga**: cada fuente devuelve un veredicto (evaluado/limitado/caído/auth/rate-limited/timeout/search-failed) con su mejor candidato, si es suficiente o solo aceptable, diferencia de duración y bitrate prometido. La evaluación tiene techo: 60 s YouTube, 30 s Deezer. Los veredictos de infraestructura no son candidatos: son "esta fuente no pudo evaluarse".
- **Regla de decisión** (`src/orchestrator/decision.js`, pura y testeable): entre suficientes, gana YouTube si su salida está sana; si ambos son suficientes y la fiabilidad de YouTube cayó por debajo de 0.5 mientras la de Deezer está en 0.8 o más, gana Deezer. Sin suficientes, gana el aceptable de menor diferencia de duración (empate ±1 s: mayor bitrate prometido; empate: YouTube si la salida está sana). Un aceptable nunca le gana a un suficiente. La fiabilidad solo desempata: nunca se suma al score del candidato.
- **Descargas serializadas, un solo commit**: las evaluaciones corren en paralelo, pero las descargas se serializan (una a la vez), cada fuente en su propio directorio temporal, y un solo commit atómico decide el archivo final. Si el ganador falla al descargar, se prueba el subcampeón en la misma corrida.
- **Puertas duras por fuente**: YouTube con sus 7 reglas anti-mix; Deezer con duración ±2 s e ISRC; SoundCloud con las mismas reglas que YouTube. Una pista solo se declara perdida cuando se agotan todos los niveles, con el motivo visible.
- **Ledger de fiabilidad** (`logs/source-reliability.json`, escritura atómica): éxitos e intentos por fuente y fallos primarios por pista (`primaryFailures`). La fiabilidad es éxitos/intentos en ventana; solo desempata, nunca contamina el scoring.
- **waiting_window con `youtubeRetryable`**: si una pista quedó pendiente solo porque la salida de YouTube está limitada (bot-check) y podría resolverse en la siguiente ventana, el job queda `waiting_window` con su hora y reintenta solo. Si nada es reintentable por YouTube, el job cierra `failed` aunque el resumen traiga un código de salida. El bot-check en la *descarga* de YouTube se clasifica como `YOUTUBE_EGRESS_LIMITED` con su ventana, no como `ALL_SOURCES_FAILED`.
- **Compatibilidad**: con el orquestador apagado, el pipeline es el de siempre (fases clásicas, SoundCloud secuencial si está activado). Los tracks viejos (sin `youtubeRetryable`) no cambian de forma.

Verificado en dispositivo el 27 dic 2026 con la playlist «Prueba de chillonas» (7 pistas): 7/7 con las dos faltantes rescatadas por Deezer (Animals 304 s, ~131 kbps; Las Manos Quietas 85 Versión 222 s, ~134 kbps) mientras YouTube seguía limitado; el PO token por fin se confirmó generado en esa corrida, pero la descarga con mweb siguió fallando por SABR-only.

## Tests

```bash
pnpm test   # node:test + node:assert, sin dependencias nuevas
```

Hay unos 969 tests (al 31 dic 2026; 6 fallos preexistentes y 1 skipped, ver abajo): scoring de candidatos (anti-mix **y autoridad del uploader**, con los casos reales de la corrida del 2026-11-09: Clandestino, La Temperatura, El Perdedor…), re-etiquetado de metadatos con mutagen (opus/mp3), `SpotifyUrl`, `classifyYtDlpFailure` y TTL de la blacklist, `deepMerge`, `sanitizeFileName`, scoring y verificación de Deezer, la cola con `AbortSignal` (el timeout mata al hijo de verdad), y resolución del ejecutable de Python (`python3 → python → py` con fallback y error claro), robustez (cancelación con signal, timeout con piso, SIGKILL, config corrupta, exit codes), refactor del orchestrator (`run()` con deps inyectados, denylist de `yt_dlp_args`, redacción del logger, rotación de log), Config (ejemplo válido, defaults, archivo ausente, detección de carpeta de música y valores del ejemplo) y empate en `selectBestCandidate`. La fase pública suma: detección de la carpeta de música del sistema, nombre real de la playlist (`list_name` de spotdl + oEmbed de respaldo), subcarpetas por colección (playlist/álbum/artista, `.lrc` junto al audio, track suelto plano) y `collectionName` en el reporte. La API web suma: ciclo crear → SSE → ZIP, `stripEmojis` (terminal cero emojis), seguridad (rate-limit, allowlist de URLs, validación de job id, headers, traversal, ZIP saneado), proxy del servidor (resolución env/config, health-check, línea emitida por job) y `buildJobReport` con subcarpetas. La Fase 7 suma: caché de metadatos por tipo de recurso (las listas de playlist/artist no usan disco-caché; `--refresh` fuerza re-fetch) y clasificación SABR-only de yt-dlp (`YTDLP_SABR_ONLY` con pista de nightly). El orquestador paralelo suma: regla de decisión pura (suficientes/aceptables, fiabilidad solo como desempate), ledger, evaluación con techo, runner-up, 2º nivel por `primaryFailures >= 2` y `waiting_window` con `youtubeRetryable`. El rescate Deezer suma: variantes de nombre esperado (estilo spo y estilo Deemix con versión entre paréntesis), move-aside a `.spo-respaldo/` con restauración al fallar y registro durable. El script manual de Deezer sigue en `pnpm test-deezer` (requiere `CLAVE_ARL` real y descarga de verdad).

Los 6 fallos son preexistentes y están identificados, no son regresiones: 2 en `metadata-cache` (el `onProgress` extra en el objeto que recibe `metadata.fetch`), 3 en `orchestrator-progress` (`No se encontró config.json` en el clon, que no trae `config.json`) y 1 flaky en `techo-busqueda-17` (pasa 12/12 aislado, falla a veces bajo carga en paralelo). Un séptimo fallo aparece en algunas corridas en este entorno (`splay-progreso-destino`, álbum aceptado, 400 en vez de 201); también falla en la base `93603f8`, así que es preexistente y no una regresión del trabajo nuevo.

Para que los tests existan, la config ya no se instancia al importar: `Config` se crea en `src/index.js` y se inyecta en `run()`. Los módulos puros no arrastran `config.json`.

## Servidor en el homelab (Debian)

El despliegue real de spo no es el `pnpm start:web` de desarrollo: es un homelab Debian con el servidor como servicio systemd `spo` en el puerto 3001, expuesto con Tailscale Funnel (HTTPS pública) y con código de acceso exigido en todas las rutas de la API.

- **Arranque**: `sudo systemctl start spo` (o `restart` tras un cambio). Estado: `systemctl is-active spo warp-svc bgutil-pot-provider` (los tres servicios: spo, el proxy WARP y el proveedor PO token). Los logs del servicio: `sudo journalctl -u spo --since "2026-12-27 10:40" --no-pager | tail -n 300`.
- **Actualizar**: en `~/spo`, `git fetch origin; git checkout <rama>; git pull --ff-only; git log --oneline -1` (verificar el commit esperado) y luego `sudo systemctl restart spo`. Nunca zips, siempre git pull.
- **Config del despliegue** (`~/spo/config.json`, local, no se commitea): lleva `orchestrator.enabled` y `deezer_rescue.enabled` cuando están activos, `youtube.po_token.player_client` y el `youtube.proxy_url` de WARP. El drop-in de la unidad systemd lleva las variables del despliegue expuesto: `Environment=SPO_ACCESS_CODE=...`, `Environment=SPO_REQUIRE_ACCESS_CODE=1` y `Environment=SPO_TRUST_PROXY=1`, luego `systemctl daemon-reload && systemctl restart spo`.
- **Apagado correcto**: `sudo systemctl stop spo` y luego `sudo systemctl poweroff` (o pulsación corta del botón). Mantener el botón 4–5 s es solo último recurso: el 19 dic 2026 un apagado así dejó el equipo en `grub rescue` y se recuperó a mano. El arreglo permanente (`sudo grub-install /dev/sda && sudo update-grub`) se hizo el 20 dic 2026 y el fallo de arranque volvió igual, así que no era solo configuración: SMART pasa con UDMA CRC en 7 (compatible con cable/contacto) y lo pendiente es cambiar el cable SATA antes de reiniciar con confianza. El respaldo del servidor fuera del disco ya existe.
- **Dónde vive cada cosa**: jobs en `server/data/jobs/<id>/` (salida + `state.json` + `spotify-dl.log` + `quality-report.json`); el estado de las salidas en `youtube-egress.json` en la carpeta de log; Deemix en `~/deemix/music` con sus respaldos en `~/deemix/music/.spo-respaldo/`.

### waiting_window: el job espera solo

Cuando YouTube limita todas las salidas, el job **no** se marca `failed`: queda `waiting_window` con su `nextAttemptAt` y el servidor lo reencola solo en esa hora (temporizador interno; cancelar un `waiting_window` sigue disponible). En la app el estado se ve como espera con su hora, no como fallo. El job solo cierra `failed` cuando ninguna pista pendiente es reintentable por YouTube (`youtubeRetryable: false` en todas). Si el servidor se reinicia con un job en `waiting_window`, el temporizador se reprograma al arrancar desde el estado persistido.

## Web

Interfaz web (React + Vite en `web/`, API Express en `server/`): pega la URL de una playlist o un track de Spotify, ve el progreso en vivo por SSE (terminal + estado por pista) y descarga un ZIP con el audio, los `.lrc` y `report.json`.

```bash
pnpm install            # raíz: express + archiver para el servidor
pnpm --dir web install  # frontend (solo la primera vez)
pnpm web:build          # construye web/dist (lo sirve el servidor en prod)
pnpm start:web          # http://localhost:3000
PORT=3001 pnpm start:web # otro puerto
SPO_ACCESS_CODE=tu-codigo pnpm start:web # exige header x-spo-access-code en /api (obligatorio si se expone fuera de casa; sin código, solo uso local)
```

Desarrollo del frontend (con hot reload, API por proxy — ver `web/vite.config.js`):

```bash
pnpm --dir web dev      # http://localhost:5173
```

### Endpoints

| Método | Ruta | Notas |
|---|---|---|
| POST | `/api/jobs` `{ url }` | 201 `{ id, status: 'queued', url, createdAt, position }`. 400 si la URL no es playlist/track de Spotify. |
| GET | `/api/jobs` | `[{ id, url, status, createdAt, summary\|null }]`, más recientes primero. |
| GET | `/api/jobs/:id` | Detalle: `tracks[]` (`title`, `artists`, `status` ok/failed/skipped/pending/downloading, `source` official/reupload/unknown, `lyrics`, `file`, `reason`), `summary` (`total`, `ok`, `failed`, `withLyrics`, `official`, `reuploads`), `error`. |
| GET | `/api/jobs/:id/events` | SSE (`line`/`track`/`status`/`done`/`error`). Al conectar reenvía lo ya ocurrido (replay) y luego sigue en vivo; heartbeat cada 15 s; al terminar el job envía `done` y cierra. |
| GET | `/api/jobs/:id/download` | ZIP `spo-<id>.zip` con audio + `.lrc` + `report.json`. 409 si el job no terminó; con el job en `failed`/`error` sirve lo parcial que haya en disco. |
| GET | `/api/jobs/:id/files/:name` | Archivo individual (`.opus` audio/ogg, `.mp3` audio/mpeg, `.m4a` audio/mp4, `.lrc` text/plain utf-8). 409 si el job no terminó; 404 para internos (`state.json`, `config.json`…) y path traversal. |

404 para job desconocido en todos los endpoints.

### API v2 (S!Play)

`GET /api/capabilities` (autenticado como toda `/api`) devuelve
`{ apiVersion: 2, operations, repairActions, features, limits, tools, youtube }`
con los límites vigentes. `tools` declara `ffmpegAvailable`/
`ffprobeAvailable`, versiones, `degraded`, `warnings` e
`installHint` reales del servidor; `youtube.botCheck` declara si el
circuito está abierto, su cooldown y `retryAfterSec`/`retryAt`; `youtube.egresses[]`
declara cada salida (`id`, `kind`, `state`, `nextAttemptAt`, `poAvailable`,
`proxyConfigured`) y `youtube.poToken` declara proveedor, versión, `playerClient`,
`generationConfirmed` y `poDiagnostics` (último intento, último token generado,
última salida y último cliente), sin exponer el token. `youtube.jsRuntime`
declara el runtime JS detectado (Deno/Node) y su aviso. `orchestrator` declara
si está activo, sus primarios (`youtube`, `deezer`) y su 2º nivel (`soundcloud`);
`deezer` declara si el rescate está activo, el contenedor, si Deemix corre
(vía `docker inspect`, sin red ni ARL) y `deezer.session` el vencimiento
estimado de la sesión desde `arl_installed_at`; `soundcloud` declara su config.
Capabilities no expone IP, host, proxy crudo, código de acceso ni ARL: es
solo diagnóstico y no hace llamadas a YouTube.

**Buscar (catálogo)**: `GET /api/search?q=&type=track|album|artist`,
`GET /api/search/album/:id`, `GET /api/search/artist/:id/top` y
`GET /api/search/chart` («Lo más escuchado»: top global de Deezer, con
caché de 30 min en el servidor y caché vieja de respaldo si Deezer falla)
(autenticados, 60/min por IP) consultan la API pública de Deezer, sin
credenciales de Spotify ni cuenta premium. Cada canción trae portada,
duración, ISRC y vista previa temporal de 30 s (firmada: se reproduce
al momento, nunca se guarda). Descargar una canción buscada es
`POST /api/jobs` con `{ "searchTrack": { deezerId, title, version,
artist, album, durationSec, isrc, coverUrl, clientOperationId } }`
(sin la preview; campos extra se rechazan): crea un job de pista
suelta que corre la misma fase paralela YouTube+Deezer con letra
`.lrc`, respeta el cupo de jobs activos y deduplica la misma canción
en curso. No hay streaming completo: solo la vista previa pública. `POST /api/jobs` acepta además del
clásico `{ url }`:

```json
{
  "url": "https://open.spotify.com/playlist/<id>",
  "apiVersion": 2,
  "operation": {
    "kind": "check | download | refresh | repair",
    "clientOperationId": "id-estable-del-cliente",
    "knownTracks": [{ "songId": "<id>", "audio": true, "lyrics": "synced | plain | none" }],
    "actions": [{ "type": "download-missing | lyrics | replace-audio", "songId": "<id>" }],
    "options": { "lyrics": true, "includePlainLyrics": true }
  }
}
```

- `check`: metadata fresca + plan/diff contra `knownTracks`
  (máx. 1000). No descarga audio ni busca letras.
- `refresh`: metadata fresca; descarga solo pistas nuevas o sin
  audio. Una pista presente sin letra no se toca (eso es `repair`).
- `repair`: solo las `actions` pedidas (máx. 100), validadas
  contra la metadata fresca. `lyrics` entrega `.lrc` o
  `.lyrics.txt` sin descargar audio; `replace-audio` descarga a la
  carpeta temporal del job y el cliente reemplaza su copia solo si
  el archivo llegó.
- `download`: todo, como el job clásico pero con tracks ricas.
- Idempotencia: mismo código + `clientOperationId` devuelve el job
  ya creado (`200`, `deduplicated: true`) mientras exista en el
  store (máx. 20 jobs / 7 días); reusar el id con otro payload
  (url/kind/knownTracks/actions/options) da `409`. Una operación
  activa idéntica (misma fuente, dueño, `kind` y payload) también
  se deduplica; con payload distinto se encola como job nuevo.
- Compatibilidad S!Play viejo: se acepta `clientOperationId`
  arriba (fuera de `operation`, si coincide), `knownTracks` con
  `audio: "present"|"missing"` y `lyrics: "missing"|"unknown"`
  (= `none`), `actions: []` fuera de `repair` y
  `options.deviceId` (se valida y se descarta, no se guarda).
- Detalle v2: `operation { kind, phase, plan, result, reasonCode, youtubeBotCheck, mediaTools }`,
  `collection { name, folder, kind, spotifyId, url }`, tracks con
  `songId/title/artists/album/durationSec/action/diff/localState/
  lyricsState (synced|plain|none|unknown)/files {audio, lyrics,
  plainLyrics} + alias lyricsFile/plainLyricsFile/plain/quality/
  reasonCode/retryAfterSec/progress`, fases `queued|metadata|plan|execute|done`
  y `summary.operation` separado del summary clásico. SSE suma
  `operation` y `plan` a los eventos de siempre (`metadata` es
  progreso de lectura, no la lista de pistas). Parcial v2:
  `status: failed` + `errorCode: OPERATION_PARTIAL` con lo que sí
  llegó en tracks/files. Bot-check: pista y operación con
  `YOUTUBE_BOT_CHECK` + `retryAfterSec`; si nada se entregó por ese
  muro, el job usa `errorCode: YOUTUBE_BOT_CHECK`. Fixture del contrato compartida con
  S!Play: `test/fixtures/splay-contract-v2.json`.
- El manifiesto `knownTracks`/`actions` vive solo en memoria: no
  se persiste ni se loguea. Para reanudar tras un reinicio se
  guarda solo el mínimo (`songId` + audio sí/no + estado de letra
  por pista, y las actions), sin títulos ni rutas del cliente.
- **Apagón/reinicio**: un job en curso o en cola no muere. Al
  arrancar, `running` vuelve a `queued` con `attempt+1` y
  `errorCode: SERVER_RESTARTED`, y la cola lo reanuda sola (el
  apagado limpio por SIGTERM hace lo mismo, ya no deja `error`
  terminal). Lo ya descargado queda en la carpeta del job y la
  importación del cliente es idempotente por ruta: reanudar no
  duplica archivos en la biblioteca. `waiting_window` reprograma
  su temporizador como siempre.
- **Tope de activos por dispositivo**: máximo
  `server.max_active_jobs_per_principal` jobs activos+en cola por
  principal (código de acceso; default 2) y
  `server.max_active_jobs_global` en total (default 6; env
  `SPO_MAX_ACTIVE_JOBS_PER_PRINCIPAL` / `SPO_MAX_ACTIVE_JOBS_GLOBAL`).
  Sin códigos todo es el principal local, un solo cubo. El rechazo
  es 429 con `TOO_MANY_ACTIVE_JOBS` o `SERVER_QUEUE_FULL` y mensaje
  llano; la idempotencia por `clientOperationId` no consume cupo.
- Varios códigos: `SPO_ACCESS_CODES` (separados por coma) suma
  códigos al `SPO_ACCESS_CODE` de siempre, uno por persona. Cada
  código es un dueño distinto: lista, detalle, cancelación, SSE,
  ZIP y archivos solo ven jobs propios (los ajenos dan 404). Los
  jobs creados antes de v2, sin dueño, no se exponen cuando hay
  códigos configurados.

### Cómo funciona por dentro

- **Cola de 1 en 1**: solo un job del motor corre a la vez; los demás esperan en `queued` con su `position`. Cada job tiene su carpeta en `server/data/jobs/<id>/` (salida + logs + `state.json` + `config.json` propio).
- **Config por job**: el `config.json` del repo fusionado con `paths.music` y `paths.log` apuntando a la carpeta del job, Deezer deshabilitado y el proxy del servidor cuando responde (ver "Proxy del servidor"). El motor (`src/orchestrator.js`) no se reescribe: se llama a `run([url], { config, onProgress })`. En un job de playlist, la subcarpeta `<Nombre>/` se crea dentro de la carpeta del job, igual que en el CLI, y el ZIP la incluye.
- **Progreso**: `run()` acepta un `onProgress` opcional que emite `{ type: 'line'|'track'|'phase'|'summary' }`. Sin él, el CLI se comporta exactamente igual. Las líneas usan los mismos textos que el CLI loguea (sin emojis: la terminal web pasa por `stripEmojis` en `jobStore`); la fuente por pista (`official`/`reupload`) sale de la autoridad del uploader que ya calcula el scoring.
- **Reporte**: al terminar, el reporte se reconstruye desde el `last-run.json` del job (fuente de verdad en disco) mezclado con las pistas de progreso.
- **Limpieza**: al arrancar y tras cada job se conservan como máximo 20 jobs / 7 días; nunca se borra un job en curso. Si el servidor se reinicia a mitad de run, esos jobs vuelven a la cola y se reanudan solos al arrancar (sin checkpoint por pista: la corrida se repite y reusa lo ya presente).
- **Estado en disco**: `server/data/` está en `.gitignore`. El estado sobrevive a reinicios.

### Seguridad

La web es el **despliegue propio de Arturo** (su Fedora / su VPS), no un servicio público para cualquiera. Aun así, la API lleva:

- **Rate-limit**: 10 creaciones de job por hora y por IP en `POST /api/jobs` (429 con header `Retry-After`); las conexiones SSE en vivo están topadas a 5 por IP (50 en total, 429 con `Retry-After: 30`). Límites en memoria, por proceso: un reinicio los resetea.
- **Allowlist de URLs**: solo `https` con host `open.spotify.com`, `www.spotify.com` o `spotify.com`, path exacto `/playlist|track|album/<id>` e ID `[A-Za-z0-9]` de 8–64 caracteres. El parser del CLI es más permisivo (acepta `play.spotify.com` y URIs `spotify:`); la API no.
- **Job id validado**: las rutas `:id` solo aceptan el UUID que genera el store; cualquier otra forma → 400 antes de tocar disco.
- **Body JSON**: 256 KB en `POST /api/jobs` (manifiesto v2) y 10 KB en el resto de la API (413 con `BODY_TOO_LARGE` si se excede).
- **Headers**: `Content-Security-Policy` (`default-src 'self'`, `script-src 'self'` + hosts de AdSense solo cuando los anuncios están activados, `frame-ancestors 'none'`…), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`. La CSP se verificó contra el build de Vite: los scripts y estilos son del mismo origen; `style-src` lleva `'unsafe-inline'` porque React usa atributos `style` inline (no hay `<style>` inline ni scripts inline salvo el bloque JSON-LD, que es datos y CSP no lo bloquea).
- **Sin stack traces**: los errores 500 devuelven un mensaje genérico; el detalle va solo al log del servidor. Los nombres de entrada del ZIP se sanean (sin separadores de ruta ni caracteres de control).
- **Código de acceso**: con `SPO_ACCESS_CODE` (o varios en `SPO_ACCESS_CODES`, uno por persona; cada código ve solo sus jobs), toda `/api` exige el header `x-spo-access-code` (obligatorio si se expone fuera de casa; sin código, solo uso local). Tras 5 fallos consecutivos desde una IP, esa IP queda bloqueada 15 min (429 con `Retry-After`); un acierto limpia el contador. Configurable en `server.access_code_max_attempts` y `server.access_code_block_ms`. En memoria: un reinicio desbloquea.
- **Trust proxy**: detrás de un reverse proxy (Tailscale Funnel), `server.trust_proxy: 1` (o `SPO_TRUST_PROXY=1`) hace que `req.ip` sea la IP real del cliente y el rate-limit se aplique por cliente, no por proxy. Sin proxy de confianza, déjalo en 0: con trust proxy activado sin proxy, un cliente falsifica `X-Forwarded-For` y se salta el límite.
- **No arrancar expuesto sin código**: con `server.require_access_code: true` (o `SPO_REQUIRE_ACCESS_CODE=1`), el servidor se niega a arrancar si no hay código configurado. Márcalo en el despliegue expuesto (Debian detrás de Funnel). Sin esa marca, arranca igual pero con un aviso fuerte en la terminal. El servidor escucha en `server.host` (o `SPO_HOST`, default `0.0.0.0` — el Cast necesita la LAN: la TV descarga audio/portada/letra del servidor del celular).
- **Tope de disco por job**: antes de encolar, el servidor comprueba que el job estimado cabe en `server.max_job_mb` (default 2048 MB, o `SPO_MAX_JOB_MB`) y que tras él quedan `server.min_free_disk_mb` libres (default 256 MB, o `SPO_MIN_FREE_DISK_MB`; reserva pensada para el celular): si no, 400 con `JOB_TOO_LARGE` o `DISK_SPACE_LOW`, sin crear el job. La estimación es 5 MB por pista (los opus salen a ~140 kbps y una pista dura 3-4 min, ~3.5 MB); con el conteo sin verificar se estima con el piso de 100 pistas y el runner lo repite con el conteo real antes de descargar nada. Si el espacio no se puede medir, se encola sin verificar.
- **Portada del Cast con timeout y caché**: `/api/cast/cover.jpg` extrae la portada con ffmpeg con un timeout duro de `server.cover_timeout_ms` (default 10000 ms, o `SPO_COVER_TIMEOUT_MS`): si el ffmpeg se cuelga, se mata y responde 504 con `COVER_TIMEOUT`, sin retener el proceso. La portada generada se cachea en memoria (máx. 100 entradas / 32 MB, LRU) con clave ruta + mtime + tamaño, así que si el archivo cambia se regenera; las siguientes peticiones no lanzan ffmpeg.
- **Hash de Pathfinder con detección de rotación**: la lectura de playlists por Pathfinder usa la query persistida `fetchPlaylistContents` con un hash que Spotify rota de vez en cuando. Si el hash deja de valer, Apollo responde `PersistedQueryNotFound` y el servidor lo detecta con código `METADATA_PATHFINDER_HASH_INVALID` (visible en `last-run.json`, `state.json` y el SSE) en vez de caer en el genérico "Pathfinder sin contenido"; el fallback a spotdl sigue corriendo, pero el reporte final dice la causa real. El hash vive en un solo sitio (`PATHFINDER_HASH` en `src/spotify/SpotifyMetadata.js`) y se puede sobreescribir sin tocar código en `spotify.pathfinder_hash` (o `SPO_PATHFINDER_HASH`): ese hash se prueba primero y, si vale, se usa; si también está roto, se prueba el default.
- **Techo de búsqueda por pista y timeout de enriquecimiento Deezer (solo servidor)**: una pista terca podía quemar hasta ~48 min en el fallback por búsqueda (3 queries × (60 s de búsqueda + 3 intentos yt-dlp × 5 min)). En el servidor cada pista tiene un techo de `server.max_track_search_ms` (default 10 min, o `SPO_MAX_TRACK_SEARCH_MS`; medido: una pista legítima tarda ~1-2 min, el promedio de Cumbia fue ~44 s/pista): al agotarse, la pista se marca como no encontrada con el motivo `Techo de búsqueda por pista agotado (10 min)` y el job pasa a la siguiente, sin tumbarse; el proceso yt-dlp en curso muere con el techo. El enriquecimiento Deezer (ISRC/género/compositor) tiene su propio presupuesto de `server.deezer_enrich_timeout_ms` (default 180000 ms, o `SPO_DEEZER_ENRICH_TIMEOUT_MS`; medido: 21.5 s para 52 pistas): al vencer, la fase se detiene, loguea cuántas pistas quedaron sin enriquecer y el job sigue. En el CLI el default de ambas claves es `null` = sin techo, sin cambio de conducta; si se escriben en `config.json`, también aplican al CLI.

### Proxy del servidor

El proxy de letras es **del servidor, no del visitante**: nadie que usa la web configura nada. Al arrancar cada job, el servidor resuelve el proxy con la misma precedencia que el CLI (`SPOTIFY_PROXY_URL` del entorno gana a `spotify.proxy` del `config.json` del repo) y le hace el mismo health-check TCP del motor (3 s). Si responde, el job lo usa y la terminal muestra `Proxy activo: las letras usan qqmusic y lrclib`; si no responde o no hay proxy configurado, el job sigue sin él y muestra `Sin proxy: las letras usan lrclib`.

En el despliegue de Arturo (Fedora con v2rayN escuchando en `127.0.0.1:20808`) todos los usuarios se benefician del proxy del servidor: con él, las letras intentan qqmusic además de lrclib/netease; sin él, dependen solo de lrclib/netease y las de qqmusic fallan. Si el proxy se cae a mitad de un job, el circuit breaker por proveedor ya se encarga de no atascarse (ver "Letras y el proxy local").

### Anuncios

El sitio se monetiza con anuncios en el momento de la descarga, sin cobrar al usuario. El placement existe; la red publicitaria aún no está elegida:

- **Dónde**: slot `zip-ready` en `JobRunner.jsx` (cuando el ZIP está listo) y `report` en `Report.jsx` (debajo del botón de descarga). Ambos renderizan `web/src/components/AdSlot.jsx`, etiquetado "Anuncio".
- **Configuración**: `web/src/config/ads.js` (`ADS_CONFIG`): `enabled` (false por defecto), `provider` (null; soportado: `'adsense'`), `clientId` (null; en AdSense empieza por `ca-pub-`), `slotId` (null). Para activarlos: crear la cuenta en la red, poner `enabled: true` y rellenar los tres campos; `AdSlot.jsx` monta el snippet del proveedor en el punto marcado "PUNTO DE MONTAJE". Sin IDs inventados.
- **Sin anuncios falsos**: con `enabled: false` (o config incompleta) el slot muestra solo el hueco reservado ("Espacio publicitario"). La descarga sigue siendo un clic: el anuncio nunca bloquea ni sustituye el botón "Descargar todo (.zip)".
- **CSP**: los hosts de AdSense ya están permitidos en la CSP de `server/app.js` (script/img/frame/connect); con los anuncios desactivados nada los pide.

### Límites conocidos

- **Sin auth en v1**: ver "Seguridad" — despliegue propio de Arturo, detrás de reverse proxy con auth si se expone.
- **Deezer deshabilitado** en los jobs web como upgrade de calidad, como en el CLI. El rescate Deezer (`deezer_rescue`) es aparte y opt-in por config.
- **Apagado**: SIGINT/SIGTERM aborta el job en curso: el `signal` llega al motor (las fases dejan de crear trabajo y las colas abortan las tareas en curso) y los hijos spotdl/yt-dlp mueren con SIGTERM y escalado interno a SIGKILL a los 2 s.
- **Audios no atómicos**: spotdl/yt-dlp escriben directo en destino; un run interrumpido puede dejar archivos `.part` huérfanos, que se limpian al final del run (Fase 8). Los JSON de estado (reporte, cachés, blacklist) sí son atómicos (tmp + rename).
- El log de pino sigue atado a la primera config cargada: la terminal en vivo del SSE no sale del archivo de log, sale del callback `onProgress`.
- **Bot-check de YouTube (oleada desde el 19 dic 2026)**: el PO token se genera y aun así la descarga con `mweb` falla por SABR-only; el muro es la IP/oleada, no el token. Ver "Bot-check de YouTube" y "PO token y Deno".
- **Animals sin letra**: ningún proveedor tiene una letra válida para esa pista; la caché de sin-letra la reintenta desde el 2027-01-26. No es un fallo de audio: el audio sí se rescató.
- **Clasificador `DEEZER_AUTH` provisional**: se infiere de textos del stderr de Deemix (`arl`, `login`, `401`/`403`…); falta capturarlo con una ARL inválida real en un contenedor desechable para confirmarlo.
- **Preflight probado en el celular** (27 dic 2026): un link malo se rechaza al instante con el motivo real, sin crear job colgado.
- **«Las Amo a las Dos» (playlist Cumbia, 49/52)**: sus candidatos de YouTube son solo SABR, sin formatos de audio. Pendiente reintentarla con yt-dlp nightly (`pip install -U --pre "yt-dlp[default]"`).
- **S!Play y los errores del servidor**: la app cancela operaciones y traduce los códigos de error reales del servidor a mensajes claros desde el 27 dic 2026 (un 400 ya no se muestra siempre como «Ese link no es válido», y una tardanza del servidor no se confunde con falta de conexión). Queda un defecto menor conocido en la app: al pegar una invitación de emparejamiento nueva, la primera comprobación puede salir contra la dirección anterior; la siguiente ya usa la nueva.

## Lista obligatoria de mejoras (cerrada)

La lista de 26 ítems de `MEJORAS-OBLIGATORIAS.md` está **cerrada**: los 26 quedaron hechos en formas útiles y se mergearon en `master` como PR #40 (merge commit `ecc51e5`, 25 dic 2026). El ítem 2 (tope global de metadata) quedó saltado por decisión del dueño y sigue pendiente. El detalle por ítem (rama, tests, criterio de aceptación) vive en `MEJORAS-OBLIGATORIAS.md`; su encabezado aún refleja el estado del 20 dic (18 hechos, 7 pendientes) y no el cierre: lo que vale es el merge de PR #40.

### Tests

```bash
pnpm test                # suite completa (incluye API web con engine falso)
SPO_TEST_LIVE=1 pnpm test  # + 1 track real por el pipeline completo (~1 min, necesita red)
```

Los tests de API levantan el servidor en un puerto efímero con un `dataDir` temporal y un engine falso que emite eventos y escribe archivos falsos: cubren crear → SSE (vivo + replay) → reporte → ZIP, 400/404/409, cola y limpieza.

### Tests que se saltan según el entorno

Un `skipped` no es un fallo: estos tests se saltan solos cuando el entorno no tiene lo que necesitan, y eso es el estado verde esperado.

- `SPO_TEST_LIVE=1`: 1 test (`run()` en vivo en `test/orchestrator-progress.test.js`) descarga 1 track real de YouTube por el pipeline completo (~1 min, necesita red). Sin la variable, se salta.
- Sin `ffmpeg`/`ffprobe`: se saltan los tests de verificación de audio (`test/audio-quality.test.js`) y las aserciones de ffprobe en `test/deezer.test.js`.
- Sin `ffmpeg` + `python` con `mutagen`: se saltan los tests de re-etiquetado (`test/retag.test.js`).
- Sin `spotdl` en PATH: los tests de `run()` usan deps inyectados y no lo necesitan; solo el test en vivo lo requiere de verdad.

## Archivos de estado (en `paths.log`)

- `last-run.json`: reporte del último run.
- `source-reliability.json`: ledger del orquestador (fiabilidad por fuente y fallos primarios por pista). Escritura atómica; corrupto o ausente = vacío, sin lanzar.
- `deezer-rescue.json` / `soundcloud-rescue.json`: registro durable de cada rescate (qué pista, por qué fuente, con qué resultado).
- `youtube-egress.json`: estado persistente de las salidas de YouTube (fallos, éxitos, próxima hora de reintento por salida y del pool). Sobrevive a reinicios.
- `source-reputation.json`: historial por canal (éxitos/fallos/SABR/calidad pobre) para el desempate de fuente. Solo resultados reales de descarga; reutilizadas y existentes no cuentan.
- `watch-state.json` / `watch-report.json`: estado y resumen del vigía (`--watch`): pistas vistas por playlist, fallidas con backoff y última reconciliación.
- `quality-report.json`: calidad medida con ffprobe de la última corrida y de la biblioteca.
- `metadata-cache.json` / `search-cache.json`: cachés persistentes (24 h / 7 días). Playlist/artist se cachean solo 30 min (cambian; `--refresh` lo salta). La metadata de playlist se pagina completa con el token anónimo del embed (ruta no oficial, el hash de la query rota de vez en cuando; si falla, fallback a spotdl, nunca una parcial silenciosa) y se cachea por chunks de 25 pistas: cada chunk se guarda al terminar y un fallo reanuda desde el último bloque completo, con progreso en log. Esa ruta no trae ISRC, géneros ni compositor: quedan vacíos en los tags.
- `known-failed-urls.json`: URLs irreparables. Los fallos permanentes bloquean 30 días; los transitorios (p. ej. `age-restricted` por cookies expiradas) solo 1 día.
- `meta-sync-failures.json`: salud de `spotdl meta`. Con el sync apagado queda en `{"failures": 0}` (archivo base al arrancar, no un error).
- `lyrics-providers.json`: qué proveedor dio cada `.lrc`.
- `lyrics-missing.json`: caché de sin-letra. Si qqmusic y lrclib fueron consultados y no hay `.lrc` sincronizado (o solo hay letra plana), la pista no se re-busca hasta que venza `spotify.lyrics_missing_cache_ttl_ms` (30 días por defecto; `0` lo deshabilita). Si un proveedor no se pudo consultar (circuito abierto, error de red, HTTP 429/5xx) no se cachea nada y se reintenta la próxima corrida; netease, degradado, no bloquea el caché. Si el audio cambia o aparece el `.lrc`, la entrada se invalida/poda.
- `cookies.txt`: cookies de Firefox cacheadas (6 h). Son cookies de sesión: no las compartas ni las subas a ningún lado.
- `spotify-dl.log`: log del CLI. Rota solo al arrancar si supera 10 MB (`spotify-dl.1.log`, `.2.log`, `.3.log`).

Ninguno de estos archivos se commitea (están en `.gitignore`).

## Estructura

```
src/
  index.js            CLI + shutdown limpio (mata hijos en SIGINT/SIGTERM)
  orchestrator.js     El pipeline en 12 fases
  orchestrator/       decision.js (regla pura del orquestador), ledger.js (fiabilidad)
  config.js           Config con validación (sin instancia al importar)
  logger.js           pino + redactado de secretos (perezoso)
  spotify/            SpotifyMetadata, SpotifyDownloader, SpotifyUrl, YtDlpFallback
  deezer/             DeezerDownloader, DeezerRescueDownloader, scoring.js, verifyReplacement.js
  soundcloud/         SoundcloudDownloader
  utils/              Process, PersistentCache, LyricsFetcher, KnownFailedUrls, retag.py, youtubeEgress.js, youtubePoToken.js, ...
  queue/              DownloadQueue (con AbortSignal real)
  errors/AppError.js
server/
  index.js            Entry del servidor (PORT, access code, trust proxy)
  app.js              Express + seguridad + /api/capabilities
  lib/                apiV2.js, runner.js, jobStore.js, limits.js, sse.js, ...
test/                 Tests con node:test
```

## Licencia

MIT (ver `LICENSE`). Proyecto personal, 100% gratis.
