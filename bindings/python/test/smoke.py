import glob
import gzip
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile

import dcmnorm

FIXTURES = os.path.join(os.path.dirname(__file__), "..", "..", "..", "test", "files")
FIXTURE = os.path.join(FIXTURES, "us.dcm")
OVERLAY_FIXTURE = os.path.join(FIXTURES, "overlay.dcm")
OVERLAY_MULTI_FIXTURE = os.path.join(FIXTURES, "overlay_multi.dcm")
OVERLAY_EMBEDDED_FIXTURE = os.path.join(FIXTURES, "overlay_embedded.dcm")
CT_FIXTURE = os.path.join(FIXTURES, "ct.dcm")
MR_FIXTURE = os.path.join(FIXTURES, "mr.dcm")
WSI_FIXTURE = os.path.join(FIXTURES, "wsi.dcm")
WSI_SYNTH = os.path.join(FIXTURES, "wsi_synth")
WSI_SPARSE = os.path.join(WSI_SYNTH, "sparse_native.dcm")
WSI_PYRAMID = [
    os.path.join(WSI_SYNTH, name)
    for name in ("pyramid_l2_native.dcm", "pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm")
]

# The wheel must run on the oldest glibc among its consumers' runtime images -
# python:3.12-slim-bookworm, GLIBC 2.36 - same baseline the Node bindings pin to (node:22-slim,
# also bookworm - see bindings/node/test/smoke.js's own copy of this check). Pinned to the
# "-bookworm" suffix specifically, not the bare "python:3.12-slim" floating tag, which tracks
# whatever Debian release happens to be current (it moved to trixie/glibc 2.41 after this was
# first written - see build-in-docker.sh's own comment on that). build-in-docker.sh builds inside
# that pinned image for exactly this reason, but nothing stops a plain host `maturin build` (e.g.
# during dev iteration) from silently producing a wheel linked against the *host's* (often newer)
# glibc instead - which then loads fine here but dlopen-fails only once actually deployed.
MAX_ALLOWED_GLIBC = "2.36"


def compare_versions(a, b):
    a_maj, a_min = (int(part) for part in a.split("."))
    b_maj, b_min = (int(part) for part in b.split("."))
    return (a_maj, a_min) > (b_maj, b_min)


def check_glibc_compatibility():
    # dist/*.whl is what build-in-docker.sh produces and what actually gets committed/shipped -
    # not whatever `maturin develop` last built into the active venv's site-packages, which may
    # be a host build. Nothing to check if no wheel has been built yet (e.g. fresh checkout
    # before the first `build-in-docker.sh` run).
    # Platform tag varies (manylinux_2_XX_x86_64 vs a plain linux_x86_64 fallback) depending on
    # which glibc symbol versions the compiled .so actually references - match any wheel here
    # rather than hardcoding one tag, since THAT tag is exactly what this check verifies.
    dist_dir = os.path.join(os.path.dirname(__file__), "..", "dist")
    wheels = glob.glob(os.path.join(dist_dir, "dcmnorm_python-*.whl"))
    if not wheels:
        return

    for wheel_path in wheels:
        with zipfile.ZipFile(wheel_path) as wheel:
            so_members = [name for name in wheel.namelist() if name.endswith(".so")]
            if not so_members:
                continue
            with tempfile.TemporaryDirectory() as tmp_dir:
                so_path = wheel.extract(so_members[0], tmp_dir)
                try:
                    output = subprocess.run(
                        ["objdump", "-T", so_path], capture_output=True, text=True, check=True
                    ).stdout
                except (OSError, subprocess.CalledProcessError) as error:
                    print(f"Skipping GLIBC compatibility check for {wheel_path}: objdump unavailable ({error})")
                    continue

                versions = re.findall(r"GLIBC_([0-9]+\.[0-9]+)", output)
                max_required = "0.0"
                for version in versions:
                    if compare_versions(version, max_required):
                        max_required = version
                if compare_versions(max_required, MAX_ALLOWED_GLIBC):
                    raise AssertionError(
                        f"{wheel_path} requires GLIBC_{max_required}, but the oldest consumer runtime "
                        f"(python:3.12-slim-bookworm) only has GLIBC_{MAX_ALLOWED_GLIBC} - it was likely built "
                        "directly on the host instead of via 'build-in-docker.sh', which links against "
                        "python:3.12-slim-bookworm's own glibc. Rebuild with 'build-in-docker.sh' before committing."
                    )


