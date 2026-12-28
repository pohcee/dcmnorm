const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0 }); // the cache ring is not on this page
const S = require("../src/viewer/study-store.js");
const WSI = "1.2.840.10008.5.1.4.1.1.77.1.6";
const inst = (sop, type, cols, rows) => ({ SOPInstanceUID: sop, SOPClassUID: WSI, ImageType: `DERIVED\\PRIMARY\\${type}\\NONE`, Rows: 256, Columns: 256,
  TotalPixelMatrixColumns: cols, TotalPixelMatrixRows: rows, NumberOfFrames: 4, InstanceNumber: sop.slice(-1) });
const metadata = (instances) => ({ StudyInstanceUID: "1.2.3", series: [{ SeriesInstanceUID: "1.2.3.4", Modality: "SM", instances }] });

test("slide series counts one image and never uses the label or the OVERVIEW as thumbnail", () => {
  const list = S.buildSeriesList(metadata([inst("9.1", "LABEL", 800, 300), inst("9.2", "VOLUME", 40000, 30000), inst("9.3", "OVERVIEW", 1200, 400)]));
  assert.equal(list.length, 1);
  const e = list[0];
  assert.ok(e.slide);
  assert.equal(e.imageCount, 1);
  assert.deepEqual(S.getSeriesImageInstances(e).map((i) => i.sopInstanceUID), ["9.2"]);
  // The OVERVIEW (a macro image, which often shows the label) is never the thumbnail: the smallest level is.
  assert.equal(e.representative.sopInstanceUID, "9.2");
  assert.equal(e.slide.overview.sopInstanceUID, "9.3");
  assert.equal(e.slide.label.sopInstanceUID, "9.1");
  assert.equal(e.stackEligible, false);
  assert.equal(e.parallelStack, false);
  assert.ok(S.isSlideSeries(e));
});
test("the thumbnail is the THUMBNAIL level, else the smallest level, also with an OVERVIEW; levels are base first", () => {
  const e = S.buildSeriesList(metadata([inst("9.4", "VOLUME", 10000, 8000), inst("9.5", "THUMBNAIL", 625, 500), inst("9.6", "VOLUME", 40000, 32000), inst("9.7", "LABEL", 500, 500)]))[0];
  assert.deepEqual(e.slide.levels.map((i) => i.sopInstanceUID), ["9.6", "9.4", "9.5"]);
  assert.equal(e.representative.sopInstanceUID, "9.5");
  const e2 = S.buildSeriesList(metadata([inst("9.8", "VOLUME", 4000, 3000), inst("9.9", "VOLUME", 1000, 750)]))[0];
  assert.equal(e2.representative.sopInstanceUID, "9.9");
  const e3 = S.buildSeriesList(metadata([inst("9.3", "OVERVIEW", 1200, 400), inst("9.5", "THUMBNAIL", 625, 500), inst("9.6", "VOLUME", 40000, 32000)]))[0];
  assert.equal(e3.representative.sopInstanceUID, "9.5");
});
test("a series of only LABEL/OVERVIEW shows neither as its thumbnail", () => {
  const both = S.buildSeriesList(metadata([inst("9.1", "LABEL", 800, 300), inst("9.3", "OVERVIEW", 1200, 400)]))[0];
  assert.equal(both.imageCount, 0);
  assert.deepEqual(S.getSeriesImageInstances(both), []);
  assert.equal(both.representative, null);
  assert.equal(both.slide.levels.length, 0);
  const labelOnly = S.buildSeriesList(metadata([inst("9.1", "LABEL", 800, 300)]))[0];
  assert.equal(labelOnly.imageCount, 0);
  assert.equal(labelOnly.representative, null);
  assert.deepEqual(S.getSeriesImageInstances(labelOnly), []);
});
test("one VOLUME instance is a one-level slide; a non-WSI series is untouched", () => {
  const e = S.buildSeriesList(metadata([inst("9.2", "VOLUME", 3000, 2000)]))[0];
  assert.equal(e.slide.levels.length, 1);
  const ct = S.buildSeriesList({ StudyInstanceUID: "1", series: [{ SeriesInstanceUID: "2", instances: [{ SOPInstanceUID: "3", SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 2, Columns: 2 }] }] })[0];
  assert.equal(ct.slide, undefined);
  assert.equal(S.isSlideSeries(ct), false);
});
test("same-size levels keep the first given; a mixed series stays a normal series", () => {
  const e = S.buildSeriesList(metadata([inst("9.1", "VOLUME", 4000, 3000), inst("9.2", "VOLUME", 4000, 3000), inst("9.3", "VOLUME", 1000, 750)]))[0];
  assert.deepEqual(e.slide.levels.map((i) => i.sopInstanceUID), ["9.1", "9.3"]);
  const ct = { SOPInstanceUID: "9.5", SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 2, Columns: 2, InstanceNumber: "5" };
  const mixed = S.buildSeriesList(metadata([inst("9.1", "VOLUME", 4000, 3000), ct]));
  assert.ok(mixed.every((entry) => entry.slide === undefined));
});
test("ImageType may be an array and levels without ImageType count as levels", () => {
  assert.equal(S.wsiImageTypeValue3({ imageType: ["DERIVED", "PRIMARY", "LABEL", "NONE"] }), "LABEL");
  assert.equal(S.wsiImageTypeValue3({ imageType: "ORIGINAL\\PRIMARY\\VOLUME\\NONE" }), "VOLUME");
  assert.equal(S.wsiImageTypeValue3({}), "");
  const bare = { ...inst("9.2", "VOLUME", 3000, 2000) };
  delete bare.ImageType;
  const e = S.buildSeriesList(metadata([bare]))[0];
  assert.equal(e.slide.levels.length, 1);
});

