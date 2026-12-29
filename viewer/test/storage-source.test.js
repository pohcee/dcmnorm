// StorageSource (src/core/storage/): a study opened from a host's storage object (docs/viewer-host-contract.md section 3),
// over the fake storage of the conformance kit (src/testing/). The workers run in this process; a browser and OPFS:
// test/ui/storage.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

let K;
let T;
const open = new Set();
test.before(async () => {
  K = await import("./storage-kit.mjs");
  T = await import("../src/testing/synthetic.js");
});
test.afterEach(() => {
  for (const source of open) source.close();
  open.clear();
});

function openSource(...args) {
  const source = K.openSource(...args);
  open.add(source);
  return source;
}

const sops = (metadata) => metadata.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));
const code = (expected) => (error) => {
  assert.equal(error.code, expected, error.message);
  return true;
};

// ---- opening ----------------------------------------------------------------------------------------------------------------

test("the study is laid out from its headers: no byte is there, and none is asked for", async () => {
  const { storage, study, studyUid, objects, multiframe } = K.listedStudy();
  const source = openSource(storage, studyUid);
  assert.deepEqual(await source.ready, { studyUid });
  const metadata = await K.metadata(source, studyUid);
  assert.deepEqual(sops(metadata).sort(), objects.map((o) => o.sop).sort());
  assert.equal(metadata.PatientName, "SYNTHETIC^ALPHA");
  const multi = metadata.series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === multiframe.sop);
  assert.deepEqual([Number(multi.NumberOfFrames), multi.Rows, multi.TransferSyntaxUID], [8, 64, "1.2.840.10008.1.2.1"]);
  assert.equal(study.calls.readable, 0);
  assert.equal(source.studyState(studyUid).done, false);
});

test("what it can do: never `render`, `server`, `movie`, `mprReformat`; it keeps no index", async () => {
  const { storage, studyUid } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal(source.kind, "storage");
  for (const c of ["textureFirst", "metadata", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "addObjects", "wsi", "segmentations", "parametricMaps", "palettes"]) assert.equal(source.can(c), true, c);
  for (const c of ["render", "server", "movie", "mprReformat", "warm"]) assert.equal(source.can(c), false, c);
  // Its own workers and no registration worker (the tests'): it can't register (test/registration-storage.test.js).
  assert.equal(source.can("register"), false);
  assert.equal(source._frameIndexCache, null);
});

test("an error that the host throws from open is the one the viewer fails with", async () => {
  const { storage } = K.listedStudy();
  await assert.rejects(openSource(storage, "1.2.3").ready, code("DV_STUDY_NOT_FOUND"));
  const { storage: other, study, studyUid } = K.listedStudy();
  study.before = async (call) => {
    if (call === "open") throw Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" });
  };
  await assert.rejects(openSource(other, studyUid).ready, (error) => error.code === "DV_ACCESS_DENIED" && error.message === "not yours");
});

test("a study whose list is empty opens, with what the summary says of it, and grows", async () => {
  const { studyUid, objects, single } = K.syntheticStudy();
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  study.describe(K.summaryOf(studyUid, objects));
  const source = openSource(storage, studyUid);
  await source.ready;
  const empty = await K.metadata(source, studyUid);
  assert.deepEqual([empty.series.length, empty.PatientName, empty.StudyDescription], [0, "SYNTHETIC^ALPHA", "SYNTHETIC STUDY 1"]);
  study.list([single]);
  // Told when it is listed, and again when its header has been read.
  await K.until(async () => sops(await K.metadata(source, studyUid)).length === 1);
  assert.ok(source.news.some((n) => n.layout));
  assert.deepEqual(sops(await K.metadata(source, studyUid)), [single.sop]);
});

test("only the study asked for and the ones that the host names as related can be opened", async () => {
  const { storage, studyUid } = K.listedStudy(1);
  const prior = K.syntheticStudy(2);
  storage.study(prior.studyUid).list(prior.objects, { listing: "complete", summary: K.summaryOf(prior.studyUid, prior.objects) });
  const source = openSource(storage, studyUid);
  await source.ready;
  await assert.rejects(K.metadata(source, prior.studyUid), code("LOCAL_STUDY_NOT_FOUND"));
  storage.relate(studyUid, [K.summaryOf(prior.studyUid, prior.objects), K.summaryOf(studyUid, [])]);
  assert.deepEqual((await source.related(studyUid)).map((s) => s.studyInstanceUID), [prior.studyUid]);
  assert.equal(sops(await K.metadata(source, prior.studyUid)).length, prior.objects.length);
  assert.equal(storage.opened.size, 2);
});

test("one patient's are the open study's related ones as the host named them, and no others", async () => {
  const { storage, studyUid } = K.listedStudy(1);
  const [prior, other, third] = [2, 3, 4].map((n) => K.syntheticStudy(n));
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal(source.samePatient(studyUid, prior.studyUid), false); // not asked yet
  storage.relate(studyUid, [K.summaryOf(prior.studyUid, prior.objects)]);
  storage.relate(prior.studyUid, [K.summaryOf(other.studyUid, other.objects), K.summaryOf(studyUid, [])]);
  await source.related(studyUid);
  await source.related(prior.studyUid); // what is related to another study isn't to this one
  assert.equal(source.samePatient(studyUid, prior.studyUid), true);
  assert.equal(source.samePatient(studyUid, other.studyUid), false);
  assert.equal(source.samePatient(prior.studyUid, other.studyUid), false);
  assert.equal(source.samePatient(prior.studyUid, studyUid), false); // not the study that is open here
  await assert.rejects(K.metadata(source, other.studyUid), code("LOCAL_STUDY_NOT_FOUND"));
  // Another viewer's session over the same storage, with another study open: nothing carries over.
  storage.study(other.studyUid).list(other.objects, { listing: "complete" });
  const next = openSource(storage, other.studyUid);
  await next.ready;
  assert.equal(next.samePatient(other.studyUid, prior.studyUid), false);
  assert.equal(next.samePatient(studyUid, prior.studyUid), false);
  // The host's last answer counts.
  storage.relate(studyUid, [K.summaryOf(third.studyUid, third.objects)]);
  await source.related(studyUid);
  assert.deepEqual([prior, third].map((s) => source.samePatient(studyUid, s.studyUid)), [false, true]);
});

// ---- waiting ------------------------------------------------------------------------------------------------------------------

test("a request for bytes that aren't there waits, and is answered when they come, in any order of arrival", async () => {
  const { storage, study, studyUid, objects, stack } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  const asked = stack.map((object) => K.image(source, object));
  assert.equal(await K.waits(Promise.race(asked)), true);
  assert.equal(source.hasPendingInteractive(), false);
  for (const i of [3, 0, 4, 2, 1]) {
    await study.arrive(stack[i].sop);
    assert.equal(K.middle(await asked[i]), stack[i].levels[0]);
  }
  assert.equal(source.studyState(studyUid).done, false);
  for (const object of objects) await study.arrive(object.sop);
  await K.until(() => source.studyState(studyUid).done);
});

