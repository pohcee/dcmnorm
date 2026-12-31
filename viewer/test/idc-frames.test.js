// Single frames of IDC's slides from its DICOMweb service (src/sources/idc/frames.js), and the parts of its answers (src/sources/multipart.js).
const test = require("node:test");
const assert = require("node:assert/strict");

let frameService, partsOf, multipart;
const { fetch: realFetch } = globalThis;
const JPEG = "1.2.840.10008.1.2.4.50";
const text = (bytes) => new TextDecoder("latin1").decode(bytes);
const bytes = (value) => new TextEncoder().encode(value);

test.before(async () => {
  ({ frameService } = await import("../src/sources/idc/frames.js"));
  ({ partsOf } = await import("../src/sources/multipart.js"));
  ({ multipart } = await import("./idc-archive.mjs"));
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// The service of a test: answer(numbers, n: which request it is) -> a Response, or what a frame's text is.
function service(answer = (numbers) => numbers.map((n) => `frame ${n}`), options = {}) {
  const asked = [];
  globalThis.fetch = (url, { signal, headers }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    const numbers = url.split("/").at(-1).split(",").map(Number);
    asked.push({ url, numbers, headers, signal });
    Promise.resolve().then(() => answer(numbers, asked.length)).then((got) => {
      if (got === undefined) return; // no answer
      resolve(got instanceof Response ? got : new Response(multipart("b1", JPEG, got.map(bytes)), { headers: { "content-type": 'multipart/related; boundary="b1"' } }));
    }, reject);
  });
  const limits = [];
  const frames = frameService({ url: "https://x.example/dicomWeb", retryMs: [1, 1], onLimit: () => limits.push(1), ...options });
  const live = () => new AbortController().signal;
  return { asked, limits, frames, one: (k, signal = live(), sop = "3") => frames("1", "2", sop, [k], signal) };
}

test("the parts of an answer: with and without their length, also with what looks like a line's end in them", () => {
  const type = "multipart/related; boundary=b1";
  const parts = partsOf(bytes("--b1\r\nContent-Type: image/jpeg\r\nContent-Length: 5\r\n\r\na\r\n-b\r\n--b1\r\nContent-Type: x\r\n\r\n\r\n--c\r\n--b1--"), type);
  assert.deepEqual(parts.map((part) => [part.type, text(part.bytes)]), [["image/jpeg", "a\r\n-b"], ["x", "\r\n--c"]]);
  assert.equal(partsOf(multipart("b1", JPEG, [Uint8Array.from({ length: 256 }, (_, i) => i)]), type)[0].bytes[200], 200);
  assert.throws(() => partsOf(bytes("--b1\r\nContent-Type: x\r\n\r\nthe fi"), type), /cut short/);
  assert.throws(() => partsOf(bytes("none"), type), /can't be read/);
  assert.throws(() => partsOf(bytes("--b1--"), "text/plain"), /can't be read/);
});

test("tiles that are asked for together come in one request, ten at most, each to who asked for it", async () => {
  const { asked, one } = service();
  const answers = await Promise.all([7, 3, 3, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((k) => one(k)));
  assert.deepEqual(answers.map(({ frames }) => text(frames[0])), [8, 4, 4, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((n) => `frame ${n}`));
  assert.equal(answers[0].transferSyntax, JPEG);
  assert.deepEqual(asked.map(({ numbers }) => numbers), [[4, 8, 12, 13, 14, 15, 16, 17, 18], [19, 20]]);
  assert.equal(asked[0].url, "https://x.example/dicomWeb/studies/1/series/2/instances/3/frames/4,8,12,13,14,15,16,17,18");
  // What a page may send without asking the server first.
  assert.match(asked[0].headers.Accept, /^[\w/;=*.\- ]{1,128}$/);
});

test("different levels are different requests", async () => {
  const { asked, one } = service();
  await Promise.all([one(1), one(1, undefined, "4")]);
  assert.equal(asked.length, 2);
});

test("a request ends when nobody waits for any of its tiles, and not before", async () => {
  const { asked, one } = service(() => undefined);
  const [a, b, c] = Array.from({ length: 3 }, () => new AbortController());
  const all = [one(1, a.signal), one(2, b.signal), one(3, c.signal)];
  c.abort(new Error("gone"));
  await assert.rejects(all[2], /gone/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(asked.map(({ numbers }) => numbers), [[2, 3]]);
  a.abort(new Error("gone"));
  await assert.rejects(all[0], /gone/);
  assert.equal(asked[0].signal.aborted, false);
  b.abort(new Error("gone"));
  await assert.rejects(all[1], /gone/);
  assert.equal(asked[0].signal.aborted, true);
});

test("nothing of a tile stays with its signal, which may be the study's own", async () => {
  const { one } = service();
  const { signal } = new AbortController();
  let held = 0;
  const { addEventListener, removeEventListener } = signal;
  signal.addEventListener = function (...given) { held += 1; return addEventListener.apply(this, given); };
  signal.removeEventListener = function (...given) { held -= 1; return removeEventListener.apply(this, given); };
  await Promise.all([one(1, signal), one(2, signal)]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(held, 0);
});

test("the day's limit: said once, asked no more", async () => {
  const { asked, limits, one } = service(() => new Response("no", { status: 429 }));
  await assert.rejects(Promise.all([one(1), one(2, undefined, "4")]), /429/);
  await assert.rejects(one(3), /429/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(asked.length <= 2, "it isn't tried again");
  assert.equal(limits.length, 1);
});

test("a failure that passes is tried again; a service that a page can't reach is asked no more, but one that has answered is", async () => {
  const lost = () => { throw new TypeError("Failed to fetch"); };
  const passing = service((numbers, n) => (n === 1 ? lost() : [`frame ${numbers[0]}`]));
  assert.equal(text((await passing.one(1)).frames[0]), "frame 2");
  const never = service(lost);
  await assert.rejects(never.one(1), /fetch/);
  const { length } = never.asked;
  await assert.rejects(never.one(1), /fetch/);
  assert.equal(never.asked.length, length);
  const later = service((numbers, n) => (n > 1 && n < 5 ? lost() : [`frame ${numbers[0]}`]));
  await later.one(1);
  await assert.rejects(later.one(1), /fetch/);
  assert.equal(text((await later.one(5)).frames[0]), "frame 6");
});

test("fewer frames than were asked for are an error", async () => {
  await assert.rejects(Promise.all([1, 2].map((k) => service(() => ["one"]).one(k)).concat(service(() => []).one(1))), /0 of 1 frames came/);
});
