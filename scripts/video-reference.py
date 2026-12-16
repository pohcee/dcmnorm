#!/usr/bin/env python3
"""Compares what dcmnorm-video decodes from the test clips with what FFmpeg decodes, and has FFmpeg
decode what dcmnorm-video encodes.

    scripts/video-reference.py                  compare everything; exit 1 if any is below the bar
    scripts/video-reference.py --codec mpeg2    only that codec's clips
    scripts/video-reference.py --update         also write decoded_sha256 to manifest.json, for the
                                                clips that meet the bar

Needs Docker and cargo, nothing else: FFmpeg runs in the image that makes the clips
(test/files/video/Dockerfile) and only there. Ordinary tests need neither, they compare with the
hashes written here: one SHA-256 per frame, over its planes one after another.

The bar is 50 dB PSNR on every plane of every frame. The standards define the inverse DCT exactly
but let a decoder round it, and over a long run of P pictures such errors add up. So FFmpeg uses its
floating-point transform here (`-idct faani`), the closest to the definition: its integer ones
drift, also away from each other. H.264 and HEVC leave nothing to round, so there every sample
must be the same. A clip whose frame count or size differs fails too. Clips with damaged frames are left out,
because FFmpeg hides damage and we report it.

Then our encoder gets the frames of every clip, and some made here: of odd sizes, at the finest and the
coarsest quantiser, and noise that hits the bit rate limit. FFmpeg must decode its streams without a
single warning, to what the encoder itself takes the frames to be. The same bar applies.
"""

import argparse
import hashlib
import json
import math
import os
import random
import subprocess
import sys
import tempfile
from operator import sub
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLIPS = REPO_ROOT / "test" / "files" / "video"
MANIFEST = CLIPS / "manifest.json"
IMAGE = "dcmnorm-video-clips"  # as in test/files/video/make.sh
BAR = 50.0
# The codecs our decoder handles so far.
CODECS = ["mpeg2", "h264", "hevc"]
# Those that have one right result.
EXACT = ["h264", "hevc"]
# Those that we also encode.
ENCODED = ["mpeg2"]
# What FFmpeg can find wrong with a stream; one thread, or it warns about pictures of few slices.
CHECKS = ["-v", "warning", "-xerror", "-threads", "1", "-err_detect", "crccheck+buffer+explode+careful+compliant"]
# These two take the sequence end code, which the standard demands, for rubbish after the last slice.
# FFmpeg does not write one. Its own streams pass as they are and fail once the code is appended.
CHECKS_BEFORE_END = [*CHECKS[:-1], CHECKS[-1] + "+bitstream+aggressive"]
SEQUENCE_END = bytes([0, 0, 1, 0xB7])
# Squared differences of 8-bit samples; a negative difference counts from the end.
SQUARES = [d * d for d in range(256)] + [d * d for d in range(-255, 0)]


def run(command: list) -> str:
    """Standard output of a command that must succeed and have nothing to complain about."""
    done = subprocess.run(command, cwd=REPO_ROOT, capture_output=True, text=True)
    if done.returncode or done.stderr.strip():
        raise RuntimeError(f"{command[0]} failed ({done.returncode}): {done.stderr.strip()}")
    return done.stdout


def build() -> Path:
    """Builds the image and our example programs; the folder of those."""
    subprocess.run(["docker", "build", "-q", "-t", IMAGE, str(CLIPS)], check=True, stdout=subprocess.DEVNULL)
    command = ["cargo", "build", "-q", "--release", "--locked", "-p", "dcmnorm-video", "--examples"]
    done = subprocess.run([*command, "--message-format=json"], cwd=REPO_ROOT, capture_output=True, text=True)
    if done.returncode:
        sys.exit(done.stderr)
    built = [json.loads(line).get("executable") for line in done.stdout.splitlines()]
    return Path(next(path for path in built if path)).parent


def ffmpeg_decode(clip: Path, folder: Path, *options: str, output: list[str] = []) -> bytes:
    """The samples FFmpeg decodes, planar, in the format of the stream, frame after frame. A warning
    is an error."""
    # Taken as 100 frames a second, because it warns when its output has under 1000 bits a second.
    run([
        "docker", "run", "--rm", "--network", "none", "-u", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{clip.parent}:/clips:ro", "-v", f"{folder}:/out", IMAGE,
        "ffmpeg", *options, "-nostdin", "-y", "-idct", "faani", "-r", "100", "-i", f"/clips/{clip.name}",
        *output, "-f", "rawvideo", "-fps_mode", "passthrough", "/out/ffmpeg.yuv",
    ])
    return (folder / "ffmpeg.yuv").read_bytes()


