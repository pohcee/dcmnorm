"use strict";
// Labeling without a page (src/labeling/): the task as it is read, the state of the work and its JSON, what a model is asked and
// what is made of its answer. The panel and the marks on the images: test/ui/labeling.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const load = async () => ({
  ...(await import("../src/labeling/task.js")),
  ...(await import("../src/labeling/work.js")),
  ...(await import("../src/labeling/suggest.js")),
  ...(await import("../src/labeling/preset.js")),
  ...(await import("../src/labeling/compare.js")),
});
const TASK = {
  id: "t",
  version: 2,
  instructions: "Mark them.",
  labels: [{ id: "a", name: "Alpha", shape: "ellipse", min: 1, max: 2 }, { id: "b", shape: "polygon" }],
  questions: [
    { id: "q", text: "Good?", options: ["yes", "no"] },
    { id: "why", text: "Why?", type: "text", when: { question: "q", is: "no" } },
    { id: "n", text: "How many?", type: "number", min: 0, max: 9, required: false },
  ],
  steps: ["Look", { title: "Mark", labels: ["a"], questions: ["q"] }],
};
const image = (n, more = {}) => ({ study: "S", series: "S.1", sop: `S.1.${n}`, frames: 1, columns: 400, rows: 200, modality: "CT", description: "", number: n, ...more });
const mark = (id, n, more = {}) => ({ id, label: "a", type: "ellipse", sop: `S.1.${n}`, frame: 1, points: [[1, 1], [9, 9]], ...more });

