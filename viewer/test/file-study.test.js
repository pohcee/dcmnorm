// A study whose files lie in a bucket as a StudyStorage (src/sources/file-study.js), by the host contract (docs/viewer-host-contract.md 3 and 4), over an
// archive in this process (idc-archive.mjs).
const test = require("node:test");
const assert = require("node:assert/strict");

let Files, Buckets, Api, Head, Kit, Answers, Archive, Fixtures, wasm;
const { fetch: realFetch } = globalThis;
const SLIDE = "1.2.840.10008.5.1.4.1.1.77.1.6";
const TEXT = { notFound: "no such study", missing: "no such file", failed: "no answer", list: "incomplete", full: "no room" };

test.before(async () => {
  Files = await import("../src/sources/file-study.js");
  Buckets = await import("../src/sources/buckets.js");
  Api = await import("../src/sources/idc/api.js");
  Head = await import("../src/sources/file-head.js");
  Kit = await import("../src/testing/synthetic.js");
  Answers = await import("../src/testing/answers.js");
  Archive = await import("./idc-archive.mjs");
  Fixtures = await import("./fixtures.mjs");
  wasm = await Fixtures.loadWasm();
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const until = async (is, what) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 2))) if (await is()) return;
  assert.fail(`never: ${what}`);
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 120));
const big = (series, number, more) => Archive.image(1, series, number, { rows: 256, cols: 256, ...more }); // more than the first bytes that are read of it

// A folder for the ranges in memory.
function memory() {
  const made = { kept: [], isClosed: false };
  made.files = async () => ({
    keep: async (blob) => (made.kept.push(blob.size), { getFile: async () => blob, blob }),
    close: () => (made.isClosed = true),
  });
  return made;
}

// Opens the archive's study as the viewer does: what each event tells is read, and held against the snapshot.
async function opened(study, { archive = {}, more = {}, prepare = () => {}, ...options } = {}) {
  const service = Archive.archive([study], archive);
  prepare(service);
  let gate = null; // a promise that the rests of the files wait for
  const aborted = [];
  let atOnce = 0;
  let most = 0;
  globalThis.fetch = async (url, { signal, body, headers = {} } = {}) => {
    atOnce += 1;
    most = Math.max(most, atOnce);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (gate && headers.Range && !headers.Range.startsWith("bytes=0-")) await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve))]);
      if (signal && signal.aborted) {
        aborted.push(url);
        throw signal.reason;
      }
      const { status, type, body: answer } = service.answer(url, { body, range: headers.Range });
      return new Response(answer, { status, headers: { "content-type": type } });
    } finally {
      atOnce -= 1;
    }
  };
  const states = [];
  const ranges = memory();
  const given = { retryMs: [1] };
  const storage = Files.fileStudies({
    archive: {
      async find(uid, signal) {
        const found = await Api.studyOf(Api.API, uid, { ...given, signal });
        if (found) for (const own of found.series) own.files = (stop) => Buckets.listFiles(own, { ...given, signal: stop });
        return found;
      },
      read: (file, from, to, signal) => Buckets.readFile(file, from, to, { ...given, signal }),
      head: (bytes, isWhole) => Head.readHead(wasm, bytes, isWhole),
      ...more,
    },
    text: TEXT,
    onState: (state) => states.push(state),
    files: ranges.files,
    ...options,
  });
  const out = { service, storage, states, aborted, ranges, most: () => most, hold: () => { let open; gate = new Promise((resolve) => (open = resolve)); return () => { gate = null; open(); }; } };
  out.handle = await storage.open(study.studyUid);
  out.now = await out.handle.snapshot();
  out.handle.subscribe(async () => {
    const old = out.now;
    const changes = await out.handle.changes(old.revision);
    out.now = await out.handle.snapshot();
    if (changes.revision === out.now.revision) assert.equal(Answers.changesFault(old, changes, out.now, `changes(${old.revision})`), null);
  });
  out.of = (sop) => out.now.instances.find((i) => i.sop === sop);
  out.reads = (sop) => service.asked.filter((asked) => asked.startsWith(`read ${sop} `)).map((asked) => asked.split(" ")[2]);
  out.isHere = (sop) => until(() => out.of(sop)?.bytes === "complete", `${sop} is here`);
  out.isListed = () => until(() => out.now.listing === "complete", "the whole list");
  return out;
}

