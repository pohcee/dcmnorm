// Studies opened from a store of prepared assets (docs/viewer-host-contract.md 5; src/core/storage/prepared.js): nothing is
// decoded, what comes is byte for byte what the files give, and an asset that isn't of what is there now is never used.
// Run: cd viewer && node --test test/prepared-assets.test.js
const test = require("node:test");
const assert = require("node:assert/strict");

const HTJ2K = "1.2.840.10008.1.2.4.201";
const J2K = "1.2.840.10008.1.2.4.90";

let K, F, VC;
const open = new Set();

test.before(async () => {
  K = await import("./storage-kit.mjs");
  F = K.F;
  VC = (await import("../src/core/viewer-core/index.js")).default;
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

// The worker jobs by op, over every source opened with `env`.
function counted() {
  const ops = {};
  const decoding = () => ["header", "frame", "render", "volumePlan", "volumeFinish", "wsiLayout"].reduce((n, op) => n + (ops[op] || 0), 0);
  const createWorker = () => {
    const worker = K.inProcessWorker()();
    return {
      postMessage(msg, transfer) {
        ops[msg.op] = (ops[msg.op] || 0) + 1;
        worker.postMessage(msg, transfer);
      },
      addEventListener: (...args) => worker.addEventListener(...args),
      terminate: () => worker.terminate(),
    };
  };
  return { ops, decoding, createWorker };
}

// Everything that a reader can be shown of a study -> {name: response}. `pictures`: the SOPs of the
// series list's; `volumes`: the series that make one, where that is known (asking one that doesn't reads its headers).
async function everything(source, studyUid, pictures, { volumes = null } = {}) {
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  const metadata = await K.metadata(source, studyUid);
  const out = { metadata };
  for (const series of metadata.series) {
    const of = { studyInstanceUID: studyUid, seriesInstanceUID: series.SeriesInstanceUID };
    const images = series.instances.filter((m) => VC.isRenderableImageInstance({ metadata: m }));
    for (const m of images) {
      const one = { ...of, sopInstanceUID: m.SOPInstanceUID };
      if (pictures.has(m.SOPInstanceUID)) out[`thumb ${m.SOPInstanceUID}`] = await source.wsRequest("studies.render", { ...one, frameIndex: 0, viewportWidth: 220, viewportHeight: 120, format: "jpeg" });
      for (let k = 0; k < (Number(m.NumberOfFrames) || 1); k += 1) out[`image ${m.SOPInstanceUID} ${k}`] = await source.wsRequest("studies.imageTexture", { ...one, frameIndex: k });
      out[`stack ${m.SOPInstanceUID}`] = await source.wsRequest("studies.imageStackTexture", one);
      out[`histogram ${m.SOPInstanceUID}`] = await source.wsRequest("studies.histogram", { ...one, frameIndex: 0 });
    }
    const sameSize = new Set(images.map((m) => `${m.Rows}x${m.Columns}`)).size === 1;
    if (images.length > 1 && sameSize) out[`stack of ${of.seriesInstanceUID}`] = await source.wsRequest("studies.imageStackTexture", { ...of, sopInstanceUIDs: images.map((m) => m.SOPInstanceUID) });
    if (volumes && !volumes.has(of.seriesInstanceUID)) continue;
    const volume = source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
    const built = await volume.catch((error) => assert.equal(error.code, "VOLUME_UNSUPPORTED"));
    if (built) out[`volume ${of.seriesInstanceUID}`] = built;
  }
  return out;
}

const PLACES = new Set(["renderMs", "volumeBuildMs", "fromCache", "generatedAt"]);
const told = (response) => JSON.parse(JSON.stringify({ ...response, dataBytes: undefined }, (key, value) => (PLACES.has(key) ? undefined : value)));

function assertSame(prepared, source) {
  assert.deepEqual(Object.keys(prepared), Object.keys(source));
  for (const [name, response] of Object.entries(source)) {
    const other = prepared[name];
    if (response.dataBytes) F.assertBytesEqual(other.dataBytes, response.dataBytes, name);
    assert.deepEqual(told(other), told(response), name);
  }
}

// Grey stacks, signed and not, per-frame rescale, colour, a tilted volume.
function studies() {
  const ct = F.makeLocalFixtures(K.wasm).filter((f) => f.study === F.STUDY_A1 && f.bytes);
  const shape = { frames: 10, rows: 24, cols: 20, ts: HTJ2K };
  return {
    "a grey stack": F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, J2K)),
    "a multi-frame object with a rescale for each frame": [F.enhancedVolume(K.wasm, { ...shape, slopes: [1, 2] }).bytes],
    "a window for each frame": [F.perFrameWindows(K.wasm, { frames: 5, rows: 8, cols: 16, ts: HTJ2K }).bytes],
    "signed and unsigned layers": F.mixedSlopeStack(K.wasm, { signed: [false, true] }).map((f) => K.wasm.transcode(f.bytes || f, HTJ2K)),
    "a tilted volume": [F.enhancedVolume(K.wasm, { ...shape, tilt: 20 }).bytes],
    "a volume that is downsampled": [F.enhancedVolume(K.wasm, { frames: 3, rows: 8, cols: 2100, ts: HTJ2K }).bytes],
    colour: [F.colourClip(K.wasm, { frames: 3, rows: 32, cols: 40, ts: HTJ2K }).bytes],
    "images of several series": ct.filter((f) => /\.[123]\.\d+$/.test(f.sop)).slice(0, 4).map((f) => K.wasm.transcode(f.bytes, HTJ2K)),
  };
}

