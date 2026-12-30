"use strict";
// The fused overlay's readout and colour bar name the unit that the pane's own readout has (src/viewer/suv.js pixelUnit).
const test = require("node:test");
const assert = require("node:assert/strict");
const { pixelUnit } = require("../src/viewer/suv.js");
const { PaneFusion, fsnFormatValue, fsnDisplayScale, fsnWindowText } = require("../src/viewer/fusion.js");

const PET = {
  Modality: "PT", Units: "BQML", DecayCorrection: "ADMIN", PatientWeight: "50",
  RadiopharmaceuticalInformationSequence: [{ RadionuclideTotalDose: "1000000" }],
};
const CASES = [
  ["PET with a weight", PET, 50, "SUVbw 2.50", "SUVbw"],
  ["PET without one", { ...PET, PatientWeight: "" }, 50, "50 Bq/ml", "Bq/ml"],
  ["SUV by lean body mass", { Modality: "PT", Units: "GML", SUVType: "LBM" }, 2.5, "2.50 g/ml", "g/ml"],
  ["CT", { Modality: "CT" }, 50.4, "50 HU", "HU"],
  ["CT in another unit", { Modality: "CT", RescaleType: "MGML" }, 50.4, "50", ""],
  ["dose", { Modality: "RTDOSE", DoseUnits: "GY", DoseGridScaling: "0.001" }, 45.678, "45.68 Gy", "Gy"],
  ["relative dose", { Modality: "RTDOSE", DoseUnits: "RELATIVE" }, 0.5, "0.5", ""],
  ["MR", { Modality: "MR" }, 2.345, "2.35", ""],
];

for (const [name, metadata, value, readout, unit] of CASES) {
  test(`${name}: ${readout}`, () => {
    const pixel = pixelUnit(metadata);
    assert.equal(fsnFormatValue(value, pixel), readout);
    assert.equal(fsnDisplayScale(pixel).unit, unit);
  });
}

test("the overlay's colour bar is by the header of now: a weight that is corrected changes it", () => {
  const { DV } = globalThis;
  const { getSeriesImageInstances, findInstanceMetadataInStudy } = DV;
  let header = PET;
  Object.assign(DV, { getSeriesImageInstances: () => [{}], findInstanceMetadataInStudy: () => header });
  try {
    const fusion = Object.create(PaneFusion.prototype);
    fusion.overlay = { modality: "PT", window: { low: 0, width: 100 }, studyEntry: {}, seriesInfo: {}, suv: { factor: 0.05 } };
    const bar = () => {
      const { low, high, scale, reason } = fusion._overlayScale();
      return [fsnWindowText(low, high, scale), reason];
    };
    assert.deepEqual(bar(), ["SUVbw 0–5", ""]);
    header = { ...PET, PatientWeight: "100" };
    assert.deepEqual(bar(), ["SUVbw 0–10", ""]);
    header = { ...PET, PatientWeight: "" };
    assert.deepEqual(bar(), ["Bq/ml 0–100", "No SUV: no patient weight"]);
  } finally {
    Object.assign(DV, { getSeriesImageInstances, findInstanceMetadataInStudy });
  }
});
