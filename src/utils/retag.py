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
#       [--isrc "US..."] [--album-artist "A"] [--disc-number 1]
#       [--disc-total 1] [--track-total 12] [--genre "Pop"]
#       [--composer "C"] [--artists "A|B"] [--lyrics "..."]
#       [--lyrics-synced]
#
# - Borra TODOS los tags salvo la portada, y escribe artist/title/
#   album/date/track + ISRC, albumartist, disco, género, compositor y
#   letra embebida (cuando se pasan) desde Spotify.
# - Los artistas se guardan multi-valor donde el formato lo permite
#   (Vorbis/FLAC); en ID3/MP4 el artista principal va como "A, B" y el
#   albumartist por separado.
# - Si se pasa --cover-url, descarga la portada de Spotify y la incrusta
#   (reemplaza la miniatura de YouTube). Si la descarga falla, conserva la
#   portada que ya tenía el archivo y sigue (no es fatal).
# - [#FASE3-A6] Tras guardar, RE-LEE el archivo con mutagen y devuelve
#   los tags realmente escritos ("tags_read" + "verified"). Antes el JSON
#   de éxito era un eco de los argumentos de entrada: un fallo silencioso
#   de audio.save() pasaba como OK.
# - Salida: JSON en stdout {"ok": true, "format": ..., "tags": {...},
#   "tags_read": {...}, "verified": true, "cover": "spotify"|"kept"|"none"}.
#   Errores: mensaje en stderr, exit 1.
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
    from mutagen.flac import FLAC, Picture
    from mutagen.id3 import APIC, ID3, TALB, TCOM, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK, TSRC, USLT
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


def _artists(meta):
    """Lista de artistas: --artists "A|B" o el --artist aplanado."""
    raw = meta.get("artists") or ""
    if raw:
        parts = [p.strip() for p in str(raw).split("|") if p.strip()]
        if parts:
            return parts
    return [meta["artist"]] if meta.get("artist") else []


def _track_number(meta):
    n = meta.get("track")
    if not n:
        return None
    total = meta.get("track_total")
    return f"{n}/{total}" if total else str(n)


def _disc_number(meta):
    n = meta.get("disc_number")
    if not n:
        return None
    total = meta.get("disc_total")
    return f"{n}/{total}" if total else str(n)


def _set_picture_vorbis(audio, cover, old_pic, is_flac):
    """Pone la portada (Spotify o la que ya había). Devuelve cover_state."""
    if cover[0]:
        if is_flac:
            pic = Picture()
            pic.type = 3
            pic.mime = cover[1]
            pic.desc = ""
            pic.data = cover[0]
            audio.clear_pictures()
            audio.add_picture(pic)
        else:
            audio["metadata_block_picture"] = [
                _picture_block(cover[0], cover[1])
            ]
        return "spotify"
    if old_pic:
        if is_flac:
            audio.clear_pictures()
            audio.add_picture(old_pic)
        else:
            audio["metadata_block_picture"] = [old_pic]
        return "kept"
    return "none"


def _write_vorbis_tags(audio, meta, cover, old_pic, is_flac=False):
    """Tags comunes Vorbis (Opus/Ogg/FLAC). Devuelve cover_state."""
    artists = _artists(meta)
    audio.delete()
    if artists:
        audio["artist"] = artists
    audio["title"] = [meta["title"]]
    if meta.get("album"):
        audio["album"] = [meta["album"]]
    if meta.get("date"):
        audio["date"] = [meta["date"]]
    track = _track_number(meta)
    if track:
        audio["tracknumber"] = [track]
    if meta.get("track_total"):
        audio["tracktotal"] = [str(meta["track_total"])]
    if meta.get("album_artist"):
        audio["albumartist"] = [meta["album_artist"]]
    disc = _disc_number(meta)
    if disc:
        audio["discnumber"] = [disc]
    if meta.get("disc_total"):
        audio["disctotal"] = [str(meta["disc_total"])]
    if meta.get("isrc"):
        audio["isrc"] = [meta["isrc"]]
    if meta.get("genre"):
        audio["genre"] = [meta["genre"]]
    if meta.get("composer"):
        audio["composer"] = [meta["composer"]]
    if meta.get("lyrics"):
        key = "lyrics" if meta.get("lyrics_synced") else "unsyncedlyrics"
        audio[key] = [meta["lyrics"]]
    cover_state = _set_picture_vorbis(audio, cover, old_pic, is_flac)
    audio.save()
    return cover_state


