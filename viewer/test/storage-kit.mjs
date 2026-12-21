// What the storage tests share: the fake storage (src/testing/) with the source over it, its decode workers in this process.
import * as F from "./fixtures.mjs";
import * as Worker from "../src/core/decode/decode-worker.js";
import * as WR from "../src/core/providers/worker-readable.js";
import { createStorageSource } from "../src/core/storage/storage-source.js";
import { createFakeStorage } from "../src/testing/fake-storage.js";
import { syntheticStudy, summaryOf } from "../src/testing/synthetic.js";

export const wasm = await F.loadWasm();
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Short times between two looks, so that a test of a lost event takes no seconds. What gives something up (answer, layout,
// prepared) has long ones: on a slow machine they would run out where nothing is lost. A test of one that does brings its own.
export const FAST = { poll: 40, idle: 200, answer: 30000, gather: 5, reindex: 2, layout: 30000, prepared: 30000 };

export function inProcessWorker(more = {}) {
  return () => Worker.createInProcessWorker(Worker.createDecodeHandler({ wasm, syncSource: WR.toSyncSource, readWhole: WR.readAll, decodeJpeg: null, ...more }));
}

/** A source over `storage`, what it told of (`news`), and every image as [level of its middle]. */
export function openSource(storage, studyUid, opts = {}) {
  const source = createStorageSource({ storage, studyUid, workers: 2, createWorker: inProcessWorker(opts.env), ...opts, timing: { ...FAST, ...opts.timing } });
  source.news = [];
  source.on("studychanged", (event) => source.news.push(event));
  source.on("revoked", (event) => source.news.push({ revoked: event }));
  source.ready.catch(() => {});
  return source;
}

/** The kit's study, listed with its headers and no bytes -> {storage, study, ...syntheticStudy()}. */
export function listedStudy(n = 1, { listing = "complete", header = true, ...shape } = {}) {
  const made = syntheticStudy(n, shape);
  const storage = createFakeStorage();
  const study = storage.study(made.studyUid);
  study.list(made.objects, { header, listing, summary: summaryOf(made.studyUid, made.objects) });
  return { storage, study, ...made };
}

/** A Part 10 file as a TestObject: what a host stores, and the header it gives (no File Meta, no Pixel Data). */
export function objectOf(bytes) {
  const header = JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
  for (const [tag, element] of Object.entries(header)) {
    if (tag.startsWith("0002") || tag === "7FE00010") delete header[tag];
    else if (element.BulkDataURI) header[tag] = { vr: element.vr };
  }
  const flat = JSON.parse(wasm.readJson(bytes));
  return {
    study: flat.StudyInstanceUID, series: flat.SeriesInstanceUID, sop: flat.SOPInstanceUID, sopClass: flat.SOPClassUID,
    transferSyntax: flat.TransferSyntaxUID, frames: Number(flat.NumberOfFrames) || 1, size: bytes.length, header, bytes,
  };
}

/** A storage that has all of `files`' study -> {storage, study, studyUid, objects}. */
export async function storedStudy(files, { arrive = true } = {}) {
  const objects = files.map(objectOf);
  const studyUid = objects[0].study;
  const storage = createFakeStorage();
  const study = storage.study(studyUid);
  study.list(objects, { listing: "complete", summary: summaryOf(studyUid, objects) });
  if (arrive) for (const { sop } of objects) await study.arrive(sop);
  return { storage, study, studyUid, objects };
}

/** Everything that the preparer plans for the study as it is now, made -> PreparedAsset[]. `volumes`: plan's. */
export async function preparedOf({ storage, study, studyUid }, { volumes, ...opts } = {}) {
  const { createPreparer } = await import("../src/prepare/index.js");
  const preparer = createPreparer({ workers: 2, createWorker: inProcessWorker(), ...opts });
  const handle = await storage.open(studyUid);
  try {
    const { instances, listing } = study.snapshot();
    const headers = instances.map(({ sop }) => ({ sop, dicom: study._item(sop).given }));
    const assets = [];
    for (const item of preparer.plan(instances, headers, listing, { volumes })) assets.push(...(await preparer.run(item, { handle })));
    return assets;
  } finally {
    handle.close();
    preparer.close();
    study.calls = Object.fromEntries(Object.keys(study.calls).map((k) => [k, 0]));
  }
}

/** The displayed level in the middle of a grey texture answer's layer. */
export function middle({ texture, dataBytes }, layer = 0) {
  const width = texture.width;
  const height = texture.height;
  const at = 2 * (layer * width * height + (height >> 1) * width + (width >> 1));
  return (dataBytes[at] | (dataBytes[at + 1] << 8)) * texture.rescaleSlope + texture.rescaleIntercept;
}

export const image = (source, object, frameIndex = 0, more = {}) =>
  source.wsRequest("studies.imageTexture", { studyInstanceUID: object.study, sopInstanceUID: object.sop, frameIndex, ...more });

export const metadata = async (source, studyUid) => (await source.wsRequest("studies.metadata", { studyInstanceUID: studyUid })).metadata;

/** Whether a promise is still waiting after `ms`. */
export async function waits(promise, ms = 60) {
  const nothing = Symbol("nothing");
  const got = await Promise.race([promise.then((v) => v, (e) => e), tick(ms).then(() => nothing)]);
  return got === nothing;
}

// `ms`: for what never comes; no measure of speed.
export async function until(check, what = "the condition", ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`${what} did not come within ${ms} ms`);
    await tick(5);
  }
}

export { F, createFakeStorage, syntheticStudy, summaryOf };
