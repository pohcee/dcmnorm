// A study of the Imaging Data Commons as a StudyStorage (app/idc/storage.js), by the host contract (docs/viewer-host-contract.md 3 and 4), over an archive in
// this process (idc-archive.mjs).
const test = require("node:test");
const assert = require("node:assert/strict");

let Storage, Web, Api, Services, Words, Kit, Answers, Archive;
const { fetch: realFetch } = globalThis;

test.before(async () => {
  Storage = await import("../app/idc/storage.js");
  Web = await import("../app/idc/requests.js");
  Api = await import("../app/idc/api.js");
  Services = await import("../app/idc/services.js");
  Words = await import("../app/idc/words.js");
  Kit = await import("../src/testing/synthetic.js");
  Answers = await import("../src/testing/answers.js");
  Archive = await import("./idc-archive.mjs");
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

const until = async (is, what) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 2))) if (await is()) return;
  assert.fail(`never: ${what}`);
};
const quiet = () => new Promise((resolve) => setTimeout(resolve, 40));

// Opens the archive's study as the viewer does: what each event tells is read, and held against the snapshot.
async function opened(study, { archive = {}, ...options } = {}) {
  const service = Archive.archive(study, archive);
  let gate = null; // a promise that the objects wait for
  const aborted = [];
  let atOnce = 0;
  let most = 0;
  globalThis.fetch = async (url, { signal } = {}) => {
    atOnce += 1;
    most = Math.max(most, atOnce);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (gate && /\/instances\/[\d.]+$/.test(url)) await Promise.race([gate, new Promise((resolve) => signal.addEventListener("abort", resolve))]);
      if (signal && signal.aborted) {
        aborted.push(url);
        throw signal.reason;
      }
      const { status, type, body } = service.answer(url);
      return new Response(body, { status, headers: { "content-type": type } });
    } finally {
      atOnce -= 1;
    }
  };
  const states = [];
  const storage = Storage.idcStorage({
    service: Web.dicomWeb(Services.DICOMWEB, { retryMs: [1] }),
    about: (uid, signal) => Api.aboutStudy(Services.API, uid, signal),
    text: Words.words("en").errors,
    onState: (state) => states.push(state),
    ...options,
  });
  const out = { service, storage, states, aborted, most: () => most, hold: () => { let open; gate = new Promise((resolve) => (open = resolve)); return () => { gate = null; open(); }; } };
  out.handle = await storage.open(study.studyUid);
  out.now = await out.handle.snapshot();
  const read = async () => {
    const old = out.now;
    const changes = await out.handle.changes(old.revision);
    out.now = await out.handle.snapshot();
    if (changes.revision === out.now.revision) assert.equal(Answers.changesFault(old, changes, out.now, `changes(${old.revision})`), null);
  };
  out.handle.subscribe(() => read());
  out.of = (sop) => out.now.instances.find((i) => i.sop === sop);
  out.objects = () => service.asked.filter((path) => /\/instances\/[\d.]+$/.test(path)).map((path) => path.split("/").at(-1));
  out.isHere = (sop) => until(() => out.of(sop).bytes === "complete", `${sop} is here`);
  return out;
}

test("the list, the headers and the summary are those of the objects, and nothing is fetched that isn't waited for", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  assert.equal(s.now.listing, "complete");
  assert.equal(s.now.instances.length, study.objects.length);
  await until(() => s.now.instances.every((i) => i.header === "ready"), "all headers");
  const headers = new Map();
  for await (const { sop, dicom } of s.handle.headers(study.objects.map((o) => o.sop))) headers.set(sop, dicom);
  for (const object of study.objects) {
    assert.equal(Answers.headerFault(object, headers.get(object.sop)), null);
    assert.equal(s.of(object.sop).transferSyntax, object.transferSyntax);
    assert.ok(!headers.get(object.sop)["00020010"], "the file's own group isn't of the header");
  }
  assert.equal(Answers.summaryFault(s.now.summary, Kit.summaryOf(study.studyUid, study.objects), "the snapshot"), null);
  await quiet();
  assert.deepEqual(s.objects(), []);
  await assert.rejects(s.handle.readable(study.single.sop), { code: "DV_DATA_PENDING" });
});

