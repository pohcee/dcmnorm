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

// A handle whose requestPermission answers in turn (a string, or an Error to throw), as real Chromium does for a folder
// picked read-only: the first answer refuses (a dismissed prompt, or an expired user activation), the next grants.
function askingDirectory(answers) {
  const h = fake.fakeDirectory({ permission: "prompt" });
  let state = "prompt";
  h.queryPermission = async () => {
    h.calls.query += 1;
    return state;
  };
  h.requestPermission = async () => {
    h.calls.request += 1;
    const a = answers.shift();
    if (a instanceof Error) throw a;
    if (a === "granted") state = "granted";
    return a;
  };
  return h;
}

for (const [label, first] of [["denied", "denied"], ["a SecurityError", Object.assign(new Error("Must be handling a user gesture"), { name: "SecurityError" })]]) {
  test(`permission ${label} once is not kept: the next store asks again and writes`, async () => {
    const h = askingDirectory([first, "granted"]);
    const sink = new S.DirectorySink(h);
    const r1 = await sink.store([obj("1.2.8")]);
    assert.deepEqual(r1.failed.map((f) => f.error), ["permission"]);
    assert.deepEqual(h.tree(), {});
    const r2 = await sink.store([obj("1.2.8")]);
    assert.deepEqual(r2, { stored: ["1.2.8"], failed: [] });
    assert.equal(h.calls.request, 2);
    // Granted is kept: no third request.
    await sink.store([obj("1.2.9")]);
    assert.equal(h.calls.request, 2);
  });
}

test("requestWritePermission (the save click) asks before the store; that store uses its answer without asking again", async () => {
  const h = askingDirectory(["denied", "granted"]);
  const sink = new S.DirectorySink(h);
  const asked = sink.requestWritePermission();
  assert.equal(h.calls.query, 1, "asked synchronously, inside the click");
  assert.equal(await asked, false);
  const r1 = await sink.store([obj("1.2.8")]);
  assert.deepEqual(r1.failed.map((f) => f.error), ["permission"]);
  assert.equal(h.calls.request, 1, "the click's refusal is the store's: no second prompt without a gesture");
  // The next click asks again.
  assert.equal(await sink.requestWritePermission(), true);
  assert.deepEqual((await sink.store([obj("1.2.8")])).stored, ["1.2.8"]);
  assert.equal(h.calls.request, 2);
});

test("a later store call of the same save (sameSave) reuses the click's answer: never a second prompt outside the click", async () => {
  const h = askingDirectory(["denied", "granted"]);
  const sink = new S.DirectorySink(h);
  assert.equal(await sink.requestWritePermission(), false);
  assert.deepEqual((await sink.store([obj("1.2.8")])).failed.map((f) => f.error), ["permission"]);
  assert.deepEqual((await sink.store([obj("1.2.9")], { sameSave: true })).failed.map((f) => f.error), ["permission"]);
  assert.equal(h.calls.request, 1, "asked once");
});

test("a click's refusal no store used (the name dialog cancelled) is not handed to the next click: it asks again", async () => {
  const h = askingDirectory(["denied", "granted"]);
  const sink = new S.DirectorySink(h);
  assert.equal(await sink.requestWritePermission(), false); // click 1: refused, then no store (cancelled)
  assert.equal(await sink.requestWritePermission(), true, "click 2 asks again"); // click 2
  assert.equal(h.calls.request, 2);
  assert.deepEqual((await sink.store([obj("1.2.8")])).stored, ["1.2.8"]);
  assert.equal(h.calls.request, 2);
});

test("one click asked twice before its answer shares the request", async () => {
  const h = askingDirectory(["granted"]);
  const sink = new S.DirectorySink(h);
  const a = sink.requestWritePermission();
  const b = sink.requestWritePermission();
  assert.deepEqual([await a, await b], [true, true]);
  assert.equal(h.calls.request, 1);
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
  assert.deepEqual(Object.keys(h.tree()).sort(), ["dcmnorm-viewer/1.2.3/1.2.7.dcm", "dcmnorm-viewer/1.2.3/1.2.9.dcm"], "no empty file left behind");
  h.failWrite.clear();
  assert.deepEqual((await new S.DirectorySink(h).store([obj("1.2.8")])).stored, ["1.2.8"], "a retry works");
});

