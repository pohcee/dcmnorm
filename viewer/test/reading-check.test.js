"use strict";
// What a reading protocol is held to, and its text for an agent (src/reading/).
const test = require("node:test");
const assert = require("node:assert/strict");

const protocol = (change = {}) => ({
  type: "dcmnorm-reading-protocol",
  version: 1,
  id: "ct-4d-lung",
  name: "4D CT of the lungs",
  match: { modalities: ["CT"], overTime: true },
  review: { status: "draft" },
  marks: { target: { label: "target", structure: "^(gtv|tumou?r)", else: "ask" }, lungs: { structure: "lungs?", else: "middle" } },
  steps: [
    {
      id: "watch", title: "Watch it move", needs: ["target", "time"],
      hang: { layout: "1x2", panes: [{ study: "current", modality: "CT", view: "coronal", look: { window: { center: -600, width: 1500, unit: "HU" } } }, { study: "current", sameSeriesAs: 0, view: "sagittal" }] },
      panes: [{ at: { mark: "target", centered: true }, zoom: 2, time: 0 }, { at: { mark: "lungs", offsetMm: -40 }, time: "farthest" }],
      outlines: "mark", play: [{ pane: 0, fps: 5 }],
      guide: { say: "Which way does it go?", why: "It matters.", sources: [{ title: "A review", url: "https://example.org/20060102/1.2.3.4.5.6.7.8" }] },
    },
    { id: "measure", title: "Measure", hang: { layout: "1x1", panes: [{ study: "current", view: "axial" }] }, ask: { measure: "length", pane: 0 }, scroll: { pane: 0, mark: "lungs", mm: [120, -80] }, report: { findings: "[site], [diameter]", impression: "" } },
  ],
  ...change,
});
const step = (change) => protocol({ steps: [{ ...protocol().steps[0], ...change }] });

test("a whole protocol is right, as an object and as text", async () => {
  const { validate, read } = await import("../src/reading/index.js");
  assert.deepEqual(validate(protocol()), { valid: true, errors: [] });
  assert.deepEqual(read(JSON.stringify(protocol())), protocol());
});

test("each thing that is wrong is named", async () => {
  const { validate } = await import("../src/reading/index.js");
  const says = (given, pattern) => {
    const { valid, errors } = validate(given);
    assert.equal(valid, false);
    assert.match(errors.join("\n"), pattern);
  };
  says(null, /is an object/);
  says({ type: "other" }, /not a reading protocol/);
  says(protocol({ version: 2 }), /newer version/);
  says(protocol({ steps: [] }), /steps must be a list/);
  says(protocol({ author: "x" }), /author is not known/);
  says(protocol({ marks: { target: { structure: "(" }, lungs: {} } }), /regular expression/);
  says(protocol({ steps: [protocol().steps[0], protocol().steps[0]] }), /another step has the id watch/);
  says(step({ needs: ["contrast"] }), /needs contrast/);
  says(step({ hang: { layout: "9x9", panes: [] } }), /step 1: .*layout/);
  says(step({ hang: { ...protocol().steps[0].hang, auto: true } }), /hang has no auto/);
  says(step({ play: [{ pane: 4 }] }), /there is no pane 4/);
  says(step({ panes: [{ at: { mark: "nodule" } }] }), /there is no mark nodule/);
  says(step({ ask: {} }), /a measure or a mark/);
  says(step({ guide: { say: "x", sources: [{ title: "y", url: "javascript:alert(1)" }] } }), /https address/);
});

test("nothing of a patient gets in", async () => {
  const { validate, read } = await import("../src/reading/index.js");
  for (const say of ["As in 1.3.6.1.4.1.14519.5.2.1", "Compare with 2024-03-05", "Since 20240305"]) assert.match(validate(step({ guide: { say } })).errors.join(), /can't be in a protocol/, say);
  for (const say of ["More than 5 mm, in 10 phases", "Version 2.1.3", "1500 HU wide"]) assert.equal(validate(step({ guide: { say } })).valid, true, say);
  assert.throws(() => read("{"), { code: "not-a-reading-protocol" });
  assert.throws(() => read({}), { code: "not-a-reading-protocol" });
});

test("the text for an agent has every step, what to wait for, and that it is a draft", async () => {
  const { toSkill } = await import("../src/reading/index.js");
  const text = toSkill(protocol());
  assert.match(text, /^---\nname: ct-4d-lung\ndescription: "Steps to read/);
  for (const part of ["Draft. Not reviewed by a radiologist.", "### 1. Watch it move", "lung window, at the target", "Play pane 1.", "Needs: target, time.", "### 2. Measure", "The reader measures (length) in pane 1. Wait for it.", "Never guess", "from 120 to -80 mm around the lungs"]) assert.ok(text.includes(part), part);
  assert.match(toSkill(protocol({ review: { status: "reviewed", by: "A. Reader" } })), /Reviewed by A\. Reader\./);
});

test("the viewer's own protocols are right, drafts, and name their sources", async () => {
  const { BUILTIN } = await import("../src/reading/builtin.js");
  const { validate } = await import("../src/reading/index.js");
  assert.deepEqual(BUILTIN.map((p) => [p.id, p.steps.length]), [["4d-lung-ct", 8], ["chest-x-ray-two-views", 8]]);
  for (const protocol of BUILTIN) {
    assert.deepEqual(validate(protocol).errors, []);
    assert.equal(protocol.review.status, "draft");
    assert.ok(protocol.steps.every((step) => step.guide.say));
    for (const { url } of protocol.steps.flatMap((step) => step.guide.sources || [])) assert.match(url, /^https:\/\//);
  }
});
