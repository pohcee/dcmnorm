const test = require("node:test");
const assert = require("node:assert/strict");

const DVHostStation = (globalThis.DVHostStation = require("../src/viewer/host-station.js"));
const { HostStation, problem, readScreens } = DVHostStation;
const { SurfaceManager } = require("../src/viewer/surface-manager.js");
const DVDateFormat = require("../src/viewer/date-format.js");

// The parts of the windows that need no window; the windows themselves are test/ui/surfaces.spec.js.

const quiet = async (fn) => {
  const { warn } = console;
  const said = [];
  console.warn = (...args) => said.push(args.join(" "));
  try {
    return [await fn(), said];
  } finally {
    console.warn = warn;
  }
};

test("what is a HostStation", () => {
  assert.equal(problem({ screens() {}, openSurface() {} }), "");
  assert.match(problem({ screens() {} }), /openSurface\(\)/);
  assert.match(problem({}), /screens\(\) and openSurface\(\)/);
  assert.match(problem(null), /HostStation/);
  assert.match(problem("two"), /HostStation/);
});

test("screens: the primary, the viewer screens in the host's order, no other role, each once", () => {
  const read = readScreens([
    { id: 7, role: "viewer", mmPerPx: "0.2" },
    { id: "r", role: "report" },
    { id: "p", role: "primary", mmPerPx: 0.25, bounds: { left: 0 } },
    { id: "7", role: "viewer" },
    { role: "viewer" },
    null,
    { id: "b", role: "viewer", mmPerPx: -1 },
  ]);
  assert.deepEqual(read.primary, { id: "p", role: "primary", mmPerPx: 0.25, bounds: { left: 0 } });
  assert.deepEqual(read.viewers.map((s) => [s.id, s.mmPerPx]), [["7", 0.2], ["b", null]]);
  assert.equal(readScreens(undefined).primary.id, "main");
  assert.deepEqual(readScreens("x").viewers, []);
});

test("a host that fails or is slow has no other screens; a late answer is still heard", async () => {
  const [failed, said] = await quiet(() =>
    new HostStation({ screens: () => Promise.reject(new Error("no")), openSurface() {} }).screens(),
  );
  assert.deepEqual(failed.viewers, []);
  assert.equal(failed.late, null);
  assert.match(said[0], /no/);
  const thrown = await quiet(() =>
    new HostStation({
      screens() {
        throw new Error("no");
      },
      openSurface() {},
    }).screens(),
  );
  assert.deepEqual(thrown[0].viewers, []);

  let answer;
  const slow = new HostStation({ screens: () => new Promise((r) => (answer = r)), openSurface() {} }, { timeoutMs: 10 });
  const got = await slow.screens();
  assert.deepEqual(got.viewers, []);
  answer([{ id: "2", role: "viewer" }]);
  assert.deepEqual((await got.late).viewers.map((s) => s.id), ["2"]);
});

test("opening a window: there, blocked, failed", async () => {
  const win = {};
  const answers = { a: win, b: null };
  const station = new HostStation({
    screens() {},
    openSurface(id) {
      if (!(id in answers)) throw new Error("no such screen");
      return Promise.resolve(answers[id]);
    },
  });
  assert.deepEqual(await station.open("a"), { window: win, state: "open" });
  assert.deepEqual(await station.open("b"), { window: null, state: "blocked" });
  const [failed] = await quiet(() => station.open("c"));
  assert.deepEqual(failed, { window: null, state: "failed" });
  station.focus(); // it has none
  station.onChanged(() => {})();
});

test("the patient line: never empty, the date as the viewer writes dates", () => {
  const line = (metadata) => SurfaceManager.patientLine(metadata, DVDateFormat.format);
  const all = { PatientName: "SYNTHETIC^ALPHA", PatientID: "SYN-A", PatientBirthDate: "19700101" };
  assert.equal(line(all), "SYNTHETIC^ALPHA   ID: SYN-A   DOB: 1970-01-01");
  DVDateFormat.set("MM/DD/YYYY");
  assert.match(line(all), /DOB: 01\/01\/1970$/);
  DVDateFormat.set("YYYY-MM-DD");
  assert.equal(line({ PatientID: " SYN-A " }), "ID: SYN-A");
  for (const none of [null, {}, { PatientName: " " }]) assert.equal(line(none), "This study has no patient name or ID");
});