def check(condition, message="assertion failed"):
    if not condition:
        raise AssertionError(message)


def check_dicomdir(tmp_dir):
    """write_dicomdir over a small File-set: two CT images in one series, an MR (by path) and a
    US (by read_json's JSON), then read the DICOMDIR back and walk its records."""
    root = os.path.join(tmp_dir, "fileset")
    ct1 = ["DICOM", "ST000001", "SE000001", "IM000001"]
    ct2 = ["DICOM", "ST000001", "SE000001", "IM000002"]
    mr = ["DICOM", "ST000002", "SE000001", "IM000001"]
    us = ["DICOM", "ST000003", "SE000001", "IM000001"]

    def place(file_id):
        target = os.path.join(root, *file_id)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        return target

    dcmnorm.edit_tags(CT_FIXTURE, output_path=place(ct1))
    dcmnorm.edit_tags(CT_FIXTURE, output_path=place(ct2), set={"SOPInstanceUID": "2.25.1234567890"})
    dcmnorm.edit_tags(MR_FIXTURE, output_path=place(mr))
    dcmnorm.edit_tags(FIXTURE, output_path=place(us))

    output = os.path.join(root, "DICOMDIR")
    result = dcmnorm.write_dicomdir(
        [
            dcmnorm.DicomdirEntry(ct1, path=os.path.join(root, *ct1)),
            {"file_id": ct2, "path": os.path.join(root, *ct2)},
            dcmnorm.DicomdirEntry(mr, path=os.path.join(root, *mr)),
            dcmnorm.DicomdirEntry(us, json=dcmnorm.read_json(os.path.join(root, *us))),
        ],
        output,
        file_set_id="SMOKE_TEST",
        sop_instance_uid="2.25.42",
    )
    counts = result.record_counts()
    check(counts["IMAGE"] == 4, f"expected 4 IMAGE records, got {counts}")
    check(counts["SERIES"] == 3 and counts["STUDY"] == 3, f"expected 3 studies/series, got {counts}")
    check(result.records == sum(counts.values()), "records should be the sum of record_types")
    check([c.record_type for c in result.record_types][:4] == ["PATIENT", "STUDY", "SERIES", "IMAGE"])
    check(isinstance(result.synthesized, list) and isinstance(result.warnings, list))
    check(
        all(isinstance(s, dcmnorm.DicomdirSynthesized) and s.attribute for s in result.synthesized),
        "synthesized entries should carry an attribute keyword",
    )

    dicomdir = json.loads(dcmnorm.read_json(output))
    check(dicomdir["MediaStorageSOPClassUID"] == "1.2.840.10008.1.3.10", "Media Storage Directory Storage")
    check(dicomdir["MediaStorageSOPInstanceUID"] == "2.25.42")
    check(dicomdir["FileSetID"] == "SMOKE_TEST")
    records = dicomdir["DirectoryRecordSequence"]
    check(len(records) == result.records, "DirectoryRecordSequence should hold every record")

    # Records are written depth-first: each IMAGE sits under the last SERIES, STUDY and PATIENT.
    levels = {"PATIENT": 0, "STUDY": 1, "SERIES": 2, "IMAGE": 3}
    path = [None, None, None]
    placed = {}
    for record in records:
        level = levels[record["DirectoryRecordType"]]
        check(all(path[i] is not None for i in range(level)), f"{record['DirectoryRecordType']} record outside its parent")
        if level < 3:
            path[level] = record
            for i in range(level + 1, 3):
                path[i] = None
            check(record["OffsetOfReferencedLowerLevelDirectoryEntity"] > 0, "a non-leaf record should point to its children")
        else:
            check(record["OffsetOfReferencedLowerLevelDirectoryEntity"] == 0, "an IMAGE record has no children")
            placed[record["ReferencedFileID"]] = (path[1]["StudyInstanceUID"], path[2]["SeriesInstanceUID"], record)
    for file_id in (ct1, ct2, mr, us):
        key = "\\".join(file_id)
        check(key in placed, f"no IMAGE record for {key}")
        tags = json.loads(dcmnorm.read_tags(os.path.join(root, *file_id), ["StudyInstanceUID", "SeriesInstanceUID", "SOPInstanceUID"]))
        study, series, record = placed[key]
        check(study == tags["0020000D"] and series == tags["0020000E"], f"{key} is under the wrong study/series")
        check(record["ReferencedSOPInstanceUIDInFile"] == tags["00080018"], f"{key} references the wrong instance")
    check(placed["\\".join(ct1)][1] == placed["\\".join(ct2)][1], "both CT images should share one series")

    for bad_entries, needle in [
        ([{"file_id": ["dicom", "im1.dcm"], "path": CT_FIXTURE}], "File ID"),
        ([{"file_id": ct1, "fileId": ct1, "path": CT_FIXTURE}], "unknown DICOMDIR entry key"),
        ([dcmnorm.DicomdirEntry(ct1)], "exactly one of json and path"),
        ([dcmnorm.DicomdirEntry(ct1, path=CT_FIXTURE), dcmnorm.DicomdirEntry(ct2, path=CT_FIXTURE)], "SOP Instance UID"),
    ]:
        try:
            dcmnorm.write_dicomdir(bad_entries, os.path.join(tmp_dir, "BAD_DICOMDIR"))
            raise AssertionError(f"write_dicomdir should raise for {bad_entries!r}")
        except dcmnorm.DcmnormError as error:
            check(needle in str(error), f"unexpected error message: {error}")


