const { test, before } = require("node:test");
const assert = require("node:assert/strict");

globalThis.DV = globalThis.DV || {};
globalThis.DVI18n = require("../src/viewer/i18n.js");
globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
const colormaps = require("../src/viewer/colormaps.js");
Object.assign(globalThis.DV, colormaps);
const States = require("../src/viewer/colour-state.js");

const BASE = "2.25.100";
const OVER = "2.25.200";
const CT = "1.2.840.10008.5.1.4.1.1.2";
const PT = "1.2.840.10008.5.1.4.1.1.128";
const header = (Modality, slope, intercept) => ({ Modality, Columns: 4, Rows: 3, PixelSpacing: [2, 2], RescaleSlope: slope, RescaleIntercept: intercept, RescaleType: Modality === "CT" ? "HU" : undefined });
const side = (series, sopClass, headers, window) => ({ study: "2.25.1", series, images: headers.map((h, i) => ({ sop: `${series}.${i + 1}`, sopClass, header: h })), window });
const ct = side(BASE, CT, [header("CT", 1, -1024), header("CT", 1, -1024)], { low: -160, width: 400 });
const pet = side(OVER, PT, [header("PT", 0.7123456789, 0), header("PT", 0.0312345678, 0)], { low: 0, width: 5000 });

let O;
let facts;
before(async () => {
  O = await import("../src/core/objects/index.js");
  const { loadWasm } = await import("./fixtures.mjs");
  await O.initObjects(await loadWasm());
  facts = O.studyFacts({ StudyInstanceUID: "2.25.1", series: [{ instances: [{ PatientName: "SYNTHETIC", PatientID: "1", StudyDate: "20261229" }] }] });
});

const lut = () => colormaps.cmBuildLookupTable("hot-iron");
const build = (more) => O.buildColourState({ facts, metadata: { series: [] }, by: "Ana", user: "ana", colormap: "hot-iron", lut: lut(), now: new Date("2026-12-29T07:00:00Z"), ...more });
// As the study's metadata has it.
async function readBack(built) {
  const { loadWasm } = await import("./fixtures.mjs");
  const wasm = await loadWasm();
  const { bytes } = O.encodeObject(built);
  return { wasm, bytes, pr: JSON.parse(wasm.readJson(bytes)) };
}
const finder = (...sides) => (series, sop) => (sides.find((s) => s.series === series) || { images: [] }).images.find((i) => i.sop === sop)?.header || null;
const planOf = (s) => ({ perImage: new Map(s.images.map((i) => [i.sop, {}])) });

