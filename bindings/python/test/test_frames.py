"""Tests of the frame APIs (index_frames, decode_frame, FrameDecoder, frame_decoder_support,
single_frame_object) against test/frames/expected.json - the wasm build's index and decoded
bytes for the same fixtures, which bindings/wasm/test/frames-parity.mjs keeps equal to the Node
binding's - of describe_wsi_layout against test/wsi_layout/expected.json (the wasm build's
describeWsiLayout, which bindings/wasm/test/wsi-layout-parity.mjs keeps honest), and of
write_spatial_registration / read_spatial_registration. Each expected.json is a
regression snapshot of dcmnorm's own output: it shows the bindings agree and don't drift, not
that the samples match another reader (see bindings/wasm/test/frames-parity.mjs). Plain asserts,
run as a script like smoke.py (which also runs it)."""
import array
import hashlib
import json
import math
import os
import tempfile

import dcmnorm

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "..")
FIXTURES = os.path.join(ROOT, "test", "files")
with open(os.path.join(ROOT, "test", "frames", "expected.json")) as _f:
    EXPECTED = json.load(_f)


def fixture(name):
    return os.path.join(FIXTURES, name)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def expect_code(code, call):
    try:
        call()
    except dcmnorm.FrameError as error:
        assert isinstance(error, dcmnorm.DcmnormError)
        assert error.code == code, (error.code, code, str(error))
        return error
    raise AssertionError("expected FrameError %s" % code)


FACT_KEYS = {
    "transferSyntaxUid": "transfer_syntax_uid",
    "rows": "rows",
    "columns": "columns",
    "samplesPerPixel": "samples_per_pixel",
    "bitsAllocated": "bits_allocated",
    "bitsStored": "bits_stored",
    "highBit": "high_bit",
    "pixelRepresentation": "pixel_representation",
    "photometricInterpretation": "photometric_interpretation",
    "planarConfiguration": "planar_configuration",
    "numberOfFrames": "number_of_frames",
    "encapsulated": "encapsulated",
    "hasIccProfile": "has_icc_profile",
    "hasModalityLutSequence": "has_modality_lut_sequence",
    "byteSwapped": "byte_swapped",
}


def as_expected(index):
    """The index in expected.json's (camelCase) shape."""
    return {
        "method": index.method,
        "complete": index.complete,
        "fragments": index.fragments,
        "unsupported": index.unsupported,
        "pixelDataOffset": index.pixel_data_offset,
        "valueOffset": index.value_offset,
        "valueLength": index.value_length,
        "pixel": None
        if index.pixel is None
        else {key: getattr(index.pixel, attr) for key, attr in FACT_KEYS.items()},
        "spans": None if index.spans is None else [n for span in index.spans for n in span],
    }


def test_expected_files():
    for entry in EXPECTED["files"]:
        name = entry["file"]
        want = {key: entry[key] for key in as_expected_keys()}
        with open(fixture(name), "rb") as f:
            data = f.read()
        for source in (fixture(name), data, memoryview(data)):
            index = dcmnorm.index_frames(source)
            assert index.version == 1
            assert as_expected(index) == want, name
            assert sha256(index.header) == entry["headerSha256"], name
        index = dcmnorm.index_frames(fixture(name))
        if "frames" not in entry:
            reason = dcmnorm.frame_decoder_support(index.pixel)
            assert entry["decoder"] == "unsupported:%s" % reason, name
            expect_code(entry["decoder"], lambda: dcmnorm.FrameDecoder(index.pixel))
            expect_code(entry["decoder"], lambda: dcmnorm.decode_frame(fixture(name)))
            continue
        assert dcmnorm.frame_decoder_support(index.pixel) is None
        decoder = dcmnorm.FrameDecoder(index.pixel)
        assert decoder.sample_format == entry["decoder"]
        assert (decoder.width, decoder.height) == (index.pixel.columns, index.pixel.rows)
        assert decoder.frame_bytes == decoder.width * decoder.height * (4 if decoder.sample_format == "rgba8" else 2)
        for frame in entry["frames"]:
            offset, length = index.span(frame["frame"])
            assert sha256(decoder.decode(data[offset : offset + length])) == frame["sha256"], name
            from_path = dcmnorm.decode_frame(fixture(name), frame["frame"], index=index)
            assert sha256(from_path.data) == frame["sha256"], name
            assert from_path.sample_format == entry["decoder"]
            assert (from_path.width, from_path.height) == (decoder.width, decoder.height)
            from_bytes = dcmnorm.decode_frame(data, frame["frame"])
            assert sha256(from_bytes.data) == frame["sha256"], name


