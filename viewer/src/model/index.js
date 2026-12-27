// dcmnorm-viewer/model (docs/viewer.md "Asking a model"): small pictures of many images go to a model of the host's with
// instructions, and each answer comes back beside the images it is of. What is asked, and what an answer is, is the caller's:
// src/labeling/ asks for labels with it. The viewer knows no model and no address of one: `send` is the host's.
//
//   runModel(options) -> Promise<{ results, failed, skipped, cancelled }>     never rejects for what a model or the network does
//   httpModel({ url, headers, credentials, fetch }) -> a `send` that posts the request as JSON
//   framesOf(images) -> images.list() with an entry for each frame
//   readJson(answer) -> the object in an answer: itself, or parsed from text, in a Markdown fence too
//
// No page is needed, but for what draws the pictures (an extension's session.images).
export { FEATURES } from "../features.js";
export { httpModel } from "./http.js";

const nothing = () => {};
const OUTDATED = Symbol("an image was replaced before it was sent");
const isCount = (value) => Number.isInteger(value) && value >= 1;

function need(right, what) {
  if (!right) throw new TypeError(`runModel: ${what}`);
}

/** Why an image wasn't sent, or its answer wasn't used. */
export const SKIPPED = Object.freeze(["burned-in", "slide", "not-here", "replaced"]);

export function framesOf(images) {
  return images.flatMap((image) =>
    image.slide || !(image.frames > 1) ? [{ ...image, frame: 1 }] : Array.from({ length: image.frames }, (_, i) => ({ ...image, frame: i + 1 })),
  );
}

export function readJson(answer) {
  if (typeof answer !== "string") return answer;
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/i.exec(answer);
  return JSON.parse(fenced ? fenced[1] : answer);
}

function groupsOf(images, batch) {
  if (images.every(Array.isArray)) return images.filter((group) => group.length);
  const groups = [];
  for (let i = 0; i < images.length; i += batch) groups.push(images.slice(i, i + batch));
  return groups;
}

// Ends with the signal.
const wait = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

// `send` once, no longer than `timeout`, whether it heeds its signal or not.
async function sendOnce(send, request, timeout, signal) {
  const end = new AbortController();
  const late = Object.assign(new Error(`no answer within ${timeout} ms`), { name: "TimeoutError" });
  let stop;
  const stopped = new Promise((resolve, reject) => {
    stop = () => reject(signal.reason);
    end.timer = setTimeout(() => reject(late), timeout);
  });
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([Promise.resolve(send(request, { signal: AbortSignal.any([signal, end.signal]) })), stopped]);
  } finally {
    clearTimeout(end.timer);
    signal.removeEventListener("abort", stop);
    end.abort();
  }
}

/**
 * options:
 *   session        an extension's (ctx.session): its images are listed and drawn; or give `images` and `render` yourself
 *   images         which ones: of session.images.list(), each with its `frame` (framesOf); or lists of them, each list one
 *                  request. Left out: every frame of the study. A slide goes only with a `region` (images.render)
 *   send(request, { signal }) -> Promise<answer>
 *   kind, instructions, input, schema     go to the model as they are: "labels", what it is to do, data, the answer's form
 *   read(answer, request) -> value        what is made of an answer; its error is a failure of the request
 *   onResult({ request, images, value })  each as it comes. `images`: those of the request that may be used
 *   onProgress({ total, done, failed, skipped })   counts of images
 *   partial false  an answer says for each picture what is of it: it counts for the others when one image was replaced meanwhile.
 *                  Else it is of all of them together, and isn't used
 *   batch 1, parallel 2, retries 2, timeout 120000, maxSize 1024, format "jpeg", window null, allowBurnedIn false, signal
 */
