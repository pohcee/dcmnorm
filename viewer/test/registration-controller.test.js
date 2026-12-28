"use strict";
// A registration that is no longer wanted: the controller cancels it at the source, and an answer that still comes changes
// nothing on the panes.
const test = require("node:test");
const assert = require("node:assert/strict");
const DV = (globalThis.DV = globalThis.DV || {});
const FR = require("../src/viewer/frame-registry.js");
const { PaneRegistration } = require("../src/viewer/registration-controller.js");
const { plgSideRelation, plgSidesOf, plgStatedSide, plgText } = require("../src/viewer/pane-link-geometry.js");
const { studyRefusal } = require("../src/viewer/hanging-protocol.js");

Object.assign(DV, FR, {
  FR_REGISTRABLE_MODALITIES: new Set(["CT", "MR", "PT"]),
  getSeriesImageInstances: (series) => series.instances.filter((i) => !i.kind || i.kind === "image"),
  mprSub: (a, b) => a.map((v, i) => v - b[i]),
  mprScale: (a, t) => a.map((v) => v * t),
  mprDot: (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0),
  plgPaneLinkDescriptor: (controller) => controller.descriptor,
  plgResolvePaneBasis: (controller) => controller.basis,
  plgSideRelation,
  plgSidesOf,
  plgText,
  plgPatientPointFromPixel: (basis, px, py) => basis.origin.map((v, i) => v + px * basis.mmPerPxCol * basis.rowDir[i] + py * basis.mmPerPxRow * basis.colDir[i]),
  studyRefusal,
  getSeriesDisplayLabel: (series) => series.seriesDescription,
});

const CURRENT = "2.25.1";
const PATIENT = { PatientID: "SYN-R", PatientBirthDate: "19700101" };
const MOVED = [1, 0, 0, 5, 0, 1, 0, -3, 0, 0, 1, 20, 0, 0, 0, 1];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function pane(study, frame) {
  return {
    selectedSeries: { instances: [{}, {}, {}], seriesDescription: `Series of ${study}` },
    descriptor: { studyInstanceUID: study, seriesInstanceUID: `${study}.${frame}`, frameOfReferenceUID: `${study}.${frame}.9`, patientId: "SYN-R", modality: "CT" },
    studyEntry: { metadata: { ...PATIENT, series: [] } },
    basis: { mode: "mpr", origin: [0, 0, 0], normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0], width: 300, height: 200, mmPerPxCol: 1, mmPerPxRow: 1 },
  };
}

// Two panes (the current study and a prior) linked through a PaneRegistration, over a source that answers when told to.
function rig() {
  const asked = [];
  const cancelled = [];
  const released = [];
  const source = {
    releaseRegistration: () => released.push(asked.length),
    can: (what) => what === "register",
    wsRequest(action, payload) {
      const job = { action, payload };
      const promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
      promise.requestId = `r${asked.push(job)}`;
      return promise;
    },
    cancel: (ids) => cancelled.push(...ids),
  };
  const current = pane(CURRENT, 1);
  const prior = pane("2.25.2", 1);
  const grid = { controllers: [current, prior], currentStudyUid: CURRENT, activeController: current, source };
  const link = { enabled: true, registry: new FR.FrameRegistry(), grid, refreshOverlays: () => link.registration.update() };
  const status = [];
  link.registration = new PaneRegistration(link, { setStatus: (text) => status.push(text) });
  const edge = () => {
    const found = link.registry.getEdge(FR.frFrameKey(prior.descriptor), FR.frFrameKey(current.descriptor));
    return found && found.edge;
  };
  return { link, registration: link.registration, grid, current, prior, asked, cancelled, released, status, edge, hud: () => (link.registration.hudFor(prior) || {}).text };
}

const good = { matrix: MOVED, confidence: 0.9, type: "rigid", qualityLabel: "good", consistent: true, engine: "dcmnorm" };

test("the automatic run's answer links the panes; a pair without one says not aligned and why", async () => {
  const a = rig();
  a.registration.update();
  assert.equal(a.asked.length, 1);
  assert.match(a.hud(), /^Registering/);
  a.asked[0].resolve(good);
  await tick();
  assert.deepEqual(a.edge().matrix, MOVED);
  assert.deepEqual(a.cancelled, []);
  for (const [answer, note] of [
    [{ ...good, type: "translation", confidence: 0.25 }, "no confident automatic match"],
    [{ code: "REGISTRATION_TOO_FEW_SLICES" }, "too few slices"],
    [{ code: "REGISTRATION_NO_OVERLAP" }, "no overlap found"],
    [{ code: "DV_REGISTRATION_MEMORY" }, "series too large"],
    [{ code: "REGISTRATION_TIMEOUT" }, "took too long"],
    [{ ...good, type: "translation", confidence: 0.2, stopReason: "time-limit" }, "took too long"],
    [{ code: "VOLUME_UNSUPPORTED" }, "automatic registration unavailable"],
    [{ code: "REGISTRATION_SIDE_UNKNOWN" }, "the files don't say which side"],
  ]) {
    const b = rig();
    b.registration.update();
    if (answer.code) b.asked[0].reject(Object.assign(new Error("refused"), answer));
    else b.asked[0].resolve(answer);
    await tick();
    assert.match(b.hud(), /^Not aligned/);
    assert.equal(b.edge().quality.note, note);
    assert.equal(b.asked.length, 1, "asked once");
  }
});

test("the prior leaves the screen, linking goes off or the grid closes: the run is cancelled and its answer dropped", async () => {
  const ends = {
    "another series": (r) => {
      r.prior.descriptor = pane("2.25.3", 1).descriptor;
      r.registration.update();
    },
    "link off": (r) => {
      r.link.enabled = false;
      r.registration.linkChanged(false);
      r.registration.update();
    },
    closed: (r) => r.registration.close(),
  };
  for (const [name, end] of Object.entries(ends)) {
    for (const answer of [(job) => job.resolve(good), (job) => job.reject(Object.assign(new Error("cancelled"), { code: "CANCELLED" }))]) {
      const r = rig();
      const was = r.prior.descriptor;
      r.registration.update();
      end(r);
      assert.deepEqual(r.cancelled, ["r1"], name);
      answer(r.asked[0]);
      await tick();
      r.prior.descriptor = was;
      assert.equal(r.edge(), null, name);
      assert.deepEqual(r.status, [], name);
    }
  }
});

