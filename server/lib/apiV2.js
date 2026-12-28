// server/lib/apiV2.js
//
// Contrato API v2 para S!Play (operaciones sobre una colección que
// el cliente ya tiene en el celular). Todo puro y sin red: validación
// estricta del cuerpo, plan/diff contra el manifiesto mínimo del
// cliente, capacidades y resúmenes. La ejecución vive en
// server/lib/operationRunner.js; el router solo valida y encola.
//
// Operaciones:
// - download: como el job clásico, pero con tracks ricos (songId…).
// - check:    metadata fresca + diff contra knownTracks. NO descarga.
// - refresh:  metadata fresca; descarga solo pistas nuevas o con
//             audio faltante (y la letra que falte de esas pistas).
// - repair:   solo las acciones pedidas (download-missing / lyrics /
//             replace-audio), validadas contra la metadata fresca.
//
// El manifiesto del cliente es MÍNIMO a propósito: { songId, audio,
// lyrics } por pista. Nunca se persiste completo ni se loguea: el job
// guarda solo el plan resultante (tracks de la colección fresca con
// su diff) y los conteos. El código de acceso tampoco se guarda: el
// dueño del job es un principal derivado con HMAC (ver abajo).

import crypto from "node:crypto";
import { arlSessionStatus } from "./arlExpiry.js";
import {
  DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
  DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
} from "./limits.js";

export const API_VERSION = 2;
export const OPERATIONS = ["download", "check", "refresh", "repair"];
export const REPAIR_ACTIONS = ["download-missing", "lyrics", "replace-audio"];
export const MAX_KNOWN_TRACKS = 1000;
export const MAX_REPAIR_ACTIONS = 100;
export const JOBS_BODY_LIMIT = "256kb";
export const CLIENT_OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const SONG_ID_RE = /^[A-Za-z0-9]{8,64}$/;

// Principal dueño de un job: HMAC-SHA256 del código con una clave de
// proceso... no: debe sobrevivir reinicios (los jobs persisten en
// disco y el dueño debe seguir viéndolos tras reiniciar el Debian).
// Se deriva solo del código con un dominio fijo: mismo código →
// mismo principal siempre; código distinto → principal distinto. El
// valor guardado es un hash truncado: no revela el código ni sirve
// para autenticarse (la auth sigue comparando el código completo).
export const principalForCode = (code) =>
  `p_${crypto
    .createHmac("sha256", "spo-principal-v1")
    .update(String(code))
    .digest("hex")
    .slice(0, 32)}`;

// Sin códigos configurados (Termux local) todo es del mismo dueño:
// el filtrado por principal sigue funcionando igual y los jobs viejos
// sin dueño se ven (ver jobVisibleTo).
export const LOCAL_PRINCIPAL = "local";

// ¿Puede este principal ver el job? Con códigos configurados, un job
// sin dueño (creado antes de v2) NO se expone a nadie: fail closed.
// Sin códigos (local), todo visible como siempre.
export const jobVisibleTo = (job, principal, authConfigured) => {
  if (!authConfigured) return true;
  return Boolean(job?.ownerPrincipal) && job.ownerPrincipal === principal;
};

const fail = (errorCode, error) => ({ ok: false, errorCode, error });

const isPlainObject = (v) =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const unknownKeys = (obj, allowed) =>
  Object.keys(obj).filter((k) => !allowed.includes(k));

