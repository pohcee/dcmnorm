const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const load = () => import("../src/updates.js");
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("a version is newer by its numbers, and what is none never is", async () => {
  const { isNewer } = await load();
  for (const [a, b] of [["0.62.0", "0.61.0"], ["0.61.10", "0.61.9"], ["1.0.0", "0.99.9"], ["v0.62.0", "0.61.0"]]) {
    assert.equal(isNewer(a, b), true, `${a} > ${b}`);
    assert.equal(isNewer(b, a), false, `${b} < ${a}`);
  }
  for (const a of ["0.61.0", "0.61.0-rc1", "", null, undefined, "latest", "0.62", 62, {}, "0.62.0.1"]) assert.equal(isNewer(a, "0.61.0"), false, String(a));
});

test("options.updates has functions", async () => {
  const { problemOf } = await load();
  assert.equal(problemOf(undefined), "");
  assert.equal(problemOf({ latest: () => null }), "");
  assert.match(problemOf(false), /updates is/);
  assert.match(problemOf({ latest: "0.62.0" }), /updates.latest is a function/);
});

test("the version is the package's, here and in version.json", async () => {
  const { VERSION } = await load();
  assert.equal(VERSION, JSON.parse(read("package.json")).version);
  assert.equal(VERSION, JSON.parse(read("version.json")).version);
});