test("the list, the headers and the summary are those of the files, and all of it comes, each byte once", async () => {
  const study = Kit.syntheticStudy(1, { rows: 256, cols: 256 });
  const s = await opened(study);
  await s.isListed();
  assert.equal(s.now.instances.length, study.objects.length);
  const headers = new Map();
  for await (const { sop, dicom } of s.handle.headers(study.objects.map((o) => o.sop))) headers.set(sop, dicom);
  for (const object of study.objects) {
    assert.equal(Answers.headerFault(object, headers.get(object.sop)), null);
    assert.equal(s.of(object.sop).transferSyntax, object.transferSyntax);
    assert.equal(s.of(object.sop).size, object.bytes.length);
  }
  assert.equal(Answers.summaryFault(s.now.summary, Kit.summaryOf(study.studyUid, study.objects), "the snapshot"), null);
  for (const object of study.objects) {
    await s.isHere(object.sop); // nobody waits for them
    assert.equal(await Answers.readableFault(object, await s.handle.readable(object.sop)), null);
    let next = 0;
    for (const [from, to] of s.reads(object.sop).map((range) => range.split("-").map(Number))) {
      assert.equal(from, next, "no byte twice");
      next = to + 1;
    }
  }
});

test("opens with one object of each series, and is complete with the last", async () => {
  const objects = Array.from({ length: 40 }, (_, i) => Archive.image(1, 1 + (i % 2), 40 - i));
  const s = await opened({ studyUid: Kit.uid(1), objects }, { archive: { pageSize: 7 } });
  assert.equal(new Set(s.now.instances.map((i) => i.series)).size, 2);
  await s.isListed();
  assert.equal(new Set(s.now.instances.map((i) => i.sop)).size, 40);
  assert.ok(s.most() <= 64, `${s.most()} requests at once`);
});

test("says how many objects each series has, and lists the ones that are shown before the others", async () => {
  const objects = [1, 2, 3, 4].flatMap((series) => Array.from({ length: 30 }, (_, i) => big(series, i + 1)));
  const counts = Object.fromEntries([1, 2, 3, 4].map((series) => [Kit.uid(1, series), 30]));
  const s = await opened({ studyUid: Kit.uid(1), objects });
  assert.deepEqual(s.now.expected.series, counts);
  const shown = [3, 4].map((series) => s.now.instances.find((i) => i.series === Kit.uid(1, series)).sop);
  s.service.asked.length = 0;
  s.handle.demand(shown.map((sop) => ({ sop })));
  await s.isListed();
  const seriesOf = new Map(objects.map((o) => [o.sop, o.series]));
  const heads = s.service.asked.filter((asked) => / 0-\d+$/.test(asked)).map((asked) => seriesOf.get(asked.split(" ")[1]));
  const last = (series) => heads.lastIndexOf(Kit.uid(1, series));
  const others = heads.slice(0, Math.min(last(3), last(4))).filter((series) => [1, 2].some((n) => series === Kit.uid(1, n)));
  assert.ok(others.length <= 64, `${others.length} of the others before them: more than were on their way`);
});

test("no image of a series that is shown is fetched before all of it is listed, and its headers are read in small pieces", async () => {
  const objects = [1, 2].flatMap((series) => Array.from({ length: 100 }, (_, i) => big(series, 100 - i)));
  const s = await opened({ studyUid: Kit.uid(1), objects });
  const shown = s.now.instances.find((i) => i.series === Kit.uid(1, 2)).sop;
  s.service.asked.length = 0;
  s.handle.demand([{ sop: shown, priority: "interactive" }, { series: Kit.uid(1, 2), priority: "visible" }]);
  await s.isListed();
  const seriesOf = new Map(objects.map((o) => [o.sop, o.series]));
  const reads = s.service.asked.filter((asked) => asked.startsWith("read ")).map((asked) => ({ series: seriesOf.get(asked.split(" ")[1]), from: Number(asked.match(/ (\d+)-/)[1]), to: Number(asked.match(/-(\d+)$/)[1]) }));
  const heads = reads.filter(({ from, series }) => from === 0 && series === Kit.uid(1, 2));
  const body = reads.findIndex(({ from, series }) => from > 0 && series === Kit.uid(1, 2));
  const last = reads.findLastIndex(({ from, series }) => from === 0 && series === Kit.uid(1, 2));
  assert.ok(body < 0 || body > last, "a file is fetched before the last header");
  assert.ok(heads.every(({ to }) => to < 8192), "headers of a few hundred bytes");
});

