"""Regenerates the video test clips and manifest.json in this directory (no patient data).

The clips are what every native decoder and encoder in dcmnorm-video is tested against, so they
are committed. Run through Docker (FFmpeg lives only in the image, and is a test reference only):

    test/files/video/make.sh

Everything is table-driven (CLIPS below), one row for each clip. Frames come from numpy with fixed
seeds and are encoded by FFmpeg with one thread and `-bitexact`, so the same image gives the same
bytes. Rows with a `plan` hold what FFmpeg cannot encode (field pictures, 16x8 motion compensation,
dual prime); mpeg2_writer.py codes those.

Every synthetic frame carries its number in the top 16 rows: 16 blocks of 16x16 luma pixels from
the left, block b white (235) if bit b of the frame number is set, else black (16). Chroma is
neutral there, and rows are identical in both fields of interlaced clips. The script decodes every
clip with FFmpeg and reads the markers back, so a clip whose markers do not survive lossy
encoding is never written (a row with `markers=False` has none). Clips narrower than 256 pixels only have width // 16 blocks.

Real clips (`real` in the table) are made once by hand, see SOURCES.md, and only wrapped here.

H.264 clips (x264 through FFmpeg) get decoded_sha256 here, from FFmpeg, which is exact for H.264:
one SHA-256 per frame in output order, over the frame's planes one after another as FFmpeg writes
them. Samples of 8 bits are single bytes. Above 8 bits (`bit_depth` in the manifest) each sample is
16 bits, little-endian, in the low bits. Planes are Y, Cb, Cr at the sizes `chroma` says ("420": half
width and height, "422": half width); for "400" only luma is hashed. A damaged frame has `null`. The
frames are those shown, cropped. The MPEG-2 hashes come from scripts/video-reference.py instead.

Which frames of a damaged H.264 clip are damaged is worked out from the clean stream by
h264_structure.py: the picture that was cut, changed or lost, and every picture whose reference
lists hold it or any other damaged one. FFmpeg's own output is only a check on that (see
`damaged_copy`), because FFmpeg hides damage. All of this holds for the HEVC clips too, with
hevc_structure.py.
"""

import hashlib
import json
import math
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from pydicom.dataset import FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate

import h264_structure
import hevc_structure
import mpeg2_writer

HERE = Path(__file__).resolve().parent

MPEG2_MPML = "1.2.840.10008.1.2.4.100"
MPEG2_MPHL = "1.2.840.10008.1.2.4.101"
H264_HP41 = "1.2.840.10008.1.2.4.102"
HEVC_MAIN = "1.2.840.10008.1.2.4.107"
HEVC_MAIN10 = "1.2.840.10008.1.2.4.108"
VIDEO_PHOTOGRAPHIC = "1.2.840.10008.5.1.4.1.1.77.1.4.1"

FFMPEG = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-threads", "1", "-fflags", "+bitexact"]

# What the interlaced_field clips code, in coded order: see mpeg2_writer.write. "IP" is an I field
# and the P field predicted from it; "tb" and "bt" are field pictures, top or bottom field first.
FIELD_PLAN = [
    ("gop", True),
    (0, "IP", "tb"), (1, "P", "tb", "dual"), (2, "P", "bt", "dual"), (3, "P", "frame", "dual"),
    (6, "P", "tb"), (4, "B", "tb"), (5, "B", "bt"), (8, "P", "bt"), (7, "B", "frame"),
    ("gop", False),
    (11, "IP", "bt"), (9, "B", "bt"), (10, "B", "tb"), (12, "P", "tb", "dual"),
    ("gop", True),  # closed, yet it starts with B pictures: they use backward prediction only
    (15, "I", "tb"), (13, "B", "tb", "backward"), (14, "B", "frame", "backward"),
    (16, "P", "frame", "dual"), (19, "P", "bt"), (17, "B", "frame"), (18, "B", "bt"),
]

# H.264 rows (all but the first, h264_small, which predates this) share these
def h264(**row):
    return {"codec": "h264", "ts": H264_HP41, "scene": "endoscopy", "crf": 28, **row}


# HEVC rows (all but the first, hevc_small)
def hevc(**row):
    x265 = {"open-gop": 0, "scenecut": 0, "b-adapt": 0, **row.pop("x265", {})}
    return {"codec": "hevc", "ts": HEVC_MAIN, "scene": "endoscopy", "crf": 28, "g": 12, "profile": "main",
            "x265": x265, **row}


