"use strict";
// A host's extensions without a page (src/extensions/registry.js): what each one adds is its own, a shortcut belongs to
// one command, and one that fails in any way is switched off with all it added. What they do on the page is
// test/ui/extensions.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const registry = () => import("../src/extensions/registry.js");
const tick = () => new Promise((resolve) => setImmediate(resolve));

// A registry over `extensions`, started; viewerKeys: { key: the viewer's command }.
async function started(extensions, { viewerKeys = {}, view = {}, beforeMs, now } = {}) {
  const { createRegistry } = await registry();
  const log = { warned: [], failed: [], late: [], removed: [], changes: 0 };
  const reg = createRegistry({
    view: { state: () => ({}), open: async () => true, capture: async () => null, annotations: () => [], keyImages: () => [], ...view },
    viewerKey: (key) => viewerKeys[key] || null,
    warn: (text) => log.warned.push(text),
    onFail: (id, what, error) => log.failed.push({ id, what, error: error.message }),
    onChange: () => log.changes++,
    onRemove: (item) => log.removed.push(`${item.kind} ${item.extension}`),
    onLate: (id, what, error) => log.late.push({ id, what, error: error.message }),
    beforeMs,
    ...(now ? { now } : {}),
  });
  reg.start(extensions);
  return { reg, log };
}
const extension = (id, activate) => ({ id, activate });
const command = (more = {}) => ({ id: "go", title: "Go", run() {}, ...more });

test("everything an extension adds carries its owner, in the order asked for", async () => {
  const { reg, log } = await started([
    extension("host.a", ({ session }) => {
      session.commands.register(command({ icon: "send", shortcut: "n" }));
      session.toolbar.add({ command: "go", group: "notes", order: 2 });
      session.paneMenu.add({ command: "go" });
      session.panels.add({ id: "p", title: "P", side: "left", mount() {}, unmount() {} });
      session.badges.add({ target: "series", text: () => "1" });
      session.overlay.add({ corner: "tl", text: () => "x" });
      session.before("close", async () => true);
    }),
    extension("host.b", ({ session }) => {
      session.commands.register(command());
      session.toolbar.add({ command: "go", group: "notes", order: 1 });
    }),
  ]);
  for (const kind of ["command", "toolbar", "menu", "panel", "badge", "overlay", "before"])
    assert.equal(reg.list(kind)[0].extension, kind === "toolbar" ? "host.b" : "host.a", kind);
  assert.deepEqual(reg.list("command").map((c) => c.key), ["host.a/go", "host.b/go"]);
  assert.equal(reg.list("toolbar")[1].command, reg.list("command")[0]);
  assert.deepEqual([...reg.keys.keys()], ["N"]);
  assert.deepEqual(log.warned, []);
  assert.deepEqual(log.failed, []);
});

test("ctx.session has what the contract names and nothing else, and can't be changed", async () => {
  let ctx;
  await started([extension("host.a", (given) => (ctx = given))]);
  assert.deepEqual(Object.keys(ctx).sort(), ["session", "signal"]);
  const names = ["annotations", "badges", "before", "commands", "images", "keyImages", "objects", "on", "overlay", "paneMenu", "panels", "parametricMaps", "segmentations", "toolbar", "tools", "view"];
  assert.deepEqual(Object.keys(ctx.session).sort(), names);
  assert.deepEqual(Object.keys(ctx.session.view).sort(), ["capture", "open", "state"]);
  for (const part of [ctx, ctx.session, ...Object.values(ctx.session)]) assert.ok(Object.isFrozen(part));
});

test("view.state() is asked of the pane that is named", async () => {
  let session;
  const asked = [];
  const view = { state: (pane) => (asked.push(pane), { pane }) };
  await started([extension("host.a", (ctx) => ({ session } = ctx) && undefined)], { view });
  const place = { pane: 1, sop: "1.2" };
  for (const pane of [undefined, 1, place]) session.view.state(pane);
  assert.deepEqual(asked, [null, 1, place]);
  assert.notEqual(asked[2], place);
});

