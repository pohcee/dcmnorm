// Which scans are slices x time points, and which take a slice again for another reason (src/viewer/time-points.js).
const test = require("node:test");
const assert = require("node:assert/strict");
globalThis.DV = { ...(globalThis.DV || {}), findInstanceMetadataInStudy: (metadata, series, sop) => metadata.bySop.get(sop) || null };
const { timeScanOf } = require("../src/viewer/time-points.js");

const clock = (s) => `10${String(Math.floor(s / 60)).padStart(2, "0")}${(s % 60).toFixed(2).padStart(5, "0")}`;
// A study of series, each {description?, modality?, images: [attributes...]}; an image is at `z` (default 0) and has `t`.
function study(...series) {
  const bySop = new Map();
  const seriesList = series.map(({ description = "PERFUSION", modality = "CT", images }, s) => ({
    modality, seriesDescription: description, seriesInstanceUID: `1.${s}`,
    instances: images.map(({ z = 0, ...own }, i) => {
      const sop = `1.${s}.${i}`;
      bySop.set(sop, {
        Rows: 64, Columns: 64, PixelSpacing: "1\\1", FrameOfReferenceUID: "9", ImageOrientationPatient: "1\\0\\0\\0\\1\\0", ImagePositionPatient: `0\\0\\${z}`,
        ImageType: "ORIGINAL\\PRIMARY\\AXIAL", SeriesDescription: description, ...own,
      });
      return { kind: "image", seriesInstanceUID: `1.${s}`, sopInstanceUID: sop };
    }),
  }));
  return { metadata: { bySop }, seriesList };
}
const grid = (points, slices, of) => Array.from({ length: points * slices }, (_, i) => ({ z: 5 * (i % slices), ...of(Math.floor(i / slices), i % slices, i) }));
const scan = (entry, s = 0) => timeScanOf(entry, entry.seriesList[s]);
const one = (images, more = {}) => scan(study({ images, ...more }));

test("a perfusion scan by acquisition times that differ from slice to slice", () => {
  const found = one(grid(4, 3, (t, k) => ({ AcquisitionTime: clock(2 * t + 0.1 * k) })));
  assert.equal(found.slices, 3);
  assert.deepEqual(found.points.map((p) => p.label), ["0 s", "2 s", "4 s", "6 s"]);
  assert.deepEqual(found.at("1.0.7"), { t: 2, k: 1 });
  assert.equal(found.image(2, 1).sop, "1.0.7");
  assert.equal(found.isAcross, false);
});

test("the order of the files is no matter: slice after slice, or from the last slice to the first", () => {
  const images = grid(4, 3, (t, k) => ({ t, k, AcquisitionTime: clock(2 * t) }));
  const bySlice = [...images].sort((a, b) => a.k - b.k || a.t - b.t);
  assert.deepEqual(one(bySlice).at("1.0.5"), { t: 1, k: 1 });
  const downwards = [...images].sort((a, b) => a.t - b.t || b.k - a.k);
  assert.deepEqual(one(downwards).at("1.0.0"), { t: 0, k: 0 }, "slice 1 is the series' first image");
});

test("a heart CT whose Scan Options alone tell the phase, with times that some phases share", () => {
  const found = one(grid(11, 4, (t, k) => ({ ScanOptions: `TP${10 * t}PC0796\\PULSTART_P0000PC\\PULSEND_P0100PC`, AcquisitionTime: clock(k + Math.floor(t / 3)), AcquisitionNumber: 11 })));
  assert.equal(found.slices, 4);
  assert.deepEqual([found.points[0].label, found.points[8].label, found.points[10].label], ["0%", "80%", "100%"]);
  assert.equal(one(grid(3, 4, () => ({ ScanOptions: "PULSTART_P0000PC\\HELICAL MODE" }))), null);
});

