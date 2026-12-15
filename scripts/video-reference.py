#!/usr/bin/env python3
"""Compares what dcmnorm-video decodes from the test clips with what FFmpeg decodes.

    scripts/video-reference.py                  compare every clip; exit 1 if any is below the bar
    scripts/video-reference.py --codec mpeg2    only that codec's clips
    scripts/video-reference.py --update         also write decoded_sha256 to manifest.json, for the
                                                clips that meet the bar

Needs Docker and cargo, nothing else: FFmpeg runs in the image that makes the clips
(test/files/video/Dockerfile) and only there. Ordinary tests need neither, they compare with the
hashes written here: one SHA-256 per frame, over its planes one after another.

The bar is 50 dB PSNR on every plane of every frame. The standards define the inverse DCT exactly
but let a decoder round it, and over a long run of P pictures such errors add up. So FFmpeg uses its
floating-point transform here (`-idct faani`), the closest to the definition: its integer ones
drift, also away from each other. A clip whose frame count or size differs fails too. Clips with
damaged frames are left out, because FFmpeg hides damage and we report it.
"""

import argparse
import hashlib
import json
import math
import os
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
# The codecs our decoder handles so far. Every clip of theirs is 8-bit 4:2:0.
CODECS = ["mpeg2"]
# Squared differences of 8-bit samples; a negative difference counts from the end.
SQUARES = [d * d for d in range(256)] + [d * d for d in range(-255, 0)]


def run(command: list) -> str:
    """Standard output of a command that must succeed and have nothing to complain about."""
    done = subprocess.run(command, cwd=REPO_ROOT, capture_output=True, text=True)
    if done.returncode or done.stderr.strip():
        raise RuntimeError(f"{command[0]} failed ({done.returncode}): {done.stderr.strip()}")
    return done.stdout


def build() -> Path:
    """Builds the image and our decoder; the path of the decoder."""
    subprocess.run(["docker", "build", "-q", "-t", IMAGE, str(CLIPS)], check=True, stdout=subprocess.DEVNULL)
    command = ["cargo", "build", "-q", "--release", "--locked", "-p", "dcmnorm-video", "--example", "video_frames"]
    done = subprocess.run([*command, "--message-format=json"], cwd=REPO_ROOT, capture_output=True, text=True)
    if done.returncode:
        sys.exit(done.stderr)
    built = [json.loads(line).get("executable") for line in done.stdout.splitlines()]
    return Path(next(path for path in built if path))


def decode(decoder: Path, entry: dict, folder: Path) -> tuple[bytes, bytes]:
    """The clip's samples from our decoder and from FFmpeg, planar 4:2:0, frame after frame."""
    ours, theirs = folder / "ours.yuv", folder / "ffmpeg.yuv"
    said = run([str(decoder), str(CLIPS / entry["file"]), entry["codec"], "--planes", str(ours)])
    size = f"{entry['width']} {entry['height']} {entry['frames']}"
    if said.strip() != size:
        raise RuntimeError(f"we decode {said.strip()} (width height frames), the manifest says {size}")
    run([
        "docker", "run", "--rm", "--network", "none", "-u", f"{os.getuid()}:{os.getgid()}",
        "-v", f"{CLIPS}:/clips:ro", "-v", f"{folder}:/out", IMAGE,
        "ffmpeg", "-v", "error", "-nostdin", "-y", "-idct", "faani", "-i", f"/clips/{entry['file']}",
        "-f", "rawvideo", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough", f"/out/{theirs.name}",
    ])
    return ours.read_bytes(), theirs.read_bytes()


def psnr(ours: bytes, theirs: bytes) -> float:
    if ours == theirs:
        return math.inf
    total = sum(map(SQUARES.__getitem__, map(sub, ours, theirs)))
    return 10 * math.log10(255 * 255 * len(ours) / total)


def compare(entry: dict, ours: bytes, theirs: bytes) -> tuple[list[float], list[str]]:
    """The lowest PSNR of each plane over all frames, and the hash of each of our frames."""
    luma = entry["width"] * entry["height"]
    chroma = ((entry["width"] + 1) // 2) * ((entry["height"] + 1) // 2)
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
            lowest[plane] = min(lowest[plane], psnr(ours[a:b], theirs[a:b]))
    return lowest, hashes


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
    decoder = build()

    failed = []
    print(f"{'lowest PSNR in dB':34}{'Y':>10}{'Cb':>10}{'Cr':>10}")
    for entry in entries:
        name = entry["file"]
        try:
            with tempfile.TemporaryDirectory() as folder:
                lowest, hashes = compare(entry, *decode(decoder, entry, Path(folder)))
        except RuntimeError as error:
            print(f"{name:34}  FAIL: {error}")
            failed.append(name)
            continue
        row = "".join(f"{'identical' if math.isinf(v) else f'{v:.2f}':>10}" for v in lowest)
        note = ""
        if min(lowest) < BAR:
            note = f"  FAIL: below {BAR:g} dB"
            failed.append(name)
        elif args.update:
            entry["decoded_sha256"] = hashes
        elif entry["decoded_sha256"] != hashes:
            note = "  FAIL: not the hashes in manifest.json (--update writes them)"
            failed.append(name)
        print(f"{name:34}{row}{note}")

    if args.update:
        MANIFEST.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    if failed:
        sys.exit(f"{len(failed)} of {len(entries)} clips failed: {', '.join(failed)}")
    print(f"all {len(entries)} clips agree with FFmpeg")


if __name__ == "__main__":
    main()
