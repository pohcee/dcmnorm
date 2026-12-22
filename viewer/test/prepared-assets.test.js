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
// `frameMs`: each frame job waits that long before the worker has it (a decoder slower than the store).
function counted({ frameMs = 0 } = {}) {
  const ops = {};
  const decoding = () => ["header", "frame", "render", "volumePlan", "volumeFinish", "wsiLayout"].reduce((n, op) => n + (ops[op] || 0), 0);
  const createWorker = () => {
    const worker = K.inProcessWorker()();
    return {
      postMessage(msg, transfer) {
        ops[msg.op] = (ops[msg.op] || 0) + 1;
        if (frameMs && msg.op === "frame") setTimeout(() => worker.postMessage(msg, transfer), frameMs);
        else worker.postMessage(msg, transfer);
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

// A palette's colours come from the file as RGB and from the store as RGBA: the same colours.
const AS_RGBA = new Set(["sampleFormat", "payloadBytesRaw", "payloadBytesStored"]);
function asStored(response, like) {
  if (!response.texture || response.texture.sampleFormat !== "rgb8" || like.texture.sampleFormat !== "rgba8") return response;
  const dataBytes = new Uint8Array((response.dataBytes.length / 3) * 4).map((_, i) => (i % 4 === 3 ? 255 : response.dataBytes[Math.floor(i / 4) * 3 + (i % 4)]));
  const same = Object.fromEntries([...AS_RGBA].map((key) => [key, like.texture[key]]));
  return { ...response, dataBytes, texture: { ...response.texture, ...same } };
}

const PLACES = new Set(["renderMs", "volumeBuildMs", "fromCache", "generatedAt"]);
const told = (response) => JSON.parse(JSON.stringify({ ...response, dataBytes: undefined }, (key, value) => (PLACES.has(key) ? undefined : value)));

function assertSame(prepared, source) {
  assert.deepEqual(Object.keys(prepared), Object.keys(source));
  for (const [name, given] of Object.entries(source)) {
    const other = prepared[name];
    const response = asStored(given, other);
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
  assert.deepEqual(source.instanceState(studyUid, objects[0].sop), { state: "failed", headed: true, error: { code: "DV_STORAGE_FAILED", message: "not now", retrying: true } });
  const got = await K.until(() => K.image(source, objects[0]).catch(() => null));
  assert.equal(got.texture.width, 16);
  assert.equal(source.instanceState(studyUid, objects[0].sop).state, "complete");
});

test("a file that can't be had for a moment fails no other request for the image, whatever each of them waits for", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects: [first] } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "index"));
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  let asks = 0;
  study.before = async (call) => {
    if (call !== "readable") return;
    asks += 1;
    if (asks === 1) throw new Error("busy");
    await K.tick(100); // the next look at the file takes its time
  };
  // The image waits for the store, until the picture's file has failed and is to be looked at again.
  let answer;
  study.prepared.before = (call, key) => (call === "get" && key.kind === "frames" && !answer ? new Promise((go) => (answer = go)) : undefined);
  const entry = source._links.get(studyUid).link.catalog.entries.get(first.sop);
  const image = K.image(source, first);
  await K.until(() => answer, "the store is asked for the image");
  let sawLost = false;
  const run = source._askHeaderAgain;
  source._askHeaderAgain = function (e) {
    run.call(this, e);
    if (e !== entry || sawLost || e.indexed) return;
    sawLost = true;
    answer();
  };
  const picture = source.wsRequest("studies.render", { studyInstanceUID: studyUid, seriesInstanceUID: first.series, sopInstanceUID: first.sop, frameIndex: 0, viewportWidth: 220, viewportHeight: 120, format: "jpeg" });
  const all = await Promise.allSettled([image, picture]);
  assert.ok(sawLost);
  assert.deepEqual(all.map((r) => r.reason && `${r.reason.code}: ${r.reason.message}`), [undefined, undefined]);
  assert.equal(source.instanceState(studyUid, first.sop).state, "complete");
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
    const source = openSource(storage, studyUid, { timing: { prepared: 50, answer: 60000 } });
    assertSame(await everything(source, studyUid, pictures), expected);
    assert.ok(Date.now() - startedAt < 30000, `${name}: not held up until the store is given up`);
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

// The stack of a patient whose name and ID were corrected: the host's headers and summary say so, the files have the old ones.
const CORRECTED = { "00100010": { vr: "PN", Value: [{ Alphabetic: "SYNTHETIC^CORRECTED" }] }, "00100020": { vr: "LO", Value: ["SYN-CORRECTED"] } };
async function correctedStudy(listing = "complete") {
  const objects = compressedStack().map(K.objectOf).map((o) => ({ ...o, header: { ...o.header, ...CORRECTED } }));
  const studyUid = objects[0].study;
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  study.list(objects, { listing: "complete", summary: K.summaryOf(studyUid, objects) });
  for (const { sop } of objects) await study.arrive(sop);
  const index = (await K.preparedOf({ storage, study, studyUid })).find((a) => a.key.kind === "index");
  study.prepared.add(index);
  study.prepared.takes = true;
  if (listing !== "complete") study.listed(listing);
  return { storage, study, studyUid, objects };
}
// Workers that take `ms` for every look at a header: read(n) -> once the n-th look at files has begun.
function slowHeaders(ms) {
  let reads = 0;
  const createWorker = () => {
    const worker = K.inProcessWorker()();
    const postMessage = (msg, transfer) => {
      if (msg.op === "header" && msg.items && msg.items.some((i) => i.readable)) reads += 1;
      setTimeout(() => worker.postMessage(msg, transfer), msg.op === "header" ? ms : 0);
    };
    return { postMessage, addEventListener: (...args) => worker.addEventListener(...args), terminate: () => worker.terminate() };
  };
  return { createWorker, reading: () => K.until(() => reads > 0, "a file that is being read") };
}

for (const [when, listing, wait, timing] of [
  ["once the list is complete", "partial", 0, {}],
  ["later than it is waited for", "complete", 120, { prepared: 50 }],
  ["later than it is waited for, with the files nearly read", "complete", 150, { prepared: 50 }],
]) {
  test(`an index that comes while files are read (${when}): the old name and ID never come back, and none is put`, async () => {
    const { decodeIndex } = await import("../src/prepare/assets.js");
    const { storage, study, studyUid, objects } = await correctedStudy(listing);
    const { createWorker, reading } = slowHeaders(60);
    study.prepared.before = (call, key) => (call === "get" && key.kind === "index" ? K.tick(wait) : undefined);
    const source = openSource(storage, studyUid, { createWorker, timing: { ...timing } });
    await source.ready;
    if (listing !== "complete") {
      await reading();
      study.listed("complete");
    }
    const shown = async (of) => {
      const rows = (await K.metadata(of, studyUid)).series.flatMap((series) => series.instances);
      return new Set(rows.map((row) => `${row.PatientName} ${row.PatientID}`));
    };
    const right = new Set(["SYNTHETIC^CORRECTED SYN-CORRECTED"]);
    await K.until(async () => {
      assert.deepEqual(await shown(source), right);
      return source.studyState(studyUid).done;
    }, "the study");
    assert.deepEqual(await shown(source), right);
    // A correction of one of them: what is put has every row as the header that it names says.
    study.header(objects[3].sop, { ...objects[3].header, "00081030": { vr: "LO", Value: ["SYNTHETIC OTHER"] } });
    await K.until(() => study.prepared.offered.some((a) => a.key.kind === "index"), "the index");
    for (const { from, meta, bytes } of study.prepared.offered.filter((a) => a.key.kind === "index")) {
      assert.equal(from.length, objects.length);
      for (const { metadata } of decodeIndex(meta, bytes).instances) assert.deepEqual([metadata.PatientName, metadata.PatientID], ["SYNTHETIC^CORRECTED", "SYN-CORRECTED"]);
    }
    source.close();
    const next = openSource(storage, studyUid);
    await next.ready;
    await K.until(() => next.studyState(studyUid).done, "the study, opened from it");
    assert.deepEqual(await shown(next), right);
  });
}

test("an index is put only with rows that came from the headers that it names, however they came to be there", async () => {
  const { storage, study, studyUid, objects } = await correctedStudy();
  study.prepared.assets.clear();
  study.prepared.takes = false;
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => study.prepared.offered.some((a) => a.key.kind === "index"), "the index");
  // As if a row were of another header than the one that the host names now.
  const { link } = source._links.get(studyUid);
  link.catalog.entries.get(objects[0].sop).readWith = "another";
  link._offeredAt = -1;
  study.prepared.offered.length = 0;
  assert.equal(await source._makeIndex(link, objects[0].series, link._seriesName(objects[0].series)), null);
  link._offerIndexes();
  await K.tick(60);
  assert.deepEqual(study.prepared.offered, []);
});

test("a correction that comes to an image opened from its index shows, also when its file can't be read any more", async () => {
  const { storage, study, studyUid, objects } = await correctedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  study.before = (call) => {
    if (call === "readable") throw new Error("not now");
  };
  study.header(objects[2].sop, { ...objects[2].header, "00081030": { vr: "LO", Value: ["SYNTHETIC OTHER"] } });
  const row = async () => (await K.metadata(source, studyUid)).series.flatMap((series) => series.instances).find((i) => i.SOPInstanceUID === objects[2].sop);
  await K.until(async () => (await row()).StudyDescription === "SYNTHETIC OTHER", "the correction");
  study.before = async () => {};
  await K.until(() => source.studyState(studyUid).done, "the file");
  assert.equal((await row()).StudyDescription, "SYNTHETIC OTHER");
  assert.equal((await row()).PatientName, "SYNTHETIC^CORRECTED");
});

test("a corrected header doesn't take away what the file said: its spacing, its size and its syntax stay", async () => {
  for (const isPrepared of [true, false]) {
    const { storage, study, studyUid, objects } = await correctedStudy();
    if (!isPrepared) study.prepared.assets.clear();
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.studyState(studyUid).done, "the study");
    const row = async () => (await K.metadata(source, studyUid)).series.flatMap((series) => series.instances).find((i) => i.SOPInstanceUID === objects[2].sop);
    const before = await row();
    study.before = async (call) => {
      if (call === "readable") throw new Error("not now");
    };
    // A header that says something else of the pixels, or nothing, and has lost an attribute that is the host's.
    const { "00280030": spacing, "00280010": rows, "00100040": sex, ...header } = objects[2].header;
    assert.ok(spacing && rows && before.PatientSex === sex.Value[0]);
    study.header(objects[2].sop, { ...header, "00280030": { vr: "DS", Value: ["9", "9"] }, "00180050": { vr: "DS", Value: ["77"] }, "00081030": { vr: "LO", Value: ["SYNTHETIC OTHER"] } });
    await K.until(async () => (await row()).StudyDescription === "SYNTHETIC OTHER", "the correction");
    const { StudyDescription, PatientSex, ...others } = await row();
    const { StudyDescription: _, PatientSex: __, ...same } = before;
    assert.deepEqual(others, same);
    assert.equal(PatientSex, undefined);
    study.before = async () => {};
    await K.until(() => source.studyState(studyUid).done, "the file");
    assert.deepEqual(await row(), { ...others, StudyDescription });
    source.close();
  }
});

