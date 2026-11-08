// test/known-failed-urls.test.js
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import KnownFailedUrls, {
  classifyYtDlpFailure,
  isTransientFailureReason,
  TRANSIENT_FAILURE_TTL_MS,
} from "../src/utils/KnownFailedUrls.js";

const stubLogger = { debug() {}, warn() {}, info() {} };

describe("classifyYtDlpFailure", () => {
  it("clasifica los patrones conocidos", () => {
    assert.equal(
      classifyYtDlpFailure("ERROR: Sign in to confirm your age"),
      "age-restricted",
    );
    assert.equal(classifyYtDlpFailure("This video is private"), "private");
    assert.equal(classifyYtDlpFailure("This video has been removed"), "removed");
    assert.equal(classifyYtDlpFailure("Video unavailable"), "unavailable");
    assert.equal(
      classifyYtDlpFailure(
        "The uploader has not made this video available in your country",
      ),
      "geo-blocked",
    );
  });

  it("devuelve null si no hay patrón", () => {
    assert.equal(classifyYtDlpFailure("ERROR: unable to download"), null);
    assert.equal(classifyYtDlpFailure(""), null);
    assert.equal(classifyYtDlpFailure(null), null);
  });

  it("age-restricted es transitorio, private es permanente", () => {
    assert.equal(isTransientFailureReason("age-restricted"), true);
    assert.equal(isTransientFailureReason("private"), false);
    assert.equal(isTransientFailureReason("removed"), false);
    assert.equal(TRANSIENT_FAILURE_TTL_MS, 24 * 3600 * 1000);
  });
});

describe("KnownFailedUrls: TTL por motivo", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "spo-kfu-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const make = (ttlMs = 30 * 24 * 3600 * 1000) =>
    new KnownFailedUrls({ logDir: dir, logger: stubLogger, ttlMs });

  it("age-restricted expira en ~1 día, private en 30 días", () => {
    const store = make();
    store.add("vid-age", "age-restricted");
    store.add("vid-priv", "private");
    store.save();

    const raw = JSON.parse(
      fs.readFileSync(path.join(dir, "known-failed-urls.json"), "utf8"),
    );
    const ageTtl =
      new Date(raw.urls["vid-age"].expiresAt) -
      new Date(raw.urls["vid-age"].addedAt);
    const privTtl =
      new Date(raw.urls["vid-priv"].expiresAt) -
      new Date(raw.urls["vid-priv"].addedAt);
    assert.ok(
      Math.abs(ageTtl - 24 * 3600 * 1000) < 5000,
      `TTL age-restricted ${ageTtl}`,
    );
    assert.ok(
      Math.abs(privTtl - 30 * 24 * 3600 * 1000) < 5000,
      `TTL private ${privTtl}`,
    );
  });

  it("las entradas expiradas no se cargan al reinstanciar", () => {
    const expiredAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(
      path.join(dir, "known-failed-urls.json"),
      JSON.stringify({
        version: 1,
        urls: {
          old: { reason: "private", addedAt: new Date(0).toISOString(), expiresAt: expiredAt },
        },
      }),
    );
    const store = make();
    assert.equal(store.has("old"), false);
    assert.equal(store.size, 0);
  });

  it("una entrada vigente sí se carga", () => {
    const store = make();
    store.add("vid1", "private");
    store.save();
    const store2 = make();
    assert.equal(store2.has("vid1"), true);
    assert.equal(store2.add("vid1", "private"), false);
  });
});