test("what an extension is told is a copy: changing it changes nothing here", async () => {
  const held = { state: { study: "1", window: { center: 1, width: 2 } }, list: [{ id: "m" }] };
  let session;
  const view = { state: () => held.state, annotations: () => held.list, keyImages: () => held.list };
  await started([extension("host.a", (ctx) => ({ session } = ctx) && undefined)], { view });
  session.view.state().window.center = 9;
  session.annotations.list()[0].id = "other";
  session.keyImages.list().length = 0;
  assert.deepEqual(held, { state: { study: "1", window: { center: 1, width: 2 } }, list: [{ id: "m" }] });
});

test("a shortcut that clashes is refused, with both named; the command stays", async () => {
  const { reg, log } = await started(
    [
      extension("host.a", ({ session }) => {
        session.commands.register(command({ id: "one", shortcut: "Ctrl+J" }));
        session.commands.register(command({ id: "two", shortcut: "ctrl+j" }));
        session.commands.register(command({ id: "three", shortcut: "K" }));
        session.commands.register(command({ id: "four", shortcut: "nokey" }));
      }),
      extension("host.b", ({ session }) => session.commands.register(command({ shortcut: "Ctrl+J" }))),
    ],
    { viewerKeys: { K: "key-image" } },
  );
  assert.deepEqual([...reg.keys].map(([key, c]) => [key, c.key]), [["Ctrl+J", "host.a/one"]]);
  assert.equal(reg.list("command").length, 5);
  assert.deepEqual(log.failed, []);
  assert.equal(log.warned.length, 4);
  const said = (text, ...names) => names.forEach((name) => assert.ok(text.includes(name), `${name} in: ${text}`));
  said(log.warned[0], "Ctrl+J", "host.a/one", "host.a/two");
  said(log.warned[1], "K", "key-image", "host.a/three");
  said(log.warned[2], "nokey", "host.a/four");
  said(log.warned[3], "Ctrl+J", "host.a/one", "host.b/go");
});

test("a key the viewer's config takes later is the config's, and comes back when it is free", async () => {
  const viewerKeys = {};
  const { reg, log } = await started(
    [extension("host.a", ({ session }) => session.commands.register(command({ shortcut: "N" })))],
    { viewerKeys },
  );
  assert.equal(reg.keys.size, 1);
  viewerKeys.N = "tool-zoom";
  reg.rebind();
  reg.rebind();
  assert.equal(reg.keys.size, 0);
  assert.equal(log.warned.length, 1);
  assert.match(log.warned[0], /host\.a\/go.*N .*tool-zoom/);
  delete viewerKeys.N;
  reg.rebind();
  assert.equal(reg.keys.get("N").key, "host.a/go");
});

test("one that throws in activate is switched off with all it had added; the others go on", async () => {
  let signal;
  const { reg, log } = await started([
    extension("host.bad", ({ session, signal: s }) => {
      signal = s;
      session.commands.register(command({ shortcut: "N" }));
      session.panels.add({ id: "p", title: "P", side: "top", mount() {}, unmount() {} });
      throw new Error("no");
    }),
    extension("host.good", ({ session }) => session.commands.register(command({ shortcut: "N" }))),
  ]);
  assert.deepEqual(log.failed, [{ id: "host.bad", what: "activate", error: "no" }]);
  assert.deepEqual(log.removed, ["command host.bad", "panel host.bad"]);
  assert.deepEqual(reg.list("command").map((c) => c.extension), ["host.good"]);
  assert.equal(reg.keys.get("N").extension, "host.good");
  assert.equal(signal.aborted, true);
});

