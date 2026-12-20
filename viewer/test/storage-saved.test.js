// What the viewer saved, over a host's storage (docs/viewer-host-contract.md 10.1): in the study at once as a copy of the
// viewer's own, until the storage has the object itself.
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

const saved = (studyUid, n = 1, level = 200) => T.syntheticImage({ study: studyUid, series: T.uid(1, 40), sop: T.uid(1, 40, n), number: n, seriesNumber: 40, levels: [level] });
const stored = (object) => ({ kind: "sc", sopInstanceUid: object.sop, studyUid: object.study, seriesUid: object.series, bytes: object.bytes, dataset: object.header });
const sopsOf = (metadata) => metadata.series.flatMap((s) => s.instances.map((i) => i.SOPInstanceUID));
const times = (list, sop) => list.filter((x) => x === sop).length;

async function opened(n = 1) {
  const made = K.listedStudy(n);
  for (const object of made.objects) await made.study.arrive(object.sop);
  const source = openSource(made.storage, made.studyUid);
  await source.ready;
  await K.until(() => source.studyState(made.studyUid).done, "the study");
  return { ...made, source };
}

test("a saved object that the storage doesn't list is in the study at once, with its picture", async () => {
  const { source, studyUid } = await opened();
  const object = saved(studyUid);
  assert.deepEqual(await source.addObjects([stored(object)]), { added: [object.sop], skipped: [], failed: [] });
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), object.sop), 1);
  assert.equal(Math.round(K.middle(await K.image(source, object))), 200);
  const { state, local } = source.instanceState(studyUid, object.sop);
  assert.deepEqual([state, local], ["complete", true]);
  assert.equal(source.studyState(studyUid).done, true);
  // Given again (a save that is tried again): still once.
  assert.deepEqual((await source.addObjects([stored(object)])).skipped, [{ sopInstanceUid: object.sop, reason: "present" }]);
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), object.sop), 1);
});

test("the storage's own takes the local copy's place: never twice, never gone meanwhile, the picture is kept", async () => {
  const { source, study, studyUid } = await opened();
  const object = saved(studyUid);
  await source.addObjects([stored(object)]);
  await K.image(source, object);
  const seen = [];
  source.on("studychanged", (event) => seen.push(event));
  // Listed first with its header, its bytes later: the copy stands in for them.
  study.list([object]);
  await K.until(() => !source.instanceState(studyUid, object.sop).local, "the listing");
  assert.equal(source.instanceState(studyUid, object.sop).state, "complete");
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), object.sop), 1);
  assert.equal(Math.round(K.middle(await K.image(source, object))), 200);
  await study.arrive(object.sop);
  await K.until(() => study.calls.readable > 7 && source.instanceState(studyUid, object.sop).state === "complete", "its file");
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), object.sop), 1);
  assert.equal(Math.round(K.middle(await K.image(source, object))), 200);
  assert.ok(!seen.some((event) => event.replaced.has(object.sop) || event.failed.has(object.sop)), "nothing of it was taken off the screen");
});

test("the storage listing a saved object is a change, also when nothing of it looks different", async () => {
  const { StudyCatalog } = await import("../src/core/storage/storage-index.js");
  const object = { sop: "1.2.3", series: "1.2", sopClass: "1", transferSyntax: "1.2.840.10008.1.2.1" };
  const catalog = new StudyCatalog("1");
  catalog.applySnapshot({ revision: 1, listing: "complete", instances: [] });
  catalog.addLocal({ ...object, bytes: new Uint8Array(8) });
  const diff = catalog.applyChanges({ revision: 2, instances: [{ ...object, bytes: "pending" }] });
  assert.deepEqual([diff.any, diff.listed.map((entry) => entry.sop)], [true, ["1.2.3"]]);
  assert.equal(catalog.applyChanges({ revision: 3, instances: [{ ...object, bytes: "pending" }] }).any, false);
});

