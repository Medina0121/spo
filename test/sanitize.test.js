// test/sanitize.test.js
//
// Tests de stripEmojis (server/lib/sanitize.js): la terminal web es
// cero emojis. Los glifos de texto simples ✓ ✗ • → se conservan
// porque NO son Extended_Pictographic; ✔ ✖ ▶ sí lo son y se van.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stripEmojis } from "../server/lib/sanitize.js";

describe("stripEmojis", () => {
  it("elimina los emojis típicos del motor", () => {
    assert.equal(stripEmojis("🔎 Buscando en YouTube..."), "Buscando en YouTube...");
    assert.equal(stripEmojis("  ✔ Encontrada y descargada: X"), "Encontrada y descargada: X");
    assert.equal(stripEmojis("⏳ espera"), "espera");
    assert.equal(stripEmojis("⚠️ aviso de proxy"), "aviso de proxy");
    assert.equal(stripEmojis("💾 Cachés cargados: metadata=3"), "Cachés cargados: metadata=3");
    assert.equal(stripEmojis("🔀 Proxy de letras OK"), "Proxy de letras OK");
    assert.equal(stripEmojis("▶ Procesando playlist"), "Procesando playlist");
    assert.equal(stripEmojis("✖ error feo"), "error feo");
  });

  it("conserva los glifos de texto ✓ ✗ • →", () => {
    assert.equal(
      stripEmojis("✓ ok ✗ fail • item → next"),
      "✓ ok ✗ fail • item → next",
    );
    assert.equal(stripEmojis("✓"), "✓");
    assert.equal(stripEmojis("✗"), "✗");
    assert.equal(stripEmojis("a • b → c"), "a • b → c");
  });

  it("deja el texto normal intacto", () => {
    assert.equal(
      stripEmojis("Shakira, Maluma - Clandestino"),
      "Shakira, Maluma - Clandestino",
    );
    assert.equal(stripEmojis("sin emojis aquí"), "sin emojis aquí");
    assert.equal(stripEmojis(""), "");
    assert.equal(stripEmojis("1234 !?.,;:"), "1234 !?.,;:");
  });

  it("elimina emojis compuestos: ZWJ, banderas y keycaps", () => {
    assert.equal(stripEmojis("👨‍👩‍👧‍👦 familia"), "familia");
    assert.equal(stripEmojis("🇲🇽 México"), "México");
    assert.equal(stripEmojis("1️⃣ primero"), "primero");
    assert.equal(stripEmojis("👍🏽 con tono de piel"), "con tono de piel");
  });

  it("limpia emojis en medio y al final sin dejar huecos raros", () => {
    assert.equal(stripEmojis("a 🔎 b"), "a b");
    assert.equal(stripEmojis("listo 🎉"), "listo");
    assert.equal(stripEmojis("🎉 🎉 doble"), "doble");
  });

  it("tolera null/undefined y no-strings", () => {
    assert.equal(stripEmojis(null), "");
    assert.equal(stripEmojis(undefined), "");
    assert.equal(stripEmojis(42), "42");
  });
});