def as_expected_keys():
    return ("method", "complete", "fragments", "unsupported", "pixelDataOffset", "valueOffset", "valueLength", "pixel", "spans")


def test_options_and_values():
    bot = dcmnorm.index_frames(fixture("ct.dcm"))
    scan = dcmnorm.index_frames(fixture("ct.dcm"), use_offset_tables=False, window=4096)
    assert (bot.method, scan.method) == ("bot", "scan")
    assert scan.spans == bot.spans
    expect_code("DV_FRAME_ARGUMENT", lambda: dcmnorm.index_frames(fixture("ct.dcm"), window=0))
    us2 = dcmnorm.index_frames(fixture("us2.dcm"))
    assert len(us2.values.slope) == 227 and len(us2.values.window_center) == 227
    assert all(isinstance(v, float) for v in us2.values.slope)
    assert dcmnorm.index_frames(fixture("sc_jpeg_baseline.dcm")).values is None
    sr = dcmnorm.index_frames(fixture("sr.dcm"))
    assert sr.pixel is None and sr.spans is None and sr.pixel_data_offset == -1
    assert sr.unsupported == "no_pixel_data"
    expect_code("unsupported:no_pixel_data", lambda: dcmnorm.decode_frame(fixture("sr.dcm")))
    mr = dcmnorm.index_frames(fixture("mr.dcm"))
    assert all(math.isfinite(v) for v in mr.values.slope)


def test_errors():
    expect_code("DV_FRAMES_INVALID", lambda: dcmnorm.index_frames(fixture("notdicom.txt")))
    expect_code("DV_FRAMES_INVALID", lambda: dcmnorm.index_frames(fixture("deflated.dcm")))
    expect_code("DV_FRAMES_IMPOSSIBLE", lambda: dcmnorm.index_frames(fixture("nested_private_sq.dcm")))
    expect_code("DV_FRAMES_IO", lambda: dcmnorm.index_frames(fixture("does-not-exist.dcm")))
    expect_code("DV_FRAME_ARGUMENT", lambda: dcmnorm.decode_frame(fixture("us2.dcm"), 227))
    expect_code("DV_FRAME_ARGUMENT", lambda: dcmnorm.decode_frame(fixture("us2.dcm"), -1))
    try:
        dcmnorm.index_frames(12345)
    except TypeError:
        pass
    else:
        raise AssertionError("expected TypeError")

    index = dcmnorm.index_frames(fixture("sc_jpeg_baseline.dcm"))
    decoder = dcmnorm.FrameDecoder(index.pixel)
    with open(fixture("sc_jpeg_baseline.dcm"), "rb") as f:
        data = f.read()
    offset, length = index.span(0)
    span = data[offset : offset + length]
    expect_code("bad_span", lambda: decoder.decode(b"not a fragment item"))
    broken = span[:10] + b"\x55" * (len(span) - 10)
    expect_code("codec", lambda: decoder.decode(broken))
    p = index.pixel
    other = dcmnorm.PixelFacts(
        transfer_syntax_uid="1.2.3.4",
        rows=p.rows,
        columns=p.columns,
        samples_per_pixel=p.samples_per_pixel,
        bits_allocated=p.bits_allocated,
        bits_stored=p.bits_stored,
        high_bit=p.high_bit,
        pixel_representation=p.pixel_representation,
        photometric_interpretation=p.photometric_interpretation,
        encapsulated=True,
    )
    expect_code("unsupported:transfer_syntax", lambda: dcmnorm.FrameDecoder(other))
    assert dcmnorm.frame_decoder_support(other) == "transfer_syntax"
    assert other != p


