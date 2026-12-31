"use strict";
// planOpen (src/hanging/): what the viewer will need for a study, without a viewer. Held to the running viewer: the
// real HangingController, the grid's own series activation and the real StudyStore open the same synthetic study over a
// source that records what it is asked.
const test = require("node:test");
const assert = require("node:assert/strict");
// The viewer's scripts take $ from DV when they load: there is no page here.
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0, trigger() {} });
const { StudyStore } = require("../src/viewer/study-store.js");
const HP = require("../src/viewer/hanging-protocol.js");
const HS = require("../src/viewer/hanging-save.js");
const { HangingController } = require("../src/viewer/hanging-controller.js");
const { ViewportGrid } = require("../src/viewer/viewport-grid.js");
const { SurfaceManager } = require("../src/viewer/surface-manager.js");
const vectors = require("../src/hanging/vectors.json");

let H, VC;
test.before(async () => {
  H = await import("../src/hanging/index.js");
  VC = await import("../src/core/viewer-core/index.js");
});

// ---- synthetic studies ----

const AXIAL = [1, 0, 0, 0, 1, 0];
const CT = "1.2.840.10008.5.1.4.1.1.2";
const PDF = "1.2.840.10008.5.1.4.1.1.104.1";
const SR = "1.2.840.10008.5.1.4.1.1.88.11";
// series: { n, modality, description, images, orientation?, frames?, laterality?, view?, intent?, sopClass?, bodyPart?
// }
function flatRows(study, date, description, series) {
  return series.flatMap((s) =>
    Array.from({ length: s.images ?? 4 }, (_, k) => {
      const row = {
        StudyInstanceUID: study,
        StudyDate: date,
        StudyDescription: description,
        PatientID: "SYN-A",
        PatientBirthDate: "19700101",
        SeriesInstanceUID: `${study}.${s.n}`,
        SeriesNumber: s.n,
        SeriesDescription: s.description || "",
        Modality: s.modality,
        // Not in SOP order: the viewer goes by InstanceNumber.
        SOPInstanceUID: `${study}.${s.n}.${(s.images ?? 4) - k}`,
        SOPClassUID: s.sopClass || CT,
        InstanceNumber: k + 1,
      };
      if (!s.sopClass) Object.assign(row, { Rows: 8, Columns: 8 });
      if (s.orientation)
        Object.assign(row, { ImageOrientationPatient: s.orientation, ImagePositionPatient: [0, 0, k] });
      if (s.frames) row.NumberOfFrames = s.frames;
      if (s.laterality) row.ImageLaterality = s.laterality;
      if (s.view) row.ViewPosition = s.view;
      if (s.intent) row.PresentationIntentType = s.intent;
      if (s.bodyPart) row.BodyPartExamined = s.bodyPart;
      return row;
    }),
  );
}
const TAGS = {
  StudyInstanceUID: ["0020000D", "UI"],
  StudyDate: ["00080020", "DA"],
  StudyDescription: ["00081030", "LO"],
  PatientID: ["00100020", "LO"],
  PatientBirthDate: ["00100030", "DA"],
  SeriesInstanceUID: ["0020000E", "UI"],
  SeriesNumber: ["00200011", "IS"],
  SeriesDescription: ["0008103E", "LO"],
  Modality: ["00080060", "CS"],
  SOPInstanceUID: ["00080018", "UI"],
  SOPClassUID: ["00080016", "UI"],
  InstanceNumber: ["00200013", "IS"],
  Rows: ["00280010", "US"],
  Columns: ["00280011", "US"],
  ImageOrientationPatient: ["00200037", "DS"],
  ImagePositionPatient: ["00200032", "DS"],
  NumberOfFrames: ["00280008", "IS"],
  ImageLaterality: ["00200062", "CS"],
  ViewPosition: ["00185101", "CS"],
  PresentationIntentType: ["00080068", "CS"],
  BodyPartExamined: ["00180015", "CS"],
  NumberOfSeriesRelatedInstances: ["00201209", "IS"],
};
const dicomJson = (row) =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      TAGS[k][0],
      { vr: TAGS[k][1], ...(v === "" ? {} : { Value: Array.isArray(v) ? v : [v] }) },
    ]),
  );
const onePerSeries = (rows, withCount) => {
  const count = (row) => rows.filter((r) => r.SeriesInstanceUID === row.SeriesInstanceUID).length;
  return rows
    .filter((row) => row.InstanceNumber === 1)
    .map((row) => (withCount ? { ...row, NumberOfSeriesRelatedInstances: count(row) } : row));
};
const summaryOf = (rows) => ({
  studyInstanceUID: rows[0].StudyInstanceUID,
  studyDate: rows[0].StudyDate,
  studyTime: "",
  studyDescription: rows[0].StudyDescription,
  modalities: [...new Set(rows.map((r) => r.Modality))],
});

const CUR = "1.2.50";
const PRI = "1.2.40";
const ct = (n, images, more = {}) => ({
  n,
  modality: "CT",
  description: `AX ${n}`,
  images,
  orientation: AXIAL,
  ...more,
});
const ctStudy = (study, date) =>
  flatRows(study, date, "CT CHEST", [
    { n: 1, modality: "CT", description: "SCOUT", images: 2 },
    ct(2, 3),
    ct(3, 9),
    ct(4, 5),
    ct(5, 4),
    ct(6, 2),
  ]);
const petStudy = (study, date) =>
  flatRows(study, date, "PET CT", [
    ct(1, 6),
    ct(2, 3),
    { n: 3, modality: "PT", description: "PET AC", images: 5, orientation: AXIAL },
    { n: 4, modality: "PT", description: "PET NAC", images: 4, orientation: AXIAL },
  ]);
const mrStudy = (study, date) =>
  flatRows(
    study,
    date,
    "MR BRAIN",
    [2, 4, 7, 3, 5, 6].map((images, i) => ({
      n: i + 1,
      modality: "MR",
      description: `T${i}`,
      images,
      orientation: AXIAL,
    })),
  );