test("a request that waits can be cancelled, and is answered by the instance's failure or removal", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  const [a, b, c] = stack.slice(0, 3).map((object) => K.image(source, object));
  source.cancel([a.requestId]);
  await assert.rejects(a, code("CANCELLED"));
  study.fail(stack[1].sop, { code: "DV_STORAGE_FAILED", message: "the archive has no such object", retrying: true });
  await assert.rejects(b, (error) => error.code === "DV_STORAGE_FAILED" && error.message === "the archive has no such object" && error.retrying === true);
  study.remove(stack[2].sop);
  await assert.rejects(c, /removed/);
  const state = source.studyState(studyUid);
  assert.deepEqual(state.failures.map((f) => [f.sop, String(f.number)]), [[stack[1].sop, "2"]]);
  assert.equal(source.instanceState(studyUid, stack[2].sop).state, "removed");
  assert.equal(sops(await K.metadata(source, studyUid)).includes(stack[2].sop), true, "a removed instance stays in the list");
  // A failed one that comes after all is drawn.
  await study.arrive(stack[1].sop);
  await K.until(() => source.instanceState(studyUid, stack[1].sop).state === "complete");
  assert.equal(K.middle(await K.image(source, stack[1])), stack[1].levels[0]);
});

test("an instance that fails before its header is known has a place in its series", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy(1, { header: false });
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal((await K.metadata(source, studyUid)).series.length, 0);
  study.fail(stack[0].sop);
  await K.until(() => source.news.some((n) => n.failed && n.failed.has(stack[0].sop)));
  const { series } = await K.metadata(source, studyUid);
  assert.deepEqual([series.length, series[0].SeriesInstanceUID, series[0].instances[0].SOPInstanceUID], [1, stack[0].series, stack[0].sop]);
  await assert.rejects(K.image(source, stack[0]), code("DV_STORAGE_FAILED"));
});

// ---- events -------------------------------------------------------------------------------------------------------------------

test("every event is lost: the study still completes", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy(1, { listing: "partial" });
  study.deliver = () => {};
  const source = openSource(storage, studyUid);
  await source.ready;
  const asked = K.image(source, single);
  for (const object of objects) await study.arrive(object.sop);
  study.listed();
  assert.equal(K.middle(await asked), 230);
  await K.until(() => source.studyState(studyUid).done);
});

test("a document's title and order as the host gives them: told of when they change, also alone; what makes no sense is left out", async () => {
  const { storage, study, studyUid, single, stack } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  const told = (sop) => { const { title, order } = source.instanceState(studyUid, sop); return { title, order }; };
  assert.equal("title" in source.instanceState(studyUid, single.sop), false);
  await study.arrive(single.sop);
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
  source.news.length = 0;
  study.entitle(single.sop, { title: "  Referral ", order: 2 });
  await K.until(() => source.news.some((news) => news.layout));
  assert.deepEqual(told(single.sop), { title: "Referral", order: 2 });
  assert.equal(source.instanceState(studyUid, single.sop).state, "complete", "nothing is read again");
  study.entitle(single.sop, { title: "", order: "x" });
  await K.until(() => told(single.sop).title === undefined);
  assert.equal(told(single.sop).order, undefined);
  study.entitle(stack[0].sop, { order: 0 });
  await K.until(() => told(stack[0].sop).order === 0);
});

test("an answer older than what is applied changes nothing, and calls never run side by side", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  let running = 0;
  study.before = async (call) => {
    if (call !== "changes") return;
    running += 1;
    assert.equal(running, 1);
    await K.tick(5);
    running -= 1;
  };
  const source = openSource(storage, studyUid);
  await source.ready;
  const old = study.changes(0);
  for (let i = 0; i < 5; i += 1) study.describe({ studyDescription: `S${i}` });
  await study.arrive(single.sop);
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
  const link = source._openLink(studyUid);
  assert.equal(link.catalog.applyChanges(old), null);
  assert.equal(link.catalog.applySnapshot({ ...old, instances: [] }), null);
  assert.equal(link.catalog.summary.studyDescription, "S4");
});

test("a full snapshot in place of a list: what it doesn't have any more was removed", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  study.items.delete(stack[0].sop);
  study.forget();
  await study.arrive(single.sop);
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "removed");
  assert.equal(K.middle(await K.image(source, single)), 230);
});

// ---- partial objects ----------------------------------------------------------------------------------------------------------

const prefixOf = (object, frames) => object.bytes.length - 64 * 64 * 2 * (object.frames - frames);

test("a multi-frame object is drawn while it arrives: the frames that are whole, and the same as the whole file's", async () => {
  const { storage, study, studyUid, multiframe } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  await study.arrive(multiframe.sop, prefixOf(multiframe, 3) + 100);
  for (let k = 0; k < 3; k += 1) assert.equal(K.middle(await K.image(source, multiframe, k)), multiframe.levels[k]);
  assert.equal(source.arrived(studyUid, multiframe.sop, 2), true);
  assert.equal(source.arrived(studyUid, multiframe.sop, 3), false);
  assert.equal(source.instanceState(studyUid, multiframe.sop).state, "arriving");
  const later = K.image(source, multiframe, 5);
  assert.equal(await K.waits(later), true);
  // Part of it as a stack: only the frames that the slab has are waited for.
  const slab = { studyInstanceUID: studyUid, sopInstanceUID: multiframe.sop, frameStart: 0, frameCount: 3 };
  const part = await source.wsRequest("studies.imageStackTexture", slab);
  assert.deepEqual([0, 1, 2].map((k) => K.middle(part, k)), multiframe.levels.slice(0, 3));
  const all = source.wsRequest("studies.imageStackTexture", { studyInstanceUID: studyUid, sopInstanceUID: multiframe.sop });
  assert.equal(await K.waits(all), true);
  await study.arrive(multiframe.sop);
  assert.equal(K.middle(await later), multiframe.levels[5]);
  const stack = await all;
  assert.deepEqual(multiframe.levels.map((_, k) => K.middle(stack, k)), multiframe.levels);
});

test("an encapsulated object, frame by frame as it arrives: each frame is the whole file's", async () => {
  for (const ts of ["1.2.840.10008.1.2.4.90", "1.2.840.10008.1.2.4.201"]) {
    const made = K.F.enhancedVolume(K.wasm, { frames: 5, rows: 32, cols: 32, ts });
    const object = { ...made, sopClass: "1.2.840.10008.5.1.4.1.1.2.1", transferSyntax: ts, frames: 5, size: made.bytes.length, header: {} };
    const storage = K.createFakeStorage();
    const study = storage.study(object.study);
    study.list([object], { header: false, listing: "complete", summary: { studyInstanceUID: object.study, modalities: ["CT"] } });
    const source = openSource(storage, object.study);
    await source.ready;
    const answers = Array.from({ length: 5 }, (_, k) => K.image(source, object, k));
    let here = 0;
    for (let at = 0; at < object.size; at += 700) {
      await study.arrive(object.sop, at);
      await K.tick(8);
      here = Math.max(here, [0, 1, 2, 3, 4].filter((k) => source.arrived(object.study, object.sop, k)).length);
    }
    assert.ok(here > 0, `${ts}: a frame was there before the object was whole`);
    await study.arrive(object.sop);
    const whole = K.F.memEnv(K.wasm);
    for (let k = 0; k < 5; k += 1) {
      const exported = whole.wasm.exportFrameTexture(object.bytes, { frameIndex: k, compression: "none" });
      const expected = K.middle({ texture: exported, dataBytes: exported.data || exported.payload });
      assert.equal(K.middle(await answers[k]), expected, `${ts} frame ${k}`);
    }
  }
});

