"use strict";
// The documents window (src/viewer/documents-window.js): list, count, follow the active pane's study, close with the viewer.
const test = require("node:test");
const assert = require("node:assert/strict");
globalThis.DVDateFormat = require("../src/viewer/date-format.js"); // a classic script of the page, a global there
const DVDocumentsWindow = require("../src/viewer/documents-window.js");

const PDF_CLASS = "1.2.840.10008.5.1.4.1.1.104.1";
const SC_CLASS = "1.2.840.10008.5.1.4.1.1.7";
const patientA = { PatientID: "SYN-A", PatientName: "SYNTHETIC^ALPHA", PatientBirthDate: "19700101" };
const patientB = { PatientID: "SYN-B", PatientName: "SYNTHETIC^BRAVO", PatientBirthDate: "19800202" };

function inst(study, series, sop, kind, extra = {}) {
  return { studyInstanceUID: study, seriesInstanceUID: series, sopInstanceUID: sop, kind, modality: extra.modality || "", sopClassUID: extra.sopClassUID || "" };
}
function entry(study, patient, parts, raw = []) {
  return {
    studyInstanceUID: study,
    metadata: { ...patient, StudyInstanceUID: study, StudyDescription: "CT CHEST SYNTHETIC", StudyDate: "20261101", series: raw },
    seriesList: parts,
  };
}
function twoDocsStudy(study = "1.1", patient = patientA) {
  return entry(study, patient, [
    { seriesInstanceUID: `${study}.1`, seriesDescription: "Series 1", instances: [inst(study, `${study}.1`, `${study}.1.1`, "image", { modality: "CT" })] },
    { seriesInstanceUID: `${study}.5`, seriesDescription: "Report", instances: [inst(study, `${study}.5`, `${study}.5.1`, "pdf", { sopClassUID: PDF_CLASS })] },
    { seriesInstanceUID: `${study}.7`, seriesDescription: "Scan", instances: [inst(study, `${study}.7`, `${study}.7.1`, "image", { modality: "SC", sopClassUID: SC_CLASS })] },
  ]);
}

// A document just big enough for the window's builder.
function fakeNode(tag) {
  const n = { tag, attrs: {}, children: [], handlers: {}, _text: "" };
  n.setAttribute = (k, v) => { n.attrs[k] = String(v); };
  n.appendChild = (c) => { n.children.push(c); return c; };
  n.addEventListener = (t, f) => { n.handlers[t] = f; };
  Object.defineProperty(n, "textContent", { get: () => n._text, set: (v) => { n._text = String(v); n.children = []; } });
  return n;
}
function fakeDocument() {
  return { title: "", head: fakeNode("head"), body: fakeNode("body"), createElement: fakeNode };
}
function collect(node, out = []) {
  out.push(node);
  node.children.forEach((c) => collect(c, out));
  return out;
}

function harness({ studies, active, current, blocked = false }) {
  const entries = new Map(studies.map((e) => [e.studyInstanceUID, e]));
  const grid = { activeController: { studyEntry: entries.get(active) }, currentStudyUid: current, onStudyContext: null };
  const opened = [];
  const popups = [];
  const win = {
    open(url, name) {
      opened.push(name);
      if (blocked) return null;
      const p = { name, closed: false, document: fakeDocument(), focus() {}, addEventListener(t, f) { this[`on${t}`] = f; }, close() { this.closed = true; this.onpagehide && this.onpagehide(); } };
      popups.push(p);
      return p;
    },
  };
  const requests = [];
  const source = { wsRequest: async (action, payload) => { requests.push({ action, payload }); return action === "studies.pdf" ? { dataBytes: new Uint8Array([37, 80]) } : { dataBytes: new Uint8Array(0) }; } };
  const status = [];
  const button = { hidden: true, textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } };
  const api = DVDocumentsWindow.create({ win, grid, studyStore: { getEntry: (uid) => entries.get(uid) || null }, source, button, setStatus: (m) => status.push(m) });
  return { api, grid, entries, opened, popups, status, button, requests, setActive: (uid) => { grid.activeController = { studyEntry: entries.get(uid) }; grid.onStudyContext(); }, setCurrent: (uid) => { grid.currentStudyUid = uid; grid.onStudyContext(); } };
}