def movie_facts(file):
    """Frames, width, height and rate, by the boxes of an MP4 file with one track."""
    def at(box, offset):
        start = file.index(box) + offset
        return int.from_bytes(file[start:start + 4], "big")

    size = at(b"tkhd", 80) / 65536, at(b"tkhd", 84) / 65536
    return (at(b"stsz", 12), *size, at(b"mdhd", 16) / at(b"stts", 16))


def check_video_conversion_note(tmp_dir):
    h264 = "1.2.840.10008.1.2.4.102"
    grey = os.path.join(FIXTURES, "us2.dcm")
    note = dcmnorm.video_conversion_note(grey, h264)
    check("in colour for good" in note and "window of the file fixed in" in note, f"note: {note}")
    bad_window = os.path.join(tmp_dir, "bad_window.dcm")
    dcmnorm.edit_tags(grey, output_path=bad_window, set={"WindowCenter": "240", "WindowWidth": "20"})
    note = dcmnorm.video_conversion_note(bad_window, h264)
    check("window of the file was ignored" in note, f"note: {note}")
    check(dcmnorm.video_conversion_note(grey, "1.2.840.10008.1.2.4.100") is None, "MPEG-2 keeps grey")
    check(dcmnorm.video_conversion_note(FIXTURE, h264) is None, "colour of even size stays as it is")
    try:
        dcmnorm.video_conversion_note(os.path.join(tmp_dir, "missing.dcm"), h264)
        raise AssertionError("video_conversion_note should raise for an unreadable file")
    except dcmnorm.DcmnormError:
        pass


def check_video_frame_count_note(tmp_dir):
    clip = os.path.join(FIXTURES, "video", "mpeg2", "ipb_closed.dcm")
    check(dcmnorm.video_frame_count_note(clip) is None, "a healthy video has no note")
    check(dcmnorm.video_frame_count_note(FIXTURE) is None, "a DICOM file that is no video has no note")
    check(dcmnorm.video_frame_count_note(CT_FIXTURE) is None, "a CT image has no note")
    held = json.loads(dcmnorm.read_tags(clip, ["NumberOfFrames"]))["00280008"]
    wrong = os.path.join(tmp_dir, "wrong_count.dcm")
    dcmnorm.edit_tags(clip, output_path=wrong, set={"NumberOfFrames": "999"})
    note = dcmnorm.video_frame_count_note(wrong)
    check(isinstance(note, str), "a wrong NumberOfFrames should give a note")
    check("999" in note and str(held) in note, f"the note should name both counts: {note}")
    # H.264 is counted without decoding; HEVC by decoding it with FFmpeg, which this extension links.
    for codec in ("h264", "hevc"):
        small = os.path.join(FIXTURES, "video", codec, f"{codec}_small.dcm")
        check(dcmnorm.video_frame_count_note(small) is None, f"a healthy {codec} video has no note")
        small_held = json.loads(dcmnorm.read_tags(small, ["NumberOfFrames"]))["00280008"]
        small_wrong = os.path.join(tmp_dir, f"{codec}_wrong_count.dcm")
        dcmnorm.edit_tags(small, output_path=small_wrong, set={"NumberOfFrames": "999"})
        small_note = dcmnorm.video_frame_count_note(small_wrong)
        check(small_note is not None and "999" in small_note and str(small_held) in small_note, f"{codec} note: {small_note}")
    try:
        dcmnorm.video_frame_count_note(os.path.join(tmp_dir, "missing.dcm"))
        raise AssertionError("video_frame_count_note should raise for an unreadable file")
    except dcmnorm.DcmnormError:
        pass


