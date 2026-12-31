// Helpers for the write-path specs (saving from the real page): a study copied into the browser's private file system (OPFS),
// where Playwright can't drive the folder picker, then opened through a DirectoryProvider so the page gets a DirectorySink.
//   opfsStudy(page, folderName, fromDir)  copies the files of `fromDir` (on disk) into OPFS at <folderName>; -> folderName
//   startOnOpfs(page, folderName)         DcmnormViewer.start({provider: new DVProviders.DirectoryProvider(<that folder>)});
//                                         the page's autostart is off (initPage)
//   initPage(page, {name})                before the first goto: autostart off, localStorage["dv-identity-name"] = name
//                                         (the default "Ana"; null leaves it unset)
//   addLength(page, {index, seriesUid})   a length on a CT image of the open study (the index-th, of that series if given)
//                                         -> {id, sop, series}
//   opfsFiles(page, folderName)           the paths under <folderName>/dcmnorm-viewer, sorted
//   readStored(page, path)                a stored file of OPFS read with dcmnorm-wasm's readJson (standard format, hex keys)
//   openFindings(page)                    opens the list of the open study's findings and documents
//   repoFile(name)                        the path of a file of the repo's test/files
//   openFolder(page, dir)                 hands a folder on disk to the local viewer's folder picker
//   openFiles(page, files)                hands files on disk to the local viewer's file picker
//   openKind(page, kind, {panes})         opens the synthetic study in the local viewer with pane 0 in `kind`
//                                         (stack, tiles, mpr, 3d, document or slide); panes: 2 puts a CT stack in pane 1
//                                         (slide: a 3-level synthetic slide, with panes: 2 a CT of the slide's study;
//                                         tiles: the 12-slice phantom in a 2x2 tile grid)
//   openPhantom(page)                     the synthetic study A1 with its 12-slice CT phantom (Series 6) in the active pane
//   openA1Series(page, n)                 the same study with its image Series n in the active pane (3: the RGB US); it waits
//                                         for the picture, so it refuses Series 5 (the PDF)
//   openSecondaryScreen(page, context)    a second window with a ToolbarMirror of the page's toolbar row and tool settings,
//                                         as SurfaceManager gives each secondary screen (the local viewer has no reading
//                                         station to open one); -> the window's Page. It stays until the test's context closes
//   writeSlideFolder(wasm, dir, name, opts)  writes test/fixtures.mjs syntheticSlide(wasm, opts) under <dir>/<name>;
//                                         -> Promise<that folder>
const fs = require("node:fs");
const { openList, openRow } = require("./list-helpers");
const os = require("node:os");
const path = require("node:path");
const { expect } = require("@playwright/test");

// The repo's test files are handed to the page from their repo paths (setInputFiles), not served.
const repoFile = (name) => path.join(__dirname, "../../../test/files", name);

async function openFolder(page, dir) {
  await page.locator("#local-input-folder").setInputFiles(dir);
}

async function openFiles(page, files) {
  await page.locator("#local-input-files").setInputFiles(files);
}

async function initPage(page, { name = "Ana" } = {}) {
  await page.addInitScript((who) => {
    window.DV_AUTOSTART = false;
    if (who) window.localStorage.setItem("dv-identity-name", who);
  }, name);
}

async function opfsStudy(page, folderName, fromDir) {
  await page.evaluate(() => {
    if (document.getElementById("opfs-input")) return;
    const input = document.createElement("input");
    input.type = "file";
    input.id = "opfs-input";
    input.multiple = true;
    input.webkitdirectory = true;
    input.hidden = true;
    document.body.appendChild(input);
  });
  await page.locator("#opfs-input").setInputFiles(fromDir);
  await page.evaluate(async (name) => {
    const files = Array.from(document.getElementById("opfs-input").files);
    const root = await navigator.storage.getDirectory();
    try {
      await root.removeEntry(name, { recursive: true });
    } catch (e) {
      /* not there */
    }
    const top = await root.getDirectoryHandle(name, { create: true });
    for (const f of files) {
      const parts = f.webkitRelativePath.split("/").slice(1);
      let dir = top;
      for (const seg of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(seg, { create: true });
      const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      const out = await handle.createWritable();
      await out.write(f);
      await out.close();
    }
  }, folderName);
  return folderName;
}

async function startOnOpfs(page, folderName, options = {}) {
  await page.evaluate(
    async ({ name, sink }) => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(name);
      const opts = { provider: new window.DVProviders.DirectoryProvider(dir) };
      if (sink === "fails") {
        opts.sink = {
          kind: "directory",
          capabilities: new Set(["gsps"]),
          store: async (objects) => ({ stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error: "permission" })) }),
        };
      }
      window.__session = await window.DcmnormViewer.start(opts);
    },
    { name: folderName, sink: options.sink || null },
  );
  await expect(page.locator(".thumb-item").first()).toBeVisible({ timeout: 30000 });
}

