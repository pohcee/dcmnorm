"use strict";
// A registration that is no longer wanted: the controller cancels it at the source, and an answer that still comes changes
// nothing on the panes.
const test = require("node:test");
const assert = require("node:assert/strict");
const FR = require("../src/viewer/frame-registry.js");
const { PaneRegistration } = require("../src/viewer/registration-controller.js");
const { plgStatedSide, plgText } = require("../src/viewer/pane-link-geometry.js");

Object.assign(globalThis, FR, {
  FR_REGISTRABLE_MODALITIES: new Set(["CT", "MR", "PT"]),
  getSeriesImageInstances: (series) => series.instances.filter((i) => !i.kind || i.kind === "image"),
  mprSub: (a, b) => a.map((v, i) => v - b[i]),
  mprScale: (a, t) => a.map((v) => v * t),
  mprDot: (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0),
  plgPaneLinkDescriptor: (controller) => controller.descriptor,
  plgResolvePaneBasis: (controller) => controller.basis,
  plgStatedSide,
  plgText,
  getSeriesDisplayLabel: (series) => series.seriesDescription,
});

const CURRENT = "2.25.1";
const MOVED = [1, 0, 0, 5, 0, 1, 0, -3, 0, 0, 1, 20, 0, 0, 0, 1];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function pane(study, frame) {
  return {
    selectedSeries: { instances: [{}, {}, {}], seriesDescription: `Series of ${study}` },
    descriptor: { studyInstanceUID: study, seriesInstanceUID: `${study}.${frame}`, frameOfReferenceUID: `${study}.${frame}.9`, patientId: "SYN-R", modality: "CT" },
    basis: { mode: "mpr", origin: [0, 0, 0], normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0] },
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
  p.studyEntry = { metadata: { series: [{ SeriesInstanceUID: "2.25.8", instances: [{ Rows: 4, Laterality: "B" }] }, { SeriesInstanceUID: p.descriptor.seriesInstanceUID, instances }] } };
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

const checked = { ...good, sharedMm: 62, checkedPart: { from: [-150, -100, 0], to: [150, 100, 62] } };

test("the line names what the registration was found on, and says when the pane is outside that", async () => {
  const r = rig();
  r.registration.update();
  r.asked[0].resolve(checked);
  await tick();
  const at = (z, normal = [0, 0, 1]) => {
    r.prior.basis = { ...r.prior.basis, origin: [0, 0, z], normal };
    return r.registration.hudFor(r.prior);
  };
  // MOVED brings the prior's z to 20 mm more.
  assert.doesNotMatch(at(20).text, /outside/);
  assert.match(at(20).title, new RegExp(`Series of ${CURRENT}.*Series of 2\\.25\\.2.*62 mm`));
  assert.match(at(50).text, / · outside the part that was checked$/);
  assert.equal(at(50).tone, "warn");
  assert.match(at(-30).text, / · outside the part that was checked$/);
  assert.doesNotMatch(at(50, [1, 0, 0]).text, /outside/, "a sagittal plane through it");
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