test("what is demanded comes before the rest; what no longer is, is dropped", async () => {
  const objects = [1, 2, 3].flatMap((series) => [1, 2, 3, 4, 5, 6].map((n) => big(series, n)));
  let go;
  const s = await opened({ studyUid: Kit.uid(1), objects }, { prepare: () => {} });
  go = s.hold();
  await s.isListed();
  const wanted = objects.filter((o) => o.series === Kit.uid(1, 3) && s.of(o.sop).bytes === "none");
  s.handle.demand([{ series: Kit.uid(1, 3), priority: "visible" }]);
  await quiet();
  s.handle.demand([]);
  await until(() => s.aborted.length > 0, "a request is dropped");
  s.handle.demand([{ sop: wanted.at(-1).sop, priority: "interactive" }]);
  go();
  for (const { sop } of objects) await s.isHere(sop);
});

test("a list that breaks off stays partial, says so, and goes on when it is asked for again", async () => {
  const objects = [Archive.image(1, 1, 1), Archive.image(1, 1, 2), Archive.image(1, 2, 1)];
  const s = await opened({ studyUid: Kit.uid(1), objects }, { prepare: (service) => service.fail(new RegExp(`list ${Kit.uid(1, 2)}$`), 403) });
  await until(() => s.now.instances.length === 2, "the first series");
  await quiet();
  assert.equal(s.now.listing, "partial");
  assert.equal(s.states.at(-1).problem, "incomplete");
  s.service.fail(new RegExp(`list ${Kit.uid(1, 2)}$`), null);
  s.storage.listAgain();
  await s.isListed();
  assert.equal(s.now.instances.length, 3);
  assert.equal(s.states.at(-1).problem, null);
});

test("a large segmentation waits until it is loaded; small derived objects come", async () => {
  const [ct, seg, sr, large] = [1, 2, 3, 4].map((n) => Archive.image(1, n, 1));
  const objects = [ct, Archive.asModality(seg, "SEG"), Archive.asModality(sr, "SR"), Archive.asModality(large, "SEG")];
  const s = await opened({ studyUid: Kit.uid(1), objects }, { archive: { sizes: { [large.series]: 90e6 } } });
  await s.isHere(seg.sop);
  await s.isHere(sr.sop);
  await s.isListed();
  assert.equal(s.of(large.sop), undefined);
  assert.deepEqual(s.states.at(-1).held, [{ series: large.series, name: "SERIES 4", modality: "SEG", bytes: 90e6 }]);
  s.storage.load(large.series);
  await until(() => s.of(large.sop), "it is listed");
  await s.isHere(large.sop);
  assert.deepEqual(s.states.at(-1).held, []);
});

test("many derived objects: only as many as are small together", async () => {
  const derived = [2, 3, 4].map((n) => Archive.asModality(Archive.image(1, n, 1), "SEG"));
  const sizes = Object.fromEntries(derived.map((o) => [o.series, 40e6]));
  const s = await opened({ studyUid: Kit.uid(1), objects: [Archive.image(1, 1, 1), ...derived] }, { archive: { sizes } });
  assert.deepEqual(s.states.at(-1).held.map((h) => h.series), [derived[2].series]);
});

test("a derived series that was asked for counts with the others, wherever it is in the list", async () => {
  const derived = [2, 3, 4].map((n) => Archive.asModality(Archive.image(1, n, 1), "SEG"));
  const sizes = Object.fromEntries(derived.map((o) => [o.series, 40e6]));
  const s = await opened({ studyUid: Kit.uid(1), objects: [Archive.image(1, 1, 1), ...derived] }, { archive: { sizes }, asked: derived[2].series });
  assert.deepEqual(s.states.at(-1).held.map((h) => h.series), [derived[1].series]);
});