test("PDF and Secondary Capture both list, in series order, with their titles", () => {
  const list = DVDocumentsWindow.listDocuments(twoDocsStudy());
  assert.deepEqual(list.map((d) => [d.kind, d.title, d.sopInstanceUID]), [["pdf", "Report", "1.1.5.1"], ["sc", "Scan", "1.1.7.1"]]);
});

test("a study of plain images has no documents; a title can come from the object itself", () => {
  const plain = entry("2.1", patientA, [{ seriesInstanceUID: "2.1.1", seriesDescription: "CT", instances: [inst("2.1", "2.1.1", "2.1.1.1", "image", { modality: "CT" })] }]);
  assert.deepEqual(DVDocumentsWindow.listDocuments(plain), []);
  const titled = entry("2.2", patientA,
    [{ seriesInstanceUID: "2.2.1", seriesDescription: "Series 5", instances: [inst("2.2", "2.2.1", "2.2.1.1", "pdf")] }],
    [{ SeriesInstanceUID: "2.2.1", instances: [{ SOPInstanceUID: "2.2.1.1", DocumentTitle: "Consent form" }] }]);
  assert.equal(DVDocumentsWindow.listDocuments(titled)[0].title, "Consent form");
  assert.deepEqual(DVDocumentsWindow.listDocuments(null), []);
});

test("N counts what the list shows: an object in two parts is one row, and the button says it", () => {
  const dup = twoDocsStudy();
  dup.seriesList.push({ seriesInstanceUID: "1.1.5", seriesDescription: "Report again", instances: [dup.seriesList[1].instances[0]] });
  const h = harness({ studies: [dup], active: "1.1", current: "1.1" });
  h.api.update();
  assert.equal(h.api.count(), 2);
  assert.equal(h.api.list().length, 2);
  assert.equal(h.button.textContent, "Documents (2)");
  assert.equal(h.button.hidden, false);
  h.api.open();
  const rows = collect(h.popups[0].document.body).filter((n) => n.tag === "section");
  assert.equal(rows.length, 2);
});

test("no documents: the button is hidden and nothing opens", () => {
  const plain = entry("2.1", patientA, [{ seriesInstanceUID: "2.1.1", instances: [inst("2.1", "2.1.1", "2.1.1.1", "image", { modality: "CT" })] }]);
  const h = harness({ studies: [plain], active: "2.1", current: "2.1" });
  h.api.update();
  assert.equal(h.button.hidden, true);
  assert.equal(h.api.open(), false);
  assert.deepEqual(h.opened, []);
});

test("the window is named with patient and study, lists both documents and asks for their bytes", async () => {
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
  h.api.update();
  assert.equal(h.api.open(), true);
  const doc = h.popups[0].document;
  assert.match(doc.title, /SYNTHETIC ALPHA/);
  assert.match(doc.title, /CT CHEST SYNTHETIC/);
  assert.match(doc.title, /2026-11-01/);
  assert.match(h.opened[0], /^dv-documents-1-1$/);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.requests.map((r) => r.action).sort(), ["studies.pdf", "studies.render"]);
  assert.equal(h.requests.find((r) => r.action === "studies.pdf").payload.sopInstanceUID, "1.1.5.1");
});

test("a blocked popup is said so and the viewer goes on", () => {
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1", blocked: true });
  h.api.update();
  assert.equal(h.api.open(), false);
  assert.equal(h.api.isOpen(), false);
  assert.match(h.status.join(), /blocked/);
  assert.equal(h.button.hidden, false);
});

test("a second click focuses the open window instead of opening another", () => {
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
  h.api.update();
  h.api.open();
  h.api.open();
  assert.equal(h.opened.length, 1);
});