test("a damaged part that was withdrawn: what was drawn from it goes, and the frame is decoded again", async () => {
  const { storage, study, studyUid, multiframe } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  await study.arrive(multiframe.sop, prefixOf(multiframe, 2));
  await study.arrive(multiframe.sop, prefixOf(multiframe, 4), { damaged: true });
  assert.notEqual(K.middle(await K.image(source, multiframe, 3)), multiframe.levels[3]);
  const before = source.contentVersion(studyUid, multiframe.series, multiframe.sop);
  source.news.length = 0;
  study.withdraw(multiframe.sop, prefixOf(multiframe, 2));
  await K.until(() => source.news.some((n) => n.replaced.has(multiframe.sop)));
  assert.notEqual(source.contentVersion(studyUid, multiframe.series, multiframe.sop), before);
  await study.arrive(multiframe.sop);
  assert.equal(K.middle(await K.image(source, multiframe, 3)), multiframe.levels[3]);
});

test("the same with the events merged into one: frames drawn from a part of the object are decoded again once it is whole", async () => {
  const { storage, study, studyUid, multiframe } = K.listedStudy();
  const source = openSource(storage, studyUid, { timing: { poll: 1e6, idle: 1e6 } });
  await source.ready;
  await study.arrive(multiframe.sop, prefixOf(multiframe, 2));
  await study.arrive(multiframe.sop, prefixOf(multiframe, 4), { damaged: true });
  assert.notEqual(K.middle(await K.image(source, multiframe, 3)), multiframe.levels[3]);
  const { deliver } = study;
  study.deliver = () => {};
  study.withdraw(multiframe.sop, prefixOf(multiframe, 2));
  await study.arrive(multiframe.sop, prefixOf(multiframe, 6));
  study.deliver = deliver;
  await study.arrive(multiframe.sop);
  await K.until(() => source.news.some((n) => n.reread.has(multiframe.sop)));
  assert.equal(K.middle(await K.image(source, multiframe, 3)), multiframe.levels[3]);
});

// ---- content that changes ---------------------------------------------------------------------------------------------------

test("new bytes under the same UID: no answer has the old pixels, not from a cache and not from a job that was running", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal(K.middle(await K.image(source, single)), 230);
  const running = K.image(source, single, 0, { windowCenter: 100, windowWidth: 50 });
  const other = T.syntheticImage({ study: studyUid, series: single.series, sop: single.sop, seriesNumber: 3, levels: [77] });
  study.replace(other);
  assert.equal(await K.waits(running), true);
  assert.equal(source.studyState(studyUid).done, false);
  await study.arrive(single.sop);
  assert.equal(K.middle(await running), 77);
  assert.equal(K.middle(await K.image(source, single)), 77);
  assert.ok(source.news.some((n) => n.replaced && n.replaced.has(single.sop)));
});

test("a corrected header: the new values show, one that was removed is gone, and the pixels stay the file's", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const version = source.contentVersion(studyUid, single.series, single.sop);
  source.news.length = 0;
  for (const object of objects) study.header(object.sop, T.corrected(object.header, { "00100010": "SYNTHETIC^CORRECTED", "00081030": null }));
  const metadata = await K.until(async () => {
    const m = await K.metadata(source, studyUid);
    return m.series.flatMap((s) => s.instances).every((i) => i.PatientName === "SYNTHETIC^CORRECTED") && m;
  });
  await K.until(() => source.news.some((n) => n.corrected.has(single.sop)), "the news of the correction");
  assert.equal(metadata.PatientName, "SYNTHETIC^CORRECTED");
  assert.equal(metadata.series[0].instances[0].StudyDescription, undefined, "the file still has it, the host removed it");
  await K.until(() => source.news.some((n) => n.layout), "the news of it");
  assert.equal(source.contentVersion(studyUid, single.series, single.sop), version);
  assert.equal(K.middle(await K.image(source, single)), 230);
});

test("no header from the host: the file's own, once it is there", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy(1, { header: false });
  await study.arriveTogether(stack.map((o) => o.sop));
  const source = openSource(storage, studyUid);
  await source.ready;
  const metadata = await K.metadata(source, studyUid);
  assert.deepEqual(sops(metadata).sort(), stack.map((o) => o.sop).sort());
  assert.equal(K.middle(await K.image(source, stack[2])), stack[2].levels[0]);
});

test("a file that isn't DICOM, or is another object, is a failed image that says why, never a picture", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy();
  const noise = { ...stack[0], bytes: new Uint8Array(5000).fill(9), size: 5000 };
  study.replace(noise, { header: false });
  study.replace({ ...single, sop: stack[1].sop }, { header: false });
  await study.arrive(stack[0].sop);
  await study.arrive(stack[1].sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await assert.rejects(K.image(source, stack[0]), code("DV_DATA_DAMAGED"));
  await assert.rejects(K.image(source, stack[1]), (error) => error.code === "DV_DATA_DAMAGED" && /another object/.test(error.message));
  assert.equal(source.studyState(studyUid).failed, 2);
  // Fetched again by the host: shown.
  study.replace(stack[0], { header: false });
  await study.arrive(stack[0].sop);
  assert.equal(K.middle(await K.image(source, stack[0]).catch(() => K.image(source, stack[0]))), stack[0].levels[0]);
});

test("a storage that can't be read for a while: the image says so, and comes when it can be read", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  let broken = true;
  study.before = async (call) => {
    if (call === "readable" && broken) throw Object.assign(new Error("the disk is busy"), { code: "DV_STORAGE_FAILED" });
  };
  await study.arrive(single.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.instanceState(studyUid, single.sop).state === "failed");
  assert.equal(source.instanceState(studyUid, single.sop).error.message, "the disk is busy");
  broken = false;
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
  assert.equal(K.middle(await K.image(source, single)), 230);
});

test("a file that could not be read is asked for at once when the reader wants it tried again, and isn't called failed meanwhile", async () => {
  const { storage, study, studyUid, single, stack } = K.listedStudy();
  let broken = true;
  study.before = async (call) => {
    if (call === "readable" && broken) throw Object.assign(new Error("the disk is busy"), { code: "DV_STORAGE_FAILED" });
  };
  await study.arrive(single.sop);
  await study.arrive(stack[0].sop);
  const source = openSource(storage, studyUid, { timing: { poll: 60000 } });
  await source.ready;
  await K.until(() => source.studyState(studyUid).failed === 2);
  const of = (object) => source.studyState(studyUid).series.get(object.series);
  assert.equal(of(single).failures[0].again, true);
  broken = false;
  assert.equal(source.tryAgain(studyUid, single.series), 1);
  assert.deepEqual([of(single).failed, of(single).arriving, of(stack[0]).failed], [0, 1, 1], "the other series is left alone");
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
  assert.equal(K.middle(await K.image(source, single)), 230);
  assert.equal(source.tryAgain(studyUid), 1);
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "complete");
  assert.equal(source.tryAgain(studyUid), 0);
});