test("a pane whose series is still loading doesn't end the run; a prior that comes back is asked for again", async () => {
  const r = rig();
  const was = r.prior.descriptor;
  r.registration.update();
  r.prior.descriptor = null;
  r.registration.update();
  assert.deepEqual(r.cancelled, []);
  r.prior.descriptor = pane("2.25.3", 1).descriptor;
  r.registration.update();
  assert.equal(r.asked.length, 2, "the new prior is registered");
  r.prior.descriptor = was;
  r.registration.update();
  assert.deepEqual(r.cancelled, ["r1", "r2"]);
  assert.equal(r.asked.length, 3);
  r.asked[2].resolve(good);
  await tick();
  assert.deepEqual(r.edge().matrix, MOVED);
});

test("what the reader does instead ends the automatic run", async () => {
  for (const id of ["adjust", "reset"]) {
    const r = rig();
    r.registration.update();
    r.registration.perform(id, r.prior);
    assert.deepEqual(r.cancelled, ["r1"], id);
    r.asked[0].resolve(good);
    await tick();
    const { source } = r.edge() || {};
    assert.notEqual(source, "auto", id);
  }
});

test("an adjustment begun before there was a registration, and cancelled, leaves the pair not aligned", () => {
  const r = rig();
  r.registration.update();
  r.registration.startAdjust(r.prior);
  r.registration.cancelAdjust();
  assert.match(r.hud(), /^Not aligned/);
});

test("a rigid run the reader no longer waits for is cancelled; its answer makes no preview", async () => {
  const start = async () => {
    const r = rig();
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    assert.equal(r.asked[1].payload.mode, "rigid");
    assert.deepEqual(r.asked[1].payload.initialMatrix, MOVED);
    return r;
  };
  const superseded = await start();
  superseded.registration.perform("rigid", superseded.prior);
  assert.deepEqual(superseded.cancelled, ["r2"]);
  const elsewhere = { ...good, matrix: [1, 0, 0, 80, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] };
  superseded.asked[1].resolve(elsewhere);
  await tick();
  assert.equal(superseded.registration.preview, null);
  superseded.asked[2].resolve(good);
  await tick();
  assert.deepEqual(superseded.registration.preview.result.matrix, MOVED);

  const left = await start();
  left.prior.descriptor = pane("2.25.3", 1).descriptor;
  left.registration.update();
  assert.deepEqual(left.cancelled, ["r2"]);
  left.asked[1].resolve(elsewhere);
  await tick();
  assert.equal(left.registration.preview, null);
});

const document = { selectedSeries: { instances: [{ kind: "pdf" }] }, descriptor: null, basis: null };

test("a document in another pane, or in the prior's, isn't a series that is still loading", async () => {
  const r = rig();
  r.registration.update();
  r.grid.controllers.push({ ...document });
  r.prior.descriptor = pane("2.25.3", 1).descriptor;
  r.registration.update();
  assert.deepEqual(r.cancelled, ["r1"]);

  const q = rig();
  q.registration.update();
  q.asked[0].resolve(good);
  await tick();
  q.registration.perform("rigid", q.prior);
  Object.assign(q.prior, document);
  q.asked[1].resolve(good); // before the next update
  await tick();
  assert.equal(q.registration.preview, null);
  assert.deepEqual(q.cancelled, ["r2"]);
});

test("a preview whose pane shows something else is rejected: Enter accepts nothing that can't be seen", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].resolve(good);
  await tick();
  r.registration.perform("rigid", r.prior);
  r.asked[1].resolve({ ...good, matrix: [1, 0, 0, 80, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
  await tick();
  assert.ok(r.registration.preview);
  const was = { ...r.prior };
  Object.assign(r.prior, document);
  r.registration.update();
  assert.equal(r.registration.preview, null);
  assert.equal(r.registration.handleKey({ key: "Enter" }), false);
  Object.assign(r.prior, was);
  assert.deepEqual(r.edge().matrix, MOVED);
});

test("a rigid run that ends without an answer doesn't leave the status bar saying that it runs", async () => {
  for (const end of ["left", "off"]) {
    const r = rig();
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    assert.match(r.status.at(-1), /running/);
    if (end === "left") {
      r.prior.descriptor = pane("2.25.3", 1).descriptor;
      r.registration.update();
    } else {
      r.link.enabled = false;
      r.registration.linkChanged(false);
    }
    assert.equal(r.status.at(-1), "Rigid registration stopped.", end);
  }
});

test("the source may let a pair's volumes go when the pair leaves the screen or linking goes off, not before", async () => {
  for (const end of ["left", "off"]) {
    const r = rig();
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.update();
    assert.deepEqual(r.released, []);
    if (end === "left") {
      Object.assign(r.prior, document);
      r.registration.update();
      r.registration.update();
    } else {
      r.link.enabled = false;
      r.registration.linkChanged(false);
      r.registration.update();
    }
    assert.deepEqual(r.released, [1], end);
  }
});

// ---- left and right ----

const states = (p, ...headers) => {
  const instances = headers.map((header) => ({ Rows: 4, ...header }));
  p.studyEntry = { metadata: { ...PATIENT, series: [{ SeriesInstanceUID: "2.25.8", instances: [{ Rows: 4, Laterality: "B" }] }, { SeriesInstanceUID: p.descriptor.seriesInstanceUID, instances }] } };
};

test("the side that a series' headers state", () => {
  const region = (meaning, ...modifiers) => ({ AnatomicRegionSequence: [{ CodeMeaning: meaning, AnatomicRegionModifierSequence: modifiers.map((CodeValue) => ({ CodeValue })) }] });
  const frames = (...sides) => ({ PerFrameFunctionalGroupsSequence: sides.map((FrameLaterality) => ({ FrameAnatomySequence: [{ FrameLaterality }] })) });
  for (const [want, ...images] of [
    ["L", { Laterality: "L" }, { Laterality: "L" }],
    ["R", { ImageLaterality: "R" }, { Laterality: "r " }],
    ["R", region("Knee", "G-A100")],
    ["L", region("Knee", "7771000")],
    ["L", region("Left knee")],
    ["R", { BodyPartExamined: "RIGHT SHOULDER" }],
    ["L", frames("L", "L")],
    ["R", { SharedFunctionalGroupsSequence: [{ FrameAnatomySequence: [region("Hip", "24028007")] }] }],
    // Nothing, both, unpaired, not every image, and two that differ.
    [null],
    [null, {}],
    [null, { Laterality: "" }],
    [null, { Laterality: "B" }],
    [null, frames("U")],
    [null, { Laterality: "L" }, {}],
    [null, { Laterality: "L" }, { Laterality: "R" }],
    [null, { Laterality: "L", ImageLaterality: "R" }],
    [null, frames("L", "R")],
    [null, region("Knee", "G-A102")],
    [null, { BodyPartExamined: "LEFT AND RIGHT KNEE" }],
    // Not a limb: a scan of the trunk may name an organ.
    [null, region("Left lung")],
    [null, { BodyPartExamined: "KNEE" }],
  ]) assert.equal(plgStatedSide(images), want, JSON.stringify(images));
});

test("two series that state different sides are never registered, and the line says why", async () => {
  const r = rig();
  states(r.current, { Laterality: "L" });
  states(r.prior, { ImageLaterality: "R" }, { ImageLaterality: "R" });
  r.registration.update();
  await tick();
  assert.equal(r.asked.length, 0);
  assert.equal(r.hud(), "Not aligned · other side · click to align");
  assert.equal(r.edge().quality.unconfirmed, true);
  assert.match(r.registration.hudFor(r.prior).title, /different sides of the body/);
  for (const id of ["rigid", "auto"]) {
    r.registration.perform(id, r.prior);
    await tick();
    assert.equal(r.asked.length, 0, id);
    assert.match(r.status.at(-1), /different sides of the body/);
    assert.equal(r.hud(), "Not aligned · other side · click to align");
  }
});

test("two series of which nothing says the side: the line says so, and that Rigid is the way", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].reject(Object.assign(new Error("refused"), { code: "REGISTRATION_SIDE_UNKNOWN" }));
  await tick();
  assert.equal(r.hud(), "Not aligned · the files don't say which side · click to align");
  assert.match(r.registration.hudFor(r.prior).title, /Rigid registration/);
  assert.match(r.status.at(-1), /Rigid registration/);
  // What the source says of one that isn't confident is in the title.
  const q = rig();
  q.registration.update();
  q.asked[0].resolve({ ...good, confidence: 0.2, qualityNote: "left and right can't be told apart" });
  await tick();
  assert.match(q.registration.hudFor(q.prior).title, /no confident automatic match: left and right can't be told apart/);
});

