// What the session tells a host (docs/viewer-host-contract.md section 8; src/viewer/session-events.js, load-events.js), over
// panes and a source that are made up: when each event is told, with what, and that no listener can change anything.
// Run: cd viewer && node --test test/load-events.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const { SessionEvents } = require("../src/viewer/session-events.js");
const { LoadEvents } = require("../src/viewer/load-events.js");

const settled = async () => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

// A window whose frames come when the test says so.
function fakeWindow() {
  const asked = [];
  return {
    requestAnimationFrame: (fn) => asked.push(fn),
    async frame() {
      await settled();
      for (const fn of asked.splice(0)) fn(0);
      await settled();
    },
  };
}

const UID = "1.2.3";
const pane = (win, more = {}) => ({ win, studyEntry: { studyInstanceUID: UID }, selectedSeries: {}, isOnScreen: true, showsItsContent: false, ...more });

function setUp({ panes = [], state = {}, counts = { prepared: 2, source: 1, waited: 1 } } = {}) {
  const told = [];
  const events = new SessionEvents();
  for (const name of SessionEvents.NAMES) events.on(name, (detail) => told.push([name, detail]));
  const listeners = [];
  const source = {
    on: (name, fn) => name === "studychanged" && listeners.push(fn),
    studyState: () => ({ listing: "complete", total: 3, complete: 0, arriving: 3, failed: 0, failures: [], done: false, ...state }),
    loadCounts: () => counts,
    changed: (event = {}) => listeners.forEach((fn) => fn({ studyUid: UID, added: new Set(), exchanged: new Set(), ...event })),
  };
  const grid = { controllers: panes, onPanesChanged: null, onPanePainted: null };
  const load = new LoadEvents({ events, source, grid, studyUid: UID, askedAt: performance.now() });
  const names = () => told.map(([name]) => name);
  return { told, names, events, source, grid, load, state };
}

test("a study is laid out, its first image and then its layout are on the screen: each after its frame was presented", async () => {
  const win = fakeWindow();
  const other = fakeWindow();
  const [a, b, empty, hidden] = [pane(win), pane(other), pane(win, { studyEntry: null, selectedSeries: null }), pane(win, { isOnScreen: false })];
  const { told, names, grid, load } = setUp({ panes: [a, b, empty, hidden] });
  a.showsItsContent = true;
  grid.onPanePainted();
  await win.frame();
  assert.deepEqual(names(), [], "nothing before the layout");
  load.laidOut(3);
  await settled();
  assert.deepEqual(told, [["study-laid-out", { study: UID, prepared: 2, source: 1, waited: 1 }]]);
  await win.frame();
  assert.equal(names().length, 1, "drawn, and not presented yet");
  await win.frame();
  assert.equal(names().at(-1), "first-image");
  assert.deepEqual(Object.keys(told.at(-1)[1]), ["study", "ms", "prepared", "source", "waited"]);
  assert.ok(told.at(-1)[1].ms >= 0);
  b.showsItsContent = true;
  grid.onPanePainted();
  await other.frame();
  await win.frame();
  await win.frame();
  assert.equal(names().length, 2, "the other window has yet to present its frame");
  await other.frame();
  await settled();
  assert.deepEqual(names(), ["study-laid-out", "first-image", "layout-ready"]);
  grid.onPanePainted();
  await win.frame();
  await win.frame();
  assert.equal(names().length, 3, "once");
});

