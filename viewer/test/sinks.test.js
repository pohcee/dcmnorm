// The write seam's sinks (spec section 5.3): DirectorySink, DownloadSink, localDrafts, defaultSinkFor, the zip writer.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let S;
let Z;
let ZP;
let fake;
let WR;

test.before(async () => {
  S = await import(path.join(__dirname, "../src/core/sinks/index.js"));
  Z = await import(path.join(__dirname, "../src/core/sinks/zip-writer.js"));
  ZP = await import(path.join(__dirname, "../src/core/providers/index.js"));
  WR = await import(path.join(__dirname, "../src/core/providers/worker-readable.js"));
  fake = require("./fake-fs-handle.js");
});

const SER = "1.2.3";
const obj = (sop, bytes = [1, 2, 3], seriesUid = SER) => ({ kind: "kos", sopInstanceUid: sop, seriesUid, studyUid: "1.2", bytes: new Uint8Array(bytes) });
const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};

test("DirectorySink writes under dcmnorm-viewer/<series>/<sop>.dcm", async () => {
  const h = fake.fakeDirectory();
  const r = await new S.DirectorySink(h).store([obj("1.2.9", [7, 8])]);
  assert.deepEqual(r, { stored: ["1.2.9"], failed: [] });
  assert.deepEqual(Object.keys(h.tree()), ["dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
  assert.deepEqual([...h.tree()["dcmnorm-viewer/1.2.3/1.2.9.dcm"]], [7, 8]);
});

test("unsafe series UID fails only that object", async () => {
  const h = fake.fakeDirectory();
  const r = await new S.DirectorySink(h).store([obj("1.2.8", [1], "../etc"), obj("1.2.9")]);
  assert.deepEqual(r.stored, ["1.2.9"]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].sopInstanceUid, "1.2.8");
  assert.match(r.failed[0].error, /unsafe UID/);
  assert.deepEqual(Object.keys(h.tree()), ["dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
  assert.deepEqual([...h.children.keys()], ["dcmnorm-viewer"]);
});

test("unsafe SOP UID fails only that object", async () => {
  const h = fake.fakeDirectory();
  const r = await new S.DirectorySink(h).store([obj("1.2/3"), obj("1.2.9")]);
  assert.deepEqual(r.stored, ["1.2.9"]);
  assert.match(r.failed[0].error, /unsafe UID/);
  assert.deepEqual(Object.keys(h.tree()), ["dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
});

test("path UIDs must match the dataset's own SOP and series UIDs", async () => {
  const h = fake.fakeDirectory();
  const ds = (sop, series) => ({ "00080018": { vr: "UI", Value: [sop] }, "0020000E": { vr: "UI", Value: [series] } });
  const r = await new S.DirectorySink(h).store([
    { ...obj("1.2.8"), dataset: ds("1.2.99", SER) },
    { ...obj("1.2.7"), dataset: ds("1.2.7", "1.9.9") },
    { ...obj("1.2.9"), dataset: ds("1.2.9", SER) },
  ]);
  assert.deepEqual(r.stored, ["1.2.9"]);
  assert.deepEqual(r.failed.map((f) => f.error), ["UID mismatch: sop", "UID mismatch: series"]);
  assert.deepEqual(Object.keys(h.tree()), ["dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
  const d = await new S.DownloadSink({ doc: fakeDoc() }).store([{ ...obj("1.2.8"), dataset: ds("1.2.99", SER) }]);
  assert.equal(d.failed[0].error, "UID mismatch: sop");
});

test("never overwrites", async () => {
  const h = fake.fakeDirectory();
  const sink = new S.DirectorySink(h);
  await sink.store([obj("1.2.9", [1])]);
  const r = await sink.store([obj("1.2.9", [2])]);
  assert.equal(r.failed[0].error, "exists");
  assert.deepEqual([...h.tree()["dcmnorm-viewer/1.2.3/1.2.9.dcm"]], [1]);
});

test("permission refused", async () => {
  const h = fake.fakeDirectory({ permission: "prompt", requestAnswer: "denied" });
  const r = await new S.DirectorySink(h).store([obj("1.2.8"), obj("1.2.9")]);
  assert.deepEqual(r.stored, []);
  assert.deepEqual(r.failed.map((f) => f.error), ["permission", "permission"]);
  assert.deepEqual(h.tree(), {});
});

test("permission is asked once per sink, and not when already granted", async () => {
  const h = fake.fakeDirectory({ permission: "prompt", requestAnswer: "granted" });
  const sink = new S.DirectorySink(h);
  await sink.store([obj("1.2.8")]);
  await sink.store([obj("1.2.9")]);
  assert.deepEqual(h.calls, { query: 1, request: 1 });
  const g = fake.fakeDirectory({ permission: "granted" });
  await new S.DirectorySink(g).store([obj("1.2.9")]);
  assert.deepEqual(g.calls, { query: 1, request: 0 });
});

test("no permission methods = granted", async () => {
  const h = fake.fakeDirectory();
  assert.equal(h.queryPermission, undefined);
  const r = await new S.DirectorySink(h).store([obj("1.2.9")]);
  assert.deepEqual(r.stored, ["1.2.9"]);
});

test("one write throwing", async () => {
  const h = fake.fakeDirectory({ failWrite: ["1.2.8.dcm"] });
  const r = await new S.DirectorySink(h).store([obj("1.2.7"), obj("1.2.8"), obj("1.2.9")]);
  assert.deepEqual(r.stored, ["1.2.7", "1.2.9"]);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].sopInstanceUid, "1.2.8");
});

function fakeDoc() {
  const clicks = [];
  return {
    clicks,
    body: { appendChild() {} },
    createElement: () => ({ style: {}, click() { clicks.push({ name: this.download, href: this.href }); }, remove() {} }),
  };
}

test("capabilities is a Set", () => {
  for (const sink of [new S.DirectorySink(fake.fakeDirectory()), new S.DownloadSink({ doc: fakeDoc() })]) {
    assert.equal(sink.capabilities.has("kos"), true);
    assert.equal(sink.capabilities.has("x"), false);
    assert.ok(sink.capabilities instanceof Set);
  }
});

test("sinks keep drafts", async () => {
  const a = new S.DirectorySink(fake.fakeDirectory(), { drafts: S.localDrafts(memStorage()) });
  await a.saveDraft("1.2", { a: 1 });
  assert.deepEqual(await a.loadDraft("1.2"), { a: 1 });
  const b = new S.DownloadSink({ doc: fakeDoc(), drafts: S.localDrafts(memStorage()) });
  await b.saveDraft("1.2", { b: 2 });
  assert.deepEqual(await b.loadDraft("1.2"), { b: 2 });
});

test("DownloadSink: one object is one <sop>.dcm click", async () => {
  const doc = fakeDoc();
  const r = await new S.DownloadSink({ doc }).store([obj("1.2.9")]);
  assert.deepEqual(r, { stored: ["1.2.9"], failed: [] });
  assert.equal(doc.clicks.length, 1);
  assert.equal(doc.clicks[0].name, "1.2.9.dcm");
});

test("DownloadSink: several objects are one zip that ZipProvider lists back", async () => {
  const doc = fakeDoc();
  const blobs = [];
  const orig = URL.createObjectURL;
  URL.createObjectURL = (b) => (blobs.push(b), "blob:fake");
  const origRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = () => {};
  let r;
  try {
    const objs = [obj("1.2.7", [1, 2]), obj("1.2.8", [3, 4, 5]), obj("1.2.9", [6])];
    r = await new S.DownloadSink({ doc, now: () => new Date(2026, 11, 12, 9, 8, 7) }).store([...objs, obj("1.2/3")]);
    assert.deepEqual(r.stored, ["1.2.7", "1.2.8", "1.2.9"]);
    assert.equal(r.failed.length, 1);
    assert.equal(doc.clicks.length, 1);
    assert.equal(doc.clicks[0].name, "dcmnorm-viewer-20261212-090807.zip");
    const provider = new ZP.ZipProvider(new File([blobs[0]], "x.zip"));
    const listed = [];
    for await (const e of provider.list()) listed.push(e);
    assert.deepEqual(listed.map((e) => e.path).sort(), ["dcmnorm-viewer/1.2.3/1.2.7.dcm", "dcmnorm-viewer/1.2.3/1.2.8.dcm", "dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
    for (const e of listed) {
      const sop = e.path.split("/").pop().replace(".dcm", "");
      const want = objs.find((o) => o.sopInstanceUid === sop).bytes;
      const got = WR.toSyncSource(await WR.toBytesReadable(await provider.readable(e.id))).read(0, want.length);
      assert.deepEqual([...got], [...want]);
    }
  } finally {
    URL.createObjectURL = orig;
    URL.revokeObjectURL = origRevoke;
  }
});

test("zip writer: crc32 and an empty archive", () => {
  assert.equal(Z.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  assert.equal(Z.writeZip([]).length, 22);
});

test("localDrafts", async () => {
  const st = memStorage();
  const d = S.localDrafts(st);
  await d.saveDraft("1.2", { x: [1] });
  assert.ok(st.m.has("dv-draft-v1:1.2"));
  assert.deepEqual(await d.loadDraft("1.2"), { x: [1] });
  await d.saveDraft("1.2", null);
  assert.equal(await d.loadDraft("1.2"), null);
  await assert.rejects(d.saveDraft("1.2", { big: "x".repeat(2000001) }), (e) => e.code === "DV_DRAFT_TOO_LARGE");
  await d.saveDraft("../x", { a: 1 });
  assert.equal(st.m.size, 0);
  assert.equal(await d.loadDraft("../x"), null);
});

test("defaultSinkFor", () => {
  const win = { FileSystemFileHandle: { prototype: { createWritable() {} } }, document: fakeDoc() };
  assert.equal(S.defaultSinkFor({ directoryHandle: fake.fakeDirectory() }, win).kind, "directory");
  assert.equal(S.defaultSinkFor({ directoryHandle: fake.fakeDirectory() }, { document: fakeDoc() }).kind, "download");
  assert.equal(S.defaultSinkFor({}, win).kind, "download");
});
