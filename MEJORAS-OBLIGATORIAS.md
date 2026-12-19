# Mejoras obligatorias — spo

Lista de todo lo que sí o sí se tiene que hacer, basada en la revisión de
`master` en `f7120f2` (merge PR #19, 16 dic 2026). El ítem 1 ya se subió
y mergeó a `master` como PR #20 (merge commit `8f9c5cc`, 17 dic 2026);
el ítem 2 quedó saltado por Toon (17 dic 23:22); el ítem 3 se subió
y mergeó a `master` como PR #21 (merge commit `b9e0cbd`, 17 dic 2026);
los ítems 4 y 16 se subieron y mergearon a `master` como PR #23 (merge commit `5d95100`, 18 dic 2026); los ítems 5 y 6 se subieron y mergearon a `master` como PR #24 (merge commit `2460e3b`, 18 dic 2026); los ítems 7 y 9 se subieron y mergearon a `master` como PR #25 (merge commit `f548579`, 18 dic 2026); el ítem 8 se subió y mergeó a `master` como PR #26 (merge commit `cdb74ac`, 18 dic 2026); los ítems 10, 11 y 12 se subieron y mergearon a `master` como PR #27 (merge commit `8bb8d2b`, 19 dic 2026); el ítem 13 se subió y mergeó a `master` como PR #28 (merge commit `cf0d825`, 19 dic 2026); el ítem 14 está hecho en local en la rama `mejoras/cover-cache-14`, sin subir; el resto (15, 17–18) siguen pendientes, sin subir; el ítem 19 (biblioteca local en Termux, fuera de la revisión) se subió y mergeó a `master` como PR #22 (merge commit `10655ab`, 18 dic 2026); los ítems 20–26 son ideas nuevas de Toon del 18 dic 2026, pendientes de priorizar, sin hacer. Estado: 15 hechos (1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 19), 1 saltado (2), 10 pendientes.

Reglas: código nuevo solo con arrow functions; clases solo cuando ya
existan o sean necesarias. Sin dependencias nuevas. Compatible hacia
atrás: no quitar campos que S!Play ya lee.

Nota de Toon (18 dic 2026): la lista se hace en orden, conforme se vayan
terminando las que sigan, y cuando se pueda se agrupan 2 o 3 en 1 si
aprovechan lo mismo; si no, 1x1. Agrupaciones naturales: 4+16 (límites
del job: tamaño y timeout/ETA, mismos archivos); 5+6 (diagnóstico:
log por job y no tragar errores); 10+11+12 (seguridad del servidor);
7+9 (persistencia de metadata: caché compartida y progreso parcial
de Pathfinder); 20+22+24 (saber qué es realmente el audio: huella,
calidad falsa y grafo de versiones); 21+25 (audio y letra: generar
.lrc y recorte con desplazamiento del .lrc).

## P0 — Que una playlist no se atore 30 min sin explicar por qué

- [x] **1) Progreso real de metadata por SSE + error estructurado** — HECHO (rama `mejoras/progreso-error-metadata`, tests nuevos 5/5 en `test/metadata-progreso-error.test.js`)
  - Archivos: `src/spotify/SpotifyMetadata.js`, `src/spotify/metadataErrors.js` (nuevo),
    `src/orchestrator.js`, `server/lib/runner.js`, `server/lib/jobStore.js`,
    `server/lib/sse.js`, `server/routes/jobs.js`, `test/metadata-progreso-error.test.js` (nuevo).
  - Criterio de aceptación: un job de playlist con fallo de metadata termina
    en `failed` con `errorCode` concreto (p. ej. `METADATA_PATHFINDER_429`)
    y `errorDetail` no vacío, nunca `error: null`; durante la lectura se
    emiten eventos SSE de metadata (embed, página Pathfinder, chunk spotdl);
    `GET /api/jobs/:id`, el SSE y `report.json` exponen `errorCode` y
    `errorDetail` junto al `error` existente; los tests nuevos pasan.
- [ ] **2) Tope global de metadata 8–10 min con fallo rápido** — SALTADO por Toon (17 dic 23:22), queda pendiente, no se hace ahora
  - Archivos: `src/spotify/SpotifyMetadata.js`, `src/orchestrator.js`.
  - Criterio: una playlist de ≤100 pistas no pasa de 8–10 min en metadata;
    si Pathfinder da 429 no se entra al fallback spotdl de inmediato;
    el fallo llega con código y tiempo total medible en el log.
- [x] **3) Preflight del link antes de encolar** — HECHO (rama `mejoras/preflight-link`, tests nuevos 21/21 en `test/preflight-link.test.js`)
  - Archivos: `src/spotify/SpotifyMetadata.js`, `server/routes/jobs.js`,
    `server/app.js`, `test/preflight-link.test.js` (nuevo).
  - Criterio de aceptación: `POST /api/jobs` rechaza en ≤10 s (400 con
    `errorCode`/`errorDetail`) un link inexistente, no público o sin
    pistas, sin crear el job (ni su carpeta) y sin ocupar la cola de
    1 en 1; si Spotify no se puede verificar (caído, 429/5xx, página
    sin entidad), fail open y se encola igual; los tests nuevos pasan.