async function addLength(page, { index = 0, seriesUid = null, points = [[4, 4], [20, 20]] } = {}) {
  return page.evaluate(
    ({ index: at, seriesUid: only, points: pts }) => {
      const uid = DV.getStudyUid(); // eslint-disable-line no-undef
      const md = DV.studyStore.getEntry(uid).metadata; // eslint-disable-line no-undef
      const found = [];
      for (const series of md.series) {
        if (only && series.SeriesInstanceUID !== only) continue;
        for (const inst of series.instances || []) {
          if (inst.Modality === "CT" || series.Modality === "CT") found.push({ series, inst });
        }
      }
      const { series, inst } = found[at];
      const record = DV.studyStore.getMeasurementStore().add({ // eslint-disable-line no-undef
        type: "length", studyUid: uid, seriesUid: series.SeriesInstanceUID || inst.SeriesInstanceUID, sopUid: inst.SOPInstanceUID,
        sopClass: inst.SOPClassUID, space: "image", points: pts, frameIndex: 0, frameCount: 1, modality: "CT", text: "",
        cal: { calibrated: true, colMm: 0.5, rowMm: 0.5, source: "PixelSpacing" }, gsps: null,
      });
      return { id: record.id, sop: inst.SOPInstanceUID, series: series.SeriesInstanceUID || inst.SeriesInstanceUID };
    },
    { index, seriesUid, points },
  );
}

async function opfsFiles(page, folderName) {
  return page.evaluate(async (name) => {
    const out = [];
    const walk = async (dir, prefix) => {
      for await (const [entry, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle, `${prefix}${entry}/`);
        else out.push(`${prefix}${entry}`);
      }
    };
    try {
      const root = await navigator.storage.getDirectory();
      const top = await root.getDirectoryHandle(name);
      await walk(await top.getDirectoryHandle("dcmnorm-viewer"), "dcmnorm-viewer/");
    } catch (e) {
      /* nothing written */
    }
    return out.sort();
  }, folderName);
}