test("what is demanded comes, in that order and once; a series is all of its images", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  s.handle.demand([{ sop: study.stack[3].sop, priority: "interactive" }, { series: study.stack[0].series, priority: "visible" }]);
  for (const object of study.stack) await s.isHere(object.sop);
  assert.deepEqual(s.objects().sort(), study.stack.map((o) => o.sop).sort());
  assert.equal(s.objects()[0], study.stack[3].sop);
  for (const object of study.stack) assert.equal(await Answers.readableFault(object, await s.handle.readable(object.sop)), null);
  assert.equal(s.of(study.single.sop).bytes, "none");
});

test("at most six requests run at once", async () => {
  const objects = Array.from({ length: 40 }, (_, i) => Archive.image(1, 1 + (i % 8), i + 1));
  const s = await opened({ studyUid: Kit.uid(1), objects });
  s.handle.demand([...new Set(objects.map((o) => o.series))].map((series) => ({ series, priority: "visible" })));
  for (const { sop } of objects) await s.isHere(sop);
  assert.ok(s.most() <= 6, `${s.most()} at once`);
});

test("what is no longer demanded is dropped, and comes when it is demanded again", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  await until(() => s.now.instances.every((i) => i.header === "ready"), "all headers");
  const go = s.hold();
  s.handle.demand([{ series: study.stack[0].series, priority: "visible" }]);
  await quiet();
  s.handle.demand([{ sop: study.single.sop, priority: "interactive" }]);
  await until(() => s.aborted.length === study.stack.length, "the stack's requests are dropped");
  go();
  await s.isHere(study.single.sop);
  assert.ok(study.stack.every((o) => s.of(o.sop).bytes === "none"));
  s.handle.demand([{ sop: study.stack[0].sop, priority: "interactive" }]);
  await s.isHere(study.stack[0].sop);
});

test("a list of several pages: opens with the first, and is complete with the last", async () => {
  for (const [count, pages] of [[25, 3], [20, 3]]) {
    const objects = Array.from({ length: count }, (_, i) => Archive.image(1, 1 + (i % 2), count - i));
    const s = await opened({ studyUid: Kit.uid(1), objects }, { page: 10 });
    assert.equal(s.now.listing, "partial");
    assert.equal(s.now.instances.length, 10);
    await until(() => s.now.listing === "complete" && s.now.instances.every((i) => i.header === "ready"), "the whole list with its headers");
    assert.equal(new Set(s.now.instances.map((i) => i.sop)).size, count);
    assert.equal(s.service.asked.filter((path) => path.includes("/instances?")).length, pages);
  }
});

test("a list that breaks off stays partial, and the page says so", async () => {
  const objects = Array.from({ length: 25 }, (_, i) => Archive.image(1, 1, i + 1));
  const study = { studyUid: Kit.uid(1), objects };
  const service = {};
  const s = await opened(study, { page: 10, service: new Proxy(service, { get: (_, name) => async (...args) => {
    const real = Web.dicomWeb(Services.DICOMWEB, { retryMs: [] });
    if (name === "instances" && args[1].offset === 20) throw new Web.ServiceError("failed", "HTTP 500", 500);
    return real[name](...args);
  } }) });
  await until(() => s.states.at(-1).problem, "a problem");
  assert.match(s.states.at(-1).problem, /incomplete/);
  assert.equal(s.now.listing, "partial");
  assert.equal(s.now.instances.length, 20);
});

test("small derived objects come unasked; a large one waits until it is loaded", async () => {
  const [ct, seg, sr, large] = [1, 2, 3, 4].map((n) => Archive.image(1, n, 1));
  const objects = [ct, Archive.asModality(seg, "SEG"), Archive.asModality(sr, "SR"), Archive.asModality(large, "SEG")];
  const s = await opened({ studyUid: Kit.uid(1), objects }, { archive: { sizes: { [large.series]: 90e6 } } });
  await s.isHere(seg.sop);
  await s.isHere(sr.sop);
  assert.equal(s.of(ct.sop).bytes, "none");
  assert.equal(s.of(large.sop), undefined);
  assert.deepEqual(s.states.at(-1).held, [{ series: large.series, name: "SERIES 4", modality: "SEG", bytes: 90e6, objects: 1 }]);
  s.storage.load(large.series);
  await until(() => s.of(large.sop), "it is listed");
  await s.isHere(large.sop);
  assert.deepEqual(s.states.at(-1).held, []);
});