test("a study with everything prepared: no decode call, no file read, and byte for byte what the files give", async () => {
  for (const [name, files] of Object.entries(studies())) {
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid } = stored;
    const assets = await K.preparedOf(stored);
    const pictures = new Set(assets.filter((a) => a.key.kind === "thumb").map((a) => a.key.params));
    const expected = await everything(openSource(storage, studyUid), studyUid, pictures);
    study.calls = { ...study.calls, readable: 0, headers: 0 };
    study.prepared.add(...assets);
    const worker = counted();
    const source = openSource(storage, studyUid, { createWorker: worker.createWorker });
    const volumes = new Set(Object.keys(expected).filter((k) => k.startsWith("volume ")).map((k) => k.slice(7)));
    const got = await everything(source, studyUid, pictures, { volumes });
    assertSame(got, expected);
    assert.equal(worker.decoding(), 0, `${name}: ${JSON.stringify(worker.ops)}`);
    assert.equal(study.calls.readable, 0, `${name}: no file was asked for`);
    assert.equal(study.calls.headers, 0, `${name}: no header was asked for`);
    assert.equal(source.studyState(studyUid).done, true, name);
    assert.equal(source.preparedStats.refused, 0, name);
  }
});

// The pictures and volumes of a stored study, opened without any asset.
async function expectedOf({ storage, study, studyUid }, assets) {
  const held = new Map(study.prepared.assets);
  study.prepared.assets.clear();
  const pictures = new Set(assets.filter((a) => a.key.kind === "thumb").map((a) => a.key.params));
  const source = openSource(storage, studyUid);
  const expected = await everything(source, studyUid, pictures);
  source.close();
  for (const [name, asset] of held) study.prepared.assets.set(name, asset);
  return { expected, pictures };
}

const copyOf = (asset) => ({ ...structuredClone(asset), bytes: asset.bytes.slice(0) });
const compressedStack = (more = {}) => F.gridStack(K.wasm, more).map((f) => K.wasm.transcode(f.bytes, HTJ2K));
const tilted = () => [F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, tilt: 20 }).bytes];

test("an asset that doesn't fit is as if it weren't there, whatever the store gives", async () => {
  const wrong = {
    "another format": (a) => ({ ...a, format: `${a.key.kind}/99` }),
    "another content": (a) => ({ ...a, from: a.from.map((f, i) => (i ? f : { ...f, content: "older" })) }),
    "another instance": (a) => ({ ...a, from: a.from.map((f, i) => (i ? f : { ...f, sop: `${f.sop}.9` })) }),
    "one instance more": (a) => ({ ...a, from: [...a.from, { sop: "1.2.3", content: "c0", headerContent: "h0" }] }),
    "one instance named twice": (a) => ({ ...a, from: [...a.from, a.from[0]] }),
    "nothing said of what it is made of": (a) => ({ ...a, from: undefined }),
    "cut short": (a) => ({ ...a, bytes: a.bytes.slice(0, a.bytes.byteLength - 8) }),
    "too long": (a) => ({ ...a, bytes: new Uint8Array(a.bytes.byteLength + 8).buffer }),
    "nothing in it": (a) => ({ ...a, bytes: new ArrayBuffer(0) }),
    "a meta that is none": (a) => ({ ...a, meta: {} }),
  };
  for (const files of [compressedStack(), tilted()]) {
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid } = stored;
    const assets = await K.preparedOf(stored);
    const { expected, pictures } = await expectedOf(stored, assets);
    study.prepared.careless = true;
    for (const [name, spoil] of Object.entries(wrong)) {
      study.prepared.assets.clear();
      study.prepared.add(...assets.map((a) => spoil(copyOf(a))));
      const source = openSource(storage, studyUid);
      assertSame(await everything(source, studyUid, pictures), expected);
      const { index, thumb, frames, volume, refused } = source.preparedStats;
      assert.deepEqual([index, thumb, frames, volume], [0, 0, 0, 0], name);
      assert.ok(refused > 0 || name.startsWith("nothing said") || name === "another format", name);
      source.close();
    }
  }
});

