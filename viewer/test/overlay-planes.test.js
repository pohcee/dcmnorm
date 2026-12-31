// The overlay planes of an image (groups 6000 to 601E): what the header says of them, their pixels from local files and from a host's storage, and which are
// on. Over the images: test/ui/overlay-planes.spec.js.
const test = require("node:test");
const assert = require("node:assert/strict");

const { OverlayPlanes, planesOf, boxOf, reduced } = require("../src/viewer/overlay-planes.js");

let K, F, wasm, files, W, Worker;
const open = new Set();
test.before(async () => {
  K = await import("./storage-kit.mjs");
  ({ F, wasm } = K);
  W = await import("../src/core/decode/wasm-source.js");
  Worker = await import("../src/core/decode/decode-worker.js");
  files = F.overlayVariations(wasm);
});
test.afterEach(() => {
  for (const source of open) source.close();
  open.clear();
});

async function local(...kinds) {
  const list = kinds.flatMap((kind) => files[kind]);
  const source = W.createWasmSource({ files: list.map((f) => new F.MemFile(f.bytes, f.name)), workers: 1, createWorker: () => Worker.createInProcessWorker(Worker.createDecodeHandler(F.memEnv(wasm))) });
  open.add(source);
  const { patients } = await source.ready;
  source.selectPatient(patients[0].patientKey);
  return source;
}
async function stored(...kinds) {
  const { storage, studyUid } = await K.storedStudy(kinds.flatMap((kind) => files[kind]).map((f) => f.bytes));
  const source = K.openSource(storage, studyUid);
  open.add(source);
  return source;
}

const ask = (source, { sop, series }, frames) => source.wsRequest("studies.overlays", { studyInstanceUID: F.STUDY_OVERLAY, seriesInstanceUID: series, sopInstanceUID: sop, frames });
const boxes = ({ planes }) => planes.map((plane) => plane.frames.map((bits) => {
  const box = bits && boxOf({ ...plane, bits });
  return box && { rows: [plane.origin[0] - 1 + box.y, plane.origin[0] - 1 + box.y + box.h], cols: [plane.origin[1] - 1 + box.x, plane.origin[1] - 1 + box.x + box.w] };
}));

for (const [name, from] of [["local files", () => local], ["a host's storage", () => stored]]) {
  test(`the pixels of each kind of plane, from ${name}`, async () => {
    const { wide, tall, moving } = F.PLANES;
    const source = await from()("separate", "embedded", "frames", "colour");
    assert.equal(source.can("overlays"), true);
    const separate = await ask(source, files.separate[1], [0]);
    assert.deepEqual(boxes(separate), [[wide], [tall]]);
    assert.deepEqual(separate.planes.map(({ group, label, isEmbedded }) => [group, label, isEmbedded]), [[0x6000, "Scale", false], [0x6002, null, false]]);
    const embedded = await ask(source, files.embedded[0], [0]);
    assert.deepEqual(boxes(embedded), [[wide], [tall]]);
    assert.deepEqual(embedded.planes.map((plane) => plane.isEmbedded), [true, true]);
    assert.deepEqual(boxes(await ask(source, files.frames[0], [0, 1, 2, 3])), [[moving(0), moving(1), moving(2), null]]);
    assert.deepEqual(boxes(await ask(source, files.frames[0], [2])), [[moving(2)]]);
    assert.deepEqual(boxes(await ask(source, files.colour[0], [0])), [[wide]]);
  });
}

test("planes inside compressed pixels, and an image's own values without them", async () => {
  const source = await local("compressed");
  const { wide, tall } = F.PLANES;
  assert.deepEqual(boxes(await ask(source, files.compressed[0], [0])), [[wide], [tall]]);
  for (const kind of ["embedded", "compressed"]) {
    const from = kind === "compressed" ? source : await local(kind);
    const { sop, series } = files[kind][0];
    const { texture, dataBytes } = await from.wsRequest("studies.imageTexture", { studyInstanceUID: F.STUDY_OVERLAY, seriesInstanceUID: series, sopInstanceUID: sop });
    assert.equal(texture.width, 64);
    assert.ok(new Uint16Array(dataBytes.slice().buffer).every((v) => v === 0), `${kind}: the bits of a plane are no part of a pixel's value`);
  }
});

test("the picture has the first plane unless it is asked for without", async () => {
  const source = await local("separate");
  const { sop, series } = files.separate[0];
  const picture = async (more) => {
    const { dataBytes } = await source.wsRequest("studies.render", { studyInstanceUID: F.STUDY_OVERLAY, seriesInstanceUID: series, sopInstanceUID: sop, viewportWidth: 64, viewportHeight: 64, format: "png", ...more });
    return Buffer.from(dataBytes).toString("base64");
  };
  const [byDefault, first, second, none] = [await picture({}), await picture({ overlayIndex: 0 }), await picture({ overlayIndex: 1 }), await picture({ showOverlays: false })];
  assert.equal(byDefault, first);
  assert.equal(new Set([first, second, none]).size, 3);
});

