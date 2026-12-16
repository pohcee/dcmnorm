#!/usr/bin/env python3
"""Checks the H.264 encoder and the movie writer of dcmnorm-video against FFmpeg and x264.

    python3 scripts/video-h264-encode.py

Needs Docker and cargo, nothing else: FFmpeg runs in the image that makes the test clips
(test/files/video/Dockerfile) and only there. Files go to target/h264-encode (2 GB). It takes some
minutes. What must hold:

- FFmpeg decodes our streams without a warning to exactly the frames that the encoder rebuilt, and so
  does our own decoder.
- At equal PSNR a stream is at most twice as large as that of x264's defaults (preset medium, a
  keyframe every 250 frames). The table also compares with a keyframe every second, as we have them.
- FFmpeg decodes the committed streams of our encoder (test/files/video/encoder) to the frames whose
  hashes are beside them, and which the ordinary tests compare with.
- ffprobe finds the frame rate, duration, size, colours and number of frames in our movies, and
  FFmpeg decodes them without a warning.

The scenes are those of make_clips.py. The times are for one frame on one thread. They are printed,
not checked, because they depend on the machine and what else it does.
"""

import hashlib
import json
import math
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
FOLDER = REPO_ROOT / "target" / "h264-encode"
COMMITTED = REPO_ROOT / "test/files/video/encoder"
IMAGE = "dcmnorm-video-clips"  # as in test/files/video/make.sh
WIDTH, HEIGHT, FRAMES, RATE = 1024, 768, 75, 25
FRAME = WIDTH * HEIGHT * 3 // 2
SCENES = ["ultrasound", "endoscopy"]
# Only streams between two of x264's in quality can be compared; the others are still checked.
QUANTISERS = [0, 20, 23, 26, 29, 45]
CRFS = [14, 17, 20, 23, 26, 29]
BAR = 2.0
MOVIES = [("mp4", "30000/1001"), ("mov", "30000/1001"), ("mp4", "10/1"), ("mov", "10/1")]
# What FFmpeg can find wrong with a stream.
CHECKS = ["-v", "warning", "-xerror", "-err_detect", "crccheck+bitstream+buffer+explode+careful+compliant+aggressive",
          # A keyframe at the finest quantiser is larger than what FFmpeg looks at to find the frame rate.
          "-probesize", "100M"]  # fmt: skip


def run(*command, **options) -> subprocess.CompletedProcess:
    return subprocess.run([str(c) for c in command], check=True, capture_output=True, **options)


# ---- In the container ----


def make_scenes():
    sys.path.insert(0, str(REPO_ROOT / "test/files/video"))
    import make_clips

    for name in SCENES:
        scene = make_clips.SCENES[name](WIDTH, HEIGHT, 7)
        with open(FOLDER / f"{name}.yuv", "wb") as out:
            for n in range(FRAMES):
                for plane in scene(n):
                    out.write(plane.tobytes())


def luma_psnr(a: Path, b: Path) -> float:
    import numpy as np

    total = 0
    with open(a, "rb") as a, open(b, "rb") as b:
        for _ in range(FRAMES):
            x, y = (np.frombuffer(f.read(FRAME), "u1")[: WIDTH * HEIGHT].astype("i4") for f in (a, b))
            total += int(((x - y) ** 2).sum())
    return 10 * math.log10(255**2 * WIDTH * HEIGHT * FRAMES / total) if total else math.inf


def decode(source: Path, out: Path) -> str:
    """Decodes with FFmpeg; returns its warnings."""
    command = ["ffmpeg", "-nostdin", "-y", *CHECKS, "-i", source, "-fps_mode", "passthrough",
               "-enc_time_base", "demux", "-f", "rawvideo", out]  # fmt: skip
    done = subprocess.run([str(c) for c in command], capture_output=True, text=True)
    return done.stderr + ("" if done.returncode == 0 else f" status {done.returncode}")


def same(a: Path, b: Path) -> bool:
    return subprocess.run(["cmp", "-s", a, b]).returncode == 0


def x264(scene: str, crf: int, keyint: int) -> tuple[float, float]:
    """PSNR and the logarithm of the size."""
    stream, decoded = FOLDER / "x264.h264", FOLDER / "decoded.yuv"
    raw = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{WIDTH}x{HEIGHT}", "-r", RATE]
    run("ffmpeg", "-nostdin", "-y", "-v", "error", *raw, "-i", FOLDER / f"{scene}.yuv",
        "-c:v", "libx264", "-crf", crf, "-g", keyint, stream)  # fmt: skip
    if warnings := decode(stream, decoded):
        raise SystemExit(f"x264: {warnings}")
    return luma_psnr(FOLDER / f"{scene}.yuv", decoded), math.log(stream.stat().st_size)


def ratio(psnr: float, size: int, others: list[tuple[float, float]]) -> float | None:
    """The size in relation to x264's at the same PSNR, between two of its streams."""
    others = sorted(others)
    for (low, small), (high, large) in zip(others, others[1:]):
        if low <= psnr <= high:
            return size / math.exp(small + (large - small) * (psnr - low) / (high - low))
    return None


