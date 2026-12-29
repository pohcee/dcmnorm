// The sets of one series (src/core/viewer-core/series-sets.js) and how the study list lists them.
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0 });
const S = require("../src/viewer/study-store.js");

// `sets` times the same `slices`: of(set, slice) -> what the header says over the plain one.
function scan(sets, slices, of, { modality = "MR", order = "set" } = {}) {
  const places = [];
  if (order === "set") for (let s = 0; s < sets; s += 1) for (let k = 0; k < slices; k += 1) places.push([s, k]);
  else for (let k = 0; k < slices; k += 1) for (let s = 0; s < sets; s += 1) places.push([s, k]);
  const instances = places.map(([s, k], i) => ({
    SOPInstanceUID: `1.9.${i + 1}`, SOPClassUID: "1.2.840.10008.5.1.4.1.1.4", Modality: modality, InstanceNumber: i + 1, Rows: 64, Columns: 64,
    PixelSpacing: "2\\2", ImageOrientationPatient: "1\\0\\0\\0\\1\\0", ImagePositionPatient: `0\\0\\${5 * k}`, FrameOfReferenceUID: "1.5", ...of(s, k, i),
  })).filter((inst) => !inst.gone);
  return { StudyInstanceUID: "1.2", series: [{ SeriesInstanceUID: "1.2.3", SeriesNumber: 7, SeriesDescription: "DWI", Modality: modality, instances }] };
}
const list = (metadata, options) => S.buildSeriesList(metadata, options);
const names = (metadata) => list(metadata).map((s) => (s.virtual ? s.virtual.label : null));
const B = [1000, 0, 500];

test("b-values are listed as sets, by value, each a stack with a volume of its own images", () => {
  for (const order of ["set", "slice"]) {
    const entries = list(scan(3, 5, (s) => ({ DiffusionBValue: B[s] }), { order }));
    assert.deepEqual(entries.map((s) => s.virtual.label), ["b 0", "b 500", "b 1000"]);
    assert.deepEqual(entries.map((s) => [s.imageCount, s.parallelStack, s.setCount]), Array(3).fill([5, true, 3]));
    assert.deepEqual(entries.map((s) => [s.virtual.set.index, s.virtual.set.count]), [[1, 3], [2, 3], [3, 3]]);
    assert.equal(new Set(entries.map((s) => s.seriesInstanceUID)).size, 1);
    assert.equal(new Set(entries.map((s) => S.getSeriesVolumeCacheKey("1.2", s))).size, 3);
    for (const s of entries) assert.deepEqual(s.volumeSlices, S.getSeriesImageInstances(s).map((i) => ({ sop: i.sopInstanceUID, frame: 0 })));
  }
});

test("what names the sets", () => {
  const label = (of, more) => names(scan(2, 4, of, more));
  assert.deepEqual(label((s) => ({ EchoTime: [90, 10][s] })), ["TE 10 ms", "TE 90 ms"]);
  assert.deepEqual(label((s) => ({ InversionTime: [100, 900][s] })), ["TI 100 ms", "TI 900 ms"]);
  assert.deepEqual(label((s) => ({ FlipAngle: [5, 15][s] })), ["Flip angle 5°", "Flip angle 15°"]);
  assert.deepEqual(label((s) => ({ KVP: [140, 80][s] }), { modality: "CT" }), ["80 kV", "140 kV"]);
  assert.deepEqual(label((s) => ({ ConvolutionKernel: ["B30f", "B70f"][s] }), { modality: "CT" }), ["B30f", "B70f"]);
  assert.deepEqual(label((s) => ({ ImageType: `ORIGINAL\\PRIMARY\\${"MP"[s]}\\ND` })), ["Magnitude", "Phase"]);
  assert.deepEqual(label((s) => ({ SequenceName: ["*ep_b0", "*ep_b1000t"][s] })), ["b 0", "b 1000"]);
  assert.deepEqual(names(scan(4, 4, (s) => ({ DiffusionBValue: [0, 800][s % 2], EchoTime: s < 2 ? 60 : 90 }))), ["b 0, TE 60 ms", "b 0, TE 90 ms", "b 800, TE 60 ms", "b 800, TE 90 ms"]);
});

test("left whole: whatever isn't complete sets that a value names", () => {
  const whole = (name, metadata) => assert.deepEqual(names(metadata), [null], name);
  whole("a volume", scan(1, 9, () => ({ DiffusionBValue: 0 })));
  whole("a scan over time", scan(3, 5, (s) => ({ AcquisitionTime: `10000${s}` })));
  whole("directions of one b-value", scan(4, 5, (s) => ({ DiffusionBValue: s ? 1000 : 0 })));
  whole("a missing slice", scan(2, 5, (s, k) => ({ DiffusionBValue: B[s], gone: s === 1 && k === 2 })));
  whole("a value that isn't there on one", scan(2, 5, (s, k) => (s === 1 && k === 2 ? {} : { DiffusionBValue: B[s] })));
  whole("two slices", scan(2, 2, (s) => ({ DiffusionBValue: B[s] })));
  whole("two sizes", scan(2, 5, (s) => ({ DiffusionBValue: B[s], Rows: s ? 128 : 64 })));
  whole("two orientations", scan(2, 5, (s) => ({ DiffusionBValue: B[s], ImageOrientationPatient: s ? "0\\1\\0\\0\\0\\1" : "1\\0\\0\\0\\1\\0" })));
  whole("beside each other", scan(2, 5, (s, k) => ({ DiffusionBValue: B[s], ImagePositionPatient: `${100 * s}\\0\\${5 * k}` })));
  whole("echo times that alternate within one stack", scan(1, 10, (_s, k) => ({ EchoTime: k % 2 ? 90 : 10 })));
  whole("a PET", scan(2, 5, (s) => ({ EchoTime: 10 + s }), { modality: "PT" }));
});

test("the reader has them as one series, or the source can't make their volumes", () => {
  const metadata = scan(3, 5, (s) => ({ DiffusionBValue: B[s] }));
  const [asOne, ...none] = list(metadata, { isWhole: () => true });
  assert.deepEqual([none.length, asOne.virtual, asOne.volumeSlices, asOne.setCount, asOne.imageCount], [0, null, null, 3, 15]);
  assert.equal(S.getSeriesVolumeCacheKey("1.2", asOne), S.getGpuVolumeCacheKey("1.2", "1.2.3"));
  const [never] = list(metadata, { canSplit: false });
  assert.deepEqual([never.virtual, never.setCount], [null, 0]);
});

test("a document in the series is a part after the sets", () => {
  const metadata = scan(2, 5, (s) => ({ DiffusionBValue: B[s] }));
  metadata.series[0].instances.push({ SOPInstanceUID: "1.9.99", SOPClassUID: "1.2.840.10008.5.1.4.1.1.104.1", InstanceNumber: 99 });
  const entries = list(metadata);
  assert.deepEqual(entries.map((s) => !!(s.virtual && s.virtual.set)), [true, true, false]);
  assert.deepEqual(entries.map((s) => s.setCount), [2, 2, 0]);
});
