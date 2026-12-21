// The headless preparer (src/prepare/) in a page that shows nothing, with its own module workers over the browser's
// private file system (OPFS): every asset is, byte for byte, what the viewer's own source makes of the plain file in
// this browser; no global is left behind; no file stays locked after the jobs, after an abandoned run or after close;
// and a worker whose script or module doesn't load is no item's fault.
const { test, expect } = require("@playwright/test");

const HTJ2K = "1.2.840.10008.1.2.4.201";
const J2K = "1.2.840.10008.1.2.4.90";

let studies;
test.beforeAll(async () => {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const local = F.makeLocalFixtures(wasm).find((f) => f.sop === `${F.STUDY_A1}.2.1`);
  const files = {
    grey: { ...local, bytes: wasm.transcode(local.bytes, J2K) },
    colour: F.colourClip(wasm, { frames: 3, rows: 48, cols: 64, ts: HTJ2K }),
    tilted: F.enhancedVolume(wasm, { frames: 12, rows: 64, cols: 48, tilt: 20, ts: HTJ2K, slopes: [1, 2] }),
    lut: { bytes: F.repoFile("dx2.dcm") },
    // A colour JPEG baseline cine: its frames as this browser's decode of them (the browser's JPEG decoder where faithful).
    jpegCine: F.colourClip(wasm, { frames: 3, rows: 48, cols: 64, ts: "1.2.840.10008.1.2.4.50" }),
    // 12-bit grey JPEG extended (dcmnorm-wasm's decode: the browser's is 8-bit only).
    jpegExtended: { bytes: F.repoFile("ct_jpeg_extended_12bit_3f.dcm") },
  };
  studies = Object.entries(files).map(([name, { bytes }]) => {
    const flat = JSON.parse(wasm.readJson(bytes));
    const dicom = JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
    for (const tag of Object.keys(dicom)) if (tag.startsWith("0002") || tag === "7FE00010") delete dicom[tag];
    const state = {
      sop: flat.SOPInstanceUID,
      series: flat.SeriesInstanceUID,
      sopClass: flat.SOPClassUID,
      transferSyntax: flat.TransferSyntaxUID,
      frames: Number(flat.NumberOfFrames) || 1,
      size: bytes.length,
      header: "ready",
      bytes: "complete",
      content: name,
      headerContent: "h",
    };
    return { name, state, dicom, study: flat.StudyInstanceUID, base64: Buffer.from(bytes).toString("base64") };
  });
});

test.beforeEach(async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "reads the source modules, which a built site does not have");
  await page.goto(`${process.env.DV_UITEST_WEB}/package.json`);
  await page.evaluate(
    async ({ studies, origin }) => {
      const bytesOf = (base64) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const kit = { origin, studies: studies.map((s) => ({ ...s, bytes: bytesOf(s.base64) })) };
      kit.plan = (preparer, { state, dicom }) =>
        preparer.plan([state], [{ sop: state.sop, dicom }], "complete");
      kit.root = await navigator.storage.getDirectory();
      const before = new Set(Object.getOwnPropertyNames(window));
      const ended = { workers: 0, terminated: 0 };
      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(...args) {
          super(...args);
          ended.workers += 1;
        }
        terminate() {
          ended.terminated += 1;
          super.terminate();
        }
      };
      kit.ended = ended;
      kit.prepare = await import(`${origin}/src/prepare/index.js`);
      // A study's handle over two parts of one file.
      kit.handleOf = async ({ name, state, dicom, bytes }) => {
        const handle = await kit.root.getFileHandle(name, { create: true });
        const out = await handle.createWritable();
        await out.write(bytes);
        await out.close();
        const half = Math.floor(bytes.length / 2);
        const part = (at, end) => ({ at, handle, offset: at, length: end - at });
        const parts = [part(0, half), part(half, bytes.length)];
        return {
          snapshot: async () => ({ revision: 1, listing: "complete", instances: [state] }),
          async *headers() {
            yield { sop: state.sop, dicom };
          },
          readable: async () => ({ kind: "parts", size: bytes.length, parts }),
        };
      };
      kit.removeAll = async () => {
        const locked = [];
        const names = [];
        for await (const name of kit.root.keys()) names.push(name);
        for (const name of names) {
          await kit.root.removeEntry(name).catch((error) => locked.push(`${name}: ${error.name}`));
        }
        return locked;
      };
      kit.newGlobals = () => Object.getOwnPropertyNames(window).filter((name) => !before.has(name) && name !== "kit");
      window.kit = kit;
    },
    { studies, origin: process.env.DV_UITEST_WEB }
  );
});

