// test/files.test.js
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { sanitizeFileName } from "../src/utils/files.js";

describe("sanitizeFileName", () => {
  it("quita caracteres ilegales en Windows", () => {
    assert.equal(sanitizeFileName('A/B:C*D?E"F<G>H|I'), "A_B_C_D_E_F_G_H_I");
  });

  it("elimina caracteres de control", () => {
    assert.equal(sanitizeFileName("a\u0000b\u001fc"), "abc");
  });

  it("quita puntos y espacios al final", () => {
    assert.equal(sanitizeFileName("Nombre. "), "Nombre");
    assert.equal(sanitizeFileName("Nombre..."), "Nombre");
  });

  it("colapsa espacios múltiples (el tab se elimina como control)", () => {
    assert.equal(sanitizeFileName("A   B   C"), "A B C");
    assert.equal(sanitizeFileName("A\tB"), "AB");
  });

  it("devuelve '_' si queda vacío", () => {
    assert.equal(sanitizeFileName(""), "_");
    assert.equal(sanitizeFileName("   "), "_");
    assert.equal(sanitizeFileName(null), "_");
  });

  it("deja intacto un nombre normal", () => {
    assert.equal(sanitizeFileName("Bad Bunny - Dakiti"), "Bad Bunny - Dakiti");
  });
});