test("every way to fail counts: a throw, a rejection, a rejection much later, a text that is none", async () => {
  const ways = {
    "a command throws": [(s) => s.commands.register(command({ run() { throw new Error("x"); } })), (r) => r.run(r.list("command")[0])],
    "a command rejects": [(s) => s.commands.register(command({ run: async () => { await tick(); throw new Error("x"); } })), (r) => r.run(r.list("command")[0])],
    "when throws": [(s) => s.commands.register(command({ when() { throw new Error("x"); } })), (r) => assert.equal(r.enabled(r.list("command")[0]), false)],
    "a badge throws": [(s) => s.badges.add({ target: "series", text() { throw new Error("x"); } }), (r) => assert.equal(r.text(r.list("badge")[0], {}), "")],
    "a badge gives a number": [(s) => s.badges.add({ target: "series", text: () => 5 }), (r) => assert.equal(r.text(r.list("badge")[0], {}), "")],
    "an overlay rejects": [(s) => s.overlay.add({ corner: "tl", text: async () => { throw new Error("x"); } }), (r) => assert.equal(r.text(r.list("overlay")[0], {}), "")],
    "a thenable throws": [(s) => s.commands.register(command({ run: () => ({ then() { throw new Error("x"); } }) })), (r) => r.run(r.list("command")[0])],
    "nothing to throw": [(s) => s.commands.register(command({ run() { throw undefined; } })), (r) => r.run(r.list("command")[0])],
  };
  for (const [name, [add, use]] of Object.entries(ways)) {
    const { createRegistry } = await registry();
    const failed = [];
    const reg = createRegistry({ view: {}, warn() {}, onFail: (id, what) => failed.push(`${id}: ${what}`) });
    reg.start([extension("host.a", ({ session }) => add(session))]);
    use(reg);
    await tick();
    await tick();
    assert.equal(failed.length, 1, name);
    for (const kind of ["command", "badge", "overlay"]) assert.equal(reg.list(kind).length, 0, name);
  }
});

test("an activate that rejects is switched off as one that throws", async () => {
  const { reg, log } = await started([
    extension("host.a", async ({ session }) => {
      session.commands.register(command());
      await tick();
      throw new Error("late");
    }),
  ]);
  assert.equal(reg.list("command").length, 1);
  await tick();
  await tick();
  assert.deepEqual(log.failed, [{ id: "host.a", what: "activate", error: "late" }]);
  assert.equal(reg.list("command").length, 0);
});

test("switched off in the middle of something, an extension adds and learns nothing more", async () => {
  let session;
  let opened = 0;
  let answer;
  const view = {
    state: () => ({ study: "1" }),
    open: async () => ++opened > 0,
    capture: () => new Promise((resolve) => (answer = resolve)),
    annotations: () => [{ id: "m" }],
    keyImages: () => [{ sop: "1" }],
  };
  const { reg, log } = await started(
    [
      extension("host.a", (ctx) => {
        session = ctx.session;
        session.commands.register(command({ run() { throw new Error("x"); } }));
      }),
    ],
    { view },
  );
  const capture = session.view.capture(0);
  reg.run(reg.list("command")[0]);
  answer("a picture");
  assert.equal(await capture, null);
  session.commands.register(command({ id: "again" }));
  session.panels.add({ id: "p", title: "P", side: "left", mount() {}, unmount() {} });
  session.before("close", () => false);
  assert.equal(reg.list("command").length + reg.list("panel").length, 0);
  assert.equal(reg.asks("close"), false);
  assert.equal(session.view.state(), null);
  assert.equal(await session.view.open({ series: "1" }), false);
  assert.equal(opened, 0);
  assert.deepEqual(session.annotations.list(), []);
  assert.deepEqual(session.keyImages.list(), []);
  assert.equal(log.failed.length, 1);
});

test("its functions are called on what it gave, and see nothing of the viewer's", async () => {
  const seen = [];
  const see = (self) => void seen.push(self.mine);
  const { reg } = await started([
    extension("host.a", ({ session }) => {
      session.commands.register({ ...command(), mine: 1, when() { see(this); return true; }, run() { see(this); } });
      session.badges.add({ target: "pane", mine: 2, text(ref) { see(this); ref.study = "other"; return "x"; } });
    }),
  ]);
  reg.run(reg.list("command")[0]);
  const ref = { study: "1" };
  assert.equal(reg.text(reg.list("badge")[0], ref), "x");
  assert.deepEqual([seen, ref], [[1, 1, 2], { study: "1" }]);
});