test("an existing zero-byte file is replaceable, a non-empty one is not", async () => {
  const h = fake.fakeDirectory();
  const dir = await (await h.getDirectoryHandle("dcmnorm-viewer", { create: true })).getDirectoryHandle(SER, { create: true });
  await dir.getFileHandle("1.2.9.dcm", { create: true });
  const r = await new S.DirectorySink(h).store([obj("1.2.9", [5])]);
  assert.deepEqual(r.stored, ["1.2.9"]);
  assert.deepEqual([...h.tree()["dcmnorm-viewer/1.2.3/1.2.9.dcm"]], [5]);
});

test("a file this call created that cannot be written is removed again", async () => {
  const h = fake.fakeDirectory({ failWrite: ["1.2.9.dcm"] });
  const r = await new S.DirectorySink(h).store([obj("1.2.9")]);
  assert.match(r.failed[0].error, /write failed/);
  assert.deepEqual(h.tree(), {});
});

test("a pre-existing zero-byte file is left in place when the write fails", async () => {
  const h = fake.fakeDirectory({ failWrite: ["1.2.9.dcm"] });
  const dir = await (await h.getDirectoryHandle("dcmnorm-viewer", { create: true })).getDirectoryHandle(SER, { create: true });
  await dir.getFileHandle("1.2.9.dcm", { create: true });
  const r = await new S.DirectorySink(h).store([obj("1.2.9")]);
  assert.match(r.failed[0].error, /write failed/);
  assert.deepEqual(Object.keys(h.tree()), ["dcmnorm-viewer/1.2.3/1.2.9.dcm"]);
});

function fakeDoc() {
  const clicks = [];
  return {
    clicks,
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

test("localDrafts: per-user drafts live under their own key; a v1 draft is read, folded in and never wipes them", async () => {
  const st = memStorage();
  const d = S.localDrafts(st);
  const v2 = { v: 2, users: { ana: { parts: { m: 1 } } } };
  await d.saveDraft("1.2", v2);
  assert.ok(st.m.has("dv-draft-v2:1.2"));
  assert.ok(!st.m.has("dv-draft-v1:1.2"));
  // An older tab writes and clears its v1 draft: the v2 one is untouched.
  st.setItem("dv-draft-v1:1.2", JSON.stringify({ v: 1, user: "Bo", parts: { m: 2 } }));
  assert.deepEqual(await d.loadDraft("1.2"), { v: 2, users: { ana: { parts: { m: 1 } }, bo: { parts: { m: 2 } } } });
  // The same user in both: the v1 draft comes along (`legacy`), for the viewer to merge into that entry.
  st.setItem("dv-draft-v1:1.2", JSON.stringify({ v: 1, user: "Ana", parts: { m: 3 } }));
  assert.deepEqual(await d.loadDraft("1.2"), { ...v2, legacy: { v: 1, user: "Ana", parts: { m: 3 } } });
  st.removeItem("dv-draft-v1:1.2");
  assert.deepEqual(await d.loadDraft("1.2"), v2);
  // Only a v1 draft: read as it is; the first v2 write takes its place.
  const st1 = memStorage();
  st1.setItem("dv-draft-v1:1.3", JSON.stringify({ v: 1, parts: { m: 3 } }));
  const d1 = S.localDrafts(st1);
  assert.deepEqual(await d1.loadDraft("1.3"), { v: 1, parts: { m: 3 } });
  await d1.saveDraft("1.3", { v: 2, users: { "": { parts: { m: 3 } } } });
  assert.ok(!st1.m.has("dv-draft-v1:1.3"));
  await d1.saveDraft("1.3", null);
  assert.equal(st1.m.size, 0);
});

test("localDrafts: a newer viewer's draft is handed over as it is, and neither replaced nor removed", async () => {
  const st = memStorage();
  const d = S.localDrafts(st);
  const newer = { v: 3, users: { ana: { things: [1] } } };
  st.setItem("dv-draft-v2:1.2", JSON.stringify(newer));
  st.setItem("dv-draft-v1:1.2", JSON.stringify({ v: 1, user: "Bo", parts: { m: 2 } }));
  assert.deepEqual(await d.loadDraft("1.2"), newer, "an old draft isn't folded into a format this viewer doesn't know");
  for (const draft of [{ v: 2, users: {} }, null]) await assert.rejects(d.saveDraft("1.2", draft), (e) => e.code === "DV_DRAFT_NEWER");
  assert.deepEqual(JSON.parse(st.getItem("dv-draft-v2:1.2")), newer);
  assert.ok(st.m.has("dv-draft-v1:1.2"));
});

test("localDrafts: a last draft can't be taken while the browser's storage can't be reached", () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const drafts = S.localDrafts();
  const sink = new S.DownloadSink({ doc: {} });
  const says = (get) => {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get });
    return [drafts.lastDraftMaxBytes > 0, sink.lastDraftMaxBytes > 0];
  };
  try {
    assert.deepEqual(says(() => { throw new Error("blocked"); }), [false, false]);
    assert.deepEqual(says(() => null), [false, false]);
    const st = memStorage();
    assert.deepEqual(says(() => st), [true, true]);
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  }
});

