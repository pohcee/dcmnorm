// The report PDF (src/core/objects/pdf-writer.js, pdf.js): the minimal PDF writer's structure (header, xref, trailer),
// determinism, page breaks and WinAnsi fallback; the Encapsulated PDF built, encoded, added to an open WasmSource and read
// back with its document bytes.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { expectStudyClock, withTz } = require("./study-clock.js");
const path = require("node:path");

globalThis.DVPrivateTags = require("../src/viewer/private-tags.js");
(globalThis.DV = globalThis.DV || {}).supersededSopUids = require("../src/viewer/study-store.js").supersededSopUids;

const LOCAL = path.join(__dirname, "../src/core/decode");
let wasm, F, W, Worker, C, E, PW, P, files;

test.before(async () => {
  F = await import("./fixtures.mjs");
  W = await import(path.join(LOCAL, "wasm-source.js"));
  Worker = await import(path.join(LOCAL, "decode-worker.js"));
  C = await import("../src/core/objects/common.js");
  E = await import("../src/core/objects/encode.js");
  PW = await import("../src/core/objects/pdf-writer.js");
  P = await import("../src/core/objects/pdf.js");
  await import("../src/core/objects/index.js");
  wasm = await F.loadWasm();
  await E.initObjects(wasm);
  files = F.makeLocalFixtures(wasm);
});

const NOW = new Date("2026-12-12T10:00:00Z");
const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join("");

function doc(extra = {}) {
  return {
    pages: "a4", title: "Report", header: ["Doe, Jane     ID: P1", "Accession: A1"],
    blocks: [{ h: "FINDINGS" }, { p: "Two nodules." }, { table: [["Label", "Value"], ["L1", "5.00 mm"]] }],
    footer: (i, n) => `Not for diagnostic use · dcmnorm Viewer · Page ${i} of ${n}`, creationDate: NOW, ...extra,
  };
}

// The objects of a PDF by number: their text between "n 0 obj" and "endobj".
function objects(text) {
  const out = new Map();
  for (const m of text.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj\n/g)) out.set(Number(m[1]), m[2]);
  return out;
}
const contentStreams = (text) => [...objects(text).values()].filter((o) => /stream\n/.test(o) && !/\/Type/.test(o.split("stream")[0])).map((o) => o.slice(o.indexOf("stream\n") + 7, o.lastIndexOf("endstream")));

test("the PDF has a 1.4 header, ends with %%EOF and every xref offset points at its object", () => {
  const bytes = PW.writePdf(doc());
  const text = latin1(bytes);
  assert.ok(text.startsWith("%PDF-1.4\n"));
  assert.ok(text.endsWith("%%EOF\n"));
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)[1]);
  assert.ok(text.slice(startxref).startsWith("xref\n"), "startxref points at the xref table");
  const [, count] = /^xref\n0 (\d+)\n/.exec(text.slice(startxref)).map(Number);
  const entries = text.slice(startxref).split("\n").slice(2, 2 + count);
  assert.equal(entries[0], "0000000000 65535 f ");
  for (let i = 1; i < count; i += 1) {
    const [off, gen, kind] = entries[i].split(" ");
    assert.equal([gen, kind].join(" "), "00000 n");
    assert.ok(text.slice(Number(off)).startsWith(`${i} 0 obj\n`), `object ${i} is at ${off}`);
  }
  assert.match(text, new RegExp(`trailer\\n<< /Size ${count} /Root 1 0 R /Info 5 0 R /ID \\[<[0-9A-F]{32}> <[0-9A-F]{32}>\\] >>`));
  // Every stream's /Length is its byte count.
  for (const o of objects(text).values()) {
    const m = /^<< \/Length (\d+) >>\nstream\n([\s\S]*)endstream$/.exec(o);
    if (m) assert.equal(m[2].length, Number(m[1]));
  }
  assert.match(text, /\/BaseFont \/Helvetica \/Encoding \/WinAnsiEncoding/);
  assert.match(text, /\/BaseFont \/Helvetica-Bold \/Encoding \/WinAnsiEncoding/);
  assert.match(text, /\/MediaBox \[0 0 595.28 841.89\]/);
  assert.match(latin1(PW.writePdf(doc({ pages: "letter" }))), /\/MediaBox \[0 0 612 792\]/);
});

