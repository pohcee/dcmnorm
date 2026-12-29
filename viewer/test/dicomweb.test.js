// The DICOMweb source without its panel (src/sources/dicomweb/api.js, access.js), over a server in this process (dicomweb-server.mjs), and the studies in files
// of a bucket (src/sources/google/bucket-studies.js).
const test = require("node:test");
const assert = require("node:assert/strict");

let Api, Files, Kit, Answers, Server, Bucket, Archive, Fixtures, AccessModule;
const { fetch: realFetch } = globalThis;
const TEXT = { notFound: "no such study", missing: "no such file", failed: "no answer", list: "incomplete", denied: "not allowed" };
const ROOT = "https://pacs.example/dicom-web";

test.before(async () => {
  Api = await import("../src/sources/dicomweb/api.js");
  AccessModule = await import("../src/sources/access.js");
  Files = await import("../src/sources/file-study.js");
  Bucket = await import("../src/sources/google/bucket-studies.js");
  Kit = await import("../src/testing/synthetic.js");
  Answers = await import("../src/testing/answers.js");
  Server = await import("./dicomweb-server.mjs");
  Archive = await import("./idc-archive.mjs");
  Fixtures = await import("./fixtures.mjs");
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
});
const until = async (is, what) => {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 2))) if (await is()) return;
  assert.fail(`never: ${what}`);
};

function serve(server) {
  globalThis.fetch = async (url, { signal, headers = {} } = {}) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (signal) signal.throwIfAborted();
    const { status, type, body } = server.answer(url, Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])));
    return new Response(body, { status, headers: type ? { "content-type": type } : {} });
  };
}
const serverAt = (auth = null) => {
  const access = new AccessModule.Access(auth, [new URL(ROOT).origin]);
  return { url: ROOT, name: "pacs", access, request: access.request, retryMs: [1] };
};
async function opened(server, study, options = {}) {
  const states = [];
  const storage = Files.fileStudies({
    archive: { find: (uid, signal) => Api.studyOf(server, uid, { signal }), whole: (file, signal) => Api.readObject(server, file, signal) },
    text: TEXT, onState: (state) => states.push(state), ...options,
  });
  const handle = await storage.open(study);
  return { storage, handle, states };
}
const isAll = (handle) => until(async () => {
  const { listing, instances } = await handle.snapshot();
  return listing === "complete" && instances.every(({ bytes }) => bytes === "complete");
}, "all of the study");
async function filesOf(handle, study) {
  for (const object of study.objects) {
    const { kind, file } = await handle.readable(object.sop);
    assert.equal(kind, "file");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array(object.bytes));
  }
}

test("a study's headers come from the server's list, and its files as they are, in a multipart answer or a plain one", async () => {
  const study = Kit.syntheticStudy(1);
  for (const onePart of [false, true]) {
    const service = Server.dicomwebServer([study], { onePart });
    serve(service);
    const { handle } = await opened(serverAt(), study.studyUid);
    assert.equal(handle.onDemand, undefined);
    await isAll(handle);
    const headers = new Map();
    for await (const { sop, dicom } of handle.headers(study.objects.map((o) => o.sop))) headers.set(sop, dicom);
    for (const object of study.objects) assert.equal(Answers.headerFault(object, headers.get(object.sop)), null);
    await filesOf(handle, study);
    const { instances } = await handle.snapshot();
    assert.deepEqual(instances.map(({ size }) => size).sort(), study.objects.map((o) => o.bytes.length).sort());
    assert.ok(service.tokens.every((token) => token === null));
    handle.close();
  }
});

test("a header that the server cut a long sequence out of is left to the file", async () => {
  const study = Kit.syntheticStudy(1);
  const cut = (dicom) => ({ ...dicom, "52009229": { vr: "SQ", Value: [{}] } });
  serve(Server.dicomwebServer([study], { changed: cut }));
  const { handle } = await opened(serverAt(), study.studyUid);
  await isAll(handle);
  assert.ok((await handle.snapshot()).instances.every(({ header }) => header === "none"));
  handle.close();
});