const xrStudy = (study, date) =>
  flatRows(
    study,
    date,
    "XR CHEST",
    [1, 2, 3].map((n) => ({ n, modality: "DX", description: `VIEW ${n}`, images: 2 })),
  );
const usStudy = (study, date) =>
  flatRows(
    study,
    date,
    "US ABDOMEN",
    [1, 2, 3].map((n) => ({ n, modality: "US", description: `CLIP ${n}`, images: 1, frames: 10 })),
  );
const mgViews = [
  ["R", "CC"],
  ["L", "CC"],
  ["R", "MLO"],
  ["L", "MLO"],
];
const mgStudy = (study, date) =>
  flatRows(study, date, "MG SCREENING", [
    ...mgViews.map(([laterality, view], i) => ({
      n: i + 1,
      modality: "MG",
      description: `RAW ${laterality}${view}`,
      images: 2,
      laterality,
      view,
      intent: "FOR PROCESSING",
    })),
    ...[3, 0, 1, 2].map((v, i) => ({
      n: i + 11,
      modality: "MG",
      description: "VIEW",
      images: 2,
      laterality: mgViews[v][0],
      view: mgViews[v][1],
      intent: "FOR PRESENTATION",
    })),
    { n: 20, modality: "MG", description: "SPOT", images: 2, laterality: "R", view: "ML" },
  ]);
const STUDIES = {
  ct: ctStudy,
  mr: mrStudy,
  xr: xrStudy,
  mg: mgStudy,
  "mg-cc": mgStudy,
  "mg-mlo": mgStudy,
  default: usStudy,
  "mpr-quad": ctStudy,
  "mpr-3d": ctStudy,
  "petct-fusion": petStudy,
  compare: ctStudy,
};

// ---- the running viewer ----

// What the viewer asks for when it opens CUR with `protocols`, and PRI as the patient's other study when given: every
// request, in order, as { action, study, series, sop }.
async function runViewer({ protocols, current, prior }) {
  const asked = [];
  let picturesDone;
  const pictures = new Promise((resolve) => {
    picturesDone = resolve;
  });
  const rowsOf = new Map([[CUR, current], ...(prior ? [[PRI, prior]] : [])]);
  const metadata = (uid) =>
    VC.buildStudyMetadata(
      uid,
      rowsOf
        .get(uid)
        .slice()
        .sort((a, b) => (`${a.SOPInstanceUID}.dcm` < `${b.SOPInstanceUID}.dcm` ? -1 : 1))
        .map((row) => ({ metadata: row })),
    );
  const source = {
    wsReady: true,
    capabilities: ["textureFirst"],
    can: (c) => c === "textureFirst",
    async wsRequest(action, payload) {
      if (action === "studies.metadata") return { metadata: metadata(payload.studyInstanceUID) };
      const study = payload.studyInstanceUID;
      const row = payload.sopInstanceUID
        ? rowsOf.get(study).find((r) => r.SOPInstanceUID === payload.sopInstanceUID)
        : null;
      asked.push({
        action,
        study,
        series: payload.seriesInstanceUID || row.SeriesInstanceUID,
        sop: payload.sopInstanceUID || null,
      });
      // A whole stack takes longer to read than the pictures of the series panel.
      await (action === "studies.imageStackTexture" ? pictures : new Promise((resolve) => setImmediate(resolve)));
      return { texture: { compression: "none" }, dataBytes: new Uint8Array(4), mimeType: "image/jpeg" };
    },
  };
  const { DV } = globalThis;
  const before = { document: globalThis.document, gpu: DV.resolveGpuRenderMode };
  globalThis.document = { dispatchEvent() {} };
  DV.resolveGpuRenderMode = () => true;
  const idle = [StudyStore.LOSSLESS_IDLE_MS, StudyStore.LOSSLESS_IDLE_POLL_MS];
  [StudyStore.LOSSLESS_IDLE_MS, StudyStore.LOSSLESS_IDLE_POLL_MS] = [5, 1];
  try {
    const store = new StudyStore(source);
    // A grid with the real activation, visibility and selection handling; its panes ask for the image they open on.
    const grid = Object.create(ViewportGrid.prototype);
    const pane = () => ({
      studyEntry: null,
      seriesIndex: -1,
      selectedSeriesImageIndex: 0,
      selectedFrameIndex: 0,
      isReserved: false,
      mprController: { active: false, isVolumeRendering: () => false },
      isVolumeRenderingAvailable: () => false,
      isMprAvailable: () => false,
      setDisplayRule() {},
      showReserved() {
        this.studyEntry = null;
        this.isReserved = true;
      },
      clearReserved() {
        this.isReserved = false;
      },
      async loadStudySeries(entry, index) {
        this.isReserved = false;
        this.studyEntry = entry;
        this.seriesIndex = index;
        grid._handleSelectionChanged();
        const first = entry.seriesList[index].instances[0];
        await source.wsRequest("studies.imageTexture", {
          studyInstanceUID: first.studyInstanceUID,
          seriesInstanceUID: first.seriesInstanceUID,
          sopInstanceUID: first.sopInstanceUID,
          frameIndex: 0,
        });
      },
    });
    Object.assign(grid, {
      studyStore: store,
      controllers: [],
      activeIndex: 0,
      seriesPanel: null,
      paneLink: { enabled: false, resetPaneLinks() {}, refreshOverlays() {} },
      onActiveControllerChanged() {},
      onPanesChanged: null,
      _updatePriorLabels() {},
      setSurfaceCalibration() {},
      surfaceControllers: () => grid.controllers,
      setLayout(layout) {
        grid.layout = layout;
        grid.controllers = Array.from({ length: ViewportGrid.PANE_COUNT_BY_LAYOUT[layout] }, pane);
      },
    });
    const controller = new HangingController({
      grid,
      studyStore: store,
      store: { load: async () => protocols, list: () => protocols, on() {} },
    });

    // viewer-main.js loadCurrentStudyAndRelated, in its order.
    const entry = await store.getOrLoadStudy(CUR);
    store.initializeStudyPrefetchQueue(entry);
    const { initial } = await controller.open({ entry, protocols: controller.store.load() });
    store.runQueue();
    store.runLosslessQueue();
    const thumbnails = (e) =>
      Promise.allSettled(
        e.seriesList
          .filter((s) => s.representative && s.representative.kind === "image")
          .map((s) => store.loadThumbnail(e, s)),
      );
    // SeriesPanel._onExpand, which render() starts and doesn't wait for.
    store.getOrLoadStudy(CUR).then(thumbnails).then(picturesDone);
    controller.relatedSettled([summaryOf(current), ...(prior ? [summaryOf(prior)] : [])]);
    await initial;
    for (let quiet = 0, seen = -1; quiet < 5;) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      quiet = asked.length === seen && store.isIdle() ? quiet + 1 : 0;
      seen = asked.length;
    }
    return { asked, protocol: controller.protocol, plan: controller.mainPlan };
  } finally {
    [StudyStore.LOSSLESS_IDLE_MS, StudyStore.LOSSLESS_IDLE_POLL_MS] = idle;
    globalThis.document = before.document;
    DV.resolveGpuRenderMode = before.gpu;
  }
}