def main():
    check_glibc_compatibility()

    check(dcmnorm.check_dicom(FIXTURE) is True, "check_dicom should be True for a real DICOM file")
    check(dcmnorm.check_dicom(__file__) is False, "check_dicom should be False for a non-DICOM file")

    tags = json.loads(dcmnorm.read_tags(FIXTURE, ["StudyInstanceUID", "SOPInstanceUID"]))
    check("0020000D" in tags, "expected StudyInstanceUID (0020000D) in filtered read_tags output")
    check("00080018" in tags, "expected SOPInstanceUID (00080018) in filtered read_tags output")
    check("00080060" not in tags, "Modality (00080060) was not requested and should be filtered out")

    full = json.loads(dcmnorm.read_json(FIXTURE))
    check(len(full.keys()) > len(tags.keys()), "full read_json should have more keys than the filtered read_tags")
    full_json_str = dcmnorm.read_json(FIXTURE)
    check(
        isinstance(full["PixelData"].get("BulkDataURI"), str) and "InlineBinary" not in full["PixelData"],
        "read_json's default bulk_data mode should be 'uri' (matching the CLI), not inline-embed PixelData",
    )
    check(
        len(full_json_str) < 5000,
        f"read_json output for a filtered non-bulk fixture should stay small (was {len(full_json_str)} bytes)",
    )

    standard = json.loads(dcmnorm.read_json(FIXTURE, format="standard", key_style="hex"))
    check("Keyword" in standard["00080018"] and "VM" in standard["00080018"], "standard read_json should keep Keyword/VM by default")
    bare = json.loads(dcmnorm.read_json(FIXTURE, format="standard", key_style="hex", omit_keyword_vm=True))
    check(sorted(bare["00080018"]) == ["Value", "vr"], "omit_keyword_vm should leave only vr and Value")

    inline = json.loads(dcmnorm.read_json(FIXTURE, bulk_data="inline"))
    check(
        isinstance(inline["PixelData"].get("InlineBinary"), str) and len(inline["PixelData"]["InlineBinary"]) > 1000,
        "read_json with bulk_data='inline' should base64-embed PixelData",
    )

    with tempfile.TemporaryDirectory(prefix="dcmnorm-python-smoke-") as tmp_dir:
        edited = os.path.join(tmp_dir, "edited.dcm")
        dcmnorm.edit_tags(FIXTURE, output_path=edited, set={"PatientName": "SMOKE^TEST"}, remove_private_tags=True)
        edited_tags = json.loads(dcmnorm.read_tags(edited, ["PatientName"]))
        check(edited_tags["00100010"] == "SMOKE^TEST", "edit_tags should have set PatientName")
        dcmnorm.edit_tags(FIXTURE, output_path=edited, set={"SamplesPerPixel": "3"})
        edited_tags = json.loads(dcmnorm.read_tags(edited, ["SamplesPerPixel"]))
        check(edited_tags["00280002"] == 3, "edit_tags should write a US value as a number")
        refused = os.path.join(tmp_dir, "refused.dcm")
        for key, value, part in [("Rows", "abc", "Rows (0028,0010)"), ("IconImageSequence[0].Rows", "1", "IconImageSequence is not in")]:
            try:
                dcmnorm.edit_tags(FIXTURE, output_path=refused, set={key: value})
                check(False, f"edit_tags should refuse {key}={value}")
            except Exception as error:
                check(part in str(error), f"edit_tags should say what is wrong with {key}={value}: {error}")
        check(not os.path.exists(refused), "a refused edit should write nothing")

        check_dicomdir(tmp_dir)
        check_video_frame_count_note(tmp_dir)
        check_video_conversion_note(tmp_dir)

        transcoded = os.path.join(tmp_dir, "transcoded.dcm")
        dcmnorm.transcode(FIXTURE, transcoded, "1.2.840.10008.1.2.1")
        check(dcmnorm.check_dicom(transcoded) is True, "transcoded output should still be valid DICOM")

        try:
            dcmnorm.read_tags(FIXTURE, ["NotARealKeyword"])
            raise AssertionError("read_tags with an invalid tag keyword should raise")
        except dcmnorm.DcmnormError as error:
            check("invalid --filter key" in str(error), f"unexpected error message: {error}")

        with_overlay = dcmnorm.render_frame(OVERLAY_FIXTURE, format="png")
        check(len(with_overlay.overlays) == 1, "overlay.dcm should report exactly one overlay plane")
        check(with_overlay.selected_overlay_index == 0, "the first overlay should render by default")

        without_overlay = dcmnorm.render_frame(OVERLAY_FIXTURE, format="png", show_overlays=False)
        check(without_overlay.selected_overlay_index is None, "show_overlays=False should render no overlay")
        check(with_overlay.data != without_overlay.data, "rendering with and without the overlay should differ")

        red_overlay = dcmnorm.render_frame(OVERLAY_FIXTURE, format="png", overlay_color="255,0,0")
        check(with_overlay.data != red_overlay.data, "a different overlay_color should change the rendered bytes")

        try:
            dcmnorm.render_frame(OVERLAY_FIXTURE, format="png", overlay_index=5)
            raise AssertionError("an out-of-range overlay_index should raise")
        except dcmnorm.DcmnormError as error:
            check("overlay index" in str(error), f"unexpected error message: {error}")

        multi_first = dcmnorm.render_frame(OVERLAY_MULTI_FIXTURE, format="png")
        check(len(multi_first.overlays) == 2, "overlay_multi.dcm should report two overlay planes")
        check(multi_first.selected_overlay_index == 0, "first overlay should be selected")
        multi_second = dcmnorm.render_frame(OVERLAY_MULTI_FIXTURE, format="png", overlay_index=1)
        check(multi_second.selected_overlay_index == 1, "second overlay should be selected")
        check(multi_first.data != multi_second.data, "selecting a different overlay index should change the bytes")

        embedded = dcmnorm.render_frame(OVERLAY_EMBEDDED_FIXTURE, format="png")
        check(len(embedded.overlays) == 1, "overlay_embedded.dcm should report one overlay plane")
        check(embedded.selected_overlay_index == 0, "embedded overlay should be selected")

        # wsi.dcm is JPEG Baseline (transfer syntax 1.2.840.10008.1.2.4.50) - the one fixture in
        # this suite that exercises the in-house dcmnorm-jpeg decoder (crates/dcmnorm-jpeg)
        # rather than an uncompressed or JPEG2000/openjpeg-sys path. Every other render_frame
        # call above uses us.dcm/overlay*.dcm (uncompressed) or ct.dcm (JPEG2000), so without
        # this the python binding's own test suite would never prove the JPEG decode path works
        # when called through this binding, not just through the Rust test suite directly.
        wsi_frame = dcmnorm.render_frame(WSI_FIXTURE, format="png")
        check(wsi_frame.width == 240, "wsi.dcm (JPEG Baseline) should decode to 240x240")
        check(wsi_frame.height == 240, "wsi.dcm (JPEG Baseline) should decode to 240x240")
        check(len(wsi_frame.data) > 0, "JPEG-decoded frame should produce non-empty PNG bytes")

        # --- Region of interest --------------------------------------------------------------
        roi = dcmnorm.render_frame(MR_FIXTURE, format="png", region=(100, 200, 200, 100), output_width=400)
        check((roi.width, roi.height) == (400, 200), f"region + output_width: {roi.width}x{roi.height}")
        clamped = dcmnorm.render_frame(MR_FIXTURE, format="png", region=[-30, 480, 100, 100])
        check((clamped.width, clamped.height) == (70, 32), "a region partly outside should be clamped")
        for bad_region in [(600, 0, 10, 10), (0, 0, 0, 5), (1, 2, 3)]:
            try:
                dcmnorm.render_frame(MR_FIXTURE, region=bad_region)
                raise AssertionError(f"region {bad_region} should raise")
            except dcmnorm.DcmnormError as error:
                check("region" in str(error), f"unexpected error message: {error}")
        movie = dcmnorm.render_movie(MR_FIXTURE, fps=10, region=(0, 0, 101, 51))
        check(movie.mime_type == "video/mp4", "render_movie should report video/mp4")
        check(movie.data[4:8] == b"ftyp", "render_movie should make an MP4 file")
        # An odd size gets one more column or row.
        check(movie_facts(movie.data) == (1, 102, 52, 10), f"movie: {movie_facts(movie.data)}")
        cine = os.path.join(FIXTURES, "video", "mpeg2", "ipb_closed.dcm")
        ntsc = movie_facts(dcmnorm.render_movie(cine, fps=29.97, output_width=176).data)
        check(ntsc == (36, 176, 144, 30000 / 1001), f"movie: {ntsc}")

        pixels = dcmnorm.render_pixels(MR_FIXTURE, region=(10, 20, 30, 40))
        check((pixels.width, pixels.height) == (30, 40), "render_pixels should honor region")

        # --- Whole slide images --------------------------------------------------------------
        levels = dcmnorm.describe_wsi(WSI_PYRAMID)
        check(
            [(level.total_columns, level.total_rows, level.input_index) for level in levels]
            == [(1000, 750, 1), (500, 375, 2), (250, 188, 0)],
            "describe_wsi should sort the pyramid base first",
        )
        check(levels[0].dimension_organization == "TILED_FULL")
        check(levels[1].image_type[3] == "RESAMPLED" and levels[2].downsample == 4.0)

        stitched = dcmnorm.render_wsi([WSI_SPARSE], format="png")
        check((stitched.width, stitched.height) == (520, 330), "TILED_SPARSE slide should stitch to its matrix")
        check(stitched.level.dimension_organization == "TILED_SPARSE" and stitched.tiles_decoded == 13)
        missing = dcmnorm.render_wsi([WSI_SPARSE], format="png", region=(128, 128, 10, 10))
        check(missing.tiles_decoded == 0, "the region inside a missing tile should decode nothing")
        check(missing.region == (128, 128, 10, 10))

        thumb = dcmnorm.render_wsi(WSI_PYRAMID, format="jpeg", scale_max_size=300)
        check(thumb.mime_type == "image/jpeg" and (thumb.width, thumb.height) == (300, 225))
        check(thumb.level.index == 1, f"scale_max_size=300 should pick level 1, got {thumb.level.index}")
        roi = dcmnorm.render_wsi(WSI_PYRAMID, format="png", region=(800, 600, 200, 150), output_width=50)
        check(roi.level.index == 2 and roi.level_region == (200, 150, 50, 38))
        try:
            dcmnorm.render_wsi([WSI_SPARSE], max_output_pixels=1000)
            raise AssertionError("an output over max_output_pixels should raise")
        except dcmnorm.DcmnormError as error:
            check("over the limit" in str(error), f"unexpected error message: {error}")

        # --- MPR volume + GPU texture export -------------------------------------------------
        slice_count = 4
        slice_paths = []
        for index in range(slice_count):
            slice_path = os.path.join(tmp_dir, f"ct-slice-{index}.dcm")
            dcmnorm.edit_tags(
                CT_FIXTURE,
                output_path=slice_path,
                set={"ImagePositionPatient": f"-151.493508\\-36.6564417\\{1115.0 + index}"},
            )
            slice_paths.append(slice_path)

        volume = dcmnorm.build_volume(slice_paths)
        check(volume.rows == 512, "ct.dcm fixture should be 512 rows")
        check(volume.cols == 512, "ct.dcm fixture should be 512 cols")
        check(volume.num_slices == slice_count)

        volume_texture = volume.export_texture(compression="gzip", window_center=40, window_width=400)
        check(volume_texture.content_kind == "volume")
        check(volume_texture.sample_format == "int16")
        check(volume_texture.compression == "gzip")
        check(volume_texture.lossless is True)
        check(volume_texture.width == 512)
        check(volume_texture.height == 512)
        check(volume_texture.depth == slice_count)
        check(
            (volume_texture.native_width, volume_texture.native_height, volume_texture.native_depth) == (512, 512, slice_count)
        )
        check(volume_texture.downsampled is False)
        check(volume_texture.default_window_center == 40)
        check(volume_texture.default_window_width == 400)
        check(volume_texture.payload_bytes_raw == 512 * 512 * slice_count * 2)
        check(volume_texture.payload_bytes_stored == len(volume_texture.data))

        decompressed = gzip.decompress(volume_texture.data)
        check(len(decompressed) == volume_texture.payload_bytes_raw)

        bytes_per_slice = 512 * 512 * 2
        first_slice = decompressed[0:bytes_per_slice]
        for index in range(1, slice_count):
            sl = decompressed[index * bytes_per_slice : (index + 1) * bytes_per_slice]
            check(sl == first_slice, f"slice {index} should be byte-identical to slice 0")

        frame_texture = dcmnorm.export_frame_texture(CT_FIXTURE, compression="none")
        check(frame_texture.content_kind == "image2d")
        check(frame_texture.depth == 1)
        check(frame_texture.width == 512)
        check(frame_texture.height == 512)
        check(
            frame_texture.data == first_slice,
            "export_frame_texture on the unedited base file should byte-match the volume texture's first slice",
        )

        downsampled = volume.export_texture(target_max_dim=2, compression="none")
        check(downsampled.downsampled is True)
        check(downsampled.width <= 2 and downsampled.height <= 2 and downsampled.depth <= 2)
        check(
            (downsampled.native_width, downsampled.native_height, downsampled.native_depth) == (512, 512, slice_count)
        )

        try:
            volume.export_texture(compression="bogus")
            raise AssertionError("an invalid compression value should raise")
        except dcmnorm.DcmnormError as error:
            check("compression" in str(error), f"unexpected error message: {error}")

        # --- MPR reformat ----------------------------------------------------------------------
        row_dir, col_dir = volume.native_basis[0:3], volume.native_basis[3:6]
        reformatted = volume.reformat(
            origin=volume.center,
            row_dir=row_dir,
            col_dir=col_dir,
            output_width=64,
            output_height=64,
            spacing_mm=volume.min_spacing_mm,
            format="png",
        )
        check(reformatted.mime_type == "image/png")
        check(reformatted.width == 64 and reformatted.height == 64)
        check(len(reformatted.data) > 0)
        reformatted_roi = volume.reformat(
            origin=volume.center,
            row_dir=row_dir,
            col_dir=col_dir,
            output_width=64,
            output_height=64,
            spacing_mm=volume.min_spacing_mm,
            format="png",
            region=(8, 16, 32, 24),
        )
        check((reformatted_roi.width, reformatted_roi.height) == (32, 24), "reformat region should set the size")

        # --- Volume rendering (3D) ---------------------------------------------------------------
        vr_mip = volume.render_volume(mode="mip", view="inferior", format="png", max_dim=128)
        check(vr_mip.mime_type == "image/png")
        check(vr_mip.data[:4] == b"\x89PNG")
        check(vr_mip.width <= 128 and vr_mip.height <= 128)
        vr_composite = volume.render_volume(
            preset="ct-bone", view="axial", max_dim=64, background="#102030", format="raw"
        )
        check(len(vr_composite.data) == vr_composite.width * vr_composite.height * 3)
        check(vr_composite.data[:3] == bytes([0x10, 0x20, 0x30]))
        vr_pixels = volume.render_volume_pixels(
            view="axial",
            transfer_function="-1000:0,0,0,0;200:0,0,0,0;400:255,255,255,1",
            shading=False,
            rotation_deg=[0, 0, 0],
            max_dim=64,
        )
        check(vr_pixels.samples_per_pixel == 4)
        check(len(vr_pixels.data) == vr_pixels.width * vr_pixels.height * 4)
        check(any(alpha == 255 for alpha in vr_pixels.data[3::4]))
        vr_gray = volume.render_volume_pixels(mode="average", window_center=40, window_width=400, max_dim=32)
        check(vr_gray.samples_per_pixel == 1)
        check(len(vr_gray.data) == vr_gray.width * vr_gray.height)
        for kwargs, message in [
            ({"mode": "mip", "preset": "ct-bone"}, "only applies to composite"),
            ({"transfer_function": "100:1,2,3"}, "invalid transfer function point"),
            ({"rotation_deg": [1, 2]}, "rotation_deg must have exactly 3 numbers"),
        ]:
            try:
                volume.render_volume(**kwargs)
                raise AssertionError(f"render_volume({kwargs}) should raise")
            except dcmnorm.DcmnormError as error:
                check(message in str(error), f"unexpected error message: {error}")

        # --- Frame-stack texture -----------------------------------------------------------
        stack = dcmnorm.export_frame_stack_texture(
            [dcmnorm.FrameStackSource(file_path=CT_FIXTURE, frame_indices=[0])],
            compression="none",
        )
        check(stack.content_kind == "framestack")
        check(stack.depth == 1)

    # the typed dataset API (#6)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import test_dataset

    test_dataset.main()

    # the frame APIs and Spatial Registration writing
    import test_frames

    test_frames.main()

    print("smoke test passed")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:  # noqa: BLE001
        print(f"FAILED: {error}", file=sys.stderr)
        raise
