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

// ---- Names put together at random ----

const LEVELS = {
  cervical: ["CERVICAL", "CERV", "CERVICO"],
  thoracic: ["THORACIC", "THOR", "DORSAL"],
  lumbar: ["LUMBAR", "LUMB", "SACRAL"],
};
const LETTERS = { cervical: "C", thoracic: "T", lumbar: "L" };
const TRUNCATED = ["THRC", "LUM", "LUMBA", "CERVI", "THORA", "DRSL", "SACRA"];
const SIGNS = [" ", "/", "-", " - ", "&", " & ", "+", " + ", ", ", " AND ", " TO "];
const PLAIN = [
  "W/O CONTRAST",
  "W/WO",
  "+C",
  "-C +C",
  "C+",
  "C-",
  "2 VIEWS",
  "PORTABLE",
  "L",
  "LT",
  "T2",
  "LIMITED",
  "VERTEBRAE",
];

// A small generator with a seed: the same names on every run.
function random(seed) {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
}

// -> { text, levels, unknown }: the levels put into the name, and whether a truncated word went in.
function randomName(pick) {
  const of = (list) => list[pick(list.length)];
  const levels = new Set();
  let unknown = false;
  const part = () => {
    if (pick(5) === 0) {
      unknown = true;
      return `${of(TRUNCATED)}${of(["", " SPINE"])}`;
    }
    const level = of(Object.keys(LEVELS));
    levels.add(level);
    const name =
      pick(4) === 0 ? `${LETTERS[level]}${of([" ", "-"])}SPINE` : `${of(LEVELS[level])}${of(["", " SPINE"])}`;
    return pick(3) === 0 ? `${name} ${of(PLAIN)}` : name;
  };
  let text = part();
  for (let more = pick(3); more > 0; more -= 1) text += of(SIGNS) + part();
  return { text: `MR ${text}${of(["", " SPINE"])}`, levels, unknown };
}

// What the region alone decided before spine levels: both name the spine, or one of them names no region.
const REGION = /\b(SPINE|SPINAL|LUMBAR|THORACIC|CERVICAL|SACRUM|SACRAL|COCCYX|C-?SPINE|L-?SPINE|T-?SPINE)\b/;

test("a prior is refused only between two names that are known in full and share no level", () => {
  const pick = random(20260601);
  const row = (uid, date, text) => ({
    studyInstanceUID: uid,
    studyDate: date,
    studyTime: "",
    studyDescription: text,
    modalities: ["MR"],
  });
  let refused = 0;
  for (let i = 0; i < 40000; i += 1) {
    const [current, prior] = [randomName(pick), randomName(pick)];
    const hung = selectPrior(row("1.2.9", "20260601", current.text), [row("1.2.1", "20250101", prior.text)]);
    if (hung) continue;
    refused += 1;
    const pair = `${current.text} | ${prior.text}`;
    assert.ok(REGION.test(current.text) && REGION.test(prior.text), pair);
    assert.ok(!current.unknown && !prior.unknown, `${pair}: a word that isn't known`);
    assert.ok(![...current.levels].some((level) => prior.levels.has(level)), `${pair}: a level in common`);
  }
  assert.ok(refused > 1000, `${refused} refused`);
});