test("the source hears that both series state the same side, and only then", async () => {
  for (const [fixed, moving, sameSide] of [["L", "L", true], ["L", undefined, undefined], [undefined, undefined, undefined], ["B", "B", undefined]]) {
    const r = rig();
    states(r.current, { Laterality: fixed });
    states(r.prior, { Laterality: moving });
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    assert.deepEqual(r.asked.map(({ payload }) => payload.sameSide), [sameSide, sameSide], `${fixed} and ${moving}`);
  }
});

// ---- the part that was checked ----

const AXIAL = { normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0] };
const checked = { ...good, sharedMm: 62, checkedPart: { from: [-150, -100, 0], to: [150, 100, 62] } };

test("the line names what the registration was found on, and says when the pane is outside that", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].resolve(checked);
  await tick();
  const at = (z, turned = {}) => {
    r.prior.basis = { ...r.prior.basis, origin: [0, 0, z], ...turned };
    return r.registration.hudFor(r.prior);
  };
  // MOVED brings the prior's z to 20 mm more.
  assert.doesNotMatch(at(20).text, /outside/);
  assert.match(at(20).title, new RegExp(`Series of ${CURRENT}.*Series of 2\\.25\\.2: both cover the same 62 mm`));
  assert.match(at(50).text, / · outside the part that was checked$/);
  assert.equal(at(50).tone, "warn");
  assert.match(at(-30).text, / · outside the part that was checked$/);
  assert.doesNotMatch(at(50, { normal: [1, 0, 0], rowDir: [0, 1, 0], colDir: [0, 0, -1] }).text, /outside/, "a sagittal plane through it");
  r.prior.basis = { ...r.prior.basis, ...AXIAL };
  r.prior._linkOutOfRange = true;
  assert.match(at(50).text, /mm · good · outside this series$/);
  r.prior._linkOutOfRange = false;

  // The reader's own alignment isn't the one that was checked.
  r.registration.startAdjust(r.prior);
  r.registration.nudge("row", 5);
  r.registration.commitAdjust();
  await tick();
  assert.doesNotMatch(at(50).text, /outside/);
});

test("an accepted rigid result keeps what it was checked on; a poor one was checked on nothing", async () => {
  for (const [qualityLabel, outside] of [["good", true], ["poor", false]]) {
    const r = rig();
    r.registration.update();
    r.asked[0].resolve({ ...good, confidence: 0 });
    await tick();
    r.registration.perform("rigid", r.prior);
    r.asked[1].resolve({ ...checked, qualityLabel });
    await tick();
    r.prior.basis = { ...r.prior.basis, origin: [0, 0, 90] };
    assert.equal(/outside the part/.test(r.hud()), outside, qualityLabel);
    r.registration.perform("accept", r.prior);
    await tick();
    assert.match(r.hud(), /^Registered: rigid/);
    assert.equal(/outside the part/.test(r.hud()), outside, qualityLabel);
  }
});

test("a preview that ends by itself doesn't leave the status bar offering it", async () => {
  for (const end of ["left", "off"]) {
    const r = rig();
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    r.asked[1].resolve(good);
    await tick();
    assert.match(r.status.at(-1), /Enter accepts/);
    if (end === "left") {
      Object.assign(r.prior, document);
      r.registration.update();
    } else {
      r.link.enabled = false;
      r.registration.linkChanged(false);
    }
    assert.equal(r.status.at(-1), "The rigid result was not kept.", end);
  }
});

test("two priors: the source lets go when the one asked last leaves, and when the other does", async () => {
  const r = rig();
  const second = pane("2.25.4", 1);
  r.grid.controllers.push(second);
  r.registration.update();
  assert.equal(r.asked.length, 2);
  r.asked.forEach((job) => job.resolve(good));
  await tick();
  assert.deepEqual(r.released, []);
  Object.assign(second, document);
  r.registration.update();
  r.registration.update();
  assert.deepEqual(r.released, [2]);
  Object.assign(r.prior, document);
  r.registration.update();
  r.registration.update();
  assert.deepEqual(r.released, [2, 2]);
});