test("a study that isn't there, and one that may not be read", async () => {
  const study = Kit.syntheticStudy(1);
  serve(Server.dicomwebServer([study]));
  await assert.rejects(opened(serverAt(), "1.2.3"), { code: "DV_STUDY_NOT_FOUND" });
  globalThis.fetch = async () => new Response("no", { status: 403 });
  await assert.rejects(opened(serverAt(), study.studyUid), { code: "DV_STORAGE_FAILED", message: "not allowed (HTTP 403)" });
});

test("a series that turns out large is held back once it is listed, and loaded when the reader wants it", async () => {
  const study = Kit.syntheticStudy(1);
  const [{ series }] = study.objects;
  const others = study.objects.filter((o) => o.series !== series);
  assert.ok(others.length, "the kit's study has two series");
  const large = (dicom) => (dicom["0020000E"].Value[0] === series ? { ...dicom, "00280008": { vr: "IS", Value: [1e6] } } : dicom);
  serve(Server.dicomwebServer([study], { changed: large }));
  const { handle, storage, states } = await opened(serverAt(), study.studyUid, { limits: { image: 1e8 } });
  await until(() => states.at(-1).held.length === 1, "one held");
  await isAll(handle);
  assert.equal((await handle.snapshot()).instances.length, others.length);
  storage.load(series);
  await until(async () => (await handle.snapshot()).instances.length === study.objects.length, "the held one listed");
  await isAll(handle);
  assert.equal(states.at(-1).held.length, 0);
  handle.close();
});

test("a study with nothing but large series is listed all the same", async () => {
  const study = Kit.syntheticStudy(1);
  serve(Server.dicomwebServer([study]));
  const { handle } = await opened(serverAt(), study.studyUid, { limits: { image: 1 } });
  await isAll(handle);
  assert.equal((await handle.snapshot()).instances.length, study.objects.length);
  handle.close();
});

test("a search asks for names by their beginning, and for a page at a time", async () => {
  const studies = Array.from({ length: 30 }, (_, i) => Kit.syntheticStudy(i + 1));
  const service = Server.dicomwebServer(studies);
  serve(service);
  const server = serverAt();
  const first = await Api.findStudies(server, {});
  assert.deepEqual([first.studies.length, first.more], [Api.PAGE, true]);
  const rest = await Api.findStudies(server, {}, { offset: Api.PAGE });
  assert.deepEqual([rest.studies.length, rest.more], [30 - Api.PAGE, false]);
  assert.deepEqual(await Api.findStudies(server, { name: "nobody at all" }), { studies: [], more: false });
  await Api.findStudies(server, { name: "A", patient: "7", from: "20260101" });
  const query = new URL(service.asked.at(-1), ROOT).searchParams;
  assert.deepEqual(["PatientName", "fuzzymatching", "PatientID", "StudyDate"].map((name) => query.get(name)), ["A*", "true", "7", "20260101-"]);
});

test("the sign-in goes with each request; refused at once by many, it is renewed once", async () => {
  const study = Kit.syntheticStudy(1);
  const service = Server.dicomwebServer([study], { token: "two" });
  serve(service);
  let token = "one";
  let renewed = 0;
  const auth = {
    async headers({ renew }) {
      if (renew) {
        renewed += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        token = "two";
      }
      return { Authorization: `Bearer ${token}` };
    },
  };
  const { handle } = await opened(serverAt(auth), study.studyUid);
  await isAll(handle);
  service.token = "three";
  token = "two";
  assert.equal(renewed, 1);
  handle.close();
});