- [x] **4) Límite de tamaño de playlist** — HECHO (rama `mejoras/limites-job-4-16`, junto con el 16, tests nuevos 31/31 en `test/limites-job.test.js`)
  - Archivos: `server/lib/limits.js` (nuevo: resolutores, `checkTrackCount`, `estimateEtaMs`, `deadlineAtIso`), `server/routes/jobs.js` (camino A), `server/lib/runner.js` (camino B), `server/app.js`, `server/index.js`, `src/config.js` (opciones `server.max_playlist_tracks` y `server.job_timeout_ms`), `config.example.json`, `test/limites-job.test.js` (nuevo).
  - Decisión: RECHAZAR por encima del límite, no lotes. Límite configurable `server.max_playlist_tracks`, default 300. Dos caminos: A) preflight en POST /api/jobs (400 + `PLAYLIST_TOO_LARGE` sin crear job ni ocupar la cola); B) runner, cuando la metadata "ok" trae el conteo completo, aborta el engine antes de descargar la primera pista y el job queda `failed` con el mismo errorCode. El camino A casi nunca dispara con el default: el embed de Spotify trunca a 100 URIs, así que el preflight solo conoce conteos exactos de 1 a 99 (null si ≥100); el camino B es el que aplica el límite por defecto. Conteo no verificable → fail open en ambos caminos.
  - Criterio de aceptación: por encima del límite el job se rechaza (400 en preflight o `failed` con `PLAYLIST_TOO_LARGE` en el runner) sin ocupar el slot horas; por debajo pasa; el límite es configurable; el conteo viene de la metadata real, no del cliente; los tests nuevos pasan.

## P1 — Diagnóstico

- [x] **5) Log por job en su carpeta + flush al terminar** — HECHO (rama `mejoras/diagnostico-5-6`, junto con el 6, tests nuevos 13/13 en `test/diagnostico-5-6.test.js`)
  - Archivos: `src/logger.js`, `server/lib/runner.js`, `test/diagnostico-5-6.test.js` (nuevo).
  - Brecha real (verificada en código): el log del motor NO era el archivo del job. El logger pino es un singleton creado de la config global (`paths.log` = carpeta compartida `~/Music/Spotify/logs`), no del `paths.log = jobDir` del job (ese solo lo usan los PersistentCache); `logger.flush()` solo se llamaba en el CLI, nunca en el runner, así que la cola del transporte podía faltar en disco al terminar; y las líneas del servidor (proxy, límite, timeout, error final, copia local) solo iban a `state.json`/`appendLine`, nunca a un archivo de log. Además `state.json` solo guarda las `terminalLines` que el orquestador emite como eventos `{type:"line"}` (tope 2000): `YtDlpFallback`, `SpotifyDownloader`, `DeezerDownloader` y `LyricsFetcher` no emiten nada, solo loguean por pino, así que sus líneas nunca llegaban a la carpeta del job.
  - Diseño: `src/logger.js` gana `setJobLogFile(ruta)` (crea dirs, abre en append, nunca lanza) y `clearJobLogFile()` (idempotente), y escribe cada línea también al archivo del job con `fs.writeSync` (`ISO [NIVEL] mensaje`, meta como JSON) — completo por construcción, sin flush. El meta se redacta (`redactMeta` con el mismo conjunto que `REDACT_PATHS` del serializador pino, más variantes camelCase; `sanitizeSecrets` sobre el JSON como segunda red; sin tokens; el `code` a secas NO se redacta porque los códigos de error son diagnóstico). El logger degrada con gracia: si pino no se puede crear (p. ej. sin `config.json`), `#pinoFailed` y solo escribe el archivo del job, sin tumbar el job. `server/lib/runner.js`: en `processJob` abre `server/data/jobs/<id>/spotify-dl.log` tras crear la carpeta; las líneas propias del runner (proxy, límite, timeout, error final, copia local, cierre `Job terminado: <status>`) también van por el logger (las del motor NO se re-loguean: el motor ya las loguea por pino); al terminar, `await logger.flush()` (log compartido completo) y el `finally` de `pump` cierra el archivo del job. El log compartido sigue existiendo: el archivo por job es adicional, no reemplazo.
  - Efecto colateral medido: al no lanzar ya `logger.warn` sin `config.json`, 21 fallos preexistentes de la suite se arreglaron solos (de 26 a 5).
  - Criterio de aceptación: cada job deja su log en `server/data/jobs/<id>/` y se puede leer sin `journalctl`; tras terminar, el log está completo en disco.
  - Fix verificado en producción (18 dic 2026, job 005c9c8f, playlist "In" 15/15): la línea de cierre decía `Job terminado: done (0/0 pistas)` porque leía `summary.totalOk`/`summary.totalPistas` (nombres del reporte del motor) del resumen normalizado de `buildJobReport`, que trae `total`/`ok`. Arreglado en `server/lib/runner.js` (usa `summary.ok`/`summary.total`); test de regresión en `test/persistencia-metadata-7-9.test.js` (un job de 15 pistas cierra con `(15/15 pistas)`).
