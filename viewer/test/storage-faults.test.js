// StorageSource when a host, or the order of things, isn't as it should be: what is told late or never, taken back between two
// calls, given wrong or not at all. The rest of it: storage-source.test.js.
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

const code = (expected) => (error) => {
  assert.equal(error.code, expected, error.message);
  return true;
};
const FRAME = 64 * 64 * 2;
const prefixOf = (object, frames) => object.bytes.length - FRAME * (object.frames - frames);
const rowsOf = (metadata) => metadata.series.flatMap((s) => s.instances);
const correctAll = (study, objects, values) => objects.forEach((o) => study.header(o.sop, T.corrected(study.items.get(o.sop).given, values)));
const volumeOf = (source, studyUid, series) => source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: series });

// ---- complete, or not -------------------------------------------------------------------------------------------------------

test("a part withdrawn between the state and the reading, its event lost: never complete, and asked for at once", async () => {
  const { storage, study, studyUid, objects, multiframe } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop, object === multiframe ? prefixOf(object, 5) : undefined);
  await study.arrive(multiframe.sop);
  let left = 1;
  study.before = async (call) => {
    if (call !== "readable" || !left) return;
    left = 0;
    const { deliver } = study;
    study.deliver = () => {};
    study.withdraw(multiframe.sop, prefixOf(multiframe, 5));
    study.deliver = deliver;
  };
  const source = openSource(storage, studyUid, { timing: { poll: 1e6, idle: 1e6 } });
  const seen = [];
  source.on("studychanged", () => seen.push(source.studyState(studyUid).done));
  await source.ready;
  await K.until(() => source._openLink(studyUid).catalog.revision === study.revision, "the withdrawal");
  assert.deepEqual([source.studyState(studyUid).done, seen.includes(true)], [false, false]);
  assert.equal(source.instanceState(studyUid, multiframe.sop).state, "arriving");
  study.before = async () => {};
  await study.arrive(multiframe.sop);
  await K.until(() => source.studyState(studyUid).done);
  assert.equal(K.middle(await K.image(source, multiframe, 7)), multiframe.levels[7]);
});

test("a host that calls a part the whole: the image is failed and says why, and asking for it makes no work without end", async () => {
  for (const which of ["multiframe", "single"]) {
    const { storage, study, studyUid, objects, ...made } = K.listedStudy();
    const object = made[which];
    for (const o of objects) await study.arrive(o.sop, o === object ? o.size - 2000 : undefined);
    const item = study.items.get(object.sop);
    item.state = { ...item.state, bytes: "complete", available: undefined };
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.instanceState(studyUid, object.sop).state === "failed");
    const { done, failures } = source.studyState(studyUid);
    assert.deepEqual([done, failures.map((f) => [f.sop, /a part of it is missing/.test(f.message), f.retrying])], [false, [[object.sop, true, true]]]);
    await assert.rejects(K.image(source, object, object.frames - 1), code("DV_STORAGE_FAILED"));
    source.news.length = 0;
    const before = study.calls.readable;
    await K.tick(400);
    assert.equal(source.news.length, 0, "the same failure is told once");
    assert.ok(study.calls.readable - before < 15, `${study.calls.readable - before} readable() in ten polls`);
    await study.arrive(object.sop);
    await K.until(() => source.studyState(studyUid).done);
    source.close();
  }
});

test("an image that is here and doesn't decode is failed, with its reason, until its content changes", async () => {
  const made = K.F.enhancedVolume(K.wasm, { frames: 1, rows: 32, cols: 32, ts: "1.2.840.10008.1.2.4.90" });
  const index = K.wasm.indexFrames({ size: made.bytes.length, read: (at, n) => made.bytes.subarray(at, at + n) }, {});
  const broken = made.bytes.slice();
  broken.fill(0x7b, index.spans[0] + 60, index.spans[0] + 100);
  const object = { ...made, bytes: broken, sopClass: "1.2.840.10008.5.1.4.1.1.2.1", transferSyntax: "1.2.840.10008.1.2.4.90", frames: 1, size: broken.length, header: {} };
  const storage = K.createFakeStorage();
  const study = storage.study(object.study);
  study.list([object], { header: false, listing: "complete", summary: { studyInstanceUID: object.study, modalities: ["CT"] } });
  await study.arrive(object.sop);
  const source = openSource(storage, object.study);
  await source.ready;
  await K.until(() => source.studyState(object.study).done);
  source.news.length = 0;
  await assert.rejects(K.image(source, object));
  const { state, error } = source.instanceState(object.study, object.sop);
  assert.deepEqual([state, error.code, error.message, error.retrying], ["failed", "DV_DATA_DAMAGED", "its pixel data can't be decoded", false]);
  assert.equal(source.studyState(object.study).done, false);
  assert.ok(source.news.some((n) => n.failed.has(object.sop)));
  study.replace({ ...object, bytes: made.bytes }, { header: false });
  await study.arrive(object.sop);
  await K.until(() => source.studyState(object.study).done);
  await K.image(source, object);
  assert.equal(source.studyState(object.study).done, true);
});

