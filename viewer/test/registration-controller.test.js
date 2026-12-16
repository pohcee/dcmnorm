"use strict";
// A registration that is no longer wanted: the controller cancels it at the source, and an answer that still comes changes
// nothing on the panes.
const test = require("node:test");
const assert = require("node:assert/strict");
const FR = require("../src/viewer/frame-registry.js");
const { PaneRegistration } = require("../src/viewer/registration-controller.js");

Object.assign(globalThis, FR, {
  FR_REGISTRABLE_MODALITIES: new Set(["CT", "MR", "PT"]),
  getSeriesImageInstances: (series) => series.instances,
  mprSub: (a, b) => a.map((v, i) => v - b[i]),
  mprDot: (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0),
  plgPaneLinkDescriptor: (controller) => controller.descriptor,
  plgResolvePaneBasis: (controller) => controller.basis,
});

const CURRENT = "2.25.1";
const MOVED = [1, 0, 0, 5, 0, 1, 0, -3, 0, 0, 1, 20, 0, 0, 0, 1];
const tick = () => new Promise((resolve) => setImmediate(resolve));

function pane(study, frame) {
  return {
    selectedSeries: { instances: [{}, {}, {}] },
    descriptor: { studyInstanceUID: study, seriesInstanceUID: `${study}.${frame}`, frameOfReferenceUID: `${study}.${frame}.9`, patientId: "SYN-R", modality: "CT" },
    basis: { mode: "mpr", origin: [0, 0, 0], normal: [0, 0, 1], rowDir: [1, 0, 0], colDir: [0, 1, 0] },
  };
}

// Two panes (the current study and a prior) linked through a PaneRegistration, over a source that answers when told to.
function rig() {
  const asked = [];
  const cancelled = [];
  const source = {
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
  return { link, registration: link.registration, grid, current, prior, asked, cancelled, status, edge, hud: () => (link.registration.hudFor(prior) || {}).text };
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