test("the assets of one instance or series under the keys of another are never shown", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid } = stored;
  const assets = await K.preparedOf(stored);
  const { expected, pictures } = await expectedOf(stored, assets);
  study.prepared.careless = true;
  const frames = assets.filter((a) => a.key.kind === "frames");
  // Each frame under the next one's key, as what it is and as if it were the other's.
  for (const from of [(a) => a.from, (a, b) => b.from]) {
    study.prepared.assets.clear();
    study.prepared.add(...frames.map((a, i) => {
      const other = frames[(i + 1) % frames.length];
      return { ...copyOf(a), key: other.key, from: from(a, other) };
    }));
    const source = openSource(storage, studyUid);
    if (from.length === 1) assertSame(await everything(source, studyUid, pictures), expected);
    else {
      // A store that lies about what its asset is made of can't be told from one that doesn't: that is the host's part.
      await everything(source, studyUid, pictures);
      assert.ok(source.preparedStats.frames > 0);
    }
    source.close();
  }
});

test("an index, a volume: not of a series that has got another image since, or lost one, or a corrected header", async () => {
  const files = compressedStack();
  const stored = await K.storedStudy(files.slice(0, -1));
  const { storage, study, studyUid } = stored;
  const assets = await K.preparedOf(stored);
  study.prepared.careless = true;
  study.prepared.add(...assets);
  const last = K.objectOf(files.at(-1));
  study.list([last]);
  await study.arrive(last.sop);
  const { expected, pictures } = await expectedOf(stored, assets);
  const of = (source) => everything(source, studyUid, pictures);
  let source = openSource(storage, studyUid);
  assertSame(await of(source), expected);
  assert.equal(source.preparedStats.index, 0, "one image more");
  assert.equal(source.preparedStats.frames > 0, true, "the frames of the others are what they were");
  source.close();

  // The same number of images, one of them another one.
  study.remove(stored.objects[0].sop);
  source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  assert.equal(source.preparedStats.index, 0, "another image");
  source.close();

  const corrected = await K.storedStudy(files);
  corrected.study.prepared.careless = true;
  corrected.study.prepared.add(...(await K.preparedOf(corrected)));
  const { sop, header } = corrected.objects[0];
  corrected.study.header(sop, { ...header, "00100010": { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] } });
  source = openSource(corrected.storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done);
  assert.equal(source.preparedStats.index, 0, "another header");
  const metadata = await K.metadata(source, studyUid);
  const names = metadata.series[0].instances.map((i) => [i.SOPInstanceUID, i.PatientName]);
  assert.equal(new Map(names).get(sop), "SYNTHETIC^CORRECTED");
});

test("a header that is corrected while the study is open from its index: the new one is read and shown", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid } = stored;
  study.prepared.add(...(await K.preparedOf(stored)));
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.equal(source.preparedStats.index, 1);
  const { sop, header } = stored.objects[2];
  study.header(sop, { ...header, "00100010": { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] } });
  const nameNow = async () => (await K.metadata(source, studyUid)).series[0].instances.find((i) => i.SOPInstanceUID === sop).PatientName;
  const isApplied = () => source._openLink(studyUid).catalog.revision === study.revision;
  await K.until(isApplied);
  await K.until(async () => {
    const { done } = source.studyState(studyUid);
    const name = await nameNow();
    if (done) assert.equal(name, "SYNTHETIC^CORRECTED", "the study isn't complete before it has been read");
    return done;
  });
  assert.equal(study.calls.headers, 1);
});