test("tried again and failed again: it is told again", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  study.before = async (call) => {
    if (call === "readable") throw Object.assign(new Error("the disk is busy"), { code: "DV_STORAGE_FAILED" });
  };
  await study.arrive(single.sop);
  const source = openSource(storage, studyUid, { timing: { poll: 60000 } });
  await source.ready;
  await K.until(() => source.studyState(studyUid).failed === 1);
  source.news.length = 0;
  source.tryAgain(studyUid);
  assert.equal(source.studyState(studyUid).failed, 0);
  await K.until(() => source.studyState(studyUid).failed === 1 && source.news.some((n) => n.failed && n.failed.has(single.sop)));
});

test("a corrected rescale in the host's header changes no number: that is the file's alone", async () => {
  for (const isFirst of [true, false]) {
    const { storage, study, studyUid, single } = K.listedStudy();
    const correct = () => study.header(single.sop, T.corrected(single.header, { "00281052": "-1000", "00281053": "2", "0008103E": "CORRECTED" }));
    if (isFirst) correct(); // before the file was read
    await study.arrive(single.sop);
    const source = openSource(storage, studyUid);
    await source.ready;
    assert.equal(K.middle(await K.image(source, single)), 230);
    const content = source.contentOf(studyUid, single.sop);
    if (!isFirst) correct();
    const header = await K.until(async () => (await K.metadata(source, studyUid)).series.flatMap((s) => s.instances).find((i) => i.SOPInstanceUID === single.sop && i.SeriesDescription === "CORRECTED"));
    assert.deepEqual([header.RescaleSlope, header.RescaleIntercept].map(Number), [1, 0]);
    const { texture } = await K.image(source, single);
    assert.deepEqual([texture.rescaleSlope, texture.rescaleIntercept], [1, 0]);
    assert.equal(source.contentOf(studyUid, single.sop), content);
  }
});

test("contentOf: the host's mark of an instance, another one once it is replaced, none once removed", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  await study.arrive(single.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  const of = () => source.contentOf(studyUid, single.sop);
  const before = of();
  assert.ok(before);
  study.replace(single);
  await K.until(() => of() !== before);
  assert.ok(of());
  study.remove(single.sop);
  await K.until(() => of() === "");
  assert.equal(source.contentOf(studyUid, "9.9"), "");
  assert.equal(source.contentOf("9.9", single.sop), "");
});

test("what the host refuses, what is damaged, what the host tries again itself and what has another patient ID can't be tried again from here", async () => {
  const { storage, study, studyUid, single, stack, objects } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  study.fail(single.sop, { code: "DV_ACCESS_DENIED", message: "you may not see this image", retrying: false });
  study.fail(stack[0].sop, { message: "the archive is busy", retrying: true });
  await study.arrive(stack[1].sop);
  study.replace({ ...objects.find((o) => o.sop === stack[1].sop), bytes: new Uint8Array(400), size: 400 });
  await study.arrive(stack[1].sop);
  study.header(stack[2].sop, { ...stack[2].header, "00100020": { vr: "LO", Value: ["ANOTHER"] } });
  await K.until(() => source.studyState(studyUid).failed === 4, "four failures");
  assert.deepEqual(source.studyState(studyUid).failures.map((f) => !!f.again), [false, false, false, false]);
  assert.equal(source.tryAgain(studyUid), 0);
  assert.equal(source.studyState(studyUid).failed, 4);
});

test("what the host called failed is asked for once more when the reader tries it again, and not again by itself", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy();
  const images = stack.map(({ sop }) => ({ sop, frames: 1 }));
  const view = () => ({ panes: [{ studyUid, series: stack[0].series, images, shown: [{ image: 1, frame: 0 }] }] });
  const source = openSource(storage, studyUid, { timing: { poll: 60000 } });
  await source.ready;
  study.fail(stack[1].sop, { message: "the server did not answer", retrying: false });
  study.fail(single.sop, { message: "the server did not answer", retrying: false });
  study.fail(stack[2].sop, { code: "DV_DATA_DAMAGED", message: "the file is damaged", retrying: false });
  await K.until(() => source.studyState(studyUid).failed === 3, "the failures");
  source.demand(view);
  await K.tick(150);
  const named = () => (study.demands.at(-1) || []).map((item) => item.sop).filter(Boolean);
  assert.equal(named().includes(stack[1].sop), false, "failed for good: not asked for");
  const again = (object) => !!source.studyState(studyUid).failures.find((f) => f.sop === object.sop).again;
  assert.deepEqual([again(stack[1]), again(single), again(stack[2])], [true, true, false]);
  // The reader's press: no change of the panes is needed for it to be asked for, and it isn't called failed meanwhile.
  assert.equal(source.tryAgain(studyUid, stack[0].series), 1);
  assert.equal(source.instanceState(studyUid, stack[1].sop).state, "arriving");
  await K.tick(150);
  assert.deepEqual(study.demands.at(-1).find((item) => item.sop === stack[1].sop), { sop: stack[1].sop, priority: "interactive" });
  // A series that no pane shows, from the series list: its failed objects are asked for too.
  assert.equal(source.tryAgain(studyUid, single.series), 1);
  await K.tick(150);
  assert.deepEqual(named().filter((sop) => sop === single.sop || sop === stack[1].sop).sort(), [single.sop, stack[1].sop].sort());
  // The host's answer: failed again, with its reason. It is shown, can be tried again, and isn't asked for by itself.
  study.fail(stack[1].sop, { message: "still no answer", retrying: false });
  await K.until(() => (source.instanceState(studyUid, stack[1].sop).error || {}).message === "still no answer", "the second answer");
  assert.equal(source.instanceState(studyUid, stack[1].sop).state, "failed");
  source.demand(view);
  await K.tick(150);
  assert.equal(named().includes(stack[1].sop), false);
  assert.equal(again(stack[1]), true);
  // What is damaged can't be changed by asking.
  assert.equal(source.tryAgain(studyUid, stack[0].series), 1);
  assert.equal(source.instanceState(studyUid, stack[2].sop).state, "failed");
  await study.arrive(stack[1].sop);
  await study.arrive(single.sop);
  await K.until(() => ![stack[1], single].some(({ sop }) => source.instanceState(studyUid, sop).state === "failed"), "both");
  assert.equal(K.middle(await K.image(source, single)), 230);
  source.close();
});

test("an event heard while changes() is under way, with an answer from before it, is applied at once and not with the next poll", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy();
  // The host's changes() answers what it had when it was called, after `gate`.
  let gate = Promise.resolve();
  let heard = null;
  const open = storage.open.bind(storage);
  storage.open = async (...args) => {
    const handle = await open(...args);
    const changes = handle.changes.bind(handle);
    const subscribe = handle.subscribe.bind(handle);
    handle.subscribe = (listener) => subscribe((heard = listener));
    handle.changes = async (since) => {
      const answer = await changes(since);
      await gate;
      return answer;
    };
    return handle;
  };
  const source = openSource(storage, studyUid, { timing: { poll: 60000, idle: 60000 } });
  await source.ready;
  study.fail(stack[1].sop, { message: "first", retrying: false });
  await K.until(() => source.studyState(studyUid).failed === 1, "the first");
  // A call that brings nothing new (an event that names no revision), and an event while it is under way.
  let release;
  gate = new Promise((resolve) => (release = resolve));
  heard({ type: "changed" });
  await K.tick(30);
  study.fail(single.sop, { message: "second", retrying: false });
  await K.tick(30);
  gate = Promise.resolve();
  release();
  await K.until(() => source.studyState(studyUid).failures.some((f) => f.sop === single.sop), "the event heard during the call");
  source.close();
});