def decode(programs: Path, entry: dict, folder: Path) -> tuple[bytes, bytes]:
    """The clip's samples from our decoder and from FFmpeg, planar, frame after frame."""
    ours = folder / "ours.yuv"
    said = run([str(programs / "video_frames"), str(CLIPS / entry["file"]), entry["codec"], "--planes", str(ours)])
    size = f"{entry['width']} {entry['height']} {entry['frames']}"
    if said.strip() != size:
        raise RuntimeError(f"we decode {said.strip()} (width height frames), the manifest says {size}")
    # FFmpeg makes up chroma for grey streams.
    output = ["-pix_fmt", "gray"] if entry["chroma"] == "400" else []
    return ours.read_bytes(), ffmpeg_decode(CLIPS / entry["file"], folder, "-v", "error", output=output)


def encode(programs: Path, entry: dict, frames: bytes, folder: Path) -> tuple[bytes, bytes]:
    """What our encoder takes `frames` to be after encoding, and what FFmpeg decodes of them."""
    (folder / "in.yuv").write_bytes(frames)
    size = [str(entry["width"]), str(entry["height"]), "{}/{}".format(*entry["fps"])]
    files = [str(folder / name) for name in ("in.yuv", "ours.m2v", "ours.yuv")]
    quantiser = str(entry.get("quantiser", 0))
    run([str(programs / "video_encode"), files[0], *size, quantiser, *files[1:]])
    theirs = ffmpeg_decode(folder / "ours.m2v", folder, *CHECKS)
    stream = (folder / "ours.m2v").read_bytes()
    if not stream.endswith(SEQUENCE_END):
        raise RuntimeError("the stream has no sequence end code")
    (folder / "endless.m2v").write_bytes(stream.removesuffix(SEQUENCE_END))
    if ffmpeg_decode(folder / "endless.m2v", folder, *CHECKS_BEFORE_END) != theirs:
        raise RuntimeError("FFmpeg decodes something else with all its checks on")
    return (folder / "ours.yuv").read_bytes(), theirs


def cropped(frames: bytes, entry: dict, width: int, height: int) -> bytes:
    """The top left corner of every frame of a clip."""
    half = lambda n: (n + 1) // 2
    sizes = [(entry["width"], entry["height"], width, height)]
    sizes += [tuple(map(half, sizes[0]))] * 2
    out, start = [], 0
    for _ in range(entry["frames"]):
        for from_width, from_height, to_width, to_height in sizes:
            rows = range(start, start + to_height * from_width, from_width)
            out += [frames[row : row + to_width] for row in rows]
            start += from_width * from_height
    return b"".join(out)