const distinct = (list) => [...new Set(list)];
// The series of an order's items (an item names an instance or a series).
const seriesOf = (items, rows) =>
  items.map((item) => item.series || rows.find((r) => r.SOPInstanceUID === item.sop).SeriesInstanceUID);
// An order in its two parts: one image of each series, then the rest.
function parts(items, rows) {
  const series = seriesOf(items, rows);
  const first = [];
  const rest = [];
  items.forEach((item, i) =>
    (first.some((f) => f.series === series[i]) ? rest : first).push({ ...item, series: series[i] }),
  );
  return { first, rest };
}
const isRaw = (rows) => (uid) =>
  rows.find((r) => r.SeriesInstanceUID === uid).PresentationIntentType === "FOR PROCESSING";

for (const builtin of HP.BUILTIN_PROTOCOLS) {
  const key = builtin.id.replace("builtin:", "");
  if (key === "mg-baseline") continue; // needs two others: below
  // A built-in of the Protocol menu is never chosen on its own: the reader's copy of it, applied automatically.
  const protocol = builtin.auto ? builtin : { ...builtin, id: "personal:copy", scope: "personal", auto: true };
  for (const withPrior of [true, false]) {
    test(`the order of the running viewer: ${key}, ${withPrior ? "with" : "without"} a prior`, async () => {
      const current = STUDIES[key](CUR, "20260601");
      const prior = withPrior ? STUDIES[key](PRI, "20250601") : null;
      const viewer = await runViewer({ protocols: [protocol], current, prior });
      assert.equal(viewer.protocol.id, protocol.id);

      const plan = H.planOpen({
        current: { summary: summaryOf(current), headers: current.map(dicomJson) },
        candidates: prior ? [summaryOf(prior)] : [],
        priorHeaders: prior ? { [PRI]: prior.map(dicomJson) } : undefined,
        protocols: [protocol],
        station: { screens: [{ role: "primary" }] },
      });
      const asked = viewer.asked.filter((a) => a.study === CUR);
      const raw = isRaw(current);
      const { first, rest } = parts(plan.order, current);
      // Each series when the viewer first asks for it. A raw series it asks for one thumbnail of, in the middle: last
      // here.
      const firstAsked = distinct(asked.map((a) => a.series));
      assert.deepEqual(
        first.map((i) => i.series),
        [...firstAsked.filter((s) => !raw(s)), ...firstAsked.filter(raw)],
      );
      // The same image as the viewer's first one of that series.
      for (const item of first) assert.equal(item.sop, asked.find((a) => a.series === item.series).sop, item.series);
      // What follows the first images: the whole series, in the order the viewer reads them in. A pane's series are all
      // read at once, the queue's lanes starting in pane order.
      const whole = distinct(asked.filter((a) => a.action === "studies.imageStackTexture").map((a) => a.series));
      const wholeSeries = key === "default" ? whole : whole.filter((s) => !raw(s));
      assert.deepEqual(
        distinct(rest.map((i) => i.series)).filter((s) => !raw(s)),
        wholeSeries,
      );

      // The prior: on screen by the same plan, what its panes show first.
      const hung = viewer.plan.filter((a) => a.study === "prior");
      assert.deepEqual(plan.priors, hung.length ? [PRI] : []);
      if (hung.length) {
        const askedPrior = distinct(viewer.asked.filter((a) => a.study === PRI).map((a) => a.series));
        assert.deepEqual(distinct(seriesOf(plan.priorOrder[PRI], prior)).slice(0, askedPrior.length), askedPrior);
      }
    });
  }
}