def test_index_attributes_are_built_once():
    # Reading `spans` / `values` must not rebuild them: a loop over a 100k-frame WSI would be
    # quadratic. The same object on every read shows nothing is copied.
    us2 = dcmnorm.index_frames(fixture("us2.dcm"))
    assert us2.spans is us2.spans
    assert us2.values is us2.values
    assert us2.values.slope is us2.values.slope
    assert us2.values.window_center is us2.values.window_center
    assert isinstance(us2.spans, tuple) and isinstance(us2.values.slope, tuple)
    assert us2.frame_count == len(us2.spans) == 227
    assert all(us2.span(i) == us2.spans[i] for i in range(us2.frame_count))
    assert us2.span(-1) == us2.spans[-1]
    for bad in (227, -228):
        try:
            us2.span(bad)
        except IndexError:
            pass
        else:
            raise AssertionError("expected IndexError for span(%d)" % bad)
    sr = dcmnorm.index_frames(fixture("sr.dcm"))
    assert sr.frame_count == 0
    try:
        sr.span(0)
    except IndexError:
        pass
    else:
        raise AssertionError("expected IndexError without spans")


def test_frame_too_large():
    # A header can claim 65535 x 65535 RGB (17 GB of RGBA): refused before allocating.
    p = dcmnorm.index_frames(fixture("sc_jpeg_baseline.dcm")).pixel
    huge = dcmnorm.PixelFacts(
        transfer_syntax_uid=p.transfer_syntax_uid,
        rows=65535,
        columns=65535,
        samples_per_pixel=p.samples_per_pixel,
        bits_allocated=p.bits_allocated,
        bits_stored=p.bits_stored,
        high_bit=p.high_bit,
        pixel_representation=p.pixel_representation,
        photometric_interpretation=p.photometric_interpretation,
        encapsulated=True,
    )
    assert dcmnorm.frame_decoder_support(huge) is None
    error = expect_code("codec", lambda: dcmnorm.FrameDecoder(huge))
    assert "frame too large" in str(error), str(error)


def test_warnings():
    """A whole frame, one without most of its image data, and one that lacks only its end marker: all are decoded."""
    path = fixture("jpeg2000_missing_data.dcm")
    wanted = [None, "image_data_missing", "end_marker_missing"]
    index = dcmnorm.index_frames(path)
    decoder = dcmnorm.FrameDecoder(index.pixel)
    assert decoder.warning is None
    with open(path, "rb") as file:
        data = file.read()
    decoded = []
    for frame, warning in enumerate(wanted):
        offset, length = index.spans[frame]
        decoded.append(decoder.decode(data[offset : offset + length]))
        assert decoder.warning == warning, frame
        assert dcmnorm.decode_frame(path, frame, index=index).warning == warning, frame
        assert dcmnorm.export_frame_texture(path, frame_index=frame).warning == warning, frame
    assert decoded[2] == decoded[0]
    assert decoded[1] != decoded[0]
    stack = dcmnorm.export_frame_stack_texture([dcmnorm.FrameStackSource(path, [0, 1, 2])])
    assert stack.warning == "image_data_missing"
    assert stack.layer_warnings == wanted
    for frame, warning in enumerate(wanted):
        assert dcmnorm.render_frame(path, frame_index=frame).warning == warning, frame
        assert dcmnorm.render_pixels(path, frame).warning == warning, frame
    listed = [(1, "image_data_missing"), (2, "end_marker_missing")]
    assert dcmnorm.frame_warnings(path) == listed
    assert dcmnorm.frame_warnings(data)[0].frame_index == 1
    assert dcmnorm.frame_warnings(dcmnorm.transcode_to(path, "1.2.840.10008.1.2.1")) == []


def test_single_frame_object():
    index = dcmnorm.index_frames(fixture("us2.dcm"))
    with open(fixture("us2.dcm"), "rb") as f:
        data = f.read()
    offset, length = index.span(100)
    single = dcmnorm.single_frame_object(index.header, 100, data[offset : offset + length], index.pixel)
    assert dcmnorm.read(single).number_of_frames == 1
    alone = dcmnorm.decode_frame(single, 0)
    in_place = dcmnorm.decode_frame(fixture("us2.dcm"), 100, index=index)
    assert alone.data == in_place.data
    expect_code("bad_span", lambda: dcmnorm.single_frame_object(b"junk", 0, data[offset : offset + length], index.pixel))


