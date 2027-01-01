const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

// DV.studyViews (src/viewer/study-views.js) is the list of everything that shows a study and is told of its changes. Here every
// dialog, tab, panel and window is opened first, so that what a place writes only then is seen too. Then: nothing that isn't on
// the list shows anything of the study; and whatever the study does, nothing on the list, nor anywhere else, shows the old.

// What shows nothing of a study that can change under it.
const NOTHING_OF_A_STUDY = {
  "#dv-identity-modal": "asks who saves",
  ".dv-brand-icon": "the brand's picture",
};
// Canvases, pictures, drawings, dialogs and windows that a script makes: how many places of that file, and who is told for them.
const MADE_BY_SCRIPTS = {
  "cad-marks.js": [1, "CAD marks"],
  "documents-window.js": [2, "the documents window"],
  "gpu-volume-renderer.js": [1, "the panes"], // drawn in the pane's canvas
  "hanging-dialogs.js": [1, null], // protocols: no study
  "lib/utils.js": [1, null], // asks what the browser can
  "measurements.js": [1, "the panes"],
  "key-images.js": [1, "the key images"],
  "movie-save.js": [3, "Save Movie"],
  "overlay-planes.js": [1, "the overlay planes"],
  "parametric-map-layer.js": [1, "the parametric maps"],
  "parametric-map-store.js": [1, "the parametric maps"], // a slice's colours, which the panes' canvas has then
  "pdf-document.js": [1, "the panes"], // and the documents window, which draws itself again
  "pictures.js": [1, null], // small ones for an extension, on no screen; of a replaced image it gives none
  "segmentation-layer.js": [4, "the segmentations"],
  "segmentation-shapes-draw.js": [1, "the segmentations"], // small shapes are put together in it, on no screen; the panes' canvas has them then
  "segmentation-tools.js": [2, "the segmentations"], // the brush's ring and the outline being drawn
  "slide-region.js": [1, null], // the same of a part of a slide
  "series-panel.js": [1, "the series panel"],
  "slide-hud.js": [2, "the panes"],
  "slide-tray.js": [1, "the panes"], // the tray's thumbnails
  "tile-mode.js": [1, "the panes"],
  "time-curve.js": [4, "the curves over time"], // the chart, and the regions' outlines
  "time-volumes.js": [1, null], // holds a texture, never shown
  "toolbar-overflow.js": [1, null], // measures words
  "viewport-controller.js": [13, "the panes"],
};

const OLD = { name: "SYNTHETIC^ALPHA", id: "SYN-90", born: "19600101", date: "20261101", accession: "SYN0090", study: "SYNTHETIC STUDY 1" };
const NEW = { name: "OTHER^BETA", id: "NEW-11", born: "19710203", date: "20270305", accession: "ACC0011", study: "ANOTHER EXAMINATION" };
// Any of it that could be read somewhere, however it is written.
const OLD_WORDS = ["ALPHA", "SYN-90", "19600101", "1960", "01-01-1960", "20261101", "2026-11-01", "SYN0090", "SYNTHETIC STUDY", "SERIES 1", "SERIES 2", "SERIES 3", "SERIES 11", "SERIES 12", "SERIES 14", "OLD WORDS"];
const OLD_LEVELS = [40, 48, 56, 64, 72, 120, 128, 136, 144, 152, 160, 168, 176, 230];