test("a series' MPR volume that the host prepared (`volumes`): MPR opens on it, its build stopped, the same bytes", async () => {
  const stacks = {
    "JPEG 2000 slices": F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, J2K)),
    "uncompressed slices": F.gridStack(K.wasm, {}).map((f) => f.bytes),
    "a multi-frame object with a rescale for each frame": [F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, slopes: [1, 2] }).bytes],
  };
  for (const [name, files] of Object.entries(stacks)) {
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid, objects } = stored;
    const of = { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 2048 };
    const expected = await openSource(storage, studyUid).wsRequest("studies.mprVolumeTexture", of);
    const assets = await K.preparedOf(stored, { volumes: [objects[0].series] });
    assert.equal(assets.filter((a) => a.key.kind === "volume").length, 1, name);
    study.prepared.add(...assets);
    // The build begins at once, alongside the store's answer: one slower than it (frames from the store or decoded) loses.
    study.prepared.before = (call, key) => (call === "get" && key.kind === "frames" ? new Promise((resolve) => setTimeout(resolve, 300)) : undefined);
    const worker = counted({ frameMs: 300 });
    const source = openSource(storage, studyUid, { createWorker: worker.createWorker });
    const got = await source.wsRequest("studies.mprVolumeTexture", of);
    assertSame({ volume: got }, { volume: expected });
    assert.equal(worker.ops.volumeFinish || 0, 0, `${name}: the build was stopped: ${JSON.stringify(worker.ops)}`);
    assert.deepEqual([source.preparedStats.volume, source.preparedStats.refused], [1, 0], name);
  }
  // One the viewer had to build itself is not offered: the store has the frames.
  const stored = await K.storedStudy(stacks["JPEG 2000 slices"]);
  stored.study.prepared.takes = true;
  const source = openSource(stored.storage, stored.studyUid);
  await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: stored.studyUid, seriesInstanceUID: stored.objects[0].series, targetMaxDim: 2048 });
  await K.tick(50);
  assert.deepEqual(stored.study.prepared.offered.filter((a) => a.key.kind === "volume"), []);
});

