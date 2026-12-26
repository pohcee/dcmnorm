"""Makes the slide annotation fixtures of this folder and expected.json, with highdicom 0.29 and pydicom 3.

    python3 test/files/ann/make.py

Annotations of the synthetic slide test/files/wsi_synth/pyramid_l0_jpeg.dcm, in pixels (flat.dcm) and in
millimetres (space.dcm). The points in expected.json are what highdicom reads back from the files.
"""

import json
from pathlib import Path

import highdicom as hd
import numpy as np
import pydicom
from highdicom.ann import AnnotationGroup, Measurements, MicroscopyBulkSimpleAnnotations, annread
from pydicom.sr.codedict import codes

HERE = Path(__file__).parent
ROOT = "1.2.826.0.1.3680043.10.1562."
STARS = hd.AlgorithmIdentificationSequence("Stars", codes.DCM.ArtificialIntelligence, "3.1")


def polygon(x, y, size, count):
    angle = np.arange(count) / count * 2 * np.pi
    return np.stack([x + size * np.cos(angle), y + size * np.sin(angle)], axis=1)


def group(number, label, graphic_type, shapes, dtype=np.float32, algorithm=None, **more):
    return AnnotationGroup(
        number=number, uid=f"{ROOT}9.{number}", label=label,
        annotated_property_category=codes.SCT.AnatomicalStructure, annotated_property_type=codes.SCT.Nucleus,
        graphic_type=graphic_type, graphic_data=[np.asarray(s, dtype) for s in shapes],
        algorithm_type="AUTOMATIC" if algorithm else "MANUAL", algorithm_identification=algorithm, **more)


def write(name, number, coordinates, groups):
    slide = pydicom.dcmread(HERE.parent / "wsi_synth" / "pyramid_l0_jpeg.dcm")
    written = MicroscopyBulkSimpleAnnotations(
        source_images=[slide], annotation_coordinate_type=coordinates, annotation_groups=groups,
        series_instance_uid=f"{ROOT}1.{number}", series_number=7, sop_instance_uid=f"{ROOT}2.{number}", instance_number=1,
        manufacturer="synthetic", manufacturer_model_name="make.py", software_versions="1",
        device_serial_number="1", content_label="NUCLEI", content_creator_name="Maker^A")
    for tag in ("InstanceCreationDate", "ContentDate", "SeriesDate"):
        if tag in written:
            setattr(written, tag, "20261201")
    for tag in ("InstanceCreationTime", "ContentTime", "SeriesTime"):
        if tag in written:
            setattr(written, tag, "101500")
    for equipment in written.get("ContributingEquipmentSequence", []):
        equipment.ContributionDateTime = "20261201101500"
    written.save_as(HERE / name)
    back = annread(HERE / name)
    shapes = [s for g in back.get_annotation_groups() for s in g.get_graphic_data(back.annotation_coordinate_type)]
    offsets = np.concatenate([[0], np.cumsum([len(s) for s in shapes])])
    return {"points": np.concatenate(shapes).ravel().tolist(), "offsets": offsets.tolist()}


area = Measurements(codes.SCT.Area, np.array([12.5, np.nan, 40.0], np.float32), codes.UCUM.SquareMicrometer)
flat = [
    group(1, "Nuclei", "POLYGON", [polygon(40, 40, 9.5, 7), polygon(90, 45, 6, 5), polygon(50, 90, 12, 11)],
          algorithm=STARS, measurements=[area], description="found by a program",
          display_color=hd.color.CIELabColor.from_string("red")),
    group(2, "Marks", "POINT", [[[3, 4]], [[5.5, 6.25]]]),
    group(3, "Edge", "POLYLINE", [[[0, 0], [10, 4]], [[9, 9], [8, 8], [2, 20.1]]], np.float64),
    group(4, "Glands", "ELLIPSE", [[[10, 20], [30, 20], [20, 15], [20, 25]]]),
    group(5, "Fields", "RECTANGLE", [[[1, 2], [9, 2], [9, 8], [1, 8]]]),
]
# Clockwise from above, where y goes up.
level = np.concatenate([polygon(12, 14, 0.5, 6)[::-1], np.full((6, 1), 0.25)], axis=1)
slope = np.array([[1, 1, 0], [1, 2, 0.1], [2, 2, 0.2], [2, 1, 0.1]])
space = [
    group(1, "Level", "POLYGON", [level, level + [1, 1, 0]], np.float64),
    group(2, "Slope", "POLYGON", [slope]),
]
expected = {"flat.dcm": write("flat.dcm", 1, "2D", flat), "space.dcm": write("space.dcm", 2, "3D", space)}
(HERE / "expected.json").write_text(json.dumps(expected, indent=1) + "\n")