test("the series that was asked for is never held back, and neither is the only thing there is", async () => {
  const [ct, large] = [Archive.image(1, 1, 1), Archive.asModality(Archive.image(1, 2, 1), "SEG")];
  const sizes = { [ct.series]: 400e6, [large.series]: 90e6 };
  const asked = await opened({ studyUid: Kit.uid(1), objects: [ct, large] }, { archive: { sizes }, asked: ct.series });
  assert.deepEqual(asked.now.instances.map((i) => i.sop), [ct.sop]);
  assert.equal(asked.storage.hasImages(ct.series), true);
  assert.equal(asked.storage.hasImages(large.series), false);
  assert.equal(asked.storage.hasImages("1.2.3"), false);
  const only = await opened({ studyUid: Kit.uid(1), objects: [large] }, { archive: { sizes } });
  assert.deepEqual(only.now.instances.map((i) => i.sop), [large.sop]);
});

test("a slide is read by the ranges that are asked for, never whole, and its files go when it is closed", async () => {
  const slide = Archive.asModality(big(1, 1, { rows: 1024, cols: 1024 }), "SM", SLIDE);
  // The kit's asModality keeps only the end of the pixels: a file of 2 MB again.
  const bytes = Kit.part10({ ...slide.header, "7FE00010": { vr: "OW", bytes: Uint8Array.from({ length: 2 << 20 }, (_, i) => i % 251) } });
  const object = { ...slide, bytes, size: bytes.length };
  const s = await opened({ studyUid: Kit.uid(1), objects: [object] });
  await s.isListed();
  assert.equal(s.of(object.sop).header, "ready");
  await quiet();
  assert.equal(s.of(object.sop).bytes, "none");
  assert.deepEqual(s.handle.onDemand, { bytes: true, frames: false, rest: false });
  s.handle.demand([
    { sop: object.sop, ranges: [[1500000, 1000], [1501000, 500], [1900000, 10]], priority: "interactive" },
    { sop: object.sop, ranges: [[0, 65536], [1500500, 2000]], priority: "next" },
  ]);
  await until(() => s.of(object.sop).received >= 65536 + 2500 + 10, "the ranges");
  await quiet();
  const readable = await s.handle.readable(object.sop);
  assert.equal(readable.kind, "parts");
  assert.equal(readable.size, bytes.length);
  let end = 0;
  for (const { at, length, offset, handle } of readable.parts) {
    assert.ok(at >= end, "parts don't overlap");
    end = at + length;
    const held = new Uint8Array(await handle.blob.slice(offset, offset + length).arrayBuffer());
    assert.equal(Answers.differsAt(held, bytes.subarray(at, end)), -1);
  }
  assert.equal(s.of(object.sop).available, 65536);
  assert.ok(!s.reads(object.sop).some((range) => range === `0-65535`), "what was read to list it isn't fetched again");
  assert.ok(s.of(object.sop).received < 200000);
  s.handle.close();
  await until(() => s.ranges.isClosed, "the files are gone");
});

test("a study that isn't there, an archive that is down: which one it is", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  await assert.rejects(s.storage.open(Kit.uid(2)), { code: "DV_STUDY_NOT_FOUND", message: "no such study" });
  s.service.fail(/^sql/, 500);
  await assert.rejects(s.storage.open(study.studyUid), { code: "DV_STORAGE_FAILED", message: "no answer (HTTP 500)" });
  s.service.fail(/^sql/, null);
  s.service.fail(/^list/, 500);
  await assert.rejects(s.storage.open(study.studyUid), { code: "DV_STORAGE_FAILED" });
});

test("an opening that is aborted ends", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  const stop = new AbortController();
  const opening = s.storage.open(study.studyUid, { signal: stop.signal });
  stop.abort(new Error("another study"));
  await assert.rejects(opening);
});

test("an object that failed is asked for once more by Try again, and each answer is a change", async () => {
  const object = big(1, 1);
  const s = await opened({ studyUid: Kit.uid(1), objects: [object] }, { prepare: (service) => service.fail(/^read \S+ 65536/, 404) });
  const { sop } = object;
  await until(() => s.of(sop).bytes === "failed", "it failed");
  assert.deepEqual(s.of(sop).error, { code: "DV_STORAGE_FAILED", message: "no such file (HTTP 404)", retrying: false });
  await quiet();
  assert.equal(s.reads(sop).length, 2, "not asked for again by itself");
  const { revision } = s.now;
  s.handle.demand([{ sop, priority: "interactive" }]);
  await until(() => s.reads(sop).length === 3 && s.of(sop).bytes === "failed" && s.now.revision > revision, "it failed again");
  s.service.fail(/^read \S+ 65536/, null);
  s.handle.demand([{ sop, priority: "interactive" }]);
  await s.isHere(sop);
  assert.equal(s.of(sop).error, undefined);
});