async function readStored(page, folderName, relPath) {
  return page.evaluate(
    async ({ name, rel }) => {
      let dir = await navigator.storage.getDirectory();
      const parts = [name, ...rel.split("/")];
      for (const seg of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(seg);
      const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const pageScript = document.querySelector('script[src$="page.js"]').src; // app/page.js
      const { wasm } = await import(new URL("../src/core/import/dicom.js", pageScript).href);
      return JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
    },
    { name: folderName, rel: relPath },
  );
}

// The list of the open study's findings and documents, below its series.
const openFindings = async (page) => {
  const series = page.locator("#sidebar-tab-series");
  if (await series.isVisible() && (await series.getAttribute("aria-selected")) === "false") await series.click();
  await openList(page.locator("#viewer .object-list").first());
};

// Study A1 of patient A (test/fixtures.mjs makeViewerFixtures) without the MPEG-2 series (no decoder in the browser, so
// its thumbnail logs an error): series 1 CT stack (3 images), 2 multi-frame MR, 3 RGB US, 5 PDF, 6 12-slice CT phantom.
let kindFolder = null;
async function kindFixtureFolder() {
  if (kindFolder) return kindFolder;
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-kinds-"));
  for (const f of F.makeViewerFixtures(wasm, { patient: "A" })) {
    if (/A1S4\//.test(f.path) || /A2S1\//.test(f.path)) continue;
    const out = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  kindFolder = dir;
  return dir;
}

const STUDY_A1 = "1.2.826.0.1.3680043.10.1512.1";
const seriesThumb = (page, n) => page.locator(`.thumb-item[data-study-uid="${STUDY_A1}"]`, { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });

async function writeSlideFolder(wasm, dir, name, opts) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  return writeSlideFiles(dir, name, F.syntheticSlide(wasm, opts));
}

function writeSlideFiles(dir, name, files) {
  const out = path.join(dir, name);
  for (const f of files) {
    const file = path.join(out, f.name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, f.bytes);
  }
  return out;
}

// The 3-level synthetic slide openKind("slide") opens (4096 x 3072, 256 px tiles, levels 1, 4 and 16, LABEL and OVERVIEW).
let slideFolder = null;
async function slideFixtureFolder() {
  if (slideFolder) return slideFolder;
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-kind-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  slideFolder = writeSlideFiles(dir, "slide", F.syntheticSlide(wasm, { columns: 4096, rows: 3072, tile: 256, levels: [1, 4, 16], extras: ["LABEL", "OVERVIEW"], objectiveLensPower: 40 }));
  return slideFolder;
}

// The same slide plus a 3-image CT (Series 9) in the slide's study, for a slide and a CT stack side by side.
let slideCtFolder = null;
async function slideCtFixtureFolder() {
  if (slideCtFolder) return slideCtFolder;
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dv-slide-ct-kind-"));
  process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
  slideCtFolder = writeSlideFiles(dir, "slide-ct", [
    ...F.syntheticSlide(wasm, { columns: 4096, rows: 3072, tile: 256, levels: [1, 4, 16], extras: ["LABEL", "OVERVIEW"], objectiveLensPower: 40 }),
    ...F.slideStudyCt(wasm, { series: 9 }),
  ]);
  return slideCtFolder;
}

const slideActiveIn = (page, index) => page.evaluate((i) => {
  const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.controllers[i];
  return !!(c && c.slideViewport && c.slideViewport.active);
}, index);

// Opens the synthetic local study and puts pane 0 in `kind`. { panes: 2 }: kind in pane 0, a CT stack in pane 1
// (pane 0 stays the active one). "slide" opens a synthetic slide (with panes: 2, in a study that also has a CT); "tiles"
// the 12-slice phantom in a 2x2 tile grid.
async function openKind(page, kind, { panes = 1 } = {}) {
  if (!["stack", "tiles", "mpr", "3d", "document", "slide"].includes(kind)) throw new Error(`openKind: unsupported kind ${kind}`);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  if (kind === "slide") {
    await openFolder(page, panes === 2 ? await slideCtFixtureFolder() : await slideFixtureFolder());
    await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
    if (panes === 2) {
      // The study opens on its CT (the slide is not a stack): the slide goes in pane 0, the CT in pane 1.
      const thumb = (n) => page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });
      await expect(thumb(9)).toBeVisible({ timeout: 30000 });
      await page.evaluate(() => { DV.viewportGrid.setLayout("1x2"); DV.viewportGrid.setActiveIndex(0); });
      await thumb(1).click();
      await expect.poll(() => slideActiveIn(page, 0), { timeout: 30000 }).toBe(true);
      await page.evaluate(() => DV.viewportGrid.setActiveIndex(1));
      await thumb(9).click();
      await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.length === 2 && DV.ViewportKinds.viewportKindOf(DV.viewportGrid.controllers[1]) === "stack"), { timeout: 30000 }).toBe(true);
      await expect(page.locator(".viewport-pane").nth(1)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
      await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
      return;
    }
    await expect.poll(() => slideActiveIn(page, 0), { timeout: 30000 }).toBe(true);
    return;
  }
  await openFolder(page, await kindFixtureFolder());
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  await expect(seriesThumb(page, 6)).toBeVisible({ timeout: 30000 });
  await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  if (panes === 2) {
    await page.evaluate(() => { DV.viewportGrid.setLayout("1x2"); DV.viewportGrid.setActiveIndex(1); });
    await seriesThumb(page, 1).click();
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers.length === 2 && DV.viewportGrid.controllers[1].isImageSelectionActive())).toBe(true);
    await page.evaluate(() => DV.viewportGrid.setActiveIndex(0));
  }
  const hud = () => page.locator(".viewport-hud .hud-title").first();
  if (kind === "stack") {
    await seriesThumb(page, 1).click();
    await expect(hud()).toHaveText("Series 1");
  } else if (kind === "tiles") {
    await seriesThumb(page, 6).click();
    await expect(hud()).toHaveText("Series 6");
    await expect(page.locator(".viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
    expect(await page.evaluate(() => DV.viewportGrid.controllers[0].setTileGrid("2x2"))).toBe(true);
    await expect(page.locator(".viewport-pane").first().locator(".tile-labels .tile-label")).toHaveCount(4, { timeout: 30000 });
  } else if (kind === "document") {
    await openRow(page, { kind: "document" });
    await expect(page.locator(".viewer-pdf .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });
  } else {
    await seriesThumb(page, 6).click();
    await expect(hud()).toHaveText("Series 6");
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0]._currentDisplayMode), { timeout: 30000 }).toBe("client");
    await page.evaluate(() => DV.viewportGrid.controllers[0].setMprView("coronal"));
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].mprController.active), { timeout: 30000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => !DV.viewportGrid.controllers[0].mprController.buildingVolume), { timeout: 60000 }).toBe(true);
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].mprController.gpuMode), { timeout: 30000 }).toBeTruthy();
    if (kind === "3d") {
      await page.evaluate(() => DV.viewportGrid.controllers[0].toggleVolumeRendering());
      await expect(page.locator(".viewport-hud .hud-subtitle").first()).toHaveText(/^3D · /, { timeout: 90000 });
      await expect(page.locator(".viewer-mpr-building").first()).toBeHidden({ timeout: 90000 });
    }
  }
}