test("an image beside the part that was checked is outside it, though its plane runs through", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].resolve(checked);
  await tick();
  const at = (origin, over = {}) => {
    r.prior.basis = { ...r.prior.basis, ...AXIAL, thicknessMm: 3, origin, ...over };
    return /outside the part that was checked/.test(r.hud());
  };
  assert.equal(at([0, 0, 20]), false);
  assert.equal(at([400, 0, 20]), true, "beside it");
  assert.equal(at([280, 0, 20]), false, "a corner of it");
  // An image of the files begins at its first pixel, not at its middle.
  assert.equal(at([160, 0, 20], { mode: "2d" }), true);
  assert.equal(at([-160, 0, 20], { mode: "2d" }), false);
  // Turned by 45 degrees, its corner passes by the box's corner.
  const d = Math.SQRT1_2;
  const turned = { mode: "mpr", rowDir: [d, d, 0], colDir: [-d, d, 0], width: 200 };
  assert.equal(at([270, 225, 20], turned), true);
  assert.equal(at([225, 150, 20], turned), false);
});

test("another series of the frame that states the other side is outside what was checked, also where the source doesn't say what that was", async () => {
  for (const answer of [checked, good]) {
    const r = rig();
    states(r.current, { Laterality: "L" });
    states(r.prior, { Laterality: "L" });
    r.registration.update();
    r.asked[0].resolve(answer);
    await tick();
    assert.doesNotMatch(r.hud(), /outside/);
    r.prior.studyEntry.metadata.series.push({ SeriesInstanceUID: "2.25.2.8", instances: [{ Rows: 4, Laterality: "R" }] });
    r.prior.descriptor = { ...r.prior.descriptor, seriesInstanceUID: "2.25.2.8" };
    r.registration.update();
    assert.match(r.hud(), /^Registered: auto.* · outside the part that was checked$/);
    assert.equal(r.asked.length, 1, "one registration for the two frames");
  }
});

test("over two edges the line says what each was checked on, and when the image is outside either", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].resolve({ code: "none" });
  await tick();
  const [prior, current] = [r.prior, r.current].map((p) => FR.frFrameKey(p.descriptor));
  r.link.registry.removeEdge(prior, current);
  const shift = (z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, z, 0, 0, 0, 1];
  const box = (from, to, name) => ({ checked: { mm: to - from, from: [-150, -100, from], to: [150, 100, to], series: [name, `${name} too`] } });
  r.link.registry.setEdge({ moving: prior, fixed: "2.25.77", matrix: shift(100), source: "auto", quality: box(100, 200, "one") });
  r.link.registry.setEdge({ moving: current, fixed: "2.25.77", matrix: shift(1000), source: "auto", quality: box(150, 400, "two") });
  const at = (z) => {
    r.prior.basis = { ...r.prior.basis, origin: [0, 0, z] };
    return r.registration.hudFor(r.prior);
  };
  assert.doesNotMatch(at(80).text, /outside/);
  assert.match(at(20).text, /outside the part that was checked$/, "the second");
  assert.match(at(200).text, /outside the part that was checked$/, "the first");
  assert.match(at(80).title, /Checked on one and one too: .*100 mm.*Checked on two and two too: .*250 mm/);
});

test("the two series that a registration was checked on are those it was asked for", async () => {
  const r = rig();
  const elsewhere = { ...r.prior.selectedSeries, seriesDescription: "Abdomen" };
  const chest = r.prior.selectedSeries;
  const title = () => r.registration.hudFor(r.prior).title;
  r.registration.update();
  r.prior.selectedSeries = elsewhere;
  r.asked[0].resolve(checked);
  await tick();
  assert.match(title(), /Checked on .* and Series of 2\.25\.2:/);
  r.prior.selectedSeries = chest;
  r.registration.perform("rigid", r.prior);
  r.prior.selectedSeries = elsewhere;
  r.asked[1].resolve(checked);
  await tick();
  r.registration.perform("accept", r.prior);
  await tick();
  assert.match(title(), /Checked on .* and Series of 2\.25\.2:/);
});

// ---- what the files say ----

test("what two series' files say of the side they show", () => {
  const series = (header, description = "", study = "") => plgSidesOf({ images: [].concat(header), texts: [description, study] });
  const region = (CodeMeaning) => ({ AnatomicRegionSequence: [{ CodeMeaning }] });
  const [L, R] = [{ Laterality: "L" }, { Laterality: "R" }];
  for (const [want, a, b] of [
    ["same", series(L), series(L)],
    ["other", series(L), series(R)],
    [null, series(L), series({})],
    // Descriptions refuse.
    ["other", series({}, "SAG PD KNEE RIGHT"), series({}, "Knee left")],
    ["other", series({ BodyPartExamined: "KNEE" }, "SAG PD RT"), series({}, "T1 LT", "MRI KNEE")],
    ["other", series(L), series({}, "T1 SAG", "KNEE_RIGHT")],
    ["other", series({}, "R HIP"), series(L)],
    ["other", series({}, "RIGHT KNEE", "BOTH KNEES LEFT AND RIGHT"), series(L)],
    ...["EAR", "TEMPORAL BONE", "TemporalBone", "INTERNAL AUDITORY CANAL", "IAC", "ORBIT", "EYE", "OPTIC NERVE", "TMJ", "TEMPOROMANDIBULAR JOINT", "JAW JOINT", "MASTOID", "PAROTID",
      "BRACHIAL PLEXUS", "SACROILIAC JOINT", "SI JOINT", "SIJOINT", "ACROMIOCLAVICULAR JOINT", "ACJOINT", "STERNOCLAVICULAR JOINT", "AXILLA", "ACETABULUM", "PATELLA", "RADIUS", "ULNA", "SCAPHOID",
      "METACARPUS", "METATARSUS", "TARSAL JOINT", "ACHILLES", "POPLITEAL FOSSA", "LLEG", "BUTTOCK", "GROIN"].flatMap((part) => [
      ["other", series({ BodyPartExamined: "HEAD" }, `LEFT ${part}`), series({ BodyPartExamined: "HEAD" }, `AX T1 RT_${part}`)],
      ["other", series({ BodyPartExamined: `LEFT ${part}` }), series(region(`Right ${part}`))],
      [null, series({ BodyPartExamined: "HEAD" }, part), series({ BodyPartExamined: "HEAD" })],
    ]),
    // They never permit, and one that says something else than the header takes away what the header permits.
    [null, series({}, "KNEE RIGHT"), series({}, "KNEE RIGHT")],
    [null, series(L, "KNEE RIGHT"), series(L)],
    [null, series({}, "KNEES LEFT AND RIGHT"), series(R)],
    [null, series({}, "LEFT LUNG"), series({}, "RIGHT LUNG")],
    ...["HEAD", "BRAIN", "NECK", "SPINE", "CSPINE", "L-SPINE", "Cervical spine", "head and neck"].map((part) => ["midline", series({ BodyPartExamined: part }), series(region("Head"))]),
    // Missing, unknown, paired or another part of the trunk isn't in the midline.
    ...[undefined, "", "CHEST", "ABDOMEN", "KNEE", "HIP", "SHOULDER", "BREAST", "EXTREMITY", "NECK OF FEMUR", "PART 7"].map((part) => [null, series({ BodyPartExamined: "HEAD" }), series({ BodyPartExamined: part })]),
    [null, series({ BodyPartExamined: "HEAD" }), series([{ BodyPartExamined: "HEAD" }, {}])],
    [null, series({ BodyPartExamined: "HEAD" }), series({ BodyPartExamined: "HEAD", ...region("Knee") })],
    [null, series({ BodyPartExamined: "HEAD" }), series({ BodyPartExamined: "HEAD" }, "SAG PD KNEE")],
    [null, series({ BodyPartExamined: "HEAD" }, "left hemisphere"), series({ BodyPartExamined: "HEAD" })],
    // Any word or code for left or right takes it away.
    ...[["BRAIN LT", "BRAIN RT"], ["BRAIN_LT", "BRAIN"], ["LEFT BRAIN", "BRAIN"]].map(([one, other]) => [null, series({ BodyPartExamined: "BRAIN" }, one), series({ BodyPartExamined: "BRAIN" }, other)]),
    ...["COCHLEA RT", "CAROTID LT"].map((study) => [null, series({ BodyPartExamined: "NECK" }, "AX", study), series({ BodyPartExamined: "NECK" })]),
    [null, series({ BodyPartExamined: "HEAD LT" }), series({ BodyPartExamined: "HEAD RT" })],
    ...["L", "R", "LT", "RT", "Left"].map((Laterality) => [null, series([{ BodyPartExamined: "HEAD" }, { BodyPartExamined: "HEAD", Laterality }]), series({ BodyPartExamined: "HEAD" })]),
    [null, series({ BodyPartExamined: "HEAD", ImageLaterality: "R" }), series({ BodyPartExamined: "HEAD" })],
    [null, series({ AnatomicRegionSequence: [{ CodeMeaning: "Brain", AnatomicRegionModifierSequence: [{ CodeValue: "7771000" }] }] }), series({ BodyPartExamined: "HEAD" })],
    ...["B", "U"].map((Laterality) => ["midline", series({ BodyPartExamined: "HEAD", Laterality }), series({ BodyPartExamined: "HEAD" })]),
    ["midline", series({ BodyPartExamined: "L-SPINE" }, "AX T2 EARLY"), series({ BodyPartExamined: "LSPINE" }, "hearing loss")],
    [null, series({ BodyPartExamined: "L-SPINE" }, "hip pain"), series({}, "R HIP")],
    [null, series([]), series([])],
  ]) {
    assert.equal(plgSideRelation(a, b), want, JSON.stringify([a, b]));
    assert.equal(plgSideRelation(b, a), want, JSON.stringify([b, a]));
  }
});