// Steps the mocked clock in small steps, letting what each step woke run.
async function advance(t, ms) {
  for (let left = ms; left > 0; left -= 100) {
    t.mock.timers.tick(Math.min(100, left));
    for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }
}

// A host failure tried again by the reader, with the clock mocked from the press on.
async function pressed(t) {
  const { storage, study, studyUid, stack } = K.listedStudy();
  const object = stack[1];
  const source = openSource(storage, studyUid, { timing: { poll: 60000, idle: 60000 } });
  await source.ready;
  study.fail(object.sop, { message: "the server did not answer", retrying: false });
  await K.until(() => source.studyState(studyUid).failed === 1, "the failure");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  assert.equal(source.tryAgain(studyUid), 1);
  await advance(t, 200);
  const named = () => (study.demands.at(-1) || []).some((item) => item.sop === object.sop);
  assert.equal(named(), true, "asked for once more");
  const state = () => source.instanceState(studyUid, object.sop);
  return { source, study, studyUid, object, named, state };
}

test("a host that never answers the reader's Try again: after 30 s it is failed again, as the host last said, with its button", async (t) => {
  const { source, studyUid, object, named, state } = await pressed(t);
  source.news.length = 0;
  await advance(t, 29600);
  assert.equal(state().state, "arriving", "asked for up to 30 s");
  await advance(t, 400);
  assert.equal(state().state, "failed");
  assert.equal(state().error.message, "the server did not answer");
  assert.equal(source.studyState(studyUid).failures.find((f) => f.sop === object.sop).again, true, "it can be tried again");
  assert.equal(named(), false, "not asked for any more");
  assert.ok(source.news.some((event) => event.failed && event.failed.has(object.sop)), "told");
  source.close();
});

test("a host that answers the reader's Try again at 29 s: its answer is shown", async (t) => {
  const { source, study, object, named, state } = await pressed(t);
  await advance(t, 28800);
  assert.equal(state().state, "arriving");
  study.fail(object.sop, { message: "still no answer", retrying: false });
  await advance(t, 200);
  assert.equal(state().state, "failed");
  assert.equal(state().error.message, "still no answer");
  assert.equal(named(), false);
  await advance(t, 2000);
  assert.equal(state().error.message, "still no answer");
  source.close();
});

test("only an answer asked for after the demand ends the reader's Try again: not a call made before it, nor a full snapshot that is the same", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy();
  const object = stack[1];
  const source = openSource(storage, studyUid, { timing: { poll: 60000, idle: 60000 } });
  await source.ready;
  study.fail(object.sop, { message: "the server did not answer", retrying: false });
  await K.until(() => source.studyState(studyUid).failed === 1, "the failure");
  // A changes() that is under way before the press, and answers after the demand, with the object in it.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  study.before = async (call) => call === "changes" && held;
  study.fail(single.sop, { message: "another", retrying: false });
  await K.tick(20);
  study.fail(object.sop, { message: "the server did not answer", retrying: false });
  assert.equal(source.tryAgain(studyUid, stack[0].series), 1);
  await K.until(() => (study.demands.at(-1) || []).some((item) => item.sop === object.sop), "the demand");
  study.before = async () => {};
  release();
  await K.until(() => source.studyState(studyUid).failures.some((f) => f.sop === single.sop), "the held answer");
  await K.tick(100);
  assert.equal(source.instanceState(studyUid, object.sop).state, "arriving", "an answer to a call made before the demand");
  // A full snapshot after the demand, in which the object is as it was.
  study.forget();
  study.arrive(stack[0].sop);
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "complete", "the snapshot");
  await K.tick(100);
  assert.equal(source.instanceState(studyUid, object.sop).state, "arriving", "the same, in a full snapshot");
  // The host's answer.
  study.fail(object.sop, { message: "still no answer", retrying: false });
  await K.until(() => source.instanceState(studyUid, object.sop).state === "failed", "the answer");
  assert.equal(source.instanceState(studyUid, object.sop).error.message, "still no answer");
  source.close();
});

test("a storage written for contract 1.0 isn't asked again for what it failed for good", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  storage.contract = "1.0";
  const source = openSource(storage, studyUid);
  await source.ready;
  study.fail(single.sop, { message: "the server did not answer", retrying: false });
  await K.until(() => source.studyState(studyUid).failed === 1, "the failure");
  assert.equal(!!source.studyState(studyUid).failures[0].again, false);
  assert.equal(source.tryAgain(studyUid), 0);
  source.close();
});

test("an image whose header is being corrected is counted among those that are here", async () => {
  const { storage, study, studyUid, single, objects } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  let give;
  const held = new Promise((resolve) => { give = resolve; });
  study.before = async (call) => { if (call === "headers") await held; };
  study.header(single.sop, { ...single.header, "00081030": { vr: "LO", Value: ["CORRECTED"] } });
  await K.until(() => source.studyState(studyUid).arriving === 1);
  const { complete, renewing, total } = source.studyState(studyUid);
  assert.deepEqual([complete, renewing], [total - 1, 1]);
  give();
  await K.until(() => source.studyState(studyUid).done);
  assert.equal(source.studyState(studyUid).renewing, 0);
});

test("a header that the host says is ready and doesn't give keeps the study from looking complete", async () => {
  const { storage, study, studyUid, objects } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  study.before = async (call) => {
    if (call === "headers") throw new Error("no headers today");
  };
  const source = openSource(storage, studyUid, { timing: { layout: 50 } });
  await source.ready;
  await K.until(() => source.studyState(studyUid).failed === objects.length);
  assert.equal(source.studyState(studyUid).done, false);
  study.before = async () => {};
  await K.until(() => source.studyState(studyUid).done);
});

// ---- whole series ---------------------------------------------------------------------------------------------------------------

test("a volume waits until the list is complete and every slice is here; a failed slice refuses it", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy(1, { listing: "partial" });
  const source = openSource(storage, studyUid);
  await source.ready;
  const volume = () => source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: stack[0].series });
  const first = volume();
  await study.arriveTogether(stack.map((o) => o.sop));
  assert.equal(await K.waits(first), true, "another slice may still be listed");
  study.listed();
  const { texture } = await first;
  assert.equal(texture.depth, stack.length);
  const version = source.contentVersion(studyUid, stack[0].series);
  const extra = T.syntheticImage({ study: studyUid, series: stack[0].series, sop: T.uid(1, 1, 99), number: 6, levels: [99] });
  study.list([extra]);
  await K.until(() => source.contentVersion(studyUid, stack[0].series) !== version);
  const second = volume();
  assert.equal(await K.waits(second), true);
  study.fail(extra.sop);
  await assert.rejects(second, code("DV_STORAGE_FAILED"));
  await study.arrive(extra.sop);
  await K.until(() => source.instanceState(studyUid, extra.sop).state === "complete");
  assert.equal((await volume()).texture.depth, stack.length + 1);
});

