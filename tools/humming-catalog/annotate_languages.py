# Maintainer tool. Reads MusicBrainz work metadata for named artists, matching the
# associated performance's title and artist credit against the reference catalog.
# Usage: python tools/humming-catalog/annotate_languages.py ARTIST [...]
import argparse
import csv
import io
import json
import re
import time
import urllib.parse
from urllib.error import HTTPError
from pathlib import Path

from build_index import BILLBOARD, TARGET, fetch, raw, spellings

OUT = TARGET.with_name("catalog-languages.json")
ARTIST_IDS = TARGET.with_name("catalog-artist-ids.json")
CHINESE = {"cmn", "yue", "zho", "nan", "hak", "wuu"}


def norm(value):
    return " ".join(value.casefold().split())


def candidates(index):
    result = {}
    for song in index["pop"]:
        for artist in song["artists"]:
            for title in song["titles"]:
                result[norm(artist), norm(title)] = "POP909/" + song["id"]
    rows = csv.DictReader(io.StringIO(raw(BILLBOARD, "metadata/bimmuda_per_song_metadata.csv").decode("utf-8-sig")))
    for song in rows:
        track_id = song["Link to Audio"].split("/track/")[-1].split("?")[0]
        if track_id in index["billboard"]:
            result[norm(song["Artist"]), norm(song["Title"])] = track_id
    return result


def musicbrainz(entity, **parameters):
    url = "https://musicbrainz.org/ws/2/" + entity + "?" + urllib.parse.urlencode({"fmt": "json", **parameters})
    for attempt in range(4):
        time.sleep(1.1 + 2 * attempt)
        try:
            return json.loads(fetch(url))
        except HTTPError as error:
            if error.code not in (429, 503) or attempt == 3:
                raise


def artist_id(name):
    matches = musicbrainz("artist", query=f'artist:"{name}"', limit=4)["artists"]
    names = {norm(s) for s in spellings(name)}
    exact = [a for a in matches if norm(a["name"]) in names and a["score"] == 100]
    if len(exact) == 1:
        return exact[0]["id"]


def collect(artist, catalogue):
    found = {}
    offset = 0
    while True:
        page = musicbrainz("work", artist=artist, limit=100, offset=offset, inc="recording-rels artist-credits")
        for work in page["works"]:
            langs = set(work.get("languages", []))
            language = "en" if langs == {"eng"} else "zh" if langs and langs <= CHINESE else None
            if not language:
                continue
            for relation in work.get("relations", []):
                recording = relation.get("recording")
                if not recording or relation["type"] != "performance":
                    continue
                credits = recording.get("artist-credit", [])
                if len(credits) != 1 or norm(work["title"]) != norm(recording["title"]):
                    continue
                key = catalogue.get((norm(credits[0]["name"]), norm(recording["title"])))
                if key:
                    found.setdefault(key, {"language": language, "work": work["id"], "recording": recording["id"]})
        offset += len(page["works"])
        if offset >= page["work-count"] or not page["works"]:
            return found


def artist_links(mbid):
    artist = musicbrainz("artist/" + mbid, inc="url-rels")
    found = {}
    for rel in artist.get("relations", []):
        url = rel.get("url", {}).get("resource", "")
        match = re.fullmatch(r"https://open\.spotify\.com/artist/([A-Za-z0-9]{22})/?", url)
        if match:
            found[match[1]] = {"name": artist["name"], "artist": mbid}
    return found


def save(path, records):
    rows = [json.dumps(key) + ": " + json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            for key, value in sorted(records.items())]
    path.write_text("{\n  " + ",\n  ".join(rows) + "\n}\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("artists", nargs="+")
    parser.add_argument("--artist-ids-only", action="store_true")
    args = parser.parse_args()
    catalogue = candidates(json.loads(TARGET.read_text(encoding="utf-8")))
    records = json.loads(OUT.read_text(encoding="utf-8"))
    artists = json.loads(ARTIST_IDS.read_text(encoding="utf-8")) if ARTIST_IDS.exists() else {}
    for name in args.artists:
        mbid = artist_id(name)
        if mbid:
            artists.update(artist_links(mbid))
            save(ARTIST_IDS, artists)
            if not args.artist_ids_only:
                records.update(collect(mbid, catalogue))
                save(OUT, records)
        print(name, mbid, len(records), flush=True)