- [x] **6) No tragar errores en embed/Pathfinder, guardar última causa** — HECHO (rama `mejoras/diagnostico-5-6`, junto con el 5, tests nuevos 13/13 en `test/diagnostico-5-6.test.js`)
  - Archivos: `src/spotify/SpotifyMetadata.js`, `test/diagnostico-5-6.test.js` (nuevo). No hizo falta tocar `server/lib/jobStore.js`: los campos del ítem 1 (`metadataError` / `errorCode` / `errorDetail` en `last-run.json` y `state.json`) alcanzan.
  - Silencios encontrados (verificados en código): (1) `#embedTrackIds`, embed sin token anónimo para paginar una playlist de 100+ (`if (!token) return null;`); (2) `#embedTrackIds`, álbum de 100+ pistas (`if (parts[0] !== "playlist") return null;`); (3) `#fetchEmbedEntity`, álbum vacío o de 100+ pistas (`if (list.length === 0 || list.length >= 100) return null;`). Ya estaban bien y no se tocaron: los fallos HTTP de `#embedTrackIds` (se registran vía `classifyMetadataError` + evento failed), `#embedEntity` (lanza), `#pathfinderTrackIds` (lanza y se registra) y el catch primario de `fetch()`.
  - Diseño: cada bail registra la causa en `this.lastMetadataError` (`{code: "METADATA_EMBED_FAILED", detail: ...}`); el de sin-token además emite un evento failed (se ve en el SSE). En `fetch()`: si el primario devuelve null sin lanzar, se adopta `lastMetadataError` como `primaryError`; en el catch del fallback la preservación se generaliza — la causa primaria sobrevive en el detalle como `(antes: <detalle>)` siempre que sea distinta a la del fallback, y solo un 429/403 de Pathfinder conserva además el código; al terminar con éxito se limpia `lastMetadataError` para no dejar una causa vieja. Sin cambios en reintentos ni en el comportamiento de fallback: solo queda registrado el porqué.
  - Criterio: un 429/403/timeout queda registrado con status HTTP y causa en `state.json` / `last-run.json`, sin tokens; no más `catch { return null; }` silencioso en ese camino.
- [x] **7) Caché compartida entre jobs del servidor** — HECHO (rama `mejoras/persistencia-metadata-7-9`, junto con el 9, tests nuevos 8/8 en `test/persistencia-metadata-7-9.test.js`)
  - Archivos: `server/lib/runner.js`, `server/app.js`, `src/orchestrator.js`, `src/config.js`, `test/persistencia-metadata-7-9.test.js` (nuevo).
  - Brecha real (verificada en código): el runner fijaba `paths.log` a la carpeta del job y el orquestador creaba ahí los tres `PersistentCache` (metadata/search/enrich): cada job estrenaba cachés vacíos y un reintento volvía a leer toda la metadata desde cero. Los chunks sí se cacheaban por chunk (clave por hash de contenido, TTL volátil 30 min, `save()` tras cada chunk), pero vivían en la carpeta del job y morían con él.
  - Diseño: nueva opción `paths.cache` en `src/config.js` (sin configurar cae a `paths.log`, como hoy en el CLI; documentada en `config.example.json`). `src/orchestrator.js` crea los tres cachés en `paths.cache` (los demás stores — KnownFailedUrls, MetaSyncHealth, LyricsProviderStore, LyricsMissingCache — siguen en `paths.log`, fuera de alcance). `server/lib/runner.js` gana `resolveSharedCacheDir()` (default `<repo>/server/data/cache`) y `realEngine` fija `paths.cache` a esa carpeta en el config del job; `server/app.js` le pasa `<dataDir>/cache` al runner. `last-run.json` sigue por job, sin tocar. Sin TTL nuevo: se respetan los que ya existen (metadata 24 h con 30 min volátil para playlists, search 7 d, enrich 365 d); `--refresh`/`forceRefresh` sigue saltando la caché.
  - Criterio: reintentar la misma playlist reutiliza los chunks ya leídos (metadata/search en `server/data/cache/`); `last-run.json` sigue por job.