test("the same input gives the same bytes; another input another /ID", () => {
  const a = PW.writePdf(doc());
  const b = PW.writePdf(doc());
  assert.deepEqual(Array.from(a), Array.from(b));
  const id = (bytes) => /\/ID \[<([0-9A-F]+)>/.exec(latin1(bytes))[1];
  assert.notEqual(id(a), id(PW.writePdf(doc({ blocks: [{ p: "Three nodules." }] }))));
});

test("300 paragraphs break into pages; the first page's footer reads Page 1 of N", () => {
  const blocks = Array.from({ length: 300 }, (_, i) => ({ p: `Paragraph ${i + 1}: ${"lorem ipsum dolor sit amet ".repeat(6)}` }));
  const text = latin1(PW.writePdf(doc({ blocks })));
  const n = Number(/\/Count (\d+)/.exec(text)[1]);
  assert.ok(n > 1, `${n} pages`);
  const streams = contentStreams(text);
  assert.equal(streams.length, n);
  assert.ok(streams[0].includes(`(Not for diagnostic use \\267 dcmnorm Viewer \\267 Page 1 of ${n})`), "the middle dot is WinAnsi \\267");
  assert.ok(streams[n - 1].includes(`Page ${n} of ${n}`));
  assert.ok(streams[1].includes("(Doe, Jane     ID: P1)"), "the header is on every page");
  assert.ok(streams[0].includes("Paragraph 1:") && streams[n - 1].includes("Paragraph 300:"));
  // Every line stays on the page: no text below the bottom margin but the footer, none above the top.
  for (const s of streams) {
    for (const m of s.matchAll(/Tf ([\d.]+) ([\d.-]+) Td/g)) {
      assert.ok(Number(m[2]) > 20 && Number(m[2]) < 842, `y ${m[2]}`);
      assert.ok(Number(m[1]) >= 50 && Number(m[1]) < 545, `x ${m[1]}`);
    }
  }
});

test("a table row taller than a page is split across pages, every line above the bottom margin, the header repeated", () => {
  const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");
  const blocks = [{ table: [["Label", "Value"], ["L1", long], ["L2", "short"]] }];
  const text = latin1(PW.writePdf(doc({ blocks })));
  const n = Number(/\/Count (\d+)/.exec(text)[1]);
  assert.ok(n > 1, `${n} pages`);
  const streams = contentStreams(text);
  const footerY = 50 - 18;
  for (const s of streams) {
    for (const m of s.matchAll(/Tf ([\d.]+) ([\d.-]+) Td \(([^)]*)\)/g)) {
      if (/^Not for diagnostic use/.test(m[3])) continue; // the footer
      assert.ok(Number(m[2]) >= 50, `"${m[3]}" at y ${m[2]} is below the bottom margin`);
      assert.ok(Number(m[2]) > footerY);
    }
  }
  for (const s of streams) assert.ok(s.includes("(Label)"), "the table header on every page");
  // A continued row says so where it carries on.
  for (const s of streams.slice(1).filter((x) => /\(word\d|word\d+\)/.test(x))) assert.ok(s.includes("(\\(continued\\))"), "the continuation cue");
  assert.ok(streams[0].includes("(word0") || streams[0].includes("word0 "));
  assert.ok(streams[n - 1].includes("(L2)"));
});

test("characters outside WinAnsi become ?, Latin-1 stays, and nothing throws", () => {
  assert.deepEqual(PW.winAnsi("山田"), [0x3f, 0x3f]);
  assert.deepEqual(PW.winAnsi("Müller€–\t(x)"), [77, 0xfc, 108, 108, 101, 114, 0x80, 0x96, 32, 40, 120, 41]);
  const text = latin1(PW.writePdf(doc({ blocks: [{ p: "山田 Müller (a\\b)" }], title: "Bericht 山田" })));
  assert.ok(text.includes("(?? M\\374ller \\(a\\\\b\\))"));
  assert.ok(text.includes("/Title <FEFF004200650072006900630068007400205C717530>"), "the title keeps every character (UTF-16)");
  // A word wider than the line is broken, never drawn past the margin.
  const long = latin1(PW.writePdf(doc({ blocks: [{ p: "x".repeat(400) }] })));
  assert.ok(contentStreams(long)[0].split("\n").filter((l) => /\(x+\) Tj/.test(l)).length >= 2);
});