// ---- whose study it is ------------------------------------------------------------------------------------------------------

test("an image is removed and the patient is corrected: nothing shows the old name, not the removed image's row either", async () => {
  for (const [order, summaryToo] of [["removed first", true], ["removed first", false], ["corrected first", true]]) {
    const { storage, study, studyUid, objects, stack } = K.listedStudy();
    for (const object of objects) await study.arrive(object.sop);
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.studyState(studyUid).done);
    const others = objects.filter((o) => o !== stack[0]);
    const correct = () => {
      correctAll(study, others, { "00100010": "SYNTHETIC^BETA", "00081030": "CORRECTED STUDY", "0008103E": "CORRECTED SERIES" });
      if (summaryToo) study.describe({ patientName: "SYNTHETIC^BETA", studyDescription: "CORRECTED STUDY" });
    };
    if (order === "corrected first") correct();
    study.remove(stack[0].sop);
    if (order !== "corrected first") correct();
    await K.until(() => source._openLink(studyUid).catalog.revision === study.revision && source.studyState(studyUid).done);
    const metadata = await K.metadata(source, studyUid);
    const text = JSON.stringify(metadata);
    assert.ok(!text.includes("SYNTHETIC^ALPHA") && !text.includes("SYNTHETIC STUDY 1") && !text.includes('"SERIES 1"'), `${order}: the old text is in the metadata`);
    assert.deepEqual([metadata.PatientName, metadata.StudyDescription, metadata.series[0].SeriesDescription], ["SYNTHETIC^BETA", "CORRECTED STUDY", "CORRECTED SERIES"]);
    assert.equal(source.studies()[0].patientName || source.studies()[0].PatientName || "SYNTHETIC^BETA", "SYNTHETIC^BETA");
    const row = rowsOf(metadata).find((i) => i.SOPInstanceUID === stack[0].sop);
    assert.deepEqual([Number(row.InstanceNumber), row.Rows], [1, 64], "it keeps its place");
    source.close();
  }
});

test("the host's summary names the patient and the study; a header corrected after it does until the summary follows", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  study.describe({ patientName: "SYNTHETIC^GAMMA" });
  const source = openSource(storage, studyUid);
  await source.ready;
  const name = async () => (await K.metadata(source, studyUid)).PatientName;
  assert.equal(await name(), "SYNTHETIC^GAMMA");
  study.header(single.sop, T.corrected(single.header, { "00100010": "SYNTHETIC^DELTA" }));
  await K.until(async () => (await name()) === "SYNTHETIC^DELTA", "the corrected header's");
  study.describe({ patientName: "SYNTHETIC^EPSILON" });
  await K.until(async () => (await name()) === "SYNTHETIC^EPSILON", "the summary's");
  // What a study holds isn't who it is of.
  study.header(single.sop, T.corrected(single.header, { "00100010": "SYNTHETIC^ZETA" }));
  study.describe({ modalities: ["CT", "PT"] });
  await K.until(() => source._openLink(studyUid).catalog.revision === study.revision);
  await K.until(async () => (await name()) === "SYNTHETIC^ZETA", "the corrected header's");
  assert.equal(objects.length, rowsOf(await K.metadata(source, studyUid)).length);
});