test("a pane that shows something else by the time its frame is presented isn't ready; one that waits for a prior neither", async () => {
  const win = fakeWindow();
  const a = pane(win, { showsItsContent: true });
  const prior = pane(win, { studyEntry: null, selectedSeries: null, isReserved: true, reservedMessage: "Looking for prior..." });
  const { told, names, grid, load } = setUp({ panes: [a, prior] });
  load.laidOut(1);
  await win.frame();
  a.showsItsContent = false;
  await win.frame();
  assert.deepEqual(names(), ["study-laid-out"]);
  a.showsItsContent = true;
  grid.onPanePainted();
  await win.frame();
  await win.frame();
  assert.deepEqual(names(), ["study-laid-out", "first-image"]);
  Object.assign(prior, { studyEntry: { studyInstanceUID: "9.9" }, selectedSeries: {}, isReserved: false, reservedMessage: null });
  grid.onPanesChanged();
  await win.frame();
  await win.frame();
  assert.deepEqual(names(), ["study-laid-out", "first-image"]);
  prior.showsItsContent = true;
  grid.onPanePainted();
  for (let i = 0; i < 4; i += 1) await win.frame();
  assert.deepEqual(names(), ["study-laid-out", "first-image", "layout-ready"]);
  assert.deepEqual(told.at(-1)[1].priors, ["9.9"]);
});

test("a window that goes while its frame is waited for doesn't keep the rest from being ready", async () => {
  const win = fakeWindow();
  const gone = fakeWindow();
  const { names, grid, load } = setUp({ panes: [pane(win, { showsItsContent: true }), pane(gone, { showsItsContent: true })] });
  load.laidOut(1);
  await win.frame();
  await win.frame();
  assert.deepEqual(names(), ["study-laid-out", "first-image"]);
  grid.controllers.pop();
  grid.onPanesChanged();
  await win.frame();
  await win.frame();
  assert.deepEqual(names(), ["study-laid-out", "first-image", "layout-ready"]);
});

test("with how many series there are so far, and how large the files are that have come", async () => {
  const series = new Map([["1", { total: 2 }], ["2", { total: 1 }], ["3", { total: 0 }]]);
  const { told, load } = setUp({ state: { series, size: 4096 } });
  load.laidOut(3);
  await settled();
  assert.deepEqual(told, [["study-laid-out", { study: UID, series: 2, bytes: 4096, prepared: 2, source: 1, waited: 1 }]]);
});

test("complete, incomplete and changed: once for each state, with UIDs and counts and nothing of the failures' texts", async () => {
  const { told, names, source, load, events, state } = setUp();
  Object.assign(state, { total: 3, complete: 3, arriving: 0, done: true });
  source.changed();
  await settled();
  assert.deepEqual(names(), [], "not before the study is laid out");
  load.laidOut(3);
  source.changed();
  await settled();
  assert.deepEqual(told.slice(1), [["study-complete", { study: UID, instances: 3, prepared: 2, source: 1, waited: 1 }]]);
  Object.assign(state, { total: 4, arriving: 1, done: false });
  source.changed({ added: new Set(["1"]), exchanged: new Set() });
  Object.assign(state, { arriving: 0, failed: 1, failures: [{ sop: "1.1", message: "DOE^JANE is not there", retrying: true }] });
  source.changed();
  await settled();
  assert.deepEqual(told.slice(2), [["study-changed", { study: UID, added: 1, replaced: 0, prepared: 2, source: 1, waited: 1 }]], "what is tried again hasn't ended");
  state.failures[0].retrying = false;
  source.changed();
  source.changed();
  await settled();
  assert.deepEqual(told.slice(3), [["study-incomplete", { study: UID, failed: ["1.1"], prepared: 2, source: 1, waited: 1 }]]);
  const late = [];
  for (const name of ["study-laid-out", "study-complete", "study-incomplete"]) events.on(name, () => late.push(name));
  await settled();
  assert.deepEqual(late, ["study-laid-out", "study-incomplete"], "what isn't so any more is not told to who listens late");
  Object.assign(state, { complete: 4, failed: 0, failures: [], done: true });
  source.changed();
  await settled();
  assert.deepEqual(told.slice(4).map(([name, { instances }]) => [name, instances]), [["study-complete", 4]]);
  assert.ok(!JSON.stringify(told).includes("DOE"));
});

test("a source that tells nothing of its study has all of it, and no counts", async () => {
  const told = [];
  const events = new SessionEvents();
  events.on("study-complete", (detail) => told.push(detail));
  const load = new LoadEvents({ events, source: { on: () => {} }, grid: { controllers: [] }, studyUid: UID, askedAt: 0 });
  load.laidOut(7);
  await settled();
  assert.deepEqual(told, [{ study: UID, instances: 7 }]);
});