// Valida el cuerpo v2 de POST /api/jobs. Devuelve
// { ok:true, operation:{kind, clientOperationId, knownTracks,
// actions, options} } o { ok:false, errorCode, error }.
// Estricto: claves desconocidas, tipos y topes se rechazan con
// errorCode estable para que el cliente no tenga que parsear texto.
export const validateOperationBody = (body) => {
  if (!isPlainObject(body)) {
    return fail("INVALID_BODY", "El cuerpo debe ser un objeto JSON.");
  }
  // Compat: S!Play <= ed355a2 mandaba clientOperationId arriba, no
  // dentro de operation. Se acepta en ambos sitios (canónico:
  // dentro); si vienen los dos deben coincidir.
  const extra = unknownKeys(body, ["url", "apiVersion", "operation", "clientOperationId"]);
  if (extra.length > 0) {
    return fail(
      "INVALID_BODY",
      `Campos no soportados: ${extra.join(", ")}.`,
    );
  }
  if (body.apiVersion !== API_VERSION) {
    return fail(
      "UNSUPPORTED_API_VERSION",
      `apiVersion debe ser ${API_VERSION} (o ausente para el job clásico).`,
    );
  }
  const op = body.operation;
  if (!isPlainObject(op)) {
    return fail("INVALID_OPERATION", "Falta 'operation' (objeto).");
  }
  const opExtra = unknownKeys(op, [
    "kind",
    "clientOperationId",
    "knownTracks",
    "actions",
    "options",
  ]);
  if (opExtra.length > 0) {
    return fail(
      "INVALID_OPERATION",
      `Campos de operation no soportados: ${opExtra.join(", ")}.`,
    );
  }
  if (!OPERATIONS.includes(op.kind)) {
    return fail(
      "INVALID_OPERATION",
      `operation.kind debe ser uno de: ${OPERATIONS.join(", ")}.`,
    );
  }
  let clientOperationId = null;
  for (const candidate of [op.clientOperationId, body.clientOperationId]) {
    if (candidate === undefined) continue;
    if (
      typeof candidate !== "string" ||
      !CLIENT_OPERATION_ID_RE.test(candidate)
    ) {
      return fail(
        "INVALID_CLIENT_OPERATION_ID",
        "clientOperationId debe ser texto de 8 a 128 caracteres [A-Za-z0-9._:-].",
      );
    }
    if (clientOperationId !== null && clientOperationId !== candidate) {
      return fail(
        "INVALID_CLIENT_OPERATION_ID",
        "clientOperationId de arriba y de operation no coinciden.",
      );
    }
    clientOperationId = candidate;
  }

  // knownTracks: manifiesto mínimo del cliente. Obligatorio en
  // check/refresh (sin él no hay diff posible); en download/repair
  // puede venir vacío o ausente.
  let knownTracks = [];
  if (op.knownTracks !== undefined) {
    if (!Array.isArray(op.knownTracks)) {
      return fail("INVALID_KNOWN_TRACKS", "knownTracks debe ser un arreglo.");
    }
    if (op.knownTracks.length > MAX_KNOWN_TRACKS) {
      return fail(
        "KNOWN_TRACKS_TOO_MANY",
        `knownTracks trae ${op.knownTracks.length} pistas y el máximo es ${MAX_KNOWN_TRACKS}.`,
      );
    }
    const seen = new Set();
    for (const entry of op.knownTracks) {
      if (!isPlainObject(entry)) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          "Cada knownTrack debe ser un objeto {songId, audio, lyrics}.",
        );
      }
      const entryExtra = unknownKeys(entry, ["songId", "audio", "lyrics"]);
      if (entryExtra.length > 0) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          `knownTracks solo admite songId/audio/lyrics (recibido: ${entryExtra.join(", ")}).`,
        );
      }
      if (typeof entry.songId !== "string" || !SONG_ID_RE.test(entry.songId)) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          "Cada knownTrack necesita songId válido de Spotify.",
        );
      }
      if (seen.has(entry.songId)) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          `songId duplicado en knownTracks: ${entry.songId}.`,
        );
      }
      seen.add(entry.songId);
      // Canónico: audio boolean, lyrics synced|plain|none. Compat
      // S!Play <= ed355a2: audio 'present'|'missing' y lyrics
      // 'missing'|'unknown' (ambos = sin letra conocida = none).
      const audio =
        typeof entry.audio === "boolean"
          ? entry.audio
          : entry.audio === "present"
            ? true
            : entry.audio === "missing"
              ? false
              : null;
      if (audio === null) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          "knownTrack.audio debe ser true o false.",
        );
      }
      const lyrics =
        entry.lyrics === "missing" || entry.lyrics === "unknown"
          ? "none"
          : entry.lyrics;
      if (!["synced", "plain", "none"].includes(lyrics)) {
        return fail(
          "INVALID_KNOWN_TRACKS",
          "knownTrack.lyrics debe ser 'synced', 'plain' o 'none'.",
        );
      }
      knownTracks.push({ songId: entry.songId, audio, lyrics });
    }
  } else if (op.kind === "check" || op.kind === "refresh") {
    return fail(
      "INVALID_KNOWN_TRACKS",
      `operation.knownTracks es obligatorio en ${op.kind} (puede ser []).`,
    );
  }

  // actions: solo repair, 1..100, sin duplicados por songId+type.
  let actions = [];
  if (op.actions !== undefined) {
    if (op.kind !== "repair") {
      // Compat: S!Play mandaba actions: [] en toda operación.
      // Vacío se ignora; con acciones sí es error (no se ejecutan
      // a medias ni se finge que se pidieron).
      if (Array.isArray(op.actions) && op.actions.length === 0) {
        // actions queda []
      } else {
        return fail(
          "INVALID_ACTIONS",
          "operation.actions solo aplica a repair.",
        );
      }
    } else {
    if (!Array.isArray(op.actions) || op.actions.length === 0) {
      return fail(
        "INVALID_ACTIONS",
        "repair necesita actions con al menos una acción.",
      );
    }
    if (op.actions.length > MAX_REPAIR_ACTIONS) {
      return fail(
        "ACTIONS_TOO_MANY",
        `actions trae ${op.actions.length} y el máximo es ${MAX_REPAIR_ACTIONS}.`,
      );
    }
    const seen = new Set();
    for (const action of op.actions) {
      if (!isPlainObject(action)) {
        return fail(
          "INVALID_ACTIONS",
          "Cada acción debe ser un objeto {type, songId}.",
        );
      }
      const actionExtra = unknownKeys(action, ["type", "songId"]);
      if (actionExtra.length > 0) {
        return fail(
          "INVALID_ACTIONS",
          `Las acciones solo admiten type/songId (recibido: ${actionExtra.join(", ")}).`,
        );
      }
      if (!REPAIR_ACTIONS.includes(action.type)) {
        return fail(
          "INVALID_ACTIONS",
          `action.type debe ser uno de: ${REPAIR_ACTIONS.join(", ")}.`,
        );
      }
      if (typeof action.songId !== "string" || !SONG_ID_RE.test(action.songId)) {
        return fail(
          "INVALID_ACTIONS",
          "Cada acción necesita songId válido de Spotify.",
        );
      }
      const key = `${action.type}:${action.songId}`;
      if (seen.has(key)) {
        return fail("INVALID_ACTIONS", `Acción duplicada: ${key}.`);
      }
      seen.add(key);
      actions.push({ type: action.type, songId: action.songId });
    }
    }
  } else if (op.kind === "repair") {
    return fail("INVALID_ACTIONS", "repair necesita operation.actions.");
  }

  // options: interruptores acotados; nada de rutas ni flags del motor.
  const options = { lyrics: true, includePlainLyrics: true };
  if (op.options !== undefined) {
    if (!isPlainObject(op.options)) {
      return fail("INVALID_OPTIONS", "operation.options debe ser un objeto.");
    }
    // Compat: S!Play mandaba options.deviceId. Se valida la forma
    // y se descarta: no se persiste, no se loguea, no decide nada
    // (el dueño del job es el principal del código de acceso).
    const optExtra = unknownKeys(op.options, ["lyrics", "includePlainLyrics", "deviceId"]);
    if (optExtra.length > 0) {
      return fail(
        "INVALID_OPTIONS",
        `Opciones no soportadas: ${optExtra.join(", ")}.`,
      );
    }
    if (
      op.options.deviceId !== undefined &&
      (typeof op.options.deviceId !== "string" || op.options.deviceId.length > 128)
    ) {
      return fail("INVALID_OPTIONS", "options.deviceId debe ser texto corto.");
    }
    for (const key of ["lyrics", "includePlainLyrics"]) {
      if (op.options[key] !== undefined) {
        if (typeof op.options[key] !== "boolean") {
          return fail("INVALID_OPTIONS", `options.${key} debe ser true o false.`);
        }
        options[key] = op.options[key];
      }
    }
  }

  return {
    ok: true,
    operation: { kind: op.kind, clientOperationId, knownTracks, actions, options },
  };
};

