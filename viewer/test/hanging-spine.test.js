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

// ---- Names of one level, as they stand on worklists ----

const study = (uid, date, text, modality = "MR") => ({
  studyInstanceUID: uid,
  studyDate: date,
  studyTime: "",
  studyDescription: text,
  modalities: [modality],
});
const hangs = (current, prior, modality) =>
  selectPrior(study("1.2.9", "20260601", current, modality), [study("1.2.1", "20250101", prior, modality)]) !== null;

test("a name of one spine level refuses the other levels, and only them, as current study and as prior", () => {
  assert.ok(vectors.spineNames.length >= 150);
  const wrong = [];
  for (const { level, modality, description } of vectors.spineNames) {
    for (const other of ["cervical", "thoracic", "lumbar"]) {
      const plain = `${other.toUpperCase()} SPINE`;
      if (hangs(description, plain, modality) !== (other === level)) wrong.push(`${description} <- ${plain}`);
      if (hangs(plain, description, modality) !== (other === level)) wrong.push(`${plain} <- ${description}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// ---- Names put together at random ----

const LEVELS = ["cervical", "thoracic", "lumbar"];
const FULL = { cervical: ["CERVICAL"], thoracic: ["THORACIC", "DORSAL"], lumbar: ["LUMBAR", "SACRAL"] };
const SHORT = { cervical: ["CERV", "CERVICO"], thoracic: ["THOR", "DORSO"], lumbar: ["LUMB", "LUMBO"] };
const LETTERS = { cervical: ["C"], thoracic: ["T", "D"], lumbar: ["L"] };
const VERTEBRAE = {
  cervical: ["C5-C6", "C2", "C5/6"],
  thoracic: ["T10", "T4-T8", "D8"],
  lumbar: ["L5-S1", "L4-5", "L2"],
};
const SIGNS = [" ", "/", "-", " - ", "&", " & ", "+", " + ", ", ", " AND ", " TO "];
const ADDED = [
  ...["W/O CONTRAST", "W/WO", "+C", "-C +C", "C+", "C-", "(C+)", "W/C", "2 VIEWS", "PORTABLE", "L", "LT", "T2", "3 D"],
  ...["LIMITED", "VERTEBRAE", "NONCON", "POSTOPERATIVE", "METS"],
];

// A small generator with a seed: the same names on every run.
function random(seed) {
  let state = seed;
  return (n) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) % n;
  };
}

// A level's name cut short, without some of its vowels, or with one typing error.
function mangle(name, pick) {
  const at = pick(name.length);
  const letter = String.fromCharCode(65 + pick(26));
  switch (pick(3)) {
    case 0:
      return name.slice(0, 3 + pick(name.length - 3));
    case 1: {
      const vowels = [...name.matchAll(/[AEIOU]/g)].map((match) => match.index);
      const kept = pick(2) ? vowels[pick(vowels.length)] : -1;
      return [...name].filter((c, i) => !vowels.includes(i) || i === kept).join("");
    }
    default:
      return [
        () => name.slice(0, at) + name.slice(at + 1),
        () => name.slice(0, at) + letter + name.slice(at),
        () => name.slice(0, at) + letter + name.slice(at + 1),
        () => name.slice(0, at) + (name[at + 1] || "") + name[at] + name.slice(at + 2),
      ][pick(4)]();
  }
}

// -> { text, levels, mangled }: the levels a person reads in the name, and those of them whose name was mangled.
function randomName(pick, mangling) {
  const of = (list) => list[pick(list.length)];
  const levels = [];
  const mangled = [];
  const part = () => {
    const level = of(LEVELS);
    levels.push(level);
    if (pick(6) === 0) {
      // "D/L SPINE", "C-T SPINE"
      const other = LEVELS[(LEVELS.indexOf(level) + 1) % 3];
      levels.push(other);
      return `${of(LETTERS[level])}${of([" ", "/", "-", "+", " & ", " AND "])}${of(LETTERS[other])} SPINE`;
    }
    let name = `${of(FULL[level])}${of(["", " SPINE"])}`;
    if (mangling && pick(2) === 0) {
      const full = of(FULL[level]);
      const wrong = mangle(full, pick);
      if (wrong !== full) mangled.push(level);
      name = `${wrong}${of(["", " SPINE"])}`;
    } else if (pick(3) === 0) {
      const letter = of(LETTERS[level]);
      name = of([
        `${letter}${of([" ", "-", ""])}SPINE`,
        `${letter}${of(["SP", "SPN"])}`,
        `${of(SHORT[level])} SPINE`,
        of(VERTEBRAE[level]),
      ]);
    }
    return pick(3) === 0 ? `${name} ${of(ADDED)}` : name;
  };
  let text = part();
  for (let more = pick(3); more > 0; more -= 1) {
    const sign = of(SIGNS);
    // "CERVICAL TO LUMBAR" and "CERVICAL-LUMBAR" have the thoracic spine in them; "CERVICAL LT - LUMBAR" is a list.
    const isRange = sign === " TO " || (sign.includes("-") && !ADDED.some((added) => text.endsWith(` ${added}`)));
    const last = levels.length - 1;
    text += sign + part();
    if (isRange && [levels[last], levels[last + 1]].sort().join() === "cervical,lumbar") levels.push("thoracic");
  }
  return { text: `MR ${text}${of(["", " SPINE"])}`, levels, mangled };
}

// Every name here is of the spine, or of no region for a name too mangled, so before there were spine levels every pair
// hung. A pair refused must have no level in common.
function compareRandomNames(seed, pairs, mangling) {
  const pick = random(seed);
  const result = { refused: 0, overlapping: 0, wrong: [] };
  for (let i = 0; i < pairs; i += 1) {
    const [current, prior] = [randomName(pick, mangling), randomName(pick, mangling)];
    if (mangling && !current.mangled.length && !prior.mangled.length) continue;
    const overlap = current.levels.some((level) => prior.levels.includes(level));
    if (overlap) result.overlapping += 1;
    if (hangs(current.text, prior.text)) continue;
    result.refused += 1;
    if (overlap) result.wrong.push(`${current.text} <- ${prior.text}`);
  }
  return result;
}

test("random names without mistakes: a prior with a level in common is never refused, others are", () => {
  const { refused, wrong } = compareRandomNames(20260601, 40000, false);
  assert.deepEqual(wrong.slice(0, 20), []);
  assert.ok(refused > 5000, `${refused} refused`);
});

test("random names with mangled levels: a prior with a level in common is refused less than once in 200", (t) => {
  const { overlapping, wrong } = compareRandomNames(20260602, 60000, true);
  t.diagnostic(`random pairs: ${wrong.length} of ${overlapping} overlapping ones refused`);
  assert.ok(wrong.length < overlapping / 200, wrong.slice(0, 20).join("; "));

  // The hardest prior for a mangled name: one that names the mangled level and no other.
  const pick = random(20260603);
  const refused = [];
  let names = 0;
  while (names < 30000) {
    const { text, mangled } = randomName(pick, true);
    if (!mangled.length) continue;
    names += 1;
    const plain = `MR ${mangled[0].toUpperCase()} SPINE`;
    if (!hangs(text, plain) || !hangs(plain, text)) refused.push(`${text} / ${plain}`);
  }
  t.diagnostic(`against the mangled level alone: ${refused.length} of ${names} names refused`);
  assert.ok(refused.length < names / 200, refused.slice(0, 20).join("; "));
});
