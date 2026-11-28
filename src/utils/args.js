// src/utils/args.js
// [#FASE5-M12] Utilidades de argv, sin dependencias. Antes tokenizeArgs
// vivía en YtDlpFallback.js, pero Config también lo necesita para validar
// spotify.yt_dlp_args (denylist) sin importar todo el fallback.

export function tokenizeArgs(str) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && i + 1 < str.length) cur += str[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (/\s/.test(c)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += c;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}