// The whole study with a report, a key object and a PDF, and everything of the viewer that shows any of it open, with a window
// on another screen, and a host's extension that says something of it wherever it can.
async function openEverything(page) {
  await storagePage(page);
  await addStation(page, { screens: ["2"] });
  await page.evaluate(async () => {
    const s = window.__s;
    s.extra = [s.report(1, "OLD WORDS"), s.keyObject(1, "OLD WORDS", [s.made.stack[2]]), s.pdf(1, "OLD WORDS")];
    s.study.list(s.extra, {});
    s.all = [...s.made.objects, ...s.extra];
    await s.arrive(s.all.map((o) => o.sop));
    s.said = "OLD WORDS";
    const activate = ({ session }) => {
      session.panels.add({ id: "notes", title: "Notes", side: "left", mount: (el) => (el.textContent = "The host's"), unmount() {} });
      for (const target of ["series", "study", "pane"]) session.badges.add({ target, text: () => s.said });
      session.overlay.add({ corner: "bl", text: () => s.said });
    };
    await s.open({ station: window.__station.host, extensions: [{ id: "notes", activate }], sink: { kind: "test", capabilities: new Set(["sr", "kos", "pdf", "gsps", "sc"]), store: async () => ({ stored: [] }) } });
    const { DV } = window;
    const root = document.getElementById("viewer");
    const until = async (done, what) => {
      for (const end = Date.now() + 10000; !done(); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`never: ${what}`);
    };
    s.until = until;
    root.querySelector('[data-layout="2x2"]').click();
    const grid = DV.viewportGrid;
    await until(() => grid.controllers.length === 4, "four panes");
    const show = (n, object) => grid.activateSeriesInPane(n, s.made.studyUid, grid.controllers[0].studyEntry.seriesList.findIndex((of) => of.instances.some((i) => i.sopInstanceUID === object.sop)));
    await show(1, s.extra[0]);
    await show(2, s.extra[1]);
    await show(3, s.extra[2]);
    const image = s.made.multiframe;
    await show(0, image);
    grid.setActiveIndex(0);
    const store = DV.studyStore.getMeasurementStore();
    store.add({ type: "rect", space: "image", studyUid: s.made.studyUid, seriesUid: image.series, sopUid: image.sop, frame: 0, points: [[20, 20], [43, 43]], cal: null });
    await until(() => (store.list({})[0].stats || {}).mean === 120, "the measured value");
    s.measured = window.DVMeasurements.describe(store.list({})[0]).lines.join(" ");
    DV.KeyImages.toggleActive();
    root.querySelector(".ol-head").click();
    root.querySelector("#sidebar-tab-report").click();
    root.querySelector("#btn-tool-measure-toggle").click();
    root.querySelector("#btn-diagnostics").click();
    root.querySelector("#btn-show-metadata").click();
    root.querySelector("#btn-tool-histogram").click();
    await until(() => /120/.test(root.querySelector("#histogram-stats").textContent), "the histogram");
  });
  const opening = page.waitForEvent("popup");
  await page.evaluate(() => document.querySelector("#viewer #btn-documents").click());
  const popup = await opening;
  const other = await surfacePage(page.context(), "2");
  await page.evaluate(() => {
    const grid = window.DV.viewportGrid;
    const at = grid.controllers.findIndex((c) => c.surfaceId !== "main");
    return grid.activateSeriesInPane(at, window.__s.made.studyUid, grid.controllers[0].seriesIndex);
  });
  await expect(other.locator(".viewer-gpu-canvas, .viewer-image").filter({ visible: true }).first()).toBeVisible();
  await expect(other.locator("body")).toContainText("SYN-90");
  await expect(other.locator("body")).toContainText("OLD WORDS");
  await expect(popup.locator("canvas, img").first()).toBeVisible();
  await page.evaluate(async () => {
    window.DVMovieSave.open(window.DV.viewportGrid.controllers[0]);
    await window.__s.until(() => document.querySelector("#movie-save-modal .movie-save-preview"), "Save Movie");
  });
  await expect(page.locator("#viewer .viewer-sr")).toContainText(["OLD WORDS"]);
  return popup;
}