CT = "1.2.840.10008.5.1.4.1.1.2"
FIXED_FOR = "2.25.111111111111111111111111111111111111"
MOVING_FOR = "2.25.222222222222222222222222222222222222"


def registration_spec():
    c, s = math.cos(0.1), math.sin(0.1)
    return {
        "matrix": [c, -s, 0, 12.5, s, c, 0, -3.25, 0, 0, 1, 7, 0, 0, 0, 1],
        "registrationType": "manual",
        "fixed": {
            "frameOfReferenceUid": FIXED_FOR,
            "studyInstanceUid": "2.25.3001",
            "seriesInstanceUid": "2.25.5001",
            "instances": [{"sopClassUid": CT, "sopInstanceUid": "2.25.5001001"}],
        },
        "moving": {
            "frameOfReferenceUid": MOVING_FOR,
            "studyInstanceUid": "2.25.3001",
            "seriesInstanceUid": "2.25.6001",
            "instances": [{"sopClassUid": CT, "sopInstanceUid": "2.25.6001001"}],
        },
        "patient": {"patientName": "SYNTHETIC^PATIENT", "patientId": "SYN-REG-PY"},
    }


def test_spatial_registration():
    spec = registration_spec()
    written = dcmnorm.write_spatial_registration(spec)
    assert written.sop_instance_uid.startswith("2.25.") and written.series_instance_uid.startswith("2.25.")
    assert written.data[128:132] == b"DICM"
    dataset = json.loads(written.dataset)
    assert dataset["00080016"]["Value"][0] == "1.2.840.10008.5.1.4.1.1.66.1"
    assert dataset["00100020"]["Value"][0] == "SYN-REG-PY"
    reg = json.loads(written.json)
    items = reg["registrations"]
    assert len(items) == 2 and items[0]["isIdentity"] and items[1]["frameOfReferenceUid"] == MOVING_FOR
    for got, want in zip(items[1]["matrix"], spec["matrix"]):
        assert abs(got - want) < 1e-9

    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "reg.dcm")
        spec["sopInstanceUid"] = "2.25.7001"
        spec["seriesInstanceUid"] = "2.25.7002"
        written = dcmnorm.write_spatial_registration(json.dumps(spec), out)
        assert written.data is None and written.sop_instance_uid == "2.25.7001"
        read = json.loads(dcmnorm.read_spatial_registration(out))
        assert read["sopInstanceUid"] == "2.25.7001"
        assert read["registrations"][1]["frameOfReferenceUid"] == MOVING_FOR

    same = registration_spec()
    same["moving"]["frameOfReferenceUid"] = FIXED_FOR
    for bad, words in (("{not json", "not valid JSON"), (same, "already registered")):
        try:
            dcmnorm.write_spatial_registration(bad)
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")
    try:
        dcmnorm.read_spatial_registration(fixture("mr.dcm"))
    except dcmnorm.DcmnormError:
        pass
    else:
        raise AssertionError("expected DcmnormError")


def test_describe_wsi_layout():
    # test/wsi_layout/expected.json: the wasm build's describeWsiLayout of each case
    # (bindings/wasm/test/wsi-layout-parity.mjs keeps it honest). Parsed JSON, not text.
    with open(os.path.join(ROOT, "test", "wsi_layout", "expected.json")) as f:
        cases = json.load(f)["cases"]
    assert len(cases) >= 8
    for case in cases:
        got = dcmnorm.describe_wsi_layout([os.path.join(FIXTURES, name) for name in case["files"]])
        assert got == case["layout"], case["name"]
    try:
        dcmnorm.describe_wsi_layout([fixture("does-not-exist.dcm")])
    except dcmnorm.DcmnormError:
        pass
    else:
        raise AssertionError("expected DcmnormError")