- [x] **8) Cancelar un job (endpoint)** — HECHO (rama `mejoras/cancelar-job-8`, tests nuevos 7/7 en `test/cancelar-job-8.test.js`)
  - Archivos: `server/routes/jobs.js`, `server/lib/runner.js`, `server/lib/jobStore.js` (solo añadir `cancelled` a los estados terminales), `test/cancelar-job-8.test.js` (nuevo).
  - Decisión: `POST /api/jobs/:id/cancel`, no `DELETE`: DELETE sugiere borrar el recurso y el criterio prohíbe borrar la carpeta del job y sus archivos (lo parcial se descarga como en un job failed y el log queda para diagnosticar).
  - Diseño: `server/lib/runner.js` gana `cancel(jobId)` (devuelve true si la cancelación quedó aceptada, false si el job ya no está en curso ni en cola). En curso: anota el id en `cancelledIds` y aborta por la misma vía que el timeout (signal + `killAllChildren("SIGTERM")`); `processJob` lo deja `cancelled` con `JOB_CANCELLED` al finalizar (el apagado del servidor sigue mandando: `aborted` se comprueba antes; la cancelación manda sobre timeout y sobre lo que devuelva/lance el engine al abortar, que puede ser exitCode 0 o un error de aborto) y la cola se libera en el finally de `pump`, como siempre; la copia a la biblioteca local sigue como en un failed (lo ya descargado se aprovecha). La respuesta del endpoint NO espera a la finalización: la app sigue con `GET /:id` hasta ver el estado terminal (el status de la respuesta puede ser todavía `running`). En cola (nunca arrancó): se saca de la cola y se finaliza en el acto (la respuesta ya trae `cancelled`); la línea de cierre se escribe directa al archivo del job con `fs.appendFileSync`, sin tocar el logger singleton (el job en curso —si lo hay— seguiría escribiendo su propio log); sus conteos reales son 0/0. `cancelled` se añadió a `TERMINAL_STATUSES` en `server/lib/jobStore.js`: el SSE emite `done` y se cierra, download/files sirven lo parcial (antes 409) y la limpieza lo poda como al resto de terminados. Sin cambios en otros endpoints.
  - Criterio: `POST /:id/cancel` aborta el run, mata los hijos spotdl/yt-dlp y libera la cola; el job queda terminal `cancelled` con `errorCode` `JOB_CANCELLED` y la línea de cierre del log por job `Job terminado: cancelled (x/y pistas)` con los conteos reales; 404 si no existe, 409 si ya es terminal; la carpeta y sus archivos quedan intactos; los tests nuevos pasan.
- [x] **9) Guardar progreso parcial de Pathfinder** — HECHO (rama `mejoras/persistencia-metadata-7-9`, junto con el 7, tests nuevos 8/8 en `test/persistencia-metadata-7-9.test.js`)
  - Archivos: `src/spotify/SpotifyMetadata.js`, `test/persistencia-metadata-7-9.test.js` (nuevo).
  - Brecha real (verificada en código): `#fetchPlaylistPathfinder` paginaba TODA la lista en memoria y solo cacheaba los chunks al final: un 429 a mitad perdía todas las páginas ya mapeadas. `#pathfinderTrackIds` (camino de solo-IDs del fallback) tenía el mismo patrón.
  - Diseño: nuevo helper `#fetchPathfinderPage({ playlistId, token, offset, cacheKey, signal, forceRefresh })` que persiste cada página al mapearla (clave `<cacheKey>::pathfinder::page::<offset>`, misma TTL volátil de 30 min que los chunks, `save()` tras cada página fresca) y la reutiliza en el reintento; los dos caminos de paginación lo usan (el de solo-IDs deriva su cacheKey de la URL canónica de la playlist, así que ambos comparten las claves). El progreso vive en la caché compartida del ítem 7 (no en el jobStore ni en la carpeta del job): es metadata reutilizable entre jobs, no estado de un job. Sin cambios en reintentos ni en el fallback: solo que el progreso no se pierde.
  - Bug preexistente encontrado al implementar (master `2460e3b`): `#embedTrackIds` llamaba a `#pathfinderTrackIds(..., seen, ...)` con `seen` sin definir — un `ReferenceError` tragado por su propio catch que devolvía null, así que el camino de solo-IDs NUNCA corría en producción y todo caía a spotdl save completo. Arreglado con `const seen = new Set(ids);` antes de la llamada; el test del camino de solo-IDs lo cubre.
  - Criterio: las páginas ya mapeadas se persisten por chunks antes de terminar, para reanudar sin repetirlas tras un fallo.

## Seguridad

- [x] **10) `trust proxy`** — HECHO (rama `mejoras/seguridad-10-11-12`, junto con el 11 y el 12, tests nuevos 14/14 en `test/seguridad-10-11-12.test.js`)
  - Archivos: `server/app.js`, `server/lib/rateLimit.js`, `server/lib/serverSecurity.js` (nuevo), `server/index.js`, `src/config.js`, `config.example.json`, `README.md`.
  - Diseño: `server.trust_proxy` en config.json (o `SPO_TRUST_PROXY`, nº de saltos de proxy de confianza; default 0 = apagado). `createApp` hace `app.set("trust proxy", n)` solo si n > 0. NUNCA `trust proxy: true` abierto: sin proxy de confianza, un cliente falsifica X-Forwarded-For y se salta el rate-limit. Detrás de Funnel se pone 1: `req.ip` pasa a ser la IP real del cliente y el límite de 10 jobs/hora se aplica por cliente. En Termux (directo, sin proxy) se deja en 0 y el rate-limit sigue igual.
  - Criterio: detrás de Funnel, `req.ip` es la IP real del cliente y el límite de 10 jobs/hora se aplica por cliente, no por proxy.
