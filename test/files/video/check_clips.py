"""Checks the committed video test clips against manifest.json and the rules below.

    test/files/video/make.sh check       (pydicom is in the image)
    python3 test/files/video/check_clips.py   (if pydicom 2.4+ is installed)

Fails unless every manifest file exists, every DICOM opens with matching Rows, Columns,
NumberOfFrames and TransferSyntaxUID, PixelData is one fragment holding the stream, every `real`
clip is credited in SOURCES.md, the clips take at most 4 MB and the directory at most 15 MB.
"""

import json
import struct
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LIMIT = 15 * 1024 * 1024
CLIPS_LIMIT = 4 * 1024 * 1024
FIELDS = [
    "file", "codec", "container", "transfer_syntax", "dicom", "width", "height", "frames", "fps",
    "interlaced", "grey", "markers", "damaged_frames", "kind", "decoded_sha256",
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
        fail(f"directory is {total} bytes, over 15 MB")
    clips = sum(p.stat().st_size for p in HERE.rglob("*") if p.is_file() and p.parent != HERE)
    if clips > CLIPS_LIMIT:
        fail(f"the clips are {clips} bytes, over 4 MB")

    for message in errors:
        print("FAIL:", message)
    if not errors:
        print(f"OK: {len(manifest)} clips, {clips} bytes of clips, {total} bytes in total")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