test("reloadStudyMetadata updates a slide entry when an OVERVIEW and a level arrive", async () => {
  const metas = [
    metadata([inst("9.2", "VOLUME", 40000, 30000)]),
    metadata([inst("9.2", "VOLUME", 40000, 30000), inst("9.3", "OVERVIEW", 1200, 400), inst("9.4", "VOLUME", 10000, 7500)]),
  ];
  let n = 0;
  const source = { wsReady: true, wsRequest: async () => ({ metadata: metas[Math.min(n++, 1)] }), can: () => false };
  const prevDoc = globalThis.document;
  globalThis.document = { dispatchEvent: () => {} };
  try {
    const store = new S.StudyStore(source, {});
    const entry = await store.getOrLoadStudy("1.2.3");
    const slide = entry.seriesList[0];
    assert.equal(slide.slide.levels.length, 1);
    assert.equal(slide.slide.overview, null);
    await store.reloadStudyMetadata("1.2.3");
    assert.equal(entry.seriesList[0], slide, "the entry keeps its object");
    assert.deepEqual(slide.slide.levels.map((i) => i.sopInstanceUID), ["9.2", "9.4"]);
    assert.equal(slide.slide.overview.sopInstanceUID, "9.3");
    assert.equal(slide.representative.sopInstanceUID, "9.4"); // the smallest level, never the OVERVIEW
  } finally {
    globalThis.document = prevDoc;
  }
});

test("non-WSI multiframe plus stills still split into clips", () => {
  const ct = "1.2.840.10008.5.1.4.1.1.2";
  const rec = (sop, frames) => ({ SOPInstanceUID: sop, SOPClassUID: ct, Rows: 8, Columns: 8, NumberOfFrames: frames, InstanceNumber: sop.slice(-1) });
  const list = S.buildSeriesList(metadata([rec("8.1", 1), rec("8.2", 1), rec("8.3", 10)]));
  assert.equal(list.length, 2);
  assert.ok(list.every((e) => e.slide === undefined));
  assert.ok(list.some((e) => e.virtual.kind === "multiframe" && e.imageCount === 1));
});

