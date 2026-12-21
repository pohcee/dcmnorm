const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");

// mount({ persistence: "none" }) (docs/viewer-host-contract.md section 2): nothing of a study goes to the browser's own
// storage of the page, while the reader's unsaved work is still kept for the session.

const region = (page) => page.evaluate(() => {
  const { DV, DVMeasurements } = globalThis;
  const c = DV.viewportGrid.activeController;
  const image = c.getSelectedImageInstance();
  const metadata = DV.findInstanceMetadataInStudy(c.studyEntry.metadata, image.seriesInstanceUID, image.sopInstanceUID);
  const record = DV.studyStore.getMeasurementStore().add({
    type: "rect", space: "image", studyUid: c.studyEntry.studyInstanceUID, seriesUid: image.seriesInstanceUID, sopUid: image.sopInstanceUID, sopClass: image.sopClassUID,
    frameIndex: 0, frameCount: 1, modality: "CT", points: [[2, 2], [6, 6]], cal: DVMeasurements.resolveCalibration(metadata), stats: null, statsState: null,
  });
  c._renderMeasurements();
  return { id: record.id, study: c.studyEntry.studyInstanceUID };
});

// Everything the page's origin keeps: localStorage as text, IndexedDB's databases with every record, the entries of OPFS'
// root and the names in Cache Storage.
const kept = (page) => page.evaluate(async () => {
  const local = JSON.stringify(Object.entries(localStorage));
  const records = [];
  for (const { name } of await indexedDB.databases()) {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    for (const store of db.objectStoreNames) {
      const all = await new Promise((resolve) => {
        const get = db.transaction(store, "readonly").objectStore(store).getAll();
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => resolve([]);
      });
      const keys = await new Promise((resolve) => {
        const get = db.transaction(store, "readonly").objectStore(store).getAllKeys();
        get.onsuccess = () => resolve(get.result);
        get.onerror = () => resolve([]);
      });
      records.push(JSON.stringify([name, store, keys, all], (k, v) => (ArrayBuffer.isView(v) ? Array.from(v) : v)));
    }
    db.close();
  }
  const opfs = [];
  const walk = async (dir, at) => {
    for await (const [name, handle] of dir.entries()) {
      opfs.push(`${at}/${name}`);
      if (handle.kind === "directory") await walk(handle, `${at}/${name}`);
    }
  };
  await walk(await navigator.storage.getDirectory(), "");
  return { local, idb: records.join("\n"), opfs: opfs.join("\n"), caches: (await caches.keys()).join("\n") };
});

// kept: whether the draft outlives the page (by default) or not (persistence "none").
async function draw(page, options, kept) {
  await hostPage(page);
  await page.evaluate((given) => window.__host.mount(given), options);
  await expectImage(page);
  const { study } = await region(page);
  // The draft is written now, whatever keeps it; one that goes with the page keeps nothing past it.
  expect(await page.evaluate(() => window.__host.session.drafted())).toBe(kept);
  expect(await page.evaluate(() => window.__host.session.unsaved())).toBe(!kept);
  return study;
}

test("the browser's own storage keeps the draft, and with persistence \"none\" nothing of the study", async ({ page }) => {
  const study = await draw(page, {}, true);
  await page.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "Mine kept" }));
  const before = await kept(page);
  expect(before.local, "the draft, by default in localStorage").toContain(study);
  expect(before.local, "a saved protocol, by default in localStorage").toContain("Mine kept");
  expect(before.idb, "frame indexes, by default in IndexedDB").not.toBe("");
  expect(await page.evaluate(() => window.__host.session.features.includes("persistence"))).toBe(true);
  await page.evaluate(async () => {
    await window.__host.session.close({ ask: false });
    localStorage.clear();
    for (const { name } of await indexedDB.databases()) {
      await new Promise((resolve) => {
        const gone = indexedDB.deleteDatabase(name);
        gone.onsuccess = gone.onerror = gone.onblocked = () => resolve();
      });
    }
  });

  // null is no cache either, as false.
  const again = await draw(page, { persistence: "none", frameIndexCache: null }, false);
  expect(again).toBe(study);
  // The reader's work stays while the study is open, in memory.
  expect(await page.evaluate(() => globalThis.DV.studyStore.getMeasurementStore().list().length)).toBe(1);
  // A protocol the reader saves is there for the page, not in localStorage (it has words of the study's descriptions).
  const saved = await page.evaluate(() => window.__host.session.hanging.saveCurrentAs({ name: "Mine for now" }));
  expect(saved).toMatchObject({ name: "Mine for now" });
  await page.evaluate(() => window.__host.session.close({ ask: false }));
  const after = await kept(page);
  expect(after.local).not.toContain("Mine for now");
  for (const [where, text] of Object.entries(after)) expect(text, where).not.toContain(study);
  expect(after.idb, "no frame indexes").toBe("");
  expect(after.local).not.toContain("dv-draft");
});

test("persistence takes \"none\" or \"browser\", and nothing else", async ({ page }) => {
  await hostPage(page);
  const mount = (persistence) => page.evaluate((p) => window.__host.mount({ persistence: p }).then(() => "mounted", (e) => `${e.name}: ${e.message}`), persistence);
  expect(await mount("disk")).toMatch(/^TypeError: .*persistence/);
  expect(await mount("browser")).toBe("mounted");
  await page.evaluate(() => window.__host.session.close({ ask: false }));
  // The page's own DcmnormViewer.start refuses it as mount does.
  expect(await page.evaluate(() => globalThis.DV.DcmnormViewer.start({ persistence: "off" }).then(() => "started", (e) => `${e.name}: ${e.message}`)))
    .toMatch(/^TypeError: .*persistence/);
});

test("with persistence \"none\" leaving asks, as without drafts: Open..., close(), and the page's end", async ({ page }) => {
  await draw(page, { persistence: "none" }, false);
  const question = page.locator("#viewer #extension-ask");
  // Open... would load the page again: the reader is asked first, and stays.
  const url = page.url();
  await page.locator("#viewer #local-btn-open").click();
  await expect(question).toBeVisible();
  await expect(page.locator("#viewer #extension-ask-list")).toContainText("kept only while the study is open on this page");
  await expect(page.locator("#viewer #extension-ask-list")).not.toContainText("A draft keeps");
  await page.locator("#viewer #extension-ask-stay").click();
  await expect(question).toBeHidden();
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => globalThis.DV.studyStore.getMeasurementStore().list().length)).toBe(1);
  // close() asks too, and the reader stays.
  const closing = page.evaluate(() => window.__host.session.close());
  await expect(question).toBeVisible();
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await closing).toBe(false);
  // A host's beforeunload question has unsaved() to go by.
  expect(await page.evaluate(() => window.__host.session.unsaved())).toBe(true);
  expect(await page.evaluate(() => window.__host.session.close({ ask: false }))).toBe(true);
});
