"""Refresh the metadata-only index. Install opencc-python-reimplemented==0.1.7 first."""
import csv
import io
import json
import re
import urllib.request
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

from opencc import OpenCC

BILLBOARD = ("madelinehamilton/BiMMuDa", "d9b2222f723432ab1b6474cf059d9c9c1e1f73fe")
POP = ("music-x-lab/POP909-Dataset", "d83e6edba6872a704f5d3b8b32f5cb540088dae6")
TARGET = Path(__file__).resolve().parents[2] / "apps/backend/src/adapters/humming/catalog-index.json"
TO_TAIWAN = OpenCC("s2tw")
TO_TRADITIONAL = OpenCC("s2t")


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "spotify-track-manager/catalog-builder"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def raw(source, path):
    repo, revision = source
    return fetch(f"https://raw.githubusercontent.com/{repo}/{revision}/{path}")


def file_index(source):
    repo, revision = source
    tree = json.loads(fetch(f"https://api.github.com/repos/{repo}/git/trees/{revision}?recursive=1"))
    if tree["truncated"]:
        raise ValueError("Incomplete repository tree")
    return {row["path"]: row["sha"] for row in tree["tree"] if row["type"] == "blob"}


def billboard_catalog():
    files = file_index(BILLBOARD)
    metadata = raw(BILLBOARD, "metadata/bimmuda_per_song_metadata.csv").decode("utf-8-sig")
    songs = {}
    for row in csv.DictReader(io.StringIO(metadata)):
        track = re.search(r"open\.spotify\.com/track/([A-Za-z0-9]{22})(?:\?|$)", row["Link to Audio"])
        if not track or not row["Position"].isdigit():
            continue
        year, position = row["Year"], int(row["Position"])
        path = f"bimmuda_dataset/{year}/{position}/{year}_{position:02d}_full.mid"
        if path in files:
            songs.setdefault(track[1], {"path": path, "blob": files[path],
                                        "title": row["Title"], "artist": row["Artist"]})
    return songs


def spellings(name):
    return sorted({name, TO_TRADITIONAL.convert(name), TO_TAIWAN.convert(name)})


def pop_catalog():
    files = file_index(POP)
    with ZipFile(io.BytesIO(raw(POP, "POP909/index.xlsx"))) as workbook:
        xml = ElementTree.fromstring(workbook.read("xl/worksheets/sheet1.xml"))
    ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    rows = iter(xml.iter(ns + "row"))
    headers = ["".join(cell.itertext()) for cell in next(rows)]
    songs = []
    for row in rows:
        fields = dict(zip(headers, ("".join(cell.itertext()) for cell in row)))
        song = fields["song_id"]
        path = f"POP909/{song}/{song}.mid"
        songs.append({"id": song, "blob": files[path], "titles": spellings(fields["name"]),
                      "artists": spellings(fields["artist"])})
    return songs


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    billboard = billboard_catalog()
    pop = pop_catalog()
    # One line per recording keeps updates reviewable without expanding the generated index.
    data = '{\n  "billboardSource": ' + compact(BILLBOARD) + ',\n  "popSource": ' + compact(POP)
    data += ',\n  "billboard": {\n' + ",\n".join("    " + compact(key) + ":" + compact(value)
                                                   for key, value in sorted(billboard.items()))
    data += '\n  },\n  "pop": [\n' + ",\n".join("    " + compact(row) for row in pop) + "\n  ]\n}\n"
    TARGET.parent.mkdir(parents=True, exist_ok=True)
    TARGET.write_text(data, encoding="utf-8", newline="\n")
    print(f"{len(billboard)} Spotify IDs, {len(pop)} POP909 records")