- [x] **11) Límite de intentos del código de acceso** — HECHO (rama `mejoras/seguridad-10-11-12`, junto con el 10 y el 12, tests nuevos 14/14 en `test/seguridad-10-11-12.test.js`)
  - Archivos: `server/lib/rateLimit.js`, `server/app.js`, `server/lib/serverSecurity.js` (nuevo), `server/index.js`, `src/config.js`, `config.example.json`, `README.md`.
  - Diseño: nuevo `createAuthAttemptLimiter({ maxFailures, blockMs })` en `rateLimit.js` (por IP, en memoria). Defaults: 5 fallos consecutivos → bloqueo 15 min (429 con `Retry-After`); configurables en `server.access_code_max_attempts` / `server.access_code_block_ms` (o `SPO_ACCESS_CODE_MAX_ATTEMPTS` / `SPO_ACCESS_CODE_BLOCK_MS`). Semántica: los N fallos aún responden 401; el bloqueo aplica desde el intento N+1 (así el test viejo de 5 intentos malos sigue dando 5×401). Un acierto limpia el contador. Solo actúa con código configurado. Desbloqueo: esperar a que expire o reiniciar el servidor (en memoria).
  - Criterio: tras N intentos 401 seguidos desde una IP, bloqueo temporal; no se puede probar el código sin freno.
- [x] **12) Negarse a arrancar expuesto sin código configurado** — HECHO (rama `mejoras/seguridad-10-11-12`, junto con el 10 y el 11, tests nuevos 14/14 en `test/seguridad-10-11-12.test.js`)
  - Archivos: `server/lib/serverSecurity.js` (nuevo), `server/index.js`, `server/app.js`, `src/config.js`, `config.example.json`, `README.md`.
  - Decisión (verificada en código): el servidor NO puede saber si está detrás de Funnel (el proxy conecta desde localhost, así que "escucha en localhost" no prueba nada) y el Cast necesita la LAN (la TV descarga audio/portada/letra del servidor del celular), así que atar el bind a localhost rompería una función diseñada. Además hoy escucha en 0.0.0.0 en Termux y en el Debian (sin host en `server.listen`). La distinción fiable es la declaración explícita del operador: `server.require_access_code` (o `SPO_REQUIRE_ACCESS_CODE=1`) en el despliegue expuesto (Debian): sin código configurado, el servidor se niega a arrancar (`⛔ No arranca...`, exit 1). Sin esa marca, arranca igual pero con aviso fuerte en la terminal. Nuevo `SPO_HOST` / `server.host` (default 0.0.0.0, sin cambio de comportamiento) y la línea de arranque ya dice el host real. En Termux (uso local, sin código) no cambia nada: no se marca. El valor del código nunca se registra ni se muestra en logs ni en tests.
  - Criterio: si no hay código de acceso configurado, el servidor no arranca expuesto (o avisa fuerte y no sirve la API sin auth).
- [x] **13) Tope de disco/tamaño por job + chequeo de espacio** — HECHO (rama `mejoras/tope-disco-13`, tests nuevos 20/20 en `test/tope-disco-13.test.js`)
  - Archivos: `server/lib/limits.js` (chequeos puros), `server/routes/jobs.js` (camino A), `server/lib/runner.js` (camino B + medición), `server/lib/jobStore.js` (expone `dataDir`), `server/app.js`, `server/index.js`, `src/config.js`, `config.example.json`, `README.md`.
  - Diseño: dos caminos, como el límite de pistas del ítem 4. A) Antes de encolar (router, tras el preflight y el límite de pistas): se mide el espacio libre del filesystem del dataDir con `fs.statfsSync` (bavail, no bfree) y se estima el job a 5 MB/pista; si el estimado supera `server.max_job_mb` (default 2048) → 400 `JOB_TOO_LARGE`; si tras el job no quedan `server.min_free_disk_mb` libres (default 256) → 400 `DISK_SPACE_LOW`; sin crear job ni ocupar la cola. Con conteo null (embed truncado a 100) se estima con el piso de 100 pistas (500 MB) y el camino B decide con el conteo real. B) Runner: con la metadata "ok" se repite el chequeo con el conteo real y se aborta el engine antes de descargar la primera pista (mismo patrón que `tooLarge`); el job queda `failed` con el mismo código. Sin medición de espacio, fail open con aviso (como el preflight): nunca se bloquea un job por no poder medir.
  - Fórmula (datos reales): opus ~140 kbps (Cumbia 18 dic 2026: promedio 140.4-141.2 kbps, mediana 141), pista de 3-4 min ≈ 3.5 MB; se estima a 5 MB/pista (cubre 4.5 min a ~150 kbps + .lrc + overhead). Una playlist de 300 pistas (máximo del ítem 4) ≈ 1.5 GB estimados, ~1.1 GB reales: cabe en el tope de 2048 MB con margen. La reserva default es 256 MB (pensada para el celular: una reserva de 1024 MB rechazaría Cumbia en un teléfono con 1 GB libre aunque el job ocupe ~170 MB reales). Configurables en `server.max_job_mb` / `server.min_free_disk_mb` (o `SPO_MAX_JOB_MB` / `SPO_MIN_FREE_DISK_MB`, env gana).
  - Hallazgo al implementar: el `statfsFn` se inyecta como primitiva (no la medición completa): la primera versión inyectaba `freeDiskBytesFn` y una función que lanzaba tumbaba el request con 500; con `getFreeDiskBytes` atrapando el error, fail open. Además `Number(null)` es 0: el piso de 100 pistas se comprueba explícito, no con `Number()`.
  - Tests de otros ítems: 6 archivos (`server.test.js`, `server-security.test.js`, `biblioteca-local.test.js`, `metadata-progreso-error.test.js`, `limites-job.test.js`, `preflight-link.test.js`) inyectan ahora un `statfsFn` falso de 100 GB en su helper: el tmpfs del sandbox (`/tmp`, 512 MB) no da para el piso de 100 pistas (500 MB estimados) y el camino A rechazaba todos sus POST. En producción el dataDir vive en disco real (Debian/Termux) y la medición es real.
  - Criterio: antes de encolar se comprueba espacio libre y hay tope de MB por job; un job largo no puede llenar el disco sin aviso.
