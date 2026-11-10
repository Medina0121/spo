import Hero from './components/Hero.jsx'
import HowItWorks from './components/HowItWorks.jsx'
import JobRunner from './components/JobRunner.jsx'
import Footer from './components/Footer.jsx'

const LIMITS = [
  {
    title: 'YouTube tiene rate-limit',
    body: 'Si descargas muchas pistas seguidas, YouTube puede frenar las peticiones y algunas descargas fallarán. spo espera y reintenta, pero una playlist muy grande puede tardar o necesitar un segundo intento.'
  },
  {
    title: 'Los mixes no se descargan, por diseño',
    body: 'Si para una pista solo existe una versión mezclada, un remix no pedido o un recopilatorio, spo la omite en lugar de bajarte música que no pediste. Esas pistas aparecen como omitidas en el reporte.'
  },
  {
    title: 'Las letras dependen de proveedores gratuitos',
    body: 'La letra sincronizada (.lrc) viene de servicios gratuitos como LRCLib o NetEase. No todas las canciones tienen letra disponible, y algunas necesitan un proxy local para responder.'
  },
  {
    title: 'Sin Deezer y sin premium',
    body: 'spo no usa Deezer ni ninguna cuenta premium de Spotify. Todo el audio viene de YouTube y todos los metadatos de Spotify, con herramientas gratuitas. Por eso está pensado para que lo instales en tu propio servidor.'
  }
]

export default function App() {
  return (
    <>
      <header className="site-header">
        <div className="wrap">
          <a className="brand" href="#">
            <span className="brand-mark" aria-hidden="true">s</span>
            <span className="brand-name">spo</span>
            <span className="brand-tag">descargador de playlists</span>
          </a>
          <nav className="site-nav" aria-label="Navegación principal">
            <a href="#como-funciona">Cómo funciona</a>
            <a href="#app">Descargar</a>
            <a href="#limites">Límites</a>
          </nav>
        </div>
      </header>

      <main>
        <Hero />
        <HowItWorks />
        <JobRunner />

        <section className="section" id="limites">
          <div className="wrap">
            <p className="section-kicker">Límites honestos</p>
            <h2>Lo que spo no puede prometer</h2>
            <p className="section-lead">
              Antes de descargar, conviene saber en qué puede fallar. Nada de
              esto es un error: es cómo funciona el servicio, y el reporte
              final te dice exactamente qué pasó con cada pista.
            </p>
            <div className="limits">
              {LIMITS.map((l) => (
                <article className="limit" key={l.title}>
                  <h3>{l.title}</h3>
                  <p>{l.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>
      </main>

      <Footer />
    </>
  )
}