test("a prepared MPR volume that fits but can't be read: the build that was stopped for it is made after all", async () => {
  const stored = await K.storedStudy(F.gridStack(K.wasm, {}).map((f) => K.wasm.transcode(f.bytes, J2K)));
  const { storage, study, studyUid, objects } = stored;
  const of = { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 2048 };
  const expected = await openSource(storage, studyUid).wsRequest("studies.mprVolumeTexture", of);
  study.prepared.add(...(await K.preparedOf(stored, { volumes: [objects[0].series] })));
  study.prepared.before = (call, key) => (call === "get" && key.kind === "frames" ? new Promise((resolve) => setTimeout(resolve, 300)) : undefined);
  // Its bytes come short: it is found and fits, and the read fails.
  const { get } = study.prepared.store;
  study.prepared.store.get = async (key, formats) => {
    const given = await get(key, formats);
    if (!given || key.kind !== "volume") return given;
    const { handle } = given.readable;
    const file = await handle.getFile();
    return { ...given, readable: { kind: "opfs", handle: { getFile: async () => ({ size: file.size, slice: () => new Blob([new Uint8Array(1)]) }) } } };
  };
  const source = openSource(storage, studyUid);
  const subs = [];
  const subEntry = source._subEntry;
  source._subEntry = function (entry) {
    const sub = subEntry.call(this, entry);
    subs.push(sub);
    return sub;
  };
  const got = await source.wsRequest("studies.mprVolumeTexture", of);
  assertSame({ volume: got }, { volume: expected });
  assert.deepEqual([source.preparedStats.volume || 0, source.preparedStats.refused], [0, 1]);
  assert.equal(subs.length, 1);
  assert.equal(subs[0].cancelled, true, "the build was stopped once the store's volume was found to fit");
});

test("a series in order with no volume prepared: its build doesn't wait for the store, and a slow store isn't let be", async () => {
  const stored = await K.storedStudy(F.gridStack(K.wasm, {}).map((f) => f.bytes));
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored))); // no `volumes`: frames and the rest, no volume
  let asked = 0;
  // The store takes 3 s to say it has no volume; the lookup gives it up after 1 s.
  study.prepared.before = (call, key) => {
    if (call !== "get" || key.kind !== "volume") return undefined;
    asked += 1;
    return new Promise((resolve) => setTimeout(resolve, 3000));
  };
  const worker = counted();
  const source = openSource(storage, studyUid, { createWorker: worker.createWorker, timing: { prepared: 1000 } });
  await source.ready;
  const startedAt = performance.now();
  const got = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 2048 });
  const ms = performance.now() - startedAt;
  assert.ok(got.dataBytes.byteLength > 0);
  assert.equal(asked, 1, "the store was asked");
  assert.ok(ms < 1000, `built in ${Math.round(ms)} ms, without waiting for the store's answer`);
  assert.ok(worker.ops.frame > 0, "built from the files");
  await K.tick(1200); // the lookup gives up meanwhile
  const readers = [...source._links.values()].map(({ link }) => link.prepared);
  assert.ok(readers.every((reader) => !reader._isQuiet()), "the store is asked for its other assets as before");
});

test("a volume that is given up while it is read is read from the store the next time", async () => {
  const stored = await K.storedStudy(tilted());
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)));
  const source = openSource(storage, studyUid);
  await source.ready;
  const ask = () => source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series });
  const take = source._inTurn;
  source._inTurn = function (entry, read) {
    if (entry.seen) this.cancel([entry.id]); // it was found, and is being read
    entry.seen = true;
    return take.call(this, entry, read);
  };
  await assert.rejects(ask(), { code: "CANCELLED" });
  source._inTurn = take;
  await ask();
  assert.deepEqual([source.preparedStats.volume, source.preparedStats.refused], [1, 0]);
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
  await Promise.all([K.image(source, second), K.image(source, second)]);
  await source.wsRequest("studies.histogram", { studyInstanceUID: studyUid, sopInstanceUID: second.sop, frameIndex: 0 });
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 1, waited: 0 }, "an image that is asked for again is the same image");
  const waiting = K.image(source, late);
  assert.ok(await K.waits(waiting));
  await study.arrive(late.sop);
  await waiting;
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 2, waited: 1 });
  // One that was shown, is withdrawn and comes again as it was is no other image.
  study.withdraw(second.sop);
  await K.until(() => source.instanceState(studyUid, second.sop).state !== "complete", "the withdrawal");
  await study.arrive(second.sop);
  await K.image(source, second);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 2, waited: 1 });
  // One that a pane is to show, and that isn't asked for while it isn't here.
  study.withdraw(third.sop);
  await K.until(() => source.instanceState(studyUid, third.sop).state !== "complete", "the withdrawal");
  source.demand(() => ({ panes: [{ studyUid, series: third.series, images: [{ sop: third.sop, frames: 1 }], shown: [{ image: 0, frame: 0 }] }], pictures: [], next: null }));
  await K.until(() => study.demands.some((items) => items.some((i) => i.priority === "interactive")), "the demand");
  await study.arrive(third.sop);
  await K.image(source, third);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 3, waited: 2 });
  // Other bytes: another image.
  study.replace({ ...second, size: third.size, bytes: second.bytes });
  await study.arrive(second.sop);
  await K.until(() => source.studyState(studyUid).done, "the new one");
  await K.image(source, second);
  assert.deepEqual(source.loadCounts(studyUid), { prepared: 1, source: 4, waited: 2 });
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

// `slices` synthetic images of one series: header(i) -> the elements that differ from syntheticImage's, samples(i) -> the
// bytes of its Pixel Data.
async function seriesOf(ts, { slices = 4, rows = 24, cols = 20, header = () => ({}), samples }) {
  const S = await import("../src/testing/synthetic.js");
  return Array.from({ length: slices }, (_, i) => {
    const made = S.syntheticImage({ study: S.uid(70), series: S.uid(70, 1), sop: S.uid(70, 1, i + 1), number: i + 1, levels: [0], rows, cols });
    const elements = { ...made.header, ...header(i), "7FE00010": { vr: "OW", bytes: samples(i, rows * cols) } };
    return K.wasm.transcode(S.part10(Object.fromEntries(Object.entries(elements).filter(([, e]) => e))), ts);
  });
}
const value = (vr, ...Value) => ({ vr, Value });
const words = (n, of) => new Uint8Array(Uint16Array.from({ length: n }, (_, k) => of(k)).buffer);
const grey = (top = 4096) => (i, n) => words(n, (k) => (k * 37 + i * 501) % top);
const EIGHT = { "00280100": value("US", 8), "00280101": value("US", 8), "00280102": value("US", 7) };
// The rows' direction stands 20 degrees off the plane that the slices are stacked in.
const TILT = { "00200037": value("DS", "1", "0", "0", "0", "0.939693", "-0.34202") };
const at = (z) => ({ "00200032": value("DS", "0", "0", String(z)) });