test("glyph widths are Adobe's Core14 AFM widths (spot checks, including the guillemets and mu)", () => {
  const regular = { 0x20: 278, 0x27: 191, 0x41: 667, 0x57: 944, 0x69: 222, 0xab: 556, 0xbb: 556, 0xb5: 556, 0x8b: 333, 0x9b: 333, 0xb0: 400, 0xb7: 278, 0x80: 556, 0x7f: 0 };
  const bold = { 0x22: 474, 0x27: 238, 0x40: 975, 0x41: 722, 0x69: 278, 0xab: 556, 0xbb: 556, 0xb5: 611, 0x8b: 333, 0x9b: 333 };
  for (const [code, w] of Object.entries(regular)) assert.equal(PW.glyphWidth(Number(code), false), w, `Helvetica ${Number(code).toString(16)}`);
  for (const [code, w] of Object.entries(bold)) assert.equal(PW.glyphWidth(Number(code), true), w, `Helvetica-Bold ${Number(code).toString(16)}`);
});

test("renderReportPdf: header, sections, the measurement table and the footer", () => {
  const facts = { studyUid: "1.2.3", values: { "00100010": "Müller^Jörg", "00100020": "P-7", "00100030": "19700102", "00100040": "M", "00080050": "ACC1", "00080020": "20261201", "00081030": "CT Chest" } };
  const metadata = { series: [{ SeriesInstanceUID: "1.2.3.1", SeriesNumber: 2, SeriesDescription: "Axial", instances: [{ SOPInstanceUID: "1.2.3.1.1", InstanceNumber: 14 }] }] };
  const measurements = [
    { id: "m1", type: "length", series: "1.2.3.1", sop: "1.2.3.1.1", points: [[0, 0], [3, 4]], cal: { colMm: 1, rowMm: 1 }, label: "Nodule" },
    { id: "m2", type: "text", series: "1.2.3.1", sop: "1.2.3.1.1", points: [[0, 0]] }, // no value: not in the table
  ];
  const bytes = P.renderReportPdf({ facts, report: { findings: "Two nodules.\n\nNo effusion.", impression: "Stable. 山田" }, measurements, by: "Ana", savedAt: NOW.toISOString(), branding: { name: "Acme View", notice: "" }, metadata });
  const s = contentStreams(latin1(bytes))[0];
  for (const want of ["(M\\374ller, J\\366rg     ID: P-7     Born: 1970-01-02     Sex: M)", "(Accession: ACC1     Study date: 2026-12-01     CT Chest)",
    "(Diagnostic Imaging Report)", "(FINDINGS)", "(Two nodules.)", "(No effusion.)", "(IMPRESSION)", "(Stable. ??)", "(MEASUREMENTS)", "(Nodule)", "(5.00 mm)",
    "(Series 2 Axial)", "(Image 14)", "(Not for diagnostic use \\267 Acme View \\267 Page 1 of 1)"]) {
    assert.ok(s.includes(want), `has ${want}`);
  }
  // The saved time in the study's convention, as the DICOM header has it: local time without an offset of its own.
  const pad = (n) => String(n).padStart(2, "0");
  const local = `${NOW.getFullYear()}-${pad(NOW.getMonth() + 1)}-${pad(NOW.getDate())} ${pad(NOW.getHours())}:${pad(NOW.getMinutes())}`;
  assert.ok(s.includes(`(Saved by Ana on ${local}. Not verified.)`), s.match(/\(Saved[^)]*\)/)?.[0]);
  assert.ok(!/UTC/.test(s));
  const zoned = contentStreams(latin1(P.renderReportPdf({ facts: { ...facts, values: { ...facts.values, "00080201": "-0300" } }, report: { findings: "x" }, by: "Ana", savedAt: NOW.toISOString(), branding: { name: "Acme View" } })))[0];
  assert.ok(zoned.includes("(Saved by Ana on 2026-12-12 07:00 -0300. Not verified.)"), zoned.match(/\(Saved[^)]*\)/)?.[0]);
  assert.equal((s.match(/\(Measurement\)/g) || []).length, 1);
  assert.ok(!s.includes("(Text)"));
});

