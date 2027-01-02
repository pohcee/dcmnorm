const test = require("node:test");
const assert = require("node:assert/strict");

const hang = { layout: "1x1", panes: [{}] };
const at = (mark) => [{ at: { mark } }];
const protocol = (steps, marks = {}) => ({ type: "dcmnorm-reading-protocol", version: 1, id: "p", name: "P", marks, steps: steps.map((s) => ({ title: s.id, hang, ...s })) });

// A screen that says what was asked of it.
function stand({ facts = { time: false, prior: false }, found = {}, point = null } = {}) {
  const asked = [];
  const screen = {
    asked,
    point: null,
    facts: async () => facts,
    find: async (mark) => found[mark.structure] || null,
    middle: () => [0, 0, 0],
    hang: async (step) => void asked.push(`hang ${step.id}`),
    place: async (step, marks) => void asked.push(`place ${step.id} ${JSON.stringify(Object.fromEntries(Object.entries(marks).map(([id, m]) => [id, m && m.at])))}`),
    pointed: () => screen.given,
    keep: () => "kept",
    restore: async (kept, step) => (asked.push(`restore ${step.id}`), true),
    end: () => void asked.push("end"),
    given: point,
  };
  screen.point = (step) => void asked.push(`point ${step.id}`);
  return screen;
}
const make = async (screen) => {
  const { createPlayer } = await import("../src/reading/player.js");
  const told = [];
  return { player: createPlayer({ screen, onChange: (s) => told.push(s && s.status) }), told };
};

test("goes through the steps, leaves out what the study has nothing for and says why", async () => {
  const screen = stand({ facts: { time: true, prior: false } });
  const { player, told } = await make(screen);
  assert.equal(await player.start(protocol([{ id: "a" }, { id: "b", needs: ["prior"] }, { id: "c", needs: ["time"] }])), true);
  assert.deepEqual([player.state().step.index, player.state().step.count, player.state().status], [0, 2, "reading"]);
  assert.deepEqual(player.state().steps.map((s) => s.skipped), [null, "prior", null]);
  assert.equal(await player.next(), true);
  assert.equal(player.state().step.id, "c");
  assert.equal(await player.goTo("b"), false);
  assert.equal(await player.previous(), true);
  assert.equal(await player.previous(), false);
  assert.ok(screen.asked.includes("restore a"), "a step that was seen is as it was left");
  await player.next();
  assert.equal(await player.next(), false);
  assert.equal(player.state(), null);
  assert.equal(told.at(-1), null);
  assert.equal(screen.asked.at(-1), "end");
});

test("asks the reader for a place once, before the first step that needs it", async () => {
  const screen = stand();
  const { player } = await make(screen);
  const marks = { target: { label: "the tumor", structure: "gtv", else: "ask" }, mid: { else: "middle" } };
  await player.start(protocol([{ id: "a", panes: at("mid") }, { id: "b", panes: at("target") }, { id: "c", panes: at("target") }], marks));
  assert.equal(player.state().status, "reading");
  await player.next();
  assert.deepEqual([player.state().status, player.state().mark], ["pointing", { id: "target", label: "the tumor" }]);
  assert.equal(await player.next(), false, "nothing was pointed at");
  screen.given = [1, 2, 3];
  await player.next();
  assert.deepEqual([player.state().status, player.state().step.id], ["reading", "b"]);
  assert.match(screen.asked.at(-1), /place b .*\[1,2,3\]/);
  await player.next();
  assert.deepEqual([player.state().status, player.state().step.id], ["reading", "c"]);
});