test("a mammogram with its prior and the baseline: both are to be downloaded, chosen from all the patient's studies", () => {
  const protocol = { ...HP.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:mg-baseline"), id: "personal:copy", scope: "personal", auto: true };
  const dates = { [CUR]: "20260601", [PRI]: "20250601", "1.2.3.7": "20230601", "1.2.3.8": "20190601" };
  const studies = Object.fromEntries(Object.entries(dates).map(([uid, date]) => [uid, mgStudy(uid, date)]));
  const given = { candidates: Object.keys(dates).filter((uid) => uid !== CUR).map((uid) => summaryOf(studies[uid])), protocols: [protocol] };
  const first = H.planOpen({ ...given, current: { summary: summaryOf(studies[CUR]) } });
  assert.deepEqual(first.priors, [PRI, "1.2.3.8"], "by the summaries alone");
  const priorHeaders = { [PRI]: studies[PRI].map(dicomJson) };
  const headers = studies[CUR].map(dicomJson);
  const second = H.planOpen({ ...given, current: { summary: summaryOf(studies[CUR]), headers }, priorHeaders });
  assert.deepEqual(second.priors, [PRI, "1.2.3.8"]);
  assert.ok(second.priorOrder[PRI].length > 0);
  assert.deepEqual(second.priorOrder["1.2.3.8"], [], "its headers aren't there yet");
  // Only the one that selectPrior names: the protocol doesn't fit, and the usual one is hung.
  const one = H.planOpen({ ...given, candidates: [summaryOf(studies[PRI])], current: { summary: summaryOf(studies[CUR]) } });
  assert.deepEqual(one.priors, [PRI]);
});

test("an overlay of the prior on the open study's CT: the prior is loaded for it, that series first", () => {
  const current = flatRows(CUR, "20260601", "CT CHEST", [ct(1, 2)]);
  const prior = flatRows(PRI, "20250601", "PET/CT CHEST", [ct(1, 2), { ...ct(2, 3), modality: "PT" }]);
  const protocol = { id: "personal:o", name: "o", scope: "personal", enabled: true, auto: true, match: {}, layout: "1x1", link: false, panes: [{ study: "current", modality: "CT", fuse: { modality: "PT", study: "prior" } }] };
  const plan = H.planOpen({ current: { summary: summaryOf(current), headers: current.map(dicomJson) }, candidates: [summaryOf(prior)], priorHeaders: { [PRI]: prior.map(dicomJson) }, protocols: [protocol], complete: [CUR, PRI] });
  assert.deepEqual(plan.priors, [PRI]);
  assert.equal(seriesOf(plan.priorOrder[PRI], prior)[0], prior.find((r) => r.Modality === "PT").SeriesInstanceUID);
});

test("the study's headers choose the protocol and the prior, as in the viewer, not its summary", async () => {
  // No BodyPartExamined and no region in the description; the host's summary knows more.
  const current = flatRows(CUR, "20260601", "CT FOLLOW UP", [ct(1, 2), ct(2, 5), ct(3, 3)]);
  const prior = flatRows(PRI, "20250601", "CT KNEE", [ct(1, 2), ct(2, 4)]);
  const mine = (name, match, panes) => ({
    id: `personal:${name}`,
    name,
    scope: "personal",
    enabled: true,
    auto: true,
    match,
    layout: "1x2",
    link: false,
    panes,
  });
  const protocols = [
    mine("chest", { bodyParts: ["CHEST"] }, [{ study: "current", rank: 1 }, { study: "current" }]),
    mine("pet", { modalities: ["PT"] }, [{ study: "current", rank: 2 }, { study: "current" }]),
    mine("any", {}, [{ study: "current" }, { study: "prior", sameAsPane: 0 }]),
  ];
  const viewer = await runViewer({ protocols, current, prior });
  assert.equal(viewer.protocol.name, "any");
  assert.ok(viewer.plan.some((a) => a.study === "prior"));
  const summary = { ...summaryOf(current), modalities: ["CT", "PT"], bodyParts: ["CHEST"] };
  const input = { candidates: [summaryOf(prior)], priorHeaders: { [PRI]: prior.map(dicomJson) }, protocols };
  const plan = H.planOpen({ ...input, current: { summary, headers: current.map(dicomJson) } });
  assert.deepEqual(plan.priors, [PRI]);
  assert.equal(seriesOf(plan.order, current)[0], viewer.asked.find((a) => a.study === CUR).series);
  assert.deepEqual(
    plan,
    H.planOpen({ ...input, current: { summary: summaryOf(current), headers: current.map(dicomJson) } }),
  );
  // Without headers the summary is all there is.
  assert.deepEqual(H.planOpen({ ...input, current: { summary, headers: [] } }).priors, []);
});

test("a study listed as complete is named by its instances only, and one image is a whole series", () => {
  const current = ctStudy(CUR, "20260601");
  const prior = ctStudy(PRI, "20250601");
  const input = {
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [summaryOf(prior)],
    priorHeaders: { [PRI]: prior.map(dicomJson) },
    protocols: [],
  };
  const named = (items) => items.filter((i) => i.series).length;
  const open = H.planOpen(input);
  assert.ok(named(open.order) > 0 && named(open.priorOrder[PRI]) > 0);
  const complete = H.planOpen({ ...input, complete: [CUR, PRI] });
  assert.deepEqual(
    complete.order,
    open.order.filter((i) => i.sop),
  );
  assert.deepEqual(
    complete.priorOrder[PRI],
    open.priorOrder[PRI].filter((i) => i.sop),
  );
  assert.equal(complete.order.length, current.length);
  assert.equal(named(H.planOpen({ ...input, complete: [PRI] }).order), named(open.order));
  const single = onePerSeries(current, false);
  assert.equal(
    H.planOpen({ ...input, current: { ...input.current, headers: single.map(dicomJson) }, complete: [CUR] }).order
      .length,
    single.length,
  );
});

test("headers, panes, protocols and studies that aren't objects are passed over", () => {
  const current = ctStudy(CUR, "20260601");
  const prior = ctStudy(PRI, "20250601");
  const input = {
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [summaryOf(prior)],
    priorHeaders: { [PRI]: prior.map(dicomJson) },
    protocols: [],
  };
  const good = H.planOpen(input);
  const junk = [null, undefined, "x", 7, []];
  const broken = (panes) => ({
    name: "B",
    scope: "personal",
    enabled: true,
    auto: true,
    match: {},
    layout: "1x2",
    panes,
  });
  const worse = {
    current: { ...input.current, headers: [...junk, ...input.current.headers] },
    candidates: [null, ...input.candidates],
    priorHeaders: { [PRI]: [...junk, ...input.priorHeaders[PRI]] },
    protocols: [...junk, ...junk.map((pane) => broken([{ study: "current" }, pane])), broken([]), broken(null)],
    station: { screens: [null, { role: "primary" }] },
  };
  assert.deepEqual(H.planOpen(worse), good);
  assert.deepEqual(
    H.planOpen({ ...input, current: { ...input.current, headers: junk } }),
    H.planOpen({ ...input, current: { ...input.current, headers: [] } }),
  );
  assert.deepEqual(H.planOpen({ ...input, priorHeaders: { [PRI]: junk } }).priorOrder, { [PRI]: [] });
  assert.doesNotThrow(() => H.planOpen({ ...input, current: { ...input.current, headers: [{}] } }));
  assert.doesNotThrow(() => H.planOpen({ current: { headers: [{ "0020000E": null, 52009229: { Value: [null] } }] } }));
  assert.doesNotThrow(() => H.planOpen({ current: null, candidates: null, priorHeaders: null, protocols: null }));
  for (const value of junk) {
    assert.equal(H.validate(broken([{ study: "current" }, value])).valid, false);
    assert.equal(typeof H.describe(broken([{ study: "current" }, value])), "string");
    assert.equal(typeof H.describe(value), "string");
  }
});

test("panes and word lists of the wrong type don't throw, and such a protocol isn't chosen", () => {
  const current = ctStudy(CUR, "20260601");
  const input = (protocols) => ({
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [],
    protocols,
  });
  const good = H.planOpen(input([]));
  const base = { name: "B", scope: "personal", enabled: true, auto: true, match: {}, layout: "2x2" };
  const pane = { study: "current" };
  for (const wrong of ["lung", 7, true, { a: 1 }]) {
    const broken = [
      { ...base, panes: wrong },
      { ...base, panes: [{ ...pane, descriptions: wrong }] },
      ...["modalities", "bodyParts", "descriptions"].map((key) => ({
        ...base,
        match: { [key]: wrong },
        panes: [pane],
      })),
    ];
    for (const protocol of broken) {
      const text = JSON.stringify(protocol);
      assert.equal(typeof H.describe(protocol), "string", text);
      assert.equal(H.validate(protocol).valid, false, text);
      assert.deepEqual(H.planOpen(input([protocol])), good, text);
    }
    assert.deepEqual(H.planOpen(input(wrong)), good);
    assert.deepEqual(H.planOpen({ ...input([]), candidates: wrong, station: { screens: wrong } }), good);
  }
  assert.doesNotThrow(() => H.describe({ ...base, match: "CT", panes: [{ ...pane, descriptions: [null, "lung"] }] }));
});

test("every raw image comes after everything else, and one image of each series before the rest of any", () => {
  const current = mgStudy(CUR, "20260601");
  const { order } = H.planOpen({
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [],
    protocols: [],
  });
  const raw = seriesOf(order, current).map(isRaw(current));
  assert.ok(raw.includes(true));
  assert.equal(raw.indexOf(true), raw.lastIndexOf(false) + 1);
  const { first } = parts(order, current);
  const readable = first.filter((i) => !isRaw(current)(i.series));
  assert.equal(readable.length, 5);
  assert.deepEqual(
    order.slice(0, 5).map((i) => i.sop),
    readable.map((i) => i.sop),
  );
  // Every image of the study is in it, first to last of each series.
  assert.deepEqual(
    new Set(order.filter((i) => i.sop).map((i) => i.sop)),
    new Set(current.map((r) => r.SOPInstanceUID)),
  );
});

test("raw images inside a series of images to read come last too", () => {
  const current = flatRows(CUR, "20260601", "MG", [
    { n: 1, modality: "MG", images: 3 },
    { n: 2, modality: "MG", images: 2 },
  ]);
  current[1].PresentationIntentType = "FOR PROCESSING";
  const { order } = H.planOpen({
    current: {
      summary: summaryOf(current),
      headers: current.map((r) => dicomJson({ ...r, NumberOfSeriesRelatedInstances: 3 })),
    },
    candidates: [],
    protocols: [],
  });
  const raw = order.findIndex((i) => i.sop === current[1].SOPInstanceUID);
  assert.ok(
    order.slice(raw + 1).every((i) => !i.sop),
    "only its series' remaining instances after it",
  );
  assert.ok(
    !order.slice(0, raw).some((i) => i.series === current[0].SeriesInstanceUID),
    "the series isn't asked for whole before them",
  );
});

test("a multi-frame image: its first frame, then the rest; a PDF is in, an SR is not", () => {
  const current = flatRows(CUR, "20260601", "US", [
    { n: 1, modality: "US", images: 1, frames: 30 },
    { n: 2, modality: "DOC", images: 1, sopClass: PDF },
    { n: 3, modality: "SR", images: 1, sopClass: SR },
  ]);
  const { order } = H.planOpen({
    current: { summary: summaryOf(current), headers: onePerSeries(current, true).map(dicomJson) },
    candidates: [],
    protocols: [],
  });
  assert.deepEqual(order, [
    { sop: `${CUR}.1.1`, frames: [0, 1], priority: "interactive" },
    { sop: `${CUR}.2.1`, priority: "thumbnail" },
    { sop: `${CUR}.1.1`, priority: "visible" },
  ]);
});

test("one header per series gives the series order that all headers give", () => {
  for (const study of [ctStudy, mrStudy, mgStudy, xrStudy, petStudy]) {
    const current = study(CUR, "20260601");
    const prior = study(PRI, "20250601");
    const plan = (pick) => {
      const out = H.planOpen({
        current: { summary: summaryOf(current), headers: pick(current).map(dicomJson) },
        candidates: [summaryOf(prior)],
        priorHeaders: { [PRI]: pick(prior).map(dicomJson) },
        protocols: [],
      });
      return {
        priors: out.priors,
        order: distinct(seriesOf(out.order, current)),
        prior: distinct(seriesOf(out.priorOrder[PRI] || [], prior)),
      };
    };
    assert.deepEqual(
      plan((rows) => onePerSeries(rows, true)),
      plan((rows) => rows),
      study.name,
    );
  }
});

test("one header per series without a count: the images that aren't known are asked for by series", () => {
  const current = ctStudy(CUR, "20260601");
  const { order } = H.planOpen({
    current: { summary: summaryOf(current), headers: onePerSeries(current, false).map(dicomJson) },
    candidates: [],
    protocols: [],
  });
  const { first, rest } = parts(order, current);
  assert.equal(first.length, 6);
  assert.ok(first.every((i) => i.sop));
  assert.equal(rest.length, 6);
  assert.ok(rest.every((i) => i.series && !i.sop));
});

test("a prior without headers yet is named, with nothing to order; a study without headers goes by its summary", () => {
  const current = ctStudy(CUR, "20260601");
  const prior = ctStudy(PRI, "20250601");
  const withHeaders = H.planOpen({
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [summaryOf(prior)],
    protocols: [],
  });
  assert.deepEqual([withHeaders.priors, withHeaders.priorOrder], [[PRI], { [PRI]: [] }]);
  assert.deepEqual(
    H.planOpen({
      current: { summary: summaryOf(current), headers: [] },
      candidates: [summaryOf(prior)],
      protocols: [],
    }),
    { priors: [PRI], order: [], priorOrder: { [PRI]: [] }, volumes: {} },
  );
});

test("volumes: the series a pane shows in MPR or 3D, by study, once each; none without such a pane", () => {
  const current = ctStudy(CUR, "20260601");
  const headers = current.map(dicomJson);
  const view = (v) => ({ study: "current", view: v });
  const protocol = (panes, layout) => ({ id: "personal:v", scope: "personal", name: "Views", enabled: true, auto: true, match: { modalities: ["CT"] }, layout, link: false, panes });
  const planned = (protocols) => H.planOpen({ current: { summary: summaryOf(current), headers }, candidates: [], protocols });
  assert.deepEqual(planned([]).volumes, {});
  const mpr = planned([protocol([view("axial"), view("coronal"), view("sagittal"), view("3d")], "2x2")]);
  const stack = mpr.order.find((item) => item.priority === "interactive");
  const uid = current.find((row) => row.SOPInstanceUID === stack.sop).SeriesInstanceUID;
  assert.deepEqual(mpr.volumes, { [CUR]: [uid] });
});

test("a prior of another patient, by its headers, is not hung, and its pane takes the next series", () => {
  const current = ctStudy(CUR, "20260601");
  const prior = ctStudy(PRI, "20250601").map((row) => ({ ...row, PatientID: "SYN-B" }));
  const input = { current: { summary: summaryOf(current), headers: current.map(dicomJson) }, protocols: [] };
  const refused = H.planOpen({
    ...input,
    candidates: [summaryOf(prior)],
    priorHeaders: { [PRI]: prior.map(dicomJson) },
  });
  assert.deepEqual(refused, H.planOpen({ ...input, candidates: [] }));
  assert.equal(refused.order.filter((i) => i.priority === "interactive").length, 2);
});

test("a station's second screen hangs the prior a one-screen protocol has no pane for", () => {
  const current = usStudy(CUR, "20260601");
  const prior = usStudy(PRI, "20250601");
  const input = {
    current: { summary: summaryOf(current), headers: current.map(dicomJson) },
    candidates: [summaryOf(prior)],
    priorHeaders: { [PRI]: prior.map(dicomJson) },
    protocols: [],
  };
  assert.deepEqual(H.planOpen(input).priors, []);
  assert.deepEqual(
    H.planOpen({ ...input, station: { screens: [{ role: "primary" }, { role: "report" }] } }).priors,
    [],
    "a report screen hangs nothing",
  );
  const two = H.planOpen({ ...input, station: { screens: [{ role: "primary" }, { role: "viewer" }] } });
  assert.deepEqual(two.priors, [PRI]);
  assert.equal(two.priorOrder[PRI][0].sop, `${PRI}.1.1`);
});

test("the same input gives the same output, whatever the order of the headers, and leaves its input alone", () => {
  const current = mgStudy(CUR, "20260601");
  const prior = mgStudy(PRI, "20250601");
  const input = (flip) => ({
    current: { summary: summaryOf(current), headers: flip(current.map(dicomJson)) },
    candidates: flip([summaryOf(prior), summaryOf(current)]),
    priorHeaders: { [PRI]: flip(prior.map(dicomJson)) },
    protocols: [],
  });
  const a = input((list) => list);
  const before = JSON.stringify(a);
  const out = JSON.stringify(H.planOpen(a));
  assert.equal(JSON.stringify(a), before);
  assert.equal(JSON.stringify(H.planOpen(a)), out);
  assert.equal(JSON.stringify(H.planOpen(input((list) => [...list].reverse()))), out);
});

test("60 series take under 10 ms", () => {
  const current = flatRows(
    CUR,
    "20260601",
    "MR BRAIN",
    Array.from({ length: 60 }, (_, i) => ({
      n: i + 1,
      modality: "MR",
      description: `SERIES ${i}`,
      images: 20 + i,
      orientation: AXIAL,
    })),
  );
  const prior = current.map((row) => ({
    ...row,
    StudyInstanceUID: PRI,
    StudyDate: "20250601",
    SeriesInstanceUID: `9.${row.SeriesInstanceUID}`,
    SOPInstanceUID: `9.${row.SOPInstanceUID}`,
  }));
  const input = {
    current: { summary: summaryOf(current), headers: onePerSeries(current, true).map(dicomJson) },
    candidates: [summaryOf(prior)],
    priorHeaders: { [PRI]: onePerSeries(prior, true).map(dicomJson) },
    protocols: [],
  };
  // The best of a few: what it costs, not what else the machine was doing.
  const times = Array.from({ length: 10 }, () => {
    const t0 = performance.now();
    assert.equal(H.planOpen(input).order.length, 120);
    return performance.now() - t0;
  });
  assert.ok(Math.min(...times) < 10, `${Math.min(...times)} ms`);
});

// ---- validate, describe ----

test("validate accepts every built-in and a layout saved from the screen, and names what is wrong", () => {
  for (const protocol of HP.BUILTIN_PROTOCOLS)
    assert.deepEqual(H.validate(protocol), { valid: true, errors: [] }, protocol.id);
  const series = { modality: "MG", seriesDescription: "VIEW", laterality: "R", viewPosition: "CC" };
  const image = { modality: "MG", seriesDescription: "VIEW", laterality: "R", viewPosition: "CC", imageCount: 1 };
  const stack = { modality: "CT", seriesDescription: "THIN", parallelStack: true, imageCount: 90 };
  const study = (uid, studyDate, seriesList) => ({ uid, seriesList, summary: { studyInstanceUID: uid, studyDate, modalities: ["CT", "MG"], bodyParts: ["BREAST"] } });
  const studies = [study("1.1", "20260102", [image, stack, { ...stack, seriesDescription: "THIN BONE" }]), study("1.2", "20250102", [image])];
  const look = { window: { center: 40, width: 400, unit: "HU" }, slab: { mm: 10, projection: "mip" }, invert: true, colormap: "hot-iron" };
  const saved = HS.protocolOf(HS.draftOf({
    open: "1.1", studies, related: studies.map((s) => s.summary), link: true, layout: "1x2", screens: [{ layout: "2x2" }, { layout: "1x1" }],
    panes: [
      { screen: 0, studyUid: "1.1", seriesIndex: 0, display: { orient: ["P", "L"], size: "group" }, linked: { group: null, window: false } },
      { screen: 0, studyUid: "1.1", seriesIndex: 1, view: "3d", camera: "left", preset: "bone", linked: { group: "B", zoomPan: false } },
      { screen: 0, studyUid: "1.1", seriesIndex: 1, view: "coronal", look, fuse: { studyUid: "1.1", seriesIndex: 2, look: { colormap: "hot-iron", opacity: 0.5, window: look.window } } },
      { screen: 0, blank: true },
      { screen: 1, studyUid: "1.2", seriesIndex: 0 },
    ],
  }), { name: "Mine" });
  assert.deepEqual(H.validate(saved), { valid: true, errors: [] });
  const members = new Set(saved.panes.flatMap((pane) => Object.keys(pane)));
  for (const member of ["blank", "sameSeriesAs", "sameAsPane", "look", "linked", "fuse", "display", "preset"]) assert.ok(members.has(member), member);
  const good = {
    name: "P",
    scope: "org",
    layout: "1x2",
    match: {},
    panes: [{ study: "current" }, { study: "prior", sameAsPane: 0 }],
  };
  assert.deepEqual(H.validate(good).errors, []);
  const wrong = [
    [null, /object/],
    [{ ...good, name: " " }, /name/],
    [{ ...good, scope: "team" }, /scope/],
    [{ ...good, layout: "5x5" }, /layout/],
    [{ ...good, panes: [] }, /pane/],
    [{ ...good, panes: [{ study: "other" }] }, /pane 1.*study/],
    [{ ...good, panes: [{ study: "current", sameAsPane: 4 }] }, /pane 1.*sameAsPane/],
    [{ ...good, panes: [{ study: "current", sameAsPane: 0 }] }, /pane 1.*sameAsPane/],
    [{ ...good, layout: "1x1" }, /2 panes.*1x1/],
    [{ ...good, match: { modality: ["CT"] } }, /match.*modality/],
    [{ ...good, match: { modalities: "CT" } }, /match.*modalities/],
    [{ ...good, panes: [{ study: "current", StudyInstanceUID: "1.2.3" }] }, /pane 1.*StudyInstanceUID/],
    [{ ...good, panes: [{ study: "current", plane: "oblique" }] }, /pane 1.*plane/],
    [{ ...good, panes: [{ study: "current", display: { orient: ["A", "P"] } }] }, /pane 1.*orient/],
    [{ ...good, panes: [{ study: "current", screen: 1 }] }, /pane 1.*screen/],
    [{ ...good, screens: [{ layout: "1x1" }, { layout: "9x9" }] }, /screen 2.*layout/],
    [{ ...good, panes: [{ study: "current", fuse: {} }] }, /pane 1.*fuse/],
    [{ ...good, panes: [{ study: "current", fuse: { modality: "PT", uid: "1.2" } }] }, /pane 1: fuse.*uid/],
    [{ ...good, panes: [{ study: "current", fuse: { modality: "PT", look: { opacity: 40 } } }] }, /pane 1: fuse.*opacity/],
    [{ ...good, panes: [{ study: "current", look: { window: { center: 1, width: 2 } } }] }, /pane 1: look.*window/],
    [{ ...good, panes: [{ study: "current", linked: { group: "Z" } }] }, /pane 1: linked.*group/],
    [{ ...good, panes: [{ study: "current" }, { study: "current", sameSeriesAs: 1 }] }, /pane 2.*sameSeriesAs/],
    [{ ...good, studies: [] }, /studies/],
    [{ ...good, studies: [{ modalities: ["CT"] }, { modalities: [] }] }, /study 2/],
    [{ ...good, studies: [{ modality: ["CT"] }] }, /study 1.*modality/],
    [{ ...good, studies: ["CT", "PT", "SM", "MR", "US"].map((m) => ({ modalities: [m] })) }, /studies.*1 to 4/],
    [{ ...good, studies: [{ prior: 1 }] }, /study 1.*prior/],
    [{ ...good, studies: [{ modalities: ["CT"] }, { prior: 0 }] }, /study 2.*prior/],
    [{ ...good, studies: [{ modalities: ["CT"] }, { prior: 1, modalities: ["CT"] }] }, /study 2.*modalities/],
    [{ ...good, panes: [{ study: "third" }] }, /pane 1.*no rule for "third"/],
    [{ ...good, panes: [{ study: "current", fuse: { modality: "PT", study: "third" } }] }, /pane 1: fuse.*no rule/],
    [{ ...good, panes: [{ study: "current", fuse: { modality: "PT", study: "older" } }] }, /pane 1: fuse: study/],
  ];
  assert.deepEqual(H.validate({ ...good, studies: [{}, { prior: 1 }, { prior: "oldest" }], panes: [{ study: "current", fuse: { modality: "PT", study: "prior" } }, { study: "third", sameAsPane: 0 }] }).errors, []);
  for (const [protocol, message] of wrong) {
    const { valid, errors } = H.validate(protocol);
    assert.equal(valid, false, JSON.stringify(protocol));
    assert.ok(
      errors.some((e) => message.test(e)),
      `${message}: ${errors}`,
    );
  }
});

test("4x4: a layout of the grid and of a protocol, which keeps sixteen panes saved from one screen", () => {
  assert.equal(ViewportGrid.PANE_COUNT_BY_LAYOUT["4x4"], 16);
  assert.deepEqual(HP.HP_LAYOUT_SHAPES["4x4"], [4, 4]);
  assert.equal(HP.HP_MAX_PANES, 16, "a screen holds the largest layout");
  // Every layout of the grid is one that a protocol may name, and the other way round.
  assert.deepEqual(Object.keys(ViewportGrid.PANE_COUNT_BY_LAYOUT).sort(), Object.keys(HP.HP_LAYOUT_SHAPES).sort());
  for (const [name, [rows, cols]] of Object.entries(HP.HP_LAYOUT_SHAPES)) assert.equal(ViewportGrid.PANE_COUNT_BY_LAYOUT[name], rows * cols, name);
  const seriesList = [{ modality: "CT", seriesDescription: "AXIAL" }];
  const studies = [{ uid: "1.1", seriesList, summary: { studyInstanceUID: "1.1", modalities: ["CT"] } }];
  const panes = Array.from({ length: 16 }, () => ({ studyUid: "1.1", seriesIndex: 0 }));
  const saved = HS.protocolOf(HS.draftOf({ open: "1.1", studies, related: [], layout: "4x4", panes }), { name: "Sixteen" });
  assert.equal(saved.panes.length, 16);
  assert.deepEqual(H.validate(saved), { valid: true, errors: [] });
  const good = { name: "P", scope: "org", layout: "4x4", match: {}, panes: [{ study: "current" }] };
  assert.deepEqual(H.validate(good).errors, []);
  assert.deepEqual(H.validate({ ...good, screens: [{ layout: "4x4" }, { layout: "4x4" }] }).errors, []);
  assert.equal(H.validate({ ...good, layout: "4x5" }).valid, false);
});

test("describe says what a protocol is for and what it hangs", () => {
  const of = (id) => H.describe(HP.BUILTIN_PROTOCOLS.find((p) => p.id === `builtin:${id}`));
  assert.equal(of("ct"), "CT, PT: 1x2; the main series, the prior's series like pane 1");
  assert.equal(of("mr"), "MR: 2x2; the main series, series 2, series 3, the prior's series like pane 1");
  assert.equal(of("mg-cc"), "MG: 2x2; prior R CC, prior L CC, R CC, L CC");
  assert.equal(of("mg-baseline").slice(0, 60), "MG and the prior and the oldest prior: 2x2 + 2x2 + 2x2; R CC");
  assert.match(of("mg-baseline"), /the oldest prior's series like pane 4$/);
  assert.equal(of("mpr-3d"), "Any study: 2x2; axial MPR, coronal MPR, sagittal MPR, 3D");
  assert.equal(of("petct-fusion"), "PT: 1x2, linked; CT fused with PT, PT");
  assert.match(of("mg"), /^MG: 2x2 \+ 2x2; R CC, L CC, R MLO, L MLO, the prior's series like pane 1,/);
  assert.equal(
    H.describe({
      layout: "1x1",
      match: { modalities: ["CT"], bodyParts: ["CHEST"], descriptions: ["low dose"] },
      panes: [{ study: "current", plane: "axial", descriptions: ["lung", "thin"] }],
    }),
    'CT, CHEST, "low dose": 1x1; axial "lung" or "thin"',
  );
  assert.equal(
    H.describe({
      layout: "2x2",
      studies: [{ modalities: ["CT", "PT"] }, { modalities: ["SM"] }],
      panes: [{ study: "current", modality: "PT", words: ["corrected"] }, { study: "current", blank: true }, { study: "prior", modality: "SM", rank: 1 }],
    }),
    'CT/PT and SM: 2x2; PT "corrected", empty, prior SM series 2',
  );
});

// ---- the vectors a host runs, and the module itself ----

test("vectors.json: planOpen", () => {
  assert.ok(vectors.planOpen.length >= 4);
  for (const { name, input, output } of vectors.planOpen) assert.deepEqual(H.planOpen(input), output, name);
});

test("the module's selectProtocol and selectPrior are the viewer's own", () => {
  assert.equal(H.selectProtocol, HP.selectProtocol);
  assert.equal(H.selectPrior, HP.selectPrior);
  assert.equal(H.priorRelevance, HP.priorRelevance);
  for (const { name, current, related, priors, prior } of vectors.priors)
    assert.equal(H.selectPrior(current, related, priors)?.studyInstanceUID ?? null, prior, name);
  assert.deepEqual(Object.keys(H).sort(), ["FEATURES", "describe", "planOpen", "priorRelevance", "selectPrior", "selectProtocol", "validate"]);
});

test("while not every series of the open study is known a pane for a prior is still one to come", () => {
  const current = flatRows(CUR, "20260601", "CT CHEST", [{ ...ct(1, 2), description: "T1" }, { ...ct(2, 2), description: "T2" }]);
  const [first, second] = [...new Set(current.map((r) => r.SeriesInstanceUID))];
  const pane = (series) => ({ study: "current", descriptions: [current.find((r) => r.SeriesInstanceUID === series).SeriesDescription] });
  const own = (id, order, panes) => ({ id: `personal:${id}`, name: id, scope: "personal", enabled: true, auto: true, order, match: { modalities: ["CT"] }, layout: "1x2", link: false, panes });
  const protocols = [own("a", 1, [pane(first), { study: "prior" }]), own("b", 2, [pane(second), pane(first)])];
  const plan = (more) => H.planOpen({ current: { summary: summaryOf(current), headers: current.map(dicomJson) }, candidates: [], protocols, complete: [CUR], ...more });
  const firstOf = (given) => seriesOf(given.order, current)[0];
  assert.equal(firstOf(plan({ incomplete: [CUR] })), first);
  assert.equal(firstOf(plan({})), second);
});
