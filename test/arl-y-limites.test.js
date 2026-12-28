// Aviso de vencimiento estimado de la sesión Deezer (solo fecha,
// nunca el valor de la ARL), tope de jobs activos por principal y
// recuperación tras apagón/reinicio.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { arlSessionStatus, arlStartupWarning } from "../server/lib/arlExpiry.js";
import { checkActiveJobLimits } from "../server/lib/limits.js";
import { buildCapabilities } from "../server/lib/apiV2.js";
import { createApp } from "../server/app.js";
import { createJobStore } from "../server/lib/jobStore.js";
import { createRunner } from "../server/lib/runner.js";
import { Config } from "../src/config.js";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const PLAYLIST = `https://open.spotify.com/playlist/${"P".repeat(22)}`;

describe("arlSessionStatus", () => {
  it("sin fecha: not-configured, sin aviso falso", () => {
    const s = arlSessionStatus({ deezerRescue: { enabled: true }, now: NOW });
    assert.equal(s.state, "not-configured");
    assert.equal(s.configured, false);
    assert.equal(arlStartupWarning(s), null);
  });

  it("rescate apagado: disabled aunque haya fecha", () => {
    const s = arlSessionStatus({
      deezerRescue: { enabled: false, arl_installed_at: "2026-12-25" },
      now: NOW,
    });
    assert.equal(s.state, "disabled");
  });

  it("fecha reciente: ok con vencimiento estimado a 90 días", () => {
    const s = arlSessionStatus({
      deezerRescue: { enabled: true, arl_installed_at: "2026-12-25" },
      now: NOW,
    });
    assert.equal(s.state, "ok");
    assert.equal(s.expiresAtEstimate, "2027-03-25");
    assert.equal(s.daysLeft, 87);
    assert.equal(arlStartupWarning(s), null);
  });

  it("dentro de la ventana de aviso: expiring con warning", () => {
    const s = arlSessionStatus({
      deezerRescue: { enabled: true, arl_installed_at: "2026-10-05" },
      now: NOW,
    });
    assert.equal(s.state, "expiring");
    assert.ok(s.daysLeft <= 14 && s.daysLeft > 0);
    assert.match(arlStartupWarning(s), /vence pronto/);
  });

  it("pasada la estimación: expired con warning", () => {
    const s = arlSessionStatus({
      deezerRescue: { enabled: true, arl_installed_at: "2026-09-01" },
      now: NOW,
    });
    assert.equal(s.state, "expired");
    assert.match(arlStartupWarning(s), /venció según la estimación/);
  });

  it("fecha inválida o imposible: invalid, no ok", () => {
    for (const raw of ["ayer", "2026-02-30", "25/12/2026"]) {
      const s = arlSessionStatus({
        deezerRescue: { enabled: true, arl_installed_at: raw },
        now: NOW,
      });
      assert.equal(s.state, "invalid", raw);
    }
  });

  it("capabilities expone deezer.session sin ningún valor de ARL", () => {
    const caps = buildCapabilities({
      maxPlaylistTracks: 300,
      jobTimeoutMs: 1000,
      maxJobMb: 2048,
      minFreeDiskMb: 256,
      authConfigured: true,
      multiplePrincipals: true,
      deezerRescue: { enabled: true, container: "deemix", arl_installed_at: "2026-10-05" },
      now: NOW,
    });
    assert.equal(caps.deezer.session.state, "expiring");
    assert.equal(caps.limits.maxActiveJobsPerPrincipal, 2);
    assert.equal(caps.limits.maxActiveJobsGlobal, 6);
    assert.ok(!JSON.stringify(caps).includes('"arl":'));
  });

  it("config: fecha válida pasa, fecha basura y rangos malos fallan", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-arl-config-"));
    try {
      const example = JSON.parse(fs.readFileSync("config.example.json", "utf8"));
      const write = (patch) => {
        const cfg = structuredClone(example);
        Object.assign(cfg.deezer_rescue, patch);
        const p = path.join(dir, "config.json");
        fs.writeFileSync(p, JSON.stringify(cfg));
        return p;
      };
      assert.ok(new Config({ configPath: write({ arl_installed_at: "2026-12-25" }) }));
      assert.throws(
        () => new Config({ configPath: write({ arl_installed_at: "25/12/2026" }) }),
        /arl_installed_at/,
      );
      assert.throws(
        () => new Config({ configPath: write({ arl_warn_days: 0 }) }),
        /arl_warn_days/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("checkActiveJobLimits", () => {
  const job = (status, ownerPrincipal) => ({ status, ownerPrincipal });

  it("tope por principal: el tercero del mismo dueño no cabe, otro sí", () => {
    const jobs = [job("running", "p_a"), job("queued", "p_a"), job("done", "p_a")];
    const mine = checkActiveJobLimits({ jobs, principal: "p_a" });
    assert.equal(mine.ok, false);
    assert.equal(mine.code, "TOO_MANY_ACTIVE_JOBS");
    assert.equal(checkActiveJobLimits({ jobs, principal: "p_b" }).ok, true);
  });

  it("tope global y jobs sin dueño solo cuentan en el global", () => {
    const jobs = [
      job("queued", null), job("queued", null), job("waiting_window", "p_b"),
    ];
    const r = checkActiveJobLimits({ jobs, principal: "p_a", maxGlobal: 3 });
    assert.equal(r.ok, false);
    assert.equal(r.code, "SERVER_QUEUE_FULL");
    assert.equal(r.activeMine, 0);
  });
});

describe("límite por principal en POST /api/jobs", () => {
  it("2 activos del mismo código → 429 llano; otro código sí entra", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-limite-"));
    const hanging = () => new Promise(() => {});
    const { app } = createApp({
      dataDir,
      engine: hanging,
      accessCodes: ["codigo-a", "codigo-b"],
      metadataFetchFn: async () => ({
        ok: true,
        text: async () =>
          `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
            props: { pageProps: { state: { data: { entity: { type: "playlist", name: "X" } } } } },
          })}</script> spotify:track:${"S".repeat(22)}`,
      }),
      statfsFn: () => ({ bavail: 100000, bsize: 1024 * 1024 }),
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (code, n) => {
      const res = await fetch(`${base}/api/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-spo-access-code": code },
        body: JSON.stringify({
          url: `https://open.spotify.com/playlist/${String(n).padStart(22, "P")}`,
        }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      assert.equal((await post("codigo-a", 1)).status, 201);
      assert.equal((await post("codigo-a", 2)).status, 201);
      const third = await post("codigo-a", 3);
      assert.equal(third.status, 429);
      assert.equal(third.body.errorCode, "TOO_MANY_ACTIVE_JOBS");
      assert.match(third.body.error, /en curso o en cola de este dispositivo/);
      assert.equal((await post("codigo-b", 4)).status, 201);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("apagón/reinicio: el job se reanuda solo", () => {
  it("running al apagar vuelve a queued con causa y el runner lo termina", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-reinicio-"));
    try {
      const store = createJobStore(dataDir);
      const job = store.create(PLAYLIST, { ownerPrincipal: "p_a", apiVersion: 2 });
      store.attachRequest(job.id, {
        kind: "repair",
        knownTracks: [{ songId: "S".repeat(22), audio: true, lyrics: "synced" }],
        actions: [],
        options: { lyrics: true },
      });
      store.update(job.id, { status: "running", startedAt: new Date().toISOString() });

      // Reinicio: store nuevo sobre el mismo disco.
      const reopened = createJobStore(dataDir);
      const reloaded = reopened.get(job.id);
      assert.equal(reloaded.status, "queued");
      assert.equal(reloaded.errorCode, "SERVER_RESTARTED");
      assert.equal(reloaded.attempt, 1);
      // El mínimo para reanudar conserva audio/letra por pista.
      assert.deepEqual(reopened.peekRequest(job.id).knownTracks, [
        { songId: "S".repeat(22), audio: true, lyrics: "synced" },
      ]);

      // Y el runner nuevo lo procesa hasta terminar, sin pedirlo de nuevo.
      const classic = reopened.create(PLAYLIST, { ownerPrincipal: "p_a" });
      reopened.update(classic.id, { status: "running" });
      const store3 = createJobStore(dataDir);
      let ran = 0;
      const runner = createRunner({
        jobStore: store3,
        engine: async ({ jobDir }) => {
          ran++;
          fs.writeFileSync(
            path.join(jobDir, "last-run.json"),
            JSON.stringify({ lyricsByFile: {}, missingTracks: [], perJob: [] }),
          );
          return { exitCode: 0 };
        },
      });
      const deadline = Date.now() + 5000;
      while (store3.get(classic.id).status !== "done" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(store3.get(classic.id).status, "done");
      assert.ok(ran >= 1);
      assert.ok(runner);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
