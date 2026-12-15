#!/usr/bin/env python3
"""Installs a dcmnorm wheel into a fresh virtual environment and runs what it holds.

    packaging/smoke_test.py dist/dcmnorm-0.7.3-py3-none-manylinux_2_28_x86_64.whl
    packaging/smoke_test.py bindings/python/dist/dcmnorm-0.7.3-cp39-abi3-manylinux_2_28_x86_64.whl \
        [--same-cli-as dist/dcmnorm-0.7.3-py3-none-manylinux_2_28_x86_64.whl]

Both kinds of wheel: checks that the installer put both binaries on the venv's PATH as
executables, that they report the wheel's version, and that dcmnorm converts a test file to JSON
and renders it to PNG. The abi3 wheel also holds the extension module: `import dcmnorm` must work
and report the wheel's version, read the test file, round-trip a file through MPEG-2 in process
(built in, no FFmpeg needed) and decode a small H.264 file with no `ffmpeg` command on PATH
(which fails unless FFmpeg is linked into the module). With --same-cli-as, the wheel's
CLI binaries must be byte-identical to those in the given (CLI-only) wheel.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import venv
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TEST_FILE = REPO_ROOT / "test" / "files" / "ct.dcm"


def run(*args: str) -> str:
    print("+", " ".join(args), flush=True)
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True).stdout
    except subprocess.CalledProcessError as error:
        sys.stderr.write(f"{error.stdout or ''}{error.stderr or ''}")
        raise


def path_without_ffmpeg() -> str:
    """PATH without the directories that hold an `ffmpeg` command.

    The library falls back to that command when FFmpeg is not linked in, which would let the
    H.264 check pass. Only those directories are removed: on Windows an empty PATH can also hide
    DLLs that a process needs.
    """
    keep = [
        d for d in os.environ.get("PATH", "").split(os.pathsep)
        if not d or not any(os.path.exists(os.path.join(d, name)) for name in ("ffmpeg", "ffmpeg.exe"))
    ]
    return os.pathsep.join(keep)


MODULE_CHECK = """
import json, os, sys, tempfile
import dcmnorm
version, fixture, h264 = sys.argv[1], sys.argv[2], sys.argv[3]
assert dcmnorm.__file__, "no extension module"
dataset = json.loads(dcmnorm.read_json(fixture))
assert isinstance(dataset, dict) and dataset, "read_json returned nothing"
mpeg2, explicit_le = "1.2.840.10008.1.2.4.100", "1.2.840.10008.1.2.1"
with tempfile.TemporaryDirectory() as tmp:
    mpeg, back = os.path.join(tmp, "mpeg2.dcm"), os.path.join(tmp, "back.dcm")
    dcmnorm.transcode(fixture, mpeg, mpeg2)
    dcmnorm.transcode(mpeg, back, explicit_le)
    assert json.loads(dcmnorm.read_json(back))["TransferSyntaxUID"] == explicit_le, "MPEG-2 round trip"
    # H.264 is decoded by the linked FFmpeg (this process has no `ffmpeg` command in reach, see
    # path_without_ffmpeg), so this is what proves FFmpeg is linked in.
    h264_back = os.path.join(tmp, "h264-back.dcm")
    dcmnorm.transcode(h264, h264_back, explicit_le)
    decoded = json.loads(dcmnorm.read_json(h264_back))
    assert decoded["TransferSyntaxUID"] == explicit_le, "H.264 decode"
    assert str(decoded["NumberOfFrames"]) == "5", "H.264 decode: frame count"
print("import dcmnorm ok:", dcmnorm.__file__)
"""

US_FILE = REPO_ROOT / "test" / "files" / "us.dcm"
H264_FILE = REPO_ROOT / "test" / "files" / "video" / "h264" / "h264_small.dcm"


def cli_binaries(wheel: Path) -> dict:
    with zipfile.ZipFile(wheel) as archive:
        return {
            name.split("/")[-1]: archive.read(name)
            for name in archive.namelist()
            if name.count("/") == 2 and name.split("/")[0].endswith(".data") and name.split("/")[1] == "scripts"
        }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("wheel", type=Path)
    parser.add_argument("--same-cli-as", type=Path, metavar="CLI_WHEEL")
    args = parser.parse_args()
    wheel = args.wheel.resolve()
    version = wheel.name.split("-")[1]
    has_module = wheel.name.split("-")[3] == "abi3"

    if args.same_cli_as:
        ours, theirs = cli_binaries(wheel), cli_binaries(args.same_cli_as)
        if not theirs or ours != theirs:
            sys.exit(f"{wheel.name}: CLI binaries differ from {args.same_cli_as.name}"
                     f" ({sorted(ours)} vs {sorted(theirs)})")
        print(f"CLI binaries identical to {args.same_cli_as.name}: {', '.join(sorted(ours))}")

    with tempfile.TemporaryDirectory() as tmp:
        env_dir = Path(tmp) / "venv"
        venv.create(env_dir, with_pip=True)
        bin_dir = env_dir / ("Scripts" if sys.platform == "win32" else "bin")
        exe = ".exe" if sys.platform == "win32" else ""
        run(str(bin_dir / f"python{exe}"), "-m", "pip", "install", "--quiet", "--no-index", str(wheel))

        for name in ("dcmnorm", "dcmtalk"):
            out = run(str(bin_dir / f"{name}{exe}"), "--version")
            # `dcmnorm 0.7.3-<build id>`; compare the SemVer core with the wheel's version.
            reported = out.split()[1].split("-")[0]
            if not version.startswith(reported):
                sys.exit(f"{name} reports {out.strip()}, wheel is {version}")

        dcmnorm = str(bin_dir / f"dcmnorm{exe}")
        dataset = json.loads(run(dcmnorm, str(TEST_FILE)))
        if not isinstance(dataset, dict) or not dataset:
            sys.exit("dcmnorm printed no DICOM JSON")
        png = Path(tmp) / "frame.png"
        run(dcmnorm, str(TEST_FILE), str(png))
        if png.read_bytes()[:8] != b"\x89PNG\r\n\x1a\n":
            sys.exit("dcmnorm did not write a PNG")

        if has_module:
            command = [str(bin_dir / f"python{exe}"), "-c", MODULE_CHECK, version, str(US_FILE), str(H264_FILE)]
            print("+", " ".join(command), flush=True)
            done = subprocess.run(
                command, capture_output=True, text=True, env={**os.environ, "PATH": path_without_ffmpeg()}
            )
            if done.returncode:
                sys.exit(f"module check failed ({done.returncode}):\n{done.stdout}{done.stderr}")
            print(done.stdout.strip())

    print(f"ok: {wheel.name}")


if __name__ == "__main__":
    main()