export async function runModel(options) {
  const {
    session, images = framesOf(session ? session.images.list() : []), render = session && session.images.render, send, kind = "labels",
    instructions = "", input = null, schema = null, read = readJson, onResult = nothing, onProgress = nothing, batch = 1, parallel = 2,
    retries = 2, timeout = 120000, maxSize = 1024, format = "jpeg", window = null, allowBurnedIn = false, partial = false, signal: given,
    pause = 1000,
  } = options || {};
  need(typeof send === "function", "send must be a function");
  need(typeof render === "function", "it needs `session`, or `images` and `render`");
  need(Array.isArray(images), "images must be a list");
  need(isCount(batch) && isCount(parallel), "batch and parallel count from 1");
  need(Number.isInteger(retries) && retries >= 0 && timeout > 0, "retries counts from 0 and timeout is in ms");
  const signal = given || new AbortController().signal;
  const results = [];
  const failed = [];
  const skipped = [];
  const queue = groupsOf(images, batch);
  const counts = { total: queue.reduce((n, group) => n + group.length, 0), done: 0, failed: 0, skipped: 0 };
  const progress = () => onProgress({ ...counts });
  let number = 0;

  const skip = (image, reason) => {
    skipped.push({ image, reason });
    counts.skipped += 1;
  };

  const placeOf = ({ sop, frame, slide, region, focalPlane, opticalPath }) => (slide ? { sop, region, focalPlane, opticalPath } : { sop, frame: frame || 1 });

  // The pictures of a request; those that can't be sent are skipped, with the reason.
  async function draw(group) {
    const drawn = [];
    for (const image of group) {
      if (signal.aborted) return [];
      if (image.slide && !image.region) skip(image, "slide");
      else if (image.burnedIn === true && !allowBurnedIn) skip(image, "burned-in");
      else {
        const picture = await render(placeOf(image), { maxSize, format, window, signal });
        if (signal.aborted) return [];
        if (!picture) skip(image, "not-here");
        // What the content that was drawn says: another one than was listed may be here by now.
        else if (picture.burnedIn === true && !allowBurnedIn) skip(image, "burned-in");
        else drawn.push({ image, picture });
      }
    }
    return drawn;
  }

  // No UID and nothing else from the header that could name the patient: the request names its images itself.
  const requestOf = (drawn) => ({
    version: 1,
    id: `request-${(number += 1)}`,
    kind,
    instructions,
    input,
    output: schema,
    images: drawn.map(({ image, picture }, i) => ({
      id: `image-${i + 1}`,
      mime: picture.blob.type,
      blob: picture.blob,
      width: picture.width,
      height: picture.height,
      ...(image.modality ? { modality: image.modality } : {}),
      ...(picture.micronsPerPixel ? { micronsPerPixel: picture.micronsPerPixel } : {}),
      ...(image.frames > 1 ? { frame: image.frame || 1, frames: image.frames } : {}),
    })),
  });

  // Asked right before each sending: a picture may have waited for others, or for another try.
  const mayGo = (one) => stillSame(one) && (allowBurnedIn || !session || nowOf(one.image)?.burnedIn !== true);

  async function answerOf(request, drawn) {
    for (let n = 0; ; n += 1) {
      if (!drawn.every(mayGo)) return OUTDATED;
      try {
        return await sendOnce(send, request, timeout, signal);
      } catch (error) {
        if (signal.aborted || n >= retries || (error && error.retry === false)) throw error;
        await wait(pause * 2 ** n, signal);
      }
    }
  }

  const nowOf = (image) => session.images.list().find((other) => other.sop === image.sop);
  // The content may have been replaced while the model looked at it: the answer is of the old one.
  function stillSame({ image, picture }) {
    if (!session || !picture.version) return true;
    const now = nowOf(image);
    return !!now && now.version === picture.version;
  }

  async function ask(group) {
    let drawn = [];
    try {
      drawn = await draw(group);
      if (!drawn.length || signal.aborted) return;
      const request = requestOf(drawn);
      const answer = await answerOf(request, drawn);
      if (signal.aborted) return;
      const isWhole = answer !== OUTDATED && drawn.every(stillSame);
      if (answer === OUTDATED || (!isWhole && !partial)) {
        for (const { image } of drawn) skip(image, "replaced");
        return;
      }
      const value = await read(answer, request);
      if (signal.aborted) return;
      const sent = drawn.map(({ image, picture }, i) => {
        const { width, height, columns, rows, region } = picture;
        const usable = stillSame(drawn[i]);
        if (!usable) skip(image, "replaced");
        return { id: `image-${i + 1}`, image, width, height, columns, rows, ...(region ? { region } : {}), usable };
      });
      const usable = sent.filter((one) => one.usable).map(({ usable: _, ...one }) => one);
      if (!usable.length) return;
      await onResult({ request, images: usable, value });
      results.push({ id: request.id, images: usable, value });
      counts.done += usable.length;
    } catch (error) {
      if (signal.aborted) return;
      const lost = (drawn.length ? drawn.map(({ image }) => image) : group).filter((image) => !skipped.some((s) => s.image === image));
      counts.failed += lost.length;
      failed.push({ images: lost, error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      if (!signal.aborted) progress();
    }
  }

  progress();
  const worker = async () => {
    while (queue.length && !signal.aborted) await ask(queue.shift());
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return { results, failed, skipped, cancelled: signal.aborted };
}
