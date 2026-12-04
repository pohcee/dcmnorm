"""Regenerates the synthetic VL Whole Slide Microscopy fixtures in this directory (no patient data).

Every pixel is a pure function of its position in the total pixel matrix, so the tests in
src/dicom_io/region_tests.rs know exactly what a correctly stitched image holds at any
coordinate. See README.md for what each file exercises. Deterministic: rerunning produces
byte-identical files. Needs pydicom 2.4+, numpy and Pillow (no network access):

    python3 test/files/wsi_synth/make_fixtures.py
"""

import io
from pathlib import Path

import numpy as np
from PIL import Image
from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
from pydicom.encaps import encapsulate
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian, JPEGBaseline8Bit

HERE = Path(__file__).resolve().parent
WSI_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6"
UID_ROOT = "2.25.4242424242"  # fixed so regeneration is byte-identical
STUDY_UID = f"{UID_ROOT}.1"
PYRAMID_SERIES_UID = f"{UID_ROOT}.2"
FRAME_OF_REFERENCE_UID = f"{UID_ROOT}.3"

# Pyramid geometry: base 1000x750 with 256px tiles (4x3 tiles, last column 232 wide, last row
# 238 tall), level 1 at 1/2 (500x375, 2x2 tiles of 256), level 2 at 1/4 (250x188, 2x2 tiles of
# 128) - none of the tile sizes divide their matrix evenly.
BASE_W, BASE_H = 1000, 750
PIXEL_SPACING_MM = 0.0005  # 0.5 um/px at the base level

# Solid markers in base-level coordinates (x0, y0, x1, y1 exclusive) and their RGB colors. Each
# sits somewhere a misplaced tile would show: across the x=256 tile boundary, across the y=512
# boundary, and inside the bottom-right partial edge tile.
MARKERS = [
    ((232, 40, 280, 88), (0, 0, 255)),  # blue, straddles the L0 column boundary at x=256
    ((480, 480, 544, 544), (220, 0, 0)),  # red, straddles the L0 row boundary at y=512
    ((900, 680, 964, 740), (0, 200, 0)),  # green, inside the partial bottom-right tile
]


def tissue_rgb(w, h):
    """A tissue-like H&E-ish base image: near-white glass, pink stroma blobs with a left-to-right
    gradient, a lattice of purple 'nuclei', and the solid MARKERS on top."""
    y, x = np.mgrid[0:h, 0:w].astype(np.float64)
    img = np.empty((h, w, 3), dtype=np.float64)
    img[...] = (238, 234, 242)  # glass background
    blobs = [(320, 300, 260, 180), (700, 420, 230, 260), (150, 620, 140, 90)]
    tissue = np.zeros((h, w), dtype=bool)
    for cx, cy, rx, ry in blobs:
        tissue |= ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1.0
    grad = x / (w - 1)
    stroma = np.stack([225 - 30 * grad, 140 + 20 * grad, 185 + 10 * grad], axis=-1)
    img[tissue] = stroma[tissue]
    nuclei = tissue & (((x % 37) - 18) ** 2 + ((y % 29) - 14) ** 2 <= 36)
    img[nuclei] = (110, 60, 150)
    for (x0, y0, x1, y1), color in MARKERS:
        img[y0:y1, x0:x1] = color
    return np.clip(np.rint(img), 0, 255).astype(np.uint8)