test("close() closes the window; a window the user closed is forgotten", () => {
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
  h.api.update();
  h.api.open();
  h.api.close();
  assert.equal(h.popups[0].closed, true);
  assert.equal(h.api.isOpen(), false);
  h.api.open();
  h.popups[1].closed = true;
  assert.equal(h.api.isOpen(), false);
  h.api.open();
  assert.equal(h.popups.length, 3);
});

test("changing the active pane to another study closes the window before anything else is drawn", () => {
  const h = harness({ studies: [twoDocsStudy("1.1"), twoDocsStudy("3.1")], active: "1.1", current: "1.1" });
  h.api.update();
  h.api.open();
  h.setActive("3.1");
  assert.equal(h.popups[0].closed, true);
  assert.equal(h.api.isOpen(), false);
  assert.equal(h.button.textContent, "Documents (2)"); // the new study's own documents, a click away
});

test("another opened study closes the window, even while the panes still show the old study", () => {
  const h = harness({ studies: [twoDocsStudy("1.1"), twoDocsStudy("3.1")], active: "1.1", current: "1.1" });
  h.api.update();
  h.api.open();
  h.setCurrent("3.1");
  assert.equal(h.popups[0].closed, true);
});

test("a pane of another patient lists nothing and closes the window", () => {
  const other = twoDocsStudy("9.1", patientB);
  const h = harness({ studies: [twoDocsStudy("1.1"), other], active: "1.1", current: "1.1" });
  h.api.update();
  h.api.open();
  h.setActive("9.1");
  assert.equal(h.popups[0].closed, true);
  assert.equal(h.api.count(), 0);
  assert.equal(h.button.hidden, true);
  assert.equal(h.api.open(), false);
});

test("a prior of the same patient is the active pane's study: its documents, not the opened study's", () => {
  const prior = twoDocsStudy("4.1");
  prior.seriesList = prior.seriesList.slice(0, 2);
  const h = harness({ studies: [twoDocsStudy("1.1"), prior], active: "4.1", current: "1.1" });
  h.api.update();
  assert.equal(h.api.count(), 1);
  assert.equal(h.api.list()[0].studyInstanceUID, "4.1");
});

test("init builds the page's window and the page's pagehide closes it", () => {
  const listeners = {};
  const saved = {};
  const set = (k, v) => { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); globalThis[k] = v; };
  const popup = { closed: false, document: fakeDocument(), focus() {}, addEventListener() {}, close() { this.closed = true; } };
  const button = { hidden: true, addEventListener() {}, textContent: "" };
  set("document", { getElementById: (id) => (id === "btn-documents" ? button : null) });
  set("addEventListener", (t, f) => { listeners[t] = f; });
  set("open", () => popup);
  try {
    const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
    const page = DVDocumentsWindow.init({ grid: h.grid, studyStore: { getEntry: (u) => h.entries.get(u) }, source: { wsRequest: async () => ({ dataBytes: new Uint8Array(0) }) }, setStatus() {} });
    assert.equal(button.textContent, "Documents (2)");
    assert.equal(page.open(), true);
    listeners.pagehide();
    assert.equal(popup.closed, true);
    assert.equal(page.isOpen(), false);
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k]) Object.defineProperty(globalThis, k, saved[k]);
      else delete globalThis[k];
    }
  }
});

test("samePatient: ID and birth date, names only without an ID", () => {
  assert.equal(DVDocumentsWindow.samePatient(patientA, { ...patientA, PatientName: "OTHER^SPELLING" }), true);
  assert.equal(DVDocumentsWindow.samePatient(patientA, patientB), false);
  assert.equal(DVDocumentsWindow.samePatient(patientA, { ...patientA, PatientBirthDate: "19700102" }), false);
  assert.equal(DVDocumentsWindow.samePatient({ PatientName: "X" }, { PatientName: "X" }), true);
  assert.equal(DVDocumentsWindow.samePatient({ PatientName: "X" }, { PatientName: "Y" }), false);
  assert.equal(DVDocumentsWindow.samePatient(null, patientA), false);
});
