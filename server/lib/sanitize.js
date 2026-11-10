// server/lib/sanitize.js
//
// Terminal cero emojis: todo lo que sale por SSE pasa por aquí (ver
// jobStore.appendLine / normalizeTrack). El log en disco del CLI NO se
// toca: sigue con emojis como siempre.
//
// stripEmojis(text) elimina pictogramas emoji y conserva glifos de
// texto simples (✓ U+2713, ✗ U+2717, • U+2022, → U+2192): esos cuatro
// NO pertenecen a la propiedad Unicode Extended_Pictographic, así que
// el regex no los toca. En cambio ✔ (U+2714) y ✖ (U+2716) sí son
// pictográficos y se eliminan — si un texto los necesita, que use
// ✓ / ✗.
//
// Qué se elimina:
// - \p{Extended_Pictographic}: el pictograma en sí (🔎 ✔ ⏳ ⚠️ 💾 🔀…).
// - Secuencias ZWJ (👨‍👩‍👧‍👦): el pictograma con sus uniones, como una sola
//   unidad, para no dejar ZWJ huérfanos.
// - Pares de indicadores regionales (banderas 🇲🇽) y caracteres de
//   etiqueta (banderas de subdivisión 🏴󐁧󐁢󐁥󐁮󐁧󐁿).
// - Keycaps (1️⃣): dígito/#/* + selector de variación + U+20E3.
// - Restos: selectores de variación (U+FE0F), ZWJ sueltos, caracteres
//   de etiqueta y modificadores de tono de piel (U+1F3FB–U+1F3FF, que
//   no son Extended_Pictographic y quedarían huérfanos tras el emoji).
//
// Tras eliminar un emoji se consume un único espacio posterior (el
// típico "🔎 Buscando…" → "Buscando…") y se recortan los bordes. El
// espaciado interno del texto normal no se toca.

const EMOJI_CLUSTER_RE =
  /(?:\p{Extended_Pictographic}(?:\u200D\p{Extended_Pictographic})*|[\u{1F1E6}-\u{1F1FF}]{2}|[#*0-9]\uFE0F?\u20E3) ?/gu;

const LEFTOVER_MARKS_RE =
  /[\uFE0F\u200D\u{E0020}-\u{E007F}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}]/gu;

export function stripEmojis(text) {
  if (text == null) return "";
  return String(text)
    .replace(EMOJI_CLUSTER_RE, "")
    .replace(LEFTOVER_MARKS_RE, "")
    .trim();
}
