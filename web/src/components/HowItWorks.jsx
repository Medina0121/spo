const STEPS = [
  {
    num: 'Paso 01',
    title: 'Pega la URL',
    body: 'Copia el enlace de una playlist o una canción de Spotify y pégalo en el cuadro de abajo. spo valida que sea un enlace real de open.spotify.com antes de hacer nada.'
  },
  {
    num: 'Paso 02',
    title: 'spo busca la fuente oficial',
    body: 'Por cada pista, spo compara los resultados y elige el audio del canal oficial del artista — su canal propio, Topic o Vevo — antes que cualquier re-subida o canal de letras.'
  },
  {
    num: 'Paso 03',
    title: 'Descarga el ZIP',
    body: 'Cuando termina, bajas un solo archivo ZIP con el audio, la letra sincronizada (.lrc) de cada pista que la tenga y un report.json con el detalle de todo lo que pasó.'
  }
]

export default function HowItWorks() {
  return (
    <section className="section" id="como-funciona">
      <div className="wrap">
        <p className="section-kicker">Cómo funciona</p>
        <h2>Tres pasos. Nada más.</h2>
        <p className="section-lead">
          No hay cuentas, no hay extensiones y no hay que instalar nada. La
          descarga corre en el servidor donde está instalado spo y tú solo ves
          el resultado en vivo.
        </p>
        <div className="steps">
          {STEPS.map((s) => (
            <article className="step" key={s.num}>
              <span className="step-num">{s.num}</span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  )
}