test("every asset is what the viewer's source makes of the plain file", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const P = kit.prepare;
    const preparer = P.createPreparer({ workers: 2 });
    const made = [];
    for (const study of kit.studies) {
      const handle = await kit.handleOf(study);
      const items = kit.plan(preparer, study);
      const assets = await Promise.all(items.map((item) => preparer.run(item, { handle })));
      made.push({ study, items, assets: assets.flat() });
    }
    const out = { globals: kit.newGlobals(), locked: await kit.removeAll(), kinds: {}, sizes: [], differ: [] };
    preparer.close();
    out.ended = { ...kit.ended };

    const { createWasmSource } = await import(`${kit.origin}/src/core/decode/wasm-source.js`);
    for (const { study, items, assets } of made) {
      const { sop, series } = study.state;
      const planned = items.flatMap((i) => i.produces);
      const isPlanned = ({ key, bytes }, asset) =>
        bytes === asset.bytes.byteLength && JSON.stringify(key) === JSON.stringify(asset.key);
      out.sizes.push(planned.every((p, i) => isPlanned(p, assets[i])));
      out.kinds[study.name] = assets.map((a) => a.key.kind).sort();
      const source = createWasmSource({ files: [new File([study.bytes], "f")], workers: 1, frameIndexCache: false });
      const { patients } = await source.ready;
      source.selectPatient(patients[0].patientKey);
      const of = { studyInstanceUID: study.study, seriesInstanceUID: series, sopInstanceUID: sop };
      const ask = async (action, more) => (await source.wsRequest(action, { ...of, ...more })).dataBytes;
      const asBytes = (v) => new Uint8Array(v.buffer || v, v.byteOffset || 0, v.byteLength);
      const compare = (what, a, b) => {
        const [x, y] = [a, b].map(asBytes);
        if (x.length !== y.length || x.some((v, i) => v !== y[i])) out.differ.push(`${study.name}: ${what}`);
      };
      const index = P.decodeIndex(...assets.filter((a) => a.key.kind === "index").flatMap((a) => [a.meta, a.bytes]));
      for (const asset of assets) {
        const { kind } = asset.key;
        if (kind === "thumb") {
          const picture = { frameIndex: 0, format: "jpeg", viewportWidth: 220, viewportHeight: 120 };
          compare(kind, P.decodeThumb(asset.meta, asset.bytes).dataBytes, await ask("studies.render", picture));
        }
        if (kind === "volume") {
          const asked = await ask("studies.mprVolumeTexture", { targetMaxDim: 2048 });
          compare(kind, P.decodeVolume(asset.meta, asset.bytes).dataBytes, asked);
        }
        for (let k = asset.meta.first; kind === "frames" && k < asset.meta.first + asset.meta.count; k += 1) {
          const [offset, length] = P.frameRange(asset.meta, k);
          const { values } = index.instances[0].frameIndex;
          const frame = P.decodeFrame(asset.meta, k, asset.bytes.slice(offset, offset + length), { values });
          // The source gives a colour frame as it decodes; a texture of it has an alpha of 255.
          const given = asBytes(await ask("studies.imageTexture", { frameIndex: k }));
          const isRgb = given.length * 4 === frame.dataBytes.length * 3;
          const rgbaAt = (_, i) => (i % 4 === 3 ? 255 : given[(i >> 2) * 3 + (i % 4)]);
          compare(`frame ${k}`, frame.dataBytes, isRgb ? Uint8Array.from(frame.dataBytes, rgbaAt) : given);
        }
      }
      source.close();
    }
    return out;
  });
  expect(result.globals).toEqual([]);
  expect(result.locked).toEqual([]);
  expect(result.ended.workers).toBeGreaterThanOrEqual(2);
  expect(result.ended.terminated).toBe(result.ended.workers);
  expect(result.sizes).toEqual([true, true, true, true, true, true]);
  expect(result.differ).toEqual([]);
  expect(result.kinds).toEqual({
    grey: ["frames", "index", "thumb"],
    colour: ["frames", "index", "thumb"],
    tilted: ["frames", "index", "thumb", "volume"],
    lut: expect.arrayContaining(["index", "thumb"]),
    jpegCine: ["frames", "index", "thumb"],
    jpegExtended: ["frames", "index", "thumb"],
  });
});

