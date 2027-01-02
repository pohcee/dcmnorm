// What the page says of a study that is coming in (src/viewer/load-status.js): the words, the lines, and what is read aloud.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadText, statusText, seriesLoad, failureReason, LoadStatus } = require("../src/viewer/load-status.js");

// Timers that run when told to.
function fakeClock() {
  const timers = new Map();
  let now = 0;
  let last = 0;
  const clock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set((last += 1), { fn, at: now + ms });
      return last;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  const run = (ms) => {
    now += ms;
    for (const [id, { fn, at }] of [...timers]) if (at <= now && timers.delete(id)) fn();
  };
  return { clock, run };
}

const tally = (more) => ({ total: 0, complete: 0, arriving: 0, renewing: 0, failed: 0, removed: 0, failures: [], listing: "complete", done: false, series: new Map(), ...more });
const failure = (number, message = "the archive refused it", more = {}) => ({ sop: `1.2.${number}`, number, message, ...more });
const text = (state, how) => (loadText(state, how) || { text: null }).text;

test("a study that is coming in says how much of it is here, and nothing once it is", () => {
  assert.equal(text(tally({ total: 400, complete: 212, arriving: 188 })), "Loading 212 of 400");
  assert.equal(text(tally({ total: 400, complete: 212, arriving: 186, failed: 2 })), "Loading 212 of 400, 2 failed");
  assert.equal(text(tally({ total: 400, complete: 400, done: true })), null);
  assert.equal(text(null), null);
});

test("the status row says one thing while the study comes, whatever has come of it: the count is in its title and its line", () => {
  const said = [tally({ listing: "partial" }), tally({ listing: "partial", total: 7, complete: 2 }), tally({ total: 400, complete: 0, arriving: 400 }), tally({ total: 400, complete: 212, arriving: 188 }), tally({ total: 400, complete: 399, arriving: 1 })].map((state) => statusText(state));
  assert.deepEqual([...new Set(said.map((one) => one.text))], ["Loading the study"]);
  assert.deepEqual(said.map((one) => one.kind), ["loading", "loading", "loading", "loading", "loading"]);
  assert.match(said[3].title, /^Loading 212 of 400\nNot all images are here\.$/);
  assert.deepEqual(said.map((one) => one.share), [0, 2 / 7, 0, 0.53, 399 / 400]);
  // With failures: once, whatever their number; and what has failed once nothing more comes.
  const failing = [1, 2, 3].map((n) => statusText(tally({ total: 400, complete: 212, arriving: 188 - n, failed: n, failures: Array.from({ length: n }, (_, i) => failure(i + 1)) })));
  assert.deepEqual([...new Set(failing.map((one) => one.text))], ["Loading the study. Some images failed."]);
  assert.match(failing[2].title, /Loading 212 of 400, 3 failed\nImage 1: the archive refused it/);
  assert.equal(statusText(tally({ total: 7, complete: 5, failed: 2, failures: [failure(3), failure(4)] })).text, "2 of 7 images failed");
  assert.equal(statusText(tally({ total: 4, complete: 2, arriving: 2 }), { isOffline: true }).text, "Offline. The study is not complete.");
  assert.equal(statusText(tally({ total: 400, complete: 400, done: true })), null);
  assert.equal(statusText(null), null);
});

test("a list that is still growing is no 0 of 0, and an expected number counts", () => {
  assert.equal(text(tally({ listing: "partial" })), "Loading the list of images");
  assert.equal(text(tally({ listing: "partial", total: 7, complete: 7 })), "Loading. 7 images so far");
  assert.equal(text(tally({ listing: "partial", total: 1, complete: 1 })), "Loading. 1 image so far");
  assert.equal(text(tally({ listing: "partial", total: 400, complete: 3, arriving: 2 })), "Loading 3 of 400");
  assert.equal(text(tally({ done: true })), null, "a study without images");
});

test("nothing more to come: what failed, and it isn't loading", () => {
  const state = tally({ total: 7, complete: 5, failed: 2, failures: [failure(3), failure(4)] });
  const said = loadText(state);
  assert.deepEqual([said.text, said.kind, said.failed], ["2 of 7 images failed", "failed", 2]);
  assert.match(said.title, /Image 3: the archive refused it/);
  assert.equal(text(tally({ total: 1, failed: 1, failures: [failure(1)] })), "1 of 1 image failed");
});

