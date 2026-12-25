// src/utils/youtubeBotCheck.js
//
// Bot-check de YouTube ("Sign in to confirm you're not a bot"):
// muro de IP/sesión, no fallo de la pista ni del canal. La respuesta
// segura es parar de pegarle a YouTube un rato: ni más queries de
// YouTube Music/ytsearch, ni probe, ni clientes alternos, ni pool
// ampliado, ni cookies/cuentas como rescate. Esos reintentos no
// distinguen la versión correcta y solo agravan el muro.
//
// El circuito vive en memoria del proceso (servidor: sobrevive entre
// jobs; CLI: dura la corrida) con TTL acotado. No se persiste: un
// reinicio no debe heredar un bloqueo viejo sin evidencia nueva, y
// el primer intento tras el TTL vuelve a probar una sola vez.

import AppError from "../errors/AppError.js";
import { isBotCheckError } from "./sourceReputation.js";

export { isBotCheckError };

export const YOUTUBE_BOT_CHECK = "YOUTUBE_BOT_CHECK";
// 30 min: más que el sleep de rate-limit (90 s, que es otro muro) y
// menos que la hora que YouTube anuncia para rate-limit. Suficiente
// para no quemar la playlist entera contra el muro sin castigar el
// reintento manual de Arturo toda la tarde.
export const DEFAULT_BOT_CHECK_COOLDOWN_MS = 30 * 60_000;
export const MAX_BOT_CHECK_COOLDOWN_MS = 6 * 3600_000;

export const normalizeBotCheckCooldownMs = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_BOT_CHECK_COOLDOWN_MS;
  return Math.min(Math.floor(n), MAX_BOT_CHECK_COOLDOWN_MS);
};

export const botCheckMessage = ({ retryAfterSec = null, blocked = false } = {}) => {
  const wait =
    Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? retryAfterSec >= 120
        ? ` Espera unos ${Math.ceil(retryAfterSec / 60)} min y reintenta solo las pistas faltantes.`
        : ` Espera unos ${Math.ceil(retryAfterSec)} s y reintenta solo las pistas faltantes.`
      : " Espera un rato y reintenta solo las pistas faltantes.";
  return blocked
    ? `YouTube sigue pidiendo confirmar que no eres un bot, así que spo no volvió a buscar ni descargar para no agravar el bloqueo.${wait}`
    : `YouTube pidió confirmar que no eres un bot y bloqueó la búsqueda/descarga desde este servidor. No es que la pista no exista ni que el candidato sea incorrecto.${wait}`;
};

export const createYoutubeBotCheckCircuit = ({
  cooldownMs = DEFAULT_BOT_CHECK_COOLDOWN_MS,
  now = () => Date.now(),
} = {}) => {
  let ttlMs = normalizeBotCheckCooldownMs(cooldownMs);
  let openedAtMs = null;
  let openUntilMs = null;
  let source = null;
  let triggers = 0;
  let blocked = 0;
  let openedWithProviderStateKey = null;

  const remainingMs = () => {
    if (openUntilMs === null) return 0;
    const left = openUntilMs - now();
    if (left <= 0) {
      openedAtMs = null;
      openUntilMs = null;
      source = null;
      openedWithProviderStateKey = null;
      return 0;
    }
    return left;
  };

  const status = () => {
    const left = remainingMs();
    return {
      reasonCode: YOUTUBE_BOT_CHECK,
      open: left > 0,
      cooldownMs: ttlMs,
      retryAfterSec: left > 0 ? Math.ceil(left / 1000) : 0,
      retryAt: left > 0 ? new Date(openUntilMs).toISOString() : null,
      openedAt: openedAtMs ? new Date(openedAtMs).toISOString() : null,
      source,
      providerStateKey: openedWithProviderStateKey,
      triggers,
      blocked,
    };
  };

  const makeError = ({ blocked: wasBlocked = false, at = null } = {}) => {
    const current = status();
    const err = new AppError(
      botCheckMessage({
        retryAfterSec: current.retryAfterSec,
        blocked: wasBlocked,
      }),
      YOUTUBE_BOT_CHECK,
    );
    err.reasonCode = YOUTUBE_BOT_CHECK;
    err.botCheck = true;
    err.circuitOpen = current.open;
    err.circuitBlocked = wasBlocked;
    err.retryAfterSec = current.retryAfterSec;
    err.retryAt = current.retryAt;
    err.botCheckSource = at ?? current.source;
    return err;
  };

  return {
    // Config del job/corrida: ajusta el TTL de la PRÓXIMA apertura.
    // Una apertura vigente no se alarga ni se acorta a mitad de job.
    configure: (nextCooldownMs) => {
      ttlMs = normalizeBotCheckCooldownMs(nextCooldownMs);
      return ttlMs;
    },
    status,
    isOpen: () => remainingMs() > 0,
    // Primer bot-check real: abre. Si ya estaba abierto (otra pista
    // en vuelo chocó con el mismo muro), NO extiende el TTL: sin
    // eso, una playlist grande empujaría el reintento para siempre.
    open: (at = "youtube", providerStateKey = null) => {
      triggers++;
      if (remainingMs() <= 0) {
        openedAtMs = now();
        openUntilMs = openedAtMs + ttlMs;
        source = at;
        openedWithProviderStateKey = providerStateKey;
      }
      return makeError({ blocked: false, at });
    },
    // Antes de cualquier llamada yt-dlp a YouTube: si el circuito
    // está abierto, error tipado sin tocar la red.
    assertClosed: (at = "youtube", providerStatus = null) => {
      if (remainingMs() <= 0) return null;
      // Proveedor PO recién instalado/reiniciado: la evidencia que
      // abrió el circuito era sin token; con provider+plugin sanos
      // se permite UN intento nuevo. Si vuelve bot-check, se abre
      // otra vez ya con la nueva clave y no se resetea en bucle.
      if (
        providerStatus?.available === true &&
        providerStatus.stateKey &&
        providerStatus.stateKey !== openedWithProviderStateKey
      ) {
        openedAtMs = null;
        openUntilMs = null;
        source = null;
        openedWithProviderStateKey = null;
        return null;
      }
      blocked++;
      throw makeError({ blocked: true, at });
    },
    error: makeError,
    // Solo tests / diagnóstico manual: producción no lo cierra a
    // mano porque cerrar sin esperar reintroduce el martilleo.
    reset: () => {
      openedAtMs = null;
      openUntilMs = null;
      source = null;
      openedWithProviderStateKey = null;
      triggers = 0;
      blocked = 0;
    },
  };
};

// Único circuito del proceso: el servidor atiende jobs de 1 en 1 y
// el CLI es una corrida; compartirlo evita que el job siguiente
// repita el martilleo que el anterior ya comprobó.
export const sharedYoutubeBotCheckCircuit =
  createYoutubeBotCheckCircuit();

export const isYoutubeBotCheckFailure = (err) =>
  err?.code === YOUTUBE_BOT_CHECK || err?.code === "YOUTUBE_EGRESS_LIMITED" ||
  err?.reasonCode === YOUTUBE_BOT_CHECK || err?.reasonCode === "YOUTUBE_EGRESS_LIMITED" ||
  err?.botCheck === true ||
  isBotCheckError(err);