test("the bar", () => {
  const bar = (...states) => SurfaceManager.barModel(states.map((state, i) => ({ name: `Screen ${i + 2}`, state })));
  assert.equal(bar("ready", "opening"), null);
  assert.deepEqual(bar("blocked", "ready"), { text: "Screen 2 couldn't open: allow pop-ups for this site.", help: true });
  assert.deepEqual(bar("blocked", "blocked"), { text: "Screen 2 and Screen 3 couldn't open: allow pop-ups for this site.", help: true });
  assert.deepEqual(bar("closed", "closed"), { text: "Screen 2 and Screen 3 were closed.", help: false });
  assert.match(bar("failed", "blocked").text, /^Screen 3 couldn't open.*Screen 2 did not load\.$/);
  // A screen is named by its place, never by the host's id or its window's name.
  assert.equal(SurfaceManager.screenName(0), "Screen 2");
  assert.equal(SurfaceManager.screenName(4), "Screen 6");
});

const PATIENT = { PatientID: "SYN-A", PatientBirthDate: "19700101" };
const entry = (studyInstanceUID, metadata) => ({ studyInstanceUID, metadata, seriesList: [] });

test("which studies may be on screen: the open one, and those provably of its patient", () => {
  const manager = new SurfaceManager({ grid: {} });
  assert.match(manager._refusal(entry("1", PATIENT)), /no study is open/);
  manager.entry = entry("1", PATIENT);
  assert.match(manager._refusal(null), /^Not shown/);
  assert.equal(manager._refusal(entry("1", {})), "");
  assert.equal(manager._refusal(entry("2", PATIENT)), "");
  for (const [why, other] of [
    ["another Patient ID", { ...PATIENT, PatientID: "SYN-B" }],
    ["another birth date", { ...PATIENT, PatientBirthDate: "19700102" }],
    ["no birth date to compare", { PatientID: "SYN-A" }],
    ["no Patient ID to compare", { PatientBirthDate: "19700101" }],
    ["no Patient ID to compare", {}],
    ["no Patient ID to compare", null],
  ])
    assert.equal(manager._refusal(entry("2", other)), `Not shown: this may be a different patient (${why})`);
  manager.entry = entry("1", { PatientID: "SYN-A" });
  assert.match(manager._refusal(entry("2", { PatientID: "SYN-A" })), /no birth date/, "the open study doesn't say it");
});

test("support reads what became of the screens, and no name of them", () => {
  const line = (states, station = true) => SurfaceManager.supportLine(states, station);
  assert.equal(line([], false), "no other screens: the host gives no station");
  assert.equal(line([]), "no other screens: the host has none");
  assert.equal(line(["ready"]), "1 other screen: 1 in use");
  assert.equal(
    line(["taken", "ready", "blocked", "ready"]),
    "4 other screens: 2 in use, 1 blocked by the browser, 1 used by another viewer",
  );
});

test("a pane takes no study that the guard refuses, and without one only the page's own panes take any", () => {
  const { ViewportGrid } = require("../src/viewer/viewport-grid.js");
  const surfaces = new Map([["main", {}], ["surface-1", {}]]);
  const ask = (studyGuard, surfaceId) => () =>
    ViewportGrid.prototype.checkStudy.call({ studyGuard, surfaces }, { surfaceId }, entry("2", PATIENT));
  assert.doesNotThrow(ask(null, "main"));
  assert.throws(ask(null, "surface-1"), /^Error: Not shown/);
  assert.throws(ask(() => "", "surface-2"), /^Error: Not shown/, "a pane of a window that was given up");
  for (const id of ["main", "surface-1"]) {
    assert.throws(ask(() => "the reason", id), { message: "the reason", refused: true });
    assert.doesNotThrow(ask(() => "", id));
  }
});

test("the sections are the screens that can be used, and stay until asked for again", () => {
  const manager = new SurfaceManager({ grid: {}, station: {} });
  const { viewers } = readScreens(["p", "2", "3", "4"].map((id) => ({ id, role: id === "p" ? "primary" : "viewer" })));
  manager.surfaces = viewers.map((screen) => manager._surface(screen));
  const [two, three, four] = manager.surfaces;
  two.state = "blocked";
  three.state = "ready";
  assert.deepEqual(manager.sections().secondaries.map((s) => s.id), ["3", "4"]);
  assert.deepEqual([two, three, four].map((s) => manager.sectionOf(s.id)), [0, 1, 2]);
  three.state = "closed";
  assert.equal(manager.sectionOf(three.id), 1);
  manager.sections();
  assert.deepEqual([two, three, four].map((s) => s.section), [0, 0, 1]);
  assert.equal(manager.sectionOf("surface-99"), 0);
});

test("a source that knows which studies are the patient's: membership alone, whatever the headers say", async () => {
  const { studyRefusal, otherDetails } = require("../src/viewer/hanging-protocol.js");
  const named = new Set(["2"]);
  const asked = [];
  const source = {
    samePatient: (open, uid) => {
      asked.push([open, uid]);
      return open === "1" && named.has(uid);
    },
  };
  const manager = new SurfaceManager({ grid: {}, source });
  const open = (manager.entry = entry("1", { ...PATIENT, PatientName: "SYNTHETIC^ALPHA" }));
  const other = { PatientID: "SYN-Z", PatientBirthDate: "19800202", PatientName: "SYNTHETIC^ZULU" };
  for (const metadata of [other, {}, null]) assert.equal(manager._refusal(entry("2", metadata)), "");
  assert.deepEqual(asked[0], ["1", "2"]);
  const refused = "Not shown: this may be a different patient (not among this patient's studies)";
  // The open study's own details don't help one that the source doesn't name.
  assert.equal(manager._refusal(entry("3", open.metadata)), refused);
  named.delete("2");
  assert.equal(manager._refusal(entry("2", other)), refused);
  assert.equal(manager._refusal(entry("1", {})), "", "the open study itself");
  // No plain yes is a no.
  for (const samePatient of [async () => true, () => "yes", () => undefined]) {
    assert.equal(studyRefusal({ samePatient }, open, entry("2", open.metadata)), refused);
  }
  const throws = { samePatient: () => { throw new Error("no"); } };
  const [answer] = await quiet(() => studyRefusal(throws, open, entry("2", open.metadata)));
  assert.equal(answer, refused);

  // Its own details are shown where one of them is another; one that isn't there is said to be that.
  const details = (metadata, from = source) => {
    const { differs, unsaid } = otherDetails(from, open, entry("2", metadata));
    return [differs, unsaid && `not ${unsaid}`].filter(Boolean).join("; ");
  };
  assert.equal(details({ ...open.metadata }), "");
  for (const [name, said] of [["PatientID", "Patient ID"], ["PatientBirthDate", "birth date"], ["PatientName", "name"]]) {
    assert.equal(details({ ...open.metadata, [name]: "X" }), said, name);
    assert.equal(details({ ...open.metadata, [name]: "" }), `not ${said}`, name);
  }
  assert.equal(details(null), "");
  assert.equal(details(other, {}), "", "files: refused already");
});

// A window as the manager sees one, and a viewer's manager with one on each screen of `windows` ({ id: window }).
const fakeWindow = () => ({ closed: false, close() { this.closed = true; } });
const gridOf = () => ({ removeSurface() {}, setSurfaceCalibration() {} });
function managerWith(windows, { left = null, covers = {} } = {}) {
  const manager = new SurfaceManager({ grid: gridOf(), station: {}, source: {}, left });
  const { viewers } = readScreens(Object.keys(windows).map((id) => ({ id, role: "viewer" })));
  manager.surfaces = viewers.map((screen) =>
    Object.assign(manager._surface(screen), { window: windows[screen.id], state: "ready", handle: { live: true, blank: () => covers[screen.id] || Promise.resolve(), release() {} } }),
  );
  return manager;
}

test("the next study is drawn after every window is seen to be blank, for everyone who waits; one that isn't is closed", async () => {
  const windows = { 2: fakeWindow(), 3: fakeWindow() };
  let blank;
  const left = managerWith(windows, { covers: { 2: new Promise((resolve) => (blank = resolve)) } }).close();
  const order = [];
  left.blanked().then(() => order.push("first"));
  left.blanked().then(() => order.push("second")); // the study that is opened in its place
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, []);
  blank();
  await left.blanked();
  assert.deepEqual(order, ["first", "second"]);
  assert.deepEqual(Object.values(windows).map((w) => w.closed), [false, false]);

  const { BLANK_MS } = SurfaceManager;
  SurfaceManager.BLANK_MS = 20;
  try {
    const bad = { 2: fakeWindow(), 3: fakeWindow(), 4: fakeWindow() };
    const never = managerWith(bad, { covers: { 2: new Promise(() => {}), 3: Promise.reject(new Error("no")) } }).close();
    const [, said] = await quiet(() => never.blanked());
    assert.deepEqual(Object.values(bad).map((w) => w.closed), [true, true, false]);
    assert.equal(said.length, 2);
    assert.deepEqual(never.list().map(({ state }) => state), ["closed", "closed", "blank"]);
  } finally {
    SurfaceManager.BLANK_MS = BLANK_MS;
  }
});

