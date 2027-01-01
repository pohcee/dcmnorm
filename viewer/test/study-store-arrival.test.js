// What a StudyStore keeps when a study from a source with content versions changes: no picture of an object's old content,
// and what was learnt of a series for as long as its content is the same.
const test = require("node:test");
const assert = require("node:assert/strict");
(globalThis.DV = globalThis.DV || {}).$ = () => ({ length: 0 }); // the cache ring is not on this page
const S = require("../src/viewer/study-store.js");

const STUDY = "1.2.3";
const SERIES = "1.2.3.4";

function made() {
  const versions = { "8.1": 0, "8.2": 0 };
  const instances = ["8.1", "8.2"].map((sop, i) => ({ SOPInstanceUID: sop, SOPClassUID: "1.2.840.10008.5.1.4.1.1.2", Rows: 8, Columns: 8,
    InstanceNumber: i + 1, PixelSpacing: [1, 1], ImagePositionPatient: [0, 0, i], ImageOrientationPatient: [1, 0, 0, 0, 1, 0] }));
  const source = {
    wsReady: true,
    can: () => false,
    studyState: () => null,
    wsRequest: async () => ({ metadata: { StudyInstanceUID: STUDY, series: [{ SeriesInstanceUID: SERIES, Modality: "CT", instances: instances.map((of) => ({ ...of })) }] } }),
    contentVersion: (study, series, sop) => (sop ? String(versions[sop] || "") : Object.values(versions).some(Boolean) ? Object.values(versions).join(".") : ""),
  };
  return { versions, source, store: new S.StudyStore(source, {}) };
}

// The store announces what it read again on the page's document.
async function withDocument(run) {
  const before = globalThis.document;
  globalThis.document = { dispatchEvent: () => {} };
  try {
    await run();
  } finally {
    globalThis.document = before;
  }
}

test("a replaced object's pictures and their object URLs are dropped, the others' and the new one's stay", (t) => {
  const { versions, store } = made();
  const revoked = [];
  t.mock.method(URL, "revokeObjectURL", (url) => revoked.push(url));
  const picture = (name) => ({ imageSrc: `blob:${name}` });
  const put = (sop, name, wc) => { store.seriesImageCache[globalThis.DV.getFrameCacheKey(sop, 0, wc, wc)] = picture(name); };
  put("8.1", "old", null);
  put("8.1", "old windowed", 40);
  put("8.2", "other", null);
  store.thumbnailCache.set(`thumb|${SERIES}|8.1:0:40,400`, picture("old thumbnail"));
  store.thumbnailCache.set(`thumb|${SERIES}|8.2:0:40,400`, picture("other thumbnail"));
  versions["8.1"] = 1;
  store.dropReplacedPictures(new Set(["8.1"]));
  assert.deepEqual(revoked, ["blob:old", "blob:old windowed", "blob:old thumbnail"]);
  put("8.1", "new", null);
  assert.deepEqual(Object.values(store.seriesImageCache).map((of) => of.imageSrc), ["blob:other", "blob:new"]);
  assert.deepEqual([...store.thumbnailCache.values()].map((of) => of.imageSrc), ["blob:other thumbnail"]);
  versions["8.1"] = 2;
  store.dropReplacedPictures(new Set(["8.1"]));
  assert.deepEqual(Object.values(store.seriesImageCache).map((of) => of.imageSrc), ["blob:other"]);
  store.close();
});

test("a series refused as a stack and as a volume stays so when its study is read again, until its content changes", () => withDocument(async () => {
  const { versions, store } = made();
  store.headless = true; // nothing is fetched ahead
  const entry = await store.getOrLoadStudy(STUDY);
  const [series] = entry.seriesList;
  const asMade = [series.stackEligible, series.parallelStack];
  assert.deepEqual(asMade, [true, true]);
  store.markStackUnsupported(series);
  store.markVolumeUnsupported(entry, series, 0);
  await store.reloadStudyMetadata(STUDY);
  assert.deepEqual([series.stackEligible, series.parallelStack], [false, false]);
  versions["8.1"] = 1;
  await store.reloadStudyMetadata(STUDY);
  assert.deepEqual([series.stackEligible, series.parallelStack], asMade, "other content may well do");
  store.close();
}));

test("a thumbnail still queued when its study is read again is made all the same", (t) => withDocument(async () => {
  const { source, store } = made();
  const metadata = source.wsRequest;
  const asked = [];
  source.wsRequest = async (kind, payload) => {
    if (kind !== "studies.render") return metadata(kind, payload);
    asked.push(payload.sopInstanceUID);
    return { dataBytes: new Uint8Array([1, 2, 3]), mimeType: "image/jpeg" };
  };
  t.mock.method(URL, "createObjectURL", () => "blob:thumbnail");
  t.mock.method(URL, "revokeObjectURL", () => {});
  store.headless = true; // nothing is fetched ahead
  const entry = await store.getOrLoadStudy(STUDY);
  store.headless = false;
  source.wsReady = false; // the thumbnail waits in the queue
  const [series] = entry.seriesList;
  const thumbnail = store.loadThumbnail(entry, series);
  assert.equal(store.queue.length, 1);
  await store.reloadStudyMetadata(STUDY); // as a series' arrival does
  source.wsReady = true;
  await store.runQueue();
  const outcome = await Promise.race([thumbnail, new Promise((resolve) => setTimeout(() => resolve("never settled"), 1000))]);
  assert.deepEqual(outcome, { imageSrc: "blob:thumbnail", mimeType: "image/jpeg" });
  assert.deepEqual(asked, ["8.1"]);
  store.close();
}));

test("a thumbnail still queued when the store closes is answered (none)", async () => {
  const { source, store } = made();
  store.headless = true;
  const entry = await store.getOrLoadStudy(STUDY);
  store.headless = false;
  source.wsReady = false;
  const thumbnail = store.loadThumbnail(entry, entry.seriesList[0]);
  store.close();
  const outcome = await Promise.race([thumbnail, new Promise((resolve) => setTimeout(() => resolve("never settled"), 1000))]);
  assert.equal(outcome, null);
});

test("metadata that was asked for earlier never takes the place of newer metadata", () => withDocument(async () => {
  const { source, store } = made();
  const entry = await store.getOrLoadStudy(STUDY);
  const counts = () => entry.metadata.series[0].instances.length;
  let go = null;
  const waits = store.reloadStudyMetadata(STUDY, { turn: () => new Promise((resolve) => (go = resolve)) });
  while (!go) await new Promise((resolve) => setTimeout(resolve, 0));
  // A save's, while the one before gives the page a turn.
  const answer = source.wsRequest;
  source.wsRequest = async () => {
    const { metadata } = await answer();
    metadata.series[0].instances.push({ ...metadata.series[0].instances[1], SOPInstanceUID: "8.3", InstanceNumber: 3 });
    return { metadata };
  };
  await store.reloadStudyMetadata(STUDY);
  assert.equal(counts(), 3);
  go();
  assert.equal(await waits, entry);
  assert.equal(counts(), 3);
  store.close();
}));
