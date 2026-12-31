// What the start screen can be given (src/viewer/start-sources.js) and what the search of the Imaging Data Commons asks (src/sources/idc).
const test = require("node:test");
const assert = require("node:assert/strict");
const { problem, pickProblem, hasOthers } = require("../src/viewer/start-sources.js");

const own = (id, more) => ({ id, label: id, render() {}, ...more });
const { fetch: realFetch } = globalThis;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a list of the viewer's sources and the page's", () => {
  for (const good of [undefined, ["files"], ["drop", own("a"), "folder"], [own("a"), own("b")]]) assert.equal(problem(good), "");
  for (const [bad, why] of [
    [null, /is a list/], [[], /is a list/], ["files", /is a list/], [["file"], /no source "file"/], [["files", "files"], /twice/], [[own("a"), own("a")], /twice/],
    [[own("drop")], /id of its own/], [[{ label: "x", render() {} }], /id of its own/], [[own("a", { label: "" })], /label/], [[own("a", { render: null })], /render/], [[null], /id of its own/],
  ]) assert.match(problem(bad), why, JSON.stringify(bad));
  assert.equal(hasOthers(["files", "drop"]), false);
  assert.equal(hasOthers(["files", own("a")]), true);
});

test("a source opens a storage with its study, or a provider", () => {
  assert.equal(pickProblem({ storage: {}, studyUid: "1.2" }), "");
  assert.equal(pickProblem({ provider: {} }), "");
  for (const bad of [undefined, {}, { storage: {}, provider: {}, studyUid: "1.2" }, { storage: {} }, { provider: {}, credit: "text" }]) assert.notEqual(pickProblem(bad), "", JSON.stringify(bad));
});

test("the search keeps to what the page offers, and gives no text of the reader's as SQL", async () => {
  const { API, PAGE, findStudies } = await import("../src/sources/idc/api.js");
  const asked = [];
  globalThis.fetch = async (url, { body }) => {
    asked.push(JSON.parse(body));
    return Response.json({ rows: Array.from({ length: PAGE + 1 }, (_, i) => ({ StudyInstanceUID: `1.${i}`, date: "2020-01-02", modalities: "SEG,CT", mb: 2, images: 3, licenses: "CC BY 4.0" })) });
  };
  const only = { collections: ["nlst", "x' OR 1=1"], modalities: null };
  const { studies, more } = await findStudies(API, { text: "liver  '; DROP", modality: "CT" }, only, { offset: 25 });
  assert.equal(more, true);
  assert.equal(studies.length, PAGE);
  assert.deepEqual({ ...studies[0] }, { study: "1.0", date: "20200102", description: "", modalities: ["CT", "SEG"], bodyParts: [], patient: "", collection: "", images: 3, bytes: 2e6, licenses: ["CC BY 4.0"] });
  const [{ sql, params }] = asked;
  assert.deepEqual(params, ["nlst", "x' OR 1=1", "CT", "liver", "';", "DROP"]);
  assert.equal(sql.split("?").length - 1, params.length);
  assert.ok(!/DROP|OR 1/.test(sql));
  assert.match(sql, /OFFSET 25$/);
});

test("the source of the Imaging Data Commons is one that the start screen takes", async () => {
  const { askedOf, idc } = await import("../src/sources/index.js");
  assert.equal(problem(["files", idc({ collections: ["nlst"] })]), "");
  assert.equal(idc({ label: "Cancer images" }).label, "Cancer images");
  assert.deepEqual(idc.connect, ["https://api.imaging.datacommons.cancer.gov", "https://storage.googleapis.com", "https://proxy.imaging.datacommons.cancer.gov"]);
  assert.throws(() => idc({ collections: "nlst" }), TypeError);
  assert.throws(() => idc({ modalities: [] }), TypeError);
  assert.deepEqual(askedOf(new URLSearchParams("idc=1.2.3&series=1.2.4")), { study: "1.2.3", series: "1.2.4" });
  assert.equal(askedOf(new URLSearchParams("idc=hello")), null);
});

test("what may be pasted: a UID, or a link of a viewer or a DICOMweb service", async () => {
  const { pastedStudy } = await import("../src/sources/idc/address.js");
  const only = { study: "1.2.3", series: null };
  for (const text of [" 1.2.3 ", "https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=1.2.3", "https://x.org/slim/studies/1.2.3", "https://x.org/viewer/1.2.3", "https://y.org/?idc=1.2.3"]) assert.deepEqual(pastedStudy(text), only, text);
  assert.deepEqual(pastedStudy("https://x.org/dicomWeb/studies/1.2.3/series/1.2.4"), { study: "1.2.3", series: "1.2.4" });
  for (const text of ["", "liver", "1", "https://x.org/", "1.2.x"]) assert.equal(pastedStudy(text), null, text);
});