test("a command runs only while `when` says so", async () => {
  let on = false;
  let runs = 0;
  const { reg } = await started([
    extension("host.a", ({ session }) => session.commands.register(command({ when: () => on, run: () => void runs++ }))),
  ]);
  const [go] = reg.list("command");
  reg.run(go);
  assert.deepEqual([reg.enabled(go), runs], [false, 0]);
  on = true;
  reg.run(go);
  assert.deepEqual([reg.enabled(go), runs], [true, 1]);
});

test("a mistake in what is added is the extension's error, with its name", async () => {
  const mistakes = {
    "no run": (s) => s.commands.register({ id: "go", title: "Go" }),
    "no title": (s) => s.commands.register({ id: "go", run() {} }),
    "the same id twice": (s) => [1, 2].forEach(() => s.commands.register(command())),
    "a command it has not": (s) => s.toolbar.add({ command: "nope", group: "a" }),
    "another corner": (s) => s.overlay.add({ corner: "middle", text: () => "" }),
    "another side": (s) => s.panels.add({ id: "p", title: "P", side: "bottom", mount() {}, unmount() {} }),
    "a panel without unmount": (s) => s.panels.add({ id: "p", title: "P", side: "left", mount() {} }),
    "another target": (s) => s.badges.add({ target: "image", text: () => "" }),
    "another moment": (s) => s.before("save", () => true),
    "markup for an icon": (s) => s.commands.register(command({ icon: '"><b>' })),
  };
  for (const [name, add] of Object.entries(mistakes)) {
    const { reg, log } = await started([extension("host.a", ({ session }) => add(session))]);
    assert.equal(log.failed.length, 1, name);
    assert.equal(reg.list("command").length, 0, name);
  }
});

test("what is no extension, or has another's id, is named and left out", async () => {
  const thrower = { get id() { throw new Error("boom"); } };
  const { reg, log } = await started([
    null, { id: "", activate() {} }, { id: "host.x" }, thrower,
    extension("host.a", ({ session }) => session.commands.register(command())),
    extension("host.a", ({ session }) => session.commands.register(command({ id: "other" }))),
  ]);
  assert.equal(log.warned.length, 5);
  assert.match(log.warned[4], /host\.a/);
  assert.deepEqual(reg.list("command").map((c) => c.key), ["host.a/go"]);
  assert.equal((await started({ id: "host.a" })).log.warned.length, 1);
  assert.equal((await started(undefined)).log.warned.length, 0);
});

test("before: false or a reason is an objection, with whose it is; anything else lets it go on", async () => {
  const says = (id, answer, kind = "close") => extension(id, ({ session }) => session.before(kind, answer));
  const { reg, log } = await started([
    says("a", async () => "Notes are not sent"), says("b", () => false), says("c", async () => true), says("d", () => {}),
    says("e", () => "the other moment", "change-study"),
  ]);
  assert.equal(reg.asks("close"), true);
  assert.deepEqual(await reg.ask("close"), [{ extension: "a", reason: "Notes are not sent" }, { extension: "b", reason: "" }]);
  assert.deepEqual(await reg.ask("change-study"), [{ extension: "e", reason: "the other moment" }]);
  assert.deepEqual(log.failed, []);
});

test("before: one that throws, rejects or never answers is switched off and holds nothing up", async () => {
  const says = (id, answer) => extension(id, ({ session }) => session.before("close", answer));
  const { reg, log } = await started(
    [
      says("throws", () => { throw new Error("x"); }), says("rejects", async () => { throw new Error("x"); }),
      says("silent", () => new Promise(() => {})), says("fine", () => "a reason"),
    ],
    { beforeMs: 20 },
  );
  assert.deepEqual(await reg.ask("close"), [{ extension: "fine", reason: "a reason" }]);
  assert.deepEqual(log.failed.map((f) => f.id).sort(), ["rejects", "silent", "throws"]);
  assert.match(log.failed.find((f) => f.id === "silent").error, /no answer/);
});

