// FEATURES is one list, exported by every entry point a host can ask before it mounts a viewer: a worker with the
// headless modules alone has no document to load the main one in.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("each headless entry point exports the viewer's FEATURES, mpr-volumes among them", async () => {
  const { FEATURES } = await import("../src/features.js");
  const hanging = await import("../src/hanging/index.js");
  const prepare = await import("../src/prepare/index.js");
  assert.ok(FEATURES.includes("mpr-volumes"));
  assert.ok(Object.isFrozen(FEATURES));
  for (const [name, entry] of Object.entries({ hanging, prepare })) {
    assert.ok(entry.FEATURES.includes("mpr-volumes"), name);
    assert.equal(entry.FEATURES, FEATURES, name);
  }
});

test("the main entry point exports the same list", () => {
  // It needs a document to be imported: what it exports is read from its text.
  const text = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
  assert.match(text, /^import \{ FEATURES \} from "\.\/features\.js";$/m);
  assert.match(text, /^export \{ FEATURES \};$/m);
});