test("localDrafts: the last draft of a page that goes replaces what it was made from, and is kept beside anything else", async () => {
  const st = memStorage();
  const [a, b] = [S.localDrafts(st), S.localDrafts(st)]; // two windows
  assert.ok(a.lastDraftMaxBytes > 1e6);
  const of = (n) => ({ v: 2, users: { ana: { parts: { m: n } } } });
  assert.equal(await a.loadDraft("1.2"), null);
  a.saveDraft("1.2", of(1), { base: null, last: true });
  assert.deepEqual(JSON.parse(st.getItem("dv-draft-v2:1.2")), of(1), "before it returns");
  const read = await a.loadDraft("1.2");
  await b.saveDraft("1.2", of(2), { base: await b.loadDraft("1.2") });
  a.saveDraft("1.2", of(3), { base: read, last: true });
  a.saveDraft("1.2", of(4), { base: undefined, last: true });
  a.saveDraft("1.2", null, { base: read, last: true });
  const all = await b.loadDraft("1.2");
  assert.deepEqual(all, [of(2), of(3), of(4)]);
  // A write made from less is refused, one made from all of them replaces them.
  await assert.rejects(b.saveDraft("1.2", of(5), { base: read }), (e) => e.code === "DV_DRAFT_CHANGED");
  assert.deepEqual(await b.loadDraft("1.2"), all);
  await b.saveDraft("1.2", of(6), { base: all });
  assert.deepEqual(await a.loadDraft("1.2"), of(6));
  assert.equal(st.m.size, 1);
  // With none stored the list says so.
  await b.saveDraft("1.2", null, { base: await b.loadDraft("1.2") });
  a.saveDraft("1.2", of(7), { base: read, last: true });
  assert.deepEqual(await b.loadDraft("1.2"), [null, of(7)]);
  // What can't be read is replaced, as ever.
  st.setItem("dv-draft-v2:1.3", "{");
  await a.saveDraft("1.3", of(1), { base: await a.loadDraft("1.3") });
  assert.deepEqual(await b.loadDraft("1.3"), of(1));
});