test("before: switched off or closed while its answer is awaited, it objects to nothing", async () => {
  const { reg } = await started(
    [
      extension("host.a", ({ session }) => {
        session.before("close", () => new Promise(() => {}));
        session.commands.register(command({ run() { throw new Error("x"); } }));
      }),
    ],
    { beforeMs: 60000 },
  );
  const asked = reg.ask("close");
  reg.run(reg.list("command")[0]);
  assert.deepEqual(await asked, []);
});

test("close: all of it is gone, the signals end, and a failure afterwards is nobody's", async () => {
  let signal;
  let reject;
  let session;
  const { reg, log } = await started([
    extension("host.a", (ctx) => {
      ({ signal, session } = ctx);
      session.commands.register(command({ shortcut: "N", run: () => new Promise((_, no) => (reject = no)) }));
      session.panels.add({ id: "p", title: "P", side: "right", mount() {}, unmount() {} });
    }),
  ]);
  reg.run(reg.list("command")[0]);
  reg.close();
  reg.close();
  assert.equal(signal.aborted, true);
  assert.deepEqual(log.removed, ["command host.a", "panel host.a"]);
  assert.deepEqual([reg.list("command").length, reg.list("panel").length, reg.keys.size], [0, 0, 0]);
  reject(new Error("late"));
  await tick();
  session.commands.register(command());
  assert.equal(reg.list("command").length, 0);
  assert.deepEqual(log.failed, []);
});

test("closed by the first one's activate, the others aren't started, and a late handle adds nothing", async () => {
  const { createRegistry } = await registry();
  const ran = [];
  let late;
  const reg = createRegistry({ view: { state: () => ({ study: "the next patient's" }) } });
  reg.start([
    extension("host.a", ({ session }) => {
      late = session;
      reg.close();
    }),
    extension("host.b", () => ran.push("b")),
  ]);
  assert.deepEqual(ran, []);
  late.overlay.add({ corner: "tl", text: () => "x" });
  assert.deepEqual(reg.list("overlay"), []);
  assert.equal(late.view.state(), null);
});

test("anything can be thrown, also what can't be made text", async () => {
  const bare = Object.create(null);
  const nasty = Object.defineProperty(new Error("x"), "message", { get: () => { throw new Error("no"); } });
  const { reg, log } = await started([
    extension("host.a", () => { throw bare; }),
    extension("host.b", () => Promise.reject(bare)),
    extension("host.c", () => { throw nasty; }),
    extension("host.d", () => { throw Symbol("s"); }),
    extension("host.good", ({ session }) => session.commands.register(command())),
  ]);
  await tick();
  assert.deepEqual(log.failed.map((f) => f.id).sort(), ["host.a", "host.b", "host.c", "host.d"]);
  for (const { error } of log.failed) assert.equal(typeof error, "string");
  assert.equal(reg.list("command").length, 1);
});

test("a text or a when over its time three times running is switched off; once, or twice and then in time, isn't", async () => {
  let clock = 0;
  let takes = 0;
  const { reg, log } = await started(
    [
      extension("host.a", ({ session }) => session.overlay.add({ corner: "tl", text: () => ((clock += takes), "x") })),
      extension("host.b", ({ session }) => session.commands.register(command({ when: () => ((clock += takes), true) }))),
    ],
    { now: () => clock },
  );
  const [line] = reg.list("overlay");
  const [go] = reg.list("command");
  const ask = (ms) => {
    takes = ms;
    return [reg.text(line, {}), reg.enabled(go)];
  };
  for (const ms of [900, 10, 60, 51, 50, 60, 60]) assert.deepEqual(ask(ms), ["x", true]);
  assert.deepEqual(log.failed, []);
  assert.deepEqual(ask(60), ["", false]);
  assert.deepEqual(log.failed.map((f) => f.id), ["host.a", "host.b"]);
  assert.match(log.failed[0].error, /60 ms.*50 ms.*3 times/);
});