test("a task gets its defaults, and its mistakes are named", async () => {
  const { readTask } = await load();
  const task = readTask(TASK);
  assert.deepEqual([task.title, task.version, task.unit], ["t", "2", "image"]);
  assert.deepEqual(task.labels.map((l) => [l.name, l.shape, l.shortcut, l.min, l.max]), [["Alpha", "ellipse", "1", 1, 2], ["b", "polygon", "2", 0, null]]);
  assert.match(task.labels[1].color, /^#[0-9a-f]{6}$/);
  const wrong = [
    [{}, /id/], [{ id: "t" }, /labels, questions/], [{ ...TASK, unit: "pixel" }, /unit/],
    [{ ...TASK, labels: [{ id: "a", shape: "blob" }] }, /label "a": shape/], [{ ...TASK, labels: [{ id: "a" }, { id: "a" }] }, /two labels "a"/],
    [{ ...TASK, labels: [{ id: "a", min: 3, max: 2 }] }, /min and max/], [{ ...TASK, labels: [{ id: "a", color: "red" }] }, /color/],
    [{ ...TASK, questions: [{ id: "q", text: "?" }] }, /two options/],
    [{ ...TASK, questions: [TASK.questions[1]] }, /a question before it/], [{ ...TASK, steps: [{ text: "x", labels: ["z"] }] }, /no label "z"/],
  ];
  for (const [given, message] of wrong) assert.throws(() => readTask(given), (e) => e instanceof TypeError && message.test(e.message), String(message));
});

test("the items are the images, frames, series or the study; an image that isn't in the task has none", async () => {
  const { readTask, createWork } = await load();
  const images = [image(1), image(2, { frames: 3 }), image(3, { modality: "SR" }), image(4, { series: "S.2" })];
  const keys = (unit) => {
    const work = createWork(readTask({ ...TASK, unit, images: { modalities: ["CT"] } }), "S");
    work.setImages(images);
    return work.items.map((i) => i.key);
  };
  assert.deepEqual(keys("image"), ["S.1.1", "S.1.2", "S.1.4"]);
  assert.deepEqual(keys("frame"), ["S.1.1#1", "S.1.2#1", "S.1.2#2", "S.1.2#3", "S.1.4#1"]);
  assert.deepEqual(keys("series"), ["S.1", "S.2"]);
  assert.deepEqual(keys("study"), ["S"]);
  const work = createWork(readTask({ ...TASK, unit: "series", images: { modalities: ["CT"] } }), "S");
  work.setImages(images);
  assert.equal(work.itemOf({ series: "S.1", sop: "S.1.3", frame: 1 }), null);
  assert.equal(work.itemOf({ series: "S.1", sop: "S.1.2", frame: 2 }).key, "S.1");
});

test("an item is done only with its labels, answers and no open suggestion", async () => {
  const { readTask, createWork } = await load();
  const work = createWork(readTask(TASK), "S");
  work.setImages([image(1), image(2)]);
  const [item] = work.items;
  const left = () => work.missing(item).map((m) => m.kind);
  assert.deepEqual(left(), ["label", "question"]);
  assert.equal(work.setStatus(item, "done"), false);
  work.addLabel(item, mark("m1", 1));
  work.answer(item, "q", "no");
  assert.deepEqual(work.missing(item).map((m) => m.question.id), ["why"]); // it is asked now
  work.answer(item, "why", "dark");
  assert.deepEqual(left(), []);
  work.addLabel(item, mark("m2", 1, { source: "model", state: "suggested" }));
  assert.deepEqual(left(), ["suggestion"]);
  work.accept("m2");
  work.addLabel(item, mark("m3", 1));
  assert.deepEqual(work.missing(item).map((m) => m.allowed), [2]);
  work.dropLabel("m3");
  assert.equal(work.setStatus(item, "done"), true);
  assert.deepEqual(work.progress(), { total: 2, done: 1, skipped: 0, todo: 1 });
  assert.equal(work.setStatus(work.items[1], "skipped"), true);
});

test("what a model said and the reader refused is kept as rejected; moved, it is accepted and edited; the reader's own goes", async () => {
  const { readTask, createWork } = await load();
  const work = createWork(readTask(TASK), "S");
  work.setImages([image(1)]);
  const [item] = work.items;
  for (const id of ["m1", "m2"]) work.addLabel(item, mark(id, 1, { source: "model", state: "suggested" }));
  work.addLabel(item, mark("own", 1));
  work.dropLabel("m1");
  work.dropLabel("own");
  work.changeLabel("m2", { points: [[2, 2], [8, 8]] });
  assert.deepEqual(item.labels.map((l) => [l.id, l.state, !!l.edited]), [["m1", "rejected", false], ["m2", "accepted", true]]);
  assert.deepEqual([item.labels[1].columns, item.labels[1].rows], [400, 200]);
});

test("the result comes back whole, of the same task and study only; an image that isn't here (yet) keeps its work", async () => {
  const { readTask, createWork } = await load();
  const task = readTask(TASK);
  const work = createWork(task, "S");
  work.setImages([image(1), image(2)]);
  const [one, two] = work.items;
  work.addLabel(one, mark("m1", 1));
  work.answer(one, "q", "no");
  work.answer(one, "why", "dark");
  work.setStatus(one, "done");
  work.addLabel(two, mark("m2", 2));
  const json = JSON.parse(JSON.stringify(work.toJson()));
  assert.deepEqual([json.version, json.task, json.study], [1, { id: "t", version: "2" }, "S"]);

  const again = createWork(task, "S");
  again.setImages([image(1)]);
  again.restore(json);
  assert.equal(again.items[0].status, "done");
  assert.deepEqual(again.toJson().items, json.items);
  again.setImages([image(1), image(2)]); // it came
  assert.equal(again.items[1].labels[0].id, "m2");
  assert.equal(again.toJson().items.length, 2);
  again.setImages([image(2)]); // the first one went
  assert.deepEqual(again.toJson().items.map((i) => i.key).sort(), ["S.1.1", "S.1.2"]);

  for (const [change, message] of [[{ study: "X" }, /another study/], [{ task: { id: "x" } }, /another task/], [{ version: 9 }, /no result/]])
    assert.throws(() => createWork(task, "S").restore({ ...json, ...change }), message);
  // The task asks for more by now: it isn't done.
  const more = createWork(readTask({ ...TASK, labels: [{ ...TASK.labels[0], min: 2 }] }), "S");
  more.setImages([image(1), image(2)]);
  more.restore(json);
  assert.equal(more.items[0].status, "todo");
});

test("an answer to a question that isn't asked any more isn't in the result", async () => {
  const { readTask, createWork } = await load();
  const work = createWork(readTask(TASK), "S");
  work.setImages([image(1)]);
  const [item] = work.items;
  work.answer(item, "q", "no");
  work.answer(item, "why", "dark");
  work.answer(item, "q", "yes");
  assert.deepEqual(Object.keys(work.toJson().items[0].answers), ["q"]);
  assert.equal(work.answer(item, "n", 12), false);
  assert.equal(work.answer(item, "q", "maybe"), false);
});

test("a model is told the task, the shapes and the form of the answer", async () => {
  const { readTask, askFor } = await load();
  const { kind, instructions, input, schema } = askFor(readTask(TASK), { instructions: "Be careful." });
  assert.equal(kind, "labels");
  for (const part of ["Mark them.", "Be careful.", '"a": Alpha', "[left, top, right, bottom]", "[[x, y], ...]", '"why": Why?', 'Only when "q" is "no"', "from 0 up to 9"])
    assert.ok(instructions.includes(part), part);
  assert.deepEqual(input.labels.map((l) => l.id), ["a", "b"]);
  const entry = schema.properties.images.items.properties;
  assert.deepEqual(entry.labels.items.properties.label.enum, ["a", "b"]);
  assert.deepEqual(entry.answers.properties.q.properties.value.enum, ["yes", "no"]);
});

test("an answer's places are turned into pixels of the image, on each side by its own scale", async () => {
  const { readTask, readLabels } = await load();
  const sent = [{ id: "image-1", image: image(1), width: 100, height: 100, columns: 400, rows: 200 }];
  const answer = { images: [{ id: "image-1", labels: [
    { label: "a", box: [10, 20, 30, 40], confidence: 0.5, note: "x" },
    { label: "b", points: [[0, 0], [10, 0], [101, 50]] },
    { label: "a", points: [[5, 5], [9, 2], [7, 8]] },
  ], answers: { q: { value: "yes", confidence: 0.9 }, n: 3 } }] };
  const [read] = readLabels(JSON.stringify(answer), sent, readTask(TASK));
  assert.deepEqual(read.labels, [
    { label: "a", type: "ellipse", points: [[40, 40], [120, 80]], confidence: 0.5, note: "x" },
    { label: "b", type: "polygon", points: [[0, 0], [40, 0], [400, 100]] },
    { label: "a", type: "ellipse", points: [[20, 4], [36, 16]] },
  ]);
  assert.deepEqual(read.answers, { q: { value: "yes", confidence: 0.9 }, n: { value: 3 } });
  assert.equal(read.refused, 0);
});

test("what doesn't fit is refused and counted, never moved or guessed", async () => {
  const { readTask, readLabels } = await load();
  const sent = [{ id: "image-1", image: image(1), width: 100, height: 100, columns: 400, rows: 200 }];
  const labels = [
    { label: "zzz", box: [1, 1, 9, 9] }, { label: "a" }, null, { label: "a", box: [1, 1, 9] }, { label: "a", box: [30, 1, 9, 9] },
    { label: "a", box: [50, 50, 500, 500] }, { label: "a", box: [0.1, 0.1, 0.4, 0.5] }, { label: "a", box: [1, "2", 9, 9] },
    { label: "b", points: [[1, 1], [2, 2]] }, { label: "a", box: [1, 1, NaN, 9] },
  ];
  const [read] = readLabels({ images: [{ id: "image-1", labels, answers: { q: "maybe", zzz: 1, n: 99, why: null } }, { id: "image-7", labels: [{ label: "a", box: [1, 1, 9, 9] }] }] }, sent, readTask(TASK));
  assert.deepEqual([read.labels, read.answers, read.refused], [[], {}, labels.length + 3]);
  assert.throws(() => readLabels({ labels: [] }, sent, readTask(TASK)), /no list "images"/);
  assert.throws(() => readLabels("null", sent, readTask(TASK)), /no list "images"/);
});

test("sample takes evenly spaced ones, with the first and the last", async () => {
  const { sample } = await load();
  assert.deepEqual(sample([0, 1, 2, 3, 4, 5, 6, 7, 8], 3), [0, 4, 8]);
  assert.deepEqual(sample([0, 1, 2], 5), [0, 1, 2]);
  assert.deepEqual(sample([0, 1, 2], 1), [1]);
});

test("the preset is a config that the viewer takes whole; the host's own goes over it", async () => {
  const { readTask, presetFor } = await load();
  const { readConfig } = await import("../src/config/schema.js");
  const said = [];
  const options = presetFor(readTask(TASK), { id: "x" }, { studyUid: "S", config: { theme: { primary: "#fff" }, allow: { save: true }, tools: { hide: [] } }, extensions: [{ id: "y" }] });
  assert.deepEqual([options.studyUid, options.sink, options.chrome, options.extensions.map((e) => e.id)], ["S", null, "compact", ["x", "y"]]);
  assert.deepEqual([options.config.allow.save, options.config.allow.keyImages, options.config.tools.hide], [true, false, []]);
  assert.equal(options.config.shortcuts["window-preset-1"], null);
  assert.equal(options.config.shortcuts["window-preset-3"], undefined);
  const read = readConfig(presetFor(readTask(TASK), { id: "x" }).config, { supports: () => true });
  said.push(...(read.problems || read.warnings || []));
  assert.deepEqual(said, []);
});

test("ids that every object has, and bounds that nothing fits, are refused", async () => {
  const { readTask } = await load();
  assert.throws(() => readTask({ id: "t", questions: [{ id: "constructor", text: "?", type: "text" }] }), /can't be an id/);
  assert.throws(() => readTask({ id: "t", labels: [{ id: "__proto__" }] }), /can't be an id/);
  assert.throws(() => readTask({ id: "t", questions: [{ id: "n", text: "?", type: "number", min: 10, max: 1 }] }), /question "n": max is below min/);
});

test("the answer to a question that isn't asked any more asks for nothing", async () => {
  const { readTask, createWork } = await load();
  const when = (question) => ({ options: ["yes", "no"], when: { question, is: "yes" } });
  const work = createWork(readTask({ id: "t", questions: [{ id: "a", text: "A", options: ["yes", "no"] }, { id: "b", text: "B", ...when("a") }, { id: "c", text: "C", ...when("b") }] }), "S");
  work.setImages([image(1)]);
  const [item] = work.items;
  work.answer(item, "a", "yes");
  work.answer(item, "b", "yes");
  assert.deepEqual(work.missing(item).map((m) => m.question.id), ["c"]);
  work.answer(item, "a", "no");
  assert.deepEqual(work.missing(item), []);
  assert.equal(work.setStatus(item, "done"), true);
});

test("what was kept is read as the task has it now, and an item whose first image went is shown by another", async () => {
  const { readTask, createWork } = await load();
  const of = (options) => createWork(readTask({ id: "t", unit: "series", questions: [{ id: "q", text: "?", options }] }), "S");
  const before = of(["1", "2"]);
  before.setImages([image(1), image(2)]);
  before.answer(before.items[0], "q", "1");
  const work = of([1, 2]);
  work.setImages([image(1), image(2)]);
  work.restore(before.toJson());
  assert.equal(work.items[0].answers.q.value, 1);
  work.setImages([image(2)]);
  assert.equal(work.items[0].first.sop, "S.1.2");
  assert.equal(work.items[0].answers.q.value, 1);
});

test("a place of which nothing is on the picture is refused; one over its edge is cut", async () => {
  const { readTask, readLabels } = await load();
  const task = readTask(TASK);
  const sent = { id: "image-1", image: image(1), width: 100, height: 100, columns: 100, rows: 100 };
  const [{ labels, refused }] = readLabels({ images: [{ id: "image-1", labels: [{ label: "a", box: [-2, -2, -1, -1] }, { label: "a", box: [-2, 10, -1, 30] }, { label: "a", box: [-2, 10, 20, 30] }] }] }, [sent], task);
  assert.equal(refused, 2);
  assert.deepEqual(labels.map((l) => l.points), [[[0, 10], [20, 30]]]);
});

test("several results: marks in one place are one finding, and what only some readers have done isn't compared", async () => {
  const { readTask, createWork, compareResults } = await load();
  const task = readTask({ ...TASK, labels: [...TASK.labels, { id: "l", shape: "length" }] });
  const result = (marks, answers = { q: "yes" }, status = "done") => {
    const work = createWork(task, "S");
    work.setImages([image(1), image(2)]);
    const [item] = work.items;
    marks.forEach((points, i) => work.addLabel(item, mark(`m${i}`, 1, points.length === 2 && typeof points[0][0] === "number" ? { points } : points)));
    for (const [id, value] of Object.entries(answers)) work.answer(item, id, value);
    item.status = status;
    return work.toJson();
  };
  const line = (points) => ({ label: "l", type: "length", points, length: 0 });
  const readers = [
    { reader: "R1", result: result([[[10, 10], [30, 30]], [[100, 100], [120, 120]], line([[0, 0], [50, 50]])]) },
    { reader: "R2", result: result([[[12, 11], [31, 31]], line([[51, 50], [1, 0]])]) },
    { reader: "R3", result: result([[[11, 10], [31, 30]]], {}, "todo") },
  ];
  const { items, compared, differing, readers: names } = compareResults(task, readers);
  assert.deepEqual([names, compared, differing], [["R1", "R2", "R3"], 1, 1]);
  const [first, second] = items;
  assert.deepEqual(first.labels.map(({ label, agreed, marks }) => [label, agreed, marks.map((m) => !!m)]), [
    ["a", true, [true, true, true]], ["a", false, [true, false, false]], ["l", true, [true, true, false]],
  ]);
  assert.deepEqual(first.answers, [{ question: "q", agreed: true, values: ["yes", "yes", null] }]);
  assert.deepEqual([first.statuses, first.differs, second.differs], [["done", "done", "todo"], true, null]);
  // Stricter: the first two are two findings.
  assert.equal(compareResults(task, readers, { overlap: 0.95 }).items[0].labels.filter(({ label }) => label === "a").length, 4);
  // Another answer, or none, differs too.
  const other = compareResults(task, [readers[0], { reader: "R2", result: result([], { q: "no", why: "dark" }) }]).items[0];
  assert.deepEqual(other.answers.map(({ question, agreed }) => [question, agreed]), [["q", false], ["why", false]]);
  assert.throws(() => compareResults(task, [readers[0], readers[0]]), /a name of their own/);
  assert.throws(() => compareResults(task, [readers[0], { reader: "X", result: { ...readers[1].result, study: "T" } }]), /another study/);
  assert.throws(() => compareResults(readTask({ ...TASK, id: "u" }), readers), /another task/);
});

test("places on a picture of a part of a slide become places on the slide", async () => {
  const { readTask, readLabels } = await load();
  const slide = { id: "image-1", image: image(1, { slide: true }), width: 200, height: 100, columns: 90000, rows: 60000, region: [1000, 2000, 400, 200] };
  const [read] = readLabels({ images: [{ id: "image-1", labels: [{ label: "a", box: [10, 20, 60, 100] }, { label: "a", box: [10, 20, 600, 100] }] }] }, [slide], readTask(TASK));
  assert.deepEqual(read.labels.map((l) => l.points), [[[1020, 2040], [1120, 2200]]]);
  assert.equal(read.refused, 1);
  const { cutToSlide } = await import("../src/extensions/slide-region.js");
  const size = { columns: 1000, rows: 500 };
  assert.deepEqual(cutToSlide([-20.5, 10.2, 100, 5], size), [0, 10, 80, 6]);
  assert.deepEqual(cutToSlide([900, 400, 1e6, 1e6], size), [900, 400, 100, 100]);
  assert.equal(cutToSlide([1000, 0, 10, 10], size), null);
});

// ---- masks (docs/viewer.md "Masks in a task") ----

const runs = (counts, size = [2, 4]) => ({ size, encoding: "rle", order: "rows", counts });
const liver = { id: "m", name: "Liver", shape: "mask", min: 1, type: { value: "10200004", scheme: "SCT", meaning: "Liver" } };
const masked = { id: "t", labels: [liver, { id: "n", shape: "mask" }, { id: "a", shape: "ellipse" }] };

test("a label that is painted: its codes are read, and it has no more than one on an image", async () => {
  const { readTask } = await load();
  const [kind] = readTask(masked).labels;
  assert.deepEqual([kind.shape, kind.min, kind.max, kind.type.value, kind.shortcut], ["mask", 1, null, "10200004", "1"]);
  for (const [more, message] of [[{ min: 2 }, /min is 0 or 1/], [{ max: 3 }, /no max/], [{ type: { value: "1" } }, /label "m"\.type/], [{ laterality: "X" }, /laterality/]]) {
    assert.throws(() => readTask({ id: "t", labels: [{ ...liver, ...more }] }), (e) => e instanceof TypeError && message.test(e.message), String(message));
  }
});

test("a mask is kept and restored; one that is damaged, or of a label that isn't painted, isn't", async () => {
  const { readTask, createWork } = await load();
  const task = readTask(masked);
  const work = createWork(task, "S");
  work.setImages([image(1)]);
  const [item] = work.items;
  work.addLabel(item, { id: "1", label: "m", type: "mask", sop: "S.1.1", frame: 1, mask: runs([1, 2, 5]), source: "model", state: "suggested", by: "M 1" });
  work.changeLabel("1", { mask: runs([1, 3, 4]) });
  assert.deepEqual([item.labels[0].state, item.labels[0].edited, item.labels[0].by], ["accepted", true, "M 1"]);
  const json = work.toJson();
  const tile = { row: 0, column: 256, rows: 2, columns: 4, encoding: "rle", order: "rows", counts: [0, 8] };
  const others = [
    { mask: runs([1, 2, 4]) }, { mask: runs([8]) }, { mask: runs([1, 0, 7]) }, { mask: null }, { mask: { ...runs([1, 2, 5]), order: "columns" } }, { type: "ellipse", points: [[1, 1], [2, 2]] }, { label: "a" },
    { mask: { size: [100, 200], tiles: [tile] } }, { mask: { size: [100, 400], tiles: [] } }, { mask: { size: [100, 400], tiles: [tile] } },
  ];
  json.items[0].labels.push(...others.map((more, i) => ({ ...json.items[0].labels[0], id: `x${i}`, ...more })));
  const again = createWork(task, "S");
  again.setImages([image(1)]);
  again.restore(JSON.parse(JSON.stringify(json)));
  assert.deepEqual(again.items[0].labels.map(({ id }) => id), ["1", "x9"]);
  assert.deepEqual(again.items[0].labels[0].mask, runs([1, 3, 4]));
});

test("a model's masks are brought to the image, those of a label put together, and what doesn't fit is counted", async () => {
  const { readTask, readLabels, askFor } = await load();
  const { decodePngs } = await import("../src/labeling/mask.js");
  const task = readTask(masked);
  const { instructions, schema } = askFor(task);
  assert.match(instructions, /"m": Liver Give "polygons"|"m": Liver.*"polygons"/);
  assert.ok(schema.properties.images.items.properties.labels.items.properties.polygons);
  const sent = { id: "i", image: image(1, { columns: 8, rows: 4 }), width: 4, height: 2, columns: 8, rows: 4 };
  const read = (labels) => readLabels({ images: [{ id: "i", labels }] }, [sent], task)[0];
  // One pixel of the picture is four of the image.
  assert.deepEqual(read([{ label: "m", mask: { encoding: "rle", order: "rows", counts: [1, 1, 6] }, confidence: 0.9 }]).labels, [{ label: "m", type: "mask", mask: runs([2, 2, 6, 2, 20], [4, 8]), confidence: 0.9 }]);
  const both = read([
    { label: "m", polygons: [[[0, 0], [1, 0], [1, 1], [0, 1]]], confidence: 0.9 }, { label: "m", polygons: [[[3, 1], [4, 1], [4, 2], [3, 2]]], confidence: 0.4, note: "second" },
    { label: "n", mask: { size: [4, 8], encoding: "bits", data: new Uint8Array([1, 0, 0, 0]) } },
  ]);
  assert.deepEqual(both.labels, [{ label: "m", type: "mask", mask: runs([0, 2, 6, 2, 12, 2, 6, 2], [4, 8]), confidence: 0.4, note: "second" }, { label: "n", type: "mask", mask: runs([0, 1, 31], [4, 8]) }]);
  const wrong = [
    { label: "m" }, { label: "m", box: [0, 0, 2, 2] }, { label: "m", polygons: [[[0, 0], [1, 0]]] }, { label: "m", polygons: [[[0, 0], [90, 0], [90, 9]]] }, { label: "m", mask: { encoding: "rle", order: "rows", counts: [8] } },
    { label: "m", mask: { encoding: "rle", order: "rows", counts: [1, 1] } }, { label: "m", mask: { size: [8, 4], encoding: "rle", order: "rows", counts: [0, 32] } }, { label: "m", mask: { size: [2, 4], encoding: "png", data: "AAAA" } }, { label: "a", mask: runs([0, 8]) },
  ];
  assert.deepEqual([read(wrong).labels.length, read(wrong).refused], [0, wrong.length]);
  // Of a slide the part that was sent: 4 x 2 pixels of the picture are 16 x 8 of the base level from (512, 256), and 8 x 4 of the level from (256, 128).
  const part = { ...sent, image: image(1, { slide: true }), columns: 2048, rows: 1024, region: [512, 256, 16, 8] };
  const onSlide = (label, more = {}) => readLabels({ images: [{ id: "i", labels: [label] }] }, [{ ...part, ...more }], task)[0];
  const { middleOf, isMask, joined } = await import("../src/labeling/mask.js");
  const wanted = { size: [512, 1024], tiles: [{ row: 0, column: 256, rows: 256, columns: 256, encoding: "rle", order: "rows", counts: [128 * 256 + 2, 2, 254, 2, 127 * 256 - 4] }] };
  for (const label of [{ label: "m", mask: runs([1, 1, 6]) }, { label: "m", polygons: [[[1, 0], [2, 0], [2, 1], [1, 1]]] }]) {
    const [{ mask }] = onSlide(label, { level: [512, 1024] }).labels;
    assert.deepEqual(mask, wanted);
    assert.ok(isMask(mask));
    assert.deepEqual(middleOf(mask, part), [518, 258]);
  }
  const beside = { size: [512, 1024], tiles: [{ ...wanted.tiles[0], counts: [0, 3, 256 * 256 - 3] }, { ...wanted.tiles[0], column: 512 }] };
  assert.deepEqual(joined(wanted, beside).tiles.map(({ column, counts }) => [column, counts.slice(0, 2)]), [[256, [0, 3]], [512, [128 * 256 + 2, 2]]]);
  assert.equal(onSlide({ label: "m", polygons: [[[0, 0], [2, 0], [2, 2]]] }).refused, 1); // no level
  assert.deepEqual(onSlide({ label: "m", mask: wanted }, { region: undefined }).labels[0].mask, wanted); // what a result has
  // 2 rows of 4 grey pixels, 0 9 0 0 over 0 0 0 0, as other programs write it.
  const { deflateSync, crc32 } = require("node:zlib");
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const head = Buffer.from([0, 0, 0, 4, 0, 0, 0, 2, 8, 0, 0, 0, 0]);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.from([0, 0, 9, 0, 0, 0, 0, 0, 0, 0]))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
  const answer = await decodePngs({ images: [{ id: "i", labels: [{ label: "m", mask: { size: [2, 4], encoding: "png", data: png } }, { label: "n", mask: { size: [2, 4], encoding: "png", data: "AAAA" } }] }] });
  const [{ labels, refused }] = readLabels(answer, [sent], task);
  assert.deepEqual([labels.map((l) => [l.label, l.mask.counts]), refused], [[["m", [2, 2, 6, 2, 20]]], 1]);
});

test("masks are compared by their pixels, on a slide by tiles of one level", async () => {
  const { sharePart } = await import("../src/labeling/mask.js");
  assert.equal(sharePart(runs([0, 4, 4]), runs([2, 4, 2])), 2 / 6);
  assert.equal(sharePart(runs([0, 8]), runs([0, 8])), 1);
  assert.equal(sharePart(runs([0, 2, 6]), runs([6, 2])), 0);
  const tile = (column, counts) => ({ row: 0, column, rows: 2, columns: 4, encoding: "rle", order: "rows", counts });
  const slide = (size, ...tiles) => ({ size, tiles });
  assert.equal(sharePart(slide([2, 8], tile(0, [0, 8]), tile(4, [0, 4, 4])), slide([2, 8], tile(0, [4, 4]))), 4 / 12);
  assert.equal(sharePart(slide([2, 8], tile(0, [0, 8])), slide([4, 16], tile(0, [0, 8]))), 0);
});

test("the preset shows the tools that paint only to a task that has something to paint", async () => {
  const { readTask, presetFor } = await load();
  const of = (task, config) => presetFor(readTask(task), {}, { config }).config;
  assert.ok(of(TASK).tools.hide.includes("segment"));
  const { tools, segmentation, shortcuts } = of(masked, { segmentation: { labels: [{ id: "other" }], overlap: "replace" } });
  assert.ok(!tools.hide.includes("segment") && tools.hide.includes("segment-shape"));
  assert.deepEqual([segmentation.labels.map(({ id }) => id), segmentation.overlap], [["m", "n"], "replace"]);
  assert.deepEqual([shortcuts["segment-brush"], shortcuts["segment-eraser"]], ["D", "E"]);
  const { bindKeys } = await import("../src/config/schema.js");
  assert.deepEqual(bindKeys(shortcuts).problems, []);
});
