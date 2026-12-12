// Tests de la clasificación de líneas de la terminal por su texto.
// Cubre los mensajes reales que emite el motor por SSE (ver
// src/orchestrator.js) y los casos borde del fallback en Terminal.jsx.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyTerminalLine,
  isTerminalLevel,
} from '../web/src/lib/terminalLines.js'

describe('classifyTerminalLine', () => {
  it('clasifica descargas completadas como ok', () => {
    assert.equal(
      classifyTerminalLine('  ✔ Encontrada y descargada: Shakira - Clandestino'),
      'ok'
    )
    assert.equal(
      classifyTerminalLine('Descargada: Maluma - Hawái'),
      'ok'
    )
    assert.equal(
      classifyTerminalLine('Descarga completada: 81 pistas'),
      'ok'
    )
  })

  it('clasifica letras guardadas y recuperaciones como ok', () => {
    assert.equal(
      classifyTerminalLine('Letra guardada: Shakira - Clandestino.lrc'),
      'ok'
    )
    assert.equal(
      classifyTerminalLine('Letras de esta corrida (.lrc): 80/81'),
      'ok'
    )
    assert.equal(
      classifyTerminalLine('  ✔ Recuperada por URL: https://youtube.com/watch?v=x'),
      'ok'
    )
    assert.equal(
      classifyTerminalLine('✔ Todas las pistas tienen archivo.'),
      'ok'
    )
  })

  it('clasifica fallos como error, con y sin acentos', () => {
    assert.equal(
      classifyTerminalLine('  ✖ No recuperada por URL: https://youtube.com/watch?v=x'),
      'error'
    )
    assert.equal(
      classifyTerminalLine('  ✖ Aún no encontrada: Maluma - Hawái'),
      'error'
    )
    assert.equal(
      classifyTerminalLine('La descarga falló: timeout de red'),
      'error'
    )
    assert.equal(
      classifyTerminalLine('Error al leer los metadatos de Spotify'),
      'error'
    )
    assert.equal(
      classifyTerminalLine('No se pudo leer la metadata de ninguna entrada'),
      'error'
    )
    assert.equal(
      classifyTerminalLine('Terminado con 3 pista(s) sin archivo.'),
      'error'
    )
  })

  it('el error manda sobre palabras de éxito en la misma línea', () => {
    // "Terminado" suena a ok, pero "sin archivo" es un fallo.
    assert.equal(
      classifyTerminalLine('Terminado con 41 pista(s) sin archivo.'),
      'error'
    )
  })

  it('clasifica esperas, reintentos y rate-limit como warn', () => {
    assert.equal(
      classifyTerminalLine('↻ Reintentando 5 URL(s) con yt-dlp...'),
      'warn'
    )
    assert.equal(
      classifyTerminalLine('YouTube devolvió rate-limit, esperando 90s'),
      'warn'
    )
    assert.equal(
      classifyTerminalLine('Esperando 5 segundos antes del siguiente intento'),
      'warn'
    )
    assert.equal(
      classifyTerminalLine('Pista omitida por diseño: es un mix'),
      'warn'
    )
  })

  it('clasifica el progreso y los resúmenes neutros como info', () => {
    assert.equal(
      classifyTerminalLine('▶ Procesando playlist'),
      'info'
    )
    assert.equal(
      classifyTerminalLine('  148 pista(s) detectada(s).'),
      'info'
    )
    assert.equal(
      classifyTerminalLine('🎵 Buscando letras para 20 archivo(s) sin .lrc...'),
      'info'
    )
    assert.equal(
      classifyTerminalLine('Pistas totales:              148'),
      'info'
    )
    assert.equal(classifyTerminalLine(''), 'info')
    assert.equal(classifyTerminalLine('   '), 'info')
    assert.equal(classifyTerminalLine(null), 'info')
    assert.equal(classifyTerminalLine(undefined), 'info')
    assert.equal(classifyTerminalLine(42), 'info')
  })

  it('no clasifica "Buscando letras" como ok: aún no hay letra', () => {
    assert.equal(
      classifyTerminalLine('Buscando letras para 20 archivos...'),
      'info'
    )
  })
})

describe('isTerminalLevel', () => {
  it('acepta solo los cuatro niveles válidos', () => {
    for (const level of ['info', 'ok', 'warn', 'error']) {
      assert.equal(isTerminalLevel(level), true)
    }
    assert.equal(isTerminalLevel('INFO'), false)
    assert.equal(isTerminalLevel('success'), false)
    assert.equal(isTerminalLevel(undefined), false)
    assert.equal(isTerminalLevel(null), false)
  })
})