// Estado local de una pista fresca según el manifiesto:
// - new: no estaba en el celular.
// - present: audio presente.
// - missing-audio: conocida pero sin audio (descarga fallida/borrada).
export const localStateOf = (known) => {
  if (!known) return "new";
  return known.audio ? "present" : "missing-audio";
};

export const lyricsStateOf = (known) => {
  if (!known) return "unknown";
  if (known.lyrics === "synced") return "synced";
  if (known.lyrics === "plain") return "plain";
  return "none";
};

// Diff de una pista fresca contra el manifiesto (para check/refresh).
export const diffOf = (known) => {
  if (!known) return "new";
  if (!known.audio) return "missing-audio";
  if (known.lyrics === "none") return "missing-lyrics";
  if (known.lyrics === "plain") return "plain-lyrics";
  return "up-to-date";
};

// Plan de ejecución: qué se hace con cada pista fresca.
// Devuelve Map songId -> { action, diff, localState, lyricsState }
// con action en: download | lyrics | replace-audio | none.
// - download: todas download.
// - check: todas none (solo diff).
// - refresh: download solo nuevas/sin audio; el resto none (la
//   letra faltante de una pista presente NO se baja en refresh:
//   para eso está repair lyrics, explícito).
// - repair: solo las acciones pedidas; una pista puede llevar
//   download+lyrics combinadas como download (la descarga ya trae
//   letra) y replace-audio manda sobre lyrics.
export const buildPlan = ({ kind, freshTracks, knownTracks = [], actions = [] }) => {
  const knownById = new Map(knownTracks.map((k) => [k.songId, k]));
  const actionById = new Map();
  for (const action of actions) {
    const list = actionById.get(action.songId) ?? [];
    list.push(action.type);
    actionById.set(action.songId, list);
  }
  const plan = new Map();
  for (const track of freshTracks) {
    const songId = track.song_id ?? track.songId ?? null;
    const known = songId ? knownById.get(songId) : undefined;
    const diff = diffOf(known);
    let action = "none";
    if (kind === "download") {
      action = "download";
    } else if (kind === "refresh") {
      action = diff === "new" || diff === "missing-audio" ? "download" : "none";
    } else if (kind === "repair") {
      const requested = actionById.get(songId) ?? [];
      if (requested.includes("replace-audio")) action = "replace-audio";
      else if (requested.includes("download-missing")) action = "download";
      else if (requested.includes("lyrics")) action = "lyrics";
    }
    plan.set(songId, {
      action,
      diff,
      localState: localStateOf(known),
      lyricsState: lyricsStateOf(known),
    });
  }
  return plan;
};

