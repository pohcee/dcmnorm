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