// In the page: __s.read(words, levels) -> the places, in the viewer, the other screen and the documents window, that show one of the words (text or
// attributes) or, with `levels`, a picture of such a level or one that was there when this ran: [{el, name, what}].
const readEverything = () => {
  const s = window.__s;
  const { DV } = window;
  const attributes = ["title", "aria-label", "alt", "value", "placeholder"];
  const visible = (el) => !!el.getClientRects().length && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
  const level = (el) => {
    if (!visible(el) || !(el.naturalWidth || el.width)) return null;
    const one = document.createElement("canvas");
    one.width = one.height = 1;
    const ctx = one.getContext("2d");
    const [w, h] = [el.naturalWidth || el.width, el.naturalHeight || el.height];
    ctx.drawImage(el, (w >> 1) - 1, (h >> 1) - 1, 2, 2, 0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return a && r === g && g === b ? r : null;
  };
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${[...el.classList].map((c) => `.${c}`).join("")}`;
  const picture = (el) => (el.tagName === "IMG" ? el.src : /url\(/.test((el.style && el.style.backgroundImage) || "") ? el.style.backgroundImage : "");
  s.places = () => {
    const popup = s.popupDocument && s.popupDocument();
    s.other = window.__station.windows["2"].document;
    return [document.getElementById("viewer"), ...document.querySelectorAll("body > .modal"), s.other.body, ...(popup ? [popup.body] : [])].flatMap((root) => [...root.querySelectorAll("*")]);
  };
  s.read = (words, levels) => s.places().flatMap((el) => {
    if (/^(SCRIPT|STYLE|TEMPLATE)$/.test(el.tagName)) return [];
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data).join(" ");
    const said = [own, ...attributes.map((a) => el.getAttribute(a) || ""), el.value && typeof el.value === "string" ? el.value : ""].join(" ");
    const word = words.find((w) => said.includes(w));
    const at = levels && /^(CANVAS|IMG)$/.test(el.tagName) ? level(el) : null;
    const pixel = at !== null && levels.some((l) => Math.abs(l - at) <= 1);
    const old = levels && s.pictures && s.pictures.has(picture(el));
    return word || pixel || old ? [{ el, name: name(el), what: word || (old ? "an old picture" : `level ${at}`) }] : [];
  });
  s.pictures = new Set(s.places().filter((el) => !el.matches(".dv-brand-icon")).map(picture).filter(Boolean));
  s.views = DV.studyViews.list().map(({ name: of, shows }) => ({ name: of, shows }));
};

async function readable(page, popup) {
  await page.evaluate(readEverything);
  // The window that the page opened, as the page itself reaches it.
  await popup.evaluate(() => {
    window.opener.__s.popupDocument = () => (window.closed ? null : document);
  });
}

test("whatever shows anything of a study is registered for its changes", async ({ page }) => {
  const popup = await openEverything(page);
  await readable(page, popup);
  const got = await page.evaluate(({ exempt, words, levels }) => {
    const s = window.__s;
    const root = document.getElementById("viewer");
    const known = [...s.views.flatMap((v) => v.shows), ...exempt].filter((one) => /^[.#]/.test(one));
    const ours = (el) => el.ownerDocument === document || el.ownerDocument === s.other;
    const covered = (el) => !ours(el) || known.some((selector) => el.closest(selector));
    const shows = s.read([...words, s.measured], levels);
    const pixels = [...root.querySelectorAll("*")].filter((el) => el.matches("canvas, img, video, .modal, [role=dialog]") || /url\(/.test((el.style && el.style.backgroundImage) || ""));
    // What each registration is for: the places that would be nobody's without it.
    const needed = Object.fromEntries(s.views.map((view) => {
      const others = [...s.views.filter((v) => v !== view).flatMap((v) => v.shows), ...exempt].filter((one) => /^[.#]/.test(one));
      const mine = view.shows.filter((one) => /^[.#]/.test(one));
      return [view.name, [...shows, ...pixels.map((el) => ({ el }))].some(({ el }) => ours(el) && mine.some((m) => el.closest(m)) && !others.some((o) => el.closest(o)))];
    }));
    return {
      loose: shows.filter(({ el }) => !covered(el)).map(({ name, what }) => `${name}: ${what}`),
      pixels: pixels.filter((el) => !covered(el)).map((el) => `${el.tagName}#${el.id}.${el.className}`),
      gone: s.views.flatMap((v) => v.shows).filter((one) => /^[.#]/.test(one) && !root.querySelector(one) && !s.other.querySelector(one)),
      needed,
      names: s.views.map((v) => v.name),
    };
  }, { exempt: Object.keys(NOTHING_OF_A_STUDY), words: OLD_WORDS, levels: OLD_LEVELS });
  expect({ loose: got.loose, pixels: got.pixels }).toEqual({ loose: [], pixels: [] });
  expect([...new Set(got.gone)]).toEqual([".fusion-colorbar", ".viewer-seg-canvas", ".viewer-shape-tip", ".viewer-map-bar"]); // nothing is fused here, and there are no segments and maps (test/ui/segment-shapes.spec.js, segment-surfaces.spec.js)
  // The canvas of the overlay planes is the segments'. Nothing is fused or marked by a CAD report, no scan is over time (test/ui/time-browse.spec.js), and no segmentation is there (test/ui/segmentation.spec.js); a window of its own; a line that another window needs only where its toolbar is cut off; lines in the
  // panes, also the one on whose study it is (test/ui/storage-reader.spec.js), and in the series panel.
  expect(Object.entries(got.needed).filter(([, needed]) => !needed).map(([name]) => name).sort()).toEqual(["CAD marks", "fusion", "the curves over time", "the documents window", "the icons of what is on an image", "the overlay planes", "the parametric maps", "the segmentations", "the windows on other screens", "what extensions say of a study", "which study a pane shows"]);

  const made = {};
  const src = path.join(__dirname, "../../src");
  const files = ["viewer", "extensions", "surface"].flatMap((folder) => fs.readdirSync(path.join(src, folder), { recursive: true }).map((file) => [file, path.join(src, folder, file)]));
  for (const [file, at] of files) {
    if (!file.endsWith(".js") || file.startsWith("vendor")) continue;
    const code = fs.readFileSync(at, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    const places = code.match(/(createElement|\bel)\((doc, )?["'`](canvas|img|video|dialog|iframe|object|embed)["'`]|createElementNS\(|\$\(["'`]<(canvas|img|video|iframe)|<(canvas|img|video|iframe) |new Image\(|role=\\?["']dialog|new OffscreenCanvas\(|\bw(in|indow|)\.open\(|\.open\(""|backgroundImage = /g);
    if (places) made[file] = places.length;
  }
  expect(made).toEqual(Object.fromEntries(Object.entries(MADE_BY_SCRIPTS).map(([file, [count]]) => [file, count])));
  for (const [, who] of Object.values(MADE_BY_SCRIPTS)) if (who) expect(got.names).toContain(who);
});

// What the study does -> what must be gone in the event itself, when everything on the list was told: pictures, measured values
// and documents' words ("made"); and what must be gone once it was read again: names, dates and descriptions too ("all").
const CHANGES = {
  "its objects are replaced and described anew": () => {
    const s = window.__s;
    for (const [i, o] of s.made.objects.entries()) {
      const other = s.synthetic.syntheticImage({ study: o.study, series: o.series, sop: o.sop, number: Number(o.header["00200013"].Value[0]), seriesNumber: Number(o.header["00200011"].Value[0]), levels: o.levels.map((_, k) => 90 + 2 * i + (k % 2)) });
      s.study.replace(s.variant(other, s.fresh(other.header)));
    }
    for (const o of [s.report(1, "NEWER"), s.keyObject(1, "NEWER", [s.made.stack[4]]), s.pdf(1, "NEWER")]) s.study.replace({ ...o, header: { ...o.header, ...s.fresh(o.header) } });
  },
  "its headers are corrected": () => {
    const s = window.__s;
    for (const o of s.all) s.study.header(o.sop, { ...o.header, ...s.fresh(o.header) });
  },
  "its objects are removed": () => window.__s.all.forEach((o) => window.__s.study.remove(o.sop)),
  "its objects fail": () => window.__s.all.forEach((o) => window.__s.study.fail(o.sop, { message: "refused" })),
};

for (const [what, change] of Object.entries(CHANGES)) {
  test(`nothing old is left in any place when ${what}`, async ({ page }) => {
    const popup = await openEverything(page);
    await readable(page, popup);
    const before = await page.evaluate(({ words, levels }) => window.__s.read([...words, window.__s.measured], levels).length, { words: OLD_WORDS, levels: OLD_LEVELS });
    expect(before).toBeGreaterThan(20);
    const corrected = /replaced|corrected/.test(what);
    await page.evaluate(({ fresh, levels }) => {
      const s = window.__s;
      const one = (vr, value) => ({ vr, Value: [value] });
      s.fresh = (header) => ({
        "00080020": one("DA", fresh.date), "00080050": one("SH", fresh.accession), "00081030": one("LO", fresh.study), "0008103E": one("LO", `FRESH ${header["00200011"].Value[0]}`),
        "00100010": { vr: "PN", Value: [{ Alphabetic: fresh.name }] }, "00100020": one("LO", fresh.id), "00100030": one("DA", fresh.born),
      });
      s.describe = () => s.study.describe({ patientName: fresh.name, patientId: fresh.id, patientBirthDate: fresh.born, studyDate: fresh.date, accessionNumber: fresh.accession, studyDescription: fresh.study });
      s.first = new Promise((resolve) => {
        window.DV.studyViews.register({ name: "this test", shows: ["nothing"], replaced: () => resolve(s.read(["OLD WORDS", s.measured], levels).map((p) => `${p.name}: ${p.what}`)), reread: () => resolve(null) });
      });
      // One event for all of it, when everything is stored.
      s.deliver = s.study.deliver;
      s.said = "NEWER"; // the host knows first
      s.study.deliver = () => {};
    }, { fresh: NEW, levels: OLD_LEVELS });
    await page.evaluate(change);
    const inTheEvent = await page.evaluate((described) => {
      const s = window.__s;
      s.study.deliver = s.deliver;
      if (described) s.describe();
      else s.study.describe({});
      return s.first;
    }, corrected);
    if (what !== "its headers are corrected") expect(inTheEvent).toEqual([]);
    // Removed and failed objects take no name with them: the study is still this patient's.
    // A correction is of the patient, the study and the series: a report says what its file says.
    const words = what === "its headers are corrected" ? OLD_WORDS.filter((w) => w !== "OLD WORDS") : corrected ? OLD_WORDS : ["OLD WORDS"];
    const levels = what === "its headers are corrected" ? null : OLD_LEVELS;
    const left = () => page.evaluate(({ words: w, levels: l }) => window.__s.read(l ? [...w, window.__s.measured] : w, l).map((p) => `${p.name}: ${p.what}`), { words, levels });
    await expect.poll(left, { timeout: 15000 }).toEqual([]);
    await page.waitForTimeout(500);
    expect(await left()).toEqual([]);
    if (corrected) await expect(page.locator("#viewer #patient-info-meta")).toContainText("NEW-11");
  });
}
