import test from "node:test";
import assert from "node:assert/strict";
import { createYoutubeEgressManager } from "../src/utils/youtubeEgress.js";
import { buildDownloadExtractorAttempts, PO_TOKEN_PLAYER_CLIENT_ARGS } from "../src/spotify/YtDlpFallback.js";
import { detectJsRuntime, normalizePoTokenConfig } from "../src/utils/youtubePoToken.js";

const H = 3600_000;
test("timeline real: todas limitadas = pool >=2h, sin despertar por expiración vieja", () => {
  let t = Date.parse("2026-12-25T16:54:30-06:00");
  const m = createYoutubeEgressManager({ proxyUrl: "socks5h://127.0.0.1:40000", cooldownMs: 30*60_000, minIntervalMs: 0, now: () => t, random: () => 0 });
  // 16:54 direct bot-check, WARP sana se intenta en el mismo job
  assert.equal(m.acquire().id, "direct");
  m.recordLimited("direct", "download");
  assert.equal(m.acquire().id, "warp");
  m.recordLimited("warp", "download");
  const st = m.status();
  assert.equal(st.open, true);
  // nextAttempt coherente y >=2h (no 17:24)
  assert.ok(Date.parse(st.nextAttemptAt) >= t + 2*H, st.nextAttemptAt);
  assert.equal(new Set(st.egresses.map(e=>e.nextAttemptAt)).size, 1);
  // 17:24 y 17:27: sigue cerrado, acquire no pega
  t = Date.parse("2026-12-25T17:24:49-06:00");
  assert.throws(() => m.acquire(), (e) => e.code === "YOUTUBE_EGRESS_LIMITED" && Date.parse(e.nextAttemptAt) >= Date.parse("2026-12-25T18:54:30-06:00"));
  t = Date.parse("2026-12-25T17:27:42-06:00");
  assert.throws(() => m.acquire(), /limitando/);
  // Tras la ventana pool: UN intento; si bot-check, pool se extiende
  // >=2h más y la otra salida NO se intenta minutos después.
  t = Date.parse(st.nextAttemptAt) + 1000;
  const first = m.acquire();
  m.recordLimited(first.id, "download");
  const st2 = m.status();
  assert.equal(st2.open, true);
  assert.ok(Date.parse(st2.nextAttemptAt) >= t + 2*H);
  assert.throws(() => m.acquire(), /limitando/);
  // Éxito resetea pool
  t = Date.parse(st2.nextAttemptAt) + 1000;
  const ok = m.acquire(); m.recordSuccess(ok.id);
  assert.equal(m.status().poolFailures, 0);
});

test("bot-check repetido en una salida: mínimo 2h aunque la otra esté sana", () => {
  let t = 1_000_000_000_000;
  const m = createYoutubeEgressManager({ proxyUrl: "socks5h://127.0.0.1:40000", cooldownMs: 30*60_000, minIntervalMs: 0, now: () => t, random: () => 0 });
  m.acquire(); m.recordLimited("direct");
  t += 31*60_000;
  // direct vuelve a ser elegible tras 30m la primera vez; segunda vez >=2h
  const a = m.acquire(); m.recordLimited(a.id);
  const snap = m.list().find(e=>e.id===a.id);
  if (a.id === "direct") assert.ok(Date.parse(snap.nextAttemptAt) >= t + 2*H);
});

test("PO: auto/default no fija mweb; mweb solo explícito con PO", () => {
  assert.deepEqual(buildDownloadExtractorAttempts({ poAvailable: true, poPlayerClient: "auto" }), [null]);
  assert.deepEqual(buildDownloadExtractorAttempts({ poAvailable: true, poPlayerClient: "default" }), [null]);
  assert.deepEqual(buildDownloadExtractorAttempts({ poAvailable: true, poPlayerClient: "mweb" }), [PO_TOKEN_PLAYER_CLIENT_ARGS]);
  assert.deepEqual(buildDownloadExtractorAttempts({ poAvailable: false, poPlayerClient: "mweb" }), [null]);
  assert.equal(normalizePoTokenConfig({ player_client: "mweb" }).playerClient, "mweb");
  assert.equal(normalizePoTokenConfig({ player_client: "evil" }).playerClient, "auto");
});

test("Deno/EJS detección segura sin descargas", () => {
  const spawnSyncFn = (cmd) => cmd === "deno"
    ? { status: 0, stdout: "deno 2.3.0\n" }
    : cmd === "node" ? { status: 0, stdout: "v22.0.0\n" }
    : { status: 0, stdout: "0.3.0\n" };
  const r = detectJsRuntime({ spawnSyncFn, forceRefresh: true });
  assert.equal(r.denoAvailable, true); assert.equal(r.denoVersion, "2.3.0");
  assert.equal(r.ejsAvailable, true); assert.equal(r.warning, null);
  const none = detectJsRuntime({ spawnSyncFn: () => ({ status: 1, stdout: "" }), forceRefresh: true });
  assert.equal(none.preferred, null); assert.match(none.warning, /runtime JS/);
});
