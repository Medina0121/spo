// Logo abstracto de spo: un disco de vinilo con ondas de sonido.
//
// No es una letra ni copia el logo de Spotify: es un disco (círculo azul
// pastel con surcos y agujero rosa) del que salen dos arcos concéntricos
// — las ondas del sonido — en rosa y azul pastel sobre fondo negro.
// Se usa en el header (App.jsx) y la misma geometría vive en
// web/public/favicon.svg para la pestaña del navegador.
export default function Logo({ size = 32, className }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label="spo"
    >
      <rect width="64" height="64" rx="14" fill="#111214" />
      {/* Disco de vinilo: azul pastel, surcos en negro, agujero rosa. */}
      <circle cx="26" cy="32" r="15" fill="#a8d8ea" />
      <circle cx="26" cy="32" r="11" fill="none" stroke="#111214" strokeWidth="1.5" opacity="0.45" />
      <circle cx="26" cy="32" r="7" fill="none" stroke="#111214" strokeWidth="1.5" opacity="0.45" />
      <circle cx="26" cy="32" r="3.5" fill="#f7c6d9" />
      {/* Ondas de sonido saliendo del disco, en rosa y azul pastel. */}
      <path d="M 45 22 Q 53 32 45 42" fill="none" stroke="#f7c6d9" strokeWidth="3" strokeLinecap="round" />
      <path d="M 51 16 Q 61 32 51 48" fill="none" stroke="#a8d8ea" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}
