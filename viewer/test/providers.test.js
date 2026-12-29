// The read seam (spec section 5.1): StudyFileProvider (src/core/providers/) and toSyncSource
// (src/core/providers/worker-readable.js), which turns a WorkerReadable into dcmnorm's {size, read(offset, length)}.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const P = path.join(__dirname, "../src/core/providers");
let providers;
let WR;

test.before(async () => {
  providers = await import(path.join(P, "index.js"));
  WR = await import(path.join(P, "worker-readable.js"));
});

const bytes = (text) => new TextEncoder().encode(text);

function picked(relPath, content, lastModified = 1700000000000) {
  const file = new File([bytes(content)], relPath.split("/").pop(), { lastModified });
  Object.defineProperty(file, "webkitRelativePath", { value: relPath });
  return file;
}

async function all(iterable) {
  const out = [];
  for await (const entry of iterable) out.push(entry);
  return out;
}

test("FileListProvider lists picked files with paths", async () => {
  const files = [picked("study/a.dcm", "AAAA"), picked("study/sub/b.dcm", "BBBBBB", 1700000001000)];
  const provider = new providers.FileListProvider(files);
  assert.equal(provider.kind, "files");
  const entries = await all(provider.list());
  assert.deepEqual(
    entries.map(({ path: p, size, lastModified }) => ({ path: p, size, lastModified })),
    [
      { path: "study/a.dcm", size: 4, lastModified: 1700000000000 },
      { path: "study/sub/b.dcm", size: 6, lastModified: 1700000001000 },
    ]
  );
  assert.equal(new Set(entries.map((e) => e.id)).size, 2, "ids are unique");
  for (const [i, entry] of entries.entries()) {
    assert.equal(typeof entry.id, "string");
    const readable = await provider.readable(entry.id);
    assert.equal(readable.kind, "file");
    assert.equal(readable.file, files[i]);
  }
  // A dropped folder's paths (a File's webkitRelativePath cannot be set) win over the names.
  const dropped = new providers.FileListProvider([new File([bytes("x")], "c.dcm")], { paths: ["drop/c.dcm"] });
  assert.deepEqual((await all(dropped.list())).map((e) => e.path), ["drop/c.dcm"]);
});

