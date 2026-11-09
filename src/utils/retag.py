#!/usr/bin/env python3
# src/utils/retag.py
#
# [#FIX2-METADATA] Re-etiqueta un archivo de audio con los metadatos de
# Spotify (los que devuelve `spotdl save`), no con los del video de YouTube.
#
# Por qué mutagen y no ffmpeg: para Opus, ffmpeg no puede sobrescribir un
# tag que ya existe en el stream (DATE se quedaba con la fecha del video),
# no borra tags basura (description/synopsis/genre del video) y `-c copy`
# pierde la portada incrustada. mutagen escribe los comentarios Vorbis /
# ID3 / MP4 con precisión y preserva la portada.
#
# Uso:
#   python src/utils/retag.py <archivo> --artist "A, B" --title "T"
#       [--album "Alb"] [--date "2018-07-27"] [--track 1]
#       [--cover-url "https://i.scdn.co/image/..."]
#
# - Borra TODOS los tags salvo la portada, y escribe solo artist/title/
#   album/date/track desde Spotify.
# - Si se pasa --cover-url, descarga la portada de Spotify y la incrusta
#   (reemplaza la miniatura de YouTube). Si la descarga falla, conserva la
#   portada que ya tenía el archivo y sigue (no es fatal).
# - Salida: JSON en stdout {"ok": true, "format": ..., "tags": {...},
#   "cover": "spotify"|"kept"|"none"}. Errores: mensaje en stderr, exit 1.
# - Nunca escribe secretos en stdout/stderr (la URL de portada es un CDN
#   público, sin tokens).
import argparse
import base64
import json
import sys
import urllib.error
import urllib.request

try:
    import mutagen
    from mutagen.flac import Picture
    from mutagen.id3 import APIC, ID3, TALB, TDRC, TIT2, TPE1, TRCK
    from mutagen.mp3 import MP3
    from mutagen.mp4 import MP4, MP4Cover
    from mutagen.oggopus import OggOpus
    from mutagen.oggvorbis import OggVorbis
except ImportError:
    print(
        "mutagen no disponible: instalalo con `pip install mutagen` "
        "(viene con spotdl/yt-dlp)",
        file=sys.stderr,
    )
    sys.exit(1)