test("many derived objects: only as many as are small together; a derived object isn't dropped with the demand", async () => {
  const derived = [2, 3, 4].map((n) => Archive.asModality(Archive.image(1, n, 1), "SEG"));
  const sizes = Object.fromEntries(derived.map((o) => [o.series, 40e6]));
  const s = await opened({ studyUid: Kit.uid(1), objects: [Archive.image(1, 1, 1), ...derived] }, { archive: { sizes } });
  s.handle.demand([]);
  await s.isHere(derived[0].sop);
  await s.isHere(derived[1].sop);
  assert.deepEqual(s.states.at(-1).held.map((h) => h.series), [derived[2].series]);
});

test("the series that the page was asked for is never held back, and neither is the only thing there is", async () => {
  const [ct, large] = [Archive.image(1, 1, 1), Archive.asModality(Archive.image(1, 2, 1), "SEG")];
  const sizes = { [ct.series]: 400e6, [large.series]: 90e6 };
  const asked = await opened({ studyUid: Kit.uid(1), objects: [ct, large] }, { archive: { sizes }, series: ct.series });
  assert.deepEqual(asked.now.instances.map((i) => i.sop), [ct.sop]);
  assert.equal(asked.storage.hasImages(ct.series), true);
  assert.equal(asked.storage.hasImages(large.series), false);
  assert.equal(asked.storage.hasImages("1.2.3"), false);
  const only = await opened({ studyUid: Kit.uid(1), objects: [large] }, { archive: { sizes } });
  assert.deepEqual(only.now.instances.map((i) => i.sop), [large.sop]);
});

test("without the API the study opens too", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study, { about: async () => { throw new Error("down"); } });
  assert.equal(s.now.instances.length, study.objects.length);
  assert.equal(s.states.at(-1).about, null);
});

test("slides are left out, and a study of nothing else doesn't open", async () => {
  const [ct, slide, seg] = [1, 2, 3].map((n) => Archive.image(1, n, 1));
  const slides = [Archive.asModality(slide, "SM"), Archive.asModality(seg, "SEG")];
  const s = await opened({ studyUid: Kit.uid(1), objects: [ct, ...slides] });
  assert.deepEqual(s.now.instances.map((i) => i.sop), [ct.sop]);
  assert.deepEqual(s.now.summary.modalities, ["CT"]);
  assert.equal(s.states.at(-1).slides, 2);
  await assert.rejects(opened({ studyUid: Kit.uid(1), objects: slides }), { code: "DV_UNSUPPORTED", message: /slides only/ });
});

test("a study that isn't there, a service that is down or refuses: which one it is", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  const told = s.states.length;
  await assert.rejects(s.storage.open(Kit.uid(2)), { code: "DV_STUDY_NOT_FOUND" });
  assert.ok(s.states.length > told, "the page is told, or its bar goes on asking");
  s.service.fail(/\/series$/, 500);
  await assert.rejects(s.storage.open(study.studyUid), { code: "DV_STORAGE_FAILED", message: /didn't answer/ });
  s.service.fail(/\/series$/, 429);
  await assert.rejects(s.storage.open(study.studyUid), { code: "DV_STORAGE_FAILED", message: /no more requests/ });
});

test("an opening that is aborted ends its requests", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  const stop = new AbortController();
  const reason = new Error("another study");
  const opening = s.storage.open(study.studyUid, { signal: stop.signal });
  stop.abort(reason);
  await assert.rejects(opening);
});

test("an object that failed: Try again asks for it once more, whatever priority the viewer names it with", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  const { sop } = study.single;
  for (const priority of ["interactive", "thumbnail"]) {
    s.service.fail(/instances\/[\d.]+$/, 404);
    const target = priority === "interactive" ? sop : study.stack[0].sop;
    s.handle.demand([{ sop: target, priority }]);
    await until(() => s.of(target).bytes === "failed", "it failed");
    assert.deepEqual({ ...s.of(target).error, message: "" }, { code: "DV_STORAGE_FAILED", message: "", retrying: false });
    s.handle.demand([]);
    await quiet();
    assert.equal(s.objects().filter((o) => o === target).length, 1, "not asked for again by itself");
    s.service.fail(/instances\/[\d.]+$/, null);
    s.handle.demand([{ sop: target, priority }]);
    await s.isHere(target);
    assert.equal(s.of(target).error, undefined);
  }
});