def patterns(clips: dict) -> list[tuple[dict, bytes]]:
    """What to encode besides the clips themselves, given the frames of those."""
    made = []
    # Without it, its own failure is already reported.
    if seed := clips.get("mpeg2/ipb_closed.m2v"):
        entry, frames = seed
        made = [({**entry, "file": f"quantiser {q}", "quantiser": q}, frames) for q in (1, 31)]
        for width, height in [(1, 1), (17, 33), (16, 200)]:
            small = {**entry, "file": f"{width}x{height}", "width": width, "height": height}
            made.append((small, cropped(frames, entry, width, height)))
    # Too much for Main Level at the default quantiser.
    noise = {"file": "noise", "width": 720, "height": 576, "fps": [25, 1], "frames": 6}
    samples = random.Random(1).randbytes(720 * 576 * 3 // 2 * noise["frames"])
    made.append((noise, samples.translate(bytes(96 + v // 4 for v in range(256)))))
    return made


def psnr(ours: bytes, theirs: bytes) -> float:
    """Of planes that differ."""
    total = sum(map(SQUARES.__getitem__, map(sub, ours, theirs)))
    return 10 * math.log10(255 * 255 * len(ours) / total)


def compare(entry: dict, ours: bytes, theirs: bytes) -> tuple[list[float], list[str]]:
    """The lowest PSNR of each plane over all frames, and the hash of each of our frames. Planes that
    differ of a codec in EXACT count as 0 dB."""
    sample_bytes = 2 if entry.get("bit_depth", 8) > 8 else 1
    luma = entry["width"] * entry["height"] * sample_bytes
    half_width, half_height = (entry["width"] + 1) // 2, (entry["height"] + 1) // 2
    rows = {"400": 0, "420": half_height, "422": entry["height"]}[entry.get("chroma", "420")]
    chroma = half_width * rows * sample_bytes
    frame = luma + 2 * chroma
    if len(theirs) != frame * entry["frames"]:
        raise RuntimeError(f"FFmpeg decodes {len(theirs) / frame:g} frames of this size, not {entry['frames']}")
    if len(ours) != len(theirs):
        raise RuntimeError(f"we write {len(ours)} bytes and FFmpeg {len(theirs)}")
    lowest = [math.inf] * 3
    hashes = []
    for start in range(0, len(ours), frame):
        hashes.append(hashlib.sha256(ours[start : start + frame]).hexdigest())
        ends = [start, start + luma, start + luma + chroma, start + frame]
        for plane, (a, b) in enumerate(zip(ends, ends[1:])):
            if ours[a:b] != theirs[a:b]:
                worse = 0.0 if entry.get("codec") in EXACT else psnr(ours[a:b], theirs[a:b])
                lowest[plane] = min(lowest[plane], worse)
    return lowest, hashes


def check_encoder(programs: Path, clips: dict) -> list[str]:
    """Encodes the clips and more, and has FFmpeg decode them. Returns what failed."""
    failed = []
    print(f"\n{'our streams, lowest PSNR in dB':34}{'Y':>10}{'Cb':>10}{'Cr':>10}")
    for entry, frames in [*clips.values(), *patterns(clips)]:
        name = entry["file"]
        try:
            with tempfile.TemporaryDirectory() as folder:
                lowest, _ = compare(entry, *encode(programs, entry, frames, Path(folder)))
        except RuntimeError as error:
            print(f"{name:34}  FAIL: {error}")
            failed.append(f"{name} encoded")
            continue
        note = ""
        if min(lowest) < BAR:
            note = f"  FAIL: below {BAR:g} dB"
            failed.append(f"{name} encoded")
        print(f"{name:34}{in_db(lowest)}{note}")
    return failed


def in_db(lowest: list[float]) -> str:
    return "".join(f"{'identical' if math.isinf(v) else f'{v:.2f}':>10}" for v in lowest)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--codec", choices=CODECS, help="only the clips of this codec")
    parser.add_argument("--update", action="store_true", help="write the hashes of clips that meet the bar")
    args = parser.parse_args()

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    codecs = [args.codec] if args.codec else CODECS
    entries = [e for e in manifest if e["codec"] in codecs and not e["damaged_frames"]]
    if not entries:
        sys.exit("no clips to compare")
    programs = build()

    failed = []
    # The clips we encode too, with their frames. What comes in containers repeats a bare clip.
    clips = {}
    print(f"{'lowest PSNR in dB':34}{'Y':>10}{'Cb':>10}{'Cr':>10}")
    for entry in entries:
        name = entry["file"]
        try:
            with tempfile.TemporaryDirectory() as folder:
                ours, theirs = decode(programs, entry, Path(folder))
            lowest, hashes = compare(entry, ours, theirs)
        except RuntimeError as error:
            print(f"{name:34}  FAIL: {error}")
            failed.append(name)
            continue
        if entry["codec"] in ENCODED and entry["container"] == "bare":
            clips[name] = entry, ours
        note = ""
        if min(lowest) < BAR:
            note = f"  FAIL: below {BAR:g} dB"
            failed.append(name)
        elif args.update:
            entry["decoded_sha256"] = hashes
        elif entry["decoded_sha256"] != hashes:
            note = "  FAIL: not the hashes in manifest.json (--update writes them)"
            failed.append(name)
        print(f"{name:34}{in_db(lowest)}{note}")
    failed += check_encoder(programs, clips) if clips else []

    if args.update:
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    if failed:
        sys.exit(f"failed: {', '.join(failed)}")
    print(f"FFmpeg agrees about all {len(entries)} clips and everything we encode")


if __name__ == "__main__":
    main()
