import { useEffect, useRef } from 'react'
import { ADS_CONFIG } from '../config/ads.js'

// Slot de anuncios. Se usa en dos placements:
//   "zip-ready" — JobRunner.jsx, cuando el ZIP está listo.
//   "report"    — Report.jsx, debajo del botón de descarga del ZIP.
//
// Si ADS_CONFIG.enabled es false (valor por defecto) o la config está
// incompleta, renderiza solo el contenedor reservado etiquetado como
// "Anuncio": el hueco se ve, pero nunca se muestra un anuncio falso.
// La descarga nunca depende de este componente: es un hermano del botón
// de descarga, no un paso intermedio.
export default function AdSlot({ placement }) {
  const slotRef = useRef(null)

  const configured =
    ADS_CONFIG.enabled &&
    ADS_CONFIG.provider === 'adsense' &&
    typeof ADS_CONFIG.clientId === 'string' &&
    ADS_CONFIG.clientId.length > 0 &&
    typeof ADS_CONFIG.slotId === 'string' &&
    ADS_CONFIG.slotId.length > 0

  useEffect(() => {
    if (!configured) return
    const el = slotRef.current
    if (!el) return

    // PUNTO DE MONTAJE (AdSense): aquí se carga el script del proveedor
    // y se pide el anuncio para este slot. No se toca nada fuera de
    // este useEffect: el resto del componente es solo el contenedor.
    const scriptSrc = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(ADS_CONFIG.clientId)}`
    let script = document.querySelector(`script[src="${scriptSrc}"]`)
    if (!script) {
      script = document.createElement('script')
      script.async = true
      script.src = scriptSrc
      script.crossOrigin = 'anonymous'
      document.head.appendChild(script)
    }
    try {
      ;(window.adsbygoogle = window.adsbygoogle || []).push({})
    } catch {
      /* AdSense no pudo servir el anuncio: el contenedor queda vacío
         sin romper la página ni la descarga. */
    }
  }, [configured])

  if (!configured) {
    return (
      <div className="ad-slot ad-slot--reserved" data-placement={placement}>
        <span className="ad-slot-label">Anuncio</span>
        <span className="ad-slot-empty">Espacio publicitario</span>
      </div>
    )
  }

  return (
    <div className="ad-slot" data-placement={placement}>
      <span className="ad-slot-label">Anuncio</span>
      <ins
        ref={slotRef}
        className="adsbygoogle"
        style={{ display: 'block' }}
        data-ad-client={ADS_CONFIG.clientId}
        data-ad-slot={ADS_CONFIG.slotId}
        data-ad-format="auto"
        data-full-width-responsive="true"
      />
    </div>
  )
}
