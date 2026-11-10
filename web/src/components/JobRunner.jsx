import { useEffect, useRef, useState } from 'react'
import Terminal from './Terminal.jsx'
import TrackList from './TrackList.jsx'
import Report from './Report.jsx'
import AdSlot from './AdSlot.jsx'

const SPOTIFY_URL_RE =
  /^https?:\/\/open\.spotify\.com\/(playlist|track|album)\/[A-Za-z0-9]+(\?.*)?$/

const STATUS_LABEL = {
  queued: 'En cola',
  running: 'Descargando',
  done: 'Terminada',
  failed: 'Fallida',
  error: 'Error'
}

function isFinished(status) {
  return status === 'done' || status === 'failed' || status === 'error'
}

export default function JobRunner() {
  const [url, setUrl] = useState('')
  const [formError, setFormError] = useState(null)
  const [job, setJob] = useState(null) // { id, url, status, createdAt, startedAt, finishedAt, tracks, summary, error }
  const [lines, setLines] = useState([])
  const [busy, setBusy] = useState(false)
  const eventSourceRef = useRef(null)
  const reconnectTimerRef = useRef(null)

  const running = job && (job.status === 'queued' || job.status === 'running')

  function connectEvents(jobId) {
    if (eventSourceRef.current) eventSourceRef.current.close()

    const es = new EventSource(`/api/jobs/${jobId}/events`)
    eventSourceRef.current = es

    es.addEventListener('line', (e) => {
      try {
        const data = JSON.parse(e.data)
        setLines((prev) => [...prev, { text: data.text, level: data.level || 'info' }])
      } catch {
        setLines((prev) => [...prev, { text: e.data, level: 'info' }])
      }
    })

    // El servidor envía { track: {...} }; se acepta también la pista directa.
    const trackKey = (t) =>
      `${(t.artists || []).join(',').toLowerCase()}::${(t.title || '').toLowerCase()}`

    es.addEventListener('track', (e) => {
      try {
        const parsed = JSON.parse(e.data)
        const track = parsed.track ?? parsed
        setJob((prev) => {
          if (!prev) return prev
          const tracks = [...(prev.tracks || [])]
          const idx = tracks.findIndex((t) => trackKey(t) === trackKey(track))
          if (idx >= 0) tracks[idx] = track
          else tracks.push(track)
          return { ...prev, tracks }
        })
      } catch {
        /* evento de pista malformado: se ignora, el resumen final manda */
      }
    })

    // Resync completo tras la reconciliación final del servidor.
    es.addEventListener('tracks', (e) => {
      try {
        const parsed = JSON.parse(e.data)
        if (!Array.isArray(parsed.tracks)) return
        setJob((prev) => (prev ? { ...prev, tracks: parsed.tracks } : prev))
      } catch {
        /* ignorar */
      }
    })

    es.addEventListener('status', (e) => {
      try {
        const data = JSON.parse(e.data)
        setJob((prev) =>
          prev
            ? {
                ...prev,
                status: data.status,
                summary: data.summary ?? prev.summary,
                error: data.error ?? prev.error
              }
            : prev
        )
      } catch {
        /* ignorar */
      }
    })

    es.addEventListener('done', (e) => {
      try {
        const data = JSON.parse(e.data)
        setJob((prev) =>
          prev
            ? {
                ...prev,
                status: data.status || 'done',
                summary: data.summary ?? prev.summary,
                error: data.error ?? prev.error
              }
            : prev
        )
      } catch {
        setJob((prev) => (prev ? { ...prev, status: 'done' } : prev))
      }
      es.close()
    })

    es.addEventListener('error', (e) => {
      try {
        const data = JSON.parse(e.data)
        setJob((prev) =>
          prev ? { ...prev, status: 'error', error: data.message } : prev
        )
      } catch {
        setJob((prev) => (prev ? { ...prev, status: 'error' } : prev))
      }
      es.close()
    })

    // Si el stream se corta mientras el job sigue vivo, reintentar.
    // El servidor reenvía el buffer al reconectar, así no se pierde nada.
    es.onerror = () => {
      if (eventSourceRef.current !== es) return
      setJob((prev) => {
        if (prev && !isFinished(prev.status)) {
          clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = setTimeout(() => connectEvents(jobId), 2000)
        }
        return prev
      })
    }
  }

  useEffect(() => {
    return () => {
      if (eventSourceRef.current) eventSourceRef.current.close()
      clearTimeout(reconnectTimerRef.current)
    }
  }, [])

  async function startJob(e) {
    e.preventDefault()
    const trimmed = url.trim()

    if (!SPOTIFY_URL_RE.test(trimmed)) {
      setFormError(
        'Esa no parece una URL de Spotify. Pega el enlace de una playlist, una canción o un álbum de open.spotify.com.'
      )
      return
    }

    setFormError(null)
    setBusy(true)
    setLines([])
    setJob(null)

    try {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed })
      })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) {
        setFormError(
          data.error ||
            'El servidor no aceptó esa URL. Revisa que sea una playlist, canción o álbum público de Spotify.'
        )
        setBusy(false)
        return
      }

      setJob({
        id: data.id,
        url: data.url,
        status: data.status,
        createdAt: data.createdAt,
        startedAt: null,
        finishedAt: null,
        tracks: [],
        summary: null,
        error: null
      })
      setLines([
        {
          text: `Job ${data.id} creado — posición ${data.position ?? 1} en la cola.`,
          level: 'info'
        }
      ])
      connectEvents(data.id)
    } catch {
      setFormError(
        'No se pudo contactar con el servidor de spo. Revisa que esté corriendo e inténtalo de nuevo.'
      )
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    if (eventSourceRef.current) eventSourceRef.current.close()
    clearTimeout(reconnectTimerRef.current)
    setJob(null)
    setLines([])
    setUrl('')
    setFormError(null)
  }

  const finished = job && isFinished(job.status)

  return (
    <section className="section" id="app">
      <div className="wrap">
        <p className="section-kicker">La app</p>
        <h2>Pega la URL y mira cómo se descarga</h2>
        <p className="section-lead">
          spo descarga una playlist a la vez. Mientras trabaja verás el registro
          en vivo y la lista de pistas con su estado real: oficial, re-subida,
          con letra o fallida con su motivo.
        </p>

        <div className="runner">
          <form className="url-form" onSubmit={startJob}>
            <label htmlFor="spotify-url" className="sr-only" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
              URL de Spotify
            </label>
            <input
              id="spotify-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://open.spotify.com/playlist/…"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              disabled={busy || running}
            />
            <button className="btn" type="submit" disabled={busy || running}>
              {busy ? 'Creando…' : running ? 'Descargando…' : 'Descargar'}
            </button>
          </form>
          <p className="form-hint">
            Acepta playlists, canciones sueltas y álbumes de open.spotify.com.
          </p>
          {formError && <p className="form-error">{formError}</p>}

          {job && (
            <div className="job-status">
              <span className={`status-pill ${job.status}`}>
                <span className="dot" />
                {STATUS_LABEL[job.status] || job.status}
              </span>
              <span className="job-meta">Job {job.id}</span>
              {job.summary && (
                <span className="job-meta">
                  {job.summary.ok}/{job.summary.total} descargadas ·{' '}
                  {job.summary.withLyrics} con letra
                </span>
              )}
              {finished && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ padding: '6px 14px', fontSize: '13px' }}
                  onClick={reset}
                >
                  Descargar otra
                </button>
              )}
            </div>
          )}

          {(job || lines.length > 0) && (
            <Terminal lines={lines} running={!!running} />
          )}

          {job && <TrackList tracks={job.tracks} jobId={job.id} />}

          {finished && (
            <>
              <Report
                summary={job.summary}
                tracks={job.tracks}
                jobId={job.id}
                error={job.error}
              />
              <AdSlot placement="zip-ready" />
            </>
          )}
        </div>
      </div>
    </section>
  )
}