test("FileListProvider: list honours an aborted signal", async () => {
  const provider = new providers.FileListProvider([picked("a/1.dcm", "1"), picked("a/2.dcm", "2")]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(all(provider.list(controller.signal)), { name: "AbortError" });
});

test("toSyncSource(bytes) reads ranges", () => {
  const source = WR.toSyncSource({ kind: "bytes", bytes: bytes("0123456789") });
  assert.equal(source.size, 10);
  assert.deepEqual([...source.read(2, 3)], [...bytes("234")]);
  assert.deepEqual([...source.read(8, 5)], [...bytes("89")], "a read past the end is cut short");
  assert.equal(source.read(10, 4).length, 0);
  assert.equal(source.read(3, 0).length, 0);
});

test("toSyncSource refuses an unknown kind, and an opfs readable that was not opened", () => {
  assert.throws(() => WR.toSyncSource({ kind: "nope" }), /unknown WorkerReadable kind/);
  assert.throws(() => WR.toSyncSource({ kind: "opfs", handle: {} }), /openReadable/);
});

// Chromium before 121 has createSyncAccessHandle but not its options: {mode: "read-only"} throws a TypeError. Pre-121
// Chromium can't be had in CI, so this is the only check of that mapping.
test("openReadable maps TypeError from createSyncAccessHandle to LOCAL_OPFS_UNSUPPORTED", async () => {
  const handle = {
    kind: "file",
    createSyncAccessHandle: async () => {
      throw new TypeError("Failed to execute 'createSyncAccessHandle': mode is not supported");
    },
  };
  await assert.rejects(WR.openReadable({ kind: "opfs", handle }), (e) => {
    assert.equal(e.code, "LOCAL_OPFS_UNSUPPORTED");
    assert.equal(e.message, "OPFS read-only access needs Chromium 121 or later");
    return true;
  });
  // Any other failure (the file is gone, another tab holds a writer) is the storage's, with its cause.
  const busy = { kind: "file", createSyncAccessHandle: async () => { throw Object.assign(new Error("locked"), { name: "NoModificationAllowedError" }); } };
  await assert.rejects(WR.openReadable({ kind: "opfs", handle: busy }), (e) => e.code === "DV_STORAGE_FAILED" && e.cause.name === "NoModificationAllowedError" && /locked/.test(e.message));
});

test("readRange (page side) reads a range of every kind", async () => {
  assert.deepEqual([...(await WR.readRange({ kind: "bytes", bytes: bytes("abcdef") }, 1, 3))], [...bytes("bcd")]);
  assert.deepEqual([...(await WR.readRange({ kind: "file", file: new File([bytes("abcdef")], "f") }, 2, 2))], [...bytes("cd")]);
  const handle = { kind: "file", getFile: async () => new File([bytes("abcdef")], "f") };
  assert.deepEqual([...(await WR.readRange({ kind: "opfs", handle }, 4, 9))], [...bytes("ef")]);
});

test("zip provider lists entries", async () => {
  const I = await import("./browser/import-engine-fixtures.mjs");
  const entries = [
    { path: "DICOM/I1", bytes: bytes("first entry") },
    { path: "DICOM/I2", bytes: bytes("second") },
    { path: "__MACOSX/._I1", bytes: bytes("os junk") },
  ];
  const zip = I.zipBytes(entries, new Set(entries.map((e) => e.path)));
  const provider = new providers.ZipProvider(new File([zip], "disc.zip"));
  assert.equal(provider.kind, "zip");
  const listed = await all(provider.list());
  assert.deepEqual(listed.map((e) => [e.path, e.size]), [["DICOM/I1", 11], ["DICOM/I2", 6]], "OS files are skipped");
  const readable = await provider.readable(listed[1].id);
  assert.deepEqual([...WR.toSyncSource(await WR.toBytesReadable(readable)).read(0, 6)], [...bytes("second")]);
  assert.deepEqual(provider.notes.skipped, { os: 1 });
});

test("providerFor picks the provider for what was opened", () => {
  const dir = { kind: "directory", name: "d", entries: async function* () {} };
  assert.equal(providers.providerFor(dir).kind, "directory");
  assert.equal(providers.providerFor(dir).directoryHandle, dir);
  assert.equal(providers.providerFor([new File([], "x.zip")]).kind, "zip");
  assert.equal(providers.providerFor([new File([], "a.dcm"), new File([], "b.dcm")]).kind, "files");
  const own = { kind: "host", list: async function* () {}, readable: () => ({ kind: "bytes", bytes: new Uint8Array(0) }) };
  assert.equal(providers.providerFor(own), own, "a provider is taken as it is");
});

test("a file that the browser can't read any more is the storage's failure, not the image's", async () => {
  const WR = await import("../src/core/providers/worker-readable.js");
  const before = globalThis.FileReaderSync;
  globalThis.FileReaderSync = class {
    readAsArrayBuffer() {
      throw new DOMException("The requested file could not be read", "NotReadableError");
    }
  };
  try {
    const readable = { kind: "file", file: new Blob(["abcdef"]) };
    for (const read of [() => WR.readAll(readable), () => WR.toSyncSource(readable).read(0, 4)]) {
      assert.throws(read, (error) => error.code === "DV_STORAGE_FAILED" && error.cause.name === "NotReadableError");
    }
  } finally {
    globalThis.FileReaderSync = before;
  }
});

test("a file of which the browser has no room to make a slice is read as a whole, once", async () => {
  const WR = await import("../src/core/providers/worker-readable.js");
  const before = globalThis.FileReaderSync;
  const file = new Blob(["abcdef"]);
  let wholes = 0;
  globalThis.FileReaderSync = class {
    readAsArrayBuffer(blob) {
      if (blob !== file) throw new DOMException("The requested file could not be read", "NotReadableError");
      wholes += 1;
      return new TextEncoder().encode("abcdef").buffer;
    }
  };
  try {
    const source = WR.toSyncSource({ kind: "file", file });
    const text = (offset, length) => new TextDecoder().decode(source.read(offset, length));
    assert.deepEqual([text(0, 4), text(2, 3), text(5, 9)], ["abcd", "cde", "f"]);
    assert.equal(wholes, 1);
  } finally {
    globalThis.FileReaderSync = before;
  }
});