def tiled_rgb_tiff(width, height, tile):
    """A little-endian uncompressed tiled RGB TIFF (one IFD), built here so no slide file is
    checked in. Pixel (x, y) = (x, y, x ^ y) & 0xff."""
    import struct

    across, down = -(-width // tile), -(-height // tile)
    tiles = []
    for ty in range(down):
        for tx in range(across):
            data = bytearray()
            for y in range(ty * tile, ty * tile + tile):
                for x in range(tx * tile, tx * tile + tile):
                    data += bytes((x & 0xFF, y & 0xFF, (x ^ y) & 0xFF))
            tiles.append(bytes(data))
    count = len(tiles)
    entries = 11
    ifd_offset = 8
    ifd_size = 2 + entries * 12 + 4
    extra = ifd_offset + ifd_size
    bits_offset = extra
    offsets_offset = bits_offset + 6
    counts_offset = offsets_offset + 4 * count
    data_offset = counts_offset + 4 * count
    tile_offsets = [data_offset + i * len(tiles[0]) for i in range(count)]
    out = bytearray(b"II*\x00" + struct.pack("<I", ifd_offset))

    def entry(tag, kind, n, value):
        return struct.pack("<HHI", tag, kind, n) + value

    short = lambda v: struct.pack("<HH", v, 0)
    long_ = lambda v: struct.pack("<I", v)
    out += struct.pack("<H", entries)
    out += entry(256, 4, 1, long_(width))
    out += entry(257, 4, 1, long_(height))
    out += entry(258, 3, 3, long_(bits_offset))
    out += entry(259, 3, 1, short(1))
    out += entry(262, 3, 1, short(2))
    out += entry(277, 3, 1, short(3))
    out += entry(284, 3, 1, short(1))
    out += entry(322, 4, 1, long_(tile))
    out += entry(323, 4, 1, long_(tile))
    out += entry(324, 4, count, long_(offsets_offset))
    out += entry(325, 4, count, long_(counts_offset))
    out += struct.pack("<I", 0)
    out += struct.pack("<HHH", 8, 8, 8)
    out += b"".join(struct.pack("<I", o) for o in tile_offsets)
    out += b"".join(struct.pack("<I", len(t)) for t in tiles)
    out += b"".join(tiles)
    return bytes(out)


def test_slide_file():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "slide.tif")
        with open(path, "wb") as f:
            f.write(tiled_rgb_tiff(48, 32, 16))
        layout = dcmnorm.describe_slide_file(path)
        assert layout["vendor"]["format"] == "tiff", layout["vendor"]
        assert len(layout["levels"]) == 1
        out = os.path.join(tmp, "dicom")
        # the file records no pixel size, which the WSI IOD requires: refused unless given
        try:
            dcmnorm.convert_slide_file(path, os.path.join(tmp, "refused"), None, "htj2k")
        except dcmnorm.DcmnormError as error:
            assert "PixelSpacing" in str(error), error
        else:
            raise AssertionError("expected DcmnormError")
        result = dcmnorm.convert_slide_file(
            path, out, {"PatientID": "SLIDE1", "PixelSpacing": "0.00025"}, "htj2k"
        )
        assert result["format"] == "tiff"
        assert len(result["instances"]) == 1
        instance = result["instances"][0]
        assert instance["kind"] == "VOLUME", instance
        assert instance["numberOfFrames"] == 6, instance
        assert instance["transferSyntaxUid"] == "1.2.840.10008.1.2.4.201", instance
        dicom = dcmnorm.describe_wsi_layout([instance["path"]])
        assert len(dicom["levels"]) == 1
        try:
            dcmnorm.convert_slide_file(path, out, None, "webp")
        except dcmnorm.DcmnormError:
            pass
        else:
            raise AssertionError("expected DcmnormError")