test("a correction reaches the rows of what can't be read: a damaged object, a file that fails, one that never came", async () => {
  const { storage, study, studyUid, objects, stack, multiframe, single } = K.listedStudy();
  const cut = { ...multiframe, bytes: multiframe.bytes.slice(0, prefixOf(multiframe, 6)) };
  cut.size = cut.bytes.length;
  study.replace(cut, { header: false });
  await study.arrive(cut.sop, prefixOf(multiframe, 3));
  for (const object of objects) if (object !== multiframe) await study.arrive(object.sop);
  const extra = T.syntheticImage({ study: studyUid, series: stack[0].series, sop: T.uid(1, 1, 88), number: 8, levels: [9] });
  study.list([extra], { header: false });
  study.fail(extra.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal(K.middle(await K.image(source, multiframe, 1)), multiframe.levels[1]);
  // Read in part, it turns out to be cut short once it is whole.
  await study.arrive(cut.sop);
  await K.until(() => source.studyState(studyUid).failed === 2 && source.studyState(studyUid).arriving === 0);
  // Read as a whole, its file can't be read again for the correction.
  const { readable } = study;
  study.readable = function (sop) {
    if (sop === single.sop) throw new Error("the disk is busy");
    return readable.call(this, sop);
  };
  correctAll(study, objects, { "00100010": "SYNTHETIC^BETA" });
  study.describe({ patientName: "SYNTHETIC^BETA" });
  const names = async () => [...new Set(rowsOf(await K.metadata(source, studyUid)).map((i) => i.PatientName))];
  await K.until(async () => (await names()).join() === "SYNTHETIC^BETA", "the new name in every row").catch(async (error) => assert.fail(`${error.message}: ${await names()}`));
  // Failed for its own reason, until its file can be read.
  assert.equal(source.instanceState(studyUid, single.sop).error.message, "the disk is busy");
  delete study.readable;
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
  assert.equal(K.middle(await K.image(source, single)), 230);
  assert.deepEqual(await names(), ["SYNTHETIC^BETA"]);
});

test("another object's header, or another study's, makes no row and is said; the right one is taken when it comes", async () => {
  for (const wrongOf of ["object", "study"]) {
    const { storage, study, studyUid, stack, objects } = K.listedStudy();
    for (const object of objects) await study.arrive(object.sop);
    const [a, b] = stack;
    const wrong = wrongOf === "object" ? T.corrected(b.header, { "00100010": "OTHER^PERSON" }) : T.corrected(a.header, { "0020000D": T.uid(5) });
    study.items.get(a.sop).given = wrong;
    const source = openSource(storage, studyUid, { timing: { layout: 60 } });
    await source.ready;
    await K.until(() => source.instanceState(studyUid, a.sop).state === "failed");
    assert.match(source.instanceState(studyUid, a.sop).error.message, /another object's/);
    const metadata = await K.metadata(source, studyUid);
    assert.deepEqual(rowsOf(metadata).filter((i) => i.SOPInstanceUID === b.sop).length, 1);
    assert.ok(!JSON.stringify(metadata).includes("OTHER^PERSON"));
    await assert.rejects(K.image(source, a), code("DV_STORAGE_FAILED"));
    study.items.get(a.sop).given = a.header;
    await K.until(() => source.studyState(studyUid).done);
    assert.equal(K.middle(await K.image(source, a)), a.levels[0]);
    source.close();
  }
});

test("a header of another patient than the summary's: failed; while the patient is corrected the newer summary is waited for", async () => {
  const { storage, study, studyUid, objects, single, stack } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  study.items.get(stack[0].sop).given = T.corrected(stack[0].header, { "00100020": "SYN-OTHER" });
  const source = openSource(storage, studyUid, { timing: { layout: 60 } });
  await source.ready;
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "failed");
  assert.match(source.instanceState(studyUid, stack[0].sop).error.message, /another patient ID/);
  assert.ok(!JSON.stringify(await K.metadata(source, studyUid)).includes("SYN-OTHER"));
  study.header(stack[0].sop, stack[0].header);
  await K.until(() => source.studyState(studyUid).done);
  // A correction of the ID: the headers come first.
  source.news.length = 0;
  correctAll(study, objects, { "00100020": "SYN-91" });
  await K.until(() => source.studyState(studyUid).arriving === objects.length);
  assert.equal(source.studyState(studyUid).done, false);
  study.describe({ patientId: "SYN-91" });
  await K.until(() => source.studyState(studyUid).done);
  assert.ok(source.news.every((n) => n.failed.size === 0), "nothing was called failed meanwhile");
  assert.deepEqual([...new Set(rowsOf(await K.metadata(source, studyUid)).map((i) => i.PatientID))], ["SYN-91"]);
  // The summary never follows: said after a while, and cured by it.
  study.header(single.sop, T.corrected(single.header, { "00100020": "SYN-92" }));
  await K.until(() => source.instanceState(studyUid, single.sop).state === "failed");
  study.describe({ patientId: "SYN-92" });
  await K.until(() => source.instanceState(studyUid, single.sop).state === "complete");
});

// Every place of the study, its series and its rows that names the patient.
async function namesIn(source, studyUid) {
  const metadata = await K.metadata(source, studyUid);
  const all = [metadata, ...metadata.series, ...rowsOf(metadata)];
  return [...new Set(all.map((o) => `${o.PatientName} ${o.PatientID}`))];
}

// The host gives other bytes under the content that it has told already, and no size; only what comes after is heard of.
async function moveFrames(study, object, more = {}) {
  const item = study.items.get(object.sop);
  const { deliver } = study;
  study.deliver = () => {};
  study.withdraw(object.sop, 0);
  item.object = { ...T.syntheticImage({ study: object.study, series: object.series, sop: object.sop, levels: object.levels, seriesNumber: 2, padding: 400, ...more }), size: undefined };
  study.deliver = deliver;
  await study.arrive(object.sop);
  return item.object;
}

test("a part is taken back and others' bytes come, in one event: the patient stays the corrected one", async () => {
  for (const summary of [false, true]) {
    const made = T.syntheticStudy(1);
    const object = { ...made.multiframe, size: undefined };
    const storage = K.createFakeStorage();
    const study = storage.study(made.studyUid);
    study.list([object], { listing: "complete", summary: { studyInstanceUID: made.studyUid, modalities: ["CT"] } });
    const name = { "00100010": "SYNTHETIC^BETA", "00100020": "SYN-91" };
    if (summary) study.describe({ patientName: "SYNTHETIC^BETA", patientId: "SYN-91" });
    study.header(object.sop, T.corrected(object.header, name));
    await study.arrive(object.sop, prefixOf(object, 5));
    const source = openSource(storage, made.studyUid, { timing: { poll: 1e6, idle: 1e6 } });
    await source.ready;
    assert.equal(K.middle(await K.image(source, object, 1)), object.levels[1]);
    const moved = await moveFrames(study, object);
    await K.until(() => source.studyState(made.studyUid).done);
    await K.tick(60);
    assert.deepEqual(await namesIn(source, made.studyUid), ["SYNTHETIC^BETA SYN-91"]);
    assert.equal(K.middle(await K.image(source, moved, 7)), moved.levels[7]);
    // Once it is whole, a part is taken back again: the header isn't kept, and asked for before the file is read.
    study.before = async (call) => call === "headers" && K.tick(30);
    const again = await moveFrames(study, moved, { padding: 900 });
    study.describe({ studyDescription: "LATER" });
    await K.until(() => source.studyState(made.studyUid).done);
    for (let i = 0; i < 20; i += 1) {
      assert.deepEqual(await namesIn(source, made.studyUid), ["SYNTHETIC^BETA SYN-91"]);
      await K.tick(4);
    }
    assert.equal(again.levels.length, 8);
    source.close();
  }
});

test("a file that is read again is read with the host's header, not by itself", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) study.header(object.sop, T.corrected(object.header, { "00100010": "SYNTHETIC^BETA" }));
  study.describe({ patientName: undefined });
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const entry = source._openLink(studyUid).catalog.entries.get(single.sop);
  const jobs = [];
  const { _headerJob } = source;
  source._headerJob = function (items, ...rest) {
    jobs.push(...items.map((i) => [!!i.readable, !!i.dicom]));
    return _headerJob.call(this, items, ...rest);
  };
  Object.assign(entry, { headerStale: true });
  source._openLink(studyUid)._plan();
  await K.until(() => source.studyState(studyUid).done);
  assert.ok(jobs.length && jobs.every(([, dicom]) => dicom), JSON.stringify(jobs));
  assert.deepEqual(await namesIn(source, studyUid), ["SYNTHETIC^BETA SYN-90"]);
});