test("the source hears that both series show a part in the midline", async () => {
  const r = rig();
  states(r.current, { BodyPartExamined: "HEAD" });
  states(r.prior, { BodyPartExamined: "BRAIN" });
  r.registration.update();
  r.asked[0].resolve(good);
  await tick();
  r.registration.perform("rigid", r.prior);
  assert.deepEqual(r.asked.map(({ payload }) => [payload.midline, payload.sameSide]), [[true, undefined], [true, undefined]]);
});

test("a pair refused for its sides is asked for when the panes show series of one side", async () => {
  const r = rig();
  states(r.current, { Laterality: "L" });
  states(r.prior, { Laterality: "R" });
  r.registration.update();
  await tick();
  assert.match(r.hud(), /other side/);
  r.registration.update();
  assert.equal(r.asked.length, 0);
  states(r.prior, { Laterality: "L" });
  r.registration.update();
  assert.equal(r.asked.length, 1);
  assert.match(r.hud(), /^Registering/);
  r.asked[0].resolve({ ...good, confidence: 0 });
  await tick();
  r.registration.update();
  assert.equal(r.asked.length, 1, "refused: not again for the same pair");
  // What the reader aligned stays.
  r.registration.perform("capture", r.prior);
  states(r.prior, { Laterality: "R" });
  r.registration.update();
  assert.equal(r.edge().source, "captured");
  assert.doesNotMatch(r.hud(), /Not aligned/);
});

test("both knees of the prior on screen: the one of the same side is asked for, once", async () => {
  const r = rig();
  const right = { ...pane("2.25.2", 1), selectedSeries: { ...r.prior.selectedSeries, seriesDescription: "Right" } };
  right.descriptor.seriesInstanceUID = "2.25.2.8";
  r.grid.controllers.splice(1, 0, right);
  states(r.current, { Laterality: "L" });
  states(right, { Laterality: "R" });
  states(r.prior, { Laterality: "L" });
  r.registration.update();
  assert.deepEqual(r.asked.map(({ payload }) => payload.moving.seriesInstanceUID), [r.prior.descriptor.seriesInstanceUID]);
  r.asked[0].resolve({ ...good, confidence: 0 });
  await tick();
  r.registration.update();
  r.registration.update();
  assert.equal(r.asked.length, 1);
});

test("the menu of the current study's pane is about the one other pane; with two other frames about none", async () => {
  const r = rig();
  for (const p of [r.current, r.prior]) Object.assign(p, { studyEntry: { metadata: { PatientID: "SYN-R", series: [] } }, shownContent: () => p.descriptor.seriesInstanceUID }); // no birth date
  r.registration.update();
  await tick();
  const usable = (p) => r.registration.menuState(p).items.filter((i) => i.id && !i.disabled).map((i) => i.id);
  assert.ok(["adjust", "capture", "rigid"].every((id) => usable(r.current).includes(id)));
  assert.deepEqual(usable(r.current), usable(r.prior));
  assert.match(r.registration.menuState(r.current).items[0].label, /scroll the other pane/);
  assert.match(r.registration.menuState(r.prior).items[0].label, /scroll this pane/);
  assert.equal(r.registration.shownPair(r.current), r.registration.shownPair(r.prior));
  r.registration.perform("rigid", r.current);
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].payload.moving.seriesInstanceUID, r.prior.descriptor.seriesInstanceUID);
  r.asked[0].resolve(good);
  await tick();
  r.registration.perform("accept", r.current);
  assert.equal(r.edge().source, "rigid");

  r.grid.controllers.push(pane("2.25.3", 1));
  assert.deepEqual(usable(r.current), ["scanner"]);
  assert.equal(r.registration.shownPair(r.current), "");
});

