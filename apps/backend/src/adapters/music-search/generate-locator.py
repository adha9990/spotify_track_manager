"""Rebuild the public row locator using Python 3 and pyarrow. No audio vectors are read."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO, RawIOBase
from pathlib import Path
from struct import unpack_from
from time import sleep
from urllib.request import Request, urlopen

import pyarrow.parquet as parquet

REVISION = "772c685804712a0063557561d57af1f1056d6d96"
BASE = "https://huggingface.co/datasets/talkpl-ai/TalkPlayData-Extra-audio-laion_clap/resolve/" + REVISION


def byte_range(url, start, end):
    for attempt in range(4):
        try:
            with urlopen(Request(url, headers={"Range": f"bytes={start}-{end}"}), timeout=45) as response:
                if response.status != 206 or not response.headers["Content-Range"].startswith(f"bytes {start}-{end}/"):
                    raise ValueError("Source did not return the requested range")
                data = response.read(end - start + 2)
                if len(data) != end - start + 1:
                    raise ValueError("Incomplete response")
                return data
        except OSError:
            if attempt == 3:
                raise
            sleep(2 ** attempt)


class ColumnFile(RawIOBase):
    """Give Arrow just the compressed ID page, at its original file offset."""
    def __init__(self, size, offset, data):
        self.size, self.offset, self.data, self.pos = size, offset, data, 0

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.pos

    def seek(self, offset, whence=0):
        self.pos = (0, self.pos, self.size)[whence] + offset
        return self.pos

    def read(self, n=-1):
        index = self.pos - self.offset
        if not (0 <= index and index + n <= len(self.data)):
            raise ValueError("Unexpected read outside ID column")
        self.pos += n
        return self.data[index:index+n]


def shard(number):
    uri = BASE + f"/data/train-{number:05d}-of-00013.parquet"
    with urlopen(Request(uri, method="HEAD"), timeout=45) as response:
        url, size = response.geturl(), int(response.headers["Content-Length"])
    tail = byte_range(url, size - 65536, size - 1)
    length = unpack_from("<I", tail, len(tail)-8)[0]
    assert tail[-4:] == b"PAR1" and length + 8 <= len(tail)
    meta = parquet.read_metadata(BytesIO(b"PAR1" + tail[-length-8:]))

    def read_group(i):
        column = meta.row_group(i).column(0)
        assert column.path_in_schema == "id"
        offset = column.dictionary_page_offset
        data = byte_range(url, offset, offset + column.total_compressed_size - 1)
        source = ColumnFile(size, offset, data)
        reader = parquet.ParquetFile(source, metadata=meta, pre_buffer=False)
        ids = reader.read_row_group(i, columns=["id"]).column(0).to_pylist()
        assert all(len(spotify_id) == 22 and spotify_id.isalnum() for spotify_id in ids)
        return b"".join(sha256(value.encode("ascii")).digest()[:4] for value in ids)

    with ThreadPoolExecutor(max_workers=6) as pool:
        result = b"".join(pool.map(read_group, range(meta.num_row_groups)))
    assert len(result) == meta.num_rows * 4
    print(f"Read {meta.num_rows} track identifiers from shard {number}", flush=True)
    return result


if __name__ == "__main__":
    with ThreadPoolExecutor(max_workers=3) as pool:
        locator = b"".join(pool.map(shard, range(13)))
    assert len(locator) == 1_487_560 * 4
    Path(__file__).with_name("talkplay-rows.bin").write_bytes(locator)
    print("SHA256", sha256(locator).hexdigest())