test("what a header says: its planes by group, their names, and what isn't one", () => {
  const says = (header) => planesOf(header).map(({ group, name }) => [group, name]);
  assert.deepEqual(says({ OverlayRows: 8, OverlayLabel: "Scale", "60020010": 8, "60020022": "by hand", "601E0010": [8] }), [[0x6000, "Scale"], [0x6002, "by hand"], [0x601e, "Overlay 3"]]);
  assert.deepEqual(says({ OverlayRows: 8, OverlayLabel: "A", "60020010": 8, "60021500": "A" }), [[0x6000, "A · 1/2"], [0x6002, "A · 2/2"]]);
  assert.deepEqual(says({ OverlayRows: 0, "60000022": "x" }), []);
  assert.deepEqual(says(null), []);
  assert.equal(planesOf({ OverlayRows: 8, OverlaySubtype: "ACTIVE IMAGE AREA" })[0].isActiveArea, true);
});

test("a reduced picture keeps a line of one pixel", () => {
  const [rows, columns] = [16, 16];
  const bits = new Uint8Array(32);
  for (let y = 2; y < 14; y++) bits[(y * columns + 5) >> 3] |= 1 << ((y * columns + 5) & 7);
  const box = boxOf({ bits, rows, columns });
  assert.deepEqual(box, { x: 5, y: 2, w: 1, h: 12 });
  const { w, h, data } = reduced({ bits, columns }, box, 4);
  assert.deepEqual([w, h, [...data]], [1, 3, [1, 1, 1]]);
  assert.equal(boxOf({ bits: new Uint8Array(32), rows, columns }), null);
});

test("on or off: the reader's choice for the series, else their setting, else the host's", async () => {
  const kept = new Map();
  const storage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
  let host = true;
  globalThis.DV.viewerConfig = { overlayPlanes: () => host };
  try {
    const planes = new OverlayPlanes({ source: null, storage: () => storage });
    const at = { study: "1", series: "2", group: 0x6000 };
    let told = 0;
    planes.on(() => { told += 1; });
    assert.equal(planes.isOn(at), true);
    assert.equal(planes.isOn({ ...at, isActiveArea: true }), false, "it covers the image");
    host = false;
    planes.settingsChanged();
    assert.equal(planes.isOn(at), false);
    planes.showAtFirst(true);
    assert.equal(planes.isOn(at), true, "the reader's own setting wins");
    planes.setOn(at, false);
    assert.deepEqual([planes.isOn(at), planes.isOn({ ...at, series: "3" }), planes.isOn({ ...at, group: 0x6002 })], [false, true, true]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(told, 1, "once for what came together");
    planes.close();
  } finally {
    delete globalThis.DV.viewerConfig;
  }
});

test("a cine's planes are read some frames at a time and ahead; an image's once; a failure is said", async () => {
  const asked = [];
  let fails = false;
  const bits = Uint8Array.of(1);
  const source = {
    can: (what) => what === "overlays",
    async wsRequest(_, { sopInstanceUID, frames }) {
      asked.push([sopInstanceUID, frames[0], frames.length]);
      if (fails) throw new Error("no");
      return { frames, planes: [{ group: 0x6000, rows: 1, columns: 1, origin: [1, 1], isEmbedded: false, frames: frames.map((k) => (k === 3 ? null : bits)) }] };
    },
  };
  const planes = new OverlayPlanes({ source, storage: () => ({ getItem: () => null }) });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const cine = { SOPInstanceUID: "c", SeriesInstanceUID: "2", NumberOfFrames: "40", OverlayRows: 1, NumberOfFramesInOverlay: "40" };
    assert.deepEqual(planes.shownFor("1", cine, 2), [], "not read yet");
    await planes.readyFor("1", cine, 2);
    assert.equal(planes.shownFor("1", cine, 2).length, 1);
    assert.equal(planes.shownFor("1", cine, 3).length, 0);
    assert.equal(planes.reasonOf("1", cine, 3, 0x6000), "", "a frame without it is no fault");
    assert.deepEqual(asked, [["c", 0, 16], ["c", 16, 16]]);
    const one = { SOPInstanceUID: "o", SeriesInstanceUID: "2", NumberOfFrames: "40", OverlayRows: 1 };
    for (const frame of [0, 20, 39]) await planes.readyFor("1", one, frame);
    assert.deepEqual(asked.slice(2), [["o", 0, 1]]);
    fails = true;
    const bad = { SOPInstanceUID: "b", SeriesInstanceUID: "2", OverlayRows: 1 };
    await assert.rejects(planes.readyFor("1", bad, 0), /could not be read/);
    assert.notEqual(planes.reasonOf("1", bad, 0, 0x6000), "");
    planes.setOn({ study: "1", series: "2", group: 0x6000 }, false);
    asked.length = 0;
    assert.deepEqual(planes.shownFor("1", { ...cine, SOPInstanceUID: "d" }, 0), []);
    assert.deepEqual(asked, [], "what is off isn't read");
  } finally {
    console.warn = warn;
    planes.close();
  }
});
