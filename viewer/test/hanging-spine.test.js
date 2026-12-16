"use strict";
// Spine levels in selectPrior (src/viewer/hanging-protocol.js), from the vectors a host's server runs too
// (src/hanging/vectors.json).
const test = require("node:test");
const assert = require("node:assert/strict");
const { spineLevels, selectPrior } = require("../src/viewer/hanging-protocol.js");
const vectors = require("../src/hanging/vectors.json");

test("the levels a study names, from its description and BodyPartExamined", () => {
  for (const { study, levels } of vectors.spineLevels) {
    assert.deepEqual([...spineLevels(study)].sort(), [...levels].sort(), JSON.stringify(study));
  }
});

for (const { name, current, related, prior } of vectors.priors) {
  test(`prior: ${name}`, () => {
    for (const rows of [related, [...related].reverse()]) {
      const row = selectPrior(current, rows);
      assert.equal(row ? row.studyInstanceUID : null, prior);
    }
  });
}