const SERIES = {
  MONOCHROME1: { header: () => ({ "00280004": value("CS", "MONOCHROME1") }), samples: grey() },
  "8 bits": { header: () => EIGHT, samples: (i, n) => Uint8Array.from({ length: n }, (_, k) => (k * 3 + i * 50) % 256) },
  "no window of its own, signed": { header: () => ({ "00281050": null, "00281051": null, "00280103": value("US", 1) }), samples: (i, n) => words(n, (k) => k * 99 - 20000 * i) },
  "irregular spacing": { header: (i) => at(i * i + i), samples: grey() },
  "a rescale of its own for each, tilted": { header: (i) => ({ ...TILT, ...at(2 * i), "00281053": value("DS", String(1 + i)), "00281052": value("DS", String(-10 * i)) }), samples: grey(900) },
  "tilted, without a window": { header: (i) => ({ ...TILT, ...at(2 * i), "00281050": null, "00281051": null }), samples: grey() },
  "Modality LUT": {
    header: () => ({
      "00281052": null, "00281053": null,
      "00283000": value("SQ", { "00283002": value("US", 64, 0, 16), "00283004": value("LO", "US"), "00283006": { vr: "OW", bytes: words(64, (k) => 5000 - 3 * k * k) } }),
    }),
    samples: grey(64),
  },
  palette: {
    header: () => ({
      ...EIGHT, "00280004": value("CS", "PALETTE COLOR"), "00281050": null, "00281051": null, "00281052": null, "00281053": null,
      ...Object.fromEntries([1, 2, 3].flatMap((c) => [[`0028110${c}`, value("US", 256, 0, 8)], [`0028120${c}`, { vr: "OW", bytes: Uint8Array.from({ length: 256 }, (_, k) => (k * c) % 256) }]])),
    }),
    samples: (i, n) => Uint8Array.from({ length: n }, (_, k) => (k + 9 * i) % 256),
  },
};

// Prepared and not are the same, and nothing is decoded: -> how many assets were used.
async function assertPreparedSame(files, name, { isStored = true } = {}) {
  const stored = await K.storedStudy(files);
  const { storage, study, studyUid } = stored;
  const assets = await K.preparedOf(stored);
  const { expected, pictures } = await expectedOf(stored, assets);
  study.prepared.add(...assets);
  const worker = counted();
  const source = openSource(storage, studyUid, { createWorker: worker.createWorker });
  const volumes = new Set(Object.keys(expected).filter((k) => k.startsWith("volume ")).map((k) => k.slice(7)));
  assertSame(await everything(source, studyUid, pictures, { volumes }), expected);
  const { refused, frames } = source.preparedStats;
  assert.equal(refused, 0, name);
  assert.equal(!worker.ops.frame, isStored, `${name}: ${JSON.stringify(worker.ops)}`);
  assert.equal(frames > 0, isStored, name);
  source.close();
}

test("prepared and not are the same for every kind of grey and for a palette", async () => {
  for (const [name, series] of Object.entries(SERIES)) {
    for (const ts of name === "palette" ? ["1.2.840.10008.1.2.4.80"] : [HTJ2K, J2K, "1.2.840.10008.1.2.4.80"]) {
      await assertPreparedSame(await seriesOf(ts, series), `${name} ${ts}`);
    }
  }
});

test("prepared and not are the same for syntaxes that nothing here writes", async () => {
  for (const name of ["sc_jpeg_lossless.dcm", "bad_sequence.dcm", "jpeg_extended_12bit.dcm", "ct_jpeg_extended_12bit_3f.dcm"]) {
    await assertPreparedSame([F.repoFile(name)], name);
  }
  // Those whose frames are decoded as fast as they are read: their index and their picture alone are prepared.
  for (const name of ["mr_rle.dcm"]) await assertPreparedSame([F.repoFile(name)], name, { isStored: false });
});

test("the codestreams that the testing kit writes are what they say", async () => {
  const S = await import("../src/testing/synthetic.js");
  const object = S.syntheticImage({ study: S.uid(71), series: S.uid(71, 1), sop: S.uid(71, 1, 1), levels: [0, 1], rows: 9, cols: 7 });
  const samples = words(2 * 9 * 7, (k) => (k * 40503 + 12345) & 0xffff); // every size of a difference
  const bytes = S.part10({ ...object.header, "7FE00010": { vr: "OW", bytes: samples } });
  for (const [ts, fragments] of [["1.2.840.10008.1.2.5", (px, { frameBytes }) => S.rleFragments(px, frameBytes)], ["1.2.840.10008.1.2.4.70", S.jpegLosslessFragments], ["1.2.840.10008.1.2.4.57", S.jpegLosslessFragments]]) {
    const file = S.encapsulatedImage({ ...object, bytes }, ts, fragments).bytes;
    const back = K.wasm.transcode(file, "1.2.840.10008.1.2.1");
    F.assertBytesEqual(back.slice(back.length - samples.length), samples, ts);
  }
});

test("a volume that is larger upright than its slices is prepared at the size that it has then, and used for that only", async () => {
  // 2040 rows, tilted: 2040 and the rows that the last slice is shifted by.
  const files = await seriesOf(HTJ2K, { slices: 4, rows: 2040, cols: 4, header: (i) => ({ ...TILT, ...at(8 * i) }), samples: grey() });
  const stored = await K.storedStudy(files);
  const { storage, study, studyUid, objects } = stored;
  const assets = await K.preparedOf(stored);
  const [volume] = assets.filter((a) => a.key.kind === "volume");
  assert.equal(volume.key.params, "2048");
  assert.equal(volume.meta.texture.height, 2048);
  const ask = (source, targetMaxDim) => source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim });
  const plain = {};
  for (const size of [1024, 2047, 2048, 2049, 4096]) plain[size] = await ask(openSource(storage, studyUid), size);
  assert.ok(plain[4096].texture.height > 2048);
  study.prepared.add(...assets);
  for (const [size, expected] of Object.entries(plain)) {
    const source = openSource(storage, studyUid);
    const got = await ask(source, Number(size));
    assertSame({ got }, { got: expected });
    assert.equal(source.preparedStats.volume, size === "2048" ? 1 : 0, size);
    source.close();
  }
  // And what a viewer puts is what the next one finds, whatever either of them asks for.
  study.prepared.takes = true;
  for (const first of [2047, 2048, 4096]) {
    study.prepared.assets.clear();
    study.prepared.offered.length = 0;
    const source = openSource(storage, studyUid);
    await ask(source, first);
    await K.until(() => study.prepared.offered.some((a) => a.key.kind === "index") && !source._openLink(studyUid).prepared._putting, "what it puts");
    source.close();
    const put = study.prepared.offered.filter((a) => a.key.kind === "volume");
    assert.deepEqual(put.map((a) => a.key), first === 2048 ? [volume.key] : [], String(first));
    for (const [size, expected] of Object.entries(plain)) {
      const next = openSource(storage, studyUid);
      assertSame({ got: await ask(next, Number(size)) }, { got: expected });
      next.close();
    }
  }
});

