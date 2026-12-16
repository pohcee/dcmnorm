// What the storage tests share: the fake storage (src/testing/) with the source over it, its decode workers in this process.
import * as F from "./fixtures.mjs";
import * as Worker from "../src/core/decode/decode-worker.js";
import * as WR from "../src/core/providers/worker-readable.js";
import { createStorageSource } from "../src/core/storage/storage-source.js";
import { createFakeStorage } from "../src/testing/fake-storage.js";
import { syntheticStudy, summaryOf } from "../src/testing/synthetic.js";

export const wasm = await F.loadWasm();
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Short times, so that a test of a lost event takes no seconds.
export const FAST = { poll: 40, idle: 200, answer: 1000, gather: 5, reindex: 2, layout: 1000 };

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

export async function until(check, what = "the condition", ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Error(`${what} did not come within ${ms} ms`);
    await tick(5);
  }
}

export { F, createFakeStorage, syntheticStudy, summaryOf };