test("a breathing-gated CT whose phases only the series' names tell, and percentages that are something else", () => {
  const phase = (name, more = {}) => ({ description: name, images: grid(1, 5, () => ({ AcquisitionTime: clock(0), AcquisitionNumber: 1, ...more })) });
  const cycle = (count, name) => Array.from({ length: count }, (_, i) => phase(name((100 * i) / count)));
  // As they come, two scans of it in the study.
  const entry = study(...cycle(10, (p) => `S1, Gated, ${p.toFixed(1)}%`).reverse(), ...cycle(10, (p) => `S2, Gated, ${p.toFixed(1)}%`));
  const found = scan(entry, 0);
  assert.equal(found.isAcross, true);
  assert.deepEqual(found.points.map((p) => p.label), ["0%", "10%", "20%", "30%", "40%", "50%", "60%", "70%", "80%", "90%"]);
  assert.deepEqual([found.at("1.9.2"), found.at("1.0.2"), found.at("1.10.2")], [{ t: 0, k: 2 }, { t: 9, k: 2 }, null]);
  assert.deepEqual(scan(entry, 10).at("1.13.4"), { t: 3, k: 4 });
  assert.equal(scan(study(...cycle(8, (p) => `4D CT ${Math.round(p)} %`))).points.length, 8, "phases of 12.5% that are rounded");
  const not = (name, ...series) => assert.equal(scan(study(...series)), null, name);
  not("strengths of a reconstruction", ...[0, 25, 50, 75].map((p) => phase(`Gated LUNG A${p}% ASiR`)));
  not("the same in words", ...[0, 25, 50, 75].map((p) => phase(`Phase 1 iterative ${p}%`)));
  not("nothing that says it is a cycle", ...[0, 25, 50, 75].map((p) => phase(`Mix ${p}%`)));
  not("all of them, to 100%", ...[0, 20, 40, 60, 80, 100].map((p) => phase(`Gated ${p}%`)));
  not("three", phase("Gated 0%"), phase("Gated 33%"), phase("Gated 67%"));
  not("other places", ...[0, 25, 50, 75].map((p) => phase(`Gated ${p}%`, { FrameOfReferenceUID: `9.${p}` })));
  not("another kernel in one image", ...[0, 25, 50, 75].map((p) => ({ description: `Gated ${p}%`, images: grid(1, 5, (t, k) => ({ AcquisitionTime: clock(0), AcquisitionNumber: 1, ConvolutionKernel: p === 50 && k === 3 ? "B70" : "B30" })) })));
  not("breathing out and in", ...[0, 25, 50, 75].map((p, i) => phase(`Resp ${p}% ${i % 2 ? "Ex" : "In"}`)));
  for (const name of ["Basic Gated 0%", "4DCT T=0%", "Resp 0%"]) assert.equal(scan(study(...cycle(4, (p) => name.replace("0%", `${p}%`)))).points.length, 4, name);
  const both = study(...cycle(4, (p) => `S1 Gated ${p}%`), ...[0, 50].map((p, i) => phase(`S2 Gated ${p}% arterial`, { AcquisitionTime: clock(30 * (i + 1)) })));
  assert.deepEqual([scan(both, 0).points.length, scan(both, 4)?.points.map((p) => p.label)], [4, ["0 s", "30 s"]], "the others by their times");
  // A running number beside the phase, as scanners and archives give their reconstructions.
  const numbered = (from, step = 1, scanNumber = 300) => Array.from({ length: 10 }, (_, i) => phase(`P4^S${scanNumber}^I${String(from + step * i).padStart(5, "0")}, Gated, ${10 * i}.0%A`));
  const counted = study(...numbered(3).reverse(), ...numbered(13, 1, 301));
  assert.deepEqual([scan(counted, 0).points.length, scan(counted, 0).at("1.9.2"), scan(counted, 0).at("1.0.2"), scan(counted, 10).at("1.12.1")], [10, { t: 0, k: 2 }, { t: 9, k: 2 }, { t: 2, k: 1 }]);
  assert.equal(scan(study(...numbered(12, -1))).points.length, 10, "counted down");
  for (const [name, ...two] of [["one after the other", numbered(3), numbered(13)], ["with a gap", numbered(103), numbered(3)], ["both down", numbered(12, -1), numbered(22, -1)]]) {
    const after = study(...two.flat());
    assert.deepEqual([scan(after, 0).at("1.9.2"), scan(after, 0).at("1.10.2"), scan(after, 10).at("1.10.2"), scan(after, 10).at("1.19.2")], [{ t: 9, k: 2 }, null, { t: 0, k: 2 }, { t: 9, k: 2 }], `two cycles, ${name}`);
  }
  not("numbers that don't run with the phases", ...numbered(3).map((one, i) => ({ ...one, description: one.description.replace(/I\d+/, `I${[5, 9, 2, 7, 1, 8, 3, 6, 4, 0][i]}`) })));
  not("decimals", ...[0, 25, 50, 75].map((p, i) => phase(`I0.${i + 1} Gated ${p}%`)));
  not("two numbers that run", ...[0, 25, 50, 75].map((p, i) => phase(`S${i} I${i} Gated ${p}%`)));
  not("a cycle with a phase missing", ...[0, 10, 20, 40, 50, 60, 70, 80, 90].map((p) => phase(`Gated ${p}%`)));
});

