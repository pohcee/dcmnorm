// The order in which a stack's and a volume's reads of the host's store are begun (src/core/storage/read-turns.js).
// Run: cd viewer && node --test test/read-turns.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

let ReadTurns;
test.before(async () => {
  ({ ReadTurns } = await import("../src/core/storage/read-turns.js"));
});

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function setUp(isAhead = () => false) {
  const turns = new ReadTurns(isAhead);
  const begun = [];
  const ask = (name, request, count, ms = 1) => Promise.all(Array.from({ length: count }, () => turns.take(request, async () => {
    begun.push(name);
    await tick(ms);
    return name;
  })));
  return { turns, begun, ask };
}

test("the most urgent request is read first, the oldest first within one priority", async () => {
  const { begun, ask } = setUp();
  const all = [ask("behind", { priority: "background" }, 60), ask("first", { priority: "interactive" }, 20), ask("second", { priority: "interactive" }, 20)];
  await Promise.all(all);
  const last = (name) => begun.lastIndexOf(name);
  assert.equal(begun[0], "first");
  assert.ok(last("first") < last("second") && last("second") < 50, begun.join());
  assert.ok(begun.slice(0, last("first")).filter((name) => name === "second").length <= 1);
  // One that is raised while it waits goes by what it is then.
  begun.length = 0;
  const raised = { priority: "background" };
  const more = [ask("other", { priority: "texture" }, 30), ask("raised", raised, 10)];
  raised.priority = "interactive";
  await Promise.all(more);
  assert.ok(last("raised") < 15, begun.join());
});

test("a request in the background goes on while a pane has more to read", async () => {
  const { begun, ask } = setUp();
  await Promise.all([ask("behind", { priority: "background" }, 12), ask("pane", { priority: "interactive" }, 300)]);
  const last = begun.lastIndexOf("behind");
  assert.ok(last < 150, `it was held until ${last}`);
  assert.ok(last > 100, `it took the pane's turns: ${last}`);
});

test("what was cancelled takes no turn, also while images hold the rest up", async (t) => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  const { begun, ask } = setUp(() => true);
  const gone = { priority: "interactive", cancelled: false };
  const cancelled = ask("gone", gone, 50);
  gone.cancelled = true;
  assert.deepEqual(new Set(await cancelled), new Set([undefined]), "answered though no time has gone by");
  const held = ask("pane", { priority: "interactive" }, 1);
  await tick(20);
  assert.deepEqual(begun, []);
  now += 300;
  await held;
  assert.deepEqual(begun, ["pane"], "once the images have held it up for long enough");
});

test("a read asked for `ahead` goes before the reads of its priority that wait, not before more urgent ones", async () => {
  const { turns, begun, ask } = setUp();
  const request = { priority: "texture" };
  const build = ask("build", request, 40);
  const urgent = ask("pane", { priority: "interactive" }, 2);
  const lookup = turns.take(request, async () => {
    begun.push("lookup");
    return "lookup";
  }, { ahead: true });
  await Promise.all([build, urgent, lookup]);
  const at = begun.indexOf("lookup");
  assert.ok(begun.lastIndexOf("pane") < at, begun.join());
  assert.ok(at < 10, `the lookup waited for ${at} reads`);
});

test("reads asked for `ahead` don't take the turn of the oldest read", async () => {
  const { turns, begun, ask } = setUp();
  const request = { priority: "texture" };
  const behind = ask("behind", { priority: "background" }, 1);
  const build = ask("build", request, 40);
  const lookup = Promise.all(Array.from({ length: 30 }, () => turns.take(request, async () => {
    begun.push("lookup");
    await tick(1);
  }, { ahead: true })));
  await Promise.all([behind, build, lookup]);
  assert.ok(begun.indexOf("behind") < 12, `the oldest read waited for ${begun.indexOf("behind")} reads`);
  assert.ok(begun.lastIndexOf("lookup") < 35, begun.join());
  assert.ok(begun.indexOf("build") < begun.lastIndexOf("lookup"), "the oldest turn still goes to the build meanwhile");
});
