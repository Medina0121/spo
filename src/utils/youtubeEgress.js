// Salidas YouTube como identidades completas: directo y proxy local
// (WARP) tienen circuito, presupuesto y ritmo propios. El estado se
// persiste atómicamente para que reiniciar spo no borre un límite ya
// comprobado ni vuelva a martillar la misma salida.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AppError from "../errors/AppError.js";
import { parseYoutubeProxyUrl } from "./youtubeProxy.js";

export const YOUTUBE_EGRESS_LIMITED = "YOUTUBE_EGRESS_LIMITED";
const HOUR = 3600_000;
const expand = (p) => String(p || "").startsWith("~/") ? path.join(os.homedir(), String(p).slice(2)) : p;

export const createYoutubeEgressManager = ({ statePath = "", proxyUrl = "", cooldownMs = 30*60_000, minIntervalMs = 20_000, budgetPerHour = 60, now = () => Date.now(), random = Math.random } = {}) => {
  let definitions = [];
  let state = { version: 2, egresses: {}, poolLimitedUntil: 0, poolFailures: 0, lastBotCheckAt: 0 };
  let loadedPath = null;
  const configure = ({ proxyUrl: nextProxy = proxyUrl, statePath: nextPath = statePath, cooldownMs: nextCooldown = cooldownMs, minIntervalMs: nextInterval = minIntervalMs, budgetPerHour: nextBudget = budgetPerHour } = {}) => {
    proxyUrl = nextProxy || ""; statePath = nextPath || "";
    cooldownMs = Math.min(Math.max(Number(nextCooldown)||30*60_000, 60_000), 6*HOUR);
    minIntervalMs = Math.min(Math.max(Number(nextInterval)||0, 0), 10*60_000);
    budgetPerHour = Math.min(Math.max(Math.floor(Number(nextBudget)||60), 1), 1000);
    const parsed = parseYoutubeProxyUrl(proxyUrl);
    definitions = [{ id: "direct", kind: "direct", proxyUrl: "" }];
    if (parsed && !parsed.invalid) definitions.push({ id: "warp", kind: "warp", proxyUrl: parsed.url });
    if (statePath && loadedPath !== statePath) {
      loadedPath = statePath;
      try { const raw = JSON.parse(fs.readFileSync(expand(statePath), "utf8")); if (raw?.egresses) state = { version: 2, poolLimitedUntil: 0, poolFailures: 0, lastBotCheckAt: 0, ...raw }; } catch {}
    }
    for (const d of definitions) state.egresses[d.id] ??= { limitedUntil: 0, failures: 0, successes: 0, attempts: 0, lastAttemptAt: 0, windowStart: 0, windowUsed: 0 };
    return definitions;
  };
  const persist = () => {
    if (!statePath) return;
    try {
      const file = expand(statePath); fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(state, null, 2)); fs.renameSync(tmp, file);
    } catch {}
  };
  const snapshot = (d, { poAvailable = null, proxyAvailable = null } = {}) => {
    const s = state.egresses[d.id]; const t = now();
    const limited = s.limitedUntil > t || (state.poolLimitedUntil||0) > t;
    const budgetReset = s.windowStart + HOUR;
    const budgetLimited = s.windowUsed >= budgetPerHour && budgetReset > t;
    const next = Math.max(limited ? Math.max(s.limitedUntil, state.poolLimitedUntil||0) : 0, budgetLimited ? budgetReset : 0, s.lastAttemptAt ? s.lastAttemptAt + minIntervalMs : 0);
    return { id: d.id, kind: d.kind, state: limited || budgetLimited ? "limited" : "ready", nextAttemptAt: next > t ? new Date(next).toISOString() : null, poAvailable, proxyConfigured: Boolean(d.proxyUrl), proxyAvailable: d.proxyUrl ? proxyAvailable : null, failures: s.failures, successes: s.successes, attempts: s.attempts, budgetUsed: s.windowUsed, budgetPerHour, poolFailures: state.poolFailures||0 };
  };
  const list = (opts) => { configure(); return definitions.map((d) => snapshot(d, opts)); };
  const acquire = () => {
    configure(); const t = now();
    const candidates = definitions.map((d) => ({ d, snap: snapshot(d), s: state.egresses[d.id] }))
      .filter(({ snap }) => snap.state === "ready")
      .sort((a,b) => (a.s.failures-b.s.failures) || (a.s.lastAttemptAt-b.s.lastAttemptAt));
    if (!candidates.length) {
      const snaps = list(); const nextAttemptAt = snaps.map(s=>s.nextAttemptAt).filter(Boolean).sort()[0] ?? null;
      const err = new AppError("YouTube está limitando las salidas disponibles; spo esperará la siguiente ventana sin seguir pegándole.", YOUTUBE_EGRESS_LIMITED);
      err.reasonCode = YOUTUBE_EGRESS_LIMITED; err.legacyReasonCode = "YOUTUBE_BOT_CHECK"; err.botCheck = true; err.circuitOpen = true;
      err.nextAttemptAt = nextAttemptAt; err.retryAt = nextAttemptAt; err.retryAfterSec = nextAttemptAt ? Math.max(1, Math.ceil((Date.parse(nextAttemptAt)-t)/1000)) : 1800;
      err.egressId = snaps.filter(s=>s.nextAttemptAt).sort((a,b)=>a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0]?.id ?? snaps[0]?.id ?? null; err.egresses = snaps; throw err;
    }
    const { d, s } = candidates[0];
    const waitMs = Math.max(0, (s.lastAttemptAt + minIntervalMs) - t);
    if (!s.windowStart || t - s.windowStart >= HOUR) { s.windowStart = t; s.windowUsed = 0; }
    s.lastAttemptAt = t + waitMs; s.windowUsed++; s.attempts++; persist();
    return { ...d, waitMs };
  };
  const recordSuccess = (id) => { const s=state.egresses[id]; if(!s)return; s.successes++; s.failures=0; s.limitedUntil=0; state.poolLimitedUntil=0; state.poolFailures=0; persist(); };
  const recordLimited = (id, source=null) => {
    const s=state.egresses[id]; if(!s)return null; s.failures++;
    const t = now(); state.lastBotCheckAt = t;
    // Cadencia real: el primer bot-check de una salida espera el
    // cooldown base y la otra salida sana puede intentarse en el
    // mismo job. Pero si ya hubo un episodio con TODAS limitadas
    // (poolFailures>0) o esta salida repite, mínimo 2 h y se
    // extiende el pool completo a la MISMA hora: nada de despertar
    // minutos después porque expiró el circuito viejo de la otra.
    const repeated = s.failures >= 2 || (state.poolFailures||0) > 0;
    let base = Math.min(cooldownMs * (2 ** Math.min(s.failures-1,3)), 6*HOUR);
    if (repeated) base = Math.max(base, 2*HOUR);
    const jitter = Math.floor(base * 0.15 * random());
    s.limitedUntil = t + base + jitter; s.lastSource=source;
    const allLimited = definitions.every((d) => (state.egresses[d.id]?.limitedUntil||0) > t);
    if (allLimited || (state.poolFailures||0) > 0) {
      state.poolFailures = (state.poolFailures||0) + 1;
      const poolBase = Math.min(Math.max(2*HOUR, cooldownMs * (2 ** Math.min(state.poolFailures,3))), 6*HOUR);
      const poolUntil = t + poolBase + Math.floor(poolBase * 0.15 * random());
      state.poolLimitedUntil = Math.max(state.poolLimitedUntil||0, poolUntil);
      for (const d of definitions) {
        const e = state.egresses[d.id]; if (e) e.limitedUntil = Math.max(e.limitedUntil||0, state.poolLimitedUntil);
      }
    }
    persist();
    return snapshot(definitions.find(d=>d.id===id) ?? {id,kind:id,proxyUrl:""});
  };
  const status = (opts) => { const egresses=list(opts); const ready=egresses.some(e=>e.state==="ready"); const next=(state.poolLimitedUntil||0)>now() ? new Date(state.poolLimitedUntil).toISOString() : egresses.map(e=>e.nextAttemptAt).filter(Boolean).sort()[0]??null;
    return { reasonCode: YOUTUBE_EGRESS_LIMITED, legacyReasonCode:"YOUTUBE_BOT_CHECK", egressId: egresses.filter(e=>e.nextAttemptAt).sort((a,b)=>a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0]?.id ?? null, open:!ready, circuitOpen:!ready, retryAt:ready?null:next, nextAttemptAt:ready?null:next, retryAfterSec:!ready&&next?Math.max(1,Math.ceil((Date.parse(next)-now())/1000)):0, cooldownMs, poolFailures: state.poolFailures||0, poolLimitedUntil: (state.poolLimitedUntil||0)>now()?new Date(state.poolLimitedUntil).toISOString():null, egresses, triggers:egresses.reduce((n,e)=>n+e.failures,0), blocked:0, source:Object.values(state.egresses).find(x=>x.lastSource)?.lastSource??null }; };
  configure();
  return { configure, list, acquire, recordSuccess, recordLimited, status, definitions: () => [...definitions] };
};
export const sharedYoutubeEgressManager = createYoutubeEgressManager();