test("an image that is replaced while its asset is read: the new file's pixels, never the asset's", async () => {
  for (const kind of ["frames", "thumb", "volume"]) {
    const stored = await K.storedStudy(kind === "volume" ? tilted() : compressedStack());
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)));
    const source = openSource(storage, studyUid);
    await source.ready;
    const [first] = objects;
    const other = kind === "volume"
      ? F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, tilt: 20, slopes: [2, 3] }).bytes
      : K.wasm.transcode(F.gridStack(K.wasm, { value: () => 77 })[0].bytes, HTJ2K);
    const replacement = { ...K.objectOf(other), sop: first.sop };
    assert.equal(K.objectOf(other).sop, first.sop);
    let replaced = false;
    study.prepared.before = async (call, key) => {
      if (call !== "get" || key.kind !== kind || replaced) return;
      replaced = true;
      study.prepared.careless = true; // the store is asked before the image changes, and answers after it
      study.replace(replacement);
      setTimeout(() => study.arrive(first.sop), 20);
      await K.tick(5);
    };
    const one = { studyInstanceUID: studyUid, seriesInstanceUID: first.series, sopInstanceUID: first.sop, frameIndex: 0 };
    const asked = {
      frames: () => ["studies.imageTexture", one],
      thumb: () => ["studies.render", { ...one, viewportWidth: 220, viewportHeight: 120, format: "jpeg" }],
      volume: () => ["studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: first.series, targetMaxDim: 2048 }],
    }[kind]();
    const got = await source.wsRequest(...asked);
    assert.equal(replaced, true);
    study.prepared.assets.clear();
    const plain = openSource(storage, studyUid);
    const expected = await plain.wsRequest(...asked);
    F.assertBytesEqual(got.dataBytes, expected.dataBytes, kind);
  }
});

test("a file that is asked for after its index was used is the one the index describes", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "index"));
  study.deliver = () => {}; // the host's event is lost
  const source = openSource(storage, studyUid, { timing: { poll: 100000, idle: 100000 } });
  await source.ready;
  assert.equal(study.calls.readable, 0);
  const other = K.objectOf(K.wasm.transcode(F.gridStack(K.wasm, { value: () => 77, rowMm: 4 })[0].bytes, J2K));
  study.replace(other);
  await study.arrive(other.sop);
  const got = await K.image(source, objects[0]);
  assert.equal(K.middle(got), 77);
  assert.equal(source.preparedStats.index, 1);
});

test("a file that can't be had after its index was used: the image says so, and comes when it can", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "index"));
  const source = openSource(storage, studyUid);
  await source.ready;
  let failures = 2;
  study.before = async (call) => {
    if (call === "readable" && failures-- > 0) throw Object.assign(new Error("not now"), { code: "DV_STORAGE_FAILED" });
  };
  await assert.rejects(K.image(source, objects[0]), { code: "DV_STORAGE_FAILED" });
  assert.deepEqual(source.instanceState(studyUid, objects[0].sop), { state: "failed", error: { code: "DV_STORAGE_FAILED", message: "not now", retrying: true } });
  const got = await K.until(() => K.image(source, objects[0]).catch(() => null));
  assert.equal(got.texture.width, 16);
  assert.equal(source.instanceState(studyUid, objects[0].sop).state, "complete");
});

test("assets that come while the study is open are used for what hasn't been decoded", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  const assets = await K.preparedOf(stored);
  const worker = counted();
  const source = openSource(storage, studyUid, { createWorker: worker.createWorker, timing: { again: 10 } });
  await source.ready;
  await K.image(source, objects[0]);
  assert.equal(worker.ops.frame, 1);
  study.prepared.add(...assets);
  await K.tick(20);
  await K.image(source, objects[0]);
  for (const object of objects.slice(1)) await K.image(source, object);
  assert.equal(worker.ops.frame, 1, "what was decoded is kept, what wasn't is taken from the store");
  assert.equal(source.preparedStats.frames, objects.length - 1);
});

test("a store that never answers, throws or has nothing holds nothing up", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid } = stored;
  const assets = await K.preparedOf(stored);
  const { expected, pictures } = await expectedOf(stored, assets);
  const stores = {
    "never answers": () => new Promise(() => {}),
    throws: async () => { throw new Error("the database is closed"); },
    "answers nonsense": async () => 7,
  };
  for (const [name, get] of Object.entries(stores)) {
    study.prepared.store.get = get;
    const startedAt = Date.now();
    const source = openSource(storage, studyUid, { timing: { prepared: 50 } });
    assertSame(await everything(source, studyUid, pictures), expected);
    assert.ok(Date.now() - startedAt < 3000, name);
    source.close();
  }
  for (const store of [null, undefined, {}, { get: async () => null }]) {
    study.prepared.store = store;
    assertSame(await everything(openSource(storage, studyUid), studyUid, pictures), expected);
  }
});