# name, codec, container, transfer syntax, size, frames, scene, options. `copy_of` (below) names
# the clip a container or damaged copy is made from.
CLIPS = [
    dict(name="intra", scene="chart", frames=24, gop=1),
    dict(name="ipb_closed", scene="ultrasound", gop=12, closed=True),
    dict(name="ipb_open", scene="endoscopy", gop=12, closed=False, quality=8),
    dict(name="one_keyframe", scene="ultrasound", gop=1000, closed=False),
    dict(name="interlaced_frame", scene="endoscopy", gop=12, closed=True, interlaced=True, quality=8),
    dict(name="grey", scene="ultrasound", gop=12, closed=True, grey=True),
    dict(name="odd_size", scene="chart", size=(355, 287), gop=12, closed=True),
    dict(name="hd", scene="chart", size=(1280, 720), frames=10, gop=12, closed=True,
         ts=MPEG2_MPHL, level=4),
    dict(name="ipb_closed_ts", copy_of="ipb_closed", container="ts"),
    dict(name="ipb_closed_ps", copy_of="ipb_closed", container="ps"),
    dict(name="ipb_closed_mp4", copy_of="ipb_closed", container="mp4"),
    dict(name="truncated", copy_of="ipb_closed", truncate=0.6),
    dict(name="flipped", copy_of="ipb_closed", flip=3),
    dict(name="h264_small", codec="h264", scene="endoscopy", size=(64, 64), frames=5,
         container="mp4", ts=H264_HP41),
    # new rows go at the end: a row's place is its seed
    dict(name="interlaced_field", scene="endoscopy", frames=20, interlaced=True, plan=FIELD_PLAN,
         writer=dict(scale=10, fine_rows=16)),  # the marker rows are coded finely
    # random modes, vectors and matrices, to reach every macroblock type and prediction
    dict(name="interlaced_field_modes", scene="endoscopy", size=(96, 64), frames=20, interlaced=True,
         markers=False, plan=FIELD_PLAN, writer=dict(scale=6, wild=True, matrices=True)),
    # 599 P pictures, each predicted from the one before
    dict(name="long_gop", scene="fade", size=(48, 32), frames=600, gop=1000, b_frames=0, closed=True,
         markers=False, quality=16),
    # H.264, for the native decoder. `x264` are extra x264 options; `expect` is what the stream must
    # turn out to hold (checked from its headers, see check_h264), so a clip cannot silently lose
    # the feature it is for.
    h264(name="h264_cabac", g=12, bf=3,
         x264=dict(keyint=12, scenecut=0, **{"b-adapt": 0, "b-pyramid": "normal", "8x8dct": 1}),
         expect=dict(cabac=1, transform_8x8=1, b_reference=True, idr=3)),
    h264(name="h264_cavlc", profile="main", g=12, bf=2,
         x264=dict(keyint=12, scenecut=0, cabac=0, **{"b-pyramid": "none"}),
         expect=dict(cabac=0, profile=77, any_b=True, idr=3)),
    # open GOP: one IDR, later I pictures that B pictures in front of them reach back across
    h264(name="h264_open_gop", g=12, bf=3,
         x264=dict(keyint=12, scenecut=0, **{"open-gop": 1, "b-adapt": 0}),
         expect=dict(idr=1, open_gop=True, recovery_points=2)),
    h264(name="h264_one_keyframe", g=1000, bf=2,
         x264=dict(keyint=1000, scenecut=0), expect=dict(idr=1, other_i=0, any_b=True)),
    h264(name="h264_intra", g=1, bf=0, x264=dict(keyint=1), expect=dict(all_idr=True)),
    h264(name="h264_slices", g=12, bf=2,
         x264=dict(keyint=12, scenecut=0, slices=4), expect=dict(slices=4, any_b=True)),
    h264(name="h264_weighted", scene="dimming", g=12, bf=2,
         x264=dict(keyint=12, scenecut=0, weightp=2, weightb=1, **{"b-pyramid": "none"}),
         expect=dict(weighted_p=True, weighted_b=True)),
    h264(name="h264_mbaff", interlaced=True, g=12, bf=2,
         x264=dict(keyint=12, scenecut=0, interlaced=1, tff=1), expect=dict(mbaff=1, any_b=True)),
    h264(name="h264_grey", scene="ultrasound", grey=True, chroma="400", enc_fmt="gray",
         x264=dict(keyint=12, scenecut=0), expect=dict(chroma_format=0)),
    h264(name="h264_422_10bit", bit_depth=10, chroma="422", profile="high422",
         enc_fmt="yuv422p10le", vf="scale=flags=bitexact+accurate_rnd,format=yuv422p10le",
         x264=dict(keyint=12, scenecut=0), expect=dict(chroma_format=2, bit_depth=10)),
    h264(name="h264_hd", scene="chart", size=(1920, 1080), frames=10, g=5, bf=2,
         expect=dict(coded_height=1088, cropped=True)),
    h264(name="h264_full_range_709", scene="chart", full_range=True, g=12, bf=2,
         x264=dict(keyint=12, scenecut=0, colorprim="bt709", transfer="bt709", colormatrix="bt709"),
         expect=dict(full_range=1, colour=(1, 1, 1))),
    dict(name="h264_open_gop_ts", copy_of="h264_open_gop", container="ts"),
    dict(name="h264_open_gop_mp4", copy_of="h264_open_gop", container="mp4"),
    # damaged copies; what is damaged is worked out from the clean stream (damaged_h264)
    dict(name="h264_truncated", copy_of="h264_cabac", truncate=0.6),
    dict(name="h264_flipped", copy_of="h264_cabac", flip=3),
    dict(name="h264_lost_slice", copy_of="h264_slices", lose_slice=True),
    dict(name="h264_lost_reference", copy_of="h264_cabac", lose_reference=True),
    # HEVC, only to prove that FFmpeg is linked into the test binaries
    dict(name="hevc_small", codec="hevc", scene="endoscopy", size=(64, 64), frames=5,
         container="mp4", ts=HEVC_MAIN),
    # HEVC, for the native decoder. `x265` are extra x265 options, `expect` as for H.264 (check_hevc).
    hevc(name="hevc_main", bf=3, expect=dict(profile=1, b_reference=True, idr=3)),
    hevc(name="hevc_main10", bf=3, profile="main10", ts=HEVC_MAIN10, bit_depth=10, enc_fmt="yuv420p10le",
         vf="scale=flags=bitexact+accurate_rnd,format=yuv420p10le", expect=dict(profile=2, bit_depth=10)),
    # one IDR, later CRA pictures that the B pictures in front of them (RASL) reach back across
    hevc(name="hevc_open_gop", bf=3, x265={"open-gop": 1}, expect=dict(idr=1, cra=2, leading=True)),
    hevc(name="hevc_one_keyframe", g=1000, expect=dict(idr=1, cra=0, other_i=0, any_b=True)),
    # x265 writes slices only with a substream for each row of blocks (WPP), and that needs a pool
    hevc(name="hevc_slices", x265=dict(slices=4, ctu=32, wpp=1, pools=1), expect=dict(slices=4, any_b=True)),
    # x265 codes 1080 lines as they are unless its smallest blocks are 16x16
    hevc(name="hevc_hd", scene="chart", size=(1920, 1080), frames=10, g=5, x265={"min-cu-size": 16},
         expect=dict(coded_height=1088, cropped=True)),
    hevc(name="hevc_full_range_709", scene="chart", full_range=True,
         x265=dict(range="full", colorprim="bt709", transfer="bt709", colormatrix="bt709"),
         expect=dict(full_range=1, colour=(1, 1, 1))),
    dict(name="hevc_truncated", copy_of="hevc_main", truncate=0.6),
    dict(name="hevc_lost_reference", copy_of="hevc_main", lose_reference=True),
]
# Real clips, cut and encoded once by the command in SOURCES.md; only wrapped here.
REAL = [
    dict(name="real_us_phantom", size=(640, 308), frames=60, fps=(30, 1), gop=12),
]
DEFAULTS = dict(codec="mpeg2", container="bare", size=(352, 288), frames=36, fps=(25, 1),
                interlaced=False, grey=False, markers=True, ts=MPEG2_MPML, level=8, quality=5,
                b_frames=2, bit_depth=8, chroma="420", enc_fmt="yuv420p", vf=None, profile="high",
                crf=16, g=5, bf=2, x264={}, x265=None, expect={}, full_range=False)