// Every look at a file, held until `during(entry)` has run for it once.
function duringReads(source, studyUid, during) {
  const job = source._headerJob.bind(source);
  const met = new Set();
  const without = [];
  source._headerJob = async (items, priority) => {
    const { entries } = source._openLink(studyUid).catalog;
    const answer = job(items, priority);
    for (const { id, readable, dicom } of items) {
      if (!readable) continue;
      if (!dicom && entries.get(id).state.header === "ready") without.push(id);
      if (met.has(id)) continue;
      met.add(id);
      await during(entries.get(id));
    }
    return answer;
  };
  return without;
}

test("a header that becomes ready while the file is read without it: what the file says of the patient is never shown", async () => {
  const { storage, study, studyUid, objects } = K.listedStudy(1, { header: false });
  for (const object of objects) await study.arrive(object.sop);
  // Slower with it than the file is read.
  study.before = async (call) => call === "headers" && (await new Promise((done) => setTimeout(done, 60)));
  const source = openSource(storage, studyUid);
  const link = () => source._openLink(studyUid);
  duringReads(source, studyUid, async ({ sop, state }) => {
    if (state.header === "ready") return;
    study.header(sop, T.corrected(study.items.get(sop).object.header, { "00100010": "SYNTHETIC^BETA" }));
    await K.until(() => link().catalog.entries.get(sop).state.header === "ready", "the header's event");
  });
  const old = [];
  const set = source._setMetadata.bind(source);
  source._setMetadata = (of, entry, metadata, make) => {
    if (entry.state.header === "ready" && /ALPHA/.test(metadata.PatientName)) old.push(entry);
    return set(of, entry, metadata, make);
  };
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  assert.deepEqual(old.map((e) => e.sop), []);
  assert.deepEqual([...new Set(rowsOf(await K.metadata(source, studyUid)).map((i) => i.PatientName))], ["SYNTHETIC^BETA"]);
});

for (const [how, lost] of [["as taken over", { dicom: null, dicomAsked: true, headerIn: true }], ["as asked for", { dicom: null, dicomAsked: true, headerIn: false }], ["altogether", { dicom: null }]]) {
  test(`a host's header that isn't held any more when the file was read (${how}): the file isn't read again without it`, async () => {
    const { storage, study, studyUid, objects } = K.listedStudy();
    correctAll(study, objects, { "00100010": "SYNTHETIC^BETA" });
    for (const object of objects) await study.arrive(object.sop);
    const source = openSource(storage, studyUid);
    const without = duringReads(source, studyUid, async (entry) => Object.assign(entry, lost));
    await source.ready;
    await K.until(() => source.studyState(studyUid).done);
    assert.deepEqual(without, []);
    assert.deepEqual([...new Set(rowsOf(await K.metadata(source, studyUid)).map((i) => i.PatientName))], ["SYNTHETIC^BETA"]);
  });
}

