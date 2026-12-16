#!/usr/bin/env python3
"""Checks our H.264 decoder against the conformance streams of the JVT (ITU-T H.264.1).

    python3 scripts/video-conformance.py DIRECTORY

Downloads the streams from https://www.itu.int/wftp3/av-arch/jvt-site/draft_conformance/ into
DIRECTORY, which needs 5 GB on a disk. Files that are there already aren't loaded again. Each is
checked against its SHA-256 sum before anything reads it. Then every stream is decoded, and the
samples must be the ones of the reference output in the archive, byte for byte, with no frame marked
as damaged. Last, each of its segments, decoded on its own, must give the same samples as decoding
from start to end, also when the stream claims a recovery point at every picture; and the index and
the decoder must hold the same references before every picture.

video-conformance.json lists the files: all of AVCv1, FRExt, Professional_profiles and MVC, of which
we decode the base view. (The site has SVC, too; scalable video isn't one of our profiles.) Fields:

    file, sha256       the file on the site, and its sum
    stream, reference  the two files in the archive, where the names leave a choice
    bytes              how much the stream decodes to, where the reference output goes on after that
    why                why those two or that length
    refused            the tool we don't support. The decoder must name it; anything else fails.
    ffmpeg             the SHA-256 sum of what FFmpeg decodes, to compare with instead: the site has
                       no reference output for these. (No reference output is known to be wrong.)

--damage does something else with the streams: it removes slices, starts in the middle and flips bits
of picture parameter sets, and counts the frames that are wrong but not marked as damaged. See
crates/dcmnorm-video/examples/h264_damage.rs. With the default of 40 runs of each kind for a stream
it takes some minutes. It passes whatever the counts are.

--ffmpeg has FFmpeg decode those again, to check the sums in the list. It needs Docker, and runs the
pinned FFmpeg of test/files/video/make.sh. Otherwise this needs only cargo and, the first time, the
network. The streams are never part of the repository: they have no licence that would allow it.
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import zipfile
from collections.abc import Callable
from pathlib import Path, PurePosixPath

REPO_ROOT = Path(__file__).resolve().parent.parent
LIST = Path(__file__).with_suffix(".json")
SITE = "https://www.itu.int/wftp3/av-arch/jvt-site/draft_conformance/"
IMAGE = "dcmnorm-video-clips"

STREAMS = {".264", ".h264", ".26l", ".jsv", ".jvt", ".avc", ".bit", ".bits"}
REFERENCES = {".yuv", ".qcif"}
# The exit status of the example program for what we don't support.
UNSUPPORTED = 3
# Seconds for one stream. The longest takes a few.
TIME_LIMIT = 300
# More than any of the files. An archive with a larger one isn't unpacked.
LARGEST = 2 << 30
CHUNK = 1 << 20
Check = Callable[[dict, Path, Path, bool], str]


class Failed(Exception):
    """Why a stream doesn't pass."""