test("temporal position, cardiac phase, trigger time, PET frame times and acquisition number each tell the time points", () => {
  const temporal = one(grid(3, 4, (t) => ({ TemporalPositionIdentifier: 3 - t, AcquisitionTime: clock(9 * (3 - t)) })), { modality: "MR" });
  assert.deepEqual(temporal.at("1.0.0"), { t: 2, k: 0 });
  assert.deepEqual(temporal.points.map((p) => p.label), ["0 s", "9 s", "18 s"]);
  const gated = one(grid(10, 4, (t, k) => ({ NominalPercentageOfCardiacPhase: 10 * t, AcquisitionTime: clock(k) })));
  assert.deepEqual(gated.points.slice(0, 3).map((p) => p.label), ["0%", "10%", "20%"]);
  const cine = one(grid(5, 2, (t, k) => ({ TriggerTime: 40 * t + k, AcquisitionTime: clock(k) })), { modality: "MR" });
  assert.deepEqual(cine.points.map((p) => p.label), ["0 ms", "40 ms", "80 ms", "120 ms", "160 ms"]);
  assert.equal(one(grid(4, 3, (t) => ({ FrameReferenceTime: 60000 * t }))).points[3].label, "180 s");
  const numbered = one(grid(4, 3, (t) => ({ AcquisitionNumber: t + 1 })));
  assert.deepEqual(numbered.points.map((p) => p.label), ["", "", "", ""]);
});

test("one slice again and again is a scan of one slice", () => {
  const found = one(grid(12, 1, (t) => ({ AcquisitionTime: clock(t) })));
  assert.equal(found.slices, 1);
  assert.equal(found.points.length, 12);
});

test("content times give the order, not how far apart the time points are", () => {
  assert.deepEqual(one(grid(3, 3, (t, k, i) => ({ ContentTime: clock(i) }))).points.map((p) => p.seconds), [null, null, null]);
});

test("images that were not taken are missing at their time point only", () => {
  const images = grid(4, 5, (t, k) => ({ t, k, AcquisitionTime: clock(2 * t + 0.1 * k) })).filter(({ t, k }) => !(t === 1 && k > 2));
  const found = one(images);
  assert.equal(found.image(1, 3), null);
  assert.equal(found.nearest(1, 4), 2);
  assert.deepEqual(found.at("1.0.8"), { t: 2, k: 0 });
});

test("images at one position for another reason are no time points", () => {
  const times = (t) => ({ AcquisitionTime: clock(60 * t), AcquisitionNumber: t + 1 });
  const not = (name, of, more) => assert.equal(one(grid(3, 4, (t, k, i) => ({ ...times(t), ...of(t, k, i) })), { modality: "MR", ...more }), null, name);
  not("b-values", (t) => ({ DiffusionBValue: [0, 500, 1000][t] }));
  not("gradient directions", (t) => ({ DiffusionBValue: 1000, DiffusionGradientOrientation: [`1\\0\\0`, `0\\1\\0`, `0\\0\\1`][t] }));
  not("b-values in the sequence's name only", (t) => ({ SequenceName: ["*ep_b0", "*ep_b500", "*ep_b1000t"][t] }));
  not("a diffusion scan that says it in its name only", () => ({}), { description: "ep2d_diff_3scan_trace" });
  not("echoes", (t) => ({ EchoTime: 10 * (t + 1) }));
  not("inversion times", (t) => ({ InversionTime: 100 * (t + 1) }));
  not("flip angles", (t) => ({ FlipAngle: 5 * (t + 1) }));
  not("magnitude and phase", (t) => ({ ImageType: `ORIGINAL\\PRIMARY\\${"MPR"[t]}` }));
  not("two kernels", (t) => ({ ConvolutionKernel: ["B30f", "B70f", "B70f"][t] }), { modality: "CT" });
});