test("what had to be made without assets is put: the same as the preparer makes, once each", async () => {
  for (const files of [compressedStack(), tilted(), [F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, slopes: [1, 2] }).bytes]]) {
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid } = stored;
    const made = await K.preparedOf(stored);
    const pictures = new Set(made.filter((a) => a.key.kind === "thumb").map((a) => a.key.params));
    study.prepared.takes = true;
    const source = openSource(storage, studyUid);
    const expected = await everything(source, studyUid, pictures);
    await K.until(() => study.prepared.assets.size >= made.length, `${made.length} assets`);
    await everything(source, studyUid, pictures);
    const { offered, assets } = study.prepared;
    assert.equal(offered.length, made.length, "each once, and nothing the preparer doesn't plan");
    for (const asset of made) {
      const put = [...assets.values()].find((a) => JSON.stringify(a.key) === JSON.stringify(asset.key));
      assert.ok(put, JSON.stringify(asset.key));
      assert.equal(put.format, asset.format);
      assert.deepEqual(new Set(put.from.map((f) => JSON.stringify(f))), new Set(asset.from.map((f) => JSON.stringify(f))));
      if (asset.key.kind === "index") {
        const { decodeIndex } = await import("../src/prepare/assets.js");
        assert.deepEqual(decodeIndex(put.meta, put.bytes), decodeIndex(asset.meta, asset.bytes));
      } else {
        assert.deepEqual(JSON.parse(JSON.stringify(put.meta)), JSON.parse(JSON.stringify(asset.meta)));
        F.assertBytesEqual(new Uint8Array(put.bytes), new Uint8Array(asset.bytes), JSON.stringify(asset.key));
      }
      const text = new TextDecoder("latin1").decode(new Uint8Array(put.bytes)) + JSON.stringify(put.meta);
      if (asset.key.kind !== "index") assert.doesNotMatch(text, /SYNTHETIC|SYN-/, "no text of the patient");
    }
    source.close();
    // The next one opens from them.
    const worker = counted();
    const next = openSource(storage, studyUid, { createWorker: worker.createWorker });
    assertSame(await everything(next, studyUid, pictures), expected);
    assert.equal(worker.decoding(), 0);
    assert.equal(offered.length, made.length, "nothing that came from the store is put again");
  }
});

test("an index that is put has the headers that it says it has, also when one is corrected while its file is read again", async () => {
  const { decodeIndex } = await import("../src/prepare/assets.js");
  const files = compressedStack();
  const objects = files.map(K.objectOf);
  const storage = K.createFakeStorage();
  const study = storage.study(objects[0].study);
  study.list(objects, { header: false, listing: "complete", summary: K.summaryOf(objects[0].study, objects) });
  for (const { sop } of objects) await study.arrive(sop);
  study.prepared.takes = true;
  // Reading a header takes a while: longer than the viewer needs to think of the next thing to do.
  const createWorker = () => {
    const worker = K.inProcessWorker()();
    return { postMessage: (msg, transfer) => setTimeout(() => worker.postMessage(msg, transfer), msg.op === "header" ? 50 : 0), addEventListener: (...args) => worker.addEventListener(...args), terminate: () => worker.terminate() };
  };
  const names = new Map(); // "sop headerContent" -> the patient's name in it
  const note = () => study.states().forEach((s) => names.set(`${s.sop} ${s.headerContent}`, study._item(s.sop).given["00100010"].Value[0].Alphabetic));
  note();
  const source = openSource(storage, objects[0].study, { createWorker });
  await source.ready;
  for (let n = 0; n < objects.length; n += 1) {
    await K.until(() => source.studyState(objects[0].study).done, "the study");
    const { sop } = objects[n];
    study.header(sop, { ...objects[n].header, "00100010": { vr: "PN", Value: [{ Alphabetic: `SYNTHETIC^N${n}` }] } });
    note();
    await K.tick(20);
  }
  await K.until(() => source.studyState(objects[0].study).done, "the study");
  await K.until(() => study.prepared.offered.some((a) => a.key.kind === "index" && a.from.every((f) => f.headerContent === study.states().find((s) => s.sop === f.sop).headerContent)), "the index");
  await K.tick(100);
  for (const { from, meta, bytes } of study.prepared.offered.filter((a) => a.key.kind === "index")) {
    const index = decodeIndex(meta, bytes);
    for (const { sop, headerContent } of from) {
      const { metadata } = index.instances.find((i) => i.id === sop);
      assert.equal(metadata.PatientName, names.get(`${sop} ${headerContent}`), `${sop} ${headerContent}`);
    }
  }
});