- [x] **14) Timeout y caché en `/api/cast/cover.jpg`** — HECHO (rama `mejoras/cover-cache-14`, tests nuevos 8/8 en `test/cover-cache-14.test.js`)
  - Archivos: `server/routes/cast.js`, `server/app.js`, `server/index.js`, `src/config.js` (opción `server.cover_timeout_ms`), `config.example.json`, `README.md`, `test/cover-cache-14.test.js` (nuevo).
  - Brecha real (verificada en código): cada petición lanzaba un `ffmpeg` sin timeout ni caché; si el ffmpeg se colgaba, la petición y el proceso quedaban retenidos para siempre. Además `error` y `close` podían responder 404 dos veces si el spawn fallaba (headers already sent).
  - Diseño: timeout duro de 10 s (`server.cover_timeout_ms`, o `SPO_COVER_TIMEOUT_MS`, env gana; extraer un frame de un archivo local tarda < 1 s, así que 10 s es 10x de margen) que mata el proceso con SIGKILL al vencer y responde 504 con `errorCode: "COVER_TIMEOUT"` (estilo del ítem 1), sin dejar hijos colgados. Caché en memoria con límite (LRU, máx. 100 entradas / 32 MB, clase `CoverCache` en `server/routes/cast.js`): en disco no, porque generar la portada es sub-segundo y persistirla entre reinicios no compra nada, y en memoria no hay escrituras en el flash del celular ni archivos huérfanos que podar. Clave SHA-1 de ruta + mtime + tamaño: si el archivo cambia, la clave cambia y la entrada vieja se evicta por LRU. La primera petición genera y cachea; las siguientes sirven el caché sin lanzar ffmpeg. Los fallos (404) no se cachean. Un solo camino de respuesta con bandera `done` (corrige el doble 404) y si el cliente corta antes de responder, el ffmpeg se mata (no queda colgado). Sin cambios en el formato ni el tamaño de la portada que ya se sirve, ni en otros endpoints. `spawnFn` inyectable solo en tests (como `statfsFn` del ítem 13).
  - Criterio: el `ffmpeg` por petición tiene timeout duro y la portada se cachea; una petición no puede retener el proceso.

## P2 — Robustez / UX / motor

- [ ] **15) Rotación/detección del hash Pathfinder**
  - Archivos: `src/spotify/SpotifyMetadata.js`.
  - Criterio: si el hash persistido deja de valer, se detecta y se prueba
    un alternativo o se avisa con código; no depender de un único hash
    hardcodeado en dos sitios.
- [x] **16) Timeout global del job y ETA honesta** — HECHO (rama `mejoras/limites-job-4-16`, junto con el 4, tests nuevos 31/31 en `test/limites-job.test.js`)
  - Archivos: `server/lib/limits.js` (nuevo), `server/lib/runner.js` (timer de deadline + aborto), `server/routes/jobs.js` (`etaMs` y `deadlineAt` en el detalle), `server/app.js`, `server/index.js`, `src/config.js` (opción `server.job_timeout_ms`), `config.example.json`, `test/limites-job.test.js` (nuevo).
  - Decisión: deadline configurable en config (`server.job_timeout_ms`), default 360 min (6 h), sin override por job en el POST. Cálculo con datos reales: Cumbia, 52 pistas en 38.5 min (~39 s/pista solo descarga) → 300 pistas ≈ 195 min de descarga + metadata peor caso (spotdl fallback 12 chunks × 2 intentos × 5 min, mismo patrón del atasco de Cumbia) ≈ 120 min → peor caso legítimo ≈ 315 min; 360 min da margen y 240 min podría matar un job legítimo grande. Al vencer: se aborta el engine (signal + `killAllChildren`), el job queda `failed` con `JOB_TIMEOUT` y la cola se libera (el siguiente job corre). El apagado del servidor sigue mandando (`JOB_ABORTED`). `GET /api/jobs/:id` expone `startedAt` (ya existía), `etaMs` (ms restantes o null, solo en curso, estimada con progreso real: pistas hechas/total y tiempo transcurrido; sin progreso, null, nunca inventada) y `deadlineAt` (startedAt + timeout). Sin SSE: el GET es el camino que la app ya usa.
  - Criterio de aceptación: un job que supera el deadline termina `failed` con `JOB_TIMEOUT` y libera la cola; un job rápido no lo toca; `GET /api/jobs/:id` expone `startedAt` / ETA / deadline; los tests nuevos pasan.