test("a file without a host's header, of another patient than the summary's: failed, until summary or header say otherwise", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy(1, { header: false });
  const other = T.syntheticImage({ study: studyUid, series: single.series, sop: single.sop, seriesNumber: 3, levels: [230], patient: { name: "OTHER^PERSON", id: "SYN-OTHER", birthDate: "19700101", sex: "O" } });
  study.replace(other, { header: false });
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid, { timing: { layout: 60 } });
  await source.ready;
  await K.until(() => source.studyState(studyUid).complete === objects.length - 1);
  await K.until(() => source.instanceState(studyUid, single.sop).state === "failed");
  const { error } = source.instanceState(studyUid, single.sop);
  assert.match(error.message, /another patient ID/);
  assert.equal(source.studyState(studyUid).done, false);
  await assert.rejects(K.image(source, single), code("DV_STORAGE_FAILED"));
  assert.ok(!JSON.stringify(await K.metadata(source, studyUid)).includes("OTHER^PERSON"));
  const read = study.calls.readable;
  await K.tick(300);
  assert.equal(study.calls.readable, read, "the file isn't read again for it");
  study.header(single.sop, single.header);
  await K.until(() => source.studyState(studyUid).done);
  assert.deepEqual(await namesIn(source, studyUid), ["SYNTHETIC^ALPHA SYN-90"]);
  assert.equal(K.middle(await K.image(source, single)), 230);
});

test("the summary's patient ID is corrected after the headers were taken: they are waited for, and failed if they never follow", async () => {
  for (const header of [true, false]) {
    const { storage, study, studyUid, objects } = K.listedStudy(1, { header });
    for (const object of objects) await study.arrive(object.sop);
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.studyState(studyUid).done);
    source.news.length = 0;
    const value = { "00100010": "SYNTHETIC^BETA", "00100020": "SYN-91" };
    study.describe({ patientName: "SYNTHETIC^BETA", patientId: "SYN-91" });
    await K.until(() => source.news.length);
    assert.equal(source.studyState(studyUid).done, false, "not whole with the old patient's headers");
    assert.deepEqual(await namesIn(source, studyUid), ["SYNTHETIC^BETA SYN-91"]);
    assert.ok(source.news.every((n) => n.failed.size === 0));
    correctAll(study, objects, value);
    await K.until(() => source.studyState(studyUid).done);
    assert.deepEqual(await namesIn(source, studyUid), ["SYNTHETIC^BETA SYN-91"]);
    // And never: said, and cured by the summary.
    study.describe({ patientId: "SYN-92" });
    await K.until(() => source.studyState(studyUid).failed === objects.length);
    assert.match(source.studyState(studyUid).failures[0].message, /another patient ID/);
    study.describe({ patientId: "SYN-91" });
    await K.until(() => source.studyState(studyUid).done);
    assert.deepEqual(await namesIn(source, studyUid), ["SYNTHETIC^BETA SYN-91"]);
    source.close();
  }
});

test("a header that becomes ready after the file was read corrects the study too; one that says the same corrects nothing", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy(1, { header: false });
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const line = async () => (await K.metadata(source, studyUid)).PatientName;
  for (const object of objects.slice(1)) study.header(object.sop, T.corrected(object.header, { "00100010": "SYNTHETIC^BETA" }));
  await K.until(async () => (await line()) === "SYNTHETIC^BETA", "the corrected name in the study's line");
  study.describe({ patientName: "SYNTHETIC^GAMMA" });
  await K.until(async () => (await line()) === "SYNTHETIC^GAMMA");
  study.header(objects[0].sop, objects[0].header);
  await K.until(() => source._openLink(studyUid).catalog.revision === study.revision && source.studyState(studyUid).done);
  assert.equal(await line(), "SYNTHETIC^GAMMA");
  assert.ok(single);
});

test("one header that the host can't give keeps no other away", async () => {
  for (const bad of [[0], [0, 150, 240], [301]]) {
    const studyUid = T.uid(9);
    const objects = Array.from({ length: 302 }, (_, i) => T.syntheticImage({ study: studyUid, series: T.uid(9, 1), sop: T.uid(9, 1, i + 1), number: i + 1, levels: [1 + (i % 250)], rows: 10, cols: 10 }));
    const storage = K.createFakeStorage();
    const study = storage.study(studyUid);
    study.list(objects, { listing: "complete", summary: K.summaryOf(studyUid, objects) });
    const refused = new Set(bad.map((i) => objects[i].sop));
    const { _item } = study;
    let throws = 0;
    study._item = function (sop) {
      if (!refused.has(sop) || !new Error().stack.includes("headers")) return _item.call(this, sop);
      throws += 1;
      throw new Error("that one is broken");
    };
    const source = openSource(storage, studyUid, { timing: { layout: 20, poll: 60 } });
    await source.ready;
    await K.until(() => source._study(studyUid).instances.filter((r) => !r.standIn).length === objects.length - bad.length, `the other headers (${bad})`);
    await K.until(() => source.studyState(studyUid).failed === bad.length, "the broken ones are said");
    assert.ok(source.studyState(studyUid).failures.every((f) => refused.has(f.sop) && f.message === "that one is broken"));
    const before = throws;
    await K.tick(300);
    assert.ok(throws - before <= 40 * bad.length, `${throws - before} calls in five polls`);
    source.close();
  }
});

