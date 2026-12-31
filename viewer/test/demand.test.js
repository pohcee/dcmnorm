// What the viewer says it waits for (src/core/storage/demand.js; docs/viewer-host-contract.md section 4).
// Run: cd viewer && node --test test/demand.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

let D;
test.before(async () => {
  D = await import("../src/core/storage/demand.js");
});

const STUDY = "1.2";
const images = (series, n, frames = 1) => Array.from({ length: n }, (_, i) => ({ sop: `${series}.${i}`, frames }));
const pane = (series, n, at, more = {}) => ({ studyUid: STUDY, series, images: images(series, n), shown: [{ image: at, frame: 0 }], ...more });
const none = { image: () => false, series: () => false };
const names = (items) => items.map((i) => `${i.priority} ${i.sop || i.series}${i.frames ? ` ${i.frames.join("+")}` : ""}`);

test("what is on the screens is first in every demand, the active pane's first of all; then the series list's pictures, what is scrolled to, the rest", () => {
  const view = {
    panes: [pane("B", 30, 10), pane("A", 3, 0)],
    pictures: [{ studyUid: STUDY, sop: "C.0", frame: 0, frames: 1 }, { studyUid: STUDY, sop: "B.10", frame: 0, frames: 1 }],
    next: { studyUid: STUDY, series: "C" },
  };
  const ahead = Array.from({ length: 12 }, (_, i) => `visible B.${11 + i}`);
  assert.deepEqual(names(D.demandOf(view, none)), [
    "interactive B.10", "interactive A.0", "thumbnail C.0",
    ahead[0], "visible A.1", ahead[1], "visible A.2", ...ahead.slice(2),
    "visible B.9", "visible B.8", "visible B.7", "visible B.6",
    "visible B", "visible A", "next C",
  ]);
});

test("the way the reader goes is the way that is fetched", () => {
  const list = names(D.demandOf({ panes: [pane("B", 30, 20, { direction: -1 })] }, none));
  assert.deepEqual(list.slice(0, 3), ["interactive B.20", "visible B.19", "visible B.18"]);
  assert.deepEqual(list.slice(12, 14), ["visible B.8", "visible B.21"]);
});

test("only what isn't here, and nothing of a series that is", () => {
  const here = { image: (_, sop) => ["B.10", "B.11", "B.13"].includes(sop), series: (_, series) => series === "A" };
  const list = names(D.demandOf({ panes: [pane("B", 14, 10), pane("A", 3, 0)], next: { studyUid: STUDY, series: "A" } }, here));
  assert.deepEqual(list, ["interactive A.0", "visible B.12", "visible B.9", "visible B.8", "visible B.7", "visible B.6", "visible B"]);
  assert.deepEqual(D.demandOf({ panes: [pane("B", 14, 10)] }, { image: () => true, series: () => true }), []);
});

test("frames of one object are one item; a volume needs its series; tiles are all on the screen", () => {
  const multi = { studyUid: STUDY, series: "M", images: images("M", 1, 40), shown: [{ image: 0, frame: 5 }] };
  assert.deepEqual(names(D.demandOf({ panes: [multi] }, none)), ["interactive M.0 5+1", "visible M.0 1+17", "visible M"]);
  assert.deepEqual(names(D.demandOf({ panes: [pane("V", 5, 0, { shown: [] })] }, none)), ["visible V"]);
  // Its first image and the series list's pictures go before the whole of it, and before what another pane comes to next.
  const volume = pane("V", 5, 0, { shown: [], first: { sop: "V.2", frame: 0, frames: 1 } });
  const pictures = [{ studyUid: STUDY, sop: "C.0", frame: 0, frames: 9 }];
  assert.deepEqual(names(D.demandOf({ panes: [volume, pane("A", 2, 0)], pictures }, none)), ["interactive V.2", "interactive A.0", "thumbnail C.0 0+1", "visible V", "visible A.1", "visible A"]);
  const tiled = pane("T", 8, 0, { shown: [2, 3, 4, 5].map((image) => ({ image, frame: 0 })) });
  assert.deepEqual(names(D.demandOf({ panes: [tiled] }, none)), [
    "interactive T.2", "interactive T.3", "interactive T.4", "interactive T.5", "visible T.6", "visible T.7", "visible T.1", "visible T.0", "visible T",
  ]);
});

test("a pane that fuses two series needs both whole, right after the first images", () => {
  const fused = [{ studyUid: STUDY, series: "B" }, { studyUid: "9.9", series: "P" }];
  const items = D.demandOf({ panes: [pane("B", 3, 0, { fused }), pane("A", 1, 0)] }, none);
  assert.deepEqual(names(items), ["interactive B.0", "interactive A.0", "visible B", "visible P", "visible B.1", "visible B.2", "visible A"]);
  assert.equal(items[3].studyUid, "9.9");
});

test("a demand replaces the one before, comes at most every 100 ms, not when it is the same, and is empty in the end", async () => {
  const sent = [];
  const demand = new D.Demand({ here: none, send: (uid, items) => sent.push({ at: performance.now(), uid, items: names(items) }) });
  const began = performance.now();
  for (let i = 0; i < 30; i += 1) {
    demand.want(() => ({ panes: [pane("B", 100, i)] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const took = performance.now() - began;
  assert.ok(sent.length >= 2 && sent.length <= took / 98 + 1, `${sent.length} in ${took} ms`);
  for (let i = 1; i < sent.length; i += 1) assert.ok(sent[i].at - sent[i - 1].at >= 98, "100 ms between two");
  assert.equal(sent.at(-1).items[0], "interactive B.29", "the last one is what is shown last");
  assert.ok(!sent.at(-1).items.includes("interactive B.28"), "replaced, not added to");
  const { length } = sent;
  demand.want(() => ({ panes: [pane("B", 100, 29)] }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(sent.length, length, "the same isn't said again");
  // Another study, and nothing of the first one any more.
  demand.want(() => ({ panes: [{ ...pane("X", 2, 0), studyUid: "9.9" }] }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(sent.slice(length).map(({ uid, items }) => [uid, items.length]), [["1.2", 0], ["9.9", 3]]);
  demand.close();
  assert.deepEqual(sent.at(-1).items, []);
  assert.equal(sent.at(-1).uid, "9.9");
  const ended = sent.length;
  demand.want(() => ({ panes: [pane("B", 100, 1)] }));
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(sent.length, ended);
});

test("a study that can't be told yet is told the next time", async () => {
  const sent = [];
  let isOpen = false;
  const demand = new D.Demand({ here: none, order: (uid, items) => (isOpen ? items : null), send: (uid) => sent.push(uid) });
  const view = () => ({ panes: [pane("B", 2, 0)] });
  demand.want(view);
  await new Promise((resolve) => setTimeout(resolve, 20));
  isOpen = true;
  demand.want(view);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.deepEqual(sent, [STUDY]);
});

test("the host is told what it is to bring, when that is another list; what is waited for is said each time", async () => {
  const sent = [];
  const ordered = [];
  const order = (uid, items) => {
    ordered.push(items.length);
    return items.filter((i) => i.priority === "interactive");
  };
  const demand = new D.Demand({ here: none, order, send: (uid, items) => sent.push(names(items)) });
  for (const [images, position] of [[3, 0], [5, 0], [5, 1]]) {
    demand.want(() => ({ panes: [pane("B", images, position)] }));
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  assert.equal(ordered.length, 3);
  assert.ok(ordered.every((n) => n > 1));
  assert.equal(sent.length, 2, "the second is the same for the host");
  demand.close();
  assert.deepEqual(sent.at(-1), names([]));
});