- [ ] **17) Bajar el techo de búsqueda por pista en servidor y acotar enriquecimiento Deezer**
  - Archivos: `src/spotify/YtDlpFallback.js`, `src/orchestrator.js`.
  - Criterio: en servidor el techo por pista es menor que ~48 min y el
    enriquecimiento Deezer tiene timeout propio visible; el CLI no cambia.
- [ ] **18) Exponer en el resumen cuántas pistas quedaron sin letra por rate-limit de lrclib**
  - Archivos: `src/orchestrator.js`, `server/lib/runner.js`.
  - Criterio: el resumen distingue «sin letra» de «sin letra por
    rate-limit»; hoy se mezclan.

## Fuera de la revisión — pedido por Toon el 18 dic 2026

El servidor corre en dos sitios: en el Debian (remoto, la app baja los archivos por la API) y en Termux en el celular (local). En Termux la música quedaba solo en `server/data/jobs/<id>/` y S!Play no la veía, porque solo escanea la carpeta compartida `~/storage/music/Spotify` y no puede leer la carpeta privada de Termux.

- [x] **19) Copiar la música terminada a la biblioteca local cuando el servidor corre en Termux** — HECHO (rama `mejoras/biblioteca-local-termux`, tests nuevos 16/16 en `test/biblioteca-local.test.js`)
  - Archivos: `src/config.js` (nueva opción `server.local_library_dir`), `server/lib/runner.js` (resolvedor `resolveLocalLibraryDir` y copiador `copyFinishedTracksToLocalLibrary`, llamados al terminar el job), `server/app.js` (pasa la opción al runner), `server/index.js` (la lee del `config.json` del repo al arrancar), `test/biblioteca-local.test.js` (nuevo).
  - Criterio de aceptación: con `server.local_library_dir` configurado, al terminar un job (también parcial, 49/52) las pistas ok se copian con audio + `.lrc` a esa carpeta preservando las rutas relativas (`Cumbia/Artista - Tema.opus`); las fallidas no se copian; la carpeta del job queda intacta para la descarga por API; sin la opción no se copia nada; un fallo de copia no cambia el estado del job y queda como aviso en el log; en el Debian no se configura y no cambia nada; los tests nuevos pasan.
  - Para probarlo en Termux hay que añadir `"server": { "local_library_dir": "~/storage/music/Spotify" }` al `config.json` del repo en Termux y luego `git pull` + reiniciar el servidor. En el Debian NO se pone nada.

## Ideas nuevas de Toon (18 dic 2026) — pendientes de priorizar

Toon las propuso como ideas para incorporar a la lista. Ninguna está implementada; cada una trae su "lo complicado" tal como él lo planteó.

- [ ] **20) Verificación por huella de audio, no por título**
  - Hoy el scoring decide por título, artista, duración y autoridad del canal: todo texto. Con Chromaprint (AcoustID, gratis y open source, herramienta `fpcalc`) se genera una huella acústica de lo descargado.
  - Archivos: `src/utils/audioFingerprint.js` (nuevo), `src/spotify/SpotifyDownloader.js` y/o scoring, `src/audit/libraryAudit.js`.
  - Criterio: dos archivos con nombres distintos pero misma grabación se detectan como duplicados; un archivo con el nombre correcto que en realidad es otra versión se detecta aunque dure casi lo mismo; en `--audit` los duplicados se encuentran por huella, no por nombre; la huella de una pista bien descargada queda guardada como referencia para futuras auditorías.
  - Lo complicado: no hay huella de referencia de Spotify contra la que comparar; se comparan candidatos entre sí (si el oficial y el de un canal de letras tienen la misma huella, son la misma grabación y se queda el de mejor calidad). `fpcalc` es dependencia de sistema, no de Node: hay que instalarlo donde corre el servidor.

- [ ] **21) Generar el .lrc cuando no existe, alineando con Whisper**
  - Hoy si qqmusic/lrclib/netease no tienen la letra sincronizada, la pista se queda sin `.lrc` o con letra plana. Idea: bajar la letra plana (casi siempre existe) y transcribir el audio en local con Whisper (gratis, modelo tiny o base) con timestamps por palabra; luego alinear la letra real contra la transcripción con alineación de secuencias (Needleman-Wunsch) y generar el `.lrc` sincronizado.
  - Archivos: `src/lyrics/whisperAlign.js` (nuevo), `src/utils/LyricsFetcher.js`, `src/orchestrator.js`.
  - Criterio: una pista sin letra sincronizada en proveedores termina con un `.lrc` generado y sincronizado; un `.lrc` descargado que corresponde a otra versión se detecta porque la letra no coincide con lo que canta el audio en ese segundo.
  - Lo complicado: Whisper en CPU es lento; corre como fase opcional en segundo plano, solo para pistas sin letra. En Termux no: en el servidor (Debian/Fedora).