test("an image that is only being corrected is here: no step back", () => {
  assert.equal(text(tally({ total: 400, complete: 211, arriving: 189, renewing: 1 })), "Loading 212 of 400");
  // Corrected details are shown where they are as they come: nothing is wrong or missing, so nothing is said.
  assert.equal(text(tally({ total: 400, complete: 0, arriving: 400, renewing: 400 })), null);
  assert.equal(text(tally({ total: 400, complete: 399, arriving: 1, renewing: 1 })), null);
  assert.equal(text(tally({ total: 3, complete: 1, arriving: 1, renewing: 1, failed: 1, failures: [failure(1)] })), "1 of 3 images failed");
});

test("offline: the series that aren't loaded, and nothing when all is here", () => {
  const isOffline = true;
  const series = new Map([
    ["a", tally({ total: 2, complete: 2, done: true })],
    ["b", tally({ total: 2, complete: 1, arriving: 1 })],
    ["c", tally({ total: 2, arriving: 2 })],
    ["d", tally({ total: 2, complete: 1, failed: 1 })],
  ]);
  assert.equal(text(tally({ total: 8, complete: 4, arriving: 3, failed: 1, series }), { isOffline }), "Offline. 3 series not loaded.");
  series.delete("b");
  series.delete("d");
  assert.equal(text(tally({ total: 4, complete: 2, arriving: 2, series }), { isOffline }), "Offline. 1 series not loaded.");
  series.delete("c");
  assert.equal(text(tally({ listing: "partial", total: 2, complete: 2, series }), { isOffline }), "Offline. The study is not complete.");
  assert.equal(text(tally({ total: 2, complete: 2, done: true, series }), { isOffline }), null);
  assert.equal(text(tally({ total: 2, complete: 1, arriving: 1, renewing: 1 }), { isOffline }), null);
});

test("a series has a line while something of it arrives, not when it is done or only failed", () => {
  assert.deepEqual(seriesLoad(tally({ total: 4, complete: 1, arriving: 3 })), { here: 1, total: 4 });
  assert.deepEqual(seriesLoad(tally({ total: 4, complete: 1, arriving: 2, renewing: 1, failed: 1 })), { here: 2, total: 4 });
  assert.equal(seriesLoad(tally({ total: 4, complete: 3, failed: 1 })), null);
  assert.equal(seriesLoad(tally({ total: 4, complete: 4 })), null);
  assert.equal(seriesLoad(tally({ total: 4, complete: 3, arriving: 1, renewing: 1 })), null, "a corrected header");
  assert.equal(seriesLoad(null), null);
});

test("the reason of a series' failures, in one line", () => {
  assert.equal(failureReason([failure(3)]), "the archive refused it");
  assert.equal(failureReason([failure(3), failure(4)]), "the archive refused it");
  assert.equal(failureReason([failure(3), failure(4, "the disk is full"), failure(5, "the disk is full")]), "the archive refused it, and other reasons");
  assert.equal(failureReason([failure(3, "the disk is busy", { retrying: true })]), "the disk is busy. Trying again.");
  // Beside a "Try again" button the reason stands alone: two near-identical phrases would only confuse.
  assert.equal(failureReason([failure(3, "the disk is busy", { retrying: true, again: true })]), "the disk is busy");
  assert.equal(failureReason([{ sop: "1" }]), "it failed");
});

test("what is said in a pane and on a thumbnail doesn't count an image whose details are being corrected as missing", () => {
  globalThis.DV = globalThis.DV || {};
  Object.assign(globalThis.DV, require("../src/viewer/load-status.js"));
  const { arrivalText } = require("../src/viewer/study-arrival.js");
  assert.equal(arrivalText("Series", tally({ total: 5, complete: 4, arriving: 1, renewing: 1, whole: true })), null);
  assert.equal(arrivalText("Study", tally({ total: 7, complete: 6, arriving: 1, renewing: 1, whole: true })), null);
  assert.equal(arrivalText("Study", tally({ total: 7, complete: 5, arriving: 2, renewing: 1 })).text, "Study incomplete: 6 of 7 images");
  assert.equal(arrivalText("Study", tally({ listing: "partial", total: 7, complete: 6, arriving: 1, renewing: 1 })).text, "Study incomplete: 7 images so far");
});