test("the time is an extension's for a whole pass: a slow answer between quick ones counts, and so do several together", async () => {
  let clock = 0;
  const texts = (takes) => ({ session }) =>
    takes.forEach((ms) => session.overlay.add({ corner: "tl", text: ({ pane }) => ((clock += pane === 1 ? ms : 1), "x") }));
  const { reg, log } = await started(
    [extension("host.one", texts([400, 0])), extension("host.sum", texts([20, 20, 20])), extension("host.good", texts([20, 20]))],
    { now: () => clock },
  );
  const page = {};
  const pass = (which, ...panes) =>
    reg.pass(which, () => panes.forEach((n) => reg.list("overlay").forEach((item) => reg.text(item, { pane: n }))));
  const quick = {};
  for (let i = 0; i < 2; i++) {
    pass(page, 0, 1, 2);
    pass(quick, 0); // the other pane is scrolled in between
  }
  assert.deepEqual(log.failed, []);
  pass(page, 0, 1, 2);
  assert.deepEqual(log.failed.map((f) => f.id), ["host.one", "host.sum"]);
  assert.match(log.failed[0].error, /^too slow: 404 ms.*50 ms.*3 times/);
  assert.equal(log.failed[0].what, 'overlay "tl"');
  for (let i = 0; i < 5; i++) pass(page, 0, 1, 2);
  assert.equal(log.failed.length, 2);
});

test("one slow pass, or two and then one in time, is no reason; many slow answers in one pass are, at once", async () => {
  let clock = 0;
  let takes = 0;
  const text = () => ((clock += takes), "x");
  const { reg, log } = await started([extension("host.a", ({ session }) => session.badges.add({ target: "series", text }))], {
    now: () => clock,
  });
  const page = {};
  const pass = (...list) =>
    reg.pass(page, () =>
      list.forEach((ms) => {
        takes = ms;
        reg.list("badge").forEach((item) => reg.text(item, {}));
      }),
    );
  pass(900, ...Array(60).fill(3)); // a cold start
  pass(60);
  pass(1, 1);
  pass(60, 60);
  pass(900);
  pass(50);
  assert.deepEqual(log.failed, []);
  pass(150, 150, 150, 150);
  assert.equal(log.failed.length, 1);
  assert.equal(clock, 900 + 180 + 60 + 2 + 120 + 900 + 50 + 450);
});

test("many slow answers in an extension's first pass of a kind are a starved computer's, in the next one its own", async () => {
  let clock = 0;
  const text = () => ((clock += 150), "x");
  let late;
  const { reg, log } = await started(
    [
      extension("host.a", ({ session }) => session.badges.add({ target: "series", text })),
      extension("host.late", ({ session }) => (late = session)),
    ],
    { now: () => clock },
  );
  const pass = (which) =>
    reg.pass(which, () => {
      for (let i = 0; i < 10; i++) reg.list("badge").forEach((item) => reg.text(item, {}));
    });
  const [page, pane] = [{}, {}];
  pass(page);
  pass(pane);
  assert.deepEqual(log.failed, []);
  late.badges.add({ target: "series", text });
  pass(page);
  assert.deepEqual(log.failed.map((f) => f.id), ["host.a"]);
  pass(page);
  assert.deepEqual(log.failed.map((f) => f.id), ["host.a", "host.late"]);
});

