"""Checks the committed video test clips against manifest.json and the rules below.

    test/files/video/make.sh check       (pydicom is in the image)
    python3 test/files/video/check_clips.py   (if pydicom 2.4+ is installed)

Fails unless every manifest file exists, every DICOM opens with matching Rows, Columns,
NumberOfFrames and TransferSyntaxUID, PhotometricInterpretation (MONOCHROME2 if grey, else
YBR_PARTIAL_420) and PlanarConfiguration (0, only with three samples) are right, PixelData is one
fragment holding the stream, every `real` clip is credited in SOURCES.md, a clip's damaged frames are
sorted, in range and fewer than its frames, a list of hashes is as long as the clip has frames, and
the directory takes at most 12 MB: branches that are written side by side may add 2 MB each to the
8 MB that were the bound after the H.264 stage (15 MB is the final one).
"""

import json
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIMIT = 12 * 1024 * 1024
FIELDS = [
    "file", "codec", "container", "transfer_syntax", "dicom", "width", "height", "frames", "fps",
    "interlaced", "grey", "bit_depth", "chroma", "markers", "damaged_frames", "kind", "decoded_sha256",
]


def fragments(pixel_data):
    """Splits encapsulated PixelData into (offset table, [fragments]); PS3.5 A.4."""
    items, pos = [], 0
    while pos < len(pixel_data):
        tag, length = struct.unpack_from("<4sI", pixel_data, pos)
        pos += 8
        if tag == b"\xfe\xff\xdd\xe0":
            assert pos == len(pixel_data), "data after the sequence delimiter"
            return items[0], items[1:]
        assert tag == b"\xfe\xff\x00\xe0", f"unexpected tag {tag.hex()}"
        assert length % 2 == 0 and pos + length <= len(pixel_data), "bad item length"
        items.append(pixel_data[pos : pos + length])
        pos += length
    return items[0], items[1:]  # pydicom drops the delimiter


def main():
    errors = []

    def fail(message):
        errors.append(message)

    manifest_path = HERE / "manifest.json"
    if not manifest_path.exists():
        print("FAIL: manifest.json is missing; run test/files/video/make.sh")
        return 1
    manifest = json.loads(manifest_path.read_text())

    import pydicom  # after the manifest check, so a missing manifest is reported first

    sources = (HERE / "SOURCES.md").read_text() if (HERE / "SOURCES.md").exists() else ""
    seen = set()
    for entry in manifest:
        name = entry.get("file", "?")
        if sorted(entry) != sorted(FIELDS):
            fail(f"{name}: fields differ from the schema: {sorted(set(entry) ^ set(FIELDS))}")
            continue
        if name in seen:
            fail(f"{name}: listed twice")
        seen.add(name)
        stream = HERE / name
        if not stream.is_file():
            fail(f"{name}: missing")
            continue
        if entry["kind"] == "real" and name not in sources:
            fail(f"{name}: real clip is not recorded in SOURCES.md")
        if entry["kind"] not in ("synthetic", "real"):
            fail(f"{name}: kind {entry['kind']}")
        if entry["chroma"] not in ("400", "420", "422") or entry["bit_depth"] not in (8, 10):
            fail(f"{name}: chroma {entry['chroma']}, bit depth {entry['bit_depth']}")
        damaged = entry["damaged_frames"]
        if damaged != sorted(set(damaged)) or any(not 0 <= i < entry["frames"] for i in damaged):
            fail(f"{name}: damaged_frames {damaged} are not sorted, distinct and in range")
        if len(damaged) >= entry["frames"]:
            fail(f"{name}: {len(damaged)} damaged of {entry['frames']} frames")
        hashes = entry["decoded_sha256"]
        if hashes is not None and len(hashes) != entry["frames"]:
            fail(f"{name}: {len(hashes)} hashes for {entry['frames']} frames")
        if hashes is not None and [i for i, h in enumerate(hashes) if h is None] not in (
                [], damaged):
            fail(f"{name}: hashes are null at other frames than the damaged ones")
        path = HERE / entry["dicom"]
        if not path.is_file():
            fail(f"{entry['dicom']}: missing")
            continue
        ds = pydicom.dcmread(path)
        label = entry["dicom"]
        for attr, want in [
            ("Rows", entry["height"]), ("Columns", entry["width"]),
            ("NumberOfFrames", entry["frames"]), ("TransferSyntaxUID", entry["transfer_syntax"]),
        ]:
            got = ds.file_meta.TransferSyntaxUID if attr == "TransferSyntaxUID" else getattr(ds, attr)
            if str(got) != str(want):
                fail(f"{label}: {attr} {got} != {want}")
        if ds.SamplesPerPixel != (1 if entry["grey"] else 3):
            fail(f"{label}: SamplesPerPixel {ds.SamplesPerPixel}")
        photometric = "MONOCHROME2" if entry["grey"] else "YBR_PARTIAL_420"
        if ds.PhotometricInterpretation != photometric:
            fail(f"{label}: PhotometricInterpretation {ds.PhotometricInterpretation}, expected {photometric}")
        planar = ds.get("PlanarConfiguration")
        if planar != (None if entry["grey"] else 0):
            fail(f"{label}: PlanarConfiguration {planar}")
        offsets, frags = fragments(ds.PixelData)
        if len(frags) != 1:
            fail(f"{label}: {len(frags)} fragments, expected 1")
        else:
            data = stream.read_bytes()
            if not frags[0].startswith(data) or set(frags[0][len(data):]) - {0}:
                fail(f"{label}: the fragment is not {name} (plus zero padding)")
        if offsets:
            fail(f"{label}: Basic Offset Table is not empty")

    total = sum(p.stat().st_size for p in HERE.rglob("*") if p.is_file())
    if total > LIMIT:
        fail(f"directory is {total} bytes, over 12 MB")
    clips = sum(p.stat().st_size for p in HERE.rglob("*") if p.is_file() and p.parent != HERE)

    for message in errors:
        print("FAIL:", message)
    if not errors:
        print(f"OK: {len(manifest)} clips, {clips} bytes of clips, {total} bytes in total")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
