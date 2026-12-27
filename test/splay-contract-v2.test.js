// test/splay-contract-v2.test.js
//
// Contrato cruzado spo <-> S!Play: la fixture es idéntica a la de
// SPlay tests/fixtures/splay-contract-v2.json. Si un lado cambia
// el contrato, este test y el de S!Play deben cambiar juntos.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  validateOperationBody,
  buildCapabilities,
  buildPlan,
  summarizePlan,
  summarizeOperation,
  OPERATIONS,
  REPAIR_ACTIONS,
} from "../server/lib/apiV2.js";
import { createJobStore } from "../server/lib/jobStore.js";

const fixture = JSON.parse(
  fs.readFileSync(new URL("./fixtures/splay-contract-v2.json", import.meta.url), "utf8"),
);

describe("contrato v2 compartido con S!Play", () => {
  it("la petición canónica de la fixture valida tal cual", () => {
    const validated = validateOperationBody(fixture.request);
    assert.equal(validated.ok, true, validated.error);
    assert.equal(validated.operation.kind, "repair");
    assert.equal(
      validated.operation.clientOperationId,
      fixture.request.operation.clientOperationId,
    );
    assert.deepEqual(validated.operation.knownTracks, fixture.request.operation.knownTracks);
    assert.deepEqual(validated.operation.actions, fixture.request.operation.actions);
    assert.deepEqual(validated.operation.options, fixture.request.operation.options);
  });

  it("la petición del S!Play viejo (id arriba, present/missing, actions [], deviceId) se normaliza", () => {
    const validated = validateOperationBody(fixture.legacyRequestFromOldSPlay);
    assert.equal(validated.ok, true, validated.error);
    assert.equal(validated.operation.clientOperationId, "dev-abc123-op-0001");
    assert.deepEqual(validated.operation.knownTracks, [
      { songId: "S000000000000000000001", audio: true, lyrics: "none" },
      { songId: "S000000000000000000002", audio: false, lyrics: "none" },
    ]);
    assert.deepEqual(validated.operation.actions, []);
    // deviceId se descarta: no viaja en la operación normalizada.
    assert.deepEqual(validated.operation.options, { lyrics: true, includePlainLyrics: true });
  });

  it("clientOperationId arriba y dentro distintos se rechaza", () => {
    const body = structuredClone(fixture.request);
    body.clientOperationId = "dev-otro-op-0002";
    assert.equal(validateOperationBody(body).errorCode, "INVALID_CLIENT_OPERATION_ID");
  });

  it("actions con contenido fuera de repair sigue rechazándose", () => {
    const body = structuredClone(fixture.legacyRequestFromOldSPlay);
    body.operation.actions = [{ type: "lyrics", songId: "S000000000000000000001" }];
    assert.equal(validateOperationBody(body).errorCode, "INVALID_ACTIONS");
  });

  it("capabilities trae las features que S!Play lee", () => {
    const caps = buildCapabilities({
      maxPlaylistTracks: 300,
      jobTimeoutMs: 1000,
      maxJobMb: 2048,
      minFreeDiskMb: 1024,
      authConfigured: true,
      multiplePrincipals: false,
    });
    assert.equal(caps.apiVersion, 2);
    assert.deepEqual(caps.operations, fixture.operationKinds);
    assert.deepEqual(caps.repairActions, fixture.repairActions);
    for (const feature of fixture.capabilitiesFeatures) {
      assert.equal(caps.features[feature], true, `features.${feature}`);
    }
    assert.deepEqual(OPERATIONS, fixture.operationKinds);
    assert.deepEqual(REPAIR_ACTIONS, fixture.repairActions);
  });

  it("plan y result traen exactamente los campos de la fixture", () => {
    const plan = buildPlan({
      kind: "check",
      freshTracks: [{ song_id: "S000000000000000000001" }],
      knownTracks: [{ songId: "S000000000000000000001", audio: true, lyrics: "none" }],
    });
    assert.deepEqual(Object.keys(summarizePlan(plan)).sort(), [...fixture.planFields].sort());
    assert.deepEqual(
      Object.keys(summarizeOperation([])).sort(),
      [...fixture.resultFields].sort(),
    );
    const entry = plan.get("S000000000000000000001");
    assert.ok(fixture.diffs.includes(entry.diff));
    assert.ok(fixture.lyricsStates.includes(entry.lyricsState));
  });

  it("la track del job trae files{} y los alias lyricsFile/plainLyricsFile", () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-contract-"));
    try {
      const store = createJobStore(dataDir);
      const job = store.create(fixture.request.url, { apiVersion: 2 });
      store.upsertTrack(job.id, { ...fixture.track });
      const [track] = store.get(job.id).tracks;
      assert.deepEqual(track.files, fixture.track.files);
      assert.equal(track.lyricsFile, fixture.track.lyricsFile);
      assert.equal(track.plainLyricsFile, fixture.track.plainLyricsFile);
      assert.equal(track.lyricsState, fixture.track.lyricsState);
      assert.ok(fixture.trackStatuses.includes(track.status));
      // Colección: folder saneado, forma de la fixture.
      store.setCollection(job.id, { ...fixture.collection });
      assert.deepEqual(store.get(job.id).collection, fixture.collection);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