// A study of 152 images whose headers() never goes past a header in `silent(i)`, and the calls that it had.
function silentStudy(silent) {
  const studyUid = T.uid(9);
  const objects = Array.from({ length: 152 }, (_, i) => T.syntheticImage({ study: studyUid, series: T.uid(9, 1), sop: T.uid(9, 1, i + 1), number: i + 1, levels: [9], rows: 10, cols: 10 }));
  const storage = K.createFakeStorage();
  storage.study(studyUid).list(objects, { listing: "complete", summary: K.summaryOf(studyUid, objects) });
  const never = new Set(objects.filter((_, i) => silent(i)).map((o) => o.sop));
  const calls = [];
  const { open } = storage;
  storage.open = async (...args) => {
    const handle = await open(...args);
    const { headers } = handle;
    handle.headers = async function* (sops) {
      calls.push(sops);
      for (const sop of sops) {
        if (never.has(sop)) await new Promise(() => {});
        yield* headers.call(handle, [sop]);
      }
    };
    return handle;
  };
  return { storage, studyUid, calls };
}
const SILENT = { answer: 100, layout: 20, poll: 20 };

test("a headers() that never answers is told after three calls", async () => {
  const { storage, studyUid, calls } = silentStudy(() => true);
  const source = openSource(storage, studyUid, { timing: SILENT });
  await source.ready;
  await K.until(() => source.studyState(studyUid).failed === 152, "all of them are said");
  assert.ok(calls.length <= 4, `${calls.length} calls`); // the fourth may be on its way
  assert.ok(source.studyState(studyUid).failures.every((f) => f.message === "the storage did not answer" && f.retrying));
  source.close();
});

test("one header that never comes: the others come with the next call, wherever it is", async () => {
  for (const at of [0, 70, 151]) {
    const { storage, studyUid, calls } = silentStudy((i) => i === at);
    const source = openSource(storage, studyUid, { timing: SILENT });
    await source.ready;
    await K.until(() => source._study(studyUid).instances.filter((r) => !r.standIn).length === 151, `the others (${at})`);
    assert.ok(calls.length <= 3, `${calls.length} calls (${at})`);
    await K.until(() => source.studyState(studyUid).failed === 1, "the silent one is said");
    source.close();
  }
});

test("a host that can give no header at all is asked a few times with each poll", async () => {
  const studyUid = T.uid(9);
  const objects = Array.from({ length: 250 }, (_, i) => T.syntheticImage({ study: studyUid, series: T.uid(9, 1), sop: T.uid(9, 1, i + 1), number: i + 1, levels: [9], rows: 10, cols: 10 }));
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  study.list(objects, { listing: "complete", summary: K.summaryOf(studyUid, objects) });
  let down = true;
  study.before = async (call) => {
    if (call === "headers" && down) throw new Error("no headers today");
  };
  const source = openSource(storage, studyUid, { timing: { layout: 20, poll: 50 } });
  await source.ready;
  await K.tick(500);
  assert.ok(study.calls.headers < 80, `${study.calls.headers} calls in ten polls`);
  down = false;
  await K.until(() => source._study(studyUid).instances.filter((r) => !r.standIn).length === objects.length, "all of them");
});

test("thousands of images that failed cost no time that grows with their square", async () => {
  const studyUid = T.uid(9);
  const one = T.syntheticImage({ study: studyUid, series: T.uid(9, 1), sop: T.uid(9, 1, 1), levels: [9], rows: 10, cols: 10 });
  const objects = Array.from({ length: 3000 }, (_, i) => ({ ...one, sop: T.uid(9, 1, i + 1) }));
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  study.list(objects, { listing: "complete", header: false, summary: { studyInstanceUID: studyUid, modalities: ["CT"] } });
  for (const { state } of study.items.values()) Object.assign(state, { bytes: "failed", error: { code: "DV_STORAGE_FAILED", message: "gone", retrying: false } });
  const source = openSource(storage, studyUid);
  await source.ready;
  const link = source._openLink(studyUid);
  let best = Infinity;
  for (let i = 0; i < 5; i += 1) {
    source._forget(link);
    const at = performance.now();
    assert.equal(source._study(studyUid).instances.length, 3000);
    best = Math.min(best, performance.now() - at);
  }
  assert.ok(best < 60, `${best} ms`);
});