test("what is read aloud: what begins, what is wrong and the end, not every image", () => {
  const { clock, run } = fakeClock();
  const said = [];
  const win = new EventTarget();
  win.navigator = { onLine: true };
  const changes = [];
  const status = new LoadStatus({ say: (words) => said.push(words), clock, win, onConnection: () => changes.push(status.isOffline) });
  for (let here = 0; here < 50; here += 1) {
    status.tell(tally({ total: 400, complete: here, arriving: 400 - here }));
    run(100);
  }
  assert.deepEqual(said, ["Loading the study"]);
  win.navigator.onLine = false;
  win.dispatchEvent(new Event("offline"));
  assert.deepEqual(changes, [true]);
  const series = new Map([["a", tally({ total: 400, complete: 50, arriving: 350 })]]);
  status.tell(tally({ total: 400, complete: 50, arriving: 350, series }));
  run(6000);
  win.navigator.onLine = true;
  win.dispatchEvent(new Event("online"));
  assert.deepEqual(changes, [true, false]);
  for (let failed = 1; failed < 20; failed += 1) {
    status.tell(tally({ total: 400, complete: 50, arriving: 350 - failed, failed, series }));
    run(100);
  }
  run(6000);
  status.tell(tally({ total: 400, complete: 381, failed: 19, series }));
  run(6000);
  status.tell(tally({ total: 400, complete: 400, done: true, series }));
  run(6000);
  assert.deepEqual(said, ["Loading the study", "Offline. 1 series not loaded.", "Loading the study. Some images failed.", "19 of 400 images failed", "The study is loaded"]);
});

test("a study that is here at once isn't talked about, and nothing is said once it is closed", () => {
  const { clock, run } = fakeClock();
  const said = [];
  const win = new EventTarget();
  win.navigator = { onLine: true };
  let heard = 0;
  const make = () => new LoadStatus({ say: (words) => said.push(words), clock, win, onConnection: () => { heard += 1; } });
  const quick = make();
  quick.tell(tally({ total: 2, arriving: 2 }));
  run(200);
  quick.tell(tally({ total: 2, complete: 2, done: true }));
  run(20000);
  assert.deepEqual(said, []);
  quick.close();
  const other = make();
  other.tell(tally({ total: 2, arriving: 2 }));
  other.close();
  run(20000);
  win.dispatchEvent(new Event("offline"));
  assert.deepEqual([said, heard], [[], 0]);
});

test("a study of which nothing more comes says how many images are missing, until something does", () => {
  const { clock, run } = fakeClock();
  const said = [];
  const win = Object.assign(new EventTarget(), { navigator: { onLine: true } });
  let state = null;
  let shown = null;
  const look = (next = state) => {
    state = next;
    status.watch(state);
    shown = statusText(state, status);
    status.tell(state);
  };
  const status = new LoadStatus({ say: (words) => said.push(words), clock, win, onConnection: () => look() });
  const missing = "1 of 2 images can't be shown. Nothing more has come for a while.";
  look(tally({ total: 2, complete: 1, arriving: 1, received: 0 }));
  run(19000);
  assert.equal(shown.text, "Loading the study");
  // Bytes of a large file are something that comes.
  look(tally({ total: 2, complete: 1, arriving: 1, received: 5000 }));
  run(19000);
  assert.equal(shown.text, "Loading the study");
  run(1000);
  assert.deepEqual([shown.kind, shown.text], ["stalled", missing]);
  run(6000);
  assert.deepEqual(said, ["Loading the study", missing]);
  // The same state again is no news; the image is.
  look();
  assert.equal(shown.text, missing);
  look(tally({ total: 2, complete: 2, done: true }));
  assert.equal(shown, null);
  run(60000);
  assert.equal(status.isStalled, false);
  // One that the host expects and never lists, and a list that is never said to be complete.
  look(tally({ listing: "partial", total: 2, complete: 1 }));
  run(20000);
  assert.equal(shown.text, missing);
  look(tally({ listing: "partial", total: 2, complete: 2 }));
  run(20000);
  assert.equal(shown.text, "The study may be incomplete. Nothing more has come for a while.");
  // What failed is among those that can't be shown, each with its reason.
  look(tally({ total: 4, complete: 2, arriving: 1, failed: 1, failures: [failure(3)] }));
  run(20000);
  assert.match(shown.title, /Image 3: the archive refused it/);
  assert.equal(shown.text, "2 of 4 images can't be shown. Nothing more has come for a while.");
  status.close();
});
