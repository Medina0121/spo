export default function Hero() {
  return (
    <section className="hero">
      <div className="wrap">
        <span className="hero-kicker">Gratis · Sin premium · Sin cuentas</span>
        <h1>
          Tu playlist de Spotify, <span className="hl-blue">descargada</span> como
          audio de verdad.
        </h1>
        <p className="hero-sub">
          spo toma la URL de una playlist, busca cada pista en su{' '}
          <strong>canal oficial</strong>, la descarga con los{' '}
          <strong>metadatos reales de Spotify</strong> y le añade la{' '}
          <strong>letra sincronizada</strong> en formato .lrc. Todo desde el
          navegador, sin pagar nada y sin instalar nada.
        </p>
        <div className="hero-cta">
          <a className="btn" href="#app">Descargar una playlist</a>
          <a className="btn btn-ghost" href="#como-funciona">Cómo funciona</a>
          <span className="hero-note">Sin registro. La URL no se guarda.</span>
        </div>

        <div className="hero-facts">
          <div>
            <b>$0</b>
            <span>Costo por playlist, por pista y por siempre.</span>
          </div>
          <div>
            <b>.lrc</b>
            <span>Letra sincronizada línea por línea, cuando existe.</span>
          </div>
          <div>
            <b>Oficial</b>
            <span>El audio se busca primero en el canal del artista.</span>
          </div>
          <div>
            <b>ZIP</b>
            <span>Todo junto: audio, letras y reporte de la descarga.</span>
          </div>
        </div>
      </div>
    </section>
  )
}
