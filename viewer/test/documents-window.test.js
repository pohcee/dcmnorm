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
  return { studyInstanceUID: study, seriesInstanceUID: series, sopInstanceUID: sop, kind, modality: "", sopClassUID: "", ...extra };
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
    { seriesInstanceUID: `${study}.7`, seriesDescription: "Scan", instances: [inst(study, `${study}.7`, `${study}.7.1`, "image", { modality: "SC", sopClassUID: SC_CLASS, conversionType: "SD" })] },
  ]);
}

// A document just big enough for the window's builder.
function fakeNode(tag) {
  const n = { tag, attrs: {}, children: [], handlers: {}, _text: "" };
  n.setAttribute = (k, v) => { n.attrs[k] = String(v); };
  n.querySelectorAll = () => [];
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

function harness({ studies, active, current, blocked = false, samePatient, events }) {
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
  if (samePatient) source.samePatient = samePatient;
  const status = [];
  const button = { hidden: true, textContent: "", handlers: {}, addEventListener(t, f) { this.handlers[t] = f; } };
  const api = DVDocumentsWindow.create({ win, grid, studyStore: { getEntry: (uid) => entries.get(uid) || null }, source, button, setStatus: (m) => status.push(m), events });
  return { api, source, grid, entries, opened, popups, status, button, requests, setActive: (uid) => { grid.activeController = { studyEntry: entries.get(uid) }; grid.onStudyContext(); }, setCurrent: (uid) => { grid.currentStudyUid = uid; grid.onStudyContext(); } };
}

test("a window that closes is empty at once, also one that the browser closes later, and one with another page in it closes", () => {
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
  h.api.open();
  const [p] = h.popups;
  assert.match(p.document.title, /ALPHA/);
  p.close = () => {};
  h.api.close();
  assert.equal(p.document.title, "");
  assert.deepEqual(collect(p.document.body).length, 1);
  h.api.open();
  const other = h.popups[1];
  Object.defineProperty(other, "document", { get: () => { throw new Error("another origin"); } });
  h.api.close();
  assert.equal(other.closed, true);
});

test("PDF and Secondary Capture both list, in series order, with their titles", () => {
  const list = DVDocumentsWindow.listDocuments(twoDocsStudy());
  assert.deepEqual(list.map((d) => [d.kind, d.title, d.sopInstanceUID]), [["pdf", "Report", "1.1.5.1"], ["sc", "Scan", "1.1.7.1"]]);
});

test("a slice saved as Secondary Capture is no document, unless the host calls it one", () => {
  const study = twoDocsStudy();
  const uid = "1.1.9";
  study.seriesList.push({ seriesInstanceUID: uid, seriesDescription: "TRAM", instances: [1, 2, 3].map((n) => inst("1.1", uid, `${uid}.${n}`, "image", { modality: "MR", sopClassUID: SC_CLASS })) });
  study.metadata.series.push({ SeriesInstanceUID: uid, instances: [1, 2, 3].map((n) => ({ SOPInstanceUID: `${uid}.${n}`, ImagePositionPatient: `0\\0\\${n}`, ImageOrientationPatient: "1\\0\\0\\0\\1\\0" })) });
  const h = harness({ studies: [study], active: "1.1", current: "1.1" });
  h.api.update();
  assert.deepEqual(h.api.list().map((d) => d.title), ["Report", "Scan"]);
  h.source.instanceState = (_, sop) => ({ state: "complete", ...(sop === `${uid}.2` ? { title: "Map" } : {}) });
  h.api.update();
  assert.deepEqual(h.api.list().map((d) => d.title), ["Report", "Scan", "Map"]);
  // One position says nothing of many frames: a captured image, which the window can list.
  study.metadata.series.at(-1).instances[2].NumberOfFrames = 3;
  const [, , , ...slices] = DVDocumentsWindow.listDocuments(study);
  assert.deepEqual(slices.map((d) => [!!d.isSlice, !!d.isCapture]), [[true, true], [false, true]]);
});

test("a Secondary Capture is a document when its file or the host says so", () => {
  const isDocument = (extra, description = "Series 9") => {
    const study = entry("1.1", patientA, [{ seriesInstanceUID: "1.1.9", seriesDescription: description, instances: [inst("1.1", "1.1.9", "1.1.9.1", "image", { modality: "CT", sopClassUID: SC_CLASS, ...extra })] }]);
    return !DVDocumentsWindow.listDocuments(study)[0].isCapture;
  };
  assert.equal(isDocument({}), false);
  assert.equal(isDocument({ conversionType: "WSD" }), false);
  assert.equal(isDocument({ conversionType: "SD" }), true);
  assert.equal(isDocument({ conversionType: ["SD"] }), true);
  assert.equal(isDocument({ modality: "DOC" }), true);
  for (const name of ["Dose Report", "DOSE_INFO", "Patient Protocol", "Scanned page", "Consent form", "ORDER-FORM", "Worksheet", "Referral", "Clinical history", "Questionnaire", "Informe de dosis", "Relatório de dose", "Relato\u0301rio de dose", "Compte rendu"]) assert.equal(isDocument({ conversionType: "WSD" }, name), true, name);
  for (const name of ["3D MIP", "Report Figures", "Report", "Deformity", "Transform", "Low Dose Chest MIP", "Dose map", "History", "Form", "CT scan"]) assert.equal(isDocument({ conversionType: "WSD" }, name), false, name);
  const screen = ["DERIVED", "SECONDARY", "SCREEN SAVE"];
  assert.equal(isDocument({ imageType: screen }, "Dose Report"), true);
  // A rendering is none for a word in its name; Conversion Type still counts.
  for (const imageType of [["DERIVED", "SECONDARY", "OTHER", "CSA VRT"], "DERIVED\\SECONDARY\\MIP", "DERIVED\\SECONDARY\\3D\\VOLR"]) {
    assert.equal(isDocument({ imageType }, "Dose Report"), false, String(imageType));
    assert.equal(isDocument({ imageType, conversionType: "SD" }, "Dose Report"), true);
  }
});

// Study 1.1 with `count` pictures of a workstation.
function withCaptures(count) {
  const study = twoDocsStudy();
  const uid = "1.1.9";
  study.seriesList.push({ seriesInstanceUID: uid, seriesDescription: "3D MIP", instances: Array.from({ length: count }, (_, i) => inst("1.1", uid, `${uid}.${i + 1}`, "image", { modality: "CT", sopClassUID: SC_CLASS, conversionType: "WSD" })) });
  return study;
}

test("captured images aren't counted, and are listed after the documents while the reader wants them", () => {
  const h = harness({ studies: [withCaptures(40)], active: "1.1", current: "1.1" });
  h.api.update();
  assert.equal(h.button.textContent, "Documents (2)");
  h.api.open();
  const doc = h.popups[0].document;
  doc.getElementById = () => ({ focus() {} });
  const all = (tag) => collect(doc.body).filter((n) => n.tag === tag);
  assert.equal(all("section").length, 2);
  assert.match(all("span").map((n) => n.textContent).join(), /Show captured images \(40\)/);
  const tick = (on) => { const [box] = all("input"); box.checked = on; box.handlers.change(); };
  tick(true);
  assert.equal(all("section").length, 42);
  assert.match(all("h2")[0].textContent, /Report/);
  assert.equal(all("input")[0].checked, true);
  assert.equal(h.button.textContent, "Documents (2)");
  h.api.update();
  assert.equal(all("section").length, 42, "an update leaves the choice");
  tick(false);
  assert.equal(all("section").length, 2);
  tick(true);
  h.api.close();
  h.api.open();
  assert.equal(collect(h.popups[1].document.body).filter((n) => n.tag === "section").length, 2, "off in a new window");
});

test("only captured images: no button, and a title of the host's makes one a document", () => {
  const study = withCaptures(3);
  study.seriesList = study.seriesList.slice(-1);
  const h = harness({ studies: [study], active: "1.1", current: "1.1" });
  h.api.update();
  assert.equal(h.button.hidden, true);
  h.source.instanceState = (_, sop) => ({ state: "complete", ...(sop === "1.1.9.2" ? { order: 0 } : {}) });
  h.api.update();
  assert.equal(h.button.textContent, "Documents (1)");
});

test("a report that was stored as a Secondary Capture is a report: listed, and no image", () => {
  const { buildSeriesList } = require("../src/viewer/study-store.js");
  const header = { SOPInstanceUID: "1.1.6.1", SOPClassUID: SC_CLASS, Rows: 128, Columns: 128, ConversionType: "WSD", ImageType: "ORIGINAL\\PRIMARY\\OTHER\\CSA REPORT", ValueType: "CONTAINER", ContentSequence: [{ ValueType: "TEXT", TextValue: "words" }] };
  const kindOf = (instance) => buildSeriesList({ StudyInstanceUID: "1.1", series: [{ SeriesInstanceUID: "1.1.6", Modality: "SR", SeriesDescription: "Dose Report", instances: [instance] }] })[0];
  const series = kindOf(header);
  assert.deepEqual([series.imageCount, series.srCount], [0, 1]);
  assert.deepEqual(DVDocumentsWindow.listDocuments(entry("1.1", patientA, [series])).map((d) => [d.kind, d.title, d.isCapture]), [["sr", "Dose Report", undefined]]);
  // The series has the attributes of its first object: a picture beside the report is one all the same.
  const { ContentSequence, ValueType, ...picture } = { ...header, SOPInstanceUID: "1.1.6.2" };
  const both = buildSeriesList({ StudyInstanceUID: "1.1", series: [{ ...header, SeriesInstanceUID: "1.1.6", Modality: "SR", instances: [header, picture] }] });
  assert.deepEqual(both.flatMap((part) => part.instances.map((i) => i.kind)).sort(), ["image", "sr"]);
  // Without content it is the picture that it has; another report isn't in the window.
  assert.equal(kindOf({ ...header, ContentSequence: [] }).imageCount, 1);
  assert.equal(kindOf({ ...header, ValueType: "" }).imageCount, 1);
  assert.deepEqual(DVDocumentsWindow.listDocuments(entry("1.1", patientA, [kindOf({ ...header, SOPClassUID: "1.2.840.10008.5.1.4.1.1.88.67" })])), []);
});

test("a report whose header is corrected is drawn again in the open window", () => {
  const study = entry("1.1", patientA, [{ seriesInstanceUID: "1.1.6", seriesDescription: "Dose Report", instances: [inst("1.1", "1.1.6", "1.1.6.1", "sr", { sopClassUID: SC_CLASS })] }]);
  let words = "first";
  const { findInstanceMetadataInStudy, vcRenderSrDocument } = globalThis.DV;
  Object.assign(globalThis.DV, { findInstanceMetadataInStudy: () => ({}), vcRenderSrDocument: () => words });
  try {
    const h = harness({ studies: [study], active: "1.1", current: "1.1" });
    h.api.open();
    const shown = () => collect(h.popups[0].document.body).find((n) => n.attrs.class === "doc-report").innerHTML;
    assert.equal(shown(), "first");
    words = "corrected";
    h.api.update();
    assert.equal(shown(), "corrected");
  } finally {
    Object.assign(globalThis.DV, { findInstanceMetadataInStudy, vcRenderSrDocument });
  }
});

test("the host's own titles and order: given ones first, in their order, the rest as they were", () => {
  const study = twoDocsStudy();
  study.seriesList.push({ seriesInstanceUID: "1.1.8", seriesDescription: "Letter", instances: [inst("1.1", "1.1.8", "1.1.8.1", "pdf", { sopClassUID: PDF_CLASS })] });
  const h = harness({ studies: [study], active: "1.1", current: "1.1" });
  const told = { "1.1.8.1": { title: "Referral", order: 1 }, "1.1.7.1": { order: 0 }, "1.1.5.1": {} };
  h.source.instanceState = (_, sop) => ({ state: "complete", ...told[sop] });
  const titles = () => { h.api.update(); return h.api.list().map((d) => d.title); };
  assert.deepEqual(titles(), ["Scan", "Referral", "Report"]);
  h.api.open();
  const heads = () => collect(h.popups[0].document.body).filter((n) => n.tag === "h2").map((n) => n.textContent).join("|");
  assert.match(heads(), /Scan.*Referral.*Report/);
  told["1.1.8.1"] = { title: "Referral, corrected", order: 1 };
  told["1.1.5.1"] = { order: 1 }; // the same order: as in the study
  assert.deepEqual(titles(), ["Scan", "Report", "Referral, corrected"]);
  assert.match(heads(), /Scan.*Report.*Referral, corrected/, "an open window follows");
  told["1.1.7.1"] = { order: 5 }; // the order alone
  titles();
  assert.match(heads(), /Report.*Referral, corrected.*Scan/);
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

test("another study's documents: only as provably the same patient's, as in a pane", () => {
  const button = (change, current = {}) => {
    const h = harness({
      studies: [twoDocsStudy("1.1", { ...patientA, ...change }), entry("1.2", { ...patientA, ...current }, [])],
      active: "1.1", current: "1.2",
    });
    h.api.update();
    return !h.button.hidden;
  };
  assert.equal(button({}), true);
  assert.equal(button({ PatientName: "OTHER^SPELLING" }), true);
  assert.equal(button({ PatientBirthDate: "19700102" }), false);
  assert.equal(button({ PatientBirthDate: "" }, { PatientBirthDate: "" }), false);
  assert.equal(button({ PatientID: "" }, { PatientID: "" }), false);
  assert.equal(button({ IssuerOfPatientID: "X" }, { IssuerOfPatientID: "Y" }), false);
  assert.equal(button({ IssuerOfPatientID: "X" }), true);
});

test("another study's documents, from a source that knows whose studies they are", () => {
  const shown = (named, change) => {
    const studies = [twoDocsStudy("1.1", { ...patientA, ...change }), entry("1.2", patientA, [])];
    const samePatient = (open, uid) => open === "1.2" && named.includes(uid);
    const h = harness({ studies, active: "1.1", current: "1.2", samePatient });
    h.api.update();
    return !h.button.hidden;
  };
  assert.equal(shown(["1.1"], { PatientID: "SYN-Z", PatientBirthDate: "" }), true);
  assert.equal(shown([], {}), false);
});

test("the open study's own documents are there whatever its header lacks", () => {
  const h = harness({ studies: [twoDocsStudy("1.1", {})], active: "1.1", current: "1.1" });
  h.api.update();
  assert.equal(h.button.hidden, false);
});

// ---- the fix round: teardown, stale loads, styles, frames, a document that joins -------------------------------------

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

// A harness whose requests wait for the test, with a popup that has a stylesheet class and an observer.
function heldHarness(studies, { observer = true } = {}) {
  const h = harness({ studies, active: studies[0].studyInstanceUID, current: studies[0].studyInstanceUID });
  h.grid.onStudyContext = null; // the harness' own controller is not under test here
  const held = [];
  const pending = [];
  const observers = [];
  const sheets = [];
  const blobs = { made: [], revoked: [] };
  const views = [];
  const source = {
    wsRequest(action, payload) {
      const d = deferred();
      held.push({ action, payload, d });
      return d.promise;
    },
  };
  // Rebuild the controller over the held source and a richer popup.
  const popups = [];
  const win = {
    open(url, name) {
      const p = {
        name, closed: false, document: Object.assign(fakeDocument(), { adoptedStyleSheets: [] }), listeners: new Map(),
        focus() {}, close() { this.closed = true; },
        addEventListener(t, f) { this.listeners.set(t, f); },
        removeEventListener(t, f) { if (this.listeners.get(t) === f) this.listeners.delete(t); },
        CSSStyleSheet: function CSSStyleSheet() { this.css = ""; this.replaceSync = (c) => { this.css = c; }; sheets.push(this); },
      };
      if (observer) {
        p.IntersectionObserver = function IO(cb) {
          this.cb = cb; this.watched = new Set(); this.disconnected = false;
          this.observe = (n) => this.watched.add(n);
          this.unobserve = (n) => this.watched.delete(n);
          this.disconnect = () => { this.disconnected = true; this.watched.clear(); };
          observers.push(this);
        };
      }
      popups.push(p);
      return p;
    },
  };
  const button = { hidden: true, style: {}, textContent: "", handlers: new Map(), addEventListener(t, f) { this.handlers.set(t, f); }, removeEventListener(t, f) { if (this.handlers.get(t) === f) this.handlers.delete(t); } };
  const events = { map: new Map(), addEventListener(t, f) { this.map.set(t, f); }, removeEventListener(t, f) { if (this.map.get(t) === f) this.map.delete(t); } };
  const api = DVDocumentsWindow.create({ win, grid: h.grid, studyStore: { getEntry: (u) => h.entries.get(u) || null }, source, button, setStatus() {}, events });
  return { ...h, api, held, popups, observers, sheets, blobs, views, button, events, pending, win };
}

function withGlobals(fn) {
  const saved = {};
  const set = (k, v) => { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  const blobs = { made: [], revoked: [] };
  const views = [];
  const realURL = globalThis.URL;
  const URLStub = Object.assign(function URL(...a) { return new realURL(...a); }, {
    createObjectURL: () => { const u = `blob:x/${blobs.made.length}`; blobs.made.push(u); return u; },
    revokeObjectURL: (u) => blobs.revoked.push(u),
  });
  set("URL", URLStub);
  set("DVPdfDocument", { PdfView: function PdfView() { this.closed = false; this.opened = null; this.open = (b) => { this.opened = b; return globalThis.DVPdfDocument.gate || Promise.resolve(); }; this.close = () => { this.closed = true; }; views.push(this); } });
  return Promise.resolve(fn({ blobs, views })).finally(() => {
    for (const k of Object.keys(saved)) { if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k]; }
  });
}

const BYTES = new Uint8Array([1, 2, 3]);
const answer = (item, value = { dataBytes: BYTES, mimeType: "image/jpeg" }) => item.d.resolve(value);

test("a PDF still loading when the study changes is never drawn", () => withGlobals(async ({ views, blobs }) => {
  const h = heldHarness([twoDocsStudy("1.1"), twoDocsStudy("3.1", patientA)]);
  h.api.update();
  h.api.open();
  const pdf = h.held.find((r) => r.action === "studies.pdf");
  h.setActive("3.1");
  assert.equal(h.popups[0].closed, true);
  answer(pdf, { dataBytes: BYTES });
  await tick();
  assert.equal(views.length, 0, "no PdfView made for the old study");
  assert.deepEqual(blobs.made, []);
}));

test("an image still loading when the study changes makes no blob URL and draws nothing", () => withGlobals(async ({ blobs }) => {
  const h = heldHarness([twoDocsStudy("1.1"), twoDocsStudy("3.1", patientA)], { observer: false });
  h.api.update();
  h.api.open();
  const image = h.held.find((r) => r.action === "studies.render");
  h.setActive("3.1");
  answer(image);
  await tick();
  assert.deepEqual(blobs.made, []);
  const imgs = collect(h.popups[0].document.body).filter((n) => n.tag === "img");
  assert.equal(imgs.length, 0);
}));

test("a PDF that finishes opening after the window went is closed, and its late error is ignored", () => withGlobals(async ({ views }) => {
  const h = heldHarness([twoDocsStudy("1.1"), twoDocsStudy("3.1", patientA)]);
  h.api.update();
  h.api.open();
  const stale = deferred();
  globalThis.DVPdfDocument.gate = stale.promise;
  answer(h.held.find((r) => r.action === "studies.pdf"), { dataBytes: BYTES });
  await tick();
  assert.equal(views.length, 1);
  h.api.close();
  assert.equal(views[0].closed, true);
  stale.reject(new Error("late"));
  await tick();
  assert.equal(collect(h.popups[0].document.body).some((n) => /can't be shown/.test(n._text)), false);
}));

test("blob URLs are revoked on close and on a change of study", () => withGlobals(async ({ blobs }) => {
  const h = heldHarness([twoDocsStudy("1.1"), twoDocsStudy("3.1", patientA)], { observer: false });
  h.api.update();
  h.api.open();
  answer(h.held.find((r) => r.action === "studies.render"));
  await tick();
  assert.equal(blobs.made.length, 1);
  h.api.close();
  assert.deepEqual(blobs.revoked, blobs.made);
  h.api.open();
  const again = h.held.filter((r) => r.action === "studies.render")[1];
  answer(again);
  await tick();
  assert.equal(blobs.made.length, 2);
  h.setActive("3.1");
  assert.deepEqual(blobs.revoked.sort(), blobs.made.slice().sort());
}));

test("the window's styles are a constructed stylesheet of the popup, never a <style> element", () => withGlobals(async () => {
  const h = heldHarness([twoDocsStudy("1.1")]);
  h.api.update();
  h.api.open();
  const doc = h.popups[0].document;
  assert.equal(collect(doc.head).some((n) => n.tag === "style"), false);
  assert.equal(collect(doc.body).some((n) => n.tag === "style"), false);
  assert.equal(h.sheets.length, 1);
  assert.match(h.sheets[0].css, /doc-pdf/);
  assert.deepEqual(doc.adoptedStyleSheets, [h.sheets[0]]);
}));

function framesStudy(frames) {
  const e = entry("5.1", patientA, [
    { seriesInstanceUID: "5.1.7", seriesDescription: "Scanned pages", instances: [{ ...inst("5.1", "5.1.7", "5.1.7.1", "image", { modality: "SC", sopClassUID: SC_CLASS }), numberOfFrames: String(frames) }] },
  ]);
  return e;
}

test("a multi-frame Secondary Capture shows every frame, each read when it comes near the visible part", () => withGlobals(async ({ blobs }) => {
  const h = heldHarness([framesStudy(3)]);
  h.api.update();
  assert.equal(h.api.list()[0].frames, 3);
  assert.equal(h.api.count(), 1, "one object is one row");
  h.api.open();
  const boxes = collect(h.popups[0].document.body).filter((n) => n.attrs && n.attrs.class === "doc-frame");
  assert.equal(boxes.length, 3);
  assert.equal(h.held.length, 0, "nothing is read before a frame is near the visible part");
  const observer = h.observers[0];
  observer.cb([{ isIntersecting: true, target: boxes[0] }, { isIntersecting: false, target: boxes[1] }, { isIntersecting: true, target: boxes[2] }]);
  assert.deepEqual(h.held.map((r) => r.payload.frameIndex), [0, 2]);
  h.held.forEach((r) => answer(r));
  await tick();
  assert.equal(blobs.made.length, 2);
  assert.equal(boxes[1].children.length, 0);
  observer.cb([{ isIntersecting: true, target: boxes[1] }]);
  assert.deepEqual(h.held.map((r) => r.payload.frameIndex), [0, 2, 1]);
  assert.equal(observer.watched.size, 0);
  h.api.close();
  assert.equal(observer.disconnected, true);
}));

test("without an observer every frame is read at once; a single-frame object has one frame", () => withGlobals(async () => {
  const h = heldHarness([framesStudy(3)], { observer: false });
  h.api.update();
  h.api.open();
  assert.deepEqual(h.held.map((r) => r.payload.frameIndex), [0, 1, 2]);
  assert.equal(DVDocumentsWindow.listDocuments(twoDocsStudy()).find((d) => d.kind === "sc").frames, 1);
}));

test("a frame read after the study changed is not drawn", () => withGlobals(async ({ blobs }) => {
  const h = heldHarness([framesStudy(3), twoDocsStudy("3.1", patientA)]);
  h.api.update();
  h.api.open();
  const boxes = collect(h.popups[0].document.body).filter((n) => n.attrs && n.attrs.class === "doc-frame");
  h.observers[0].cb([{ isIntersecting: true, target: boxes[0] }]);
  h.setActive("3.1");
  answer(h.held[0]);
  await tick();
  assert.deepEqual(blobs.made, []);
}));

test("a document that joins the study while it is open updates the count and the window without a selection change", () => withGlobals(async () => {
  const study = entry("6.1", patientA, [{ seriesInstanceUID: "6.1.1", seriesDescription: "CT", instances: [inst("6.1", "6.1.1", "6.1.1.1", "image", { modality: "CT" })] }]);
  const h = heldHarness([study], { observer: false });
  h.api.update();
  assert.equal(h.button.hidden, true);
  assert.equal(h.api.count(), 0);
  study.seriesList.push({ seriesInstanceUID: "6.1.5", seriesDescription: "Report", instances: [inst("6.1", "6.1.5", "6.1.5.1", "pdf", { sopClassUID: PDF_CLASS })] });
  h.events.map.get("dv:study-metadata-changed")({ detail: { studyInstanceUID: "6.1" } });
  assert.equal(h.api.count(), 1);
  assert.equal(h.button.textContent, "Documents (1)");
  assert.equal(h.button.hidden, false);
  h.api.open();
  study.seriesList.push({ seriesInstanceUID: "6.1.7", seriesDescription: "Scan", instances: [inst("6.1", "6.1.7", "6.1.7.1", "image", { modality: "SC", sopClassUID: SC_CLASS, conversionType: "SD" })] });
  h.events.map.get("dv:study-metadata-changed")({});
  assert.equal(h.api.count(), 2);
  assert.equal(collect(h.popups[0].document.body).filter((n) => n.tag === "section").length, 2);
}));

test("destroy() undoes create(): window, click handler, grid hook, metadata listener, popup listeners", () => withGlobals(async () => {
  const h = heldHarness([twoDocsStudy("1.1")], { observer: false });
  h.api.update();
  h.api.open();
  assert.equal(h.popups[0].listeners.size, 2); // pagehide, blur
  assert.equal(typeof h.grid.onStudyContext, "function");
  h.api.destroy();
  assert.equal(h.popups[0].closed, true);
  assert.equal(h.popups[0].listeners.size, 0);
  assert.equal(h.button.handlers.size, 0);
  assert.equal(h.events.map.size, 0);
  assert.equal(h.grid.onStudyContext, null);
}));

test("init/destroy repeated leaves no listener, hook or button behind", () => {
  const saved = {};
  const set = (k, v) => { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  const root = new Map();
  const docListeners = new Map();
  const children = [];
  const bar = {
    querySelector: () => null,
    insertBefore: (n) => { children.push(n); n.parentNode = bar; },
    removeChild: (n) => { children.splice(children.indexOf(n), 1); n.parentNode = null; },
  };
  const made = [];
  set("document", {
    getElementById: (id) => (id === "patient-info-bar" ? bar : children.find((c) => c.id === id) || null),
    createElement: () => { const b = { handlers: new Map(), addEventListener(t, f) { this.handlers.set(t, f); }, removeEventListener(t, f) { if (this.handlers.get(t) === f) this.handlers.delete(t); } }; made.push(b); return b; },
    addEventListener: (t, f) => docListeners.set(t, f),
    removeEventListener: (t, f) => { if (docListeners.get(t) === f) docListeners.delete(t); },
  });
  set("addEventListener", (t, f) => root.set(`${t}${root.size}`, f));
  set("removeEventListener", (t, f) => { for (const [k, v] of root) if (v === f) root.delete(k); });
  try {
    const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
    h.grid.onStudyContext = null;
    const args = { grid: h.grid, studyStore: { getEntry: (u) => h.entries.get(u) }, source: {}, setStatus() {} };
    for (let i = 0; i < 3; i += 1) {
      DVDocumentsWindow.init(args);
      assert.equal(root.size, 1, "one pagehide listener");
      assert.equal(children.length, 1, "one button");
      assert.equal(docListeners.size, 1);
    }
    DVDocumentsWindow.destroy();
    assert.equal(root.size, 0);
    assert.equal(children.length, 0);
    assert.equal(docListeners.size, 0);
    assert.equal(h.grid.onStudyContext, null);
    assert.equal(made.every((b) => b.handlers.size === 0), true);
  } finally {
    for (const k of Object.keys(saved)) { if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k]; }
  }
});

test("after destroy() the controller acts on nothing: no window, no read, no status, a late event changes nothing", () => withGlobals(async () => {
  const h = heldHarness([twoDocsStudy("1.1")], { observer: false });
  h.api.update();
  h.api.open();
  const reads = h.held.length;
  h.api.destroy();
  h.button.textContent = "Documents (2)";
  assert.equal(h.api.open(), false);
  h.api.update();
  assert.equal(h.popups.length, 1);
  assert.equal(h.held.length, reads);
  answer(h.held[0]);
  await tick();
  assert.equal(h.button.textContent, "Documents (2)");
}));

test("init finds the patient bar and its own button through DV.byId, not the document at large", () => {
  const saved = {};
  const set = (k, v) => { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  const asked = [];
  const bar = { querySelector: () => null, insertBefore() {}, removeChild() {} };
  const prev = globalThis.DV;
  globalThis.DV = Object.assign(globalThis.DV || {}, { byId: (id) => { asked.push(id); return id === "patient-info-bar" ? bar : null; } });
  set("document", { getElementById: () => { throw new Error("the page at large was searched"); }, createElement: () => ({ addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} });
  set("addEventListener", () => {});
  set("removeEventListener", () => {});
  try {
    const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1" });
    DVDocumentsWindow.init({ grid: h.grid, studyStore: { getEntry: (u) => h.entries.get(u) }, source: {}, setStatus() {} });
    DVDocumentsWindow.destroy();
    assert.deepEqual(asked, ["patient-info-bar", "btn-documents"]);
  } finally {
    delete globalThis.DV.byId;
    globalThis.DV = prev;
    for (const k of Object.keys(saved)) { if (saved[k]) Object.defineProperty(globalThis, k, saved[k]); else delete globalThis[k]; }
  }
});

test("the reader leaving the window is told on the page's document: a move among the viewer's own windows", () => {
  const told = [];
  const events = { dispatchEvent: (event) => told.push(event.type), addEventListener() {}, removeEventListener() {} };
  const h = harness({ studies: [twoDocsStudy()], active: "1.1", current: "1.1", events });
  h.api.open();
  const [p] = h.popups;
  p.onblur();
  assert.deepEqual(told, ["dv:own-window-blur"]);
  h.api.close();
});
