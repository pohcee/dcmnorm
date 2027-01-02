const test = require("node:test");
const assert = require("node:assert/strict");

const summary = (events, ms) => import("../src/use-recording/summary.js").then(({ summaryOf }) => summaryOf(events, ms));

test("says how long each tool was used, what was pressed again and again, and what each step took", async () => {
  const out = await summary([
    { ms: 0, kind: "tool", tool: "browse" },
    { ms: 100, kind: "step", step: 0 },
    { ms: 1000, kind: "key", command: "window-next" },
    { ms: 1200, kind: "key", command: "window-next" },
    { ms: 1400, kind: "key", command: "window-next" },
    { ms: 2000, kind: "scroll", pane: 0, steps: 5, lasted: 500 },
    { ms: 3000, kind: "scroll", pane: 0, steps: -2, lasted: 100 },
    { ms: 4000, kind: "travel", px: 300, outsidePx: 100, lasted: 1000 },
    { ms: 5100, kind: "step", step: 1 },
    { ms: 6000, kind: "tool", tool: "zoom" },
    { ms: 6500, kind: "control", control: "zoom-in" },
    { ms: 7000, kind: "pane", pane: 1 },
    { ms: 7500, kind: "layout", layout: "2x2" },
  ], 10000);
  assert.deepEqual(out.tools, { browse: 6000, zoom: 4000 });
  assert.deepEqual(out.keys, { "window-next": 3 });
  assert.deepEqual(out.repeats, [{ of: "window-next", most: 3, times: 1 }]);
  assert.deepEqual(out.scroll, { steps: 7, turns: 1 });
  assert.deepEqual([out.travelPx, out.outsidePx, out.panes, out.layouts], [300, 100, 1, { "2x2": 1 }]);
  assert.deepEqual(out.steps, [{ step: 0, ms: 5000, keys: 3, controls: 0, scroll: 7, travelPx: 300 }, { step: 1, ms: 4900, keys: 0, controls: 1, scroll: 0, travelPx: 0 }]);
  assert.equal(out.activeMs, 10000);
});

test("a break isn't work", async () => {
  const out = await summary([{ ms: 1000, kind: "key", command: "a" }, { ms: 601000, kind: "key", command: "b" }], 602000);
  assert.deepEqual([out.ms, out.activeMs], [602000, 1000 + 30000 + 1000]);
});