test("a decoder that fails once isn't the image's damage; one that keeps stopping is said as that", async () => {
  const { storage, study, studyUid, objects, single, multiframe } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const { run } = source._pool;
  let failures = 1;
  const stop = (op) => (op === "frame" || op === "render") && failures > 0;
  source._pool.run = function (op, ...rest) {
    if (!stop(op)) return run.call(this, op, ...rest);
    failures -= 1;
    return Object.assign(Promise.reject(new Error("memory access out of bounds")), { jobId: -1 });
  };
  await K.tick(30);
  source.news.length = 0;
  assert.equal(K.middle(await K.image(source, single)), 230);
  failures = 1;
  await source.wsRequest("studies.render", { studyInstanceUID: studyUid, sopInstanceUID: single.sop, frameIndex: 0, viewportWidth: 64, viewportHeight: 64, format: "jpeg" });
  assert.deepEqual([source.studyState(studyUid).done, source.news.length], [true, 0]);
  failures = 2;
  await assert.rejects(K.image(source, multiframe, 3));
  const { state, error } = source.instanceState(studyUid, multiframe.sop);
  assert.deepEqual([state, error.code], ["failed", "DV_WORKERS_UNAVAILABLE"]);
  assert.doesNotMatch(error.message, /pixel data/);
  assert.equal(K.middle(await K.image(source, multiframe, 3)), multiframe.levels[3]);
  assert.equal(source.studyState(studyUid).done, true);
});

test("decode workers that can't be started: the opening says so, and no image is called damaged for it", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const broken = openSource(storage, studyUid, { createWorker: () => { throw new Error("blocked"); } });
  await assert.rejects(broken.ready, { code: "DV_WORKERS_UNAVAILABLE" });
  broken.close();
  assert.equal([...storage.opened].length, 0, "no handle is left open");

  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const { run } = source._pool;
  source._pool.run = (op, ...rest) => (op === "frame" ? Promise.reject(Object.assign(new Error("none left"), { code: "DV_WORKERS_UNAVAILABLE" })) : run.call(source._pool, op, ...rest));
  await assert.rejects(K.image(source, single), { code: "DV_WORKERS_UNAVAILABLE" });
  assert.equal(source.studyState(studyUid).done, true);
});

// ---- tried again ------------------------------------------------------------------------------------------------------------

test("events without end hold back no retry, and make one call at a time", async () => {
  const { storage, study, studyUid, objects } = K.listedStudy();
  let failures = 4; // as many as make it wait for the next poll
  let running = 0;
  let most = 0;
  study.before = async (call) => {
    if (call === "headers" && failures) {
      failures -= 1;
      throw new Error("busy");
    }
    if (call !== "changes") return;
    running += 1;
    most = Math.max(most, running);
    await K.tick(10);
    running -= 1;
  };
  const source = openSource(storage, studyUid, { timing: { poll: 120, layout: 20 } });
  const beat = setInterval(() => study.describe({ studyDescription: `S${study.revision}` }), 3);
  try {
    await source.ready;
    const before = study.calls.changes;
    const at = Date.now();
    await K.until(async () => rowsOf(await K.metadata(source, studyUid)).length === objects.length, "the layout");
    const calls = study.calls.changes - before;
    assert.equal(most, 1);
    assert.ok(calls <= (Date.now() - at) / 10 + 2, `${calls} calls`);
  } finally {
    clearInterval(beat);
  }
});

test("a header that is ready and never comes: its requests are answered, and the failure is told", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  study.before = async (call) => {
    if (call === "headers") throw new Error("no headers today");
  };
  const source = openSource(storage, studyUid, { timing: { layout: 20 } });
  await source.ready;
  const asked = K.image(source, single);
  await assert.rejects(asked, (error) => error.code === "DV_STORAGE_FAILED" && error.message === "no headers today" && error.retrying === true);
  await K.until(() => source.news.some((n) => n.failed.has(single.sop)), "the event");
  study.before = async () => {};
  await K.until(() => source.studyState(studyUid).done);
  assert.equal(K.middle(await K.image(source, single)), 230);
});

test("a header that can't be laid out once (a lost worker) leaves nothing behind when it can", async () => {
  const { storage, studyUid, objects } = K.listedStudy();
  const source = K.openSource(storage, studyUid, { timing: { layout: 20 } });
  open.add(source);
  const run = source._headerJob;
  let failures = 0;
  source._headerJob = function (...args) {
    if (failures < objects.length + 1) {
      failures += 1;
      return Promise.reject(Object.assign(new Error("worker lost"), { code: "LOCAL_WORKER_FAILED" }));
    }
    return run.apply(this, args);
  };
  await source.ready;
  await K.until(() => source.studyState(studyUid).arriving === objects.length && source._study(studyUid).instances.length === objects.length);
  assert.equal(source.studyState(studyUid).failed, 0);
});