test("a KOS series' thumbnail of a slide reference is the slide's thumbnail, never a base tile or the label", () => {
  const KOS = "1.2.840.10008.5.1.4.1.1.88.59";
  const kos = (sop, refs) => ({ SOPInstanceUID: sop, SOPClassUID: KOS, SeriesInstanceUID: "1.2.3.5", InstanceNumber: "1",
    ContentSequence: refs.map((r) => ({ ValueType: "IMAGE", ReferencedSOPSequence: [{ ReferencedSOPClassUID: WSI, ReferencedSOPInstanceUID: r }] })) });
  for (const ref of ["9.2", "9.4", "9.1", "9.3"]) { // the base, another level, the LABEL, the OVERVIEW
    const md = { StudyInstanceUID: "1.2.3", series: [
      { SeriesInstanceUID: "1.2.3.4", Modality: "SM", instances: [inst("9.1", "LABEL", 800, 300), inst("9.2", "VOLUME", 40000, 30000), inst("9.3", "OVERVIEW", 1200, 400), inst("9.4", "VOLUME", 10000, 7500)] },
      { SeriesInstanceUID: "1.2.3.5", Modality: "KO", instances: [kos("9.9", [ref])] },
    ] };
    const seriesList = S.buildSeriesList(md);
    const entry = { metadata: md, seriesList };
    const kosSeries = seriesList.find((s) => s.seriesInstanceUID === "1.2.3.5");
    const got = S.resolveThumbnailReferenceForSeries(kosSeries, entry);
    assert.ok(got, ref);
    assert.equal(got.sopInstanceUID, "9.4", `${ref}: the slide's smallest level`);
    assert.equal(got.frameIndex, 0);
  }
});

test("a THUMBNAIL the same size as a level is still the series thumbnail", () => {
  const e = S.buildSeriesList(metadata([inst("9.1", "VOLUME", 1000, 750), inst("9.2", "THUMBNAIL", 1000, 750), inst("9.3", "VOLUME", 500, 375)]))[0];
  assert.deepEqual(e.slide.levels.map((i) => i.sopInstanceUID), ["9.1", "9.3"]);
  assert.equal(e.slide.thumbnail.sopInstanceUID, "9.2");
  assert.equal(e.representative.sopInstanceUID, "9.2");
});

test("a same-size instance dropped from the levels still belongs to its slide", () => {
  const md = metadata([inst("9.1", "VOLUME", 4000, 3000), inst("9.2", "VOLUME", 4000, 3000), inst("9.3", "VOLUME", 1000, 750)]);
  const seriesList = S.buildSeriesList(md);
  assert.ok(S.slideOwnsSop(seriesList[0], "9.2"));
  assert.equal(S.findSlideSeriesForSop({ seriesList }, "9.2"), seriesList[0]);
});

test("a second LABEL or OVERVIEW belongs to its slide too, though only the first is behind the button", () => {
  const md = metadata([inst("9.1", "VOLUME", 4000, 3000), inst("9.2", "LABEL", 800, 300), inst("9.3", "LABEL", 800, 300), inst("9.4", "OVERVIEW", 1200, 400), inst("9.5", "OVERVIEW", 1200, 400)]);
  const [series] = S.buildSeriesList(md);
  assert.equal(series.slide.label.sopInstanceUID, "9.2");
  assert.equal(series.slide.overview.sopInstanceUID, "9.4");
  for (const sop of ["9.3", "9.5"]) assert.ok(S.slideOwnsSop(series, sop), sop);
});