test("of two panes of the current study the one whose menu it is stays the fixed one, and Adjust makes the moved pane active", async () => {
  for (const [name, shift] of [["first", -100], ["second", 0]]) {
    const r = rig();
    const second = { ...pane(CURRENT, 1), basis: { ...r.current.basis, origin: [0, 0, 100] } };
    r.grid.controllers.push(second);
    r.prior.basis = { ...r.prior.basis, origin: [0, 0, 100] };
    const active = [];
    r.grid.setActiveIndex = (i) => active.push(i);
    r.registration.perform("capture", name === "first" ? r.current : second);
    assert.equal(r.edge().matrix[11], shift, name);
    r.registration.perform("adjust", name === "first" ? r.current : second);
    assert.deepEqual(active, [1], name);
    assert.equal(r.registration.adjusting.reference, name === "first" ? r.current : second);
  }
});

// ---- whose studies these are ----

test("studies that aren't provably of one patient: nothing runs by itself, and the line keeps saying so", async () => {
  const people = {
    "neither has an ID": [{ PatientBirthDate: "19700101" }, { PatientBirthDate: "19700101" }],
    "one has none": [PATIENT, { PatientBirthDate: "19700101" }],
    "one ID, two birth dates": [PATIENT, { ...PATIENT, PatientBirthDate: "19800202" }],
    "no birth date": [{ PatientID: "SYN-R" }, { PatientID: "SYN-R" }],
    // Equal in both, and no proof.
    ...Object.fromEntries(["UNKNOWN", "unknown", "NONE", "N/A", "Anonymous", "UNKNOWN^UNKNOWN", "NOT AVAILABLE", "0", "000000", "0000-00", "XXXX", "-"]
      .map((PatientID) => [`the ID ${PatientID}`, [{ ...PATIENT, PatientID }, { ...PATIENT, PatientID }]])),
    ...Object.fromEntries(["19000101", "00010101", "18000101", "00000000", "11111111", "99991231", "1900", "UNKNOWN"]
      .map((PatientBirthDate) => [`the birth date ${PatientBirthDate}`, [{ ...PATIENT, PatientBirthDate }, { ...PATIENT, PatientBirthDate }]])),
  };
  for (const [name, patients] of Object.entries(people)) {
    const open = () => {
      const r = rig();
      [r.current, r.prior].forEach((p, i) => {
        p.studyEntry = { metadata: { ...patients[i], series: [] } };
        p.descriptor.patientId = patients[i].PatientID || null;
      });
      r.registration.update();
      return r;
    };
    const r = open();
    await tick();
    assert.equal(r.asked.length, 0, name);
    assert.equal(r.hud(), "Not aligned · patient not confirmed · click to align", name);
    assert.match(r.status.at(-1), /same patient/);
    r.registration.update();
    const item = r.registration.menuState(r.prior).items.find(({ id }) => id === "auto");
    assert.equal(item.disabled, true, name);
    // The reader's own run.
    r.registration.perform("rigid", r.prior);
    assert.equal(r.asked.length, 1, name);
    assert.match(r.hud(), /^Registering \(rigid\).* · patient not confirmed$/);
    r.asked[0].resolve(good);
    await tick();
    assert.match(r.hud(), /^Rigid preview · good.* · patient not confirmed$/);
    r.registration.perform("accept", r.prior);
    await tick();
    assert.match(r.hud(), /^Registered: rigid.* · patient not confirmed$/);
    r.registration.perform("auto", r.prior);
    await tick();
    assert.equal(r.asked.length, 1, name);
    assert.equal(r.edge().source, "rigid", "what the reader accepted stays");

    const q = open();
    await tick();
    q.registration.perform("adjust", q.prior);
    assert.match(q.hud(), /^Adjust.* · patient not confirmed$/);
    q.registration.nudge("row", 5);
    q.registration.commitAdjust();
    await tick();
    assert.match(q.hud(), /^Registered: manual.* · patient not confirmed$/);
    assert.equal(q.registration.hudFor(q.prior).tone, "warn");
  }
  // Two frames of reference in one study are one patient's.
  const one = rig();
  one.prior.descriptor.studyInstanceUID = CURRENT;
  for (const p of [one.current, one.prior]) p.studyEntry = { metadata: { series: [] } };
  one.registration.update();
  assert.equal(one.asked.length, 1);
  assert.doesNotMatch(one.hud(), /patient/);
});

test("the patient or the side is corrected while the automatic run is on, or afterwards: it and what it found go", async () => {
  const L = { Laterality: "L" };
  const corrections = {
    "another birth date": [(r) => { r.prior.studyEntry.metadata.PatientBirthDate = "19800202"; }, "Not aligned · patient not confirmed · click to align"],
    "no Patient ID any more": [(r) => { r.prior.studyEntry.metadata.PatientID = ""; r.prior.descriptor.patientId = null; }, "Not aligned · patient not confirmed · click to align"],
    "another Patient ID": [(r) => { r.prior.studyEntry.metadata.PatientID = "SYN-X"; r.prior.descriptor.patientId = "SYN-X"; }, null],
    "the other side": [(r) => states(r.prior, { Laterality: "R" }), "Not aligned · other side · click to align"],
  };
  for (const [name, [correct, line]] of Object.entries(corrections)) {
    for (const when of ["during", "unseen until the answer", "after", "after, behind a rigid preview"]) {
      const r = rig();
      states(r.current, L);
      states(r.prior, L);
      r.registration.update();
      const said = `${name}, ${when}`;
      const during = when === "during" || when === "unseen until the answer";
      if (!during) {
        r.asked[0].resolve(good);
        await tick();
        assert.equal(r.edge().source, "auto", said);
      }
      if (when.endsWith("preview")) {
        r.registration.perform("rigid", r.prior);
        r.asked[1].resolve(good);
        await tick();
      }
      correct(r);
      if (when !== "unseen until the answer") r.registration.update();
      if (when === "during") assert.deepEqual(r.cancelled, ["r1"], said);
      if (during) r.asked[0].resolve(good);
      await tick();
      if (when.endsWith("preview")) {
        assert.equal(r.edge().source, "rigid", said);
        r.registration.perform("reject", r.prior);
        r.registration.rejectRigid();
        r.registration.update();
        await tick();
      }
      await tick();
      assert.notEqual((r.edge() || {}).source, "auto", said);
      assert.equal(r.hud() || null, line, said);
      assert.equal(r.asked.length, when.endsWith("preview") ? 2 : 1, said);
    }
    // What the reader accepted stays.
    const k = rig();
    states(k.current, L);
    states(k.prior, L);
    k.registration.update();
    k.registration.perform("rigid", k.prior);
    k.asked[1].resolve(good);
    await tick();
    k.registration.perform("accept", k.prior);
    await tick();
    correct(k);
    k.registration.update();
    assert.equal(k.edge().source, "rigid", name);
    assert.match(k.hud(), /^Registered: rigid/, name);
  }
  // It no longer says the side: what was found because of it is asked for again.
  const r = rig();
  states(r.current, L);
  states(r.prior, L);
  r.registration.update();
  r.asked[0].resolve(good);
  await tick();
  states(r.prior, {});
  r.registration.update();
  assert.deepEqual(r.asked.map(({ payload }) => payload.sameSide), [true, undefined]);
  // One that says more than before changes nothing.
  const m = rig();
  states(m.current, L);
  states(m.prior, {});
  m.registration.update();
  states(m.prior, L);
  m.registration.update();
  m.asked[0].resolve(good);
  await tick();
  assert.deepEqual([m.asked.length, m.edge().source], [1, "auto"]);
});