def judge() -> bool:
    good = True
    decoded = FOLDER / "decoded.yuv"
    print(f"{'scene':12}{'QP':>3}{'bytes':>10}{'PSNR':>7}{'ms':>6}  size against x264: default, keyframe each second")
    for scene in SCENES:
        references = [[x264(scene, crf, keyint) for crf in CRFS] for keyint in (250, RATE)]
        compared = 0
        for quantiser in QUANTISERS:
            name = f"{scene}-{quantiser}"
            stream, rebuilt = FOLDER / f"{name}.h264", FOLDER / f"{name}.yuv"
            problems = []
            if warnings := decode(stream, decoded):
                problems.append(f"FFmpeg: {warnings.strip()}")
            if not same(decoded, rebuilt):
                problems.append("FFmpeg decodes something else")
            size, psnr = stream.stat().st_size, luma_psnr(FOLDER / f"{scene}.yuv", rebuilt)
            ratios = [ratio(psnr, size, r) for r in references]
            if ratios[0] is not None:
                compared += 1
                if ratios[0] > BAR:
                    problems.append("too large")
            time = float((FOLDER / f"{name}.txt").read_text().split()[0]) / FRAMES
            shown = "".join(f"{'-' if r is None else format(r, '.2f'):>6}" for r in ratios)
            print(f"{scene:12}{quantiser:3}{size:10}{psnr:7.2f}{time:6.0f}{shown}  {'; '.join(problems) or 'ok'}")
            good &= not problems
        if compared < 3:
            print(f"{scene}: only {compared} streams could be compared with x264")
            good = False

    hashes = (COMMITTED / "decoded.sha256").read_text()
    for stream in sorted(COMMITTED.glob("*.h264")):
        warnings = decode(stream, decoded)
        line = f"{hashlib.sha256(decoded.read_bytes()).hexdigest()}  {stream.name}"
        fine = not warnings and line in hashes.splitlines()
        print(f"{stream.name}: {'ok' if fine else warnings.strip() or 'decoded.sha256 should have ' + line}")
        good &= fine

    for n, (kind, rate) in enumerate(MOVIES):
        movie = FOLDER / f"movie{n}.{kind}"
        fields = "avg_frame_rate,r_frame_rate,duration,nb_read_frames,width,height,color_range,color_space,codec_name"
        probe = run("ffprobe", "-v", "warning", "-count_frames", "-show_entries", f"stream={fields}", "-of", "json", movie)
        stream = json.loads(probe.stdout)["streams"][0]
        num, den = map(int, rate.split("/"))
        duration = float(stream.pop("duration"))
        expected = dict(codec_name="h264", width=WIDTH, height=HEIGHT, color_range="tv", color_space="smpte170m",
                        r_frame_rate=rate, avg_frame_rate=rate, nb_read_frames=str(FRAMES))  # fmt: skip
        problems = [f"{k} is {stream.get(k)}" for k, v in expected.items() if stream.get(k) != v]
        if abs(duration - FRAMES * den / num) > 0.001:
            problems.append(f"lasts {duration} s")
        if warnings := probe.stderr.decode() + decode(movie, decoded):
            problems.append(warnings.strip())
        if not same(decoded, movie.with_suffix(".yuv")):
            problems.append("FFmpeg decodes something else")
        print(f"{kind} at {rate}: {'; '.join(problems) or 'ok'}")
        good &= not problems
    return good


# ---- Outside ----


def in_container(part: str) -> int:
    command = ["docker", "run", "--rm", "--network", "none", "-u", f"{os.getuid()}:{os.getgid()}"]
    command += ["-v", f"{REPO_ROOT}:/work", "-w", "/work", IMAGE, "python3", "-B", "scripts/video-h264-encode.py", part]
    return subprocess.run(command).returncode


def encode_all(programs: Path) -> bool:
    size = [WIDTH, HEIGHT]
    good = True
    for scene in SCENES:
        for quantiser in QUANTISERS:
            to = FOLDER / f"{scene}-{quantiser}"
            stream, rebuilt, ours = (to.with_suffix(s) for s in (".h264", ".yuv", ".ours"))
            one = dict(os.environ, RAYON_NUM_THREADS="1")
            done = run(programs / "h264_encode", FOLDER / f"{scene}.yuv", *size, f"{RATE}/1", quantiser, stream, rebuilt, env=one)
            to.with_suffix(".txt").write_bytes(done.stdout)
            run(programs / "h264_planes", stream, ours)
            if not same(ours, rebuilt):
                print(f"{to.name}: our decoder decodes something else")
                good = False
            ours.unlink()
    for n, (kind, rate) in enumerate(MOVIES):
        run(programs / "h264_encode", FOLDER / f"{SCENES[0]}.yuv", *size, rate, 23, *(FOLDER / f"movie{n}.{end}" for end in (kind, "yuv")))
    return good


def main() -> int:
    if sys.argv[1:] == ["scenes"]:
        make_scenes()
        return 0
    if sys.argv[1:] == ["judge"]:
        return 0 if judge() else 1
    if sys.argv[1:]:
        print(__doc__)
        return 2
    FOLDER.mkdir(parents=True, exist_ok=True)
    subprocess.run(["docker", "build", "-q", "-t", IMAGE, REPO_ROOT / "test/files/video"], check=True, stdout=subprocess.DEVNULL)
    build = ["cargo", "build", "--release", "--locked", "-p", "dcmnorm-video", "--examples"]
    subprocess.run(build, cwd=REPO_ROOT, check=True)
    if status := in_container("scenes"):
        return status
    good = encode_all(REPO_ROOT / "target/release/examples")
    good &= in_container("judge") == 0
    print("good" if good else "FAILED")
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
