// src/utils/deepMerge.js
//
// Merge recursivo de objetos planos (los arrays se reemplazan, no se
// concatenan). Se usa en Config para combinar DEFAULTS con config.json.
//
// Se mantiene en su propio módulo (sin dependencias) para que sea
// importable en tests sin cargar config.json ni variables de entorno.

export function deepMerge(base, overrides) {
  const out = { ...base };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof out[key] === "object" &&
      out[key] !== null &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}