def sha256(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def fetch(entry: dict, folder: Path) -> Path:
    """The file of an entry in `folder`, loaded if it isn't there, with the right sum."""
    path = folder / entry["file"]
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_name(path.name + ".part")
        for attempt in range(3):
            try:
                with urllib.request.urlopen(SITE + entry["file"], timeout=60) as answer, part.open("wb") as out:
                    shutil.copyfileobj(answer, out, CHUNK)
                break
            except OSError as error:
                if attempt == 2:
                    raise Failed(f"not loaded: {error}") from error
                time.sleep(5)
        if sha256(part) != entry["sha256"]:
            raise Failed(f"{part} doesn't have the SHA-256 sum in {LIST.name}")
        part.rename(path)
    elif sha256(path) != entry["sha256"]:
        raise Failed(f"{path} doesn't have the SHA-256 sum in {LIST.name}")
    return path


def member(archive: zipfile.ZipFile, name: str | None, suffixes: set[str], what: str) -> zipfile.ZipInfo:
    """The file `name` of an archive or, without a name, the only one with one of the suffixes."""
    files = [info for info in archive.infolist() if not info.is_dir()]
    if name:
        found = [info for info in files if info.filename == name]
    else:
        found = [info for info in files if PurePosixPath(info.filename).suffix.lower() in suffixes]
    if len(found) != 1:
        raise Failed(f"{len(found)} files in the archive could be the {what}: {[i.filename for i in found]}")
    return found[0]


def unpack(archive: zipfile.ZipFile, info: zipfile.ZipInfo, to: Path) -> Path:
    """Writes one file of an archive to `to`. The name it has in the archive is not used as a path."""
    if info.file_size > LARGEST:
        raise Failed(f"{info.filename} has {info.file_size} bytes")
    # The size in the directory of the archive is a claim. zipfile reads no more than that.
    with archive.open(info) as packed, to.open("xb") as out:
        shutil.copyfileobj(packed, out, CHUNK)
    return to


def difference(ours: Path, reference: Path, length: int | None) -> str | None:
    """Where two files differ first. Given a length, the first has that, and the second may be longer."""
    sizes = f"we have {ours.stat().st_size} bytes, the reference {reference.stat().st_size}"
    if length is not None:
        if ours.stat().st_size != length or reference.stat().st_size < length:
            return f"{sizes}; {length} should be the same"
        os.truncate(reference, length)
    with ours.open("rb") as a, reference.open("rb") as b:
        start = 0
        while True:
            left, right = a.read(CHUNK), b.read(CHUNK)
            if left != right:
                same = next((i for i, (x, y) in enumerate(zip(left, right)) if x != y), min(len(left), len(right)))
                return f"differs from byte {start + same} on; {sizes}"
            if not left:
                return None
            start += len(left)


def ffmpeg_sum(stream: Path) -> str:
    """The SHA-256 sum of what FFmpeg decodes, in the layout of our example program."""
    command = [
        "docker", "run", "--rm", "--network", "none", "-u", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{stream.parent}:/in:ro", IMAGE,
        "ffmpeg", "-v", "error", "-nostdin", "-f", "h264", "-i", f"/in/{stream.name}",
        "-map", "0:v:0", "-fps_mode", "passthrough", "-f", "rawvideo", "-",
    ]  # fmt: skip
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
        digest = hashlib.file_digest(process.stdout, "sha256").hexdigest()
    if process.returncode:
        raise Failed(f"FFmpeg ends with status {process.returncode}")
    return digest


def run(program: Path, *arguments: str | Path) -> tuple[int, str]:
    """The exit status of our example program, and the last line that it says."""
    try:
        done = subprocess.run(
            [program, *arguments], capture_output=True, text=True, errors="replace", timeout=TIME_LIMIT
        )
    except subprocess.TimeoutExpired as error:
        raise Failed(f"isn't done after {TIME_LIMIT} s") from error
    said = (done.stderr.strip() or done.stdout.strip()).splitlines()[-1:]
    return done.returncode, said[0] if said else f"status {done.returncode}"


def check(entry: dict, folder: Path, program: Path, ffmpeg: bool) -> str:
    """Checks one stream. What it says about a stream that is as expected."""
    path = fetch(entry, folder)
    with tempfile.TemporaryDirectory(prefix="unpacked-", dir=folder) as name:
        unpacked = Path(name)
        stream, reference = path, None
        if zipfile.is_zipfile(path):
            with zipfile.ZipFile(path) as archive:
                stream = unpack(archive, member(archive, entry.get("stream"), STREAMS, "stream"), unpacked / "stream")
                if not entry.keys() & {"ffmpeg", "refused"}:
                    info = member(archive, entry.get("reference"), REFERENCES, "reference output")
                    reference = unpack(archive, info, unpacked / "reference")
        ours = unpacked / "ours"
        status, said = run(program, stream, ours)
        index_status, index_said = run(program, "--index", stream)

        if "refused" in entry:
            if status != UNSUPPORTED or entry["refused"] not in said:
                raise Failed(f"should be refused for {entry['refused']}, but: {said}")
            if index_status != UNSUPPORTED:
                raise Failed(f"the index should refuse it, but: {index_said}")
            return f"refused: {entry['refused']}"
        if status:
            raise Failed(said)
        if index_status:
            raise Failed(f"index: {index_said}")
        if not ours.stat().st_size:
            raise Failed("decodes to nothing")
        if "ffmpeg" in entry:
            if ffmpeg and ffmpeg_sum(stream) != entry["ffmpeg"]:
                raise Failed(f"FFmpeg decodes something else than {LIST.name} says")
            if sha256(ours) != entry["ffmpeg"]:
                raise Failed("differs from what FFmpeg decodes")
            return f"passed, compared with FFmpeg; {index_said}"
        if reference is None:
            raise Failed("there is nothing to compare it with")
        if where := difference(ours, reference, entry.get("bytes")):
            raise Failed(where)
        return f"passed; {index_said}"


def damage(entry: dict, folder: Path, program: Path) -> str:
    """What becomes of one stream when it is damaged: each kind with its counts."""
    path = fetch(entry, folder)
    if "refused" in entry:
        return "refused"
    with tempfile.TemporaryDirectory(prefix="unpacked-", dir=folder) as name:
        stream = path
        if zipfile.is_zipfile(path):
            with zipfile.ZipFile(path) as archive:
                info = member(archive, entry.get("stream"), STREAMS, "stream")
                stream = unpack(archive, info, Path(name) / "stream")
        done = subprocess.run([program, stream], capture_output=True, text=True, timeout=10 * TIME_LIMIT)
    if done.returncode:
        raise Failed(done.stderr.strip().splitlines()[-1])
    return "; ".join(line[2:] for line in done.stdout.splitlines() if line.startswith("= "))


def print_damage(results: list[str]) -> None:
    """The sums of what `damage` says of each stream."""
    sums: dict[str, list[int]] = {}
    for kind, *counts in (part.split() for said in results if said[0] != "F" for part in said.split("; ")):
        if counts:
            total = sums.setdefault(kind, [0] * len(counts))
            sums[kind] = [a + int(b) for a, b in zip(total, counts)]
    columns = ("runs", "frames", "damaged", "wrong but good", "differ alone")
    print(f"\n{'':10}" + "".join(f"{column:>16}" for column in columns))
    for kind, counts in sums.items():
        print(f"{kind:10}" + "".join(f"{count:16}" for count in counts))


def build(jobs: int, example: str) -> Path:
    """Builds one of our example programs; its path."""
    command = ["cargo", "build", "-q", "--release", "--locked", "-j", str(jobs), "-p", "dcmnorm-video"]
    command += ["--example", example, "--message-format=json"]
    done = subprocess.run(command, cwd=REPO_ROOT, capture_output=True, text=True)
    if done.returncode:
        sys.exit(done.stderr)
    built = [json.loads(line).get("executable") for line in done.stdout.splitlines()]
    return Path(next(path for path in built if path))


def main(about: str = __doc__, example: str = "h264_planes", check: Check = check, space: str = "5 GB") -> None:
    """What differs for HEVC comes from video-conformance-hevc.py, as do LIST and SITE."""
    parser = argparse.ArgumentParser(description=about.splitlines()[0])
    parser.add_argument("directory", type=Path, help=f"where the streams are or go; needs {space}")
    parser.add_argument("--only", default="", metavar="TEXT", help="only the files with TEXT in the name")
    parser.add_argument("--jobs", type=int, default=4, help="how many streams at once (default: 4)")
    parser.add_argument("--ffmpeg", action="store_true", help="check the sums of FFmpeg's output, with Docker")
    parser.add_argument("--damage", action="store_true", help="damage the streams instead, and count wrong frames")
    args = parser.parse_args()

    folder = args.directory.resolve()
    if folder.is_relative_to(REPO_ROOT):
        parser.error("the streams must not be in the repository")
    entries = [e for e in json.loads(LIST.read_text(encoding="utf-8")) if args.only in e["file"]]
    if not entries:
        sys.exit("no such streams")
    folder.mkdir(parents=True, exist_ok=True)
    program = build(args.jobs, "h264_damage" if args.damage else example)
    if args.ffmpeg:
        clips = REPO_ROOT / "test/files/video"
        subprocess.run(["docker", "build", "-q", "-t", IMAGE, clips], check=True, stdout=subprocess.DEVNULL)

    def result(entry: dict) -> str:
        try:
            if args.damage:
                return damage(entry, folder, program)
            return check(entry, folder, program, args.ffmpeg)
        except (Failed, OSError, subprocess.TimeoutExpired, zipfile.BadZipFile) as error:
            return f"FAILED: {error}"

    if args.damage:
        results = []
        with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
            for entry, said in zip(entries, pool.map(result, entries)):
                print(f"{entry['file']:50}{said}", flush=True)
                results.append(said)
        print_damage(results)
        sys.exit(any(said.startswith("FAILED") for said in results))

    counts: dict[str, dict[str, int]] = {}
    with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
        for entry, said in zip(entries, pool.map(result, entries)):
            print(f"{entry['file']:49} {said}", flush=True)
            suite = counts.setdefault(entry["file"].split("/")[0], dict.fromkeys(("passed", "FAILED", "refused"), 0))
            suite[next(kind for kind in suite if said.startswith(kind))] += 1

    print(f"\n{'':24}{'passed':>8}{'failed':>8}{'refused':>8}{'all':>8}")
    for suite, count in counts.items():
        print(f"{suite:24}" + "".join(f"{n:8}" for n in (*count.values(), sum(count.values()))))
    total = [sum(column) for column in zip(*(c.values() for c in counts.values()))]
    print(f"{'all':24}" + "".join(f"{n:8}" for n in (*total, sum(total))))
    if total[1]:
        sys.exit(f"{total[1]} streams fail")


if __name__ == "__main__":
    main()