test("a preview says visibly that nothing says the side, also when it is poor for another reason, and so does what was accepted", async () => {
  const unsaid = "the files don't say which side";
  for (const [qualityLabel, qualityNote, sideNote] of [["poor", "other starts disagree", unsaid], ["poor", unsaid, unsaid], ["poor", "other starts disagree", null], ["good", null, null]]) {
    const r = rig();
    r.registration.update();
    r.registration.perform("rigid", r.prior);
    r.asked[1].resolve({ ...good, qualityLabel, qualityNote, sideNote });
    await tick();
    const said = JSON.stringify([qualityNote, sideNote]);
    const times = (text) => text.split(unsaid).length - 1;
    const accept = () => r.registration.menuState(r.prior).items.find(({ id }) => id === "accept").label;
    for (const text of [r.hud(), r.registration.hudFor(r.prior).title, r.status.at(-1)]) assert.equal(times(text), sideNote ? 1 : 0, `${said}: ${text}`);
    assert.equal(accept(), qualityLabel === "good" ? "Accept rigid result (Enter)" : `Accept anyway (not recommended${sideNote ? `, ${unsaid}` : ""})`);
    if (qualityLabel === "poor") {
      r.registration.handleKey({ key: "Enter" });
      assert.match(r.hud(), /^Rigid preview/);
      assert.equal(times(r.status.at(-1)), sideNote ? 1 : 0, said);
    }
    r.registration.perform("accept", r.prior);
    for (let i = 0; i < 3; i += 1) {
      assert.match(r.hud(), /^Registered: rigid/);
      assert.equal(times(r.hud()), sideNote ? 1 : 0, `${said}: ${r.hud()}`);
      await tick();
    }
  }
});

test("the patient or the side is corrected while a rigid preview is open, or runs: the line says it, and Enter doesn't accept", async () => {
  const L = { Laterality: "L" };
  const corrections = {
    "other side": [(r) => states(r.prior, { Laterality: "R" }), (r) => states(r.prior, L)],
    "patient not confirmed": [(r) => { r.prior.studyEntry.metadata.PatientBirthDate = "19800202"; }, (r) => { r.prior.studyEntry.metadata.PatientBirthDate = PATIENT.PatientBirthDate; }],
    "the files don't say which side": [(r) => states(r.prior, {}), (r) => states(r.prior, L)],
  };
  for (const [note, [correct, back]] of Object.entries(corrections)) {
    for (const when of ["open", "running"]) {
      const r = rig();
      const said = `${note}, ${when}`;
      states(r.current, L);
      states(r.prior, L);
      r.registration.update();
      r.registration.perform("rigid", r.prior);
      if (when === "running") correct(r);
      r.asked[1].resolve(good);
      await tick();
      if (when === "open") {
        assert.match(r.hud(), /^Rigid preview · good · Enter accept/, said);
        correct(r);
        r.registration.update();
      }
      assert.ok(r.hud().includes(`· ${note} ·`), `${said}: ${r.hud()}`);
      assert.doesNotMatch(r.hud(), /Enter accept/, said);
      assert.equal(r.registration.hudFor(r.prior).tone, "warn");
      r.registration.handleKey({ key: "Enter" });
      await tick();
      assert.match(r.hud(), /^Rigid preview/, said);
      assert.match(r.status.at(-1), note === "other side" ? /different sides/ : new RegExp(note), said);
      const item = r.registration.menuState(r.prior).items.find(({ id }) => id === "accept");
      assert.deepEqual([item.label, item.disabled], [`Accept anyway (${note})`, note === "other side"], said);
      // Corrected back, it is as it was.
      back(r);
      r.registration.update();
      assert.match(r.hud(), /^Rigid preview · good · Enter accept/, said);
      correct(r);
      r.registration.perform("accept", r.prior);
      await tick();
      assert.match(r.hud(), note === "other side" ? /^Rigid preview/ : /^Registered: rigid/, said);
    }
  }
});

test("an automatic registration that the reader saved to the study stays when the patient or the side is corrected", async () => {
  for (const [correct, words] of [
    [(r) => { r.prior.studyEntry.metadata.PatientBirthDate = "19800202"; }, /^Registered: auto.* · patient not confirmed$/],
    [(r) => states(r.prior, { Laterality: "R" }), /^Registered: auto.* · outside the part that was checked$/],
  ]) {
    const r = rig();
    states(r.current, { Laterality: "L" });
    states(r.prior, { Laterality: "L" });
    const stored = [];
    const memory = r.registration.api;
    r.registration.api = r.registration._studyStore = { ...memory, canStore: true, store: async (id) => ({ status: 200, body: (stored.push(id), null) }) };
    r.prior.findInstanceMetadataBySop = r.current.findInstanceMetadataBySop = () => null;
    r.registration.update();
    r.asked[0].resolve({ ...checked });
    await tick();
    await r.registration.perform("save", r.prior);
    assert.equal(stored.length, 1);
    correct(r);
    r.registration.update();
    await tick();
    assert.equal(r.edge().source, "auto");
    assert.match(r.hud(), words);
    assert.equal(r.asked.length, 1);
  }
});