test("a small tilted volume: one that was asked for smaller than it is upright isn't the prepared one", async () => {
  const files = await seriesOf(HTJ2K, { slices: 12, rows: 20, cols: 16, header: (i) => ({ ...TILT, ...at(2 * i) }), samples: grey() });
  const stored = await K.storedStudy(files);
  const { storage, study, studyUid, objects } = stored;
  const assets = await K.preparedOf(stored);
  const ask = (source) => source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 20 });
  const expected = await ask(openSource(storage, studyUid));
  study.prepared.add(...assets);
  assertSame({ got: await ask(openSource(storage, studyUid)) }, { got: expected });
});

test("an asset whose meta says something else than the headers and the plan isn't used", async () => {
  const texture = (more) => (meta) => ({ ...meta, texture: { ...meta.texture, ...more(meta.texture) } });
  const without = (key) => (t) => ({ [key]: undefined, at: t.at });
  const VOLUME = {
    "width and height exchanged": texture((t) => ({ width: t.height, height: t.width })),
    "twice as wide, half as deep": texture((t) => ({ width: 2 * t.width, depth: t.depth / 2 })),
    colour: texture((t) => ({ sampleFormat: "rgba8", depth: t.depth / 2 })),
    compressed: texture(() => ({ compression: "zstd" })),
    "no slope": texture(without("rescaleSlope")),
    "a slope that is no number": texture(() => ({ rescaleSlope: "1" })),
    "no origin": texture(without("origin")),
    "another origin": texture((t) => ({ origin: t.origin.map((n) => n + 40) })),
    "an origin along the stack": texture((t) => ({ origin: t.origin.map((n, i) => n + t.normalDir[i]) })),
    "no directions": texture(without("rowDir")),
    "another direction": texture((t) => ({ rowDir: t.colDir, colDir: t.rowDir })),
    "the stack the other way": texture((t) => ({ normalDir: t.normalDir.map((n) => -n) })),
    "another spacing": texture((t) => ({ sliceSpacingMm: 2 * t.sliceSpacingMm })),
    "another pixel spacing": texture((t) => ({ rowSpacingMm: 1.1 * t.rowSpacingMm })),
    "another window": texture((t) => ({ defaultWindowWidth: t.defaultWindowWidth + 100 })),
    "no window": texture(without("defaultWindowCenter")),
    inverted: texture(() => ({ invert: true })),
    "said to be downsampled": texture(() => ({ downsampled: true })),
    "not said whether it is downsampled": texture(without("downsampled")),
  };
  const own = (more) => (meta) => ({ ...meta, textures: [{ contentKind: "image2d", compression: "none", sampleFormat: meta.sampleFormat, width: meta.width, height: meta.height, depth: 1, rescaleSlope: 1, rescaleIntercept: 0, defaultWindowCenter: 128, defaultWindowWidth: 256, ...more }] });
  const FRAMES = {
    "signed for unsigned": (meta) => ({ ...meta, sampleFormat: "int16" }),
    "a stored range beyond its format": (meta) => ({ ...meta, storedMax: [1e300] }),
    "a stored range that is none": (meta) => ({ ...meta, storedMin: [9], storedMax: [3] }),
    "a texture without anything": (meta) => ({ ...meta, textures: [{}] }),
    "a texture of another size": own({ width: 3 }),
    "a texture of another format": own({ sampleFormat: "int16" }),
    "a texture without a slope": own({ rescaleSlope: null }),
    "a texture without a window": own({ defaultWindowWidth: undefined }),
    "a texture with another window than the header's": own({ defaultWindowWidth: 999 }),
  };
  for (const [kind, spoils, files] of [["volume", VOLUME, await seriesOf(HTJ2K, { slices: 6, header: (i) => ({ ...TILT, ...at(2 * i) }), samples: grey() })], ["frames", FRAMES, await seriesOf(HTJ2K, { samples: grey() })]]) {
    const stored = await K.storedStudy(files);
    const { storage, study, studyUid } = stored;
    const assets = await K.preparedOf(stored);
    const { expected, pictures } = await expectedOf(stored, assets);
    for (const [name, spoil] of Object.entries(spoils)) {
      study.prepared.assets.clear();
      study.prepared.add(...assets.map((a) => (a.key.kind === kind ? { ...copyOf(a), meta: JSON.parse(JSON.stringify(spoil(a.meta))) } : a)));
      const source = openSource(storage, studyUid);
      assertSame(await everything(source, studyUid, pictures), expected);
      assert.equal(source.preparedStats[kind], 0, `${kind}: ${name}`);
      assert.ok(source.preparedStats.refused > 0, `${kind}: ${name}`);
      source.close();
    }
  }
});

test("an index that names its numbers again and again is refused before it has taken any room", async () => {
  const { decodeIndex, encodeIndex } = await import("../src/prepare/assets.js");
  const spans = new Float64Array(1000);
  const { meta, bytes } = encodeIndex({ series: "1.2", instances: [], slide: { one: spans } });
  const text = new TextDecoder().decode(new Uint8Array(bytes, 0, meta.json));
  const many = text.replace(/"one":(\{[^}]*\})/, (_, named) => `"one":[${Array(100000).fill(named).join(",")}]`);
  const json = new TextEncoder().encode(many.padEnd(Math.ceil(many.length / 8) * 8));
  const spoilt = new Uint8Array(json.length + 8000);
  spoilt.set(json);
  const heap = process.memoryUsage().arrayBuffers;
  assert.throws(() => decodeIndex({ json: json.length, numbers: 1000, size: spoilt.length }, spoilt.buffer), { code: "DV_ASSET_INVALID" });
  assert.ok(process.memoryUsage().arrayBuffers - heap < 50e6);
});

test("an asset whose bytes don't come holds one image up for a moment, and the next ones not at all", async () => {
  for (const kind of ["frames", "volume", "thumb"]) {
    const stored = await K.storedStudy(kind === "volume" ? tilted() : compressedStack());
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)));
    const { get } = study.prepared.store;
    let hung = 0;
    study.prepared.store.get = async (key, formats) => {
      const asset = await get(key, formats);
      if (key.kind !== kind) return asset;
      const { handle } = asset.readable;
      let calls = 0;
      const getFile = () => ((calls += 1) === 1 ? handle.getFile() : new Promise(() => { hung += 1; }));
      return { ...asset, readable: { kind: "opfs", handle: { getFile } } };
    };
    const source = openSource(storage, studyUid, { timing: { prepared: 150, answer: 60000, again: 1e6 } });
    await source.ready;
    const of = { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series };
    const ask = {
      frames: (o) => K.image(source, o),
      volume: () => source.wsRequest("studies.mprVolumeTexture", { ...of, targetMaxDim: 2048 }),
      thumb: (o) => source.wsRequest("studies.render", { ...of, sopInstanceUID: o.sop, frameIndex: 0, viewportWidth: 220, viewportHeight: 120, format: "jpeg" }),
    }[kind];
    const startedAt = Date.now();
    assert.ok((await ask(objects[0])).dataBytes);
    for (const object of objects.slice(1)) await ask(object);
    assert.ok(Date.now() - startedAt < 30000, `${kind}: ${Date.now() - startedAt} ms`);
    assert.equal(hung, 1, `${kind}: the store isn't asked again for a while`);
    source.close();
  }
});

