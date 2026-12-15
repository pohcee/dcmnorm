"""Regenerates the video test clips and manifest.json in this directory (no patient data).

The clips are what every native decoder and encoder in dcmnorm-video is tested against, so they
are committed. Run through Docker (FFmpeg lives only in the image, and is a test reference only):

    test/files/video/make.sh

Everything is table-driven (CLIPS below): stage 2 and 4 add H.264 and HEVC rows. Frames come
from numpy with fixed seeds and are encoded by FFmpeg with one thread and `-bitexact`, so the
same image gives the same bytes. Rows with a `plan` hold what FFmpeg cannot encode (field pictures,
16x8 motion compensation, dual prime); mpeg2_writer.py codes those.

Every synthetic frame carries its number in the top 16 rows: 16 blocks of 16x16 luma pixels from
the left, block b white (235) if bit b of the frame number is set, else black (16). Chroma is
neutral there, and rows are identical in both fields of interlaced clips. The script decodes every
clip with FFmpeg and reads the markers back, so a clip whose markers do not survive lossy
encoding is never written (a row with `markers=False` has none). Clips narrower than 256 pixels only have width // 16 blocks.

Real clips (`real` in the table) are made once by hand, see SOURCES.md, and only wrapped here.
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

import mpeg2_writer

HERE = Path(__file__).resolve().parent

MPEG2_MPML = "1.2.840.10008.1.2.4.100"
MPEG2_MPHL = "1.2.840.10008.1.2.4.101"
H264_HP41 = "1.2.840.10008.1.2.4.102"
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

# name, codec, container, transfer syntax, size, frames, scene, options. `stream` (below) names
# the clip a container, truncated or flipped copy is made from.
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
]
# Real clips, cut and encoded once by the command in SOURCES.md; only wrapped here.
REAL = [
    dict(name="real_us_phantom", size=(640, 308), frames=60, fps=(30, 1), gop=12),
]
DEFAULTS = dict(codec="mpeg2", container="bare", size=(352, 288), frames=36, fps=(25, 1),
                interlaced=False, grey=False, markers=True, ts=MPEG2_MPML, level=8, quality=5,
                b_frames=2)
EXT = {"bare": {"mpeg2": "m2v", "h264": "h264"}, "ts": "ts", "ps": "mpg", "mp4": "mp4"}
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


SCENES = {"ultrasound": Ultrasound, "endoscopy": Endoscopy, "chart": Chart, "fade": Fade}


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
    if not allow_errors and (p.returncode or p.stderr):
        sys.exit(f"ffmpeg {' '.join(args)}\n{p.stderr.decode()}")
    return p


def encode(spec, frames, out):
    w, h = spec["size"]
    fps = spec["fps"]
    common = ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{w}x{h}",
              "-framerate", f"{fps[0]}/{fps[1]}", "-i", "-"]
    if spec["codec"] == "h264":
        codec = ["-c:v", "libx264", "-profile:v", "high", "-level:v", "4.1", "-preset", "medium",
                 "-crf", "16", "-g", "5", "-bf", "2", "-x264-params", "threads=1",
                 "-flags:v", "+bitexact", "-pix_fmt", "yuv420p"]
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


def decode(data, w, h, pix_fmt="gray", allow_errors=False):
    """(frames as bytes, ffmpeg stderr) for a stream decoded by FFmpeg."""
    with tempfile.NamedTemporaryFile() as f:  # a file, not a pipe: MP4 needs to seek
        f.write(data)
        f.flush()
        p = ffmpeg(["-i", f.name, "-f", "rawvideo", "-pix_fmt", pix_fmt, "-"],
                   allow_errors=allow_errors)
    size = w * h if pix_fmt == "gray" else w * h + 2 * ((w + 1) // 2) * ((h + 1) // 2)
    return [p.stdout[i:i + size] for i in range(0, len(p.stdout) - size + 1, size)], p.stderr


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


# --- DICOM ------------------------------------------------------------------------------------

def uid(*parts):
    """A deterministic 2.25 UID."""
    digest = hashlib.sha256("/".join(("dcmnorm-video-clips",) + parts).encode()).digest()
    return "2.25." + str(int.from_bytes(digest[:16], "big"))


def wrap(spec, stream, frames, path):
    h264 = spec["codec"] == "h264"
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
    ds.PixelRepresentation = 0
    ds.LossyImageCompression = "01"
    ds.LossyImageCompressionMethod = "ISO_14496_10" if h264 else "ISO_13818_2"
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
        print(spec["name"])

        if base is None:
            frames = make_frames(spec, 1000 + index)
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
            if spec["interlaced"]:
                assert subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries",
                                       "stream=field_order", "-of", "csv=p=0", str(out)],
                                      capture_output=True).stdout.strip() != b"progressive"
        else:
            source = base["data"]
            if "container" in row:
                remux(folder / f"{base['name']}.{EXT['bare'][base['codec']]}", container, out, spec["fps"])
                data = out.read_bytes()
                same, _ = decode(data, *spec["size"])
                ref, _ = decode(source, *spec["size"])
                assert same == ref, f"{spec['name']} decodes differently from {base['name']}"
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
            fps=list(spec["fps"]), interlaced=spec["interlaced"], grey=spec["grey"], markers=spec["markers"],
            damaged_frames=damaged, kind="synthetic", decoded_sha256=hashes(out, data)))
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
            fps=list(spec["fps"]), interlaced=False, grey=False, markers=False,
            damaged_frames=[], kind="real", decoded_sha256=hashes(out, data)))
        print(f"{out.name}: {len(data)} bytes")

    manifest_path = HERE / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")


if __name__ == "__main__":
    main()
