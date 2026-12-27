"""Makes the segmentation fixtures of this folder and expected.json, with highdicom 0.29 and pydicom 3.

    python3 test/files/seg/make.py

Every pixel and every name is made up here. The pixels in expected.json are what pydicom reads
back from the written files, not what was put in, so the tests compare two readers. Making them
again changes the instance UIDs only through UID() below, which counts: the files come out the same.
"""

import copy
import hashlib
import json
from pathlib import Path

import highdicom as hd
import numpy as np
import pydicom
from highdicom.seg import SegmentDescription, Segmentation
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.sr.codedict import codes
from pydicom.uid import ExplicitVRLittleEndian

HERE = Path(__file__).parent
ROWS, COLUMNS, SLICES = 33, 35, 5
RLE = "1.2.840.10008.1.2.5"
DEFLATED = "1.2.840.10008.1.2.1.99"
counter = 0


def uid():
    global counter
    counter += 1
    return f"1.2.826.0.1.3680043.10.1561.{counter}"


def source(sop_class, modality, slices, geometry):
    study, series, frame_of_reference = uid(), uid(), uid()
    out = []
    for i in range(slices):
        d = Dataset()
        d.file_meta = FileMetaDataset()
        d.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        d.file_meta.MediaStorageSOPClassUID = d.SOPClassUID = sop_class
        d.file_meta.MediaStorageSOPInstanceUID = d.SOPInstanceUID = uid()
        d.PatientName, d.PatientID, d.PatientBirthDate, d.PatientSex = "SYNTHETIC^SEG", "SYN-SEG", "", "O"
        d.StudyInstanceUID, d.SeriesInstanceUID, d.Modality = study, series, modality
        d.StudyDate, d.StudyTime, d.AccessionNumber, d.StudyID = "20261201", "101500", "", "1"
        d.ReferringPhysicianName, d.SeriesNumber, d.InstanceNumber = "", 1, i + 1
        if geometry:
            d.FrameOfReferenceUID, d.PositionReferenceIndicator = frame_of_reference, ""
            d.ImagePositionPatient = [-10.5, 20.25, 100 + i * 2.5]
            d.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
            d.PixelSpacing, d.SliceThickness = [0.8, 0.7], 2.5
        else:
            d.PatientOrientation = ["L", "F"]
        d.Rows, d.Columns = ROWS, COLUMNS
        d.BitsAllocated, d.BitsStored, d.HighBit, d.PixelRepresentation = 8, 8, 7, 0
        d.SamplesPerPixel, d.PhotometricInterpretation = 1, "MONOCHROME2"
        d.PixelData = np.zeros((ROWS, COLUMNS), np.uint8).tobytes() + b"\0"
        out.append(d)
    return out


def describe(number, label, color=None, algorithm="MANUAL", tracking=True):
    extra = {}
    if color:
        extra["display_color"] = hd.color.CIELabColor.from_rgb(*color)
    if algorithm != "MANUAL":
        extra["algorithm_identification"] = hd.AlgorithmIdentificationSequence(
            name="synthetic-model", version="1.2", family=codes.DCM.ArtificialIntelligence
        )
    if tracking:
        extra["tracking_id"], extra["tracking_uid"] = f"track-{number}", uid()
    return SegmentDescription(
        segment_number=number,
        segment_label=label,
        segmented_property_category=codes.SCT.Organ,
        segmented_property_type=codes.SCT.Liver if number == 1 else codes.SCT.Spleen,
        algorithm_type=algorithm,
        **extra,
    )


def write(name, images, pixels, kind, segments, change=None, **options):
    seg = Segmentation(
        source_images=images,
        pixel_array=pixels,
        segmentation_type=kind,
        segment_descriptions=segments,
        series_instance_uid=uid(),
        series_number=9,
        sop_instance_uid=uid(),
        instance_number=1,
        manufacturer="synthetic",
        manufacturer_model_name="make.py",
        software_versions="1",
        device_serial_number="1",
        content_label="SYNTHETIC",
        content_description=name,
        **options,
    )
    for tag in ("ContentDate", "SeriesDate", "InstanceCreationDate"):
        if tag in seg:
            setattr(seg, tag, "20261201")
    for tag in ("ContentTime", "SeriesTime", "InstanceCreationTime"):
        if tag in seg:
            setattr(seg, tag, "101500")
    # highdicom makes the dimension organization's UID itself.
    fresh = uid()
    seg.DimensionOrganizationSequence[0].DimensionOrganizationUID = fresh
    for item in seg.DimensionIndexSequence:
        item.DimensionOrganizationUID = fresh
    for item in seg.get("ContributingEquipmentSequence", []):
        item.ContributionDateTime = "20261201101500"
    if change:
        change(seg)
    seg.save_as(HERE / f"{name}.dcm")
    return name


def deflated(name, new):
    """`name` with its whole data set deflated."""
    ds = pydicom.dcmread(HERE / f"{name}.dcm")
    ds.file_meta.TransferSyntaxUID = DEFLATED
    ds.save_as(HERE / f"{new}.dcm")
    return new