test("localDrafts", async () => {
  const st = memStorage();
  const d = S.localDrafts(st);
  await d.saveDraft("1.2", { x: [1] });
  assert.ok(st.m.has("dv-draft-v2:1.2"));
  assert.deepEqual(await d.loadDraft("1.2"), { x: [1] });
  await d.saveDraft("1.2", null);
  assert.equal(await d.loadDraft("1.2"), null);
  await assert.rejects(d.saveDraft("1.2", { big: "x".repeat(2000001) }), (e) => e.code === "DV_DRAFT_TOO_LARGE");
  // A UID that can't make a key: the write fails (the caller keeps the work), never a silent no-op.
  await assert.rejects(d.saveDraft("../x", { a: 1 }), (e) => e.code === "DV_DRAFTS_UNAVAILABLE");
  assert.equal(st.m.size, 0);
  assert.equal(await d.loadDraft("../x"), null);
});

test("localDrafts: a draft key takes any UID of digits and dots (a doubled dot too), as before the path rule was tightened", async () => {
  const st = memStorage();
  st.setItem("dv-draft-v1:1..2", JSON.stringify({ v: 1, parts: { m: 1 } }));
  const d = S.localDrafts(st);
  assert.deepEqual(await d.loadDraft("1..2"), { v: 1, parts: { m: 1 } }, "an older draft stays readable");
  await d.saveDraft("1..2", { v: 2, users: { ana: { parts: {} } } });
  assert.ok(st.m.has("dv-draft-v2:1..2"));
  await assert.rejects(d.saveDraft("..", { a: 1 }), (e) => e.code === "DV_DRAFTS_UNAVAILABLE");
});

test("localDrafts: a v2 write removes the v1 draft only when it is the one last read (an older tab may have written since)", async () => {
  const st = memStorage();
  const d = S.localDrafts(st);
  st.setItem("dv-draft-v1:1.2", JSON.stringify({ v: 1, user: "Ana", parts: { m: 1 } }));
  await d.loadDraft("1.2");
  st.setItem("dv-draft-v1:1.2", JSON.stringify({ v: 1, user: "Ana", parts: { m: 2 } })); // the older tab, after the read
  await d.saveDraft("1.2", { v: 2, users: { ana: { parts: { m: 1 } } } });
  assert.ok(st.m.has("dv-draft-v1:1.2"), "the newer v1 draft is kept");
  await d.loadDraft("1.2"); // read again: now it is in what is written next
  await d.saveDraft("1.2", { v: 2, users: { ana: { parts: { m: 2 } } } });
  assert.ok(!st.m.has("dv-draft-v1:1.2"), "removed once read");
  // Never read: kept.
  const st2 = memStorage();
  st2.setItem("dv-draft-v1:1.3", JSON.stringify({ v: 1, parts: { m: 3 } }));
  await S.localDrafts(st2).saveDraft("1.3", { v: 2, users: {} });
  assert.ok(st2.m.has("dv-draft-v1:1.3"));
});

test("sinks construct and store when localStorage access throws; drafts report DV_DRAFTS_UNAVAILABLE", async () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("SecurityError"); } });
  try {
    const dir = new S.DirectorySink(fake.fakeDirectory());
    const dl = new S.DownloadSink({ doc: fakeDoc() });
    assert.deepEqual((await dir.store([obj("1.2.9")])).stored, ["1.2.9"]);
    assert.deepEqual((await dl.store([obj("1.2.9")])).stored, ["1.2.9"]);
    await assert.rejects(dir.saveDraft("1.2", { a: 1 }), (e) => e.code === "DV_DRAFTS_UNAVAILABLE");
    assert.equal(await dir.loadDraft("1.2"), null);
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  }
});

test("draft storage errors are classified", async () => {
  const quota = Object.assign(new Error("full"), { name: "QuotaExceededError" });
  const bad = { getItem() { throw new Error("SecurityError"); }, setItem() { throw quota; }, removeItem() { throw new Error("SecurityError"); } };
  const d = S.localDrafts(bad);
  await assert.rejects(d.saveDraft("1.2", { a: 1 }), (e) => e.code === "DV_DRAFT_QUOTA");
  await assert.rejects(d.saveDraft("1.2", null), (e) => e.code === "DV_DRAFTS_UNAVAILABLE");
  assert.equal(await d.loadDraft("1.2"), null);
  const d2 = S.localDrafts({ ...bad, setItem() { throw new Error("SecurityError"); } });
  await assert.rejects(d2.saveDraft("1.2", { a: 1 }), (e) => e.code === "DV_DRAFTS_UNAVAILABLE");
});