def test_segmentations():
    """Against test/files/seg/expected.json: pydicom's reading of the files there (make.py)."""
    with open(fixture("seg/expected.json")) as f:
        expected = json.load(f)
    for name, want in expected.items():
        path = fixture("seg/%s.dcm" % name)
        description = json.loads(dcmnorm.read_segmentation(path))
        assert description["type"] == want["type"], name
        assert description["sopInstanceUid"] == want["sopInstanceUid"], name
        assert description["numberOfFrames"] == len(want["frames"]), name
        order = list(reversed(range(len(want["frames"]))))
        pixels = dcmnorm.read_segmentation_frames(path, order)
        size = description["rows"] * description["columns"] * description["bytesPerPixel"]
        assert len(pixels) == size * len(order), name
        for at, frame in enumerate(order):
            got = sha256(pixels[at * size:(at + 1) * size])
            assert got == want["frames"][frame]["sha256"], (name, frame)
        # Written from its description, and read again.
        order.reverse()
        pixels = dcmnorm.read_segmentation_frames(path, order)
        written = dcmnorm.write_segmentation(description, [], pixels)
        assert written.sop_instance_uid == want["sopInstanceUid"], name
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "seg.dcm")
            to_file = dcmnorm.write_segmentation(json.dumps(description), [], pixels, out)
            assert to_file.data is None
            with open(out, "rb") as f:
                assert len(f.read()) == len(written.data), name
            assert dcmnorm.read_segmentation_frames(out, order) == pixels, name
            assert json.loads(dcmnorm.read_segmentation(out))["planes"] == description["planes"], name
    spec = {
        "type": "labelmap", "layout": "planes", "segments": [{"number": 1, "label": "Lesion"}],
        "planes": [{"source": 0}], "frames": {"plane": [0]},
    }
    written = dcmnorm.write_segmentation(spec, [fixture("mr_small.dcm")], bytes(64 * 64))
    assert written.series_instance_uid.startswith("2.25.")
    for call, words in (
        (lambda: dcmnorm.read_segmentation(fixture("ct.dcm")), "not a segmentation"),
        (lambda: dcmnorm.write_segmentation(spec, [], b""), "is missing"),
        (lambda: dcmnorm.write_segmentation(spec, [fixture("mr_small.dcm")], b"123"), "3 bytes"),
        (lambda: dcmnorm.read_segmentation_frames(fixture("seg/binary.dcm"), [99]), "no frame 99"),
    ):
        try:
            call()
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")


def test_slide_annotations():
    with open(fixture("ann/expected.json")) as f:
        expected = json.load(f)
    slide = fixture("wsi_synth/pyramid_l0_jpeg.dcm")
    for name in ("flat.dcm", "space.dcm"):
        found = dcmnorm.read_annotations(fixture(f"ann/{name}"))
        assert list(found.points) == expected[name]["points"]
        assert list(found.offsets) == expected[name]["offsets"]
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "ann.dcm")
            dcmnorm.write_annotations(found.json, [slide], found.points, found.offsets, out)
            again = dcmnorm.read_annotations(out)
        assert json.loads(again.json)["groups"] == json.loads(found.json)["groups"]
        assert again.points == found.points
        for call, words in (
            (lambda: dcmnorm.read_annotations(fixture("ct.dcm")), "not slide annotations"),
            (lambda: dcmnorm.write_annotations(found.json, [slide], found.points, found.offsets[1:]), "offsets"),
        ):
            try:
                call()
            except dcmnorm.DcmnormError as error:
                assert words in str(error), str(error)
            else:
                raise AssertionError("expected DcmnormError")