test("a full snapshot without the saved object keeps it; one that had listed it, or a removal, takes it away", async () => {
  const { source, study, studyUid, single } = await opened();
  const [one, two] = [saved(studyUid, 1), saved(studyUid, 2, 100)];
  await source.addObjects([stored(one), stored(two)]);
  study.forget();
  study.header(single.sop); // a change, answered with a full snapshot
  await K.until(() => source._openLink(studyUid).catalog.revision === study.revision, "the snapshot");
  let sops = sopsOf(await K.metadata(source, studyUid));
  assert.deepEqual([one, two].map((o) => times(sops, o.sop)), [1, 1]);
  study.list([one]);
  study.remove(one.sop);
  await K.until(() => (source.instanceState(studyUid, one.sop) || {}).state === "removed", "the removal");
  study.list([two]);
  await K.until(() => !source.instanceState(studyUid, two.sop).local, "the listing");
  study.items.delete(two.sop);
  study.forget();
  study.header(single.sop);
  await K.until(() => source.instanceState(studyUid, two.sop).state === "removed", "the snapshot without it");
});

test("other content under the same SOP Instance UID replaces the copy", async () => {
  const { source, study, studyUid } = await opened();
  const object = saved(studyUid);
  await source.addObjects([stored(object)]);
  await K.image(source, object);
  const other = T.syntheticImage({ study: studyUid, series: object.series, sop: object.sop, number: 1, seriesNumber: 40, levels: [80], rows: 32, cols: 32 });
  study.list([other]);
  await study.arrive(other.sop);
  await K.until(async () => Math.round(K.middle(await K.image(source, object))) === 80, "the storage's picture");
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), object.sop), 1);
});

test("an object of another study is in neither, and one that can't be read isn't said to be in the study", async () => {
  const { source, storage, studyUid } = await opened();
  const prior = T.syntheticStudy(2);
  storage.study(prior.studyUid).list(prior.objects, { listing: "complete", summary: T.summaryOf(prior.studyUid, prior.objects) });
  storage.relate(studyUid, [T.summaryOf(prior.studyUid, prior.objects)]);
  await source.related(studyUid);
  await K.metadata(source, prior.studyUid);
  const [own, priors, foreign] = [saved(studyUid, 1), { ...saved(prior.studyUid, 2) }, saved("1.2.3.4", 3)];
  const broken = { ...stored(saved(studyUid, 4)), bytes: new Uint8Array(300) };
  const out = await source.addObjects([own, priors, foreign].map(stored).concat(broken));
  assert.deepEqual(out.added, [own.sop, priors.sop]);
  assert.deepEqual(out.skipped, [{ sopInstanceUid: foreign.sop, reason: "other_study" }]);
  assert.deepEqual(out.failed.map((f) => f.sopInstanceUid), [broken.sopInstanceUid]);
  const [a, b] = [await K.metadata(source, studyUid), await K.metadata(source, prior.studyUid)].map(sopsOf);
  assert.deepEqual([times(a, own.sop), times(b, own.sop), times(a, priors.sop), times(b, priors.sop)], [1, 0, 0, 1]);
});

test("a copy is gone with the study that was taken back", async () => {
  const { source, study, studyUid } = await opened();
  const object = saved(studyUid);
  await source.addObjects([stored(object)]);
  study.revoke("signed-out");
  assert.equal(source.closed, true);
  assert.equal(source.instanceState(studyUid, object.sop), null);
});

test("a saved object that the reader gave up leaves the study; one that the storage has stays", async () => {
  const { source, study, studyUid, single } = await opened();
  const [one, two] = [saved(studyUid, 1), saved(studyUid, 2, 100)];
  await source.addObjects([stored(one), stored(two)]);
  study.list([two]);
  await K.until(() => !source.instanceState(studyUid, two.sop).local, "the listing");
  source.dropObjects(studyUid, [one.sop, two.sop, single.sop, "1.2.3"]);
  await K.until(() => source.instanceState(studyUid, one.sop) === null, "the removal");
  const sops = sopsOf(await K.metadata(source, studyUid));
  assert.deepEqual([one, two, single].map((o) => times(sops, o.sop)), [0, 1, 1]);
  source.dropObjects("9.9.9", [two.sop]);
  // Arrived after all, the storage says so: it is there again.
  study.list([one]);
  await study.arrive(one.sop);
  await K.until(() => (source.instanceState(studyUid, one.sop) || {}).state === "complete", "its return");
  assert.equal(times(sopsOf(await K.metadata(source, studyUid)), one.sop), 1);
});
