// The Imaging Data Commons on the viewer's page: how a study is named (app/idc/address.js), and what is asked of the services (requests.js, api.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const STUDY = "1.3.6.1.4.1.14519.5.2.1.1706.8374.236873739498348711812275461644";
const SERIES = "1.3.6.1.4.1.14519.5.2.1.1706.8374.313263049679555658936548578608";
let A, W, Api, Words;
const { fetch: realFetch } = globalThis;

test.before(async () => {
  A = await import("../app/idc/address.js");
  W = await import("../app/idc/requests.js");
  Api = await import("../app/idc/api.js");
  Words = await import("../app/idc/words.js");
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// Answers one after the other: a Response, or an error to throw; the last one stays. -> the requests
function answers(...list) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, ...init });
    const next = list.length > 1 ? list.shift() : list[0];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(init) : next.clone();
  };
  return requests;
}
const file = () => new Response(new Blob([new Uint8Array(128), "DICM", "rest"]));

test("the page's address names a study, and a series of it", () => {
  const of = (text) => A.askedOf(new URLSearchParams(text));
  assert.deepEqual(of(`idc=${STUDY}`), { study: STUDY, series: null });
  assert.deepEqual(of(`idc=${STUDY}&series=${SERIES}`), { study: STUDY, series: SERIES });
  assert.deepEqual(of(`idc=${STUDY}&series=x`), { study: STUDY, series: null });
  for (const wrong of ["", "idc=", "idc=hello", "idc=1", "idc=1.2.", "idc=1.2/../3", `idc=${"1.2".repeat(30)}`]) assert.equal(of(wrong), null, wrong);
});

test("what may be pasted: a UID, or a link to the study in a viewer or a service", () => {
  const both = { study: STUDY, series: SERIES };
  const one = { study: STUDY, series: null };
  for (const [text, want] of [
    [`  ${STUDY}\n`, one],
    [`https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=${STUDY}`, one],
    [`https://viewer.imaging.datacommons.cancer.gov/v3/viewer/?StudyInstanceUIDs=${STUDY}&SeriesInstanceUIDs=${SERIES},1.2.3`, both],
    [`https://viewer.imaging.datacommons.cancer.gov/viewer/${STUDY}?SeriesInstanceUID=${SERIES}`, both],
    [`https://viewer.imaging.datacommons.cancer.gov/slim/studies/${STUDY}/series/${SERIES}`, both],
    [`https://example.org/viewer/?idc=${STUDY}&series=${SERIES}`, both],
  ]) assert.deepEqual(A.pastedStudy(text), want, text);
  for (const wrong of ["", "hello", "https://example.org/", "https://example.org/?StudyInstanceUIDs=x", "https://example.org/studies/"]) assert.equal(A.pastedStudy(wrong), null, wrong);
});

test("an object is asked for as it is stored, without a trace of the page", async () => {
  const requests = answers(file());
  const blob = await W.dicomWeb("https://x.test/dicomWeb").object("1.2", "1.3", "1.4");
  assert.equal(blob.size, 136);
  const [{ url, headers, credentials, referrerPolicy }] = requests;
  assert.equal(url, "https://x.test/dicomWeb/studies/1.2/series/1.3/instances/1.4");
  assert.deepEqual({ headers, credentials, referrerPolicy }, { headers: { Accept: "application/dicom; transfer-syntax=*" }, credentials: "omit", referrerPolicy: "no-referrer" });
});

test("204 is an empty list, and a study that isn't there is null", async () => {
  answers(new Response(null, { status: 204 }));
  const service = W.dicomWeb("https://x.test");
  assert.deepEqual(await service.series("1.2"), []);
  assert.equal(await service.study("1.2"), null);
});

test("what passes is tried again, what doesn't is told at once by its kind", async () => {
  const service = W.dicomWeb("https://x.test", { retryMs: [1, 1] });
  const status = (n) => new Response("no", { status: n });
  let requests = answers(status(503), new TypeError("network"), file());
  await service.object("1.2", "1.3", "1.4");
  assert.equal(requests.length, 3);
  for (const [answer, kind, times] of [
    [status(500), "failed", 3],
    [new TypeError("network"), "failed", 3],
    [new Response("<html>an error page</html>"), "failed", 3],
    [status(404), "missing", 1],
    [status(400), "missing", 1],
    [status(429), "refused", 1],
    [status(403), "refused", 1],
  ]) {
    requests = answers(answer);
    await assert.rejects(service.object("1.2", "1.3", "1.4"), (error) => error instanceof W.ServiceError && error.kind === kind, kind);
    assert.equal(requests.length, times, `${answer.status || answer.message}: requests`);
  }
});

test("an abort ends the request, and the pause before the next one", async () => {
  const reason = new Error("no longer wanted");
  for (const answer of [(init) => new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), new Response("no", { status: 500 })]) {
    const requests = answers(answer);
    const stop = new AbortController();
    const asked = W.dicomWeb("https://x.test", { retryMs: [60000] }).series("1.2", stop.signal);
    setTimeout(() => stop.abort(reason), 5);
    await assert.rejects(asked, reason);
    assert.equal(requests.length, 1);
  }
});

test("the API says where the study is from and how large its objects are; the UID goes as a parameter", async () => {
  const row = { SeriesInstanceUID: "1.3", collection_id: "c", license_short_name: "CC BY 4.0", source_DOI: "10.7937/x", instanceCount: 4, series_size_MB: 2 };
  const requests = answers(Response.json({ rows: [row, { ...row, SeriesInstanceUID: "1.4", source_DOI: "javascript:x", instanceCount: 0 }] }));
  const about = await Api.aboutStudy("https://api.test/v3", "1.2");
  assert.deepEqual(about, { collections: ["c"], licenses: ["CC BY 4.0"], dois: ["10.7937/x"], objectBytes: new Map([["1.3", 500000]]) });
  const { sql, params } = JSON.parse(requests[0].body);
  assert.deepEqual(params, ["1.2"]);
  assert.ok(!sql.includes("1.2"));
  answers(Response.json({ error: "x" }));
  await assert.rejects(Api.aboutStudy("https://api.test/v3", "1.2"));
});

test("every language has every text", () => {
  const shape = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v && typeof v === "object" ? shape(v) : typeof v]));
  const en = Words.words("en");
  for (const language of ["es", "fr", "pt-BR"]) {
    assert.deepEqual(shape(Words.words(language)), shape(en), language);
    assert.notEqual(Words.words(language).offer, en.offer, language);
  }
  assert.equal(Words.words("xx").offer, en.offer);
});
