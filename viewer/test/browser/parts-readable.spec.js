// The "parts" WorkerReadable over the browser's private file system (OPFS), read by the viewer's own decode workers: the
// bytes are the plain file's, and no file stays locked after the job, after closeReadable or after the worker's end.
const { test, expect } = require("@playwright/test");

const MODULES = {
  wasmSource: "src/core/decode/wasm-source.js",
  pool: "src/core/decode/decode-pool.js",
  readable: "src/core/providers/worker-readable.js",
  worker: "src/core/decode/decode-worker.js",
};

let study;
test.beforeAll(async () => {
  const F = await import("../fixtures.mjs");
  const wasm = await F.loadWasm();
  const files = F.makeLocalFixtures(wasm).filter((f) => f.study === F.STUDY_A1 && !f.video);
  study = { uid: F.STUDY_A1, files: files.map((f) => ({ path: f.path, sop: f.sop, base64: Buffer.from(f.bytes).toString("base64") })) };
});

// A page of the viewer's origin, without its scripts, with the fixtures' bytes, OPFS helpers and the modules on `window.kit`.
test.beforeEach(async ({ page }) => {
  test.skip(!!process.env.DV_UITEST_SITE, "reads the source modules, which a built site does not have");
  await page.goto(`${process.env.DV_UITEST_WEB}/package.json`);
  await page.evaluate(
    async ({ modules, study, origin }) => {
      const url = (p) => `${origin}/${p}`;
      const kit = { study, workerUrl: url(modules.worker), readableUrl: url(modules.readable) };
      for (const name of ["wasmSource", "pool", "readable"]) kit[name] = await import(url(modules[name]));
      kit.files = study.files.map((f) => ({ ...f, bytes: Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) }));
      kit.root = await navigator.storage.getDirectory();
      kit.write = async (name, bytes) => {
        const handle = await kit.root.getFileHandle(name, { create: true });
        const out = await handle.createWritable();
        await out.write(bytes);
        await out.close();
        return handle;
      };
      kit.overThree = async (name, bytes, available = bytes.length) => {
        const parts = [];
        for (let i = 0; i < 3; i += 1) {
          const [at, end] = [Math.floor((available * i) / 3), Math.floor((available * (i + 1)) / 3)];
          const held = new Uint8Array(7 + end - at);
          held.set(bytes.subarray(at, end), 7);
          parts.push({ at, handle: await kit.write(`${name}-${i}`, held), offset: 7, length: end - at });
        }
        return { kind: "parts", size: bytes.length, parts };
      };
      kit.inOne = async (name, list) => {
        await kit.write(name, new Blob(list));
        let offset = 0;
        const out = [];
        for (const bytes of list) {
          out.push({ kind: "parts", size: bytes.length, parts: [{ at: 0, handle: await kit.root.getFileHandle(name), offset, length: bytes.length }] });
          offset += bytes.length;
        }
        return out;
      };
      // Removes every file, at once -> the error names of those that were locked.
      kit.removeAll = async () => {
        const names = [];
        for await (const name of kit.root.keys()) names.push(name);
        const locked = [];
        for (const name of names) await kit.root.removeEntry(name).catch((error) => locked.push(error.name));
        return { removed: names.length - locked.length, locked };
      };
      kit.worker = () => new Worker(kit.workerUrl, { type: "module" });
      kit.newPool = () =>
        kit.pool.createDecodePool({
          workers: 1,
          createWorker: () => {
            const worker = kit.worker();
            worker.postMessage({ op: "init" });
            return worker;
          },
        });
      window.kit = kit;
    },
    { modules: MODULES, study, origin: process.env.DV_UITEST_WEB }
  );
});

test("headers, frames, a whole read and a PDF are the plain file's, and the files can be removed after the jobs", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const { uid } = kit.study;
    const answersOf = async (readables, between = async () => {}) => {
      const provider = {
        kind: "host",
        async *list() {
          for (const [i, f] of kit.files.entries()) yield { id: String(i), path: f.path, size: f.bytes.length };
        },
        readable: async (id) => readables[Number(id)],
      };
      const source = kit.wasmSource.createWasmSource({ provider, workers: 2, frameIndexCache: false });
      const { patients, unreadable } = await source.ready;
      source.selectPatient(patients[0].patientKey);
      const ask = async (action, sop, more = {}) => {
        const { dataBytes } = await source.wsRequest(action, { studyInstanceUID: uid, sopInstanceUID: `${uid}.${sop}`, ...more });
        return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", dataBytes))).join();
      };
      const out = { unreadable: unreadable.length };
      for (const sop of ["1.1", "1.2", "1.3", "3.1"]) out[`texture ${sop}`] = await ask("studies.imageTexture", sop);
      for (const frameIndex of [0, 1, 2]) out[`frame ${frameIndex}`] = await ask("studies.imageTexture", "2.1", { frameIndex });
      out.render = await ask("studies.render", "2.1", { frameIndex: 1, format: "png" });
      out.volume = await ask("studies.mprVolumeTexture", "1.1", { seriesInstanceUID: `${uid}.1` });
      out.pdf = await ask("studies.pdf", "5.1");
      const files = await between();
      source.close();
      return { out, files };
    };
    const plain = await answersOf(kit.files.map((f) => ({ kind: "file", file: new File([f.bytes], "f") })));
    const three = [];
    for (const [i, f] of kit.files.entries()) three.push(await kit.overThree(`f${i}`, f.bytes));
    // Removed while the workers are still there: the jobs left nothing open.
    const overThree = await answersOf(three, kit.removeAll);
    const inOne = await answersOf(await kit.inOne("pack", kit.files.map((f) => f.bytes)), kit.removeAll);
    return { plain, overThree, inOne, count: kit.files.length };
  });
  expect(result.plain.out.unreadable).toBe(0);
  expect(result.overThree.out).toEqual(result.plain.out);
  expect(result.inOne.out).toEqual(result.plain.out);
  expect(result.overThree.files).toEqual({ removed: 3 * result.count, locked: [] });
  expect(result.inOne.files).toEqual({ removed: 1, locked: [] });
});