// Conteos del plan (operation.plan) y resumen final separado del
// summary clásico (operation.result / summary.operation).
export const summarizePlan = (plan) => {
  const counts = {
    total: plan.size,
    download: 0,
    lyrics: 0,
    replaceAudio: 0,
    none: 0,
    new: 0,
    missingAudio: 0,
    missingLyrics: 0,
    plainLyrics: 0,
    upToDate: 0,
  };
  for (const entry of plan.values()) {
    if (entry.action === "download") counts.download++;
    else if (entry.action === "lyrics") counts.lyrics++;
    else if (entry.action === "replace-audio") counts.replaceAudio++;
    else counts.none++;
    if (entry.diff === "new") counts.new++;
    else if (entry.diff === "missing-audio") counts.missingAudio++;
    else if (entry.diff === "missing-lyrics") counts.missingLyrics++;
    else if (entry.diff === "plain-lyrics") counts.plainLyrics++;
    else counts.upToDate++;
  }
  return counts;
};

// Resumen de la operación a partir de las tracks finales. Separado
// del summary clásico {total, ok, failed, withLyrics…} para que el
// cliente viejo siga leyendo lo mismo y el nuevo lea esto.
export const summarizeOperation = (tracks) => {
  const counts = {
    total: tracks.length,
    planned: 0,
    downloaded: 0,
    lyricsOnly: 0,
    replaced: 0,
    skipped: 0,
    present: 0,
    failed: 0,
    withSyncedLyrics: 0,
    withPlainLyrics: 0,
    withoutLyrics: 0,
  };
  for (const t of tracks) {
    if (t.action && t.action !== "none") counts.planned++;
    if (t.status === "failed") counts.failed++;
    if (t.action === "download" && t.status === "ok") counts.downloaded++;
    if (t.action === "lyrics" && t.status === "ok") counts.lyricsOnly++;
    if (t.action === "replace-audio" && t.status === "ok") counts.replaced++;
    if (t.action === "none" && t.diff === "up-to-date") counts.present++;
    if (t.status === "skipped") counts.skipped++;
    if (t.lyricsState === "synced") counts.withSyncedLyrics++;
    else if (t.lyricsState === "plain") counts.withPlainLyrics++;
    else if (t.lyricsState === "none") counts.withoutLyrics++;
  }
  return counts;
};

