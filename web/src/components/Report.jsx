import AdSlot from './AdSlot.jsx'

export default function Report({ summary, tracks, jobId, error }) {
  if (error) {
    return (
      <section className="report" aria-label="Reporte final">
        <h3>La descarga no pudo completarse</h3>
        <p className="report-sub">{error}</p>
      </section>
    )
  }

  if (!summary) return null

  const failures = (tracks || []).filter((t) => t.status === 'failed')
  const skipped = (tracks || []).filter((t) => t.status === 'skipped')

  return (
    <section className="report" aria-label="Reporte final">
      <h3>Reporte final</h3>
      <p className="report-sub">
        Resumen de lo que spo hizo con tu playlist. El detalle completo, pista
        por pista, también va dentro del ZIP como report.json.
      </p>

      <div className="report-grid">
        <div className="report-cell">
          <b>{summary.total}</b>
          <span>pistas en la playlist</span>
        </div>
        <div className="report-cell blue">
          <b>{summary.ok}</b>
          <span>descargadas correctamente</span>
        </div>
        <div className="report-cell">
          <b>{summary.withLyrics}</b>
          <span>con letra sincronizada (.lrc)</span>
        </div>
        <div className="report-cell blue">
          <b>{summary.official}</b>
          <span>desde el canal oficial del artista</span>
        </div>
        <div className="report-cell pink">
          <b>{summary.reuploads}</b>
          <span>desde re-subidas de terceros</span>
        </div>
        <div className="report-cell">
          <b>{summary.failed}</b>
          <span>fallidas</span>
        </div>
      </div>

      {failures.length > 0 && (
        <div className="report-failures">
          <h4>Fallos ({failures.length})</h4>
          <ul>
            {failures.map((t, i) => (
              <li key={i}>
                {t.title} — {Array.isArray(t.artists) ? t.artists.join(', ') : t.artists}
                {t.reason && <span className="why"> · {t.reason}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {skipped.length > 0 && (
        <div className="report-failures">
          <h4>Omitidas por diseño ({skipped.length})</h4>
          <ul>
            {skipped.map((t, i) => (
              <li key={i}>
                {t.title} — {Array.isArray(t.artists) ? t.artists.join(', ') : t.artists}
                {t.reason && <span className="why"> · {t.reason}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="report-actions">
        <a className="btn" href={`/api/jobs/${jobId}/download`}>
          Descargar todo (.zip)
        </a>
        <span className="note">
          El ZIP trae el audio, los .lrc y el report.json de esta descarga.
        </span>
      </div>

      <AdSlot placement="report" />
    </section>
  )
}