test("what has not arrived is pending in a real worker, with the bytes it needs, and leaves nothing open", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const { bytes } = kit.files[0];
    const pool = kit.newPool();
    const readable = await kit.overThree("a", bytes, 300);
    const [header] = await pool.run("header", { items: [{ id: "0", path: "a", readable }] });
    const error = await pool.run("render", { file: { id: "0", readable }, options: {} }).catch((e) => ({ code: e.code, needBytes: e.needBytes }));
    const files = await kit.removeAll();
    pool.terminate();
    return { header, error, files, size: bytes.length };
  });
  expect(result.header).toMatchObject({ kind: "pending", path: "a" });
  expect(result.error).toEqual({ code: "DV_DATA_PENDING", needBytes: result.size });
  expect(result.files).toEqual({ removed: 3, locked: [] });
});

test("an instance whose files are gone fails alone, with its code", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const [good, bad] = kit.files;
    const parts = await kit.overThree("bad", bad.bytes);
    const opfs = { kind: "opfs", handle: await kit.write("gone", bad.bytes) };
    for (const name of ["bad-1", "gone"]) await kit.root.removeEntry(name);
    const pool = kit.newPool();
    const readables = [parts, opfs, await kit.overThree("good", good.bytes)];
    const headers = await pool.run("header", { items: readables.map((readable, i) => ({ id: String(i), path: String(i), readable })) });
    const codeOf = (promise) => promise.then(() => null, (e) => e.code);
    const codes = [];
    for (const readable of [parts, opfs]) {
      for (const op of ["frame", "render"]) codes.push(await codeOf(pool.run(op, { file: { id: "0", readable }, options: {} })));
      codes.push(await codeOf(kit.readable.readRange(readable, 0, bad.bytes.length)));
    }
    const files = await kit.removeAll();
    pool.terminate();
    return { headers: headers.map((h) => [h.kind, h.reason]), codes, files };
  });
  expect(result).toEqual({
    headers: [["unreadable", "storage"], ["unreadable", "storage"], ["dicom", undefined]],
    codes: Array(6).fill("DV_STORAGE_FAILED"),
    files: { removed: 5, locked: [] },
  });
});

test("an open readable locks its files; closeReadable and the worker's end let go of them", async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { kit } = window;
    const { bytes } = kit.files[0];
    // A worker that opens, reads and closes when told.
    const code = `import { openReadable, closeReadable, toSyncSource, readAll } from ${JSON.stringify(kit.readableUrl)};
      let r = null;
      self.onmessage = async ({ data }) => {
        if (data.open) { r = await openReadable(data.open); self.postMessage(readAll(r)); }
        else { closeReadable(r); self.postMessage("closed"); }
      };
      self.postMessage("ready");`;
    const start = async () => {
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), { type: "module" });
      const next = () => new Promise((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = (e) => reject(new Error(e.message));
      });
      await next();
      return { worker, ask: (msg) => { const answer = next(); worker.postMessage(msg); return answer; } };
    };
    const same = (a) => a.length === bytes.length && a.every((b, i) => b === bytes[i]);
    const out = {};

    const readable = await kit.overThree("a", bytes);
    const [one, two] = [await start(), await start()];
    out.read = same(await one.ask({ open: readable })) && same(await two.ask({ open: readable })); // two workers at once
    out.page = same(await kit.readable.readRange(readable, 0, bytes.length)); // and the page meanwhile
    out.whileOpen = await kit.removeAll();
    await one.ask({ close: true });
    out.oneClosed = await kit.removeAll();
    await two.ask({ close: true });
    out.bothClosed = await kit.removeAll();

    const again = await kit.overThree("b", bytes);
    await one.ask({ open: again });
    out.beforeEnd = await kit.removeAll();
    one.worker.terminate();
    two.worker.terminate();
    // A worker's end is not awaited: its files are free soon after.
    out.afterEnd = 0;
    for (let i = 0; i < 50 && out.afterEnd < 3; i += 1) {
      out.afterEnd += (await kit.removeAll()).removed;
      await new Promise((r) => setTimeout(r, 50));
    }
    return out;
  });
  const locked = { removed: 0, locked: Array(3).fill("NoModificationAllowedError") };
  expect(result).toEqual({ read: true, page: true, whileOpen: locked, oneClosed: locked, bothClosed: { removed: 3, locked: [] }, beforeEnd: locked, afterEnd: 3 });
});
