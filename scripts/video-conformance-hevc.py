#!/usr/bin/env python3
"""Checks our HEVC decoder against the conformance streams of the JCT-VC (ITU-T H.265.1).

    python3 scripts/video-conformance-hevc.py DIRECTORY

As video-conformance.py does for H.264, and with its code. The streams come from
https://www.itu.int/wftp3/av-arch/jctvc-site/bitstream_exchange/draft_conformance/ and need 1 GB on
a disk. The archives hold no reference output but its MD5 sum, so that is what we compare with.

video-conformance-hevc.json lists the files: all of HEVC_v1 (the profiles Main, Main 10 and Main Still
Picture) and of RExt (the range extensions, of which we decode a part). (The site has MV-HEVC, SCC,
SHVC and 3D-HEVC, too; none of those is among our profiles.) Fields:

    file, sha256       the file on the site, and its sum
    refused            the tool we don't support. The decoder must name it; anything else fails.
    index_refused      the same for a stream that only the index refuses, as a video must have one
                       format.

Each stream is decoded twice: by a decoder that finds the pictures by itself, whose output is compared
with the sum, and through the index, as dcmnorm does it, whole and segment by segment. All must agree.

--ffmpeg has FFmpeg decode the streams, too, and says where it doesn't agree with the MD5 sum. That
doesn't fail: FFmpeg lacks some of the range extensions, and unequal bit depths of luma and chroma.
"""

import hashlib
import importlib.util
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path

SPEC = importlib.util.spec_from_file_location("conformance", Path(__file__).with_name("video-conformance.py"))
shared = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(shared)
shared.LIST = Path(__file__).with_suffix(".json")
shared.SITE = "https://www.itu.int/wftp3/av-arch/jctvc-site/bitstream_exchange/draft_conformance/"

STREAMS = {".bit", ".bin"}
# A list of sums isn't longer. (Some are 200 kB of text, with a sum for each picture.)
LONGEST_LIST = 1 << 20


def md5(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "md5").hexdigest()


def reference_sum(archive: zipfile.ZipFile, stream: Path) -> str:
    """The MD5 sum of the reference output: the one in the archive that isn't the stream's own."""
    sums = set()
    for info in archive.infolist():
        if "md5" in info.filename.lower() and info.file_size <= LONGEST_LIST:
            text = archive.read(info).decode("latin-1")
            sums.update(found.lower() for found in re.findall(r"\b[0-9a-fA-F]{32}\b", text))
    sums.discard(md5(stream))
    if len(sums) != 1:
        raise shared.Failed(f"{len(sums)} MD5 sums in the archive could be the reference output's")
    return sums.pop()


def ffmpeg_sum(stream: Path) -> str:
    """The MD5 sum of what FFmpeg decodes."""
    command = [
        "docker", "run", "--rm", "--network", "none", "-v", f"{stream.parent}:/in:ro", shared.IMAGE,
        "ffmpeg", "-v", "error", "-nostdin", "-f", "hevc", "-i", f"/in/{stream.name}",
        "-map", "0:v:0", "-fps_mode", "passthrough", "-f", "rawvideo", "-",
    ]  # fmt: skip
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        return hashlib.file_digest(process.stdout, "md5").hexdigest()


def check(entry: dict, folder: Path, program: Path, ffmpeg: bool) -> str:
    """Checks one stream. What it says about a stream that is as expected."""
    path = shared.fetch(entry, folder)
    with tempfile.TemporaryDirectory(prefix="unpacked-", dir=folder) as name:
        unpacked = Path(name)
        with zipfile.ZipFile(path) as archive:
            stream = shared.unpack(archive, shared.member(archive, None, STREAMS, "stream"), unpacked / "stream")
            expected = reference_sum(archive, stream)
        ours = unpacked / "ours"
        status, said = shared.run(program, stream, ours)
        index_status, index_said = shared.run(program, "--index", stream)

        if "refused" in entry:
            if status != shared.UNSUPPORTED or entry["refused"] not in said:
                raise shared.Failed(f"should be refused for {entry['refused']}, but: {said}")
            if index_status != shared.UNSUPPORTED or entry["refused"] not in index_said:
                raise shared.Failed(f"the index should refuse it, but: {index_said}")
            return f"refused: {entry['refused']}"
        if status:
            raise shared.Failed(said)
        if md5(ours) != expected:
            raise shared.Failed("differs from the reference output")
        if "index_refused" in entry:
            if index_status != shared.UNSUPPORTED or entry["index_refused"] not in index_said:
                raise shared.Failed(f"the index should refuse {entry['index_refused']}, but: {index_said}")
            index_said = f"the index refuses {entry['index_refused']}"
        elif index_status:
            raise shared.Failed(f"index: {index_said}")
        if ffmpeg and ffmpeg_sum(stream) != expected:
            return f"passed; {index_said}; FFmpeg decodes something else"
        return f"passed; {index_said}"


if __name__ == "__main__":
    shared.main(__doc__, "hevc_planes", check, "1 GB")