def test_parametric_maps():
    """Against test/files/pm/expected.json: pydicom's reading of the files there (make.py)."""
    same = lambda a, b: len(a) == len(b) and all(x == y or (x != x and y != y) for x, y in zip(a, b))
    nan = float("nan")
    with open(fixture("pm/expected.json")) as f:
        expected = json.load(f)
    for name in ("integer", "table"):
        path = fixture("pm/%s.dcm" % name)
        frames = [frame[0] for frame in expected[name]["frames"]]
        description = json.loads(dcmnorm.read_parametric_map(path))
        assert description["numberOfFrames"] == len(frames), name
        order = list(reversed(range(len(frames))))
        values = dcmnorm.read_parametric_map_frames(path, 0, order)
        assert values.typecode == "f"
        want = [nan if v is None else v for frame in reversed(frames) for v in frame]
        assert same(values, array.array("f", want)), name
    assert json.loads(dcmnorm.read_parametric_map(fixture("pm/two.dcm")))["maps"][1]["name"] == "T1 Map"

    image = fixture("mr_small.dcm")
    spec = {
        "layout": "planes", "planes": [{"source": 0}], "frames": {"plane": [0]}, "stored": "double",
        "maps": [{"name": "Fat fraction", "unit": {
            "codeValue": "%", "codingSchemeDesignator": "UCUM", "codeMeaning": "percent"}}],
    }
    values = [i / 8 - 3 for i in range(64 * 64)]
    values[7] = nan
    with tempfile.TemporaryDirectory() as folder:
        out = os.path.join(folder, "pm.dcm")
        for given in (values, array.array("d", values), array.array("f", values)):
            dcmnorm.write_parametric_map(spec, [image], given, out)
            assert same(dcmnorm.read_parametric_map_frames(out, 0, [0]), values)
            assert json.loads(dcmnorm.read_parametric_map(out))["maps"][0]["unit"]["codeValue"] == "%"
        try:
            import numpy  # optional
        except ImportError:
            numpy = None
        if numpy is not None:
            table = numpy.array(values).reshape(64, 64)
            for given in (table, table.astype(">f8"), table.astype(">f4"), table.T.copy().T, table[::1, ::1]):
                dcmnorm.write_parametric_map(spec, [image], given, out)
                assert same(dcmnorm.read_parametric_map_frames(out, 0, [0]), values), given.dtype
            whole = numpy.arange(64 * 64, dtype=">i2").reshape(64, 64)
            dcmnorm.write_parametric_map(spec, [image], whole, out)
            assert same(dcmnorm.read_parametric_map_frames(out, 0, [0]), list(range(64 * 64)))
    assert dcmnorm.write_parametric_map(json.dumps(spec), [image], values).data[128:132] == b"DICM"
    for call, words in (
        (lambda: dcmnorm.read_parametric_map(image), "not a parametric map"),
        (lambda: dcmnorm.write_parametric_map(spec, [image], [1.0, 2.0]), "2 values"),
        (lambda: dcmnorm.read_parametric_map_frames(fixture("pm/two.dcm"), 2, [0]), "no map 2"),
        (lambda: dcmnorm.read_parametric_map_frames(fixture("pm/two.dcm"), 0, [99]), "no frame 99"),
    ):
        try:
            call()
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")


def test_cad_reports():
    density = {"codeValue": "129793001", "codingSchemeDesignator": "SCT", "codeMeaning": "Mammography breast density"}
    spec = {
        "algorithm": {"name": "Finder", "version": "1.0"}, "detections": [{"finding": density}],
        "findings": [{"finding": density, "image": 0, "center": [10, 20], "certainty": 75}],
    }
    image = fixture("dx.dcm")
    with tempfile.TemporaryDirectory() as folder:
        out = os.path.join(folder, "cad.dcm")
        written = dcmnorm.write_cad_report(spec, [image], out)
        text = dcmnorm.read_cad_report(out)
    report = json.loads(text)
    assert report["sopInstanceUid"] == written.sop_instance_uid
    assert report["findings"][0]["center"] == [10, 20]
    assert dcmnorm.write_cad_report(text, []).data[128:132] == b"DICM"
    for call, words in (
        (lambda: dcmnorm.write_cad_report(dict(spec, detections=[]), [image]), "detections is missing"),
        (lambda: dcmnorm.read_cad_report(image), "not a Mammography CAD SR"),
    ):
        try:
            call()
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")


def test_surface_segmentations():
    spec = {"segments": [{"number": 1, "label": "Body"}], "surfaces": [{"segment": 1, "points": 4, "triangles": 4}]}
    points = [0, 0, 0, 10, 0, 0, 0, 10, 0, 0, 0, 10]
    triangles = [0, 2, 1, 0, 1, 3, 0, 3, 2, 1, 2, 3]
    image = fixture("mr_small.dcm")
    with tempfile.TemporaryDirectory() as folder:
        out = os.path.join(folder, "surface.dcm")
        dcmnorm.write_surface_segmentation(spec, [image], points, triangles, out)
        found = dcmnorm.read_surface_segmentation(out)
    assert list(found.points) == points and list(found.triangles) == triangles
    assert found.points.typecode == "f"
    assert json.loads(found.json)["surfaces"][0]["finiteVolume"] == "YES"
    again = dcmnorm.write_surface_segmentation(found.json, [], found.points, found.triangles)
    assert again.data[128:132] == b"DICM"
    for call, words in (
        (lambda: dcmnorm.read_surface_segmentation(image), "not a surface segmentation"),
        (lambda: dcmnorm.write_surface_segmentation(spec, [image], points, triangles[3:]), "triangles"),
    ):
        try:
            call()
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")


