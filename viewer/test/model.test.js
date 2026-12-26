"use strict";
// dcmnorm-viewer/model: what is sent, what is not, and what becomes of answers that fail, are late or come for an image that was
// replaced. In a browser: test/ui/labeling.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const model = () => import("../src/model/index.js");
const image = (n, more = {}) => ({ study: "1", series: "1.1", sop: `1.1.${n}`, frames: 1, columns: 512, rows: 256, modality: "CT", burnedIn: null, ...more });
const picture = { blob: new Blob(["px"], { type: "image/jpeg" }), width: 128, height: 64, columns: 512, rows: 256 };
const render = async () => picture;
const run = async (options) => (await model()).runModel({ render, pause: 1, ...options });

test("a request has its pictures, the instructions and names of its own: nothing of the header that says who it is", async () => {
  const sent = [];
  const send = async (request) => (sent.push(request), { ok: true });
  const { results, failed, skipped, cancelled } = await run({ images: [image(1), image(2), image(3)], batch: 2, parallel: 1, send, kind: "report", instructions: "Say it", input: { a: 1 }, schema: { type: "object" } });
  assert.deepEqual([failed, skipped, cancelled], [[], [], false]);
  assert.deepEqual(sent.map((r) => r.images.map((i) => i.id)), [["image-1", "image-2"], ["image-1"]]);
  const { images, ...rest } = sent[0];
  assert.deepEqual(rest, { version: 1, id: "request-1", kind: "report", instructions: "Say it", input: { a: 1 }, output: { type: "object" } });
  assert.deepEqual(Object.keys(images[0]).sort(), ["blob", "height", "id", "mime", "modality", "width"]);
  assert.doesNotMatch(JSON.stringify(sent), /1\.1/);
  assert.deepEqual(results[0].images.map((i) => [i.id, i.image.sop, i.width, i.columns]), [["image-1", "1.1.1", 128, 512], ["image-2", "1.1.2", 128, 512]]);
});

test("lists of images are a request each; framesOf has an entry for each frame but of a slide", async () => {
  const { framesOf } = await model();
  const frames = framesOf([image(1, { frames: 3 }), image(2), image(3, { slide: true, frames: 1 })]);
  assert.deepEqual(frames.map((f) => [f.sop, f.frame]), [["1.1.1", 1], ["1.1.1", 2], ["1.1.1", 3], ["1.1.2", 1], ["1.1.3", 1]]);
  const sent = [];
  await run({ parallel: 1, images: [frames.slice(0, 3), [], [frames[3]]], send: async (r) => void sent.push(r.images.map((i) => i.frame)) });
  assert.deepEqual(sent, [[1, 2, 3], [undefined]]);
});

test("text burned into the pixels, a slide and an image that isn't here are not sent", async () => {
  const sent = [];
  const send = async (r) => (sent.push(...r.images), {});
  const images = [image(1, { burnedIn: true }), image(2, { slide: true }), image(3), image(4)];
  const drawn = async ({ sop }) => (sop === "1.1.3" ? null : picture);
  const got = await run({ images, render: drawn, batch: 4, send });
  assert.deepEqual(got.skipped.map((s) => [s.image.sop, s.reason]), [["1.1.1", "burned-in"], ["1.1.2", "slide"], ["1.1.3", "not-here"]]);
  assert.equal(sent.length, 1);
  sent.length = 0;
  await run({ images: [images[0]], allowBurnedIn: true, send });
  assert.equal(sent.length, 1);
  await run({ images: [images[0]], send: () => assert.fail("nothing to send") });
});

test("a failure is tried again, one with retry: false isn't; the others go on", async () => {
  let n = 0;
  const flaky = await run({ images: [image(1)], retries: 2, send: async () => { n += 1; if (n < 3) throw new Error("busy"); return "{}"; } });
  assert.equal(n, 3);
  assert.equal(flaky.results.length, 1);
  n = 0;
  const seen = [];
  const got = await run({
    images: [image(1), image(2)], parallel: 1, onProgress: (p) => seen.push(p),
    send: async () => { n += 1; if (n === 1) throw Object.assign(new Error("wrong"), { retry: false }); return {}; },
  });
  assert.equal(n, 2);
  assert.deepEqual(got.failed.map((f) => [f.images[0].sop, f.error.message]), [["1.1.1", "wrong"]]);
  assert.deepEqual(seen.at(-1), { total: 2, done: 1, failed: 1, skipped: 0 });
});

test("an answer that can't be read, or that the caller can't use, is a failure of that request", async () => {
  const bad = await run({ images: [image(1)], send: async () => "no JSON" });
  assert.equal(bad.failed.length, 1);
  const unused = await run({ images: [image(1)], send: async () => ({}), onResult: () => { throw new Error("no list"); } });
  assert.equal(unused.failed[0].error.message, "no list");
  assert.deepEqual(unused.results, []);
});

test("a model that never answers is given up after the time, whether it heeds the signal or not", async () => {
  let ended = false;
  const send = (_, { signal }) => new Promise(() => signal.addEventListener("abort", () => (ended = true)));
  const { failed } = await run({ images: [image(1)], retries: 0, timeout: 20, send });
  assert.equal(failed[0].error.name, "TimeoutError");
  assert.equal(ended, true);
});