test("requests wait while the reader has to sign in, and go on after it; nothing is sent to another server", async () => {
  const study = Kit.syntheticStudy(1);
  const service = Server.dicomwebServer([study], { token: "one" });
  serve(service);
  let token = null;
  const auth = {
    headers: async () => {
      if (!token) throw AccessModule.signInNeeded();
      return { Authorization: `Bearer ${token}` };
    },
    signIn: async () => (token = "one"),
  };
  const server = serverAt(auth);
  const opening = opened(server, study.studyUid);
  await until(() => server.access.isNeeded, "the reader is asked");
  assert.equal(service.asked.length, 0);
  await server.access.signIn();
  const { handle } = await opening;
  await isAll(handle);
  assert.equal(server.access.isNeeded, false);
  handle.close();

  let sent;
  globalThis.fetch = async (url, options) => {
    sent = options.headers;
    return new Response("{}");
  };
  await server.request("https://elsewhere.example/x", { headers: {}, read: (response) => response.text() });
  assert.deepEqual(sent, {});
  // A wait ends with its request.
  token = null;
  const stop = new AbortController();
  const asked = server.request(`${ROOT}/studies`, { signal: stop.signal, headers: {}, read: (response) => response.text() });
  await until(() => server.access.isNeeded, "asked again");
  stop.abort(new Error("enough"));
  await assert.rejects(asked, /enough/);
});

test("the first part of an answer: with its length or without, and one that was cut short", async () => {
  const text = (blob) => blob.text();
  const type = 'multipart/related; boundary=b1; type="application/dicom"';
  assert.equal(await text(await Api.firstPart(new Blob(["--b1\r\nContent-Type: x\r\n\r\nthe file\r\n--b1--"]), type)), "the file");
  assert.equal(await text(await Api.firstPart(new Blob(["\r\n--b1\r\nContent-Length: 8\r\n\r\nthe file\r\n--b1--\r\n"]), type)), "the file");
  await assert.rejects(Api.firstPart(new Blob(["--b1\r\nContent-Type: x\r\n\r\nthe fi"]), type), /cut short/);
  await assert.rejects(Api.firstPart(new Blob(["none"]), type), /can't be read/);
});

test("files of a bucket: their studies, without what is no DICOM file, and nothing of them is read twice", async () => {
  const wasm = await Fixtures.loadWasm();
  const studies = [Kit.syntheticStudy(1, { rows: 256, cols: 256 }), Kit.syntheticStudy(2)];
  const objects = studies.flatMap((study) => study.objects);
  const bytes = new Map(objects.map((o, i) => [`f/${i}.dcm`, new Uint8Array(o.bytes)]));
  bytes.set("f/notes.txt", new TextEncoder().encode("x".repeat(500)));
  const read = [];
  const ask = async (url, { headers }) => {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop());
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range) || [null, 0, bytes.get(name).length - 1];
    read.push([name, Number(from), Number(to)]);
    return new Blob([bytes.get(name).slice(Number(from), Number(to) + 1)]);
  };
  const files = [...bytes].map(([name, own]) => ({ bucket: "b", name, size: own.length, content: name }));
  const found = await Bucket.studiesIn(files, { wasm, ask });
  assert.equal(found.other, 1);
  assert.deepEqual(found.studies.map((s) => s.study).sort(), studies.map((s) => s.studyUid).sort());
  const own = found.studies.find((s) => s.study === studies[0].studyUid);
  assert.equal(own.images, studies[0].objects.length);
  const Buckets = await import("../src/sources/buckets.js");
  const storage = Files.fileStudies({
    archive: { find: async () => ({ summary: {}, series: own.series }), read: (file, from, to, signal) => Buckets.readFile(file, from, to, { signal, ask }), head: () => assert.fail("read again") },
    text: TEXT,
  });
  const handle = await storage.open(studies[0].studyUid);
  await isAll(handle);
  await filesOf(handle, studies[0]);
  for (const [name, all] of Map.groupBy(read, ([one]) => one)) {
    all.sort((a, b) => a[1] - b[1]).reduce((at, [, from, to]) => (assert.equal(from, at, name), to + 1), 0);
  }
  handle.close();
});