EXT = {"bare": {"mpeg2": "m2v", "h264": "h264", "hevc": "hevc"}, "ts": "ts", "ps": "mpg", "mp4": "mp4"}
# Codecs that FFmpeg decodes exactly, and what reads the structure of their streams.
STRUCTURES = {"h264": h264_structure, "hevc": hevc_structure}
FFMPEG_CONTAINER = {"ts": "mpegts", "ps": "mpeg", "mp4": "mp4"}


# --- scenes: (Y, U, V) uint8 planes, 4:2:0, for time t in frames -----------------------------------

def smooth(rng, shape, passes=2):
    """Gaussian-ish noise from a few wrap-around box blurs."""
    a = rng.normal(size=shape)
    for _ in range(passes):
        a = (a + np.roll(a, 1, 0) + np.roll(a, -1, 0) + np.roll(a, 1, 1) + np.roll(a, -1, 1)) / 5
    return a / a.std()


def planes(y, u, v):
    return (np.clip(np.rint(y), 16, 235).astype("u1"),
            np.clip(np.rint(u), 16, 240).astype("u1"),
            np.clip(np.rint(v), 16, 240).astype("u1"))


def half(a):
    """Chroma-sized plane from a luma-sized one (every second sample, rounded up in size)."""
    return a[::2, ::2]


class Ultrasound:
    """A sector with speckle that drifts, and a pulsating dark chamber."""

    def __init__(self, w, h, seed):
        rng = np.random.default_rng(seed)
        self.w, self.h = w, h
        self.speckle = smooth(rng, (h + 64, w + 64), 1)
        yy, xx = np.mgrid[0:h, 0:w].astype(float)
        self.xx, self.yy = xx, yy
        cx = (w - 1) / 2
        self.r = np.hypot(xx - cx, yy + 0.15 * h)
        self.theta = np.arctan2(xx - cx, yy + 0.15 * h)
        self.cx = cx

    def __call__(self, t):
        w, h = self.w, self.h
        dy, dx = int(round(1.5 * t)) % 64, int(round(3 * math.sin(0.25 * t)))
        sp = np.roll(self.speckle, (dy, dx), (0, 1))[:h, :w]
        depth = np.exp(-self.r / (0.9 * h))
        y = 20 + (18 + 14 * sp) * depth * (1 + 0.4 * np.sin(self.r / 9 + 0.3 * t))
        pulse = 1 + 0.25 * math.sin(2 * math.pi * t / 12)
        e = ((self.xx - (self.cx + 10 * math.sin(0.1 * t))) / (0.18 * w * pulse)) ** 2 \
            + ((self.yy - 0.55 * h) / (0.16 * h * pulse)) ** 2
        y = np.where(e < 1, y * 0.15, y)
        y = y + 70 * np.exp(-((np.sqrt(e) - 1) * 6) ** 2)
        inside = (np.abs(self.theta) < 0.62) & (self.r > 0.12 * h) & (self.r < 1.05 * h)
        y = np.where(inside, y, 16)
        return planes(y, np.full(half(y).shape, 128.0), np.full(half(y).shape, 128.0))


class Endoscopy:
    """A textured, reddish tunnel; the camera drifts and moves forward."""

    def __init__(self, w, h, seed):
        rng = np.random.default_rng(seed)
        self.w, self.h = w, h
        self.tex = smooth(rng, (256, 256), 6)
        self.xx, self.yy = np.mgrid[0:h, 0:w][::-1].astype(float)

    def __call__(self, t):
        w, h = self.w, self.h
        cx, cy = w / 2 + 0.06 * w * math.sin(0.2 * t), h / 2 + 0.05 * h * math.cos(0.17 * t)
        dx, dy = self.xx - cx, self.yy - cy
        r = np.hypot(dx, dy) / h
        depth = 1 / (r * 2 + 0.06)
        u = (np.arctan2(dy, dx) / (2 * math.pi) + 0.5) * 256
        v = depth * 24 + 5 * t
        tex = self.tex[v.astype(int) % 256, u.astype(int) % 256]
        shade = np.minimum(1, r * 3) ** 0.7 * np.exp(-r * 0.6)
        y = 24 + 120 * shade * (0.65 + 0.2 * tex)
        u_ = 128 - 28 * shade * (0.8 + 0.1 * tex)
        v_ = 128 + 42 * shade * (0.8 + 0.1 * tex)
        return planes(y, half(u_), half(v_))