def retag_ogg(path, meta, cover):
    try:
        audio = OggOpus(path)
    except mutagen.MutagenError:
        audio = OggVorbis(path)
    old_pic = None
    if audio.tags and "metadata_block_picture" in audio.tags:
        old_pic = audio.tags["metadata_block_picture"][0]
    return _write_vorbis_tags(audio, meta, cover, old_pic)


def retag_flac(path, meta, cover):
    audio = FLAC(path)
    old_pic = audio.pictures[0] if audio.pictures else None
    return _write_vorbis_tags(audio, meta, cover, old_pic, is_flac=True)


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
    artists = _artists(meta)
    audio.tags.add(TPE1(encoding=3, text=artists or [meta["artist"]]))
    audio.tags.add(TIT2(encoding=3, text=meta["title"]))
    if meta.get("album"):
        audio.tags.add(TALB(encoding=3, text=meta["album"]))
    if meta.get("date"):
        audio.tags.add(TDRC(encoding=3, text=meta["date"]))
    track = _track_number(meta)
    if track:
        audio.tags.add(TRCK(encoding=3, text=track))
    if meta.get("album_artist"):
        audio.tags.add(TPE2(encoding=3, text=meta["album_artist"]))
    disc = _disc_number(meta)
    if disc:
        audio.tags.add(TPOS(encoding=3, text=disc))
    if meta.get("isrc"):
        audio.tags.add(TSRC(encoding=3, text=meta["isrc"]))
    if meta.get("genre"):
        audio.tags.add(TCON(encoding=3, text=meta["genre"]))
    if meta.get("composer"):
        audio.tags.add(TCOM(encoding=3, text=meta["composer"]))
    if meta.get("lyrics"):
        audio.tags.add(
            USLT(encoding=3, lang="eng", desc="", text=meta["lyrics"])
        )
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
    artists = _artists(meta)
    audio["\xa9nam"] = [meta["title"]]
    audio["\xa9ART"] = [", ".join(artists) if artists else meta["artist"]]
    if meta.get("album_artist"):
        audio["aART"] = [meta["album_artist"]]
    elif artists:
        audio["aART"] = [artists[0]]
    if meta.get("album"):
        audio["\xa9alb"] = [meta["album"]]
    if meta.get("date"):
        audio["\xa9day"] = [meta["date"]]
    if meta.get("track"):
        total = int(meta["track_total"]) if meta.get("track_total") else 0
        audio["trkn"] = [(int(meta["track"]), total)]
    if meta.get("disc_number"):
        total = int(meta["disc_total"]) if meta.get("disc_total") else 0
        audio["disk"] = [(int(meta["disc_number"]), total)]
    if meta.get("genre"):
        audio["gnre"] = [meta["genre"]]
    if meta.get("composer"):
        audio["\xa9wrt"] = [meta["composer"]]
    if meta.get("isrc"):
        audio["----:com.apple.iTunes:ISRC"] = [
            meta["isrc"].encode("utf-8")
        ]
    if meta.get("lyrics"):
        audio["\xa9lyr"] = [meta["lyrics"]]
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


def _read_back_vorbis(path, is_flac):
    audio = FLAC(path) if is_flac else OggOpus(path)
    tags = audio.tags or {}
    get = lambda k: list(tags[k]) if k in tags else None
    return {
        "artist": get("artist"),
        "title": (get("title") or [None])[0],
        "album": (get("album") or [None])[0],
        "date": (get("date") or [None])[0],
        "track": (get("tracknumber") or [None])[0],
        "isrc": (get("isrc") or [None])[0],
        "albumartist": (get("albumartist") or [None])[0],
        "genre": (get("genre") or [None])[0],
    }