test("stopped: what is under way ends, nothing more is sent, and its answer isn't used", async () => {
  const stop = new AbortController();
  const sent = [];
  const send = (r) => { sent.push(r.id); setTimeout(() => stop.abort(), 5); return new Promise(() => {}); };
  const got = await run({ images: [image(1), image(2), image(3)], parallel: 1, send, signal: stop.signal, onResult: () => assert.fail("stopped") });
  assert.deepEqual(sent, ["request-1"]);
  assert.equal(got.cancelled, true);
  assert.deepEqual(got.failed, []);
});

test("the answer for an image that was replaced meanwhile isn't used", async () => {
  let version = "a";
  const session = { images: { list: () => [image(1, { version })], render: async () => ({ ...picture, version: "a" }) } };
  const got = await run({ session, render: undefined, send: async () => { version = "b"; return {}; }, onResult: () => assert.fail("it is of the old one") });
  assert.deepEqual(got.skipped.map((s) => s.reason), ["replaced"]);
});

test("readJson takes an object, text and a Markdown block", async () => {
  const { readJson } = await model();
  assert.deepEqual(readJson({ a: 1 }), { a: 1 });
  assert.deepEqual(readJson('{"a":1}'), { a: 1 });
  assert.deepEqual(readJson('Here:\n```json\n{"a":1}\n```\nDone.'), { a: 1 });
  assert.throws(() => readJson("sorry"));
});

test("httpModel posts JSON with the pictures as base64, follows no redirect, and says what can be tried again", async () => {
  const { httpModel } = await model();
  const calls = [];
  let status = 200;
  const fetch = async (url, options) => (calls.push([url, options]), { ok: status === 200, status, json: async () => ({ images: [] }) });
  const send = httpModel({ url: "/label", headers: async () => ({ authorization: "t" }), fetch });
  const request = { version: 1, id: "request-1", images: [{ id: "image-1", mime: "image/jpeg", blob: new Blob(["px"]), width: 1, height: 1 }] };
  const { signal } = new AbortController();
  assert.deepEqual(await send(request, { signal }), { images: [] });
  const [url, options] = calls[0];
  assert.equal(url, "/label");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.authorization, "t");
  assert.deepEqual(JSON.parse(options.body).images, [{ id: "image-1", mime: "image/jpeg", width: 1, height: 1, data: Buffer.from("px").toString("base64") }]);
  for (const [code, retry] of [[400, false], [401, false], [408, true], [429, true], [503, true]]) {
    status = code;
    await assert.rejects(send(request, { signal }), { status: code, retry });
  }
});

test("what the caller gets wrong is thrown at once", async () => {
  await assert.rejects(run({ images: [] }), /send must be a function/);
  await assert.rejects(run({ images: [], render: undefined, send() {} }), /session/);
  await assert.rejects(run({ images: [], send() {}, batch: 0 }), /batch/);
});

test("what is sent is what was checked: burned-in text in the content that was drawn, or known by the time it is sent", async () => {
  const send = () => assert.fail("sent");
  const drawn = await run({ images: [image(1)], render: async () => ({ ...picture, burnedIn: true }), send });
  assert.deepEqual(drawn.skipped.map((s) => s.reason), ["burned-in"]);
  // The first picture waits for the second; meanwhile its image is replaced, or its header corrected.
  for (const change of [{ version: "2" }, { burnedIn: true }]) {
    let now = [image(1, { version: "1" }), image(2, { version: "1" })];
    const session = { images: { list: () => now, render: async ({ sop }) => { if (sop === "1.1.2") now = [{ ...now[0], ...change }, now[1]]; return { ...picture, version: "1", burnedIn: null }; } } };
    const got = await (await model()).runModel({ session, batch: 2, pause: 1, send });
    assert.deepEqual([got.results, got.failed, got.skipped.map((s) => s.reason)], [[], [], ["replaced", "replaced"]]);
  }
});

test("an answer of several images isn't used when one of them was replaced meanwhile, unless it says what is of which", async () => {
  for (const partial of [false, true]) {
    let now = [image(1, { version: "1" }), image(2, { version: "1" })];
    const session = { images: { list: () => now, render: async () => ({ ...picture, version: "1" }) } };
    const send = async () => { now = [{ ...now[0], version: "2" }, now[1]]; return {}; };
    const { results, skipped } = await (await model()).runModel({ session, batch: 2, partial, send });
    assert.deepEqual(results.map((r) => r.images.map((i) => i.image.sop)), partial ? [["1.1.2"]] : []);
    assert.deepEqual(skipped.map((s) => s.image.sop), partial ? ["1.1.1"] : ["1.1.1", "1.1.2"]);
  }
});

test("of a slide the part that is asked for is sent, with the size of its pixels and not where it is", async () => {
  const asked = [];
  const sent = [];
  const slide = image(1, { slide: true, columns: 90000, rows: 60000, region: [1000, 2000, 400, 200], focalPlane: 1, opticalPath: 0 });
  const drawn = { ...picture, columns: 90000, rows: 60000, region: [1000, 2000, 400, 200], micronsPerPixel: 0.5 };
  const { results } = await run({ images: [slide], render: async (reference) => (asked.push(reference), drawn), send: async (request) => (sent.push(request), {}) });
  assert.deepEqual(asked, [{ sop: "1.1.1", region: [1000, 2000, 400, 200], focalPlane: 1, opticalPath: 0 }]);
  assert.equal(sent[0].images[0].micronsPerPixel, 0.5);
  assert.doesNotMatch(JSON.stringify(sent), /region|1000|90000/);
  assert.deepEqual(results[0].images[0].region, [1000, 2000, 400, 200]);
});
