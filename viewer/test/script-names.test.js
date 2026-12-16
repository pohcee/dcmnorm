const test = require("node:test");
const assert = require("node:assert/strict");
const { scriptNames } = require("./script-names.js");

test("scriptNames: what a script takes from outside itself", () => {
  const got = scriptNames(
    `(function (DV, $) {
       const find = (name) => (typeof DV[name] === "function" ? DV[name] : null);
       function dep(key, global) { return root[global]; }
       const local = 1;
       class C { m(win = window) { $(win); local; DV.set = 1; return DV.read.deep(typeof Missing, (a) => a + other); } }
       find("byName"); dep("x", "DVThing"); globalThis.DV.alsoRead;
     })(globalThis.DV, globalThis.DV.$);`,
    "a.js",
  );
  assert.deepEqual(got.free.sort(), ["Missing", "globalThis", "other", "root", "window"]);
  assert.deepEqual(got.shared.sort(), ["$", "alsoRead", "read"]);
  assert.deepEqual(got.byString, [{ name: "byName", on: "DV" }, { name: "DVThing", on: "window" }]);
  assert.throws(() => scriptNames("const f = (n) => DV[n]; f(x);", "a.js"), /a\.js:1: .*not a plain string/);
});

test("scriptNames: DV read by text, by destructuring, and the DV* names of the window", () => {
  const got = scriptNames(
    `(function (DV) {
       const NAME = "byConst";
       DV["byText"]; DV[NAME]; DV[\`byTemplate\`];
       ["mapped", "too"].map((n) => DV[n]());
       for (const n of ["looped"]) DV[n];
       const { taken, renamed: mine = 1 } = DV;
       ({ assigned: window.x } = globalThis.DV);
       window.DVNope.x(); root.DVMaybe && 1; window.DVSet = 1; root.querySelector("x");
     })(globalThis.DV);`,
    "a.js",
  );
  assert.deepEqual(got.shared.sort(), ["assigned", "renamed", "taken"]);
  const names = (on) => got.byString.filter((b) => b.on === on).map((b) => b.name).sort();
  assert.deepEqual(names("DV"), ["byConst", "byTemplate", "byText", "looped", "mapped", "too"]);
  assert.deepEqual(names("window"), ["DVMaybe", "DVNope"]);
});

test("scriptNames: a name of DV that can't be read from the source is an error", () => {
  for (const code of [
    "DV[a + b];", "let n = 'x'; n = y; DV[n];", "list.map((n) => DV[n]);", "const { ...all } = DV;", "const { [n]: x } = DV;",
    "const other = DV;",
  ]) {
    assert.throws(() => scriptNames(code, "a.js"), /a\.js:1: /, code);
  }
});