test("a region's mean is written with the unit it was given in, and without one when that isn't known", () => {
  const facts = { studyUid: "1.2.3", values: {} };
  const written = (modality, stats) => {
    const region = { id: "m1", type: "rect", series: "1.2.3.1", sop: "1.2.3.1.1", points: [[0, 0], [2, 2]], cal: { colMm: 1, rowMm: 1 }, modality, stats: { mean: 2.345, sd: 0.5, ...stats } };
    const text = contentStreams(latin1(P.renderReportPdf({ facts, report: { findings: "x" }, measurements: [region], by: "Ana", savedAt: NOW.toISOString(), branding: { name: "Acme View" } }))).join("");
    return text.replace(/\)[^(]*\(/g, " ").match(/mean.*?(?=\))/)?.[0].trim();
  };
  assert.match(written("PT", { unit: "SUVbw" }), /^mean 2\.35 \\261 0\.50 SUVbw/);
  assert.match(written("PT", { unit: "Bq/ml" }), /^mean 2\.3 \\261 0\.5 Bq\/ml/);
  assert.doesNotMatch(written("CT", { unit: "" }), /HU/);
  assert.match(written("CT", {}), /HU/);
});

function withMemBlobs(source) {
  const add = source.addObjects.bind(source);
  source.addObjects = async (objs) => {
    const Real = globalThis.Blob;
    globalThis.Blob = class extends F.MemBlob {
      constructor(parts) {
        super(parts[0]);
      }
    };
    try {
      return await add(objs);
    } finally {
      globalThis.Blob = Real;
    }
  };
  return source;
}

async function open() {
  const source = W.createWasmSource({
    files: files.map((f) => new F.MemFile(f.bytes, f.path)),
    workers: 2,
    createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler({ ...F.memEnv(wasm) })),
  });
  const { patients } = await source.ready;
  source.selectPatient(patients.find((p) => p.id === "SYN-A").patientKey);
  withMemBlobs(source);
  const s = { source, metadata: async () => (await source.wsRequest("studies.metadata", { studyInstanceUID: F.STUDY_A1 })).metadata };
  s.md = await s.metadata();
  return s;
}

const one = (v) => [].concat(v)[0];

// The EncapsulatedDocument value as read back: its BulkDataURI's bytes of the file.
function documentBytes(encoded, j) {
  const m = /offset=(\d+)&length=(\d+)/.exec(j.EncapsulatedDocument.BulkDataURI);
  return encoded.bytes.slice(Number(m[1]), Number(m[1]) + Number(m[2]));
}