test("declined, refused or never answered: a put is nobody's matter", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid } = stored;
  const { expected, pictures } = await expectedOf(stored, []);
  for (const put of [async () => "declined", async () => { throw new Error("full"); }, () => new Promise(() => {})]) {
    let calls = 0;
    study.prepared.store.put = (asset) => {
      calls += 1;
      return put(asset);
    };
    const source = openSource(storage, studyUid, { timing: { answer: 30 } });
    assertSame(await everything(source, studyUid, pictures), expected);
    await K.until(() => calls >= 8);
    source.close();
  }
});

test("a damaged asset is replaced by what was made in its place", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  const assets = await K.preparedOf(stored);
  const spoilt = assets.find((a) => a.key.kind === "frames" && a.key.uid === objects[0].sop);
  study.prepared.add(...assets, { ...copyOf(spoilt), bytes: spoilt.bytes.slice(16) });
  study.prepared.takes = true;
  const source = openSource(storage, studyUid);
  await K.image(source, objects[0]);
  await K.until(() => study.prepared.offered.length === 1);
  F.assertBytesEqual(new Uint8Array(study.prepared.offered[0].bytes), new Uint8Array(spoilt.bytes), "the whole one");
});

test("what is shown is counted once: from an asset, from its file, and what had to be waited for", async () => {
  const files = studies()["images of several series"];
  const stored = await K.storedStudy(files, { arrive: false });
  const { storage, study, studyUid, objects } = stored;
  const [first, second, third, late] = objects;
  for (const object of [first, second, third]) await study.arrive(object.sop);
  const whole = await K.storedStudy(files);
  const assets = (await K.preparedOf(whole)).filter((a) => a.key.kind === "frames" && a.key.uid === first.sop);
  assert.equal(assets.length, 1);
  study.prepared.add(...assets);
  const source = openSource(storage, studyUid);
  await source.ready;
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 0, source: 0, waited: 0 });
  await K.image(source, first);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 0, waited: 0 });
  await Promise.all([K.image(source, second), K.image(source, second), K.image(source, third)]);
  await source.wsRequest("studies.histogram", { studyInstanceUID: studyUid, sopInstanceUID: second.sop, frameIndex: 0 });
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 2, waited: 0 }, "an image that is asked for again is the same image");
  const waiting = K.image(source, late);
  assert.ok(await K.waits(waiting));
  await study.arrive(late.sop);
  await waiting;
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 3, waited: 1 });
  // One that a pane is to show, and that isn't asked for while it isn't here.
  study.withdraw(third.sop);
  await K.until(() => source.instanceState(studyUid, third.sop).state !== "complete", "the withdrawal");
  source.demand(() => ({ panes: [{ studyUid, series: third.series, images: [{ sop: third.sop, frames: 1 }], shown: [{ image: 0, frame: 0 }] }], pictures: [], next: null }));
  await K.until(() => study.demands.some((items) => items.some((i) => i.priority === "interactive")), "the demand");
  await study.arrive(third.sop);
  await K.image(source, third);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 4, waited: 2 });
  // Other bytes: another image.
  study.replace({ ...second, size: third.size, bytes: second.bytes });
  await study.arrive(second.sop);
  await K.until(() => source.studyState(studyUid).done, "the new one");
  await K.image(source, second);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 5, waited: 2 });
  assert.deepEqual(source.loadCounts("9.9.9"), { prepared: 0, source: 0, waited: 0 });
});

