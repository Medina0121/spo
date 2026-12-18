# Mejoras obligatorias — spo

Lista de todo lo que sí o sí se tiene que hacer, basada en la revisión de
`master` en `f7120f2` (merge PR #19, 16 dic 2026). El ítem 1 ya se subió
y mergeó a `master` como PR #20 (merge commit `8f9c5cc`, 17 dic 2026);
el ítem 2 quedó saltado por Toon (17 dic 23:22); el ítem 3 se subió
y mergeó a `master` como PR #21 (merge commit `b9e0cbd`, 17 dic 2026);
los ítems 4–18 siguen pendientes, sin subir; el ítem 19 (biblioteca local en Termux, fuera de la revisión) está hecho en local en la rama `mejoras/biblioteca-local-termux`, sin subir.

Reglas: código nuevo solo con arrow functions; clases solo cuando ya
existan o sean necesarias. Sin dependencias nuevas. Compatible hacia
atrás: no quitar campos que S!Play ya lee.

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
- [ ] **4) Límite de tamaño de playlist**
  - Archivos: `server/routes/jobs.js`, `src/spotify/SpotifyMetadata.js`.
  - Criterio: por encima de 200–300 pistas el job se rechaza o se procesa
    por lotes con checkpoint; nunca un job sin tope que ocupe el slot horas.

## P1 — Diagnóstico

- [ ] **5) Log por job en su carpeta + flush al terminar**
  - Archivos: `src/logger.js`, `server/lib/runner.js`.
  - Criterio: cada job deja su log en `server/data/jobs/<id>/` y se puede
    leer sin `journalctl`; tras terminar, el log está completo en disco.
- [ ] **6) No tragar errores en embed/Pathfinder, guardar última causa**
  - Archivos: `src/spotify/SpotifyMetadata.js`, `server/lib/jobStore.js`.
  - Criterio: un 429/403/timeout queda registrado con status HTTP y causa
    en `state.json` / `last-run.json`, sin tokens; no más `catch { return null; }`
    silencioso en ese camino.
- [ ] **7) Caché compartida entre jobs del servidor**
  - Archivos: `server/lib/runner.js`, `src/orchestrator.js`.
  - Criterio: reintentar la misma playlist reutiliza los chunks ya leídos
    (metadata/search en `server/data/cache/`); `last-run.json` sigue por job.
- [ ] **8) Cancelar un job (endpoint)**
  - Archivos: `server/routes/jobs.js`, `server/lib/runner.js`.
  - Criterio: `DELETE /api/jobs/:id` o `POST /:id/cancel` aborta el run,
    mata los hijos spotdl/yt-dlp y libera la cola; el job queda terminal.
- [ ] **9) Guardar progreso parcial de Pathfinder**
  - Archivos: `src/spotify/SpotifyMetadata.js`.
  - Criterio: las páginas ya mapeadas se persisten por chunks antes de
    terminar, para reanudar sin repetirlas tras un fallo.

## Seguridad

- [ ] **10) `trust proxy`**
  - Archivos: `server/app.js`, `server/lib/rateLimit.js`.
  - Criterio: detrás de Funnel, `req.ip` es la IP real del cliente y el
    límite de 10 jobs/hora se aplica por cliente, no por proxy.
- [ ] **11) Límite de intentos del código de acceso**
  - Archivos: `server/app.js` y/o `server/lib/rateLimit.js`.
  - Criterio: tras N intentos 401 seguidos desde una IP, bloqueo temporal;
    no se puede probar el código sin freno.
- [ ] **12) Negarse a arrancar expuesto sin código configurado**
  - Archivos: `server/index.js`, `server/app.js`.
  - Criterio: si no hay código de acceso configurado, el servidor no
    arranca expuesto (o avisa fuerte y no sirve la API sin auth).
- [ ] **13) Tope de disco/tamaño por job + chequeo de espacio**
  - Archivos: `server/lib/runner.js`, `server/lib/jobStore.js`.
  - Criterio: antes de encolar se comprueba espacio libre y hay tope de MB
    por job; un job largo no puede llenar el disco sin aviso.
- [ ] **14) Timeout y caché en `/api/cast/cover.jpg`**
  - Archivos: `server/routes/cast.js`.
  - Criterio: el `ffmpeg` por petición tiene timeout duro y la portada se
    cachea; una petición no puede retener el proceso.

## P2 — Robustez / UX / motor

- [ ] **15) Rotación/detección del hash Pathfinder**
  - Archivos: `src/spotify/SpotifyMetadata.js`.
  - Criterio: si el hash persistido deja de valer, se detecta y se prueba
    un alternativo o se avisa con código; no depender de un único hash
    hardcodeado en dos sitios.
- [ ] **16) Timeout global del job y ETA honesta**
  - Archivos: `server/lib/runner.js`, `server/routes/jobs.js`.
  - Criterio: deadline configurable por job y `GET /api/jobs/:id` expone
    `startedAt` / ETA; un job no puede ocupar el slot indefinidamente.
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