// ---- the end --------------------------------------------------------------------------------------------------------------------

test("close: every request ends, the handle is closed, no file is open and nothing is asked of the host again", async () => {
  const { storage, study, studyUid, objects, stack, single } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  const waiting = K.image(source, stack[0]);
  for (const object of objects.slice(2)) await study.arrive(object.sop);
  const running = K.image(source, single);
  source.close();
  await assert.rejects(waiting, code("LOCAL_SOURCE_CLOSED"));
  await assert.rejects(running, code("LOCAL_SOURCE_CLOSED"));
  assert.equal(storage.opened.size, 0);
  const calls = { ...study.calls };
  await K.tick(120);
  assert.deepEqual(study.calls, calls);
  assert.equal(storage.disk.openHandles(), 0);
  assert.deepEqual([source._lru.size, source._records.size, source._loaded.size, source._links.size], [0, 0, 0, 0]);
});

// A worker that, while `slow`, is at a long job: it has the job's files open and doesn't answer. Ended, its files
// close, as a browser closes what an ended worker had open.
function slowWorkers() {
  const make = K.inProcessWorker();
  const state = { slow: false, at: 0 };
  const createWorker = (index) => {
    const inner = make(index);
    const open = [];
    return {
      addEventListener: (type, fn) => inner.addEventListener(type, fn),
      postMessage(msg, transfer) {
        const parts = (msg.file && msg.file.readable && msg.file.readable.parts) || [];
        if (!state.slow || !parts.length) return inner.postMessage(msg, transfer);
        state.at += 1;
        for (const part of parts) part.handle.createSyncAccessHandle().then((access) => open.push(access));
      },
      terminate() {
        for (const access of open.splice(0)) access.close();
        inner.terminate();
      },
    };
  };
  return { state, createWorker };
}

test("the next study on the same workers: the job of the one before that a worker is still at ends with it, and its files close", async () => {
  const { createWorkers } = await import("../src/core/decode/wasm-source.js");
  const { state, createWorker } = slowWorkers();
  const workers = createWorkers({ workers: 1, createWorker });
  try {
    const a = K.listedStudy();
    for (const object of a.objects) await a.study.arrive(object.sop);
    const first = openSource(a.storage, a.studyUid, { pool: workers });
    await first.ready;
    state.slow = true;
    const running = K.image(first, a.single);
    await K.until(() => state.at === 1, "the long job");
    await K.until(() => a.storage.disk.openHandles() > 0, "its files open");
    first.cancel([running.requestId]); // scrolled on: the request ends, its job goes on in the worker
    await assert.rejects(running, code("CANCELLED"));
    first.close();
    assert.equal(a.storage.disk.openHandles(), 0, "no file of the study before is open once it is closed");
    state.slow = false;
    const b = K.listedStudy();
    for (const object of b.objects) await b.study.arrive(object.sop);
    const next = openSource(b.storage, b.studyUid, { pool: workers });
    await next.ready;
    assert.equal(K.middle(await K.image(next, b.single)), b.single.levels[0], "the next study doesn't wait behind it");
  } finally {
    workers.terminate();
  }
});

test("a handle that comes after close is given back", async () => {
  const { storage, study, studyUid } = K.listedStudy();
  study.before = (call) => (call === "open" ? K.tick(40) : undefined);
  const source = openSource(storage, studyUid);
  source.close();
  await assert.rejects(source.ready, code("LOCAL_SOURCE_CLOSED"));
  await K.tick(80);
  assert.equal(storage.opened.size, 0);
});

test("revoked while images are decoded: it is told, then all is gone and no file stays open", async () => {
  const { storage, study, studyUid, objects } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.image(source, objects[0]);
  const running = objects.map((object) => K.image(source, object));
  study.revoke("signed-out");
  assert.deepEqual(source.news.at(-1), { revoked: { studyUid, reason: "signed-out" } });
  for (const request of running) await assert.rejects(request, code("LOCAL_SOURCE_CLOSED"));
  await K.tick(50);
  assert.equal(storage.disk.openHandles(), 0);
  assert.equal(storage.opened.size, 0);
  assert.equal(source._lru.size, 0);
  await storage.disk.clear();
});

for (const [reason, refusal] of [["access", "DV_ACCESS_DENIED"], ["signed-out", "DV_ACCESS_DENIED"], ["access", "DV_STUDY_NOT_FOUND"]]) {
  test(`revoked (${reason}), then open refuses with ${refusal}: nothing comes back, and it is asked once`, async () => {
    const { storage, study, studyUid, objects } = K.listedStudy();
    for (const object of objects) await study.arrive(object.sop);
    const source = openSource(storage, studyUid);
    await source.ready;
    study.revoke(reason);
    const calls = { ...study.calls };
    study.before = async (call) => {
      if (call === "open") throw Object.assign(new Error("the host's words"), { code: refusal });
    };
    const again = openSource(storage, studyUid);
    await assert.rejects(again.ready, (error) => error.code === refusal && error.message === "the host's words");
    await assert.rejects(K.metadata(source, studyUid), code("LOCAL_SOURCE_CLOSED"));
    await assert.rejects(K.metadata(again, studyUid));
    assert.deepEqual(again.studies(), []);
    await K.tick(200);
    assert.equal(study.calls.open, calls.open + 1);
    assert.equal(study.calls.changes, calls.changes);
    assert.equal(storage.opened.size, 0);
  });
}

for (const refusal of ["DV_ACCESS_DENIED", "DV_STUDY_NOT_FOUND"]) {
  test(`changes() refuses the study with ${refusal} (the event "revoked" was lost): it ends as with the event`, async () => {
    const { storage, study, studyUid, objects } = K.listedStudy();
    for (const object of objects) await study.arrive(object.sop);
    const source = openSource(storage, studyUid);
    await source.ready;
    study.before = async (call) => {
      if (call === "changes") throw Object.assign(new Error("not any more"), { code: refusal });
    };
    await K.until(() => source.closed);
    assert.deepEqual(source.news.at(-1), { revoked: { studyUid, reason: "access" } });
    const { changes } = study.calls;
    await K.tick(200);
    assert.equal(study.calls.changes, changes);
    assert.equal(storage.opened.size, 0);
    assert.equal(storage.disk.openHandles(), 0);
  });
}

test("what the viewer waits for goes to its study's handle, once for as long as it is the same", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  const images = stack.map(({ sop }) => ({ sop, frames: 1 }));
  const view = { panes: [{ studyUid, series: stack[0].series, images, shown: [{ image: 0, frame: 0 }] }, { studyUid: "1.2.3", series: "y", images: [{ sop: "x", frames: 1 }], shown: [{ image: 0, frame: 0 }] }] };
  source.demand(() => view);
  source.demand(() => view);
  await K.tick(120);
  source.demand(() => view);
  await K.tick(120);
  const list = [{ sop: stack[0].sop, priority: "interactive" }, ...stack.slice(1).map(({ sop }) => ({ sop, priority: "visible" })), { series: stack[0].series, priority: "visible" }];
  assert.deepEqual(study.demands, [list]);
  source.close();
  assert.deepEqual(study.demands, [list, []], "nothing is wanted once the viewer is closed");
});