test("an asset that doesn't say what it is made of isn't used, and the host is told once", async (t) => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  const assets = await K.preparedOf(stored);
  study.prepared.careless = true;
  study.prepared.add(...assets.map((a) => ({ ...a, from: undefined })));
  const warned = [];
  t.mock.method(console, "warn", (text) => warned.push(text));
  const source = openSource(storage, studyUid);
  await source.ready;
  for (const object of objects) await K.image(source, object);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /without `from`/);
  assert.ok(source.preparedStats.refused >= objects.length);
});

test("an image that is asked for while a stack or a volume is read comes before all that hasn't been begun", async () => {
  for (const action of ["studies.imageStackTexture", "studies.mprVolumeTexture"]) {
    const stored = await K.storedStudy(compressedStack({ slices: 40 }));
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)));
    const source = openSource(storage, studyUid);
    await source.ready;
    const asked = [];
    study.prepared.before = async (call, { kind, uid }) => {
      if (call !== "get" || kind !== "frames") return;
      asked.push(uid);
      await K.tick(5);
    };
    const all = source.wsRequest(action, { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, ...(action.includes("Stack") ? { sopInstanceUIDs: objects.map((o) => o.sop) } : { targetMaxDim: 2048 }) });
    await K.until(() => asked.length > 3, "the first reads");
    const before = asked.length;
    assert.ok(before <= 12, `${before} at once`);
    const last = objects.find((o) => !asked.includes(o.sop) && o === objects.at(-1)) || objects.at(-1);
    let isHere = false;
    const image = K.image(source, last).then(() => (isHere = true));
    const atAnswer = image.then(() => asked.length);
    await all;
    assert.ok(isHere);
    const place = asked.indexOf(last.sop);
    assert.ok(place <= before + 6, `${action}: the image came as number ${place} after ${before}`);
    assert.ok((await atAnswer) <= before + 12);
    assert.equal(new Set(asked).size, asked.length, "each once");
    source.close();
  }
});

// ---- taken back, replaced, removed, revoked ---------------------------------------------------------------------------------

// An image of several frames whose decoded frames are worth storing, `frames` of them in one asset.
async function clip({ levels, number = 1 }) {
  const T = await import("../src/testing/synthetic.js");
  const made = T.syntheticImage({ study: T.uid(900), series: T.uid(900, number), sop: T.uid(900, number, 1), number, seriesNumber: number, rows: 64, cols: 64, levels });
  return K.wasm.transcode(made.bytes, HTJ2K);
}

// The store's puts wait until `open()`.
function gateOf(prepared) {
  let open;
  const isOpen = new Promise((resolve) => (open = resolve));
  prepared.before = (call) => (call === "put" ? isOpen : undefined);
  return open;
}

const thumbOf = (source, { study, series, sop }) => source.wsRequest("studies.render", { studyInstanceUID: study, seriesInstanceUID: series, sopInstanceUID: sop, frameIndex: 0, viewportWidth: 220, viewportHeight: 120, format: "jpeg" });

// Every `from` that the viewer holds of the open study: what it was given, and what it has made and not offered yet.
function heldFrom(source, studyUid) {
  const { prepared, _indexes: indexes } = source._links.get(studyUid).link;
  const known = [...prepared._known.values()].filter((k) => k.asset).map((k) => k.asset.from);
  const looks = [...indexes.values()].filter((look) => look.index).map((look) => JSON.parse(look.name));
  const done = [...prepared._done.values()].map((text) => JSON.parse(text));
  return [...known, ...looks, ...done, ...[...prepared._slabs.values(), ...prepared._queue].map((held) => held.from)].flat();
}

test("what was made of bytes that the host has taken back is never offered, also when its content is called the same again", async () => {
  const stored = await K.storedStudy([await clip({ levels: [10, 20, 30, 40] })]);
  const { storage, study, studyUid, objects: [object] } = stored;
  study.prepared.takes = true;
  const openGate = gateOf(study.prepared);
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => study.prepared.offered.length === 1, "the first put, which waits");
  // Half of the frames, and a picture: the one isn't whole yet, the other waits for its turn.
  for (const k of [0, 1]) await K.image(source, object, k);
  await thumbOf(source, object);
  // The bytes were not the object's. The right ones come under the content that the host named before.
  const right = K.objectOf(await clip({ levels: [50, 60, 70, 80] }));
  study._item(object.sop).object = right;
  study.withdraw(object.sop);
  await K.until(() => source.instanceState(studyUid, object.sop).state === "arriving", "the withdrawal");
  await study.arrive(object.sop);
  await K.until(() => source.studyState(studyUid).done, "the right ones");
  for (const k of [2, 3, 0, 1]) assert.equal(K.middle(await K.image(source, right, k)), [50, 60, 70, 80][k]);
  await thumbOf(source, right);
  study.prepared.offered.length = 0;
  openGate();
  await K.until(() => ["index", "frames", "thumb"].every((kind) => study.prepared.offered.some((a) => a.key.kind === kind)), "what is made of the right ones");
  const expected = new Map((await K.preparedOf(stored)).map((a) => [a.key.kind, a]));
  for (const given of study.prepared.offered) {
    assert.deepEqual(given.from, expected.get(given.key.kind).from);
    if (given.key.kind !== "index") F.assertBytesEqual(new Uint8Array(given.bytes), new Uint8Array(expected.get(given.key.kind).bytes), given.key.kind);
  }
});

test("a volume that was being built when the host took its bytes back isn't offered, also when the content is called the same again", async () => {
  const bytes = (slopes) => F.enhancedVolume(K.wasm, { frames: 10, rows: 24, cols: 20, ts: HTJ2K, tilt: 20, slopes }).bytes;
  const stored = await K.storedStudy([bytes([1, 2])]);
  const { storage, study, studyUid, objects: [object] } = stored;
  study.prepared.takes = true;
  let meanwhile = null;
  const createWorker = () => {
    const worker = K.inProcessWorker()();
    const post = async (msg, transfer) => {
      const first = msg.op === "volumeFinish" && meanwhile;
      if (first) {
        meanwhile = null;
        await first();
      }
      worker.postMessage(msg, transfer);
    };
    return { postMessage: (msg, transfer) => void post(msg, transfer), addEventListener: (...args) => worker.addEventListener(...args), terminate: () => worker.terminate() };
  };
  const source = openSource(storage, studyUid, { createWorker });
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  let isDone = false;
  meanwhile = async () => {
    study._item(object.sop).object = { ...object, ...K.objectOf(bytes([2, 3])) };
    study.withdraw(object.sop);
    await K.until(() => source.instanceState(studyUid, object.sop).state === "arriving", "the withdrawal");
    await study.arrive(object.sop);
    await K.until(() => source.studyState(studyUid).done, "the right ones");
    isDone = true;
  };
  const got = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: object.series, targetMaxDim: 2048 });
  assert.ok(isDone);
  await K.until(() => study.prepared.offered.some((a) => a.key.kind === "volume"), "the volume");
  const expected = (await K.preparedOf(stored)).find((a) => a.key.kind === "volume");
  for (const given of study.prepared.offered.filter((a) => a.key.kind === "volume")) F.assertBytesEqual(new Uint8Array(given.bytes), new Uint8Array(expected.bytes), "the volume");
  assert.equal(got.texture.depth, expected.meta.texture.depth);
});