async function openPhantom(page) {
  await openA1Series(page, 6);
}

// The phantom (study A1, Series 6) in both panes of a 1x2 layout, Link on, both panes in link group A; pane 0 active.
async function openPhantomInTwoLinkedPanes(page) {
  await openPhantom(page);
  await page.evaluate(() => { DV.viewportGrid.setLayout("1x2"); DV.viewportGrid.setActiveIndex(1); });
  await seriesThumb(page, 6).click();
  const second = page.locator(".viewport-pane").nth(1);
  await expect(second.locator(".hud-title")).toHaveText("Series 6", { timeout: 30000 });
  await expect(second).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await page.evaluate(() => { DV.viewportGrid.setLinkEnabled(true); DV.viewportGrid.setActiveIndex(0); });
  expect(await page.evaluate(() => DV.viewportGrid.controllers.map((c) => DV.viewportGrid.paneLink.groupOf(c)))).toEqual(["A", "A"]);
}

async function openA1Series(page, n) {
  // It waits for an image, which a document isn't: an image series only (not 5, the PDF).
  if (n === 5) throw new Error("openA1Series opens image series only: Series 5 is a PDF (use openKind(page, \"document\"))");
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFolder(page, await kindFixtureFolder());
  await expect(page.locator("#local-start")).toBeHidden({ timeout: 30000 });
  await expect(seriesThumb(page, n)).toBeVisible({ timeout: 30000 });
  await seriesThumb(page, n).click();
  const pane = page.locator(".viewport-pane.active");
  await expect(pane.locator(".hud-title")).toHaveText(`Series ${n}`);
  await expect(pane).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

async function openSecondaryScreen(page, context) {
  const [popup] = await Promise.all([
    context.waitForEvent("page"),
    page.evaluate(() => {
      const win = window.open("about:blank", "dv-test-surface-1", "width=1200,height=400");
      const doc = win.document;
      doc.body.innerHTML = '<div id="surface-toolbar"></div><div id="surface-tools"></div>';
      window.__dvTestMirror = new DV.ToolbarMirror({
        ownerDoc: document,
        surfaceWin: win,
        slots: { toolbar: doc.getElementById("surface-toolbar"), tools: doc.getElementById("surface-tools") },
      });
      return window.__dvTestMirror.active;
    }),
  ]);
  await expect(popup.locator("#patient-info-bar[data-dv-mirror]")).toHaveCount(1);
  return popup;
}

/** The page's next source is one that can't give overlay planes apart from the picture, like a server: it renders an image with the first in it. */
const planesInPicture = (page) => page.evaluate(() => DVStudySource.register("wasm", (opts) => { // eslint-disable-line no-undef
  const source = DVWasmStudySource.createWasmSource(opts); // eslint-disable-line no-undef
  const can = source.can.bind(source);
  source.can = (capability) => capability !== "overlays" && can(capability);
  return source;
}));

module.exports = { repoFile, openPhantom, openPhantomInTwoLinkedPanes, openA1Series, openSecondaryScreen, openFolder, openFiles, openKind, writeSlideFolder, writeSlideFiles, initPage, opfsStudy, startOnOpfs, addLength, opfsFiles, readStored, openFindings, planesInPicture };