test("what the host has all of, and what never comes, is not asked of it", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy();
  for (const { sop } of stack) await study.arrive(sop);
  const images = stack.map(({ sop }) => ({ sop, frames: 1 }));
  const at = (image) => () => ({ panes: [{ studyUid, series: stack[0].series, images, shown: [{ image, frame: 0 }] }], next: { studyUid, series: stack[0].series } });
  const source = openSource(storage, studyUid);
  await source.ready;
  // Before its files were read: they are the viewer's to read, first what is shown.
  source.demand(at(1));
  await K.until(() => source.studyState(studyUid).series.get(stack[0].series).complete === stack.length, "the series");
  source.demand(at(1));
  await K.image(source, stack[1]);
  await K.tick(120);
  assert.deepEqual(study.demands, []);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 0, source: 1, waited: 0 });
  // Damaged, though whole; failed for good; failed, and tried again.
  study.replace({ ...stack[0], content: "other", bytes: stack[0].bytes.slice(0, 200), size: 200 });
  await study.arrive(stack[0].sop, 200);
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "failed", "the damage");
  study.fail(stack[1].sop, { retrying: false });
  study.fail(stack[2].sop, { retrying: true });
  await K.until(() => source.instanceState(studyUid, stack[2].sop).state === "failed", "the failures");
  const before = study.demands.length;
  source.demand(at(0));
  await K.tick(120);
  const said = study.demands.slice(before).at(-1);
  assert.deepEqual(said, [{ sop: stack[2].sop, priority: "visible" }, { series: stack[0].series, priority: "visible" }]);
  study.fail(stack[2].sop, { retrying: false });
  await K.until(() => !source.instanceState(studyUid, stack[2].sop).error.retrying, "the last failure");
  source.demand(at(0));
  await K.tick(120);
  assert.deepEqual(study.demands.at(-1), []);
  source.close();
});

test("a frame that was shown out of a part of its object is the same frame once the object is whole", async () => {
  const { storage, study, studyUid, multiframe } = K.listedStudy();
  await study.arrive(multiframe.sop, prefixOf(multiframe, 3) + 100);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.arrived(studyUid, multiframe.sop, 2), "the first frames");
  for (let k = 0; k < 3; k += 1) await K.image(source, multiframe, k);
  await study.arrive(multiframe.sop);
  await K.until(() => source.instanceState(studyUid, multiframe.sop).state === "complete", "the rest");
  for (let k = 0; k < multiframe.frames; k += 1) await K.image(source, multiframe, k);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 0, source: multiframe.frames, waited: 0 });
  source.close();
});

test("what joined the study after its list was complete, and what was exchanged, is told", async () => {
  const { storage, study, studyUid, stack, single } = K.listedStudy(1, { listing: "partial" });
  const source = openSource(storage, studyUid);
  await source.ready;
  const told = (name) => source.news.flatMap((event) => [...(event[name] || [])]);
  const { syntheticImage } = await import("../src/testing/synthetic.js");
  const extra = (n) => syntheticImage({ study: studyUid, series: stack[0].series, sop: `${stack[0].series}.9${n}`, number: 90 + n, levels: [50] });
  study.list([extra(1)]);
  await K.until(() => source.instanceState(studyUid, extra(1).sop), "the image");
  study.listed("complete");
  await K.until(() => source.studyState(studyUid).listing === "complete", "the list");
  for (const object of [...stack, single]) await study.arrive(object.sop);
  await K.until(() => told("arrived").length >= stack.length, "the images");
  assert.deepEqual([told("added"), told("exchanged")], [[], []], "a study that arrives isn't a study that is changed");
  study.list([extra(2)]);
  await K.until(() => told("added").length, "the second");
  assert.deepEqual(told("added"), [extra(2).sop]);
  study.withdraw(single.sop, 10);
  await study.arrive(single.sop);
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete", "the same again");
  assert.deepEqual(told("exchanged"), []);
  const other = syntheticImage({ ...stack[0], levels: [200], number: 1 });
  study.replace(other);
  await study.arrive(other.sop);
  await K.until(() => source.instanceState(studyUid, other.sop).state === "complete", "the other one");
  await K.until(() => told("exchanged").length, "what was exchanged");
  assert.deepEqual(told("exchanged"), [other.sop], "once");
});

test("bytes that were taken back are told from others that are to come, until there are some again", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  await study.arrive(single.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  const said = () => {
    const { state, withdrawn = false, replaced = false } = source.instanceState(studyUid, single.sop);
    return { state, withdrawn, replaced };
  };
  const comes = (state) => K.until(() => said().state === state, state);
  await comes("complete");
  study.withdraw(single.sop);
  await comes("arriving");
  assert.deepEqual(said(), { state: "arriving", withdrawn: true, replaced: false });
  await study.arrive(single.sop);
  await comes("complete");
  assert.equal(said().withdrawn, false);
  study.replace(T.syntheticImage({ study: studyUid, series: single.series, sop: single.sop, seriesNumber: 3, levels: [77] }));
  const seen = new Set();
  const look = () => seen.add(JSON.stringify(said()));
  await K.until(() => look() && said().replaced, "the exchange");
  const arrived = study.arrive(single.sop);
  await K.until(() => look() && said().state === "complete", "the other one");
  await arrived;
  assert.ok(![...seen].some((text) => JSON.parse(text).withdrawn), [...seen].join(" "));
  source.close();
});

test("a correction of an image whose file hasn't come, not told of yet, can be asked for", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  const shown = objects.find((o) => o !== single);
  await study.arrive(shown.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.image(source, shown); // as long as nothing was shown, all news is urgent
  await K.until(() => objects.every((o) => !source.untold(studyUid, o.sop)), "all of it is told");
  source.news.length = 0;
  const { gather } = source.timing;
  source.timing.gather = 1e6; // nothing is told from here on
  study.header(single.sop, T.corrected(single.header, { "0008103E": "corrected" }));
  await K.until(() => source.untold(studyUid, single.sop), "the question is answered with yes");
  assert.equal(source.news.some((n) => n.corrected.has(single.sop)), false);
  source.timing.gather = gather;
  study.header(single.sop, T.corrected(single.header, { "0008103E": "corrected again" }));
  await K.until(() => source.news.some((n) => n.corrected.has(single.sop)), "the news");
  await K.until(() => !source.untold(studyUid, single.sop), "nothing is left untold");
  source.close();
});