def test_structure_sets():
    found = dcmnorm.read_structure_set(fixture("rtstruct.dcm"))
    description = json.loads(found.json)
    assert description["contours"]["roi"] == [1, 1, 1, 2, 3]
    assert len(found.points) == 3 * found.offsets[-1]
    for points, offsets in ((found.points, found.offsets), (list(found.points), list(found.offsets))):
        written = dcmnorm.write_structure_set(description, [], points, offsets)
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "set.dcm")
            with open(out, "wb") as f:
                f.write(written.data)
            again = dcmnorm.read_structure_set(out)
        assert json.loads(again.json)["contours"] == description["contours"]
        # The file repeats the first point of its three closed lines at their end.
        assert again.offsets[-1] == found.offsets[-1] - 3
    for call, words in (
        (lambda: dcmnorm.read_structure_set(fixture("ct.dcm")), "not an RT Structure Set"),
        (lambda: dcmnorm.write_structure_set(description, [], found.points[3:], found.offsets), "offsets"),
    ):
        try:
            call()
        except dcmnorm.DcmnormError as error:
            assert words in str(error), str(error)
        else:
            raise AssertionError("expected DcmnormError")


def test_edit_wsi():
    folder = os.path.join(os.path.dirname(__file__), "..", "..", "..", "test", "files", "wsi_synth")
    names = ["pyramid_l0_jpeg.dcm", "pyramid_l1_jpeg.dcm", "pyramid_l2_native.dcm"]
    paths = [os.path.join(folder, name) for name in names]
    with tempfile.TemporaryDirectory() as tmp:
        label = os.path.join(tmp, "label.dcm")
        dcmnorm.edit_tags(paths[2], label, set={"ImageType": "ORIGINAL\\PRIMARY\\LABEL\\NONE"})
        out = os.path.join(tmp, "out")
        result = dcmnorm.edit_wsi(
            paths[:2] + [label],
            out,
            redact=[{"x": 480, "y": 480, "width": 64, "height": 64}],
            redact_color=[0, 200, 40],
            drop=["LABEL"],
            set={"ContainerIdentifier": "C1", "IssuerOfTheContainerIdentifierSequence": ""},
            remove=["BarcodeValue"],
        )
        files = result["files"]
        assert [file["tilesRedacted"] for file in files] == [4, 4, 0], files
        assert files[2]["dropped"] and files[2]["output"] is None, files
        assert sorted(os.listdir(out)) == names[:2]
        tags = dcmnorm.read_tags(files[1]["output"], ["ContainerIdentifier"])
        assert "C1" in str(tags), tags
        # a path into a sequence, which edit_tags takes too
        nested = os.path.join(tmp, "nested.dcm")
        path = "SpecimenDescriptionSequence.SpecimenIdentifier"
        dcmnorm.edit_tags(paths[1], nested, remove=[path])
        before = dcmnorm.read_json(paths[1])
        assert "SYNTH-SPECIMEN-1" in str(before)
        after = str(dcmnorm.read_json(nested))
        assert "SYNTH-SPECIMEN-1" not in after
        try:
            dcmnorm.edit_wsi(paths, os.path.join(tmp, "no"), redact=[{"x": 5000, "y": 0, "width": 1, "height": 1}])
        except dcmnorm.DcmnormError as error:
            assert "covers no pixel" in str(error), error
        else:
            raise AssertionError("expected DcmnormError")


def main():
    for name, test in sorted(globals().items()):
        if name.startswith("test_") and callable(test):
            test()
    print("frame, registration, segmentation, parametric map, WSI layout and slide file tests passed")


if __name__ == "__main__":
    main()