test("an answer of the store that was on its way when the host took the bytes back isn't taken for the new image", async () => {
  const stored = await K.storedStudy([await clip({ levels: [10, 20, 30, 40] })]);
  const { storage, study, studyUid, objects: [object] } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "frames"));
  study.prepared.careless = true; // what it has begun to give it goes on giving
  const source = openSource(storage, studyUid, { timing: { prepared: 60000 } });
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  let answer;
  let gets = 0;
  const { store } = study.prepared;
  const { get } = store;
  store.get = async (key, formats) => {
    if (key.kind !== "frames") return get(key, formats);
    const given = await get(key, formats);
    gets += 1;
    if (gets === 1) await new Promise((go) => (answer = go));
    return given;
  };
  const old = K.image(source, object);
  await K.until(() => answer, "the store is asked");
  const right = K.objectOf(await clip({ levels: [50, 60, 70, 80] }));
  study._item(object.sop).object = right;
  study.prepared.assets.clear();
  study.withdraw(object.sop);
  await K.until(() => source.instanceState(studyUid, object.sop).state === "arriving", "the withdrawal");
  await study.arrive(object.sop);
  await K.until(() => source.studyState(studyUid).done, "the right bytes");
  const now = K.image(source, right);
  await K.tick(30);
  answer();
  assert.deepEqual([K.middle(await now), K.middle(await old)], [50, 50]);
  // And it isn't said to have them: they are offered.
  for (const k of [1, 2, 3]) await K.image(source, right, k);
  await K.until(() => study.prepared.offered.some((a) => a.key.kind === "frames"), "the right frames are offered");
});

test("the same of an index: one that names an image that was taken back meanwhile isn't used, one of other images is", async () => {
  const stored = await K.storedStudy([await clip({ levels: [10, 20, 30, 40] }), await clip({ levels: [1, 2, 3, 4], number: 2 })]);
  const { storage, study, studyUid, objects: [object, other] } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "index"));
  study.prepared.careless = true;
  const given = [];
  const { store } = study.prepared;
  const { get } = store;
  store.get = async (key, formats) => {
    const asset = await get(key, formats);
    if (key.kind === "index") await new Promise((go) => given.push(go));
    return asset;
  };
  const source = openSource(storage, studyUid, { timing: { prepared: 60000, answer: 60000, layout: 20 } });
  await source.ready;
  await K.until(() => given.length === 2, "the store is asked for both");
  study._item(object.sop).object = K.objectOf(await clip({ levels: [50, 60, 70, 80] }));
  study.prepared.assets.clear();
  study.withdraw(object.sop);
  await study.arrive(object.sop);
  await K.tick(30);
  given.forEach((go) => go());
  await K.until(() => source.studyState(studyUid).done, "the study");
  const { link } = source._links.get(studyUid);
  assert.equal(link.indexOf(object.series), null);
  assert.ok(link.indexOf(other.series));
  assert.equal(K.middle(await K.image(source, object)), 50);
});

test("an image that is replaced or removed: nothing that was prepared from it is kept, offered or asked of the host", async () => {
  for (const what of ["replaced", "removed", "failed"]) {
    const stored = await K.storedStudy(compressedStack());
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind !== "thumb"));
    const openGate = gateOf(study.prepared);
    const source = openSource(storage, studyUid);
    await source.ready;
    await K.until(() => source.studyState(studyUid).done, "the study");
    const [first, second] = objects;
    for (const object of objects) await K.image(source, object);
    await thumbOf(source, second); // is being put, for as long as the gate is closed
    await thumbOf(source, first);
    assert.ok(heldFrom(source, studyUid).some((f) => f.sop === first.sop), "something is held");
    const images = objects.map(({ sop }) => ({ sop, frames: 1 }));
    const view = () => ({ panes: [{ studyUid, series: first.series, images, shown: [{ image: 0, frame: 0 }] }], pictures: [{ studyUid, sop: first.sop, frame: 0, frames: 1 }] });
    if (what === "replaced") study.replace({ ...first, ...K.objectOf(K.wasm.transcode(F.gridStack(K.wasm, { value: () => 77 })[0].bytes, HTJ2K)) });
    else if (what === "removed") study.remove(first.sop);
    else study.fail(first.sop, { retrying: false });
    await K.until(() => source.instanceState(studyUid, first.sop).state !== "complete", what);
    assert.deepEqual(heldFrom(source, studyUid).filter((f) => f.sop === first.sop), [], what);
    const before = study.prepared.offered.length;
    openGate();
    source.demand(view);
    await K.tick(150);
    assert.deepEqual(study.prepared.offered.slice(before).filter((a) => a.from.some((f) => f.sop === first.sop)), [], what);
    const named = study.demands.flat().filter((item) => item.sop === first.sop);
    if (what === "replaced") assert.equal(named.length, 1, "the new one is what the pane waits for");
    else {
      assert.deepEqual(study.demands.flat(), [], `${what}: nothing is to come`);
      await assert.rejects(K.image(source, first), { code: "DV_STORAGE_FAILED" });
    }
    // The others are still opened from what was prepared from them.
    const { frames } = source.preparedStats;
    assert.equal(K.middle(await K.image(source, second, 0, { targetMaxDim: 4096 })), K.middle(await K.image(source, second)));
    assert.ok(source.preparedStats.frames >= frames);
    source.close();
  }
});