- [ ] **22) Detector de calidad falsa**
  - El reporte mide bitrate con ffprobe, pero un archivo puede decir 320 kbps y ser un 128 re-encodeado. El bitrate miente; el espectro no. Analizando el espectrograma con ffmpeg: si el audio corta de golpe en 16 kHz, la fuente era pobre; si llega a 20 kHz con contenido real, es buena fuente.
  - Archivos: `src/report/qualityReport.js`, `src/utils/spectrumQuality.js` (nuevo).
  - Criterio: un "320 falso" se detecta como pobre aunque el contenedor diga 320; `--fix-quality` deja de perseguir bitrates pobres que suenan bien y detecta los falsos que hoy pasan como buenos; al elegir entre candidatos se prefiere el que suena mejor, no el que dice ser mejor.
  - Lo complicado: definir umbrales que no castiguen grabaciones viejas o géneros con poco contenido agudo; se calibra con la propia biblioteca de Toon.

- [ ] **23) Modo "vigía": la biblioteca se mantiene sola**
  - Hoy spo es reactivo: se corre el comando. Idea: spo recuerda qué playlists se siguen y detecta cambios: playlist actualizada en Spotify → descarga solo las pistas nuevas; una pista que falló por SABR o rate-limit → reintenta sola días después; apareció una fuente oficial de una pista que se tenía de un re-upload → la mejora sola y avisa; una pista en calidad pobre → upgrade automático con el mismo sistema `.bak` que ya existe.
  - Archivos: estado deseado persistido (nuevo, `server/lib/`), `src/orchestrator.js`, `server/lib/jobStore.js`.
  - Criterio: una playlist actualizada descarga solo lo nuevo; una pista fallida por SABR se reintenta sola días después sin acción manual; el estado deseado es "estas playlists deben existir así en mi disco" y spo reconcilia la diferencia (modelo Terraform aplicado a la música).
  - Lo complicado: no quemar rate-limit reintentando; extender la lógica que ya existe (circuit breakers y TTLs). Además el servidor hoy no tiene planificador: hace falta un cron/timer (systemd o interno) que dispare la reconciliación.

- [ ] **24) Grafo de versiones**
  - Hoy cada pista es independiente, pero una canción tiene versiones: original, remix, live, acústica, sped up, feat. distinto. Guardando relaciones (mismo ISRC = misma grabación; mismo título+artista pero distinta duración/huella = otra versión), spo puede avisar "esta pista de la playlist es el remix, pero en tu biblioteca ya tienes la original", no descargar dos veces lo mismo cuando aparece en 5 playlists con nombres ligeramente distintos, y en la auditoría distinguir "archivo equivocado" de "versión válida pero distinta a la pedida".
  - Archivos: `src/deezer/enrichMetadata.js`, `src/audit/libraryAudit.js`, `src/utils/versionGraph.js` (nuevo).
  - Criterio: la misma grabación en 5 playlists se descarga una sola vez; en la auditoría un remix no se marca igual que un archivo equivocado.
  - Lo complicado: el ISRC es la llave del grafo y ya se enriquece desde Deezer a medias; para que el grafo funcione el enriquecimiento tiene que estar activo (en el run de Termux del 18 dic estaba desactivado: `deezer.enabled = false`).

- [ ] **25) Recorte inteligente de intros y silencios**
  - Muchos audios de YouTube traen segundos de silencio, intro del canal u outro; la duración difiere de Spotify y hoy eso solo genera un hallazgo en auditoría. Con detección de silencio y análisis de energía se alinea el audio descargado contra la duración esperada: si sobran segundos al inicio y son silencio/intro, se recortan, y el `.lrc` se desplaza lo mismo para seguir sincronizado.
  - Archivos: `src/spotify/YtDlpFallback.js` y/o `src/orchestrator.js`, `src/utils/trimSilence.js` (nuevo, con `silencedetect` de ffmpeg).
  - Criterio: una canción que empieza con 3–4 s de silencio empieza a tiempo y la letra sigue sincronizada; las intros musicales legítimas no se tocan.
  - Lo complicado: no recortar intros musicales legítimas. Regla segura: solo recortar silencio casi total, nunca música; eso ya resuelve la mayoría de casos sin riesgo.

- [ ] **26) Predicción de fuente antes de descargar**
  - Hoy se descarga el candidato elegido y si falla se prueba el siguiente; descargar es lo caro. Sondeando candidatos sin bajarlos completos (formatos disponibles, bitrate real del stream, si es SABR-only, duración exacta) se arma el ranking final antes de gastar ancho de banda y cuota de rate-limit. Y guardando historial de qué canales suelen dar buena calidad y cuáles suelen fallar, el scoring aprende de las corridas anteriores: un canal que dio 20 pistas oficiales perfectas pesa más que uno desconocido con el mismo título.
  - Archivos: `src/spotify/YtDlpFallback.js`, `src/spotify/SpotifyDownloader.js`, `src/utils/sourceReputation.js` (nuevo).
  - Criterio: un candidato SABR-only se descarta antes de descargar; un canal con historial perfecto pesa más que uno desconocido con el mismo título.
  - Lo complicado: el sondeo debe ser barato (lista de formatos, sin descarga); la reputación es local, sin IA ni servicios externos: solo los propios logs, que ya se generan.