test("an abandoned run rejects at once, and it and close leave no file locked", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const preparer = kit.prepare.createPreparer({ workers: 2 });
    const study = kit.studies.find((s) => s.name === "tilted");
    const handle = await kit.handleOf(study);
    const items = kit.plan(preparer, study);
    const codes = [];
    for (const wait of [0, 20, 60, 120]) {
      const controller = new AbortController();
      const { signal } = controller;
      const runs = items.map((item) => preparer.run(item, { handle, signal }).then(() => "made", (e) => e.name));
      await new Promise((r) => setTimeout(r, wait));
      controller.abort();
      codes.push(...(await Promise.all(runs)));
    }
    const again = await Promise.all(items.map((item) => preparer.run(item, { handle })));
    const closing = preparer.run(items[0], { handle }).then(() => "made", (e) => e.code);
    preparer.close();
    const closed = await closing;
    // A worker's end is not awaited: its files are free soon after.
    let locked = await kit.removeAll();
    for (let i = 0; i < 50 && locked.length; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      locked = await kit.removeAll();
    }
    return {
      codes: [...new Set(codes)].filter((c) => c !== "made"),
      again: again.flat().length,
      items: items.flatMap((i) => i.produces).length,
      closed,
      locked,
      ended: kit.ended,
    };
  });
  expect(result.codes).toEqual(["AbortError"]);
  expect(result.again).toBe(result.items);
  expect(result.closed).toBe("LOCAL_SOURCE_CLOSED");
  expect(result.locked).toEqual([]);
  expect(result.ended.terminated).toBe(result.ended.workers);
});

test("a worker whose dcmnorm-wasm doesn't load is no item's fault; the next run has another", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const { moduleWorkerFactory } = await import(`${kit.origin}/src/core/decode/module-worker.js`);
    const noWasm = moduleWorkerFactory({ wasmModuleUrl: `${kit.origin}/not-there.js` });
    const noScript = () => new Worker(`${kit.origin}/not-there.js`, { type: "module" });
    const working = moduleWorkerFactory();
    let factory = noWasm;
    const createWorker = () => factory();
    const preparer = kit.prepare.createPreparer({ workers: 2, createWorker });
    const study = kit.studies.find((s) => s.name === "tilted");
    const handle = await kit.handleOf(study);
    const items = kit.plan(preparer, study);
    const run = (item) => preparer.run(item, { handle }).then(() => "made", (e) => e.code);
    const codes = [];
    for (const item of items) codes.push(await run(item));
    factory = noScript;
    for (const item of items) codes.push(await run(item));
    const workers = kit.ended.workers;
    factory = working;
    const made = [];
    for (const item of items) made.push(await run(item));
    preparer.close();
    return { codes: [...new Set(codes)], made: [...new Set(made)], workers, items: items.length };
  });
  expect(result.codes).toEqual(["DV_WORKERS_UNAVAILABLE"]);
  expect(result.made).toEqual(["made"]);
  expect(result.workers).toBeLessThanOrEqual(2 * 2 * result.items);
});
