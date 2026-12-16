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
       find("byName"); dep("x", "DVThing"); DV[0]; globalThis.DV.alsoRead;
     })(globalThis.DV, globalThis.DV.$);`,
    "a.js",
  );
  assert.deepEqual(got.free.sort(), ["Missing", "globalThis", "other", "root", "window"]);
  assert.deepEqual(got.shared.sort(), ["$", "alsoRead", "read"]);
  assert.deepEqual(got.byString, [{ name: "byName", on: "DV" }, { name: "DVThing", on: "window" }]);
  assert.throws(() => scriptNames("const f = (n) => DV[n]; f(x);", "a.js"), /a\.js:1: .*not a plain string/);
});
