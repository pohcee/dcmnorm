// Plays a reading protocol by itself (src/reading/autoplay.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function make(steps) {
  const { createAutoplay } = await import("../src/reading/autoplay.js");
  let at = 0;
  const waits = [];
  const swept = [];
  const state = (status = "reading") => ({ status, step: { ...steps[at], index: at, count: steps.length } });
  const player = { state: () => state(), next: async () => { at += 1; auto.changed(state()); } };
  const auto = createAutoplay({ player, sweep: async (step) => void swept.push(step.id), pause: (ms) => new Promise((done) => waits.push({ ms, done })) });
  const pass = async () => { waits.shift().done(); await tick(); };
  return { auto, waits, swept, pass, state, at: () => at };
}
const STEPS = [{ id: "a", title: "A", scroll: {} }, { id: "b", title: "B", guide: { say: "word ".repeat(40) } }];

test("the steps follow each other, a longer text stays longer, and the last one stays", async () => {
  const { auto, waits, swept, pass, at } = await make(STEPS);
  auto.start();
  assert.deepEqual(swept, ["a"]);
  const [{ ms: short }] = waits;
  await pass();
  assert.equal(at(), 1);
  assert.ok(waits[0].ms > short);
  await pass();
  assert.equal(at(), 1);
  assert.equal(auto.state(), "paused");
});

test("once it is paused, what was waited for does nothing; it goes on with the step that is shown", async () => {
  const { auto, pass, state, at } = await make(STEPS);
  auto.start();
  auto.pause();
  await pass();
  assert.equal(at(), 0);
  auto.start();
  await pass();
  assert.equal(at(), 1);
  auto.changed(state("pointing"));
  assert.equal(auto.state(), "paused");
  auto.changed(null);
  assert.equal(auto.state(), null);
  auto.pause();
  assert.equal(auto.state(), null);
});

test("a step that is being prepared ends the wait of the one before it; Play goes back to a step that was left", async () => {
  const { auto, pass, state, at } = await make(STEPS);
  auto.start();
  auto.changed(state("preparing"));
  await pass();
  assert.equal(at(), 0);

  const { createAutoplay } = await import("../src/reading/autoplay.js");
  let status = "paused";
  const now = () => ({ status, step: { id: "a", index: 0, count: 2 } });
  const other = createAutoplay({ player: { state: now, resume: async () => { for (status of ["preparing", "reading"]) other.changed(now()); } }, sweep: async () => {}, onChange: () => other.changed(now()), pause: () => new Promise(() => {}) });
  other.start();
  await tick();
  assert.equal(other.state(), "playing");
});