def fetch_cover(url, timeout=10):
    """Descarga la portada. Devuelve (bytes, mime) o (None, None)."""
    if not url:
        return None, None
    try:
        req = urllib.request.Request(
            url, headers={"User-Agent": "download-spo/1.0"}
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = resp.read(5 * 1024 * 1024)
            mime = resp.headers.get_content_type() or ""
    except (urllib.error.URLError, OSError, ValueError) as err:
        print(f"no se pudo descargar la portada: {err}", file=sys.stderr)
        return None, None
    if not data:
        return None, None
    if data[:3] == b"\xff\xd8\xff":
        mime = "image/jpeg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        mime = "image/png"
    elif not mime.startswith("image/"):
        return None, None
    return data, mime


def _picture_block(data, mime):
    pic = Picture()
    pic.type = 3  # portada frontal
    pic.mime = mime
    pic.desc = ""
    pic.data = data
    return base64.b64encode(pic.write()).decode("ascii")


def retag_ogg(path, meta, cover):
    try:
        audio = OggOpus(path)
    except mutagen.MutagenError:
        audio = OggVorbis(path)
    old_pic = None
    if audio.tags and "metadata_block_picture" in audio.tags:
        old_pic = audio.tags["metadata_block_picture"][0]
    audio.delete()
    audio["artist"] = [meta["artist"]]
    audio["title"] = [meta["title"]]
    if meta.get("album"):
        audio["album"] = [meta["album"]]
    if meta.get("date"):
        audio["date"] = [meta["date"]]
    if meta.get("track"):
        audio["tracknumber"] = [str(meta["track"])]
    cover_state = "none"
    if cover[0]:
        audio["metadata_block_picture"] = [
            _picture_block(cover[0], cover[1])
        ]
        cover_state = "spotify"
    elif old_pic:
        audio["metadata_block_picture"] = [old_pic]
        cover_state = "kept"
    audio.save()
    return cover_state


def retag_mp3(path, meta, cover):
    audio = MP3(path)
    old_apic = None
    if audio.tags is None:
        audio.add_tags()
    else:
        for key in list(audio.tags.keys()):
            if key.startswith("APIC"):
                old_apic = audio.tags[key]
        audio.tags.clear()
    audio.tags.add(TPE1(encoding=3, text=meta["artist"]))
    audio.tags.add(TIT2(encoding=3, text=meta["title"]))
    if meta.get("album"):
        audio.tags.add(TALB(encoding=3, text=meta["album"]))
    if meta.get("date"):
        audio.tags.add(TDRC(encoding=3, text=meta["date"]))
    if meta.get("track"):
        audio.tags.add(TRCK(encoding=3, text=str(meta["track"])))
    cover_state = "none"
    if cover[0]:
        audio.tags.add(
            APIC(encoding=3, mime=cover[1], type=3, desc="", data=cover[0])
        )
        cover_state = "spotify"
    elif old_apic is not None:
        audio.tags.add(old_apic)
        cover_state = "kept"
    audio.save()
    return cover_state


def retag_mp4(path, meta, cover):
    audio = MP4(path)
    old_covr = None
    if audio.tags and "covr" in audio.tags:
        old_covr = audio.tags["covr"]
    audio.delete()
    if audio.tags is None:
        audio.add_tags()
    audio["\xa9nam"] = [meta["title"]]
    audio["\xa9ART"] = [meta["artist"]]
    audio["aART"] = [meta["artist"]]
    if meta.get("album"):
        audio["\xa9alb"] = [meta["album"]]
    if meta.get("date"):
        audio["\xa9day"] = [meta["date"]]
    if meta.get("track"):
        audio["trkn"] = [(int(meta["track"]), 0)]
    cover_state = "none"
    if cover[0]:
        fmt = (
            MP4Cover.FORMAT_JPEG
            if cover[1] == "image/jpeg"
            else MP4Cover.FORMAT_PNG
        )
        audio["covr"] = [MP4Cover(cover[0], imageformat=fmt)]
        cover_state = "spotify"
    elif old_covr:
        audio["covr"] = old_covr
        cover_state = "kept"
    audio.save()
    return cover_state


def main():
    parser = argparse.ArgumentParser(
        description="Re-etiqueta audio con metadatos de Spotify"
    )
    parser.add_argument("file")
    parser.add_argument("--artist", required=True)
    parser.add_argument("--title", required=True)
    parser.add_argument("--album", default="")
    parser.add_argument("--date", default="")
    parser.add_argument("--track", default="")
    parser.add_argument("--cover-url", default="")
    args = parser.parse_args()

    ext = args.file.rsplit(".", 1)[-1].lower() if "." in args.file else ""
    meta = {
        "artist": args.artist,
        "title": args.title,
        "album": args.album,
        "date": args.date,
        "track": args.track,
    }
    cover = fetch_cover(args.cover_url) if args.cover_url else (None, None)

    try:
        if ext in ("opus", "oga", "ogg"):
            cover_state = retag_ogg(args.file, meta, cover)
        elif ext == "mp3":
            cover_state = retag_mp3(args.file, meta, cover)
        elif ext in ("m4a", "mp4"):
            cover_state = retag_mp4(args.file, meta, cover)
        else:
            print(f"formato no soportado: .{ext}", file=sys.stderr)
            return 1
    except (mutagen.MutagenError, OSError, ValueError) as err:
        print(f"no se pudo re-etiquetar {args.file}: {err}", file=sys.stderr)
        return 1

    tags = {"artist": meta["artist"], "title": meta["title"]}
    if meta.get("album"):
        tags["album"] = meta["album"]
    if meta.get("date"):
        tags["date"] = meta["date"]
    if meta.get("track"):
        tags["track"] = str(meta["track"])
    print(
        json.dumps(
            {"ok": True, "format": ext, "tags": tags, "cover": cover_state},
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