def _read_back(path, ext):
    """Re-lee los tags realmente escritos. Devuelve dict normalizado."""
    try:
        if ext in ("opus", "oga", "ogg"):
            try:
                return _read_back_vorbis(path, is_flac=False)
            except mutagen.MutagenError:
                audio = OggVorbis(path)
                tags = audio.tags or {}
                get = lambda k: list(tags[k]) if k in tags else None
                return {
                    "artist": get("artist"),
                    "title": (get("title") or [None])[0],
                    "album": (get("album") or [None])[0],
                    "date": (get("date") or [None])[0],
                    "track": (get("tracknumber") or [None])[0],
                    "isrc": (get("isrc") or [None])[0],
                    "albumartist": (get("albumartist") or [None])[0],
                    "genre": (get("genre") or [None])[0],
                }
        if ext == "flac":
            return _read_back_vorbis(path, is_flac=True)
        if ext == "mp3":
            audio = MP3(path)
            tags = audio.tags or {}
            text = lambda k: str(tags[k].text[0]) if k in tags else None
            multi = lambda k: [str(t) for t in tags[k].text] if k in tags else None
            return {
                "artist": multi("TPE1"),
                "title": text("TIT2"),
                "album": text("TALB"),
                "date": text("TDRC"),
                "track": text("TRCK"),
                "isrc": text("TSRC"),
                "albumartist": text("TPE2"),
                "genre": text("TCON"),
            }
        if ext in ("m4a", "mp4"):
            audio = MP4(path)
            tags = audio.tags or {}
            first = lambda k: (tags[k][0] if k in tags else None)
            isrc = tags.get("----:com.apple.iTunes:ISRC")
            return {
                "artist": [first("\xa9ART")] if first("\xa9ART") else None,
                "title": first("\xa9nam"),
                "album": first("\xa9alb"),
                "date": first("\xa9day"),
                "track": str(first("trkn")[0]) if first("trkn") else None,
                "isrc": isrc[0].decode("utf-8") if isrc else None,
                "albumartist": first("aART"),
                "genre": first("gnre"),
            }
    except (mutagen.MutagenError, OSError, ValueError) as err:
        print(f"no se pudo re-leer {path}: {err}", file=sys.stderr)
    return {}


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
    parser.add_argument("--isrc", default="")
    parser.add_argument("--album-artist", default="")
    parser.add_argument("--disc-number", default="")
    parser.add_argument("--disc-total", default="")
    parser.add_argument("--track-total", default="")
    parser.add_argument("--genre", default="")
    parser.add_argument("--composer", default="")
    parser.add_argument("--artists", default="")
    parser.add_argument("--lyrics", default="")
    parser.add_argument("--lyrics-synced", action="store_true")
    args = parser.parse_args()

    ext = args.file.rsplit(".", 1)[-1].lower() if "." in args.file else ""
    meta = {
        "artist": args.artist,
        "title": args.title,
        "album": args.album,
        "date": args.date,
        "track": args.track,
        "isrc": args.isrc,
        "album_artist": args.album_artist,
        "disc_number": args.disc_number,
        "disc_total": args.disc_total,
        "track_total": args.track_total,
        "genre": args.genre,
        "composer": args.composer,
        "artists": args.artists,
        "lyrics": args.lyrics,
        "lyrics_synced": args.lyrics_synced,
    }
    cover = fetch_cover(args.cover_url) if args.cover_url else (None, None)

    try:
        if ext in ("opus", "oga", "ogg"):
            cover_state = retag_ogg(args.file, meta, cover)
        elif ext == "flac":
            cover_state = retag_flac(args.file, meta, cover)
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

    # [#FASE3-A6] Re-lectura: lo que vale es lo que quedó en disco, no
    # lo que se pidió escribir.
    tags_read = _read_back(args.file, ext)
    artists_written = _artists(meta)
    read_artists = tags_read.get("artist") or []
    joined_read = ", ".join(read_artists)
    verified = bool(tags_read.get("title") == meta["title"]) and (
        joined_read == meta["artist"]
        or joined_read == ", ".join(artists_written)
    )
    if meta.get("isrc"):
        verified = verified and tags_read.get("isrc") == meta["isrc"]

    tags = {"artist": meta["artist"], "title": meta["title"]}
    if meta.get("album"):
        tags["album"] = meta["album"]
    if meta.get("date"):
        tags["date"] = meta["date"]
    if meta.get("track"):
        tags["track"] = str(meta["track"])
    if meta.get("isrc"):
        tags["isrc"] = meta["isrc"]
    if meta.get("album_artist"):
        tags["albumartist"] = meta["album_artist"]
    print(
        json.dumps(
            {
                "ok": True,
                "format": ext,
                "tags": tags,
                "tags_read": tags_read,
                "verified": verified,
                "cover": cover_state,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