test("an Encapsulated PDF round-trips: the document bytes, the true length (odd too), the attributes, the marker", async () => {
  const s = await open();
  const facts = C.studyFacts(s.md.series[0].instances[0]);
  const pdf = P.renderReportPdf({ facts, report: { findings: "Fine." }, by: "Ana", savedAt: NOW.toISOString() });
  for (const bytes of [pdf, pdf.length % 2 ? pdf.slice(0, -1) : Uint8Array.from([...pdf, 10])]) {
    const built = P.buildEncapsulatedPdf({ facts, metadata: s.md, pdf: bytes, title: "Diagnostic Imaging Report", by: "Ana", user: "ana", supersedes: [], now: NOW });
    assert.equal(built.kind, "pdf");
    assert.equal(built.bulk, bytes);
    const enc = E.encodeObject(built);
    const j = JSON.parse(wasm.readJson(enc.bytes));
    assert.equal(one(j.EncapsulatedDocumentLength), bytes.length);
    const back = documentBytes(enc, j);
    assert.equal(back.length, bytes.length + (bytes.length % 2), "padded to even");
    assert.deepEqual(Array.from(back.slice(0, bytes.length)), Array.from(bytes));
    assert.equal(one(j.SOPClassUID), C.SOP_CLASS.ENCAPSULATED_PDF);
    assert.deepEqual([one(j.Modality), one(j.MIMETypeOfEncapsulatedDocument), one(j.DocumentTitle), one(j.BurnedInAnnotation), one(j.ConversionType)], ["DOC", "application/pdf", "Diagnostic Imaging Report", "YES", "WSD"]);
    assert.deepEqual([one(j.ConceptNameCodeSequence).CodeValue, one(j.ConceptNameCodeSequence).CodingSchemeDesignator].map(one), ["18748-4", "LN"]);
    assert.equal(one(j.SeriesDescription), "Report PDF");
    assert.equal(one(j.StudyInstanceUID), F.STUDY_A1);
    const marker = C.markerOf(j);
    assert.deepEqual([marker.set, marker.user, marker.supersedes], ["pdf", "ana", []]);
  }

  // Added to the study, then a second PDF: same series, next instance, the first superseded (and one the metadata doesn't
  // list is kept, an invalid UID dropped, a repeat once).
  const first = P.buildEncapsulatedPdf({ facts, metadata: s.md, pdf, title: "Report", by: "Ana", user: "ana", now: NOW, source: { sop: "1.2.3.4", sopClass: C.SOP_CLASS.COMPREHENSIVE_SR } });
  let out = await s.source.addObjects([E.encodeObject(first)]);
  assert.equal(out.failed.length, 0, JSON.stringify(out.failed));
  s.md = await s.metadata();
  const own = C.latestOwn(s.md, "ana", "pdf");
  assert.deepEqual(own.map((o) => o.sop), [first.sopInstanceUid]);
  assert.deepEqual(own[0].records, { v: 1, kind: "report-pdf", savedAt: NOW.toISOString(), by: "Ana", sr: "1.2.3.4" });
  const second = P.buildEncapsulatedPdf({ facts, metadata: s.md, pdf, title: "Report", by: "Ana", user: "ana", now: new Date("2026-12-12T11:00:00Z"), supersedes: [first.sopInstanceUid, first.sopInstanceUid, "9.9.9", "../x"] });
  assert.equal(second.seriesInstanceUid, first.seriesInstanceUid);
  assert.equal(second.dataset["00200013"].Value[0], 2);
  assert.deepEqual(C.markerOf(JSON.parse(wasm.readJson(E.encodeObject(second).bytes))).supersedes, [first.sopInstanceUid, "9.9.9"]);
  out = await s.source.addObjects([E.encodeObject(second)]);
  assert.equal(out.failed.length, 0);
  s.md = await s.metadata();
  assert.ok(globalThis.DV.supersededSopUids(s.md).has(first.sopInstanceUid));
  assert.deepEqual(C.latestOwn(s.md, "ana", "pdf").map((o) => o.sop), [second.sopInstanceUid]);
});

test("buildEncapsulatedPdf refuses an empty PDF and a study without a UID", () => {
  assert.throws(() => P.buildEncapsulatedPdf({ facts: { studyUid: "1.2", values: {} }, pdf: new Uint8Array(0), by: "a" }), /non-empty/);
  assert.throws(() => P.buildEncapsulatedPdf({ facts: { values: {} }, pdf: new Uint8Array(4), by: "a" }), /StudyInstanceUID/);
});

test("dates and times: in the source's TimezoneOffsetFromUTC (copied) when it has one, else local time with no offset", async () => {
  const s = await open();
  const facts = C.studyFacts(s.md.series[0].instances[0]);
  const pdf = PW.writePdf(doc());
  expectStudyClock(P.buildEncapsulatedPdf({ facts, metadata: s.md, pdf, title: "Report", by: "Ana", user: "ana", now: NOW }).dataset, NOW, "");
  expectStudyClock(P.buildEncapsulatedPdf({ facts: withTz(facts, "+0530"), metadata: s.md, pdf, title: "Report", by: "Ana", user: "ana", now: NOW }).dataset, NOW, "+0530");
});