def as_cine(seg, labels):
    """highdicom writes no segmentation of a multi-frame image without a frame of reference: its frames are put in here."""
    item, frames, items = seg.PerFrameFunctionalGroupsSequence[0], [], []
    for segment in (1, 2):
        for k, frame in enumerate(labels):
            if not (frame == segment).any():
                continue
            one = copy.deepcopy(item)
            one.SegmentIdentificationSequence[0].ReferencedSegmentNumber = segment
            one.DerivationImageSequence[0].SourceImageSequence[0].ReferencedFrameNumber = k + 1
            del one.FrameContentSequence
            items.append(one)
            frames.append(frame == segment)
    for item in seg.iterall():
        if item.tag == 0x00081150:
            item.value = "1.2.840.10008.5.1.4.1.1.3.1"
    for item in items:
        item.DerivationImageSequence[0].SourceImageSequence[0].ReferencedSOPClassUID = "1.2.840.10008.5.1.4.1.1.3.1"
    seg.PerFrameFunctionalGroupsSequence = items
    seg.NumberOfFrames = len(frames)
    seg.PixelData = np.packbits(np.stack(frames), bitorder="little").tobytes()
    seg.PixelData += b"\0" * (len(seg.PixelData) % 2)


def macro(ds, i, name):
    own = ds.PerFrameFunctionalGroupsSequence[i : i + 1] if "PerFrameFunctionalGroupsSequence" in ds else []
    for item in [*own, *ds.get("SharedFunctionalGroupsSequence", [])]:
        if name in item and len(item[name].value):
            return item[name].value[0]
    return None


def expected(name):
    ds = pydicom.dcmread(HERE / f"{name}.dcm")
    pixels = ds.pixel_array.reshape(int(ds.get("NumberOfFrames", 1)), ds.Rows, ds.Columns)
    frames = []
    for i, frame in enumerate(pixels):
        segment = macro(ds, i, "SegmentIdentificationSequence")
        position = macro(ds, i, "PlanePositionSequence")
        derivation = macro(ds, i, "DerivationImageSequence")
        image = derivation.SourceImageSequence[0] if derivation else None
        frames.append(
            {
                "segment": int(segment.ReferencedSegmentNumber) if segment else None,
                "position": [float(v) for v in position.ImagePositionPatient] if position else None,
                "source": str(image.ReferencedSOPInstanceUID) if image else None,
                "sourceFrame": int(image.get("ReferencedFrameNumber", 1)) - 1 if image else None,
                "sha256": hashlib.sha256(frame.tobytes()).hexdigest(),
                "sum": int(frame.sum()),
            }
        )
    return {
        "type": str(ds.SegmentationType).lower(),
        "sopInstanceUid": str(ds.SOPInstanceUID),
        "transferSyntaxUid": str(ds.file_meta.TransferSyntaxUID),
        "rows": int(ds.Rows),
        "columns": int(ds.Columns),
        "bytesPerPixel": int(pixels.dtype.itemsize),
        "segments": {int(s.SegmentNumber): str(s.SegmentLabel) for s in ds.SegmentSequence},
        "frames": frames,
    }


def main():
    ct = source("1.2.840.10008.5.1.4.1.1.2", "CT", SLICES, True)
    labels = np.zeros((SLICES, ROWS, COLUMNS), np.uint8)
    labels[0:2, 5:20, 7:18] = 1
    labels[4, 6:9, 34] = 1  # the last column; slices 2 and 3 have no segment 1
    labels[1:3, 22:33, 3:33] = 2  # the last row
    two = [describe(1, "Liver", (220, 40, 40)), describe(2, "Spleen", (40, 90, 200), "AUTOMATIC", tracking=False)]
    overlapping = np.stack([labels == 1, labels == 2], -1)
    overlapping[1, 10:30, 10:15, :] = True
    fraction = np.zeros((SLICES, ROWS, COLUMNS, 1), np.float32)
    fraction[1:4, 3:30, 4:31, 0] = np.linspace(0, 1, 27, dtype=np.float32)
    names = [
        write("binary", ct, labels, "BINARY", two),
        deflated("binary", "binary_deflated"),
        write("overlap", ct, overlapping, "BINARY", two),
        write("fractional", ct, fraction, "FRACTIONAL", two[:1], max_fractional_value=200, fractional_type="PROBABILITY"),
        write("labelmap", ct, labels, "LABELMAP", two),
        write("labelmap_rle", ct, labels, "LABELMAP", two, transfer_syntax_uid=RLE),
    ]
    sparse = [describe(1, "Liver"), describe(300, "Spleen")]
    high = labels.astype(np.uint16)
    high[high == 2] = 300
    names.append(write("labelmap16", ct, high, "LABELMAP", sparse))
    dx = source("1.2.840.10008.5.1.4.1.1.1.1", "DX", 1, False)
    names.append(write("xray", dx, labels[1:2], "BINARY", two))
    us = source("1.2.840.10008.5.1.4.1.1.6.1", "US", 1, False)
    names.append(write("cine", us, labels[:1], "BINARY", two, change=lambda seg: as_cine(seg, labels)))
    (HERE / "expected.json").write_text(json.dumps({n: expected(n) for n in names}, indent=1) + "\n")


if __name__ == "__main__":
    main()