test("the key-image listing keeps references to a slide's other levels, LABEL and OVERVIEW", () => {
  const KOS = "1.2.840.10008.5.1.4.1.1.88.59";
  const kos = { SOPInstanceUID: "9.9", SOPClassUID: KOS, SeriesInstanceUID: "1.2.3.5", InstanceNumber: "1", ConceptNameCodeSequence: [{ CodeMeaning: "Of Interest" }],
    ContentSequence: ["9.2", "9.4", "9.1", "9.3", "9.5"].map((r) => ({ ValueType: "IMAGE", ReferencedSOPSequence: [{ ReferencedSOPClassUID: WSI, ReferencedSOPInstanceUID: r }] })) };
  const md = { StudyInstanceUID: "1.2.3", series: [
    { SeriesInstanceUID: "1.2.3.4", Modality: "SM", SeriesNumber: "3", instances: [inst("9.1", "LABEL", 800, 300), inst("9.2", "VOLUME", 40000, 30000), inst("9.3", "OVERVIEW", 1200, 400), inst("9.4", "VOLUME", 10000, 7500), inst("9.5", "VOLUME", 10000, 7500)] },
    { SeriesInstanceUID: "1.2.3.5", Modality: "KO", instances: [kos] },
  ] };
  const entry = { studyInstanceUID: "1.2.3", metadata: md, seriesList: S.buildSeriesList(md) };
  const refs = S.collectKeyImageReferences(entry);
  assert.deepEqual(refs.map((r) => r.sopUid), ["9.2", "9.4", "9.1", "9.3", "9.5"]);
  assert.ok(refs.every((r) => r.seriesUid === "1.2.3.4" && r.sopClass === WSI && r.kosSop === "9.9"));
  assert.ok(refs.every((r) => r.seriesNumber != null), JSON.stringify(refs.map((r) => r.seriesNumber)));
});

test("reloadStudyMetadata picks up a same-size instance that arrives later as part of the slide", async () => {
  const metas = [
    metadata([inst("9.2", "VOLUME", 40000, 30000)]),
    metadata([inst("9.2", "VOLUME", 40000, 30000), inst("9.6", "VOLUME", 40000, 30000)]),
  ];
  let n = 0;
  const source = { wsReady: true, wsRequest: async () => ({ metadata: metas[Math.min(n++, 1)] }), can: () => false };
  const prevDoc = globalThis.document;
  globalThis.document = { dispatchEvent: () => {} };
  try {
    const store = new S.StudyStore(source, {});
    const entry = await store.getOrLoadStudy("1.2.3");
    assert.equal(S.slideOwnsSop(entry.seriesList[0], "9.6"), false);
    await store.reloadStudyMetadata("1.2.3");
    assert.ok(S.slideOwnsSop(entry.seriesList[0], "9.6"));
  } finally {
    globalThis.document = prevDoc;
  }
});

