"use strict";
// The rules of the text on the images (src/overlay-rules/): which rule a corner has, its text, and what is said of a wrong one.
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../src/overlay-rules/index.js");
const reading = () => import("../src/overlay-rules/check.js");
const set = (...rules) => ({ version: 1, rules });
const rule = (id, corners, match = {}, more = {}) => ({ id, match, corners, ...more });
const CT = { Modality: "CT", SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", SeriesDescription: "AX CHEST", ImageType: "ORIGINAL\\PRIMARY\\AXIAL", SliceThickness: "1.250", KVP: "120", StudyDate: "20260101", PatientName: "MADE^UP" };
const texts = (corner) => corner.lines.map((line) => line.map((value) => value.own ? `<${value.value}>` : `${value.before || ""}${value.shown}${value.after || ""}`).join(" · "));

test("the defaults, the examples and nothing else are right as they are", async () => {
  const { DEFAULT_RULES, EXAMPLES, validate, resolve } = await load();
  assert.deepEqual(validate(DEFAULT_RULES), { valid: true, errors: [] });
  assert.deepEqual(validate(set(...EXAMPLES)), { valid: true, errors: [] });
  const image = resolve({}, { headers: [CT] });
  assert.deepEqual(Object.values(image).map(texts), [["<series>", "<image> · <link>", "<study>", "<notes>"], [], ["<window>"], ["<zoom>", "<lossy>"]]);
  const slide = resolve({}, { headers: [{ Modality: "SM" }], view: "slide" });
  assert.deepEqual(texts(slide.tr), ["<magnification>", "<slide>", "<level>", "<focalPlane>", "<opticalPath>", "<count>"]);
});

test("by corner: the organisation's locked rule, the reader's, the organisation's, the viewer's; the first that fits", async () => {
  const { resolve } = await load();
  const say = (text) => [[{ text }]];
  const org = set(
    rule("o1", { tl: say("org"), tr: say("org"), bl: say("org") }),
    rule("o2", { tl: say("locked") }, {}, { locked: true }),
    rule("o3", { tr: say("late") }),
  );
  const personal = set(rule("p1", { tl: say("mine"), bl: say("mine MR") }, { modalities: ["mr"] }), rule("p2", { tl: say("mine"), tr: say("mine") }));
  const got = resolve({ org, personal }, { headers: [CT] });
  assert.deepEqual(Object.entries(got).map(([id, corner]) => [id, corner.rule, corner.scope]), [["tl", "o2", "org"], ["tr", "p2", "personal"], ["bl", "o1", "org"], ["br", "default:all", "builtin"]]);
  assert.equal(resolve({ org, personal }, { headers: [{ ...CT, Modality: "MR" }] }).bl.rule, "p1");
  assert.deepEqual(resolve({ org: { ...org, defaults: false } }, { headers: [CT] }).br, { rule: null, scope: null, lines: [] });
  assert.deepEqual(resolve({ personal: set(rule("empty", { bl: [] })) }, { headers: [CT] }).bl, { rule: "empty", scope: "personal", lines: [] });
});

test("every condition of a rule has to fit", async () => {
  const { resolve, validate } = await load();
  const fits = (match, image = { headers: [CT] }) => {
    const sets = { org: set(rule("r", { tr: [[{ text: "x" }]] }, match)) };
    assert.deepEqual(validate(sets.org).errors, [], JSON.stringify(match));
    return resolve(sets, image).tr.rule === "r";
  };
  for (const match of [
    {}, { modalities: ["MR", "ct"] }, { sopClassUids: [CT.SOPClassUID] }, { views: ["stack"] }, { study: ["current"] }, { descriptions: ["chest"] },
    { imageTypes: ["AXIAL", "original"] }, { attributes: [{ tag: "KVP", min: 100, max: 120 }] }, { attributes: [{ tag: "(0018,0050)", exists: true }] },
    { attributes: [{ tag: "EchoTime", exists: false }] }, { attributes: [{ tag: "SeriesDescription", contains: ["ax"] }] }, { modalities: ["CT"], descriptions: ["AX"] },
  ]) assert.equal(fits(match), true, JSON.stringify(match));
  for (const match of [
    { modalities: ["C"] }, { sopClassUids: ["1.2"] }, { views: ["3d"] }, { study: ["prior"] }, { bodyParts: ["CHEST"] }, { imageTypes: ["AXIAL", "MPR"] },
    { attributes: [{ tag: "KVP", min: 121 }] }, { attributes: [{ tag: "EchoTime", max: 5 }] }, { attributes: [{ tag: "KVP", in: ["12"] }] },
    { modalities: ["CT"], descriptions: ["SAG"] },
  ]) assert.equal(fits(match), false, JSON.stringify(match));
  assert.equal(fits({ bodyParts: ["chest"] }, { headers: [{ ...CT, BodyPartExamined: "CHESTABDPELVIS" }] }), true);
});

test("attributes as text: numbers, dates, times, names, several values, fallbacks, sequences, frames, private ones", async () => {
  const { resolve, validate } = await load();
  const say = (value, header, more = {}) => {
    const org = set(rule("r", { tr: [[value]] }));
    assert.deepEqual(validate(org).errors, []);
    return texts(resolve({ org }, { headers: [header], ...more }, { date: (d) => `${d.slice(6)}.${d.slice(4, 6)}.${d.slice(0, 4)}` }).tr)[0];
  };
  assert.equal(say({ tag: "SliceThickness", after: " mm" }, CT), "1.250 mm");
  assert.equal(say({ tag: "SliceThickness", decimals: 1, after: " mm" }, CT), "1.3 mm");
  assert.equal(say({ tag: "StudyDate" }, CT), "01.01.2026");
  assert.equal(say({ tag: "AcquisitionTime" }, { AcquisitionTime: "143005.120" }), "14:30:05");
  assert.equal(say({ tag: "ExposureTime" }, { ExposureTime: "1000" }), "1000", "a length of time, not a time of day");
  assert.equal(say({ tag: "AcquisitionDateTime" }, { AcquisitionDateTime: "20260102143005" }), "02.01.2026 14:30:05");
  assert.equal(say({ tag: "PatientName" }, CT), "MADE UP");
  assert.equal(say({ tag: "PixelSpacing", decimals: 2 }, { PixelSpacing: "0.48828\\0.48828" }), "0.49, 0.49");
  assert.equal(say({ tag: ["ImageLaterality", "Laterality"] }, { Laterality: "L" }), "L");
  assert.equal(say({ tag: "SeriesDescription", max: 5 }, CT), "AX C…");
  assert.equal(say({ tag: "RadiopharmaceuticalInformationSequence.Radiopharmaceutical" }, { RadiopharmaceuticalInformationSequence: [{ Radiopharmaceutical: "FDG" }] }), "FDG");
  const enhanced = {
    SharedFunctionalGroupsSequence: [{ PixelMeasuresSequence: [{ SliceThickness: "3" }] }],
    PerFrameFunctionalGroupsSequence: [{ FrameContentSequence: [{ InStackPositionNumber: 7 }] }, { PixelMeasuresSequence: [{ SliceThickness: "5" }] }],
  };
  assert.equal(say({ tag: "SliceThickness" }, enhanced), "3");
  assert.equal(say({ tag: "SliceThickness" }, enhanced, { frame: 1 }), "5");
  const own = { "00090011": { vr: "LO", Value: "ACME 1" }, "00091105": { vr: "LO", Value: ["value"] } };
  assert.equal(say({ tag: "(0009,1005)", creator: "Acme 1" }, own), "value");
  assert.equal(say({ tag: "(0009,1005)", creator: "Other" }, own), undefined);
  assert.equal(say({ tag: "SeriesDescription" }, { SeriesDescription: "a\u202eb\nc" }), "a b c");
});

test("a line without a value goes, one of fixed text alone stays; a view of many images says what they share", async () => {
  const { resolve } = await load();
  const org = set(rule("r", {
    tr: [[{ text: "Dose" }, { tag: "CTDIvol" }], [{ text: "Teaching file" }], [{ tag: "KVP", after: " kV" }, { tag: "SliceThickness", after: " mm" }]],
  }));
  assert.deepEqual(texts(resolve({ org }, { headers: [CT] }).tr), ["Teaching file", "120 kV · 1.250 mm"]);
  assert.deepEqual(texts(resolve({ org }, { headers: [CT, { ...CT, SliceThickness: "5" }], view: "plane" }).tr), ["Teaching file", "120 kV"]);
  assert.deepEqual(texts(resolve({ org }, { headers: [CT, { ...CT, KVP: undefined, SliceThickness: "5" }], view: "plane" }).tr), ["Teaching file"]);
});

test("a part of the pane is in one place: where a rule puts it, not where the viewer does", async () => {
  const { resolve } = await load();
  const personal = set(rule("r", { br: [[{ value: "series" }], [{ value: "zoom" }]] }), rule("s", { bl: [[{ value: "zoom" }], [{ value: "level" }]] }));
  const got = resolve({ personal }, { headers: [CT] });
  assert.deepEqual([texts(got.tl), texts(got.bl), texts(got.br)], [["<image> · <link>", "<study>", "<notes>"], [], ["<series>", "<zoom>"]]);
});

test("what a study is: by its dates and by the rule that hangs priors", async () => {
  const { studyRole, resolve } = await load();
  const S = (uid, date, time = "", more = {}) => ({ studyInstanceUID: uid, studyDate: date, studyTime: time, modalities: ["CT"], studyDescription: "CHEST", ...more });
  const open = S("now", "20260601", "100000");
  const others = [S("tie", "20260601", "100000"), S("morning", "20260601", "0800"), S("spring", "20260301"), S("old", "20230515"), S("knee", "20250101", "", { studyDescription: "KNEE" }), S("next", "20260604"), S("evening", "20260601", "18"), S("undated", "")];
  const of = (uid, more) => studyRole(open, others.find((s) => s.studyInstanceUID === uid) || open, others, more);
  const say = (uid, more) => {
    const org = set(rule("r", { tr: [[{ value: "studyRole" }, { value: "studyAge" }]] }));
    return texts(resolve({ org }, { headers: [CT], study: of(uid, more) }).tr)[0];
  };
  assert.deepEqual(["now", "tie", "morning", "spring", "old", "knee", "next", "evening", "undated"].map((uid) => say(uid)), [
    "CURRENT", "SAME DAY", "PRIOR 2", "PRIOR 3 · 3 mo earlier", "PRIOR 4 (OLDEST) · 3 y earlier", "PRIOR · 17 mo earlier", "LATER · 3 d later", "LATER", "OTHER STUDY",
  ]);
  assert.equal(say("old", { settled: false }), "PRIOR · 3 y earlier");
  assert.equal(say("old", { marks: { old: ["baseline", "prior", "x".repeat(41)] } }), "PRIOR 4 (OLDEST) · BASELINE · 3 y earlier");
  const alone = [S("old", "20230515")];
  assert.equal(studyRole(open, alone[0], alone).of, 1);
  assert.deepEqual(studyRole(S("now", ""), alone[0], alone), { role: "undated", place: null, of: null, age: null, marks: [] });

  const fits = (study, wanted) => resolve({ org: set(rule("r", { tr: [[{ text: "x" }]] }, { study: wanted })) }, { headers: [CT], study }).tr.rule === "r";
  assert.equal(fits(of("old"), [{ prior: "oldest" }]), true);
  assert.equal(fits(of("old"), [{ prior: 4 }]), true);
  assert.equal(fits(of("spring"), [{ prior: 1 }, "later"]), false);
  assert.equal(fits(of("knee"), ["prior"]), true);
  assert.equal(fits(of("old", { marks: { old: ["Baseline"] } }), ["baseline"]), true);
  assert.equal(fits(of("old"), ["baseline"]), false, "nobody but the host says that");
});

test("a wrong rule costs only itself, and is named", async () => {
  const { validate } = await load();
  const { readSet } = await reading();
  const bad = {
    noId: { corners: { tl: [] } },
    corner: rule("a", { middle: [] }),
    value: rule("b", { tl: [[{ value: "colour" }]] }),
    both: rule("c", { tl: [[{ value: "zoom", text: "x" }]] }),
    twice: rule("d", { tl: [[{ value: "zoom" }], [{ value: "zoom" }]] }),
    tag: rule("e", { tl: [[{ tag: "slice thickness" }]] }),
    unknownTag: rule("f", { tl: [[{ tag: "0018,9999" }]] }),
    creator: rule("g", { tl: [[{ tag: "0009,1005" }]] }),
    condition: rule("h", { tl: [] }, { modality: ["CT"] }),
    regex: rule("i", { tl: [] }, { descriptions: [/x/] }),
    locked: rule("j", { tl: [] }, {}, { scope: "personal", locked: true }),
    long: rule("k", { tl: [[{ text: "x".repeat(201) }]] }),
    lines: rule("l", { tl: Array(9).fill([{ text: "x" }]) }),
    prior: rule("m", { tl: [] }, { study: [{ prior: 0 }] }),
    notes: rule("n", { tl: [[{ value: "notes" }, { text: "x" }]] }),
    proto: JSON.parse('{"id":"o","match":{"__proto__":{"x":1}},"corners":{"tl":[]}}'),
    known: rule("p", { tl: [[{ value: "constructor" }]] }),
  };
  for (const [name, one] of Object.entries(bad)) {
    const { set: read, problems } = readSet(set(one, rule("good", { tl: [] })));
    assert.deepEqual(read.rules.map((r) => r.id), ["good"], name);
    assert.equal(problems.length, 1, `${name}: ${problems}`);
  }
  assert.match(validate(set(bad.unknownTag)).errors[0], /rule "f"\.corners\.tl\[0\]\[0\]\.tag: the viewer doesn't know the tag 00189999: give its keyword/);
  for (const wrong of [null, [], "x", {}, { version: 2, rules: [] }, { version: 1 }, { version: 1, rules: {} }, { version: 1, rules: [], x: () => {} }]) assert.equal(readSet(wrong).set, null);
  assert.equal(validate(set(rule("a", { tl: [] }), rule("a", { tr: [] }))).valid, false);
  assert.equal(readSet(set(...Array.from({ length: 120 }, (_, i) => rule(`r${i}`, { tl: [] })))).set.rules.length, 100);
});

test("a reader's changes go into rules that were changed elsewhere meanwhile, rule by rule", async () => {
  const { mergeSets } = await import("../src/overlay-rules/merge.js");
  const one = (id, name = id) => rule(id, {}, {}, { name });
  const names = ({ set: { rules } }) => rules.map(({ name }) => name).join(" ");
  const opened = set(one("a"), one("b"), one("c"));
  // Changed, new and removed on both sides.
  const both = mergeSets(opened, set(one("a", "A"), one("c"), one("d")), set(one("a"), one("b"), one("e"), one("c", "C")));
  assert.equal(names(both), "A e C d");
  assert.deepEqual(both.conflicts, []);
  // The same rule: the reader's is kept, and it is said.
  const clash = mergeSets(opened, set(one("a", "mine"), one("b"), one("c")), set(one("a", "theirs"), one("b"), one("c")));
  assert.deepEqual([names(clash), clash.conflicts], ["mine b c", ["a"]]);
  assert.deepEqual(mergeSets(opened, set(one("b"), one("c")), set(one("a", "theirs"), one("b"), one("c"))).conflicts, ["a"]);
  assert.deepEqual(mergeSets(opened, set(one("a", "x"), one("b"), one("c")), set(one("a", "x"), one("b"), one("c"))).conflicts, []);
  // An order of the reader's stands; else the stored one does.
  assert.equal(names(mergeSets(opened, set(one("c"), one("a"), one("b")), set(one("a"), one("n"), one("b"), one("c")))), "c a n b");
  assert.equal(names(mergeSets(opened, set(one("a"), one("b"), one("c"), one("d")), set(one("c"), one("b"), one("a")))), "c d b a");
  // Nothing stored yet, or not any more.
  assert.equal(names(mergeSets(null, opened, null)), "a b c");
  assert.equal(names(mergeSets(opened, set(one("a"), one("b", "B"), one("c")), null)), "B");
  // The viewer's own rules switched off, by either.
  assert.equal(mergeSets(opened, { ...opened, defaults: false }, opened).set.defaults, false);
  assert.equal(mergeSets(opened, opened, { ...opened, defaults: false }).set.defaults, false);
});

test("texts that would turn or push away what is beside them: no rule has them, and values lose them", async () => {
  const { resolve, validate } = await load();
  const { readSet, plain } = await reading();
  for (const mark of ["\n", "\r", "\u0000", "\u2028", "\u202e", "\u2066", "\u200e", "\u200f", "\u061c", "\u200b", "\ufeff"]) {
    const wrong = [
      rule("x", { tr: [[{ tag: "PatientID", before: mark }]] }),
      rule("x", { tr: [[{ value: "study", after: `a${mark}` }]] }),
      rule("x", { tr: [[{ text: `a${mark}b` }]] }),
      rule("x", { tr: [[{ text: "a" }]] }, {}, { name: `a${mark}b` }),
      rule(`x${mark}`, { tr: [[{ text: "a" }]] }),
    ];
    for (const one of wrong) {
      const { set: kept, problems } = readSet(set(one));
      assert.deepEqual([kept.rules.length, problems.length], [0, 1], JSON.stringify(one));
      assert.equal(problems[0], plain(problems[0]));
    }
    const { tr } = resolve({ org: set(rule("x", { tr: [[{ tag: "PatientID" }, { value: "patientId" }]] })) }, { headers: [{ PatientID: `${mark}12345` }], values: { patientId: `${mark}678` } });
    assert.deepEqual(texts(tr), ["12345 · 678"], JSON.stringify(mark));
  }
  assert.equal(validate(set(rule("x", { tr: [[{ tag: "KVP", before: "k".repeat(41) }]] }))).valid, false);
  assert.equal(plain("\u0645\u06cc\u200c\u0634\u0648\u062f"), "\u0645\u06cc\u200c\u0634\u0648\u062f"); // a joiner that the word is written with
});

test("a locked rule keeps the parts it places, whichever corner another rule wants them in", async () => {
  const { resolve } = await load();
  const org = set(rule("o", { br: [[{ value: "lossy" }], [{ value: "study" }]] }, {}, { locked: true }));
  const personal = set(rule("p", { tl: [[{ value: "lossy" }], [{ value: "study" }], [{ value: "series" }]] }));
  const out = resolve({ org, personal }, { headers: [CT] });
  assert.deepEqual([texts(out.br), texts(out.tl)], [["<lossy>", "<study>"], ["<series>"]]);
});

test("values and rules of any size are done with in time", async () => {
  const { resolve, validate } = await load();
  const started = performance.now();
  const { tl } = resolve({ org: set(rule("x", { tl: [[{ tag: "SliceThickness", decimals: 1 }]] })) }, { headers: [{ SliceThickness: `${"1".repeat(200000)}x` }] });
  assert.equal(tl.lines[0][0].shown.length, 200);
  // The most conditions that a set can have, on a view of many images.
  const attributes = Array.from({ length: 20 }, (_, i) => ({ tag: ["A", "B", "C", "D", `E${i}`, "StationName"], ...(i === 19 ? { in: ["no"] } : { exists: true }) }));
  const many = (n) => set(...Array.from({ length: n }, (_, i) => rule(`r${i}`, { tl: [[{ text: "x" }]] }, { attributes })));
  assert.equal(validate(many(10)).valid, true);
  assert.match(validate(many(11)).errors.join(), /"r10".*200 attributes/);
  resolve({ org: many(10) }, { headers: Array.from({ length: 1000 }, () => ({ StationName: "S" })), view: "plane" });
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test("each of several descriptions, tags, frames and calculated texts counts by itself", async () => {
  const { resolve, studyRole } = await load();
  const { stepsOf } = await import("../src/overlay-rules/attributes.js");
  const say = (value, image, options) => texts(resolve({ org: set(rule("r", { tr: [[value]] })) }, image, options).tr)[0];
  // A phrase is in one of the two, not across them.
  const header = { ...CT, SeriesDescription: "AXIAL", ProtocolName: "CHEST" };
  const fits = (text) => resolve({ org: set(rule("r", { tr: [[{ text: "x" }]] }, { descriptions: [text] })) }, { headers: [header] }).tr.rule === "r";
  assert.deepEqual(["axial", "chest", "axial chest"].map(fits), [true, true, false]);
  // Written as what it is: here the second tag has it.
  const date = { date: (d) => `<${d}>` };
  assert.equal(say({ tag: ["StationName", "StudyDate"] }, { headers: [CT] }, date), "<20260101>");
  assert.equal(say({ tag: ["StudyDate", "StationName"] }, { headers: [{ StationName: "20260101" }] }, date), "20260101");
  // Tiles: several frames of one image.
  const enhanced = { PerFrameFunctionalGroupsSequence: ["1", "2", "1"].map((SliceThickness) => ({ PixelMeasuresSequence: [{ SliceThickness }] })) };
  const tiles = (...frame) => say({ tag: "SliceThickness" }, { headers: frame.map(() => enhanced), frame, view: "tiles" });
  assert.deepEqual([tiles(0, 2), tiles(1), tiles(0, 1)], ["1", "2", undefined]);
  // A calculated text has the same length at most as an attribute's.
  assert.equal([...say({ value: "studyDescription" }, { headers: [CT], values: { studyDescription: "x".repeat(500) } })].length, 200);
  const S = (uid) => ({ studyInstanceUID: uid, studyDate: "20260101" });
  const study = studyRole(S("a"), S("b"), [], { marks: { b: Array.from({ length: 20 }, (_, i) => `word ${i} ${"y".repeat(20)}`) } });
  assert.equal([...say({ value: "studyRole" }, { headers: [CT], study })].length, 200);
  // A private tag of letters is no keyword.
  assert.deepEqual([stepsOf("ABCD1005"), stepsOf("SliceThickness")], [[{ hex: "ABCD1005" }], [{ keyword: "SliceThickness" }]]);
});

test("a host's own call: what is wrong in a set isn't used, the rest is", async () => {
  const { resolve } = await load();
  const org = set(rule("wrong", { tr: [[{ text: "no" }]] }, { nonsense: ["x"] }), rule("right", { tr: [[{ text: "yes" }]] }));
  assert.equal(resolve({ org }, { headers: [CT] }).tr.rule, "right");
  assert.equal(resolve({ org: { version: 9, rules: [] }, personal: 3 }, { headers: [CT] }).bl.scope, "builtin");
});

test("tiles are asked for by image and frame", async () => {
  const { imageOf } = await import("../src/config/overlay.js");
  const { DV } = globalThis;
  const had = { ...DV, grid: globalThis.DVTileGrid };
  globalThis.DVTileGrid = { GRIDS: { "2x2": [2, 2] } };
  Object.assign(DV, { getSeriesImageInstances: () => [{ sopInstanceUID: "a" }, { sopInstanceUID: "b" }], studySummary: () => ({ studyInstanceUID: "s" }), hangingRules: {} });
  const cells = [{ imageIndex: 0, frameIndex: 0 }, { imageIndex: 0, frameIndex: 1 }, { imageIndex: 1, frameIndex: 0 }, null];
  const controller = {
    studyEntry: {}, selectedSeries: {}, tileMode: { active: true, grid: "2x2", cellPosition: (i) => cells[i] }, _slideOwnsPane: () => false,
    getSelectedInstanceMetadata: () => null, findInstanceMetadataBySop: (_, sop) => ({ sop }),
  };
  try {
    const { headers, frame, view } = imageOf(controller, {});
    assert.deepEqual([view, headers.map(({ sop }) => sop), frame], ["tiles", ["a", "a", "b"], [0, 1, 0]]);
  } finally {
    globalThis.DVTileGrid = had.grid;
    for (const name of ["getSeriesImageInstances", "studySummary", "hangingRules"]) DV[name] = had[name];
  }
});