test("one series in colour: the window comes back, in the values of the images, whatever slope each has", async () => {
  for (const base of [ct, pet]) {
    const { pr, bytes, wasm } = await readBack(build({ base }));
    assert.equal(pr.SOPClassUID, "1.2.840.10008.5.1.4.1.1.11.3");
    // One rescale for all is in the state; where each image has its own, none is, and a window for each.
    assert.equal(pr.RescaleSlope === undefined, base === pet);
    assert.equal(pr.SoftcopyVOILUTSequence.length, base === pet ? 2 : 1);
    const plan = States.addTo(planOf(base), pr, finder(ct, pet));
    for (const { sop } of base.images) {
      const { windowCenter, windowWidth } = plan.perImage.get(sop);
      const exact = States.exactOf(windowCenter, windowWidth);
      assert.ok(Math.abs(exact.low - base.window.low) < 0.01 && Math.abs(exact.width - base.window.width) < 0.01, JSON.stringify(exact));
    }
    assert.equal(plan.colours.colormap, "hot-iron");
    assert.equal(plan.colours.over, null);
    const { paletteOf } = await import("../src/core/decode/palette-ops.js");
    const rgba = paletteOf(JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex", bulkData: "inline" })));
    assert.deepEqual([...rgba], [...lut()]);
    assert.equal(States.ownColormap(rgba), "hot-iron");
  }
});

test("one series over another: both sides, the opacity, and the registration that says where", async () => {
  const reg = { study: "2.25.1", series: "2.25.300", sop: "2.25.301", sopClass: "1.2.840.10008.5.1.4.1.1.66.1" };
  const { pr } = await readBack(build({ base: ct, overlay: { ...pet, opacity: 0.4, transparentBelow: true }, registrations: [reg] }));
  assert.equal(pr.SOPClassUID, "1.2.840.10008.5.1.4.1.1.11.4");
  assert.equal(pr.ReferencedSeriesSequence, undefined);
  assert.equal(States.underneath(pr).ReferencedSeriesSequence[0].SeriesInstanceUID, BASE);
  assert.match(JSON.stringify(pr.ReferencedSpatialRegistrationSequence), /2\.25\.301/);
  const { over, transparentBelow } = States.addTo(planOf(ct), pr, finder(ct, pet)).colours;
  assert.equal(transparentBelow, true);
  assert.ok(Math.abs(over.opacity - 0.4) < 1e-6);
  assert.deepEqual(over.images.map((i) => i.sop), pet.images.map((i) => i.sop));
  const windows = [...States.windowsOf(over.side, finder(pet)).values()];
  assert.equal(windows.length, 2);
  for (const w of windows) assert.ok(Math.abs(w.low) < 0.01 && Math.abs(w.width - 5000) < 0.01, JSON.stringify(w));
});

test("another program's state: a linear window, and no word of what is below it", () => {
  const ref = { ReferencedSOPClassUID: CT, ReferencedSOPInstanceUID: `${BASE}.1` };
  const pr = {
    SOPClassUID: "1.2.840.10008.5.1.4.1.1.11.3", SOPInstanceUID: "2.25.9", RescaleSlope: 1, RescaleIntercept: -1024,
    ReferencedSeriesSequence: [{ SeriesInstanceUID: BASE, ReferencedImageSequence: [ref] }], SoftcopyVOILUTSequence: [{ WindowCenter: "40", WindowWidth: "400" }],
  };
  const plan = States.addTo(planOf(ct), pr, finder(ct));
  assert.deepEqual(plan.perImage.get(`${BASE}.1`), { windowCenter: 40, windowWidth: 400 });
  assert.equal(plan.colours.colormap, "");
  assert.equal(plan.colours.transparentBelow, false);
  // A grayscale state is as it was.
  assert.deepEqual(States.addTo({ perImage: new Map() }, { SOPClassUID: "1.2.840.10008.5.1.4.1.1.11.1" }, () => null), { perImage: new Map() });
});

test("palettes of 8 bits an entry, of words, and of another length", async () => {
  const { paletteOf } = await import("../src/core/decode/palette-ops.js");
  const b64 = (list) => Buffer.from(list).toString("base64");
  const table = (descriptor, data) => Object.fromEntries([1, 2, 3].flatMap((c) => [[`0028110${c}`, { vr: "US", Value: descriptor }], [`0028120${c}`, { vr: "OW", InlineBinary: b64(data) }]]));
  const at = (rgba, i) => rgba[i * 4];
  const two = paletteOf(table([2, 0, 8], [10, 250]));
  assert.deepEqual([at(two, 0), at(two, 127), at(two, 128), at(two, 255)], [10, 10, 250, 250]);
  const words = paletteOf(table([2, 0, 16], [0, 10, 0, 250]));
  assert.deepEqual([at(words, 0), at(words, 255)], [10, 250]);
  // Words with 8-bit colours in them.
  const low = paletteOf(table([2, 0, 16], [10, 0, 250, 0]));
  assert.deepEqual([at(low, 0), at(low, 255)], [10, 250]);
  assert.equal(paletteOf({}), null);
});

test("what isn't known of an image is refused, not guessed", () => {
  assert.throws(() => build({ base: { ...ct, images: [{ ...ct.images[0], sopClass: "" }] } }), /type of an image/);
  assert.throws(() => build({ base: { ...ct, images: [{ ...ct.images[0], header: {} }] } }), /size of an image/);
  assert.throws(() => build({ base: { ...ct, images: [] } }), /no images/);
});
