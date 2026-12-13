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
//   openFindings(page)                    the sidebar's Findings tab
const { expect } = require("@playwright/test");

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
      const uid = getStudyUid(); // eslint-disable-line no-undef
      const md = studyStore.getEntry(uid).metadata; // eslint-disable-line no-undef
      const found = [];
      for (const series of md.series) {
        if (only && series.SeriesInstanceUID !== only) continue;
        for (const inst of series.instances || []) {
          if (inst.Modality === "CT" || series.Modality === "CT") found.push({ series, inst });
        }
      }
      const { series, inst } = found[at];
      const record = studyStore.getMeasurementStore().add({ // eslint-disable-line no-undef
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
      const start = Array.from(document.scripts).find((s) => /src\/start\.js(\?|$)/.test(s.src));
      const { wasm } = await import(new URL("core/import/dicom.js", start.src).href);
      return JSON.parse(wasm.readJson(bytes, { format: "standard", keyStyle: "hex" }));
    },
    { name: folderName, rel: relPath },
  );
}

async function openFindings(page) {
  await page.locator("#sidebar-tab-findings").click();
  await expect(page.locator("#sidebar-pane-findings")).toBeVisible();
}

module.exports = { initPage, opfsStudy, startOnOpfs, addLength, opfsFiles, readStored, openFindings };