test("nothing that tells the times, or not for every image: no time points", () => {
  assert.equal(one(grid(3, 4, () => ({}))), null);
  assert.equal(one(grid(3, 4, (t, k) => (t === 1 && k === 1 ? {} : { AcquisitionTime: clock(t) }))), null);
  assert.equal(one(grid(1, 12, (t, k) => ({ AcquisitionTime: clock(k) }))), null, "a volume");
  const overlap = [...grid(1, 12, (t, k) => ({ AcquisitionTime: clock(k) })), { z: 0, AcquisitionTime: clock(90) }];
  assert.equal(one(overlap), null, "one slice taken twice");
});

test("phases that are each a series of their own", () => {
  const phase = (description, at, more = {}) => ({ description, images: grid(1, 5, (t, k) => ({ AcquisitionTime: clock(at + 0.1 * k), ConvolutionKernel: "B30f", ...more })) });
  const entry = study(phase("ABD VENOUS 2.0", 70), phase("ABD ARTERIAL 2.0", 25), phase("ABD DELAYED 2.0", 300), phase("ABD ARTERIAL 2.0 LUNG", 25, { ConvolutionKernel: "B70f" }));
  const found = scan(entry);
  assert.equal(found, scan(entry, 1), "one scan for all of its series");
  assert.equal(found.isAcross, true);
  assert.deepEqual(found.points.map((p) => p.label), ["0 s", "45 s", "275 s"]);
  assert.deepEqual(found.at("1.0.2"), { t: 1, k: 2 });
  assert.equal(found.image(2, 2).series, entry.seriesList[2]);
  assert.equal(scan(entry, 3), null);

  assert.notEqual(scan(study(phase("ARTERIAL", 25), phase("PORTAL VENOUS", 70))), null);
  assert.deepEqual(scan(study(phase("ax dyn pre", 0), phase("ax dyn 1st pass", 60), phase("ax dyn 2nd pass", 120))).points.map((p) => p.label), ["0 s", "60 s", "120 s"]);
  assert.equal(scan(study(phase("AXIAL", 25), phase("AXIAL", 70))), null, "two series that don't say they are phases");
  assert.equal(scan(study(phase("AX T1", 25), phase("AX T1 POST", 70))), null);
  assert.equal(scan(study(phase("ARTERIAL", 25), phase("ARTERIAL HEAD", 60), phase("VENOUS PELVIS", 90))), null, "of different parts");
  const shifted = phase("PORTAL VENOUS", 70);
  shifted.images.forEach((image) => { image.z += 1; });
  assert.equal(scan(study(phase("ARTERIAL", 25), shifted)), null, "not the same slices");
});

test("an enhanced object's frames", () => {
  const entry = study({ images: [{ NumberOfFrames: 6, PerFrameFunctionalGroupsSequence: Array.from({ length: 6 }, (_, f) => ({
    FrameContentSequence: [{ TemporalPositionIndex: Math.floor(f / 3) + 1 }], TemporalPositionSequence: [{ TemporalPositionTimeOffset: 1.5 * Math.floor(f / 3) }],
    PlanePositionSequence: [{ ImagePositionPatient: `0\\0\\${3 * (f % 3)}` }],
  })) }] });
  const found = scan(entry);
  assert.deepEqual(found.points.map((p) => p.label), ["0 ms", "1500 ms"]);
  assert.deepEqual(found.at("1.0.0", 4), { t: 1, k: 1 });
});