def exact_rgb(w, h):
    """Position-coded RGB for the uncompressed sparse fixture: R = x mod 256, G = y mod 256,
    B = (x + 2y) // 16 mod 256 - every pixel identifies its own (x, y)."""
    y, x = np.mgrid[0:h, 0:w]
    return np.stack([x % 256, y % 256, ((x + 2 * y) // 16) % 256], axis=-1).astype(np.uint8)


def exact_mono(w, h, plane):
    """Position-coded grayscale for the monochrome two-focal-plane fixture: (x + 3y) mod 251,
    inverted (255 - v) on focal plane 1."""
    y, x = np.mgrid[0:h, 0:w]
    v = ((x + 3 * y) % 251).astype(np.uint8)
    return v if plane == 0 else (255 - v).astype(np.uint8)


def tile_of(image, x0, y0, tw, th, junk):
    """The tw x th tile whose top-left is (x0, y0); the part past the matrix edge is `junk`
    (real scanners pad edge tiles too - a correct reader never shows it), or, with
    junk="edge", the last row/column repeated - what a JPEG tile needs so the padding doesn't
    bleed into the real pixels through the 8x8 blocks and chroma subsampling."""
    h, w = image.shape[:2]
    x1, y1 = min(x0 + tw, w), min(y0 + th, h)
    part = image[y0:y1, x0:x1]
    if isinstance(junk, str) and junk == "edge":
        pad = ((0, th - (y1 - y0)), (0, tw - (x1 - x0))) + ((0, 0),) * (image.ndim - 2)
        return np.pad(part, pad, mode="edge")
    shape = (th, tw) + image.shape[2:]
    tile = np.empty(shape, dtype=np.uint8)
    tile[...] = junk
    tile[: y1 - y0, : x1 - x0] = part
    return tile


def jpeg_422(tile):
    buffer = io.BytesIO()
    Image.fromarray(tile, "RGB").save(buffer, format="JPEG", quality=92, subsampling=1)
    return buffer.getvalue()


def code(value, scheme, meaning):
    item = Dataset()
    item.CodeValue = value
    item.CodingSchemeDesignator = scheme
    item.CodeMeaning = meaning
    return item


def specimen():
    item = Dataset()
    item.SpecimenIdentifier = "SYNTH-SPECIMEN-1"
    item.SpecimenUID = f"{UID_ROOT}.4"
    item.IssuerOfTheSpecimenIdentifierSequence = Sequence([])
    item.SpecimenPreparationSequence = Sequence([])
    return item


def optical_path():
    item = Dataset()
    item.OpticalPathIdentifier = "1"
    item.IlluminationTypeCodeSequence = Sequence([code("111744", "DCM", "Brightfield illumination")])
    item.IlluminationColorCodeSequence = Sequence([code("414298005", "SCT", "Full Spectrum")])
    return item


def base_dataset(sop_uid, series_uid, transfer_syntax):
    meta = FileMetaDataset()
    meta.TransferSyntaxUID = transfer_syntax
    meta.MediaStorageSOPClassUID = WSI_SOP_CLASS
    meta.MediaStorageSOPInstanceUID = sop_uid
    meta.ImplementationClassUID = f"{UID_ROOT}.99"
    ds = FileDataset(None, {}, file_meta=meta, preamble=b"\0" * 128)
    ds.is_little_endian = True
    ds.is_implicit_VR = False
    ds.SOPClassUID = WSI_SOP_CLASS
    ds.SOPInstanceUID = sop_uid
    ds.StudyInstanceUID = STUDY_UID
    ds.SeriesInstanceUID = series_uid
    ds.FrameOfReferenceUID = FRAME_OF_REFERENCE_UID
    ds.StudyDate = ds.SeriesDate = ds.ContentDate = ds.AcquisitionDate = "20260101"
    ds.StudyTime = ds.SeriesTime = ds.ContentTime = ds.AcquisitionTime = "120000"
    ds.AcquisitionDateTime = "20260101120000"
    ds.Modality = "SM"
    ds.Manufacturer = "dcmnorm synthetic"
    ds.PatientName = "SYNTHETIC^SLIDE"
    ds.PatientID = "SYNTH-WSI"
    ds.StudyID = "1"
    ds.SeriesNumber = 1
    ds.AccessionNumber = ""
    ds.ReferringPhysicianName = ""
    ds.PatientBirthDate = ""
    ds.PatientSex = ""
    ds.ContainerIdentifier = "SYNTH-SLIDE-1"
    ds.IssuerOfTheContainerIdentifierSequence = Sequence([])
    ds.ContainerTypeCodeSequence = Sequence([code("433466003", "SCT", "Microscope slide")])
    ds.SpecimenDescriptionSequence = Sequence([specimen()])
    ds.VolumetricProperties = "VOLUME"
    ds.BurnedInAnnotation = "NO"
    ds.SpecimenLabelInImage = "NO"
    ds.FocusMethod = "AUTO"
    ds.ExtendedDepthOfField = "NO"
    ds.ImagedVolumeWidth = BASE_W * PIXEL_SPACING_MM
    ds.ImagedVolumeHeight = BASE_H * PIXEL_SPACING_MM
    ds.ImagedVolumeDepth = 0.001
    ds.NumberOfOpticalPaths = 1
    ds.OpticalPathSequence = Sequence([optical_path()])
    ds.ImageOrientationSlide = [0, -1, 0, -1, 0, 0]
    origin = Dataset()
    origin.XOffsetInSlideCoordinateSystem = 20.0
    origin.YOffsetInSlideCoordinateSystem = 40.0
    ds.TotalPixelMatrixOriginSequence = Sequence([origin])
    ds.PositionReferenceIndicator = "SLIDE_CORNER"
    ds.AcquisitionContextSequence = Sequence([])
    ds.BitsAllocated = 8
    ds.BitsStored = 8
    ds.HighBit = 7
    ds.PixelRepresentation = 0
    return ds


def shared_groups(spacing_mm, thickness_mm=0.001):
    measures = Dataset()
    measures.PixelSpacing = [spacing_mm, spacing_mm]
    measures.SliceThickness = thickness_mm
    measures.SpacingBetweenSlices = thickness_mm
    path_id = Dataset()
    path_id.OpticalPathIdentifier = "1"
    group = Dataset()
    group.PixelMeasuresSequence = Sequence([measures])
    group.OpticalPathIdentificationSequence = Sequence([path_id])
    return group


def set_geometry(ds, total_w, total_h, tile_w, tile_h, frames, image_type, organization):
    ds.ImageType = image_type
    ds.TotalPixelMatrixColumns = total_w
    ds.TotalPixelMatrixRows = total_h
    if "TotalPixelMatrixFocalPlanes" not in ds:
        ds.TotalPixelMatrixFocalPlanes = 1
    ds.Columns = tile_w
    ds.Rows = tile_h
    ds.NumberOfFrames = frames
    ds.DimensionOrganizationType = organization
    dim = Dataset()
    dim.DimensionOrganizationUID = f"{ds.SOPInstanceUID}.1"
    ds.DimensionOrganizationSequence = Sequence([dim])


def set_color(ds, photometric):
    ds.SamplesPerPixel = 3
    ds.PhotometricInterpretation = photometric
    ds.PlanarConfiguration = 0


def set_mono(ds):
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.PresentationLUTShape = "IDENTITY"


def tiles_full(image, tw, th, junk):
    """TILED_FULL order: column position fastest, then row."""
    h, w = image.shape[:2]
    for ty in range(0, h, th):
        for tx in range(0, w, tw):
            yield tile_of(image, tx, ty, tw, th, junk)


def save(ds, name):
    ds.save_as(HERE / name, write_like_original=False)
    print(f"{name}: {(HERE / name).stat().st_size} bytes")


def make_pyramid():
    base = tissue_rgb(BASE_W, BASE_H)
    levels = [
        # (file, width, height, tile size, transfer syntax, image type)
        ("pyramid_l0_jpeg.dcm", BASE_W, BASE_H, 256, JPEGBaseline8Bit, ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"]),
        ("pyramid_l1_jpeg.dcm", 500, 375, 256, JPEGBaseline8Bit, ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"]),
        ("pyramid_l2_native.dcm", 250, 188, 128, ExplicitVRLittleEndian, ["DERIVED", "PRIMARY", "VOLUME", "RESAMPLED"]),
    ]
    for index, (name, w, h, tile, ts, image_type) in enumerate(levels):
        if (w, h) == (BASE_W, BASE_H):
            image = base
        else:
            image = np.asarray(Image.fromarray(base).resize((w, h), Image.BOX))
        ds = base_dataset(f"{UID_ROOT}.10.{index}", PYRAMID_SERIES_UID, ts)
        ds.InstanceNumber = index + 1
        ds.PyramidUID = f"{UID_ROOT}.5"
        junk = "edge" if ts == JPEGBaseline8Bit else (255, 0, 255)
        tiles = list(tiles_full(image, tile, tile, junk=junk))
        set_geometry(ds, w, h, tile, tile, len(tiles), image_type, "TILED_FULL")
        ds.SharedFunctionalGroupsSequence = Sequence([shared_groups(PIXEL_SPACING_MM * BASE_W / w)])
        if ts == JPEGBaseline8Bit:
            set_color(ds, "YBR_FULL_422")
            ds.LossyImageCompression = "01"
            ds.LossyImageCompressionMethod = "ISO_10918_1"
            ds.LossyImageCompressionRatio = 10
            ds.PixelData = encapsulate([jpeg_422(t) for t in tiles], has_bot=True)
            ds["PixelData"].VR = "OB"
            ds["PixelData"].is_undefined_length = True
        else:
            set_color(ds, "RGB")
            ds.PixelData = b"".join(t.tobytes() for t in tiles)
        save(ds, name)


def make_sparse():
    w, h, tile = 520, 330, 128
    image = exact_rgb(w, h)
    missing = {(1, 1), (4, 0), (2, 2)}
    positions = [
        (tx * tile, ty * tile)
        for ty in range((h + tile - 1) // tile)
        for tx in range((w + tile - 1) // tile)
        if (tx, ty) not in missing
    ]
    positions.append((192, 0))  # an off-grid tile overlapping tiles (1,0) and (2,0)
    order = np.random.default_rng(7).permutation(len(positions))  # frames in scrambled order
    positions = [positions[i] for i in order]
    ds = base_dataset(f"{UID_ROOT}.20", f"{UID_ROOT}.21", ExplicitVRLittleEndian)
    ds.InstanceNumber = 1
    image_type = ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"]
    set_geometry(ds, w, h, tile, tile, len(positions), image_type, "TILED_SPARSE")
    set_color(ds, "RGB")
    ds.SharedFunctionalGroupsSequence = Sequence([shared_groups(PIXEL_SPACING_MM)])
    per_frame = []
    for x0, y0 in positions:
        pos = Dataset()
        pos.ColumnPositionInTotalImagePixelMatrix = x0 + 1  # 1-based
        pos.RowPositionInTotalImagePixelMatrix = y0 + 1
        pos.XOffsetInSlideCoordinateSystem = round(20.0 + y0 * PIXEL_SPACING_MM, 6)
        pos.YOffsetInSlideCoordinateSystem = round(40.0 + x0 * PIXEL_SPACING_MM, 6)
        pos.ZOffsetInSlideCoordinateSystem = 0.0
        item = Dataset()
        item.PlanePositionSlideSequence = Sequence([pos])
        per_frame.append(item)
    ds.PerFrameFunctionalGroupsSequence = Sequence(per_frame)
    ds.PixelData = b"".join(
        tile_of(image, x0, y0, tile, tile, (255, 0, 255)).tobytes() for x0, y0 in positions
    )
    save(ds, "sparse_native.dcm")


def make_mono_focal_planes():
    w, h, tile = 300, 200, 64
    ds = base_dataset(f"{UID_ROOT}.30", f"{UID_ROOT}.31", ExplicitVRLittleEndian)
    ds.InstanceNumber = 1
    ds.TotalPixelMatrixFocalPlanes = 2
    ds.ImagedVolumeDepth = 0.002
    frames = []
    for plane in range(2):  # TILED_FULL: all of focal plane 0's tiles, then focal plane 1's
        frames.extend(tiles_full(exact_mono(w, h, plane), tile, tile, junk=0))
    image_type = ["ORIGINAL", "PRIMARY", "VOLUME", "NONE"]
    set_geometry(ds, w, h, tile, tile, len(frames), image_type, "TILED_FULL")
    set_mono(ds)
    ds.SharedFunctionalGroupsSequence = Sequence([shared_groups(PIXEL_SPACING_MM)])
    ds.PixelData = b"".join(t.tobytes() for t in frames)
    save(ds, "full_mono_2planes.dcm")


if __name__ == "__main__":
    make_pyramid()
    make_sparse()
    make_mono_focal_planes()
