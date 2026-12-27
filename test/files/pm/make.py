"""Makes the parametric map fixtures of this folder and expected.json, with highdicom 0.29 and pydicom 3.

    python3 test/files/pm/make.py

Every pixel and every name is made up here. The values in expected.json are what pydicom reads back from
the written files and what the mappings in them make of that, not what was put in.
"""

import json
import sys
from pathlib import Path

import highdicom as hd
import numpy as np
import pydicom
from highdicom.pm import ParametricMap, RealWorldValueMapping
from pydicom.sr.coding import Code

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE.parent / "seg"))
import make as seg  # noqa: E402

ROWS, COLUMNS, SLICES = seg.ROWS, seg.COLUMNS, seg.SLICES
ADC = Code("113041", "DCM", "Apparent Diffusion Coefficient")
KTRANS = Code("126312", "DCM", "Ktrans")
T1 = Code("113063", "DCM", "T1 Map")
UNITS = {
    "adc": Code("um2/s", "UCUM", "um2/s"),
    "ktrans": Code("/min", "UCUM", "/min"),
    "ms": Code("ms", "UCUM", "ms"),
    "s": Code("s", "UCUM", "s"),
    "one": Code("1", "UCUM", "no units"),
}


def mapping(label, unit, ends, **curve):
    return RealWorldValueMapping(
        lut_label=label[:16], lut_explanation=label, unit=UNITS[unit], value_range=ends, **curve
    )


def save(name, sources, pixels, mappings, change=None, **extra):
    made = ParametricMap(
        source_images=sources,
        pixel_array=pixels,
        series_instance_uid=seg.uid(),
        series_number=30,
        sop_instance_uid=seg.uid(),
        instance_number=1,
        manufacturer="dcmnorm",
        manufacturer_model_name="fixtures",
        software_versions="1",
        device_serial_number="0",
        contains_recognizable_visual_features=False,
        real_world_value_mappings=mappings,
        content_label=name.upper(),
        **extra,
    )
    made.ContentDate, made.ContentTime = "20261201", "120000"
    made.InstanceCreationDate, made.InstanceCreationTime = "20261201", "120000"
    for item in made.ContributingEquipmentSequence if "ContributingEquipmentSequence" in made else []:
        item.ContributionDateTime = "20261201120000"
    if change:
        change(made)
    made.save_as(HERE / f"{name}.dcm")


def expect(name):
    """For each frame the values of each of its mappings; None where nothing is mapped."""
    d = pydicom.dcmread(HERE / f"{name}.dcm")
    tag = next(k for k in ("PixelData", "FloatPixelData", "DoubleFloatPixelData") if k in d)
    pixels = d.pixel_array.reshape(-1, d.Rows, d.Columns)
    shared = d.SharedFunctionalGroupsSequence[0]
    frames = []
    for i, stored in enumerate(pixels):
        own = d.PerFrameFunctionalGroupsSequence[i] if "PerFrameFunctionalGroupsSequence" in d else shared
        holder = own if "RealWorldValueMappingSequence" in own else shared
        values = []
        for item in holder.RealWorldValueMappingSequence:
            wide = "DoubleFloatRealWorldValueFirstValueMapped" in item
            ends = [("DoubleFloat" if wide else "") + f"RealWorldValue{end}ValueMapped" for end in ("First", "Last")]
            low, high = (stored.dtype.type(item[name].value) for name in ends)
            inside = np.isfinite(stored) & (stored >= low) & (stored <= high)
            real = np.full(stored.shape, np.nan)
            if "RealWorldValueLUTData" in item:
                real[inside] = np.array(item.RealWorldValueLUTData)[stored[inside].astype(int) - int(low)]
            else:
                line = stored[inside].astype(float) * item.RealWorldValueSlope
                real[inside] = line + item.RealWorldValueIntercept
            values.append([None if np.isnan(v) else float(v) for v in real.ravel()])
        frames.append(values)
    return {"element": tag, "frames": frames}


def main():
    ct = seg.source("1.2.840.10008.5.1.4.1.1.4", "MR", SLICES, True)
    y, x = np.mgrid[0:ROWS, 0:COLUMNS]
    ramp = np.stack([x + 40 * y + 1400 * z for z in range(SLICES)])

    # Whole numbers, another slope in each frame, and what is over 6000 is mapped to nothing.
    save(
        "integer", ct, ramp.astype(np.uint16),
        [mapping("ADC", "adc", (0, 6000), slope=0.5, intercept=-1.5, quantity_definition=ADC)],
        window_center=1000, window_width=2000,
        change=slopes,
    )
    # Two quantities of each slice, in 32 bits, with missing values.
    both = np.stack([ramp * 0.001, ramp * 2.5 + 300], axis=-1).astype(np.float32)
    both[0, 0, 0, 0], both[0, 0, 1, 0], both[0, 0, 2, 1] = np.nan, np.inf, -np.inf
    wide = (-3.4e38, 3.4e38)
    save(
        "two", ct, both,
        [
            [mapping("Ktrans", "ktrans", wide, slope=1, intercept=0, quantity_definition=KTRANS)],
            [mapping("T1", "ms", wide, slope=1, intercept=0, quantity_definition=T1)],
        ],
        window_center=0.5, window_width=1,
    )
    # An X-ray's map in 64 bits, with its values in two units. highdicom needs positions: they go again.
    save(
        "double", ct[:1], (ramp[0] / 7.0).astype(np.float64)[None],
        [
            mapping("T1 in ms", "ms", (0.0, 1e6), slope=1, intercept=0, quantity_definition=T1),
            mapping("T1 in s", "s", (0.0, 1e6), slope=0.001, intercept=0, quantity_definition=T1),
        ],
        window_center=50, window_width=100,
        change=on_the_image,
    )
    # A table.
    save(
        "table", ct[:1], (ramp[:1] % 50).astype(np.uint8),
        [mapping("Score", "one", (5, 44), lut_data=[(v * v) / 8 for v in range(40)])],
        window_center=25, window_width=50,
    )
    names = ["integer", "two", "double", "table"]
    expected = {name: expect(name) for name in names}
    (HERE / "expected.json").write_text(json.dumps(expected, separators=(",", ":")) + "\n")


def slopes(made):
    """Of shared mappings one for each frame, as a scanner writes them."""
    import copy

    shared = made.SharedFunctionalGroupsSequence[0]
    item = shared.RealWorldValueMappingSequence[0]
    del shared.RealWorldValueMappingSequence
    for i, frame in enumerate(made.PerFrameFunctionalGroupsSequence):
        own = copy.deepcopy(item)
        own.RealWorldValueSlope = 0.5 + i / 8
        frame.RealWorldValueMappingSequence = [own]


def on_the_image(made):
    shared = made.SharedFunctionalGroupsSequence[0]
    for item in [shared, made.PerFrameFunctionalGroupsSequence[0]]:
        for name in ("PlanePositionSequence", "PlaneOrientationSequence", "PixelMeasuresSequence"):
            if name in item:
                del item[name]
    del made.FrameOfReferenceUID


if __name__ == "__main__":
    main()