test("the next study has the windows as they were left: the same ones, the closed ones closed, each once", () => {
  const windows = { 2: fakeWindow(), 3: fakeWindow(), 4: fakeWindow() };
  const first = managerWith(windows);
  first.surfaces[1].state = "closed"; // the reader did
  windows[3].closed = true;
  const left = first.close();
  assert.equal(first.close(), left);
  assert.deepEqual(left.list(), [{ screenId: "2", state: "blank" }, { screenId: "3", state: "closed" }, { screenId: "4", state: "blank" }]);
  const second = new SurfaceManager({ grid: gridOf(), station: {}, left });
  assert.deepEqual(second.list(), left.list()); // before the host has named its screens
  const { viewers } = readScreens(["2", "3", "9"].map((id) => ({ id, role: "viewer" })));
  const [two, three, nine] = (second.surfaces = viewers.map((screen) => second._surface(screen)));
  assert.equal(two.given, windows[2]);
  assert.deepEqual([three.given, three.state, three.asLeft], [null, "closed", true]);
  assert.deepEqual([nine.given, nine.asLeft], [null, false]); // the host is asked for that one
  assert.equal(left.take("2"), null);
  second._closeGone(); // a screen that the host no longer names
  assert.deepEqual([windows[2].closed, windows[4].closed], [false, true]);
  // Left again before they were taken over: they go on to the one after.
  const third = second.close();
  assert.deepEqual(third.list().map(({ screenId, state }) => `${screenId} ${state}`), ["2 blank", "3 closed", "9 closed"]);
  third.close();
  assert.equal(windows[2].closed, true);
});
