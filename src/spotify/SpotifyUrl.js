import AppError from "../errors/AppError.js";

const SPOTIFY_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);
const SUPPORTED = ["track", "playlist", "album", "artist"];

export default class SpotifyUrl {
  constructor(input) {
    this.raw = input;
    this.url = this.#parse(input);
    this.type = this.#detectType(this.url);
    this.id = this.#extractId(this.url);
  }

  #parse(input) {
    if (input.startsWith("spotify:")) {
      const parts = input.split(":");

      // Soporte formato legacy "spotify:user:USER:playlist:ID"
      let type, id;
      if (parts[1] === "user" && parts.length >= 5) {
        type = parts[3];
        id = parts[4];
      } else {
        type = parts[1];
        id = parts[2];
      }

      if (!type || !id) {
        throw new AppError(
          `URI de Spotify inválido: ${input}`,
          "INVALID_SPOTIFY_URL",
        );
      }
      return new URL(`https://open.spotify.com/${type}/${id}`);
    }

    let url;
    try {
      url = new URL(input);
    } catch {
      throw new AppError(`URL inválida: ${input}`, "INVALID_SPOTIFY_URL");
    }

    if (!SPOTIFY_HOSTS.has(url.hostname)) {
      throw new AppError(
        `No es una URL de Spotify: ${input}`,
        "INVALID_SPOTIFY_URL",
      );
    }
    return url;
  }

  #detectType(url) {
    const type = url.pathname.split("/").filter(Boolean)[0];
    if (!SUPPORTED.includes(type)) {
      throw new AppError(
        `Tipo de recurso Spotify no soportado: "${type}"`,
        "UNSUPPORTED_SPOTIFY_TYPE",
      );
    }
    return type;
  }

  #extractId(url) {
    const parts = url.pathname.split("/").filter(Boolean);
    const id = parts[1] ?? null;

    // [#FIX] Antes se devolvía null sin avisar; ahora exige un ID real.
    // Ej: "https://open.spotify.com/track/" ya no pasa silenciosamente.
    if (!id) {
      throw new AppError(
        `URL de Spotify sin ID: ${url.toString()}`,
        "INVALID_SPOTIFY_URL",
      );
    }
    return id;
  }

  get isSingle() {
    return this.type === "track";
  }

  toString() {
    return this.url.toString();
  }

  // URL canónica sin query params ni fragmento: la identidad real del
  // recurso. Úsala como clave de caché y para deduplicar inputs.
  canonical() {
    return `https://open.spotify.com/${this.type}/${this.id}`;
  }
}