test("a prior of which only related() says whose it is has that name until its first header comes", async () => {
  const { storage, studyUid } = K.listedStudy();
  const prior = T.syntheticStudy(2);
  const patient = { patientName: "SYNTHETIC^GAMMA", patientId: "SYN-90", patientBirthDate: "19600101" };
  storage.study(prior.studyUid).list(prior.objects, { header: false, summary: { studyInstanceUID: prior.studyUid, studyDate: "20240305" } });
  storage.relate(studyUid, [{ studyInstanceUID: prior.studyUid, ...patient }]);
  const source = openSource(storage, studyUid);
  await source.ready;
  await source.related(studyUid);
  const read = async () => {
    const { PatientName, PatientID, StudyDate } = await K.metadata(source, prior.studyUid);
    return [PatientName, PatientID, StudyDate];
  };
  assert.deepEqual(await read(), ["SYNTHETIC^GAMMA", "SYN-90", "20240305"]);
  const [first] = prior.objects;
  storage.study(prior.studyUid).header(first.sop, T.corrected(first.header, { "00100010": null }));
  await K.until(async () => (await read())[0] === undefined, "the header without a name");
});

test("which details of two studies differ, and which one doesn't say: each once a header of the study that lacks it is here", () => {
  const { otherDetails } = require("../src/viewer/hanging-protocol.js");
  const here = new Set();
  const source = { samePatient: () => true, headed: (uid) => here.has(uid) };
  const study = (studyInstanceUID, metadata) => ({ studyInstanceUID, metadata });
  const open = { PatientID: "SYN-90", PatientBirthDate: "19600101", PatientName: "SYNTHETIC^ALPHA", IssuerOfPatientID: "A" };
  const all = "Patient ID, birth date, name";
  const said = (one, two, from = source) => otherDetails(from, study("1", one), study("2", two));
  const details = (...args) => (({ items, ...rest }) => rest)(said(...args));
  const nothing = { differs: "", unsaid: "", isNews: false, isOtherIssuer: false };
  assert.deepEqual(details(open, open), nothing);
  assert.deepEqual(details(open, {}), nothing, "no header of the prior");
  assert.deepEqual(details({}, open), { ...nothing, isNews: true }, "no header of the open study: the prior's own details, and no word of a difference");
  assert.deepEqual(details({ ...open, PatientID: "" }, open), { ...nothing, isNews: true });
  here.add("1");
  assert.deepEqual(details(open, {}), nothing);
  assert.deepEqual(details({}, open), { ...nothing, differs: all });
  assert.deepEqual(details({ ...open, PatientID: "" }, open), { ...nothing, differs: "Patient ID" });
  assert.deepEqual(details({ ...open, IssuerOfPatientID: "" }, open), nothing);
  here.delete("1");
  here.add("2");
  assert.deepEqual(details(open, {}), { ...nothing, unsaid: all });
  assert.deepEqual(details(open, { ...open, PatientBirthDate: "" }), { ...nothing, unsaid: "birth date" });
  assert.deepEqual(details(open, { ...open, IssuerOfPatientID: "" }), nothing, "not the issuer");
  assert.deepEqual(details(open, { PatientName: "OTHER" }), { ...nothing, differs: "name", unsaid: "Patient ID, birth date" });
  assert.deepEqual(details(open, { ...open, IssuerOfPatientID: "B" }), { ...nothing, differs: "issuer of the Patient ID", isOtherIssuer: true });
  const { DVI18n } = globalThis;
  DVI18n.use("es", { "issuer of the Patient ID": "emisor del ID" });
  try {
    assert.deepEqual(details(open, { ...open, IssuerOfPatientID: "B" }), { ...nothing, differs: "emisor del ID", isOtherIssuer: true });
  } finally {
    DVI18n.use(null);
  }
  assert.deepEqual(details(open, { PatientID: "ZZ", PatientBirthDate: "1970", IssuerOfPatientID: "B" }), { ...nothing, differs: "Patient ID, birth date", unsaid: "name" });
  const hasAll = { samePatient: () => true };
  assert.deepEqual(details({}, open, hasAll), { ...nothing, differs: all }, "a source that has every header");
  assert.deepEqual(details(open, {}, hasAll), { ...nothing, unsaid: all });
  assert.deepEqual(details(open, null, hasAll), nothing, "not loaded: nothing is known of it");
  assert.deepEqual(details(null, open, hasAll), { ...nothing, isNews: true }, "not open yet");
  // Each as the headers have it.
  const items = (...args) => said(...args).items.map(({ name, kind, open: one, other }) => [name, kind, one, other]);
  assert.deepEqual(items(open, open, hasAll), []);
  assert.deepEqual(items(open, { ...open, IssuerOfPatientID: "B" }, hasAll), [["IssuerOfPatientID", "differs", "A", "B"]]);
  assert.deepEqual(items({ ...open, PatientBirthDate: "" }, { PatientID: "ZZ", PatientBirthDate: "1970" }, hasAll),
    [["PatientID", "differs", "SYN-90", "ZZ"], ["PatientBirthDate", "differs", "", "1970"], ["PatientName", "unsaid", "SYNTHETIC^ALPHA", ""]]);
  here.clear();
  assert.deepEqual(items({ PatientID: "SYN-90" }, open), [["PatientBirthDate", "news", "", "19600101"], ["PatientName", "news", "", "SYNTHETIC^ALPHA"]]);
});

test("until something of the study was made ready to show, what arrives is told at once; after that it is gathered", async () => {
  const { storage, study, studyUid, stack } = K.listedStudy();
  const source = openSource(storage, studyUid, { timing: { gather: 60000 } });
  await source.ready;
  const images = stack.map(({ sop }) => ({ sop, frames: 1 }));
  source.demand(() => ({ panes: [{ studyUid, series: stack[0].series, images, shown: [{ image: 0, frame: 0 }] }] }));
  const told = (sop) => source.news.some(({ arrived }) => arrived && arrived.has(sop));
  await study.arrive(stack[0].sop);
  await K.until(() => told(stack[0].sop), "the first image, at once");
  await K.image(source, stack[0]);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 0, source: 1, waited: 0 });
  await study.arrive(stack[1].sop);
  await K.until(() => source.studyState(studyUid).series.get(stack[0].series).complete === 2, "the second one read");
  await K.tick(200);
  assert.equal(told(stack[1].sop), false, "gathered, as before");
});

// ---- what a hanging protocol needs first ------------------------------------------------------------------------------------

test("headers are asked for one of each series first, and the study's series are known once each has one", async () => {
  const { storage, study, studyUid, stack, multiframe, single } = K.listedStudy(1, { header: false, listing: "partial" });
  const asked = [];
  const opening = storage.open;
  storage.open = async (...args) => {
    const handle = await opening(...args);
    const headers = handle.headers.bind(handle);
    handle.headers = (sops) => {
      asked.push([...sops]);
      return headers(sops);
    };
    return handle;
  };
  const source = openSource(storage, studyUid);
  await source.ready;
  const known = () => source.seriesHeaded(studyUid);
  assert.deepEqual([known().listing, known().headed.size, known().waiting.size], ["partial", 0, 3]);
  // Every header is there at once, the study's last series listed first.
  study.listed();
  for (const object of [...stack, multiframe, single].reverse()) study.header(object.sop);
  await K.until(async () => sops(await K.metadata(source, studyUid)).length === stack.length + 2);
  const first = asked[0].slice(0, 3);
  assert.deepEqual(new Set(first.map((sop) => [...stack, multiframe, single].find((o) => o.sop === sop).series)).size, 3, `one of each series first: ${asked[0].join(" ")}`);
  assert.deepEqual([known().listing, known().headed.size, known().waiting.size], ["complete", 3, 0]);
});