test("a closed study asks for nothing more", async () => {
  const s = await opened({ studyUid: Kit.uid(1), objects: [1, 2, 3].map((n) => big(1, n)) });
  s.hold();
  await quiet();
  s.handle.close();
  const before = s.service.asked.length;
  s.storage.load(Kit.uid(1, 1));
  s.storage.listAgain();
  await quiet();
  assert.equal(s.service.asked.length, before);
});

test("a browser that has no room for more files: what can't come is failed with the reason, and the reader can try again", async () => {
  const RealBlob = globalThis.Blob;
  let left = 2; // files that there is room for
  let isFull = true;
  // As Chromium does it: the Blob is given, and reading it fails.
  globalThis.Blob = class extends RealBlob {
    slice(...range) {
      if (range[0] !== -1 || !isFull || left-- > 0) return super.slice(...range);
      this.arrayBuffer = async () => { throw new DOMException("The requested file could not be read", "NotReadableError"); };
      return this;
    }
  };
  try {
    const objects = Array.from({ length: 30 }, (_, i) => big(1, i + 1));
    const s = await opened({ studyUid: Kit.uid(1), objects });
    await until(() => s.now.instances.filter((i) => i.bytes === "failed").length === 28, "the others are failed");
    const failed = s.now.instances.filter((i) => i.bytes === "failed");
    assert.deepEqual([failed[0].error.code, failed[0].error.message], ["DV_STORAGE_FAILED", "no room"]);
    assert.equal(s.now.instances.filter((i) => i.bytes === "complete").length, 2);
    const tried = objects.filter(({ sop }) => s.reads(sop).some((range) => !range.startsWith("0-"))).length;
    assert.ok(tried <= 12, `${tried}: the others aren't asked for`);
    // The reader tries one again, with room for it now.
    isFull = false;
    s.handle.demand([{ sop: failed[0].sop, priority: "interactive" }]);
    await s.isHere(failed[0].sop);
  } finally {
    globalThis.Blob = RealBlob;
  }
});

test("a request that fails because the browser is full isn't told as the network's failure", async () => {
  const RealBlob = globalThis.Blob;
  const objects = Array.from({ length: 30 }, (_, i) => big(1, i + 1));
  const failing = (service) => {
    const { answer } = service;
    service.answer = (url, asked) => {
      if (asked.range && !asked.range.startsWith("bytes=0-")) throw new TypeError("Failed to fetch");
      return answer(url, asked);
    };
  };
  const reasons = async () => {
    const s = await opened({ studyUid: Kit.uid(1), objects }, { prepare: failing });
    await until(() => s.now.instances.filter((i) => i.bytes === "failed").length === 30, "all are failed");
    return s.now.instances.filter((i) => i.bytes === "failed").map((i) => i.error.message);
  };
  const lost = await reasons();
  assert.match(lost[0], /^no answer/);
  globalThis.Blob = class extends RealBlob {
    slice(...range) {
      if (range[0] !== -1) return super.slice(...range);
      return { arrayBuffer: async () => { throw new DOMException("The requested file could not be read", "NotReadableError"); } };
    }
  };
  try {
    const full = await reasons();
    assert.deepEqual([...new Set(full)], ["no room"]);
  } finally {
    globalThis.Blob = RealBlob;
  }
});

test("single frames are asked of the archive that has them, with the object's series; the handle says so, and closing it ends them", async () => {
  const study = Kit.syntheticStudy(1);
  const [{ sop, series }] = study.objects;
  assert.equal((await opened(study)).handle.onDemand.frames, false);
  const asked = [];
  const s = await opened(study, { more: { frames: async (...given) => (asked.push(given), given.at(-1).throwIfAborted(), "answer") } });
  assert.equal(s.handle.onDemand.frames, true);
  const signal = new AbortController().signal;
  await s.isListed();
  assert.equal(await s.handle.frames(sop, [4], { signal, priority: "next" }), "answer");
  assert.deepEqual(asked[0].slice(0, 3), [series, sop, [4]]);
  assert.equal(asked[0][3].aborted, false);
  await assert.rejects(s.handle.frames("1.2.3", [4], { signal, priority: "next" }), /no such object/);
  s.handle.close();
  assert.equal(asked[0][3].aborted, true);
});
