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
  let state = { version: 1, egresses: {} };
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
      try { const raw = JSON.parse(fs.readFileSync(expand(statePath), "utf8")); if (raw?.egresses) state = raw; } catch {}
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
    const limited = s.limitedUntil > t;
    const budgetReset = s.windowStart + HOUR;
    const budgetLimited = s.windowUsed >= budgetPerHour && budgetReset > t;
    const next = Math.max(limited ? s.limitedUntil : 0, budgetLimited ? budgetReset : 0, s.lastAttemptAt ? s.lastAttemptAt + minIntervalMs : 0);
    return { id: d.id, kind: d.kind, state: limited || budgetLimited ? "limited" : "ready", nextAttemptAt: next > t ? new Date(next).toISOString() : null, poAvailable, proxyConfigured: Boolean(d.proxyUrl), proxyAvailable: d.proxyUrl ? proxyAvailable : null, failures: s.failures, successes: s.successes, attempts: s.attempts, budgetUsed: s.windowUsed, budgetPerHour };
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
  const recordSuccess = (id) => { const s=state.egresses[id]; if(!s)return; s.successes++; s.failures=0; s.limitedUntil=0; persist(); };
  const recordLimited = (id, source=null) => {
    const s=state.egresses[id]; if(!s)return null; s.failures++;
    const base = Math.min(cooldownMs * (2 ** Math.min(s.failures-1,3)), 6*HOUR);
    const jitter = Math.floor(base * 0.15 * random());
    s.limitedUntil = now() + base + jitter; s.lastSource=source; persist();
    return snapshot(definitions.find(d=>d.id===id) ?? {id,kind:id,proxyUrl:""});
  };
  const status = (opts) => { const egresses=list(opts); const ready=egresses.some(e=>e.state==="ready"); const next=egresses.map(e=>e.nextAttemptAt).filter(Boolean).sort()[0]??null;
    return { reasonCode: YOUTUBE_EGRESS_LIMITED, legacyReasonCode:"YOUTUBE_BOT_CHECK", egressId: egresses.filter(e=>e.nextAttemptAt).sort((a,b)=>a.nextAttemptAt.localeCompare(b.nextAttemptAt))[0]?.id ?? null, open:!ready, circuitOpen:!ready, retryAt:ready?null:next, nextAttemptAt:ready?null:next, retryAfterSec:!ready&&next?Math.max(1,Math.ceil((Date.parse(next)-now())/1000)):0, cooldownMs, egresses, triggers:egresses.reduce((n,e)=>n+e.failures,0), blocked:0, source:Object.values(state.egresses).find(x=>x.lastSource)?.lastSource??null }; };
  configure();
  return { configure, list, acquire, recordSuccess, recordLimited, status, definitions: () => [...definitions] };
};
export const sharedYoutubeEgressManager = createYoutubeEgressManager();