test("a volume counts its frames, and the pictures of the series list are no images that were shown", async () => {
  for (const isPrepared of [true, false]) {
    const stored = await K.storedStudy([F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, tilt: 20 }).bytes]);
    const { storage, study, studyUid, objects } = stored;
    if (isPrepared) study.prepared.add(...(await K.preparedOf(stored)));
    const source = openSource(storage, studyUid);
    await source.ready;
    const of = { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series };
    await source.wsRequest("studies.render", { ...of, sopInstanceUID: objects[0].sop, frameIndex: 0, viewportWidth: 220, viewportHeight: 120, format: "jpeg" });
    assert.deepEqual(source.loadCounts(studyUid), { prepared: 0, source: 0, waited: 0 });
    await source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
    assert.deepEqual(source.loadCounts(studyUid), { prepared: isPrepared ? 10 : 0, source: isPrepared ? 0 : 10, waited: 0 });
  }
});

test("the image that a pane asks for is read from the store before the rest of its series", async () => {
  for (const tilt of [0, 20]) {
    const files = tilt ? [F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, tilt }).bytes] : F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, HTJ2K));
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)));
    const source = openSource(storage, studyUid, { timing: { prepared: 1000 } });
    await source.ready;
    await K.until(() => source.studyState(studyUid).done, "the study");
    const shown = objects[0];
    let answer;
    const held = new Promise((resolve) => (answer = resolve));
    const kinds = [];
    study.prepared.before = async (call, key) => {
      if (call === "get" && key.kind !== "thumb") kinds.push(key.kind);
      if (key.kind === "frames" && key.uid === shown.sop) await held;
    };
    // As a pane does: its series first.
    const of = { studyInstanceUID: studyUid, seriesInstanceUID: shown.series };
    const volume = source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 });
    const stack = tilt ? null : source.wsRequest("studies.imageStackTexture", { ...of, sopInstanceUIDs: objects.map((o) => o.sop) });
    const image = K.image(source, shown);
    await K.tick(80);
    assert.deepEqual(kinds, ["frames"], "only the image has been asked for");
    answer();
    await Promise.all([image, volume, stack]);
    assert.ok(kinds.length > 1);
  }
});

test("an index whose headers name another patient than the study isn't used: the images are refused as without it", async () => {
  const stored = await K.storedStudy(F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, HTJ2K)));
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)));
  study.describe({ patientId: "ANOTHER-1" });
  const source = openSource(storage, studyUid);
  await source.ready.catch(() => {});
  await K.until(() => source.studyState(studyUid).failed === objects.length, "every image is refused");
  assert.match(source.instanceState(studyUid, objects[0].sop).error.message, /another patient ID/);
  const rows = (await K.metadata(source, studyUid)).series.flatMap((s) => s.instances);
  assert.ok(rows.every((i) => i.PatientID !== objects[0].header["00100020"].Value[0]), "no row has the other patient's ID");
});

test("an asset that can't be used is made up for by the file, and only a file that doesn't decode makes the image a failed one", async () => {
  for (const isGood of [true, false]) {
    const [first, second] = F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, HTJ2K));
    const stored = await K.storedStudy([first, second]);
    const { storage, study, studyUid, objects } = stored;
    const assets = await K.preparedOf(stored);
    const [object] = objects;
    const cut = assets.map((a) => (a.key.kind === "frames" ? { ...a, bytes: a.bytes.slice(0, 7) } : a));
    study.prepared.add(...cut);
    if (!isGood) {
      // The codestream is another one, where the index says that it is.
      const item = study._item(object.sop);
      const bytes = item.object.bytes.slice();
      bytes.fill(0x55, bytes.length - 200);
      item.object = { ...item.object, bytes };
      item.parts = [];
      item.state = { ...item.state, bytes: "none" };
      await study.arrive(object.sop);
    }
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.studyState(studyUid).done, "the study");
    const answer = await K.image(source, object).catch((error) => error);
    assert.equal(answer instanceof Error, !isGood, String(answer.message));
    assert.equal(source.instanceState(studyUid, object.sop).state, isGood ? "complete" : "failed");
    assert.ok((await K.image(source, objects[1])).dataBytes);
  }
});

test("an image that was removed: the volume of the others isn't the prepared one, and is shown", async () => {
  const stored = await K.storedStudy(F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, HTJ2K)));
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)));
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  const of = { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 2048 };
  const before = await source.wsRequest("studies.mprVolumeTexture", of);
  study.remove(objects.at(-1).sop);
  await K.until(() => source.studyState(studyUid).removed === 1, "the removal");
  const after = await source.wsRequest("studies.mprVolumeTexture", of);
  assert.equal(after.texture.depth, before.texture.depth - 1);
});
