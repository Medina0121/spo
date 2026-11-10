import { useEffect, useRef } from 'react'
import { classifyTerminalLine, isTerminalLevel } from '../lib/terminalLines.js'

// El servidor envía `level` por SSE; si una línea llega sin él (o con un
// valor desconocido), se clasifica por su texto para seguir coloreándola.
function lineLevel(line) {
  return isTerminalLevel(line.level) ? line.level : classifyTerminalLine(line.text)
}

export default function Terminal({ lines, running }) {
  const bodyRef = useRef(null)

  useEffect(() => {
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div className="terminal" aria-label="Registro en vivo de la descarga">
      <div className="terminal-bar" aria-hidden="true">
        <span className="t-dot" />
        <span className="t-dot" />
        <span className="t-dot" />
        <span className="terminal-title">spo — registro en vivo</span>
      </div>
      <div className="terminal-body" ref={bodyRef} role="log" aria-live="polite">
        {lines.length === 0 ? (
          <span className="terminal-empty">
            Aquí verás lo que pasa en tiempo real: cada pista descargada, su
            letra .lrc y cualquier fallo con su motivo.
          </span>
        ) : (
          lines.map((line, i) => (
            <span key={i} className={`line ${lineLevel(line)}`}>
              {line.text}
            </span>
          ))
        )}
        {running && <span className="terminal-cursor" aria-hidden="true" />}
      </div>
    </div>
  )
}
