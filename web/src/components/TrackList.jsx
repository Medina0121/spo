const STATUS_LABEL = {
  ok: 'Descargada',
  failed: 'Falló',
  skipped: 'Omitida',
  pending: 'En cola',
  downloading: 'Descargando'
}

export default function TrackList({ tracks, jobId }) {
  if (!tracks || tracks.length === 0) {
    return (
      <div className="tracklist">
        <h3>Pistas</h3>
        <p className="tracklist-empty">
          Las pistas aparecerán aquí en cuanto spo lea la playlist.
        </p>
      </div>
    )
  }

  const done = tracks.filter((t) => t.status === 'ok').length

  return (
    <div className="tracklist">
      <h3>Pistas</h3>
      <p className="count">
        {done} de {tracks.length} descargadas
      </p>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {tracks.map((track, i) => (
          <li className="track" key={`${track.title}-${i}`}>
            <span className="track-num">{i + 1}</span>
            <div className="track-main">
              <div className="track-title">{track.title}</div>
              <div className="track-artists">
                {Array.isArray(track.artists) ? track.artists.join(', ') : track.artists}
              </div>
              {track.reason && (
                <div className="track-reason">{track.reason}</div>
              )}
            </div>
            {track.source === 'official' && (
              <span className="source-tag official">Oficial</span>
            )}
            {track.source === 'reupload' && (
              <span className="source-tag reupload">Re-subida</span>
            )}
            {track.lyrics && <span className="badge">.lrc</span>}
            <span className={`badge ${track.status}`}>
              {STATUS_LABEL[track.status] || track.status}
            </span>
            {track.file && jobId && (
              <a
                className="track-file"
                href={`/api/jobs/${jobId}/files/${encodeURIComponent(track.file)}`}
                download
              >
                Bajar
              </a>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