test("the lists are copied once in a pass, for each extension its own", async () => {
  const asked = { annotations: 0, keyImages: 0 };
  const list = (name) => () => (asked[name]++, [{ id: `${name} ${asked[name]}` }]);
  const got = { a: [], b: [] };
  const reads = (name) => ({ session }) =>
    session.badges.add({
      target: "series",
      text: () => {
        const lists = [session.annotations.list(), session.keyImages.list()];
        got[name].push(lists);
        if (name === "a") lists.forEach((one) => one.push("a's own"));
        return "x";
      },
    });
  const { reg } = await started([extension("host.a", reads("a")), extension("host.b", reads("b"))], {
    view: { annotations: list("annotations"), keyImages: list("keyImages") },
  });
  const ask = () => reg.list("badge").forEach((item) => reg.text(item, {}));
  const page = {};
  reg.pass(page, () => [1, 2, 3].forEach(ask));
  assert.deepEqual(asked, { annotations: 2, keyImages: 2 });
  for (const name of ["a", "b"]) for (const i of [0, 1]) assert.equal(got[name][2][i], got[name][0][i]);
  assert.deepEqual(got.b[2], [[{ id: "annotations 2" }], [{ id: "keyImages 2" }]]);
  reg.pass(page, ask);
  assert.deepEqual(got.a[3], [[{ id: "annotations 3" }, "a's own"], [{ id: "keyImages 3" }, "a's own"]]);
});

test("what fails after its extension is off is named too, but not what the signal ended", async () => {
  const ends = [];
  const run = () => new Promise((resolve, reject) => ends.push(reject));
  const { reg, log } = await started([extension("host.a", ({ session }) => session.commands.register(command({ run })))]);
  const [go] = reg.list("command");
  reg.run(go);
  reg.run(go);
  reg.close();
  ends[0](new Error("NOT STORED"));
  ends[1](new DOMException("over", "AbortError"));
  await tick();
  assert.deepEqual(log.failed, []);
  assert.deepEqual(log.late, [{ id: "host.a", what: 'command "go"', error: "NOT STORED" }]);
});