test("Try again that fails again is answered by a change", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  const { sop } = study.single;
  s.service.fail(/instances\/[\d.]+$/, 404);
  s.handle.demand([{ sop, priority: "interactive" }]);
  await until(() => s.of(sop).bytes === "failed", "it failed");
  const { revision } = s.now;
  s.handle.demand([{ sop, priority: "interactive" }]);
  await until(() => s.objects().length === 2 && s.of(sop).bytes === "failed" && s.now.revision > revision, "it failed again");
});

test("a service that refuses is left alone until Try again, which brings all that it refused", async () => {
  const study = Kit.syntheticStudy(1);
  const seg = Archive.asModality(Archive.image(1, 4, 1), "SEG");
  const s = await opened({ ...study, objects: [...study.objects, seg] });
  await until(() => s.now.instances.every((i) => i.header === "ready") && s.of(seg.sop).bytes === "complete", "all but the images");
  s.service.fail(/instances\/[\d.]+$/, 429);
  s.handle.demand([{ series: study.stack[0].series, priority: "visible" }]);
  await until(() => study.stack.every((o) => s.of(o.sop).bytes === "failed"), "all that was waited for failed");
  assert.match(s.states.at(-1).problem, /no more requests/);
  await quiet();
  const before = s.service.asked.length;
  s.handle.demand([{ sop: study.single.sop, priority: "interactive" }]);
  await until(() => s.of(study.single.sop).bytes === "failed", "what is asked for now fails too");
  assert.equal(s.service.asked.length, before, "and nothing is asked of the service");

  s.service.fail(/instances\/[\d.]+$/, null);
  s.handle.demand([{ sop: study.stack[0].sop, priority: "interactive" }]);
  await until(() => s.now.instances.every((i) => i.bytes !== "failed"), "nothing is failed any more");
  assert.equal(s.states.at(-1).problem, null);
  s.handle.demand([{ series: study.stack[0].series, priority: "visible" }]);
  for (const object of study.stack) await s.isHere(object.sop);
});

test("a refusal before the headers leaves something of each series to try again", async () => {
  const study = Kit.syntheticStudy(1);
  const service = Web.dicomWeb(Services.DICOMWEB, { retryMs: [] });
  let refuses = true;
  const s = await opened(study, { service: { ...service, metadata: async (...args) => {
    if (refuses) throw new Web.ServiceError("refused", "HTTP 429", 429);
    return service.metadata(...args);
  } } });
  await until(() => s.now.instances.filter((i) => i.bytes === "failed").length === 3, "one of each series failed");
  refuses = false;
  s.handle.demand([{ sop: study.stack[0].sop, priority: "thumbnail" }]);
  await until(() => s.now.instances.every((i) => i.header === "ready" && i.bytes !== "failed"), "all is as it should be");
});

test("a series whose headers can't be had: one of its files is fetched instead", async () => {
  const study = Kit.syntheticStudy(1);
  const service = Web.dicomWeb(Services.DICOMWEB, { retryMs: [] });
  const s = await opened(study, { service: { ...service, metadata: async (uid, series, signal) => {
    if (series === study.stack[0].series) throw new Web.ServiceError("failed", "HTTP 500", 500);
    return service.metadata(uid, series, signal);
  } } });
  await s.isHere(study.stack[0].sop);
  assert.deepEqual(s.objects(), [study.stack[0].sop]);
  assert.equal(s.of(study.stack[0].sop).header, "none");
});

test("a closed study asks for nothing more", async () => {
  const study = Kit.syntheticStudy(1);
  const s = await opened(study);
  s.hold();
  s.handle.demand([{ series: study.stack[0].series, priority: "visible" }]);
  await quiet();
  const before = s.service.asked.length;
  s.handle.close();
  s.storage.load(study.stack[0].series);
  await quiet();
  assert.equal(s.service.asked.length, before);
  assert.ok(s.aborted.length, "what was running is ended");
});
