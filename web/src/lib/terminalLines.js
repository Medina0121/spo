// Clasificación de líneas de la terminal en vivo por su texto.
//
// El servidor normalmente envía cada línea con su `level` (info/ok/warn/
// error) por SSE, pero cuando una línea llega sin `level` — o con un valor
// desconocido — Terminal.jsx usa esta función como fallback para que la
// línea se siga coloreando según lo que dice, no según un `info` genérico.
//
// Es una función pura: no toca el DOM ni depende de React, por eso vive
// aquí y se puede probar con `node --test` como el resto de la suite.
//
// Patrones (en minúsculas y sin acentos, para que "falló" case con "fallo"):
//   error → la descarga falló o no se pudo hacer algo.
//   warn  → hay que esperar, reintentar o algo se omitió.
//   ok    → algo se completó: descarga, letra guardada, recuperación.
//   info  → todo lo demás: progreso, búsquedas, resúmenes.

const LEVELS = ['info', 'ok', 'warn', 'error']

const ERROR_PATTERNS = [
  /fall[oa-z]*/, // fallo, falló, fallida, fallidas, fallaron, fallar
  /error/,
  /no se pudo/,
  /no pudimos/,
  /no se puede/,
  /sin archivo/,
  /no encontrada/,
  /no recuperada/,
  /no se encontro/,
  /fracas/,
  /imposible/,
]

const WARN_PATTERNS = [
  /reintent/, // reintentando, reintento, reintentar
  /rate[- ]?limit/,
  /rate_limit/,
  /esperando/,
  /espera \d/,
  /demasiadas peticiones/,
  /omitid/, // omitida, omitidas, omitidos
  /advertencia/,
  /aviso/,
]

const OK_PATTERNS = [
  /descargad/, // descargada, descargadas, descargado
  /completad/, // completada, completado
  /recuperad/, // recuperada, recuperado
  /letra(s)? (guardad|sincronizad|descargad)/, // "letra guardada", "letras descargadas"
  /letras (en disco|de esta corrida|en biblioteca)/,
  /todas las pistas tienen archivo/,
  /con archivo/,
  /exito/,
  /correctamente/,
]

function normalize(text) {
  return String(text)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
}

export function classifyTerminalLine(text) {
  if (typeof text !== 'string' || text.trim() === '') return 'info'
  const line = normalize(text)
  // El orden importa: una línea de error puede contener palabras de éxito
  // ("Terminado con 3 pista(s) sin archivo"), así que el error manda.
  if (ERROR_PATTERNS.some((re) => re.test(line))) return 'error'
  if (WARN_PATTERNS.some((re) => re.test(line))) return 'warn'
  if (OK_PATTERNS.some((re) => re.test(line))) return 'ok'
  return 'info'
}

export function isTerminalLevel(value) {
  return LEVELS.includes(value)
}