test("DownloadSink fails a duplicate path in one batch with exists", async () => {
  const doc = fakeDoc();
  const origC = URL.createObjectURL;
  URL.createObjectURL = () => "blob:fake";
  const origR = URL.revokeObjectURL;
  URL.revokeObjectURL = () => {};
  try {
    const r = await new S.DownloadSink({ doc }).store([obj("1.2.7"), obj("1.2.7", [9]), obj("1.2.8")]);
    assert.deepEqual(r.stored, ["1.2.7", "1.2.8"]);
    assert.deepEqual(r.failed, [{ sopInstanceUid: "1.2.7", error: "exists" }]);
  } finally {
    URL.createObjectURL = origC;
    URL.revokeObjectURL = origR;
  }
});

test("defaultSinkFor", () => {
  const win = { FileSystemFileHandle: { prototype: { createWritable() {} } }, document: fakeDoc() };
  assert.equal(S.defaultSinkFor({ directoryHandle: fake.fakeDirectory() }, win).kind, "directory");
  assert.equal(S.defaultSinkFor({ directoryHandle: fake.fakeDirectory() }, { document: fakeDoc() }).kind, "download");
  assert.equal(S.defaultSinkFor({}, win).kind, "download");
});

test("failure cleanup does not remove a file that became non-empty concurrently", async () => {
  const h = fake.fakeDirectory({ failWrite: ["1.2.9.dcm"] });
  const dir = await (await h.getDirectoryHandle("dcmnorm-viewer", { create: true })).getDirectoryHandle(SER, { create: true });
  const real = dir.getFileHandle.bind(dir);
  // Between the existence lookup (NotFound) and our write, another writer creates and fills the file.
  dir.getFileHandle = async (name, opts) => {
    const f = await real(name, opts);
    if (opts && opts.create) f.bytes = new Uint8Array([9, 9]);
    return f;
  };
  const r = await new S.DirectorySink(h).store([obj("1.2.9")]);
  assert.match(r.failed[0].error, /write failed/);
  assert.deepEqual([...h.tree()["dcmnorm-viewer/1.2.3/1.2.9.dcm"]], [9, 9]);
});

test("defaultSinkFor with persistence \"none\": drafts in this page's memory, never in localStorage", async () => {
  const stored = memStorage();
  const had = globalThis.localStorage;
  globalThis.localStorage = stored;
  try {
    const win = { document: {}, FileSystemFileHandle: { prototype: { createWritable() {} } } };
    for (const provider of [null, { directoryHandle: fake.fakeDirectory() }]) {
      const sink = S.defaultSinkFor(provider, win, { persistence: "none" });
      await sink.saveDraft("1.2.3", { v: 2, users: { "": { parts: {} } } });
      assert.deepEqual(await sink.loadDraft("1.2.3"), { v: 2, users: { "": { parts: {} } } }, sink.kind);
      assert.equal(sink.lastDraftMaxBytes, 0, "nothing to hand over as the page goes");
      assert.equal(sink.draftsOutlivePage, false);
      assert.equal(await S.defaultSinkFor(provider, win, { persistence: "none" }).loadDraft("1.2.3"), null, "each sink its own");
    }
    assert.equal(stored.m.size, 0);
    assert.equal(S.defaultSinkFor(null, win).draftsOutlivePage, true);
    await S.defaultSinkFor(null, win).saveDraft("1.2.3", { v: 2, users: {} });
    assert.equal(stored.m.size, 1, "by default in localStorage");
  } finally {
    if (had === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = had;
  }
});