class Chart:
    """Colour bars that scroll, a grey ramp, a bouncing box and circle."""

    BARS = [(180, 128, 128), (168, 44, 136), (145, 147, 44), (133, 63, 52),
            (63, 193, 204), (51, 109, 212), (28, 212, 120), (16, 128, 128)]

    def __init__(self, w, h, seed):
        self.w, self.h = w, h
        self.xx, self.yy = np.mgrid[0:h, 0:w][::-1].astype(float)

    def __call__(self, t):
        w, h = self.w, self.h
        y = np.full((h, w), 90.0)
        u = np.full((h, w), 128.0)
        v = np.full((h, w), 128.0)
        shift = int(4 * t)
        bar = ((self.xx.astype(int) + shift) * len(self.BARS) // w) % len(self.BARS)
        top = self.yy < 0.45 * h
        for i, (yy_, uu, vv) in enumerate(self.BARS):
            m = top & (bar == i)
            y[m], u[m], v[m] = yy_, uu, vv
        ramp = (self.yy >= 0.45 * h) & (self.yy < 0.6 * h)
        y = np.where(ramp, 16 + 219 * ((self.xx + 3 * t) % w) / w, y)
        bx = int((w - 0.2 * w) * abs(((t * 0.04) % 2) - 1))
        by = int(0.62 * h + 0.1 * h * math.sin(0.3 * t))
        box = (self.xx >= bx) & (self.xx < bx + 0.2 * w) & (self.yy >= by) & (self.yy < by + 0.2 * h)
        y, u, v = np.where(box, 200, y), np.where(box, 60, u), np.where(box, 200, v)
        cxx, cyy = w * (0.5 + 0.35 * math.sin(0.17 * t)), h * (0.78 + 0.1 * math.cos(0.23 * t))
        disc = np.hypot(self.xx - cxx, self.yy - cyy) < 0.08 * h
        y, u, v = np.where(disc, 120, y), np.where(disc, 200, u), np.where(disc, 80, v)
        return planes(y, half(u), half(v))


class Fade:
    """Blotches that slowly turn into others where they are. Every block is coded again in every
    frame, without motion, so a decoder's rounding errors add up as nowhere else."""

    def __init__(self, w, h, seed):
        rng = np.random.default_rng(seed)
        self.tex = [smooth(rng, (h, w), 4) for _ in range(3)]

    def __call__(self, t):
        a, b, c = self.tex
        x, y = math.cos(0.03 * t), math.sin(0.041 * t)
        return planes(120 + 45 * (a * x + b * y), half(128 + 22 * (b * x + c * y)),
                      half(128 + 22 * (c * x - a * y)))


class Dimming(Endoscopy):
    """The endoscopy tunnel while the light goes down, so that weighted prediction pays off."""

    def __call__(self, t):
        y, u, v = Endoscopy.__call__(self, t)
        k = 1 - 0.8 * t / 35
        return planes(16 + (y - 16.0) * k, 128 + (u - 128.0) * k, 128 + (v - 128.0) * k)


SCENES = {"ultrasound": Ultrasound, "endoscopy": Endoscopy, "chart": Chart, "fade": Fade,
          "dimming": Dimming}


def add_marker(y, u, v, number):
    for b in range(min(16, y.shape[1] // 16)):
        bit = number >> b & 1
        y[:16, b * 16:(b + 1) * 16] = 235 if bit else 16
        u[:8, b * 8:(b + 1) * 8] = 128
        v[:8, b * 8:(b + 1) * 8] = 128


def make_frames(spec, seed):
    """The clip's frames as yuv420p bytes, one entry per frame."""
    w, h = spec["size"]
    scene = SCENES[spec["scene"]](w, h, seed)
    frames = []
    for n in range(spec["frames"]):
        if spec["interlaced"]:
            a, b = scene(n), scene(n + 0.5)  # the second field is half a frame later
            y, u, v = (x.copy() for x in a)
            y[1::2], u[1::2], v[1::2] = b[0][1::2], b[1][1::2], b[2][1::2]
        else:
            y, u, v = (x.copy() for x in scene(n))
        if spec["grey"]:
            u[:], v[:] = 128, 128
        if spec["markers"]:
            add_marker(y, u, v, n)
        frames.append(y.tobytes() + u.tobytes() + v.tobytes())
    return frames


# --- FFmpeg and stream helpers -----------------------------------------------------------------

def ffmpeg(args, data=None, allow_errors=False):
    p = subprocess.run(FFMPEG + args, input=data, capture_output=True)
    # x265 can't tie the thread of its pool to a processor in a container. It does not need to.
    said = [line for line in p.stderr.splitlines() if line and b"unable to set thread affinity" not in line]
    if not allow_errors and (p.returncode or said):
        sys.exit(f"ffmpeg {' '.join(args)}\n{p.stderr.decode()}")
    return p


def encode(spec, frames, out):
    w, h = spec["size"]
    fps = spec["fps"]
    common = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{w}x{h}",
              "-framerate", f"{fps[0]}/{fps[1]}", "-i", "-"]
    if spec["codec"] == "h264":
        x264 = ":".join(f"{k}={v}" for k, v in dict(threads=1, **spec["x264"]).items())
        codec = ["-c:v", "libx264", "-profile:v", spec["profile"], "-level:v", "4.1", "-preset", "medium",
                 "-crf", str(spec["crf"]), "-g", str(spec["g"]), "-bf", str(spec["bf"]),
                 "-x264-params", x264, "-flags:v", "+bitexact", "-pix_fmt", spec["enc_fmt"]]
        if spec["vf"]:
            codec = ["-vf", spec["vf"]] + codec
        if spec["full_range"]:  # tells FFmpeg the input already is full range: it only flags, not rescales
            common = common[:-2] + ["-color_range", "pc"] + common[-2:]
        container = ["-f", {"mp4": "mp4", "ts": "mpegts", "bare": "h264"}[spec["container"]]]
    elif spec["codec"] == "hevc" and spec["x265"] is not None:
        x265 = {"frame-threads": 1, "pools": "none", "wpp": 0, "info": 0, "log-level": "error", **spec["x265"]}
        codec = ["-c:v", "libx265", "-profile:v", spec["profile"], "-preset", "medium", "-crf", str(spec["crf"]),
                 "-g", str(spec["g"]), "-bf", str(spec["bf"]), "-flags:v", "+bitexact",
                 "-x265-params", ":".join(f"{k}={v}" for k, v in x265.items()), "-pix_fmt", spec["enc_fmt"]]
        if spec["vf"]:
            codec = ["-vf", spec["vf"]] + codec
        if spec["full_range"]:
            common = common[:-2] + ["-color_range", "pc"] + common[-2:]
        container = ["-f", "hevc"]
    elif spec["codec"] == "hevc":
        codec = ["-c:v", "libx265", "-preset", "medium", "-crf", "20", "-g", "5", "-bf", "2",
                 "-x265-params", "frame-threads=1:pools=none:no-wpp=1:no-info=1:log-level=error",
                 "-flags:v", "+bitexact", "-tag:v", "hvc1", "-pix_fmt", "yuv420p"]
        container = ["-f", "mp4"]
    else:
        flags = "+bitexact" + ("+cgop" if spec.get("closed") else "")
        flags += "+ildct+ilme" if spec["interlaced"] else ""
        codec = ["-c:v", "mpeg2video", "-qscale:v", str(spec["quality"]), "-g", str(spec["gop"]),
                 "-bf", "0" if spec["gop"] == 1 else str(spec["b_frames"]), "-sc_threshold", "1000000000", "-flags:v", flags,
                 "-profile:v", "4", "-level:v", str(spec["level"]), "-pix_fmt", "yuv420p"]
        if spec["interlaced"]:
            codec += ["-top", "1", "-alternate_scan", "1"]
        container = ["-f", "mpeg2video"]
    ffmpeg(common + codec + container + [str(out)], b"".join(frames))


def split_planes(frame, w, h):
    """The (Y, Cb, Cr) arrays of a yuv420p frame."""
    cw, ch = (w + 1) // 2, (h + 1) // 2
    y, u, v = np.split(np.frombuffer(frame, "u1"), [w * h, w * h + cw * ch])
    return y.reshape(h, w), u.reshape(ch, cw), v.reshape(ch, cw)


def write_fields(spec, frames, seed):
    """The clip coded by mpeg2_writer, once FFmpeg has decoded it to the pictures the writer meant."""
    w, h = spec["size"]
    data, meant = mpeg2_writer.write([split_planes(f, w, h) for f in frames], spec["plan"], w, h, seed,
                                     **spec["writer"])
    decoded, _ = decode(data, w, h, "yuv420p")  # exits if FFmpeg complains
    assert len(decoded) == len(meant), len(decoded)
    worst = max(int(np.abs(a.astype(int) - b).max())
                for got, want in zip(decoded, meant) for a, b in zip(split_planes(got, w, h), want))
    print(f"  FFmpeg differs from the writer's pictures by at most {worst}")
    assert worst <= 4, "FFmpeg decodes other pictures than the writer meant"  # IDCT rounding only
    return data


def remux(src, container, out, fps):
    ffmpeg(["-fflags", "+genpts", "-f", "mpegvideo", "-framerate", f"{fps[0]}/{fps[1]}", "-i", str(src), "-c", "copy",
            "-f", FFMPEG_CONTAINER[container], str(out)])


def frame_size(w, h, pix_fmt):
    """Bytes of one decoded frame in rawvideo."""
    cw, ch = (w + 1) // 2, (h + 1) // 2
    return {"gray": w * h, "yuv420p": w * h + 2 * cw * ch, "yuvj420p": w * h + 2 * cw * ch,
            "yuv420p10le": 2 * (w * h + 2 * cw * ch), "yuv422p10le": 2 * (w * h + 2 * cw * h)}[pix_fmt]


def decode(data, w, h, pix_fmt="gray", allow_errors=False):
    """(frames as bytes, ffmpeg stderr) for a stream decoded by FFmpeg."""
    with tempfile.NamedTemporaryFile() as f:  # a file, not a pipe: MP4 needs to seek
        f.write(data)
        f.flush()
        p = ffmpeg(["-i", f.name, "-f", "rawvideo", "-pix_fmt", pix_fmt, "-"],
                   allow_errors=allow_errors)
    size = frame_size(w, h, pix_fmt)
    return [p.stdout[i:i + size] for i in range(0, len(p.stdout) - size + 1, size)], p.stderr


def native_format(spec):
    """The pixel format FFmpeg decodes the clip to without converting a sample."""
    if spec["chroma"] == "400":
        return "gray"
    if spec["chroma"] == "422":
        return "yuv422p10le"
    if spec["bit_depth"] == 10:
        return "yuv420p10le"
    return "yuvj420p" if spec["full_range"] else "yuv420p"


def frame_hashes(data, spec):
    """decoded_sha256 of an H.264 stream as FFmpeg decodes it; see the module docstring."""
    frames, _ = decode(data, *spec["size"], native_format(spec))
    return [hashlib.sha256(f).hexdigest() for f in frames]


def read_marker(frame, w):
    """Frame number from the marker blocks, or an error if a block is not clearly black or white."""
    y = np.frombuffer(frame, "u1")[: w * 16].reshape(16, w)
    number = 0
    for b in range(min(16, w // 16)):
        block = y[:, b * 16:(b + 1) * 16]
        inner = block[4:12, 4:12].astype(int)  # away from the edges, which lossy coding smears
        mean, spread = inner.mean(), inner.max() - inner.min()
        if 40 < mean < 210 or spread > 40:
            raise ValueError(f"marker block {b} is unclear (mean {mean:.0f}, spread {spread})")
        if mean >= 126:
            number |= 1 << b
        # both fields (rows 0 and 1) must read the same
        if (block[0].mean() >= 126) != (block[1].mean() >= 126):
            raise ValueError(f"marker block {b} differs between fields")
    return number


def start_codes(data):
    """[(offset, code)] of every 00 00 01 xx."""
    out, pos = [], data.find(b"\0\0\1")
    while pos >= 0 and pos + 3 < len(data):
        out.append((pos, data[pos + 3]))
        pos = data.find(b"\0\0\1", pos + 3)
    return out


def pictures(data):
    """Coded pictures in decode order: dicts of offset, end, gop (index), tr, type, slices."""
    codes = start_codes(data)
    pics, gop = [], -1
    for i, (pos, code) in enumerate(codes):
        if code == 0xB8:
            gop += 1
        elif code == 0x00 and pos + 6 <= len(data):
            end = codes[i + 1][0] if i + 1 < len(codes) else len(data)
            j = i + 1
            nslices = 0
            while j < len(codes) and (codes[j][1] == 0xB5 or 1 <= codes[j][1] <= 0xAF):
                nslices += 1 <= codes[j][1] <= 0xAF
                j += 1
            end = codes[j][0] if j < len(codes) else len(data)
            tr = data[pos + 4] << 2 | data[pos + 5] >> 6
            pics.append(dict(offset=pos, end=end, gop=gop, tr=tr,
                             type=data[pos + 5] >> 3 & 7, slices=nslices))
    return pics


def gop_flags(data):
    """closed_gop bit of every GOP header."""
    return [bool(data[p + 7] >> 6 & 1) for p, c in start_codes(data) if c == 0xB8 and p + 8 <= len(data)]


def display_numbers(pics):
    """Display (frame) number of each picture: pictures in earlier GOPs plus temporal reference."""
    return [sum(q["gop"] < p["gop"] for q in pics) + p["tr"] for p in pics]


# --- damaged copies ----------------------------------------------------------------------------

def truncate(data, fraction):
    """(bytes, frames present, damaged output positions, marker numbers FFmpeg may output)."""
    cut = data[: int(len(data) * fraction)]
    pics = pictures(cut)
    numbers = display_numbers(pics)
    order = sorted(range(len(pics)), key=lambda i: numbers[i])
    position = {pic: rank for rank, pic in enumerate(order)}
    # the last picture lost its tail; a picture without a single slice has no data at all
    damaged = {position[len(pics) - 1]} | {position[i] for i, p in enumerate(pics) if not p["slices"]}
    return cut, len(pics), sorted(damaged), sorted(numbers)


def flip(data, count, spec, rng):
    """(bytes, damaged display index): `count` bytes changed inside one B picture's slice data,
    chosen so FFmpeg reports a syntax error and only that frame changes."""
    pics = pictures(data)
    numbers = display_numbers(pics)
    codes = start_codes(data)
    width, height = spec["size"]
    clean, _ = decode(data, width, height, "yuv420p")
    b_pics = [i for i, p in enumerate(pics) if p["type"] == 3 and p["gop"] == 1]
    for attempt in range(200):
        pic = pics[b_pics[attempt % len(b_pics)]]
        lo, hi = pic["offset"] + 400, pic["end"] - 8  # past the picture header and the first slices
        positions = sorted(int(x) for x in rng.choice(np.arange(lo, hi), count, replace=False))
        bad = bytearray(data)
        for p in positions:
            bad[p] ^= int(rng.integers(1, 256))
        bad = bytes(bad)
        if start_codes(bad) != codes:
            continue
        frames, err = decode(bad, width, height, "yuv420p", allow_errors=True)
        if not err or len(frames) != len(clean):
            continue
        changed = [i for i, (a, b) in enumerate(zip(clean, frames)) if a != b]
        index = numbers[b_pics[attempt % len(b_pics)]]
        if changed == [index]:
            print(f"  flipped bytes {positions} in B picture {index}: {err.decode().splitlines()[0]}")
            return bad, index
    sys.exit("no 3-byte change gave a single damaged B frame")


# --- H.264: what a stream holds, and what damage does to it -----------------------------------------

def check_h264(spec, data):
    """Fails unless the stream holds what the row's `expect` says; prints a line about its structure."""
    want = spec["expect"]
    pictures, spses, ppses = h264_structure.parse(data)
    pics = h264_structure.analyse(data)
    sps, pps = next(iter(spses.values())), next(iter(ppses.values()))
    idrs = [p for p in pics if p.idr]
    height = sps["height_map_units"] * 16 * (1 if sps["frame_mbs_only"] else 2)
    found = dict(
        cabac=pps["cabac"], transform_8x8=pps["transform_8x8"], profile=sps["profile"], idr=len(idrs),
        all_idr=len(idrs) == len(pics), other_i=sum(p.kind == "I" and not p.idr for p in pics),
        any_b=any(p.kind == "B" for p in pics), b_reference=any(p.kind == "B" and p.ref for p in pics),
        recovery_points=h264_structure.recovery_points(data),
        slices=min(len(p.slices) for p in pics) if len({len(p.slices) for p in pics}) == 1 else None,
        weighted_p=bool(pps["weighted_pred"]) and any(h["weights"] for p in pics for _, h in p.slices if h["kind"] == "P"),
        weighted_b=pps["weighted_bipred"] != 0 and any(p.kind == "B" for p in pics),
        mbaff=sps["mbaff"], chroma_format=sps["chroma_format"], bit_depth=sps["bit_depth"],
        coded_height=height, cropped=any(sps["crop"]), full_range=sps["full_range"],
        colour=sps.get("colour"),
        open_gop=any(p.kind == "I" and not p.idr and any(
            q.index > p.index and q.display < p.display and any(r < p.index for r in q.refs) for q in pics)
            for p in pics))
    for key, value in want.items():
        if key == "recovery_points":
            ok = found[key] >= value
        else:
            ok = found[key] == value
        assert ok, f"{spec['name']}: {key} is {found[key]}, expected {value}"
    kinds = "".join(p.kind.lower() if not p.ref else p.kind for p in sorted(pics, key=lambda p: p.display))
    print(f"  {len(pics)} pictures, {len(idrs)} IDR, display order {kinds}")
    return pics


def check_hevc(spec, data):
    """check_h264 for HEVC."""
    pics = hevc_structure.analyse(data)
    _, spses, _ = hevc_structure.parse(data)
    sps = next(iter(spses.values()))
    found = dict(
        profile=sps["profile"], bit_depth=sps["bit_depth"], idr=sum(p.idr for p in pics),
        cra=sum(p.type == hevc_structure.CRA for p in pics),
        other_i=sum(p.kind == "I" and p.type < 16 for p in pics),
        any_b=any(p.kind == "B" for p in pics), b_reference=any(p.kind == "B" and p.ref for p in pics),
        leading=any(p.type in hevc_structure.RASL for p in pics),
        slices=min(len(p.slices) for p in pics) if len({len(p.slices) for p in pics}) == 1 else None,
        coded_height=sps["coded_size"][1], cropped=any(sps["crop"]), full_range=sps["full_range"],
        colour=sps["colour"])
    for key, value in spec["expect"].items():
        assert found[key] == value, f"{spec['name']}: {key} is {found[key]}, expected {value}"
    kinds = "".join(p.kind.lower() if not p.ref else p.kind for p in sorted(pics, key=lambda p: p.display))
    print(f"  {len(pics)} pictures, {found['idr']} IDR, {found['cra']} CRA, display order {kinds}")


def damaged_copy(spec, base, row, rng):
    """(stream, pictures present, damaged output positions, decoded_sha256) of a damaged copy of a
    clean H.264 or HEVC clip.

    The pictures hurt directly (cut, changed or lost) are known from how the copy is made; every
    picture whose reference lists hold a damaged one is damaged too, by the codec's structure module. FFmpeg then
    decodes the copy, as a check only: it must give exactly the clean frames wherever we say a frame
    is sound. Frames we call damaged that FFmpeg gets right are listed, for the report."""
    structure = STRUCTURES[spec["codec"]]
    clean = base["data"]
    pics = structure.analyse(clean)
    width, height = spec["size"]
    fmt = native_format(spec)
    clean_frames, _ = decode(clean, width, height, fmt)
    by_display = sorted(pics, key=lambda p: p.display)
    assert len(clean_frames) == len(pics)
    present = list(range(len(pics)))      # clean pictures that are in the copy
    hurt = set()                           # clean pictures cut, changed or lost
    plain_b = [p for p in pics if p.kind == "B" and not p.ref and p.period == 1]

    if "truncate" in row:
        data = clean[: int(len(clean) * row["truncate"])]
        got, _, _ = structure.parse(data)
        present = list(range(len(got)))
        last = got[-1]
        cut_nal = last.slices[-1][0]
        assert cut_nal.end == len(data) and len(data) - cut_nal.start > 40, "cut too near a NAL header"
        whole = pics[len(got) - 1]
        assert len(last.slices) < len(whole.slices) or cut_nal.end < whole.slices[-1][0].end
        hurt = {len(got) - 1}
        print(f"  cut at byte {len(data)}, inside picture {len(got) - 1} of {len(pics)}")
    elif "flip" in row:
        count = row["flip"]
        clean_codes = structure.nal_units(clean)
        for attempt in range(200):
            pic = plain_b[attempt % len(plain_b)]
            if len(pic.slices) != 1:
                continue
            nal = pic.slices[0][0]
            lo, hi = nal.start + 60, nal.end - 8
            positions = sorted(int(x) for x in rng.choice(np.arange(lo, hi), count, replace=False))
            bad = bytearray(clean)
            for q in positions:
                bad[q] ^= int(rng.integers(1, 256))
            bad = bytes(bad)
            if [(n.begin, n.type) for n in structure.nal_units(bad)] != [(n.begin, n.type) for n in clean_codes]:
                continue
            frames, err = decode(bad, width, height, fmt, allow_errors=True)
            if not err or len(frames) != len(clean_frames):
                continue
            changed = [k for k, (a, b) in enumerate(zip(clean_frames, frames)) if a != b]
            if changed == [pic.display]:
                print(f"  flipped bytes {positions} in B picture {pic.display}: {err.decode().splitlines()[0]}")
                data, hurt = bad, {pic.index}
                break
        else:
            sys.exit("no 3-byte change gave a single damaged B frame")
    elif "lose_slice" in row:
        pic = next(p for p in plain_b[1:] if len(p.slices) > 1)
        nal = pic.slices[1][0]  # the second slice: the picture still starts where it did
        data = clean[:nal.begin] + clean[nal.end:]
        hurt = {pic.index}
        print(f"  slice 1 of picture {pic.display} (B, decode index {pic.index}) removed")
    else:  # lose_reference: one P picture, whole
        pic = [p for p in pics if p.kind == "P" and p.ref and p.period == 1][1]
        first, last = pic.slices[0][0], pic.slices[-1][0]
        data = clean[:first.begin] + clean[last.end:]
        present = [i for i in present if i != pic.index]
        hurt = {pic.index}
        print(f"  P picture {pic.display} (decode index {pic.index}) removed")

    bad = h264_structure.damaged_after(pics, hurt)
    order = sorted(present, key=lambda i: pics[i].display)
    damaged = [k for k, i in enumerate(order) if i in bad]
    hashes = [None if i in bad else hashlib.sha256(clean_frames[pics[i].display]).hexdigest() for i in order]

    # FFmpeg as a check only
    frames, err = decode(data, width, height, fmt, allow_errors=True)
    print(f"  {len(order)} frames, damaged {damaged}; FFmpeg outputs {len(frames)}"
          f"{' and complains' if err else ' without complaint'}")
    assert len(frames) == len(order), "FFmpeg outputs another number of frames; the positions do not line up"
    differing = []
    for k, i in enumerate(order):
        same = frames[k] == clean_frames[pics[i].display]
        if not same:
            differing.append(k)
        assert same or k in damaged, f"FFmpeg changed frame {k}, which we call sound"
    quiet = [k for k in damaged if k not in differing]
    print(f"  FFmpeg's frames differ from the clean ones at {differing}"
          f"{'; listed but equal in FFmpeg: ' + str(quiet) if quiet else ''}")
    return data, len(order), damaged, hashes


# --- DICOM ------------------------------------------------------------------------------------

def uid(*parts):
    """A deterministic 2.25 UID."""
    digest = hashlib.sha256("/".join(("dcmnorm-video-clips",) + parts).encode()).digest()
    return "2.25." + str(int.from_bytes(digest[:16], "big"))


def wrap(spec, stream, frames, path):
    meta = FileMetaDataset()
    meta.TransferSyntaxUID = spec["ts"]
    meta.MediaStorageSOPClassUID = VIDEO_PHOTOGRAPHIC
    meta.MediaStorageSOPInstanceUID = uid(spec["name"], "instance")
    ds = FileDataset(None, {}, file_meta=meta, preamble=b"\0" * 128)
    ds.is_little_endian, ds.is_implicit_VR = True, False
    ds.SOPClassUID = VIDEO_PHOTOGRAPHIC
    ds.SOPInstanceUID = meta.MediaStorageSOPInstanceUID
    ds.StudyInstanceUID = uid("study")
    ds.SeriesInstanceUID = uid(spec["name"], "series")
    ds.PatientName = "SYNTHETIC^VIDEO"
    ds.PatientID = "SYNTHETIC"
    ds.PatientBirthDate = ""
    ds.PatientSex = ""
    ds.StudyDate = ds.ContentDate = "20260101"
    ds.StudyTime = ds.ContentTime = "000000"
    ds.ReferringPhysicianName = ""
    ds.AccessionNumber = ""
    ds.StudyID = "1"
    ds.Modality = "XC"
    ds.SeriesNumber = 1
    ds.InstanceNumber = 1
    ds.Manufacturer = "dcmnorm test clips"
    ds.ImageType = ["ORIGINAL", "PRIMARY"]
    ds.FrameIncrementPointer = 0x00181063  # Frame Time
    fps = spec["fps"][0] / spec["fps"][1]
    ds.FrameTime = f"{1000 / fps:.6g}"
    ds.CineRate = round(fps)
    ds.RecommendedDisplayFrameRate = round(fps)
    ds.NumberOfFrames = frames
    ds.Rows, ds.Columns = spec["size"][1], spec["size"][0]
    if spec["grey"]:
        ds.SamplesPerPixel = 1
        ds.PhotometricInterpretation = "MONOCHROME2"
    else:
        ds.SamplesPerPixel = 3
        ds.PhotometricInterpretation = "YBR_PARTIAL_420"
        ds.PlanarConfiguration = 0
    ds.BitsAllocated = ds.BitsStored = 8
    ds.HighBit = 7
    if spec["ts"] == HEVC_MAIN10:  # PS3.5 8.2.11
        ds.BitsAllocated, ds.BitsStored, ds.HighBit = 16, 10, 9
    ds.PixelRepresentation = 0
    ds.LossyImageCompression = "01"
    ds.LossyImageCompressionMethod = {"mpeg2": "ISO_13818_2", "h264": "ISO_14496_10",
                                      "hevc": "ISO_23008_2"}[spec["codec"]]
    # the whole stream in one fragment, empty Basic Offset Table (PS3.5 A.4)
    ds.PixelData = encapsulate([stream], has_bot=False)
    ds["PixelData"].VR = "OB"
    ds["PixelData"].is_undefined_length = True
    ds.save_as(path, write_like_original=False)


# --- main -------------------------------------------------------------------------------------

def verify(spec, stream, damaged=None):
    """Decode with FFmpeg and read every marker, except those of `damaged` frames (None: none).
    Damaged streams may make FFmpeg complain."""
    w, h = spec["size"]
    frames, _ = decode(stream, w, h, allow_errors=damaged is not None)
    damaged = damaged or ()
    numbers = []
    for i, f in enumerate(frames):
        if i in damaged:
            numbers.append(None)
        elif not spec["markers"]:
            numbers.append(i)
        else:
            try:
                numbers.append(read_marker(f, w))
            except ValueError as e:
                sys.exit(f"{spec['name']}: frame {i}: {e}")
    return frames, numbers


def main():
    sizes = {}
    manifest = []
    streams = {}  # name -> (spec, bytes)
    # the hashes of scripts/video-reference.py stay with a clip for as long as its bytes do
    before = {}
    if (HERE / "manifest.json").exists():
        for entry in json.loads((HERE / "manifest.json").read_text()):
            if (HERE / entry["file"]).is_file():
                before[entry["file"]] = ((HERE / entry["file"]).read_bytes(), entry["decoded_sha256"])

    def hashes(out, data):
        old, kept = before.get(str(out.relative_to(HERE)), (None, None))
        return kept if old == data else None

    for index, row in enumerate(CLIPS):
        spec = dict(DEFAULTS, **{k: v for k, v in row.items() if k != "copy_of"})
        base = streams[row["copy_of"]][0] if "copy_of" in row else None
        if base:
            spec = dict(base, **{k: v for k, v in row.items() if k != "copy_of"})
        folder = HERE / spec["codec"]
        folder.mkdir(exist_ok=True)
        container = spec["container"]
        ext = EXT[container][spec["codec"]] if container == "bare" else EXT[container]
        out = folder / f"{spec['name']}.{ext}"
        damaged = []
        frame_count = spec["frames"]
        sha = None  # H.264 and HEVC: FFmpeg's hashes, below
        print(spec["name"])

        if base is None:
            spec["seed"] = 1000 + index
            frames = make_frames(spec, spec["seed"])
            if "plan" in spec:
                out.write_bytes(write_fields(spec, frames, 1000 + index))
            else:
                encode(spec, frames, out)
            data = out.read_bytes()
            if spec["codec"] == "mpeg2" and "plan" not in spec:
                flags = gop_flags(data)
                if spec.get("gop", 1) > 1:
                    # the first GOP is always closed
                    assert all(f == spec["closed"] for f in flags[1:]), flags
                    if not spec["closed"] and spec["frames"] > spec["gop"]:  # open: B pictures after a later I precede it in display
                        pics = pictures(data)
                        assert any(p["type"] == 3 and p["gop"] == 1 and p["tr"] == 0 for p in pics)
            decoded, numbers = verify(spec, data)
            assert numbers == list(range(spec["frames"])), numbers
            if spec["codec"] in STRUCTURES:
                if spec["expect"]:
                    {"h264": check_h264, "hevc": check_hevc}[spec["codec"]](spec, data)
                sha = frame_hashes(data, spec)
                assert len(sha) == spec["frames"]
                if spec["full_range"]:  # frame 1 has marker block 0 white (235): not rescaled to 255
                    frames, _ = decode(data, *spec["size"], native_format(spec))
                    row8 = np.frombuffer(frames[1], "u1")[8 * spec["size"][0]:][4:12]
                    assert abs(row8.mean() - 235) < 10, row8
            if spec["interlaced"] and spec["codec"] == "mpeg2":
                assert subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",
                                       "stream=field_order", "-of", "csv=p=0", str(out)],
                                      capture_output=True).stdout.strip() != b"progressive"
        else:
            source = base["data"]
            if "container" in row:
                if spec["codec"] == "h264":
                    # FFmpeg can't timestamp a raw H.264 stream with open GOPs, so the same frames
                    # are encoded again (same x264 settings, same pictures) straight into the container
                    encode(spec, make_frames(spec, spec["seed"]), out)
                else:
                    remux(folder / f"{base['name']}.{EXT['bare'][base['codec']]}", container, out, spec["fps"])
                data = out.read_bytes()
                same, _ = decode(data, *spec["size"])
                ref, _ = decode(source, *spec["size"])
                assert same == ref, f"{spec['name']} decodes differently from {base['name']}"
                if spec["codec"] == "h264":
                    sha = frame_hashes(data, spec)
                    assert sha == frame_hashes(source, spec), f"{spec['name']} decodes differently from {base['name']}"
            elif spec["codec"] in STRUCTURES:
                data, frame_count, damaged, sha = damaged_copy(spec, base, row, np.random.default_rng(7))
                out.write_bytes(data)
            elif "truncate" in row:
                data, frame_count, damaged, present = truncate(source, row["truncate"])
                out.write_bytes(data)
                decoded, numbers = verify(spec, data, damaged=set(range(len(present))))
                # frames FFmpeg outputs must be ones whose picture header is present
                assert all(n is None for n in numbers)
                got = [read_marker(f, spec["size"][0]) for f in decoded[:-1]]
                assert got == present[: len(got)], (got, present)
                print(f"  {frame_count} picture headers present; FFmpeg outputs {len(decoded)} frames")
            else:
                data, index_flipped = flip(source, row["flip"], base, np.random.default_rng(7))
                out.write_bytes(data)
                damaged = [index_flipped]
                decoded, numbers = verify(spec, data, damaged={index_flipped})
                assert [n for i, n in enumerate(numbers) if i != index_flipped] == \
                    [i for i in range(spec["frames"]) if i != index_flipped]
            if "container" not in row:
                out.write_bytes(data)
        spec["data"] = data
        streams[spec["name"]] = (spec, data)
        dcm = folder / f"{spec['name']}.dcm"
        wrap(spec, data, frame_count, dcm)
        manifest.append(dict(
            file=str(out.relative_to(HERE)), codec=spec["codec"], container=container,
            transfer_syntax=spec["ts"], dicom=str(dcm.relative_to(HERE)),
            width=spec["size"][0], height=spec["size"][1], frames=frame_count,
            fps=list(spec["fps"]), interlaced=spec["interlaced"], grey=spec["grey"],
            bit_depth=spec["bit_depth"], chroma=spec["chroma"], markers=spec["markers"],
            damaged_frames=damaged, kind="synthetic",
            decoded_sha256=sha if spec["codec"] in STRUCTURES else hashes(out, data)))
        print(f"  {out.name}: {len(data)} bytes")

    for row in REAL:
        spec = dict(DEFAULTS, **row, grey=False)
        out = HERE / "mpeg2" / f"{spec['name']}.m2v"
        data = out.read_bytes()
        frames, _ = decode(data, *spec["size"])
        assert len(frames) == spec["frames"], len(frames)
        dcm = out.with_suffix(".dcm")
        wrap(spec, data, spec["frames"], dcm)
        manifest.append(dict(
            file=str(out.relative_to(HERE)), codec="mpeg2", container="bare",
            transfer_syntax=spec["ts"], dicom=str(dcm.relative_to(HERE)),
            width=spec["size"][0], height=spec["size"][1], frames=spec["frames"],
            fps=list(spec["fps"]), interlaced=False, grey=False, bit_depth=8, chroma="420",
            markers=False, damaged_frames=[], kind="real", decoded_sha256=hashes(out, data)))
        print(f"{out.name}: {len(data)} bytes")

    manifest_path = HERE / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
