// Configuración de anuncios del sitio spo.
//
// CÓMO ACTIVAR LOS ANUNCIOS (cuando Arturo elija la red publicitaria):
//
//   1. Crea la cuenta en la red publicitaria que elijas (por ejemplo
//      Google AdSense) y anota dos datos: el ID de cliente (en AdSense
//      empieza por "ca-pub-") y el ID del bloque de anuncios (el "slot").
//   2. Pon `enabled: true` y rellena `provider`, `clientId` y `slotId`
//      abajo. No hay que tocar ningún componente: AdSlot.jsx lee esta
//      config y monta el snippet del proveedor en el punto marcado con
//      "PUNTO DE MONTAJE" dentro de ese archivo.
//   3. La red publicitaria te pedirá verificar el dominio; sigue sus
//      instrucciones en su panel, no aquí.
//
// QUÉ HACE CADA CAMPO:
//
//   enabled  — false por defecto: el sitio NO muestra anuncios reales.
//              Con false, AdSlot renderiza solo el contenedor reservado
//              (borde discontinuo, etiqueta "Anuncio" y texto "Espacio
//              publicitario") para que el placement se vea y se pueda
//              medir su hueco sin engañar a nadie con un anuncio falso.
//   provider — null por defecto. Valores soportados: 'adsense'.
//              Cualquier otro valor se trata como no configurado y el
//              slot sigue mostrando el contenedor reservado.
//   clientId — null por defecto. ID de cliente de la red (AdSense:
//              "ca-pub-XXXXXXXXXXXXXXXX"). Nunca inventes uno: un ID
//              falso no muestra anuncios y puede marcar el sitio.
//   slotId   — null por defecto. ID del bloque de anuncios creado en el
//              panel de la red. Sin él, aunque `enabled` sea true, el
//              slot no monta nada.
//
// PLACEMENTS (dónde aparece el slot, definidos en los componentes):
//
//   "zip-ready" — en JobRunner.jsx, justo cuando el ZIP está listo para
//                 descargar. Es el momento de más atención: el usuario
//                 ya tiene su descarga y el anuncio no estorba.
//   "report"    — en Report.jsx, debajo del botón de descarga del ZIP.
//
// REGLAS QUE NO SE NEGOCIAN:
//
//   - La descarga sigue siendo un clic: el anuncio nunca bloquea,
//     retrasa ni sustituye el botón "Descargar todo (.zip)".
//   - Sin anuncios falsos: si no hay red configurada, se ve el hueco
//     reservado etiquetado como "Anuncio", nunca un banner inventado.
//   - Sin secretos: los IDs de arriba son identificadores públicos de
//     la red publicitaria, no claves ni tokens. Aun así, no los pegues
//     en ningún otro sitio: solo viven en este archivo.

export const ADS_CONFIG = {
  enabled: false,
  provider: null, // 'adsense' cuando Arturo elija la red
  clientId: null, // p. ej. 'ca-pub-XXXXXXXXXXXXXXXX'
  slotId: null, // ID del bloque de anuncios creado en el panel de la red
}