test("the browser's copy, cut, paste and select all are no extension's", async () => {
  const keys = ["Ctrl+C", "meta+v", "Ctrl+Shift+V", "Ctrl+X", "Meta+A", "Ctrl+B"];
  const { reg, log } = await started([
    extension("host.a", ({ session }) => keys.forEach((shortcut, i) => session.commands.register(command({ id: `c${i}`, shortcut })))),
  ]);
  assert.deepEqual([...reg.keys.keys()], ["Ctrl+B"]);
  assert.equal(log.warned.length, 5);
  assert.match(log.warned[0], /host\.a\/c0.*Ctrl\+C.*browser's "copy"/);
});

test("view.open is told when the one who asked is gone", async () => {
  let signal;
  const view = { open: (reference, given) => ((signal = given), new Promise(() => {})) };
  const { reg } = await started([extension("host.a", ({ session }) => void session.view.open({ sop: "1" }))], { view });
  assert.equal(signal.aborted, false);
  reg.close();
  assert.equal(signal.aborted, true);
});

test("view.open tells what of a saved view it couldn't restore, to the one who asked, while it is on", async () => {
  let ctx;
  const told = [];
  const view = {
    open: async (reference, signal, onMissing) => {
      onMissing(["zoom"]);
      return true;
    },
  };
  const { reg, log } = await started([extension("host.a", (given) => void (ctx = given))], { view });
  const { open } = ctx.session.view;
  assert.equal(await open({}, { onMissing: (parts) => told.push(parts) }), true);
  assert.deepEqual(told, [["zoom"]]);
  assert.equal(await open({}), true);
  assert.throws(() => open({}, { onMissing: "zoom" }), /onMissing/);
  await open({}, { onMissing: () => { throw new Error("no"); } }); // prettier-ignore
  assert.deepEqual(log.failed.map(({ id, error }) => [id, error]), [["host.a", "no"]]);
  assert.deepEqual(reg.list("listener"), []);
});

test("who listens is told, until they end it, their extension is off, or the study is left", async () => {
  const told = [];
  const heard = [];
  const sessions = {};
  const keep = (id) => extension(id, ({ session }) => void (sessions[id] = session));
  const { createRegistry } = await registry();
  const reg = createRegistry({ view: {}, onHear: (event) => heard.push(event) });
  reg.start([keep("a"), keep("b")]);
  assert.equal(reg.hears("view-changed"), false);
  const say = (text) => () => told.push(text);
  const off = sessions.a.on("view-changed", say("a"));
  sessions.b.on("view-changed", say("b"));
  sessions.b.on("annotations-changed", say("b's"));
  assert.deepEqual(heard, ["view-changed", "view-changed", "annotations-changed"]);
  reg.tell("view-changed");
  reg.tell("key-images-changed");
  assert.deepEqual(told.splice(0), ["a", "b"]);
  off();
  off();
  reg.tell("view-changed");
  assert.deepEqual(told.splice(0), ["b"]);
  reg.deafen();
  assert.equal(reg.hears("view-changed") || reg.hears("annotations-changed"), false);
  const again = sessions.b.on("view-changed", say("again"));
  reg.tell("view-changed");
  assert.deepEqual(told.splice(0), ["again"]);
  reg.close();
  reg.tell("view-changed");
  again();
  assert.equal(typeof sessions.b.on("view-changed", say("late")), "function");
  assert.equal(reg.hears("view-changed"), false);
  assert.deepEqual(told, []);
});

test("that a study is open is told with which one, also in the next study, until it is ended", async () => {
  const told = [];
  let session;
  const { createRegistry } = await registry();
  const reg = createRegistry({ view: {} });
  reg.start([extension("a", (ctx) => void (session = ctx.session))]);
  const off = session.on("study-opened", (detail) => {
    told.push({ ...detail });
    detail.studyUid = "changed";
  });
  session.on("study-opened", (detail) => told.push(detail));
  session.on("view-changed", (...given) => told.push(given));
  reg.tell("study-opened", { studyUid: "1.2" });
  assert.deepEqual(told.splice(0), [{ studyUid: "1.2" }, { studyUid: "1.2" }], "each has its own");
  reg.deafen();
  assert.deepEqual([reg.hears("study-opened"), reg.hears("view-changed")], [true, false]);
  off();
  reg.tell("study-opened", { studyUid: "1.3" });
  assert.deepEqual(told, [{ studyUid: "1.3" }]);
  reg.close();
  assert.equal(reg.hears("study-opened"), false);
});

test("a listener is told nothing but that it happened; one that ends another's, or its own, is taken at its word", async () => {
  const told = [];
  let off;
  const { reg } = await started([
    extension("a", ({ session }) => {
      const own = session.on("view-changed", (...given) => {
        told.push(["once", given]);
        own();
        off();
      });
      off = session.on("view-changed", () => told.push("ended"));
      session.on("view-changed", () => told.push("last"));
    }),
  ]);
  reg.tell("view-changed");
  reg.tell("view-changed");
  assert.deepEqual(told, [["once", []], "last", "last"]);
});

test("a listener that throws or rejects switches its own extension off; the others are told", async () => {
  const told = [];
  const bad = (id, listener) => extension(id, ({ session }) => void session.on("view-changed", listener));
  const { reg, log } = await started([
    bad("throws", () => { throw new Error("one"); }), // prettier-ignore
    bad("rejects", async () => { throw new Error("two"); }), // prettier-ignore
    bad("good", () => told.push("good")),
  ]);
  reg.tell("view-changed");
  await tick();
  reg.tell("view-changed");
  assert.deepEqual(told, ["good", "good"]);
  assert.deepEqual(log.failed.map(({ id, what }) => [id, what]), ["throws", "rejects"].map((id) => [id, 'on "view-changed"']));
});

test("an event that isn't one, or no function, is the extension's error", async () => {
  const { log } = await started([
    extension("a", ({ session }) => void session.on("zoomed", () => {})),
    extension("b", ({ session }) => void session.on("view-changed")),
  ]);
  assert.deepEqual(log.failed.map(({ id }) => id), ["a", "b"]);
  assert.match(log.failed[0].error, /annotations-changed.*key-images-changed.*view-changed/);
});