test("what is said of a pair that isn't proven is true of placeholders and of a PET too", async () => {
  const r = rig();
  for (const p of [r.current, r.prior]) p.studyEntry.metadata.PatientID = "UNKNOWN";
  r.registration.update();
  await tick();
  assert.match(r.registration.hudFor(r.prior).title, /the same in both and don't only stand for "unknown"/);
  assert.doesNotMatch(r.registration.hudFor(r.prior).title, /have to be there/);
  const q = rig();
  q.registration.update();
  q.asked[0].reject(Object.assign(new Error("refused"), { code: "REGISTRATION_SIDE_UNKNOWN" }));
  await tick();
  assert.match(q.status.at(-1), /the images can't tell/);
  assert.doesNotMatch(q.status.at(-1), /MR/);
});

test("no sentence of a line's title ends with two full stops", async () => {
  const r = rig();
  r.prior.studyEntry.metadata.PatientBirthDate = "";
  r.registration.update();
  await tick();
  const { title } = r.registration.hudFor(r.prior);
  assert.match(title, /Re-sync here\. The two studies/);
  assert.doesNotMatch(title, /\.\./);
});

test("a source that says whose studies these are is believed, whatever their headers say", async () => {
  for (const same of [true, false]) {
    const r = rig();
    r.grid.source.samePatient = (open, other) => same && open === CURRENT && other === "2.25.2";
    r.prior.studyEntry.metadata = { series: [], ...(same ? { PatientID: "UNKNOWN" } : PATIENT) };
    r.registration.update();
    await tick();
    assert.equal(r.asked.length, same ? 1 : 0);
    if (!same) assert.match(r.hud(), /patient not confirmed/);
  }
});

test("a source that can't register: neither Register automatically nor Rigid registration is offered, and nothing is asked", async () => {
  const r = rig();
  r.grid.source.can = () => false;
  r.registration.update();
  await tick();
  const items = r.registration.menuState(r.prior).items;
  for (const id of ["auto", "rigid"]) assert.equal(items.find((item) => item.id === id).disabled, true, id);
  assert.equal(items.find((item) => item.id === "adjust").disabled, false);
  r.registration.perform("rigid", r.prior);
  r.registration.perform("auto", r.prior);
  await tick();
  assert.equal(r.asked.length, 0);
});

test("an automatic registration goes when an image of either series comes, goes or is replaced, and is asked for again; a saved one stays", async () => {
  for (const which of ["moving", "fixed"]) {
    const r = rig();
    const content = { [CURRENT]: "1", "2.25.2": "1" };
    r.grid.source.contentVersion = (studyUid) => content[studyUid];
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    assert.match(r.hud(), /^Registered: auto/);
    r.registration.update();
    assert.equal(r.asked.length, 1, "nothing changed: not asked again");
    content[which === "moving" ? "2.25.2" : CURRENT] = "2";
    r.registration.update();
    assert.equal(r.asked.length, 2, which);
    assert.match(r.hud(), /^Registering/);
    r.asked[1].resolve(good);
    await tick();
    assert.match(r.hud(), /^Registered: auto/);
  }
  // Accepted by the reader: the reader's, as after a correction of the patient.
  const r = rig();
  const content = { [CURRENT]: "1", "2.25.2": "1" };
  r.grid.source.contentVersion = (studyUid) => content[studyUid];
  r.registration.update();
  r.asked[0].resolve(good);
  await tick();
  r.registration.perform("rigid", r.prior);
  r.asked[1].resolve(good);
  await tick();
  r.registration.perform("accept", r.prior);
  await tick();
  content["2.25.2"] = "2";
  r.registration.update();
  assert.equal(r.asked.length, 2);
  assert.match(r.hud(), /^Registered: rigid/);
});

test("a rigid preview made before an image of either series was replaced or withdrawn goes, and can't be accepted", async () => {
  for (const [which, way] of [["moving", "update"], ["fixed", "update"], ["moving", "accept"]]) {
    const r = rig();
    const content = { [CURRENT]: "1", "2.25.2": "1" };
    r.grid.source.contentVersion = (studyUid) => content[studyUid];
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    r.asked[1].resolve(good);
    await tick();
    assert.match(r.hud(), /^Rigid preview/);
    content[which === "moving" ? "2.25.2" : CURRENT] = "2";
    if (way === "update") r.registration.update();
    r.registration.perform("accept", r.prior);
    await tick();
    assert.doesNotMatch(r.hud(), /Rigid preview|Registered: rigid/, `${which} ${way}`);
    assert.notEqual(r.edge() && r.edge().source, "rigid", `${which} ${way}`);
    assert.ok(r.status.some((line) => /images .*changed since/.test(line)), `${which} ${way}: ${r.status.at(-1)}`);
  }
});

test("a kept registration whose images were replaced or removed since stays, and its line no longer vouches for it", async () => {
  for (const [what, change] of [["replaced", (images) => images.set("b", "2")], ["removed", (images) => images.delete("b")], ["added", (images) => images.set("c", "1")]]) {
    const r = rig();
    const images = { [CURRENT]: new Map([["a", "1"]]), "2.25.2": new Map([["b", "1"]]) };
    r.grid.source.seriesContent = (studyUid) => new Map(images[studyUid]);
    r.registration.update();
    r.asked[0].resolve(good);
    await tick();
    r.registration.perform("rigid", r.prior);
    r.asked[1].resolve(good);
    await tick();
    r.registration.perform("accept", r.prior);
    await tick();
    assert.match(r.hud(), /^Registered: rigid · .* · good$/, what);
    change(images["2.25.2"]);
    r.registration.update();
    assert.equal(r.edge().source, "rigid", what);
    if (what === "added") assert.match(r.hud(), / · good$/, what);
    else {
      assert.match(r.hud(), /^Registered: rigid · .* · images changed since$/, what);
      assert.match((r.registration.hudFor(r.prior) || {}).title, /replaced or removed since this registration was made/, what);
    }
  }
});

test("a source that says whose studies these are: a Patient ID or birth date corrected after the run takes it back, and nothing runs by itself", async () => {
  for (const [name, correct] of [["Patient ID", (m) => { m.PatientID = "SYN-OTHER"; }], ["birth date", (m) => { m.PatientBirthDate = "19800202"; }]]) {
    const r = rig();
    const asked = [];
    r.grid.source.samePatient = (open, other) => (asked.push([open, other]), open === CURRENT && other === "2.25.2");
    r.registration.update();
    assert.ok(asked.length > 0, "asked");
    r.asked[0].resolve(good);
    await tick();
    assert.equal(r.edge().source, "auto", name);
    correct(r.prior.studyEntry.metadata);
    r.registration.update();
    await tick();
    r.registration.update();
    assert.notEqual(r.edge().source, "auto", name);
    assert.equal(r.hud(), "Not aligned · patient not confirmed · click to align", name);
    assert.equal(r.asked.length, 1, name);
    assert.match(r.status.at(-1), /corrected/);
  }
});