test("a study that is revoked: nothing prepared is shown, offered or kept any more, and nothing is asked for", async () => {
  const stored = await K.storedStudy([await clip({ levels: [10, 20, 30, 40] }), await clip({ levels: [50, 60, 70, 80], number: 2 })]);
  const { storage, study, studyUid, objects: [first, second] } = stored;
  const assets = await K.preparedOf(stored);
  study.prepared.add(...assets.filter((a) => a.key.kind === "frames" && a.key.uid === first.sop));
  let answer;
  const asked = new Promise((resolve) => {
    study.prepared.before = (call, key) => {
      if (call !== "get" || key.uid !== first.sop) return undefined;
      resolve();
      return new Promise((go) => (answer = go));
    };
  });
  const source = openSource(storage, studyUid);
  await source.ready;
  await K.until(() => source.studyState(studyUid).done, "the study");
  for (const k of [0, 1, 2]) await K.image(source, second, k);
  const third = K.objectOf(await clip({ levels: [1, 2], number: 3 }));
  study.list([third]);
  await K.until(() => source.instanceState(studyUid, third.sop), "one that is to come");
  source.demand(() => ({ panes: [{ studyUid, series: third.series, images: [{ sop: third.sop, frames: 2 }], shown: [{ image: 0, frame: 0 }] }] }));
  await K.until(() => study.demands.length, "the demand");
  const { link } = source._links.get(studyUid);
  const image = K.image(source, first).then(() => "shown", (error) => error.code);
  const picture = thumbOf(source, second).catch(() => null);
  await asked;
  const offered = study.prepared.offered.length;
  const gets = study.prepared.asked.length;
  study.revoke();
  answer();
  assert.equal(await image, "LOCAL_SOURCE_CLOSED");
  await picture;
  await K.tick(60);
  assert.deepEqual([study.prepared.offered.length, study.prepared.asked.length], [offered, gets]);
  assert.deepEqual(study.demands.at(-1), []);
  const { prepared } = link;
  assert.deepEqual([prepared._known.size, prepared._slabs.size, prepared._queue.length, prepared._done.size, prepared._held, link._indexes.size, link.wanted.size, link.wantedSeries.size, link.awaited.size], [0, 0, 0, 0, 0, 0, 0, 0, 0]);
  source.demand(() => ({ panes: [{ studyUid, series: third.series, images: [{ sop: third.sop, frames: 2 }], shown: [{ image: 0, frame: 0 }] }] }));
  await K.tick(120);
  assert.deepEqual(study.demands.at(-1), []);
  assert.equal(storage.disk.openHandles(), 0);
});

// ---- without a decode worker ----

const none = () => {
  throw new Error("blocked");
};
// One that is made and never says a word.
const silent = () => ({ postMessage() {}, addEventListener() {}, terminate() {} });

for (const [what, createWorker] of [["can't be started", none], ["never come", silent]]) {
  test(`everything prepared and the decode workers ${what}: the study opens, with its images, pictures and volume`, async () => {
    const stored = await K.storedStudy(compressedStack());
    const { storage, study, studyUid, objects } = stored;
    study.prepared.add(...(await K.preparedOf(stored)));
    const source = openSource(storage, studyUid, { createWorker });
    await source.ready;
    await K.until(() => source.studyState(studyUid).done, "the study");
    for (const object of objects) assert.ok((await K.image(source, object)).dataBytes.length > 0);
    const volume = await source.wsRequest("studies.mprVolumeTexture", { studyInstanceUID: studyUid, seriesInstanceUID: objects[0].series, targetMaxDim: 2048 });
    assert.ok(volume.dataBytes.length > 0);
    assert.equal(study.calls.readable, 0);
  });
}

test("an index and nothing else, and no decode worker: the study opens, an image says what is missing, and is none the worse", async () => {
  const stored = await K.storedStudy(compressedStack());
  const { storage, study, studyUid, objects } = stored;
  study.prepared.add(...(await K.preparedOf(stored)).filter((a) => a.key.kind === "index"));
  let make = none;
  const source = openSource(storage, studyUid, { createWorker: (...args) => make(...args) });
  await source.ready;
  await assert.rejects(K.image(source, objects[0]), { code: "DV_WORKERS_UNAVAILABLE" });
  assert.notEqual(source.instanceState(studyUid, objects[0].sop).state, "failed");
  make = K.inProcessWorker(); // the line is back
  assert.equal((await K.until(() => K.image(source, objects[0]).catch(() => null))).texture.width, 16);
});

test("nothing prepared, or nothing here yet, and no decode worker: the opening says so", async () => {
  const stored = await K.storedStudy(compressedStack());
  await assert.rejects(openSource(stored.storage, stored.studyUid, { createWorker: none }).ready, { code: "DV_WORKERS_UNAVAILABLE" });
  const coming = K.listedStudy();
  await assert.rejects(openSource(coming.storage, coming.studyUid, { createWorker: none }).ready, { code: "DV_WORKERS_UNAVAILABLE" });
});

for (const [what, createWorker] of [["can't be started", none], ["never come", silent]]) {
  test(`one series prepared, one not, and the decode workers ${what}: the first is there, the other is said to be missing`, async () => {
    const stored = await K.storedStudy(compressedStack());
    const { storage, study, studyUid, objects } = stored;
    const assets = await K.preparedOf(stored);
    const [first] = objects;
    const other = `${first.series}.77`;
    const second = { ...first, sop: `${first.sop}.77`, series: other, header: { ...first.header, "00080018": { vr: "UI", Value: [`${first.sop}.77`] }, "0020000E": { vr: "UI", Value: [other] } } };
    study.list([second]);
    await study.arrive(second.sop);
    study.prepared.add(...assets);
    const source = openSource(storage, studyUid, { createWorker, timing: { layout: 50 } });
    await source.ready;
    assert.ok((await K.image(source, first)).dataBytes.length > 0);
    const state = () => source.instanceState(studyUid, second.sop);
    assert.equal(state().state, "arriving");
    if (createWorker === silent) return; // given up after a minute
    const { state: now, error } = await K.until(() => state().error && state(), "what is missing");
    assert.deepEqual([now, error.retrying, error.code], ["failed", true, "DV_WORKERS_UNAVAILABLE"]);
    assert.match(error.message, /^no decode worker could be started/);
    const { failures } = source.studyState(studyUid);
    assert.deepEqual(failures.map((f) => f.code), ["DV_WORKERS_UNAVAILABLE"]);
  });
}

test("an asset that was passed over for a slow store is named as that from then on, also when it is used later", async () => {
  const { PreparedAssets } = await import("../src/core/storage/prepared.js");
  const stored = await K.storedStudy([F.colourClip(K.wasm, { frames: 3, rows: 32, cols: 40, ts: HTJ2K }).bytes]);
  const asset = (await K.preparedOf(stored)).find((a) => a.key.kind === "frames");
  const [{ SOPInstanceUID: sop, ...metadata }] = (await K.metadata(openSource(stored.storage, stored.studyUid), stored.studyUid)).series[0].instances;
  let answer;
  const held = new Promise((resolve) => (answer = resolve));
  const get = async () => (await held, { ...asset, readable: { kind: "bytes", bytes: new Uint8Array(asset.bytes) } });
  const timing = { prepared: 20, again: 1e6, answer: 1e6 };
  const prepared = new PreparedAssets({ store: { get }, timing });
  const frame = (k) => prepared.frame(sop, asset.meta, k, { metadata }, () => asset.from);
  const missed = () => [...prepared.passedOver.values()];
  assert.equal(await frame(0), null, "late");
  assert.deepEqual(missed(), [asset.key]);
  // The quiet time ends between two requests for one frame: the first is read from the file, the second comes from the store.
  timing.prepared = 60000;
  prepared._quietUntil = 0;
  answer();
  assert.ok(await frame(0));
  assert.ok(await frame(1));
  assert.equal(prepared.stats.frames, 2);
  assert.deepEqual(missed(), [asset.key]);
});