test("a step that asks for a place itself goes on to the next one with it; an outlined structure is not asked for", async () => {
  const steps = [{ id: "find", panes: at("target"), ask: { mark: "target" } }, { id: "then", panes: at("target"), outlines: "all-times", needs: ["outlines"] }, { id: "last", report: { findings: "Moves [range], [site]" }, panes: at("target") }];
  const marks = { target: { structure: "gtv", else: "ask" } };
  const screen = stand({ point: [4, 5, 6] });
  const { player } = await make(screen);
  await player.start(protocol(steps, marks));
  assert.equal(player.state().status, "pointing");
  assert.equal(player.state().steps[1].skipped, "outlines");
  await player.next();
  assert.equal(player.state().step.id, "last");
  assert.equal(player.state().step.report.findings, "Moves [range], [site]");

  const outlined = stand({ found: { gtv: { at: [1, 1, 1], from: "structure", along: [[1, 1, 1], [1, 1, 9]], rangeMm: 8 } } });
  const { player: other } = await make(outlined);
  await other.start(protocol(steps, marks));
  assert.equal(other.state().status, "reading");
  await other.next();
  assert.equal(other.state().step.id, "then");
  await other.next();
  assert.equal(other.state().step.report.findings, "Moves 8.0 mm, [site]");
});

test("a mark that is left out takes its steps with it, and a protocol with none left does not start", async () => {
  const { player } = await make(stand());
  const marks = { liver: { structure: "liver", else: "skip" } };
  assert.equal(await player.start(protocol([{ id: "a", panes: at("liver") }], marks)), false);
  assert.equal(player.state(), null);
  await player.start(protocol([{ id: "a", panes: at("liver") }, { id: "b" }], marks));
  assert.deepEqual([player.state().step.id, player.state().steps[0].skipped], ["b", "liver"]);
});

test("waits when the reader goes elsewhere, and hangs the step anew on return", async () => {
  const screen = stand();
  const { player } = await make(screen);
  await player.start(protocol([{ id: "a" }, { id: "b" }]), { step: "b" });
  player.left();
  assert.equal(player.state().status, "paused");
  const hung = screen.asked.length;
  await player.resume();
  assert.equal(player.state().status, "reading");
  assert.deepEqual(screen.asked.slice(hung), ["hang b", 'place b {}']);
  assert.equal(await player.resume(), false);
});

test("the last press counts, whatever the one before still waits for", async () => {
  const screen = stand();
  let go;
  screen.hang = (step) => (step.id === "b" ? new Promise((done) => (go = done)) : Promise.resolve());
  const { player } = await make(screen);
  await player.start(protocol([{ id: "a" }, { id: "b" }, { id: "c" }]));
  const slow = player.next();
  await player.next();
  go();
  await slow;
  assert.equal(player.state().step.id, "c");
  assert.ok(!screen.asked.some((one) => one.startsWith("place b")));
  await assert.rejects(player.start(protocol([{ id: "a" }]), { mode: "x" }), TypeError);
  await assert.rejects(player.start(protocol([{ id: "a" }]), { step: "x" }), RangeError);
});

test("how far something moves is said of the mark that the text is about, or not at all", async () => {
  const moves = (rangeMm) => ({ at: [1, 1, 1], from: "structure", along: [[1, 1, 1]], rangeMm });
  const screen = stand({ found: { gtv: moves(8), lung: moves(30) } });
  const marks = { target: { structure: "gtv" }, lungs: { structure: "lung" } };
  const report = { impression: "moves [range]" };
  const both = [{ at: { mark: "lungs" } }, { at: { mark: "target" } }];
  const { player } = await make(screen);
  await player.start(protocol([{ id: "named", panes: at("lungs"), report: { ...report, mark: "target" } }, { id: "unclear", panes: both, report }, { id: "none", report }], marks));
  const said = async () => [player.state().step.report.impression, await player.next()][0];
  assert.deepEqual([await said(), await said(), await said()], ["moves 8.0 mm", "moves [range]", "moves [range]"]);
  const { BUILTIN } = await import("../src/reading/builtin.js");
  for (const { steps } of BUILTIN) for (const { report: own } of steps) if (own && JSON.stringify(own).includes("[range]")) assert.equal(own.mark, "target");
});