test("one file that the host doesn't give holds up no other", async () => {
  const { storage, study, studyUid, objects, stack, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const { readable } = study;
  study.readable = function (sop) {
    return sop === stack[0].sop ? new Promise(() => {}) : readable.call(this, sop);
  };
  const source = openSource(storage, studyUid, { timing: { answer: 60000 } });
  const at = Date.now();
  await source.ready;
  assert.equal(K.middle(await K.image(source, single)), 230);
  await K.until(() => source.studyState(studyUid).complete === objects.length - 1);
  assert.ok(Date.now() - at < 30000, `${Date.now() - at} ms: not held up until the host is given up`);
  assert.equal(source.instanceState(studyUid, stack[0].sop).state, "arriving");
});

test("a host that never answers open() ends with a coded error, and a handle that comes later is given back", async () => {
  const { storage, study, studyUid } = K.listedStudy();
  study.before = (call) => (call === "open" ? K.tick(150) : undefined);
  const source = openSource(storage, studyUid, { timing: { answer: 60 } });
  await assert.rejects(source.ready, (error) => error.code === "DV_STORAGE_FAILED" && /did not answer/.test(error.message));
  await K.tick(160);
  assert.equal(storage.opened.size, 0);
});

test("the first snapshot is asked for again when it fails, and refused only by the host's word", async () => {
  const { storage, study, studyUid } = K.listedStudy();
  let failures = 2;
  let refusal = null;
  study.before = async (call) => {
    if (call !== "snapshot") return;
    if (refusal) throw refusal;
    if (failures) {
      failures -= 1;
      throw new Error("busy");
    }
  };
  await openSource(storage, studyUid).ready;
  assert.equal(study.calls.snapshot, 3);
  refusal = Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" });
  await assert.rejects(openSource(storage, studyUid).ready, code("DV_ACCESS_DENIED"));
  assert.equal(study.calls.snapshot, 4);
  refusal = new Error("busy for good");
  await assert.rejects(openSource(storage, studyUid, { timing: { answer: 200 } }).ready, code("DV_STORAGE_FAILED"));
  assert.equal(storage.opened.size, 1);
});

test("what an event tells of before the snapshot is applied isn't left to the next poll", async () => {
  const { storage, study, studyUid, single } = K.listedStudy();
  const { snapshot } = study;
  let first = true;
  study.snapshot = function () {
    const answer = snapshot.call(this);
    if (first) {
      first = false;
      study.describe({ studyDescription: "LATER" });
    }
    return answer;
  };
  const source = openSource(storage, studyUid, { timing: { poll: 1e6, idle: 1e6 } });
  await source.ready;
  await K.until(() => source._openLink(studyUid).catalog.summary.studyDescription === "LATER", "the change");
  assert.ok(single);
});

// ---- whole series -----------------------------------------------------------------------------------------------------------

test("a removed slice is left out of the volume; by itself it is refused", async () => {
  const { storage, study, studyUid, objects, stack } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal((await volumeOf(source, studyUid, stack[0].series)).texture.depth, 5);
  const version = source.contentVersion(studyUid, stack[0].series);
  study.remove(stack[4].sop);
  await K.until(() => source.contentVersion(studyUid, stack[0].series) !== version);
  const { texture } = await volumeOf(source, studyUid, stack[0].series);
  assert.equal(texture.depth, 4);
  assert.equal(source.studyState(studyUid).done, true);
  await assert.rejects(K.image(source, stack[4]), /removed/);
  // It comes back.
  await study.arrive(stack[4].sop);
  await K.until(() => source.instanceState(studyUid, stack[4].sop).state === "complete");
  assert.equal((await volumeOf(source, studyUid, stack[0].series)).texture.depth, 5);
  for (const object of stack) study.remove(object.sop);
  await K.until(() => source.instanceState(studyUid, stack[0].sop).state === "removed");
  await assert.rejects(volumeOf(source, studyUid, stack[0].series), /removed/);
});

// ---- memory -----------------------------------------------------------------------------------------------------------------

test("a host's header isn't kept once its file was read with it, and is asked for again where it is needed again", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) study.header(object.sop, T.corrected(object.header, { "00100010": "SYNTHETIC^BETA" }));
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  const { catalog } = source._openLink(studyUid);
  assert.equal([...catalog.entries.values()].filter((e) => e.dicom).length, 0);
  // The file still says the old name.
  const withdrawn = single.size - 100;
  study.withdraw(single.sop, withdrawn);
  await study.arrive(single.sop);
  await K.until(() => source.studyState(studyUid).done);
  assert.deepEqual([...new Set(rowsOf(await K.metadata(source, studyUid)).map((i) => i.PatientName))], ["SYNTHETIC^BETA"]);
});

test("an object that failed for good and is fetched again after all: told at once, and no longer failed", async () => {
  const { storage, study, studyUid, objects, single } = K.listedStudy();
  for (const object of objects) await study.arrive(object.sop);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  study.fail(single.sop, { message: "the archive refused it" });
  await K.until(() => source.instanceState(studyUid, single.sop).state === "failed");
  await K.tick(50);
  const told = [];
  source.on("studychanged", ({ failed }) => told.push([failed.has(single.sop), source.instanceState(studyUid, single.sop).state]));
  study.withdraw(single.sop); // no bytes of it, and no error
  await K.until(() => told.length, "the news");
  assert.deepEqual(told[0], [true, "arriving"]);
});