test("a listener that throws, rejects or changes what it is given changes nothing for the others", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const events = new SessionEvents();
  const got = [];
  events.on("first-image", () => { throw new Error("no"); });
  events.on("first-image", async () => { throw new Error("no"); });
  events.on("first-image", (detail) => { detail.study = "another"; });
  const off = events.on("first-image", () => got.push("off"));
  events.on("first-image", (detail) => got.push(detail.study));
  off();
  events.emit("first-image", { study: UID });
  assert.deepEqual(got, [], "not while the viewer is at work");
  await settled();
  assert.deepEqual(got, [UID]);
  assert.equal(logged.mock.callCount(), 2);
});

test("who listens late hears what has been, in order, and not a change that is over; nothing after the close", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  const events = new SessionEvents();
  const got = [];
  events.emit("study-complete", { study: "1", instances: 1 }, { keep: true });
  events.emit("study-complete", { study: "2", instances: 1 }, { keep: true });
  events.emit("study-complete", { study: "1", instances: 2 }, { keep: true });
  events.emit("study-changed", { study: "1", added: 1, replaced: 0 });
  await settled();
  events.on("study-complete", (detail) => got.push(detail));
  events.on("study-changed", (detail) => got.push(detail));
  await settled();
  assert.deepEqual(got, [{ study: "2", instances: 1 }, { study: "1", instances: 2 }]);
  // Added together, whatever the order: as it happened.
  const order = [];
  events.emit("first-image", { study: "1", ms: 1 }, { keep: true });
  events.emit("layout-ready", { study: "1", ms: 2 }, { keep: true });
  for (const name of ["layout-ready", "first-image", "study-complete"]) events.on(name, (detail) => order.push(`${name} ${detail.study}`));
  events.emit("first-image", { study: "3", ms: 3 });
  await settled();
  assert.deepEqual(order, ["study-complete 2", "study-complete 1", "first-image 1", "layout-ready 1", "first-image 3"]);
  events.on("no-such", () => {});
  assert.equal(warned.mock.callCount(), 1);
  assert.throws(() => events.on("study-complete", null), TypeError);
  events.emit("study-changed", { study: "1", added: 1, replaced: 0 });
  events.close();
  await settled();
  assert.equal(got.length, 2);
});

test("close(): of what is still queued only a cine's stop is told, so a host hears playing: false when the session closes", async () => {
  const events = new SessionEvents();
  const got = [];
  events.on("playback", (detail) => got.push(detail.playing));
  events.on("study-changed", () => got.push("changed"));
  events.emit("playback", { study: "1", playing: true, panes: 1, started: true }, { keep: true });
  events.emit("study-changed", { study: "1", added: 1, replaced: 0 });
  events.emit("playback", { study: "1", playing: false, panes: 0, started: false }, { keep: true });
  events.close();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(got, [false]);
  events.emit("playback", { study: "1", playing: true, panes: 1, started: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(got, [false], "nothing after close");
});

test("told(): the listeners have had everything until then; forgetAll(): the next study's listeners hear nothing of the last", async () => {
  const events = new SessionEvents();
  const got = [];
  await events.told(); // nothing to tell
  events.on("study-opening", ({ study }) => got.push(study));
  events.emit("study-opening", { study: "1" }, { keep: true });
  const told = events.told().then(() => got.push("told"));
  assert.deepEqual(got, []);
  await told;
  assert.deepEqual(got, ["1", "told"]);
  events.emit("first-image", { study: "1", ms: 1 }, { keep: true });
  await events.told();
  events.forgetAll();
  events.emit("study-opening", { study: "2" }, { keep: true });
  for (const name of SessionEvents.NAMES) events.on(name, ({ study }) => got.push(`${name} ${study}`));
  await settled();
  assert.deepEqual(got, ["1", "told", "2", "study-opening 2"]);
});
