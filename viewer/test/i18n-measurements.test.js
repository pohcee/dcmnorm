// A measurement's label in another language: what is drawn, listed and spoken is translated, what is saved is not.
const test = require("node:test");
const assert = require("node:assert/strict");
const i18n = require("../src/viewer/i18n.js");
const M = require("../src/viewer/measurements.js");
const HP = require("../src/viewer/hanging-protocol.js");

const UNCALIBRATED = { calibrated: false, colMm: 1, rowMm: 1, source: "none" };
const record = (more) => ({ type: "length", points: [[0, 0], [30, 40]], cal: UNCALIBRATED, ...more });

test.afterEach(() => i18n.use("en"));

test("in another language the label is translated, and the saved line stays English", () => {
  i18n.use("xx", {
    Length: "Largo",
    Arrow: "Flecha",
    "{value} (uncalibrated)": "{value} (sin calibrar)",
    "Arrow: {text}": "Flecha: {text}",
  });
  const d = M.describe(record());
  assert.equal(d.short, "50.0 px (uncalibrated)");
  assert.equal(d.shown, "50.0 px (sin calibrar)");
  assert.deepEqual(d.lines, ["50.0 px (sin calibrar)"]);
  assert.equal(d.aria, "Largo 50.0 px (sin calibrar)");
  assert.equal(M.TOOLS.length.label, "Largo");
  const arrow = M.describe({ type: "arrow", text: "here", points: [[0, 0], [1, 1]] });
  assert.equal(arrow.short, "Arrow: here");
  assert.equal(arrow.shown, "Flecha: here");
});

test("in English shown is short", () => {
  const d = M.describe(record({ type: "cobb", points: [[0, 0], [10, 0], [0, 5], [10, 8]] }));
  assert.equal(d.shown, d.short);
  assert.match(d.short, /^Cobb \d/);
  assert.equal(M.TOOLS.cobb.label, "Cobb angle");
});

test("a built-in protocol is named in the language, its own name and id stay", () => {
  const compare = HP.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:compare");
  i18n.use("xx", { "Compare to prior": "Comparar con previo" });
  assert.equal(HP.protocolLabel(compare), "Comparar con previo");
  assert.equal(compare.name, "Compare to prior");
  assert.equal(HP.protocolLabel({ id: "local-1", scope: "personal", name: "Compare to prior" }), "Compare to prior");
  assert.equal(HP.protocolLabel(HP.BUILTIN_PROTOCOLS.find((p) => p.id === "builtin:ct")), "CT / PET");
});
