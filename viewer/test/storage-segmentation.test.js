// Segmentations, contours, surfaces, slide annotations and parametric maps of a study in a host's storage (src/core/storage/storage-source.js): the source says
// that it can show them, and what it reads of them is what the file says, also of a series that was laid out from its prepared index.
// The viewer over it: test/ui/storage-segments.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

let K, S;
const open = new Set();
test.before(async () => {
  K = await import("./storage-kit.mjs");
  S = await import("./segmentation-fixtures.mjs");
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

const plain = (value) => JSON.parse(JSON.stringify(value));
const isThere = (n) => assert.ok(n > 0, "the fixture has something in it");

// What is stored, with the actions that read it and what each has to answer.
const KINDS = {
  "a segmentation": () => {
    const bytes = S.segFile("binary");
    return {
      files: [...S.sourceImages(K.wasm, "ct").map((f) => f.bytes), bytes], bytes,
      async check(ask) {
        const described = await ask("studies.segmentation");
        assert.deepEqual(plain(described), plain(K.wasm.readSegmentation(bytes).describe()));
        const { frames } = await ask("studies.segmentationFrames", { frames: [0] });
        assert.equal(frames[0].index, 0);
        isThere(frames[0].crop.data.filter(Boolean).length);
      },
    };
  },
  "a parametric map": () => {
    const bytes = K.F.repoFile("pm/integer.dcm");
    return {
      files: [...S.sourceImages(K.wasm, "ct").map((f) => f.bytes), bytes], bytes,
      async check(ask) {
        const described = await ask("studies.parametricMap");
        assert.deepEqual(plain(described), plain(K.wasm.readParametricMap(bytes).describe()));
        const { frames } = await ask("studies.parametricMapFrames", { map: 0, frames: [0], shrink: 0 });
        assert.deepEqual([frames[0].index, frames[0].width, frames[0].height], [0, S.SIZE.columns, S.SIZE.rows]);
        isThere(frames[0].values.filter((v) => v > 0).length);
      },
    };
  },
  "a structure set": () => {
    const { bytes } = S.ballStructures(K.wasm);
    return {
      files: [...S.ballImages(K.wasm).map((f) => f.bytes), bytes], bytes,
      async check(ask) {
        const { points } = await ask("studies.structureSet");
        isThere(points.length);
        assert.deepEqual([...points], [...K.wasm.readStructureSet(bytes).points]);
      },
    };
  },
  surfaces: () => {
    const bytes = S.ballSurfaces(K.wasm);
    return {
      files: [...S.ballImages(K.wasm).map((f) => f.bytes), bytes.bytes || bytes], bytes: bytes.bytes || bytes,
      async check(ask) {
        const { points, triangles } = await ask("studies.surfaces");
        isThere(points.length);
        isThere(triangles.length);
        const read = K.wasm.readSurfaceSegmentation(bytes.bytes || bytes);
        assert.deepEqual([[...points], [...triangles]], [[...read.points], [...read.triangles]]);
      },
    };
  },
  "slide annotations": () => {
    const { bytes, dots } = S.slideAnnotations(K.wasm, { slide: [{ sop: "1.2.826.0.1.3680043.10.1561.94.1.1" }], study: "1.2.826.0.1.3680043.10.1561.94" });
    return {
      files: [bytes], bytes,
      async check(ask) {
        const { points } = await ask("studies.annotations");
        assert.ok(points.length > dots.length);
      },
    };
  },
};

for (const [name, make] of Object.entries(KINDS)) {
  for (const isPrepared of [false, true]) {
    test(`${name} in a storage is read${isPrepared ? ", its series laid out from the prepared index" : ""}`, async () => {
      const { files, bytes, check } = make();
      const stored = await K.storedStudy(files);
      const { storage, study, studyUid } = stored;
      if (isPrepared) study.prepared.add(...(await K.preparedOf(stored)));
      const source = openSource(storage, studyUid);
      await source.ready;
      await K.until(() => source.studyState(studyUid).done, "the study");
      if (isPrepared) {
        isThere(source.preparedStats.index);
        assert.equal(study.calls.readable, 0, "no file was asked for yet");
      }
      const { series, sop } = K.objectOf(bytes);
      await check((action, more) => source.wsRequest(action, { studyInstanceUID: studyUid, seriesInstanceUID: series, sopInstanceUID: sop, ...more }));
    });
  }
}

test("the source says that it can show segmentations and parametric maps", async () => {
  const { storage, studyUid } = K.listedStudy();
  const source = openSource(storage, studyUid);
  await source.ready;
  for (const c of ["segmentations", "parametricMaps"]) assert.equal(source.can(c), true, c);
});

// The storage source is the local one over other files: what that one can show, this one has to say too.
test("what a storage can't do that local files can is `render` alone", async () => {
  const [{ LOCAL_CAPABILITIES }, { STORAGE_CAPABILITIES }] = await Promise.all([import("../src/core/decode/wasm-source.js"), import("../src/core/storage/storage-source.js")]);
  assert.deepEqual(LOCAL_CAPABILITIES.filter((c) => !STORAGE_CAPABILITIES.includes(c)), ["render"]);
  assert.deepEqual(STORAGE_CAPABILITIES.filter((c) => !LOCAL_CAPABILITIES.includes(c)), []);
});