test("a slide's cached thumbnail follows its representative: a same-size THUMBNAIL added later is the one shown", async () => {
  const metas = [
    metadata([inst("9.8", "VOLUME", 4000, 3000), inst("9.9", "VOLUME", 1000, 750)]),
    metadata([inst("9.8", "VOLUME", 4000, 3000), inst("9.9", "VOLUME", 1000, 750), inst("9.5", "THUMBNAIL", 1000, 750)]),
  ];
  let n = 0;
  const rendered = [];
  let releaseFirst = null;
  const source = {
    wsReady: true,
    can: () => false,
    wsRequest: async (action, payload) => {
      if (action === "studies.metadata") return { metadata: metas[Math.min(n++, 1)] };
      if (action === "studies.render") {
        rendered.push(payload.sopInstanceUID);
        if (payload.sopInstanceUID === "9.9" && releaseFirst === null) await new Promise((resolve) => { releaseFirst = resolve; });
        return { dataBytes: new TextEncoder().encode(payload.sopInstanceUID), mimeType: "image/jpeg" };
      }
      return {};
    },
  };
  const prevDoc = globalThis.document;
  globalThis.document = { dispatchEvent: () => {} };
  const text = async (thumb) => (thumb ? Buffer.from(await (await fetch(thumb.imageSrc)).arrayBuffer()).toString() : null);
  try {
    const store = new S.StudyStore(source, {});
    const entry = await store.getOrLoadStudy("1.2.3");
    const slide = entry.seriesList[0];
    assert.equal(slide.representative.sopInstanceUID, "9.9");
    // The first thumbnail is still in flight when the THUMBNAIL arrives.
    const stale = store.loadThumbnail(entry, slide);
    await new Promise((resolve) => setImmediate(resolve));
    await store.reloadStudyMetadata("1.2.3");
    assert.equal(slide.representative.sopInstanceUID, "9.5");
    const fresh = store.loadThumbnail(entry, slide);
    releaseFirst();
    assert.equal(await text(await stale), "9.9");
    assert.equal(await text(await fresh), "9.5");
    // Asked again (a panel rebuild): the THUMBNAIL's, never the older in-flight one's.
    assert.equal(await text(await store.loadThumbnail(entry, slide)), "9.5");
    assert.deepEqual(rendered, ["9.9", "9.5"]);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("a page without the series list's rule is told which module script it lacks", () => {
  const file = require.resolve("../src/viewer/study-store.js");
  const DVPrivateTags = require("../src/viewer/private-tags.js");
  const context = vm.createContext({ console, DVPrivateTags, module: { exports: {} } });
  vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: file });
  context.metadata = metadata([inst("9.1", "VOLUME", 800, 300)]);
  const build = () => vm.runInContext("module.exports.buildSeriesList(metadata)", context);
  assert.throws(build, /src\/core\/viewer-core\/register\.js \(a module script\)/);
  context.DVSeriesParts = require("../src/core/viewer-core/series-parts.js");
  assert.equal(build().length, 1);
});

test("a slide's tags are its base level's, not its thumbnail's", () => {
  const e = S.buildSeriesList(metadata([inst("9.5", "THUMBNAIL", 625, 500), inst("9.6", "VOLUME", 40000, 32000)]))[0];
  assert.equal(e.representative.sopInstanceUID, "9.5");
  assert.match(e.imageType, /VOLUME/);
});
test("how many channels a slide has: its optical paths in one file or in a file each, the label's not counted", () => {
  const paths = (...ids) => ({ OpticalPathSequence: ids.map((id) => ({ OpticalPathIdentifier: id })) });
  const channels = (...list) => S.buildSeriesList(metadata(list))[0].slideChannels;
  assert.equal(channels(inst("9.1", "VOLUME", 4000, 3000)), 1);
  assert.equal(channels({ ...inst("9.1", "VOLUME", 4000, 3000), ...paths("1") }, { ...inst("9.2", "VOLUME", 1000, 750), ...paths("1") }, { ...inst("9.3", "LABEL", 500, 500), ...paths("9") }), 1);
  assert.equal(channels({ ...inst("9.1", "VOLUME", 4000, 3000), ...paths("1", "2", "3") }), 3);
  assert.equal(channels({ ...inst("9.1", "VOLUME", 4000, 3000), ...paths("1") }, { ...inst("9.2", "VOLUME", 4000, 3000), ...paths("2") }), 2);
  assert.equal(channels({ ...inst("9.1", "VOLUME", 4000, 3000), NumberOfOpticalPaths: 4 }), 4);
});
test("a part of a split series has its own image's laterality, view and orientation, never another's", () => {
  const mg = (n, more) => ({ SOPInstanceUID: `8.${n}`, SOPClassUID: "1.2.840.10008.5.1.4.1.1.1.2", InstanceNumber: n, Rows: 8, Columns: 8, ...more });
  const instances = [
    mg(1, { ImageLaterality: "R", ViewPosition: "CC", ImageType: "ORIGINAL\\PRIMARY", ImageOrientationPatient: "1\\0\\0\\0\\1\\0" }),
    mg(2, { ImageLaterality: "L", ViewPosition: "CC" }),
    mg(3, { NumberOfFrames: 12 }),
  ];
  const split = (list, row = list[0]) => S.buildSeriesList({ StudyInstanceUID: "8", series: [{ ...row, SeriesInstanceUID: "8.0", instances: list }] });
  const clip = split(instances).find((s) => s.instances[0].sopInstanceUID === "8.3");
  assert.deepEqual([clip.laterality, clip.viewPosition, clip.imageType, clip.imageOrientation], [null, null, null, null]);
  const left = split(instances).find((s) => s.instances[0].sopInstanceUID === "8.2");
  assert.deepEqual([left.laterality, left.viewPosition], ["L", "CC"]);
  // What only the series says is every part's.
  const clips = split([mg(1, { NumberOfFrames: 5 }), mg(2, { NumberOfFrames: 5 })], { Laterality: "L", BodyPartExamined: "BREAST" });
  assert.deepEqual(clips.map((s) => [s.laterality, s.bodyPart]), [["L", "BREAST"], ["L", "BREAST"]]);
});