// Capacidades reales del servidor para que S!Play decida sin
// adivinar: operaciones, features y límites vigentes.
export const buildCapabilities = ({
  maxPlaylistTracks,
  jobTimeoutMs,
  maxJobMb,
  minFreeDiskMb,
  authConfigured,
  multiplePrincipals,
  mediaTools = null,
  youtubeBotCheck = null,
  youtubePoToken = null,
  youtubeProxy = null,
  soundcloud = null,
  // [#RESCATE-DEEZER] Config deezer_rescue + estado resuelto por
  // el llamador (deezerStatus, docker inspect + caché 30 s).
  deezerRescue = null,
  deezerStatus = null,
  orchestrator = null,
  maxActiveJobsPerPrincipal = DEFAULT_MAX_ACTIVE_JOBS_PER_PRINCIPAL,
  maxActiveJobsGlobal = DEFAULT_MAX_ACTIVE_JOBS_GLOBAL,
  now = Date.now(),
}) => ({
  apiVersion: API_VERSION,
  operations: [...OPERATIONS],
  repairActions: [...REPAIR_ACTIONS],
  features: {
    freshMetadata: true,
    planDiff: true,
    checkWithoutDownload: true,
    refreshOnlyMissing: true,
    lyricsOnly: true,
    plainLyricsFile: true,
    // Alias que lee S!Play (features.plainLyrics / features.cancel):
    // la cancelación existe desde el job clásico (POST .../cancel).
    plainLyrics: true,
    cancel: true,
    replaceAudio: true,
    idempotentClientOperationId: true,
    dedupeActiveOperation: true,
    perPrincipalJobs: true,
    multipleAccessCodes: Boolean(multiplePrincipals),
    accessCodeRequired: Boolean(authConfigured),
    sseOperationEvents: true,
    reuseLocal: false,
    // Bot-check tipado por pista/operación + circuito por proceso:
    // el cliente puede esperar retryAfterSec sin parsear texto.
    youtubeBotCheck: true, youtubeEgress: true, persistentQueue: true, waitingWindow: true,
    trackReasonCodes: true,
    mediaToolsStatus: true,
    youtubePoTokenLocal: true,
    youtubeLocalProxy: true,
    // [#ORQUESTADOR-PARALELO] Capacidades del servidor, no del
    // config: el rescate existe aunque esté apagado.
    orchestratorParallel: true,
    deezerRescue: true,
    deezerSessionExpiry: true,
    perPrincipalActiveJobLimit: true,
    catalogSearch: true,
    catalogPreview: true,
    soundcloudRescue: true,
  },
  // Herramientas reales del servidor. Sin ffprobe la descarga
  // sigue degradada (sin verificación ni calidad medida); sin
  // ffmpeg la extracción falla. El cliente lo muestra tal cual.
  tools: mediaTools
    ? {
        ffmpegAvailable: mediaTools.ffmpegAvailable ?? null,
        ffprobeAvailable: mediaTools.ffprobeAvailable ?? null,
        ffmpegVersion: mediaTools.ffmpeg?.version ?? null,
        ffprobeVersion: mediaTools.ffprobe?.version ?? null,
        degraded: mediaTools.degraded ?? [],
        warnings: mediaTools.warnings ?? [],
        installHint: mediaTools.installHint ?? null,
      }
    : null,
  youtube: {
    poToken: youtubePoToken
      ? {
          provider: youtubePoToken.provider ?? "auto",
          enabled: Boolean(youtubePoToken.enabled),
          available: Boolean(youtubePoToken.available),
          providerHealthy: Boolean(youtubePoToken.providerHealthy),
          providerVersion: youtubePoToken.providerVersion ?? null,
          pluginAvailable: Boolean(youtubePoToken.pluginAvailable),
          pluginVersion: youtubePoToken.pluginVersion ?? null,
          ytDlpVersion: youtubePoToken.ytDlpVersion ?? null,
          url: youtubePoToken.url ?? null,
          reasonCode: youtubePoToken.reasonCode ?? null,
          checkedAt: youtubePoToken.checkedAt ?? null,
          playerClient: youtubePoToken.playerClient ?? "auto",
          generationConfirmed: Boolean(youtubePoToken.generationConfirmed),
          poDiagnostics: youtubePoToken.poDiagnostics ?? null,
        }
      : null,
    jsRuntime: youtubePoToken?.jsRuntime ?? null,
    proxy: youtubeProxy ? { configured: Boolean(youtubeProxy.configured), available: youtubeProxy.available ?? null, scheme: youtubeProxy.scheme ?? null, host: youtubeProxy.host ?? null, port: youtubeProxy.port ?? null, reasonCode: youtubeProxy.reasonCode ?? null, checkedAt: youtubeProxy.checkedAt ?? null } : null,
    egresses: (youtubeBotCheck?.egresses?.length ? youtubeBotCheck.egresses : [{id:"direct",kind:"direct",state:youtubeBotCheck?.open?"limited":"ready",nextAttemptAt:youtubeBotCheck?.nextAttemptAt??youtubeBotCheck?.retryAt??null,proxyConfigured:Boolean(youtubeProxy?.configured)}]).map(e=>({id:e.id,kind:e.kind,state:e.state,nextAttemptAt:e.nextAttemptAt??null,poAvailable:e.poAvailable??youtubePoToken?.available??null,proxyConfigured:Boolean(e.proxyConfigured)})),
    botCheck: {
          reasonCode: "YOUTUBE_EGRESS_LIMITED", legacyReasonCode:"YOUTUBE_BOT_CHECK",
          circuitOpen: Boolean(youtubeBotCheck?.open ?? youtubeBotCheck?.circuitOpen),
          cooldownMs: youtubeBotCheck?.cooldownMs ?? null,
          retryAfterSec: youtubeBotCheck?.retryAfterSec ?? 0,
          retryAt: youtubeBotCheck?.retryAt ?? null,
          nextAttemptAt: youtubeBotCheck?.nextAttemptAt ?? youtubeBotCheck?.retryAt ?? null,
        },
  },
  // [#RESCATE-SOUNDCLOUD] Segunda fuente de audio (rescate tras
  // YouTube). Solo config, sin llamadas de red: el cliente sabe si
  // el rescate está encendido y con qué límites. Apagado por
  // defecto (soundcloud.enabled=false).
  soundcloud: {
    enabled: Boolean(soundcloud?.enabled),
    searchCount: Number(soundcloud?.search_count ?? soundcloud?.searchCount ?? 5) || 5,
    minBitrateKbps: Number(soundcloud?.min_bitrate_kbps ?? soundcloud?.minBitrateKbps ?? 128) || 128,
    maxDownloadAttempts: Number(soundcloud?.max_download_attempts ?? soundcloud?.maxDownloadAttempts ?? 2) || 2,
  },
  // [#RESCATE-DEEZER] Rescate vía Deemix en Docker. El estado
  // (available/containerRunning/reasonCode/checkedAt) lo resuelve
  // el llamador con `deezerStatus()` (docker inspect + caché 30 s,
  // sin red ni ARL); aquí solo se expone lo que ya trae, sin tocar
  // la red. La ARL nunca aparece: no hay campo para ella. El
  // estado solo dice si el contenedor corre, no si la sesión es
  // válida (eso solo se sabe al descargar).
  deezer: {
    enabled: Boolean(deezerRescue?.enabled),
    container: String(deezerRescue?.container ?? "deemix"),
    musicDirConfigured: Boolean(deezerRescue?.music_dir),
    available: deezerStatus?.available ?? null,
    containerRunning: deezerStatus?.containerRunning ?? null,
    reasonCode: deezerStatus?.reasonCode ?? null,
    checkedAt: deezerStatus?.checkedAt ?? null,
    // Vencimiento ESTIMADO de la sesión de rescate desde la fecha
    // configurada (nunca el valor de la ARL): state ok | expiring |
    // expired | not-configured | invalid | disabled. Sin fecha no
    // hay aviso falso; el cliente avisa solo en expiring/expired.
    session: arlSessionStatus({ deezerRescue: deezerRescue ?? {}, now }),
  },
  // [#ORQUESTADOR-PARALELO] Evaluación en paralelo por pista.
  // Solo config, sin llamadas de red. Apagado por defecto.
  orchestrator: {
    enabled: Boolean(orchestrator?.enabled),
    parallelEvaluation: Boolean(orchestrator?.parallel_evaluation ?? true),
    tier2Enabled: Boolean(orchestrator?.tier2_enabled ?? true),
    tier2MinPrimaryFailures: Number(orchestrator?.tier2_min_primary_failures ?? 2) || 2,
    primaries: ["youtube", "deezer"],
    tier2: ["soundcloud"],
  },
  limits: {
    maxPlaylistTracks,
    maxKnownTracks: MAX_KNOWN_TRACKS,
    maxRepairActions: MAX_REPAIR_ACTIONS,
    jobsBodyBytes: 256 * 1024,
    jobTimeoutMs,
    maxJobMb,
    minFreeDiskMb,
    maxJobsPerHourPerIp: 10,
    maxActiveJobsPerPrincipal,
    maxActiveJobsGlobal,
  },
});
