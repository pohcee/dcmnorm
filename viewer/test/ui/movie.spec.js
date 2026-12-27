const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { repoFile, openFiles, openPhantom } = require("./write-helpers");

// Save Movie (docs/viewer.md "Save Movie") in the local viewer, with a stand-in for dcmnorm-wasm's MovieWriter: it is added
// to the module that the page's workers load (in the place of the real one), and its "file" is a line of JSON and, for each frame, the pixels at a grid of
// points. So the tests see which pixels went into the encoder; that the real encoder makes them a playable movie is for the tests at
// the end, which play the file in a <video>.

const GRID = { columns: 16, rows: 12 };
const at = (size, n, k) => Math.floor(((k + 0.5) * size) / n);

const REAL = "export class MovieWriter {";
const FAKE = `
export class MovieWriter {
  constructor(width, height, rate, format) { Object.assign(this, { width, height, rate, format, count: 0 }); this.points = []; }
  addRgba(pixels) {
    if (!(pixels instanceof Uint8ClampedArray) || pixels.length !== this.width * this.height * 4) throw new Error("wrong frame");
    const until = performance.now() + SLOW_MS;
    while (performance.now() < until);
    this.count += 1;
    for (let r = 0; r < ${GRID.rows}; r++) for (let c = 0; c < ${GRID.columns}; c++) {
      const i = (Math.floor(((r + 0.5) * this.height) / ${GRID.rows}) * this.width + Math.floor(((c + 0.5) * this.width) / ${GRID.columns})) * 4;
      this.points.push(pixels[i], pixels[i + 1], pixels[i + 2]);
    }
  }
  finish() {
    const { width, height, rate, format, count } = this;
    const head = new TextEncoder().encode(JSON.stringify({ width, height, rate, format, count }) + "\\n");
    const out = new Uint8Array(head.length + this.points.length);
    out.set(head);
    out.set(this.points, head.length);
    return { mimeType: "video/mp4", data: out };
  }
  free() {}
}
`;

// What the page's live regions say from now on, in order, in window.__said.
async function hearLiveRegions(page) {
  await page.evaluate(() => {
    window.__said = [];
    new MutationObserver((changes) => {
      for (const region of new Set(changes.map(({ target }) => (target.closest ? target : target.parentElement)?.closest("[aria-live], [role=status], [role=alert]")))) {
        const text = region && region.textContent.trim();
        if (text) window.__said.push(text);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
}

async function withEncoder(context, { slowMs = 0 } = {}) {
  await context.route("**/vendor/dcmnorm-wasm/dcmnorm_wasm.js", async (route) => {
    const response = await route.fetch({ maxRetries: 3 }); // only for a kept connection that the server has just closed
    const body = await response.text();
    expect(body).toContain(REAL);
    await route.fulfill({ response, body: body.replace(REAL, `${FAKE.replace("SLOW_MS", String(slowMs))}class RealMovieWriter {`) });
  });
}

async function openClip(page, name) {
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [repoFile(`video/mpeg2/${name}.dcm`)]);
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

const dialog = (page) => page.locator("#movie-save-modal");

async function openDialog(page) {
  // A toolbar with long patient details has it in the More menu.
  const button = page.locator("#btn-save-movie");
  await expect.poll(() => button.evaluate((el) => el.style.display), { timeout: 20000 }).not.toBe("none");
  if (!(await button.isVisible())) await page.locator("#btn-toolbar-more").click();
  await button.click();
  await expect(dialog(page)).toBeVisible();
}

async function save(page) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), dialog(page).getByRole("button", { name: "Save" }).click()]);
  await expect(dialog(page)).toHaveCount(0);
  const bytes = fs.readFileSync(await download.path());
  const end = bytes.indexOf(10);
  const head = JSON.parse(bytes.subarray(0, end).toString());
  const size = GRID.columns * GRID.rows * 3;
  const points = bytes.subarray(end + 1);
  expect(points.length).toBe(head.count * size);
  return { ...head, name: download.suggestedFilename(), frames: Array.from({ length: head.count }, (_, k) => [...points.subarray(k * size, (k + 1) * size)]) };
}

// The same points of every frame of a clip, decoded by dcmnorm-wasm in this process.
async function decoded(name) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const bytes = new Uint8Array(fs.readFileSync(repoFile(`video/mpeg2/${name}.dcm`)));
  const index = wasm.indexVideo(bytes);
  const { rows, columns, samplesPerPixel } = index;
  const frames = [];
  for (const segment of index.segments) {
    const parts = [];
    for (let i = 0; i < segment.spans.length; i += 2) parts.push(Buffer.from((index.stream || bytes).subarray(segment.spans[i], segment.spans[i] + segment.spans[i + 1])));
    const decoder = new wasm.VideoSegmentDecoder(new Uint8Array(Buffer.concat(parts)), segment.index, { rows, columns, samplesPerPixel }, segment.firstFrame, segment.frameCount);
    for (let frame; (frame = decoder.next()); ) {
      const points = [];
      for (let r = 0; r < GRID.rows; r++) for (let c = 0; c < GRID.columns; c++) {
        const i = at(rows, GRID.rows, r) * columns + at(columns, GRID.columns, c);
        for (let k = 0; k < 3; k++) points.push(samplesPerPixel === 1 ? frame.data[i] : frame.data[i * 4 + k]);
      }
      frames.push(points);
    }
    decoder.free();
  }
  return { rows, columns, frames, frameRate: index.frameRate };
}

const furthest = (a, b) => a.reduce((most, v, i) => Math.max(most, Math.abs(v - b[i])), 0);

// What the pane shows and how, to compare before and after.
const paneState = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const m = c.mprController;
    const { canvas } = m.gpuRenderer;
    m.gpuRenderer.redrawLast();
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const g = copy.getContext("2d");
    g.drawImage(canvas, 0, 0);
    const { data } = g.getImageData(0, 0, copy.width, copy.height);
    let hash = 0;
    for (let i = 0; i < data.length; i++) hash = (Math.imul(hash, 31) + data[i]) | 0;
    return { frame: c.selectedFrameIndex, window: [c.currentWindowCenter, c.currentWindowWidth], image: c.viewerImageState, camera: m.active ? [m.origin, m.rowDir, m.colDir, m.spacingMm, m.getVolumeState()] : null, size: [canvas.width, canvas.height], hash };
  });

async function openVolume(page) {
  await openPhantom(page);
  await page.evaluate(() => DV.viewportGrid.controllers[0].setMprView("3d"));
  await expect.poll(() => page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; return c._isVolumeRendering() && !c.mprController.buildingVolume && !!c.mprController.gpuRenderer.volumeMeta; }), { timeout: 60000 }).toBe(true);
  await page.evaluate(() => {
    const m = DV.viewportGrid.controllers[0].mprController;
    m.rotate(25, 10);
    m.zoomVolumeBy(1.3);
    m.settleVolume();
  });
  // The toolbar of a 3D pane is of another height: the pane is drawn again at its new size.
  await expect.poll(async () => { const sizes = []; for (let n = 0; n < 4; n++) { sizes.push((await paneState(page)).size.join("x")); await page.waitForTimeout(100); } return new Set(sizes).size; }, { timeout: 20000 }).toBe(1);
}

test.describe("Save Movie", () => {
  test("a video: every frame in order at the chosen rate, as it is shown; the pane stays as it was", async ({ page, context }) => {
    await withEncoder(context);
    await openClip(page, "real_us_phantom");
    const expected = await decoded("real_us_phantom");
    await expect.poll(() => page.evaluate(() => !!DV.viewportGrid.controllers[0]._stackTextureKey), { timeout: 30000 }).toBe(true);
    await page.evaluate(async () => { const c = DV.viewportGrid.controllers[0]; c.selectedFrameIndex = 7; await c.renderCurrentSeriesImage(); });
    const before = await paneState(page);

    await openDialog(page);
    const rate = dialog(page).getByLabel("Frames per second");
    await expect(rate).toHaveValue(String(Math.round((await page.evaluate(() => DV.viewportGrid.controllers[0].playbackFps)) * 100) / 100));
    await expect(dialog(page).getByLabel("Seconds for one turn")).toBeHidden();
    await rate.fill("0");
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await expect(dialog(page).getByRole("alert")).toContainText("The frame rate is a number from 0.1 to 120");
    await rate.fill("12.5");
    await expect(dialog(page)).toContainText("60 frames, 4.8 seconds");
    const movie = await save(page);

    expect([movie.width, movie.height, movie.rate, movie.format, movie.count]).toEqual([expected.columns, expected.rows, 12.5, "mp4", 60]);
    expect(movie.name).toMatch(/-cine\.mp4$/);
    movie.frames.forEach((frame, k) => expect(furthest(frame, expected.frames[k]), `frame ${k + 1}`).toBeLessThanOrEqual(1));
    expect(await paneState(page)).toEqual(before);
  });

  test("a grey image: in the pane's window, and inverted as the pane is", async ({ page, context }) => {
    await withEncoder(context);
    await openClip(page, "grey");
    const expected = await decoded("grey");
    await expect.poll(() => page.evaluate(() => !!DV.viewportGrid.controllers[0]._stackTextureKey), { timeout: 30000 }).toBe(true);
    await page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      await c.updateWindowLevel(100, 80);
      c.viewerImageState.invert = true;
      c.applyViewerImageState();
    });
    await openDialog(page);
    const movie = await save(page);
    expect(movie.count).toBe(expected.frames.length);
    const shown = (v) => 255 - 255 * Math.min(1, Math.max(0, (v - 99.5) / 79 + 0.5));
    movie.frames.forEach((frame, k) => expect(furthest(frame, expected.frames[k].map(shown)), `frame ${k + 1}`).toBeLessThanOrEqual(2));
  });

  test("a screen reader hears the start and the end, not every frame", async ({ page, context }) => {
    await withEncoder(context);
    await openClip(page, "real_us_phantom");
    await openDialog(page);
    await hearLiveRegions(page);
    await save(page);
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.__said)).toEqual(["Saving 60 frames", "Movie saved"]);
  });

  test("a damaged frame is named, and no movie is saved", async ({ page, context, consoleErrors }) => {
    consoleErrors.allow(/Save Movie failed/);
    await withEncoder(context);
    await openClip(page, "flipped");
    let downloads = 0;
    page.on("download", () => (downloads += 1));
    await openDialog(page);
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await expect(dialog(page).getByRole("alert")).toHaveText(/^Frame 12 is damaged \(.+\), so no movie was saved\.$/, { timeout: 30000 });
    await expect(dialog(page).getByRole("button", { name: "Save" })).toBeEnabled();
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(downloads).toBe(0);
  });

  test("progress is shown, and Cancel ends it", async ({ page, context }) => {
    await withEncoder(context, { slowMs: 100 });
    await openClip(page, "real_us_phantom");
    let downloads = 0;
    page.on("download", () => (downloads += 1));
    const before = await paneState(page);
    await openDialog(page);
    await hearLiveRegions(page);
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await expect(dialog(page)).toContainText(/Frame ([5-9]|[1-5]\d) of 60/, { timeout: 30000 });
    // Said once, not at every frame.
    expect(await page.evaluate(() => window.__said)).toEqual(["Saving 60 frames"]);
    await expect(dialog(page).getByRole("progressbar", { name: "Saving the movie" })).toBeVisible();
    await expect(dialog(page).getByLabel("Frames per second")).toBeDisabled();
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await expect(dialog(page)).toHaveCount(0);
    await page.waitForTimeout(500);
    expect(downloads).toBe(0);
    expect(await paneState(page)).toEqual(before);
  });

  test("3D: one turn about the chosen axis from the current view, which the pane keeps", async ({ page, context }) => {
    test.setTimeout(120000);
    await withEncoder(context);
    await openVolume(page);
    const before = await paneState(page);
    // The views that the movie must show, drawn by turning the pane's own camera: a quarter turn is five steps of twenty.
    const view = (axis, degrees) =>
      page.evaluate(({ axis, degrees, grid }) => {
        const c = DV.viewportGrid.controllers[0];
        const m = c.mprController;
        const { rowDir, colDir } = m;
        if (axis === "vertical") m.rowDir = DV.mprNormalize(DV.mprRotateAboutAxis(rowDir, colDir, degrees));
        else m.colDir = DV.mprNormalize(DV.mprRotateAboutAxis(colDir, rowDir, degrees));
        m._drawGpuVolume("full");
        const canvas = c.getGpuCanvasElement();
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        const g = copy.getContext("2d");
        g.fillRect(0, 0, copy.width, copy.height);
        g.drawImage(canvas, 0, 0);
        Object.assign(m, { rowDir, colDir });
        m._drawGpuVolume("full");
        const points = [];
        for (let r = 0; r < grid.rows; r++) for (let k = 0; k < grid.columns; k++) points.push(...g.getImageData(Math.floor(((k + 0.5) * copy.width) / grid.columns), Math.floor(((r + 0.5) * copy.height) / grid.rows), 1, 1).data.slice(0, 3));
        return points;
      }, { axis, degrees, grid: GRID });

    for (const axis of ["vertical", "horizontal"]) {
      await expect(page.locator("#btn-save-movie")).toBeVisible();
      await openDialog(page);
      await dialog(page).getByLabel("Turn the volume").selectOption(axis);
      await dialog(page).getByLabel("Seconds for one turn").fill("2");
      await dialog(page).getByLabel("Frames per second").fill("10");
      await expect(dialog(page)).toContainText("20 frames, 2 seconds");
      const movie = await save(page);
      expect([movie.width, movie.height, movie.rate, movie.count]).toEqual([...before.size, 10, 20]);
      expect(movie.name).toMatch(/-3d\.mp4$/);
      expect(movie.frames[0]).toEqual(await view(axis, 0));
      expect(movie.frames[5]).toEqual(await view(axis, 90));
      expect(movie.frames[19]).toEqual(await view(axis, 342)); // a step before the start
      expect(furthest(movie.frames[0], movie.frames[5])).toBeGreaterThan(10);
      expect(await paneState(page)).toEqual(before);
    }
  });

  test("while a movie is made the dialog has the focus and the keys; it is of the pane as it was; then all is given back", async ({ page, context }) => {
    await withEncoder(context, { slowMs: 60 });
    await openClip(page, "grey");
    await expect.poll(() => page.evaluate(() => !!DV.viewportGrid.controllers[0]._stackTextureKey), { timeout: 30000 }).toBe(true);
    const expected = await decoded("grey");
    await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(100, 80));
    const before = await paneState(page);
    const keys = async () => { for (const key of ["i", "a", "1", "ArrowDown", "ArrowRight", "Shift+ArrowDown", "r", "v", "End", " "]) await page.keyboard.press(key); };
    const focused = () => page.evaluate(() => { const el = document.activeElement; return el.closest("#movie-save-modal") ? el.textContent.trim() || el.id : el.id || el.tagName; });

    // Open, not saving yet: keys go nowhere, also when the focus has been lost.
    await openDialog(page);
    await expect.poll(focused).toBe("movie-save-rate");
    await page.evaluate(() => document.activeElement.blur());
    await keys();
    expect(await paneState(page)).toEqual(before);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    expect(await focused()).toBe("btn-save-movie");

    // Saving: Cancel has the focus.
    await openDialog(page);
    await expect.poll(focused).toBe("movie-save-rate"); // it is all in: it takes the focus then, and a space below would press Cancel
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 60000 }),
      (async () => {
        await dialog(page).getByRole("button", { name: "Save" }).click();
        await expect(dialog(page)).toContainText(/Frame [1-9]\d* of/);
        expect(await focused()).toBe("Cancel");
        await page.keyboard.press("i"); // (a space would press Cancel)
        await page.evaluate(() => document.activeElement.blur());
        await keys();
        // Not by a key, but by something else in the viewer: not into the movie either.
        await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(20, 10));
      })(),
    ]);
    await expect(dialog(page)).toHaveCount(0);
    expect(await focused()).toBe("btn-save-movie");
    const bytes = fs.readFileSync(await download.path());
    const points = bytes.subarray(bytes.indexOf(10) + 1);
    const size = GRID.columns * GRID.rows * 3;
    const shown = (v) => 255 * Math.min(1, Math.max(0, (v - 99.5) / 79 + 0.5));
    expected.frames.forEach((frame, k) => expect(furthest([...points.subarray(k * size, (k + 1) * size)], frame.map(shown)), `frame ${k + 1}`).toBeLessThanOrEqual(2));
    await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(100, 80));
    expect(await paneState(page)).toEqual(before);

    // Escape ends a movie that is being made, with the focus in the dialog or not.
    for (const blur of [false, true]) {
      await openDialog(page);
      await dialog(page).getByRole("button", { name: "Save" }).click();
      await expect(dialog(page)).toContainText(/Frame [1-9]\d* of/);
      if (blur) await page.evaluate(() => document.activeElement.blur());
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
    }
  });

  test("Save pressed while the dialog is still coming in: Cancel has the focus and keeps it", async ({ page, context }) => {
    await withEncoder(context, { slowMs: 60 });
    await openClip(page, "grey");
    await page.evaluate(() => {
      const $m = DVMovieSave.open(DV.viewportGrid.controllers[0]);
      window.__shown = new Promise((resolve) => $m.on("shown.bs.modal", () => setTimeout(resolve)));
      $m.find("form").trigger("submit");
      return window.__shown;
    });
    await expect(dialog(page)).toContainText(/Frame [1-9]\d* of/);
    expect(await page.evaluate(() => document.activeElement.textContent.trim())).toBe("Cancel");
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
  });

  test("the dialog shows the first frame as it is saved, and says what is in the movie and what is not", async ({ page, context }) => {
    await withEncoder(context);
    await openClip(page, "real_us_phantom");
    const expected = await decoded("real_us_phantom");
    await page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; c.viewerImageState.invert = true; c.viewerImageState.zoom = 3; c.applyViewerImageState(); c.startMultiframePlayback(); });
    await openDialog(page);
    await expect(dialog(page)).toContainText("The movie shows the whole image in the window that is set now. Zoom, pan, rotation, flips, measurements and annotations are not in it. Text that is part of the image is, such as a name or a date.");
    const preview = dialog(page).getByRole("img", { name: "The movie's first frame" });
    await expect(preview).toBeVisible({ timeout: 30000 });
    const points = await preview.evaluate((canvas, grid) => {
      const g = canvas.getContext("2d");
      const out = [canvas.width, canvas.height];
      for (let r = 0; r < grid.rows; r++) for (let k = 0; k < grid.columns; k++) out.push(...g.getImageData(Math.floor(((k + 0.5) * canvas.width) / grid.columns), Math.floor(((r + 0.5) * canvas.height) / grid.rows), 1, 1).data.slice(0, 3));
      return out;
    }, GRID);
    expect(points.slice(0, 2)).toEqual([expected.columns, expected.rows]);
    expect(furthest(points.slice(2), expected.frames[0].map((v) => 255 - v))).toBeLessThanOrEqual(1);
    // It was playing: it plays on afterwards.
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].playbackTimer)).toBe(false);
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => !!DV.viewportGrid.controllers[0].playbackTimer)).toBe(true);
  });

  test("3D: the pane's size changes while the movie is made, the movie's does not", async ({ page, context }) => {
    test.setTimeout(120000); // two whole turns
    await withEncoder(context, { slowMs: 60 });
    await openVolume(page);
    const before = await paneState(page);
    const turn = async (resize) => {
      await openDialog(page);
      await expect(dialog(page)).toContainText("The movie shows one turn of the volume from the view, window and crop that are set now.");
      await expect(dialog(page).getByRole("img", { name: "The movie's first frame" })).toBeVisible();
      await dialog(page).getByLabel("Seconds for one turn").fill("2");
      await dialog(page).getByLabel("Frames per second").fill("10");
      const saving = save(page);
      if (resize) {
        await expect(dialog(page)).toContainText(/Frame ([2-9]|1\d) of 20/);
        await page.setViewportSize({ width: 900, height: 700 });
        await page.evaluate(() => DV.viewportGrid.controllers[0].mprController.rotate(40, 0));
      }
      return saving;
    };
    const whole = await turn(false);
    const resized = await turn(true);
    expect([resized.width, resized.height]).toEqual(before.size);
    resized.frames.forEach((frame, k) => expect(furthest(frame, whole.frames[k]), `frame ${k + 1}`).toBe(0));
    // The pane has its own size and view again.
    const fit = await page.evaluate(() => { const c = DV.viewportGrid.controllers[0].getGpuCanvasElement(); return [c.width, c.height, c.parentElement.clientWidth, c.parentElement.clientHeight]; });
    expect(fit.slice(0, 2)).toEqual(fit.slice(2));
  });

  test("a video that can't be played has no Save Movie, and neither has one that has not been read yet", async ({ page, context, consoleErrors }, testInfo) => {
    consoleErrors.allow(/./);
    await withEncoder(context);
    const broken = fs.readFileSync(repoFile("video/mpeg2/real_us_phantom.dcm"));
    broken.fill(0xff, broken.length >> 4);
    const file = testInfo.outputPath("broken.dcm");
    fs.writeFileSync(file, broken);
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await openFiles(page, [file]);
    await expect(page.locator("#viewport-grid")).toContainText("This series is a video, which", { timeout: 30000 });
    await expect(page.locator("#btn-save-movie")).toBeHidden();
    await page.evaluate(() => DV.viewportGrid.controllers[0].downloadCurrentMovie());
    await expect(dialog(page)).toHaveCount(0);

    // One that is being read: its stream's index is held back.
    await page.goto("about:blank");
    await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
    await page.waitForFunction(() => !!globalThis.DVWasmStudySource);
    await page.evaluate(() => {
      const proto = DVWasmStudySource.WasmStudySource.prototype;
      const { _openVideo } = proto;
      const gate = new Promise((open) => (globalThis.letThrough = open));
      proto._openVideo = async function (...args) { await gate; return _openVideo.apply(this, args); };
    });
    await openFiles(page, [repoFile("video/mpeg2/real_us_phantom.dcm")]);
    await page.waitForFunction(() => typeof DV.viewportGrid !== "undefined" && DV.viewportGrid?.controllers[0]?.getSelectedImageInstance());
    await page.waitForTimeout(500);
    await expect(page.locator("#btn-save-movie")).toBeHidden();
    await page.evaluate(() => DV.viewportGrid.controllers[0].downloadCurrentMovie());
    await expect(dialog(page)).toHaveCount(0);
    await page.evaluate(() => globalThis.letThrough());
    await expect(page.locator("#btn-save-movie")).toBeVisible({ timeout: 30000 });
  });
});

// The file played in a <video> of the page: {width, height, duration, frames: [the points of the frame shown at each of
// `times`]}.
const played = (page, bytes, times) =>
  page.evaluate(async ({ base64, times, grid }) => {
    const video = document.createElement("video");
    video.muted = true;
    const once = (event) => new Promise((resolve, reject) => {
      video.addEventListener(event, resolve, { once: true });
      video.addEventListener("error", () => reject(new Error(`the <video> can't play it: ${video.error && video.error.message}`)), { once: true });
    });
    const url = URL.createObjectURL(new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))]));
    const loaded = once("loadeddata");
    video.src = url;
    await loaded;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const g = canvas.getContext("2d", { willReadFrequently: true });
    const frames = [];
    for (const time of times) {
      const seeked = once("seeked");
      // `seeked` comes before the frame can be drawn. (No frame comes when the one shown is asked for again.)
      const presented = new Promise((resolve) => video.requestVideoFrameCallback(resolve));
      video.currentTime = time;
      await seeked;
      await Promise.race([presented, new Promise((resolve) => setTimeout(resolve, 1000))]);
      g.drawImage(video, 0, 0);
      const { data } = g.getImageData(0, 0, canvas.width, canvas.height);
      const points = [];
      for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.columns; c++) {
        const i = (Math.floor(((r + 0.5) * canvas.height) / grid.rows) * canvas.width + Math.floor(((c + 0.5) * canvas.width) / grid.columns)) * 4;
        points.push(data[i], data[i + 1], data[i + 2]);
      }
      frames.push(points);
    }
    URL.revokeObjectURL(url);
    return { width: canvas.width, height: canvas.height, duration: video.duration, frames };
  }, { base64: Buffer.from(bytes).toString("base64"), times, grid: GRID });

// What the file itself says: its brand and how many frames its sample table has.
function container(bytes) {
  const file = Buffer.from(bytes);
  const stsz = file.indexOf("stsz");
  return { brand: file.toString("latin1", 8, 12), count: file.readUInt32BE(stsz + 12) };
}

async function saveReal(page, { rate, format } = {}) {
  if (format) {
    await page.evaluate((format) => {
      const real = globalThis.DVMovieEncoder;
      globalThis.DVMovieEncoder = { create: (options) => real.create({ ...options, format }) };
    }, format);
  }
  await openDialog(page);
  if (rate) await dialog(page).getByLabel("Frames per second").fill(String(rate));
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 120000 }), dialog(page).getByRole("button", { name: "Save" }).click()]);
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement.id)).toMatch(/^btn-(save-movie|toolbar-more)$/);
  return fs.readFileSync(await download.path());
}

async function openMade(page, testInfo, make) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const { bytes } = make(F, await F.loadWasm());
  const file = testInfo.outputPath("made.dcm");
  fs.writeFileSync(file, bytes);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [file]);
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  return F;
}

// The colours at the points of frame k of colourClip.
function clipPoints(F, k, size) {
  const points = [];
  for (let r = 0; r < GRID.rows; r++) for (let c = 0; c < GRID.columns; c++) points.push(...F.clipColour(k, at(size.rows, GRID.rows, r), at(size.cols, GRID.columns, c), size));
  return points;
}

// A file whose frames have a window and a rescale of their own (fixtures.mjs perFrameWindows), as each is to be shown.
const OWN = { frames: 40, rows: 64, cols: 128 };
const OVERLAY = [
  [0x60000010, "US", 64], [0x60000011, "US", 128], [0x60000040, "CS", "G"], [0x60000050, "SS", [1, 1]], [0x60000100, "US", 1], [0x60000102, "US", 0], [0x60003000, "OW", new Uint8Array(1024)],
].map(([tag, vr, value]) => ({ tag, vr, value }));
const ownPoints = (n, [center, width] = [60 + 3 * n, 80]) => Array.from({ length: GRID.rows * GRID.columns * 3 }, (_, i) => {
  const col = at(OWN.cols, GRID.columns, Math.floor(i / 3) % GRID.columns);
  const value = Math.round((col * 255) / (OWN.cols - 1)) - n;
  return 255 * Math.min(1, Math.max(0, (value - center + 0.5) / (width - 1) + 0.5));
});
async function openOwn(page, testInfo, opts = {}) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const file = testInfo.outputPath("own.dcm");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, F.perFrameWindows(await F.loadWasm(), { ...OWN, ...opts }).bytes);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  await openFiles(page, [file]);
  await expect(page.locator("#viewport-grid .viewport-pane").first()).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

test.describe("Save Movie of frames that have a window and a rescale of their own", () => {
  const MPEG2 = "1.2.840.10008.1.2.4.100";
  // [name, file, how far a pixel may be off: MPEG-2 is lossy, and the window makes three times as much of it]
  for (const [name, opts, off] of [["native", {}, 2], ["a video", { ts: MPEG2 }, 8], ["native with an overlay plane, rendered by the source", { extra: OVERLAY }, 2], ["a video with an overlay plane", { ts: MPEG2, extra: OVERLAY }, 8]]) {
    test(`${name}: each frame in its own, whichever is shown; the reader's window is for all`, async ({ page, context }, testInfo) => {
      test.setTimeout(60000);
      await withEncoder(context);
      await openOwn(page, testInfo, opts);
      for (const shown of [0, 20]) {
        await page.evaluate(async (k) => { const c = DV.viewportGrid.controllers[0]; c.selectedFrameIndex = k; await c.renderCurrentSeriesImage(); }, shown);
        await openDialog(page);
        const movie = await save(page);
        expect(movie.count).toBe(OWN.frames);
        movie.frames.forEach((frame, n) => expect(furthest(frame, ownPoints(n)), `frame ${n + 1}, saved at ${shown + 1}`).toBeLessThanOrEqual(off));
      }
      await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(100, 90));
      await openDialog(page);
      const movie = await save(page);
      movie.frames.forEach((frame, n) => expect(furthest(frame, ownPoints(n, [100, 90])), `frame ${n + 1}, the reader's window`).toBeLessThanOrEqual(off));
    });
  }

  test("the automatic window: each frame in its own, as the pane shows it", async ({ page, context }, testInfo) => {
    await withEncoder(context);
    await openOwn(page, testInfo);
    const windows = await page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      c.selectWindowLevelPreset(DV.VC_WINDOW_LEVEL_AUTO_INDEX);
      const seen = [];
      for (const k of [0, 20, 39]) {
        c.selectedFrameIndex = k;
        await c.renderCurrentSeriesImage();
        for (let i = 0; i < 100 && !c._autoWindowCache.has(c._autoWindowCacheKey(c.getSelectedImageInstance())); i++) await new Promise((r) => setTimeout(r, 20));
        const { windowCenter, windowWidth } = c._autoWindowCache.get(c._autoWindowCacheKey(c.getSelectedImageInstance()));
        seen.push([k, [windowCenter, windowWidth]]);
      }
      return seen;
    });
    await openDialog(page);
    const movie = await save(page);
    for (const [n, window] of windows) expect(furthest(movie.frames[n], ownPoints(n, window)), `frame ${n + 1}`).toBeLessThanOrEqual(2);
  });

  for (const [name, opts, off] of [["native", {}, 2], ["a video", { ts: MPEG2 }, 8], ["native with an overlay plane, rendered by the source", { extra: OVERLAY }, 2], ["a video with an overlay plane", { ts: MPEG2, extra: OVERLAY }, 8]]) {
    test(`${name}, without a window: each frame in its own range of values, whichever is shown`, async ({ page, context }, testInfo) => {
      test.setTimeout(60000);
      await withEncoder(context);
      await openOwn(page, testInfo, { ...opts, windows: false });
      // Frame n holds whole numbers from 0 to 255 - 4n, and is to be shown from black to white.
      const ramp = (n) => Array.from({ length: GRID.rows * GRID.columns * 3 }, (_, i) => (Math.round((at(OWN.cols, GRID.columns, Math.floor(i / 3) % GRID.columns) * (255 - 4 * n)) / (OWN.cols - 1)) * 255) / (255 - 4 * n));
      for (const shown of [0, 35]) {
        await page.evaluate(async (k) => { const c = DV.viewportGrid.controllers[0]; c.selectedFrameIndex = k; await c.renderCurrentSeriesImage(); }, shown);
        await openDialog(page);
        const movie = await save(page);
        expect(movie.count).toBe(OWN.frames);
        movie.frames.forEach((frame, n) => expect(furthest(frame, ramp(n)), `frame ${n + 1}, saved at ${shown + 1}`).toBeLessThanOrEqual(off));
      }
    });
  }

  for (const windows of [true, false]) test(`a server that makes the movie is told a window only when the reader set one: frames ${windows ? "with" : "without"} a window`, async ({ page }, testInfo) => {
    await openOwn(page, testInfo, { windows });
    // The pane has drawn the shown frame in a window, the frame's own.
    await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].currentWindowWidth)).toBeGreaterThan(1);
    const asked = await page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      const seen = [];
      const request = c.source.wsRequest.bind(c.source);
      c.source.wsRequest = (action, payload) => {
        if (action === "studies.movie" || (action === "studies.render" && document.getElementById("movie-save-modal"))) seen.push([action, payload.windowCenter ?? null, payload.windowWidth ?? null]);
        return action === "studies.movie" ? Object.assign(Promise.resolve({ dataBytes: new Uint8Array([1]) }), { requestId: "x" }) : request(action, payload);
      };
      c.drawsStoredImageDirectly = () => false;
      c.sourceCan = () => true;
      const save = async () => {
        DVMovieSave.open(c);
        for (let i = 0; i < 100 && document.querySelector(".movie-save-preview").hidden; i++) await new Promise((r) => setTimeout(r, 50));
        document.querySelector("#movie-save-modal form button[type=submit]").click();
        for (let i = 0; i < 100 && document.getElementById("movie-save-modal"); i++) await new Promise((r) => setTimeout(r, 50));
      };
      await save();
      c.seriesWindowLevelOverride = { center: 100, width: 90 };
      c.seriesWindowLevelOverrideSeriesUid = c.getActiveSeriesInstanceUIDForOverride();
      await save();
      return seen;
    });
    expect(asked).toEqual([["studies.render", null, null], ["studies.movie", null, null], ["studies.render", 100, 90], ["studies.movie", 100, 90]]);
  });

  test("the file's own rate: the mean of FrameTimeVector; one outside what a movie can have is said", async ({ page, context }, testInfo) => {
    await withEncoder(context);
    const times = (value) => [{ tag: 0x00181065, vr: "DS", value: ["0", ...Array.from({ length: 39 }, () => String(value))] }];
    const offered = async (value) => {
      await openOwn(page, testInfo, { extra: times(value) });
      await openDialog(page);
      return { rate: await dialog(page).getByLabel("Frames per second").inputValue(), note: await dialog(page).locator(".movie-save-rate-note").innerText(), fps: await page.evaluate(() => [DV.viewportGrid.controllers[0].playbackFps, document.getElementById("multiframe-fps").value]) };
    };
    expect(await offered(40)).toEqual({ rate: "25", note: "", fps: [25, "25"] });
    expect(await offered(2000)).toEqual({ rate: "0.5", note: "", fps: [0.5, "0.5"] });
    expect(await offered(20000)).toEqual({ rate: "0.1", note: "The file's own rate is 0.05 frames per second, which is outside 0.1 to 120.", fps: [0.1, "0.1"] });
    expect(await offered(1)).toEqual({ rate: "120", note: "The file's own rate is 1000 frames per second, which is outside 0.1 to 120.", fps: [120, "120"] });
  });

  for (const playing of [false, true]) {
    test(`the FPS field takes 0.1 to 120, a key at a time${playing ? ", while the image plays" : ""}`, async ({ page }, testInfo) => {
      await openOwn(page, testInfo);
      const field = page.locator("#multiframe-fps");
      const rate = () => page.evaluate(() => DV.viewportGrid.controllers[0].playbackFps);
      if (playing) await page.locator("#btn-multiframe-play").click();
      for (const [typed, fps] of [["0.25", 0.25], ["12.5", 12.5], ["24", 24], ["0.01", 0.1], ["500", 120]]) {
        await field.press("ControlOrMeta+a");
        await field.pressSequentially(typed, { delay: 60 });
        expect(await field.inputValue()).toBe(typed);
        expect(await rate()).toBe(fps);
        await field.press("Enter");
        expect(await field.inputValue()).toBe(String(fps));
      }
      // Emptied: the rate stays, and is shown again.
      await field.press("ControlOrMeta+a");
      await field.press("Delete");
      await field.press("Enter");
      expect([await rate(), await field.inputValue()]).toEqual([120, "120"]);
    });
  }
});

test.describe("Save Movie with dcmnorm-wasm's own encoder: the file plays in a <video>", () => {
  // [frames, size, rate asked for, seconds that the movie takes, format]
  for (const [name, size, rate, perSecond, format] of [
    ["mp4, 29.97", { rows: 96, cols: 128 }, 29.97, 30000 / 1001, undefined],
    ["mov, 10", { rows: 96, cols: 128 }, 10, 10, "mov"],
    ["mp4, 0.1", { rows: 96, cols: 128 }, 0.1, 0.1, undefined],
    ["mp4, an odd size", { rows: 97, cols: 129 }, 25, 25, undefined],
    ["mp4, from colour JPEG frames", { rows: 96, cols: 128, ts: "1.2.840.10008.1.2.4.50" }, 12.5, 12.5, undefined],
  ]) {
    test(`a multi-frame that is no video: ${name}`, async ({ page }, testInfo) => {
      const F = await openMade(page, testInfo, (F, wasm) => F.colourClip(wasm, { frames: 30, ...size }));
      const bytes = await saveReal(page, { rate, format });
      const { brand, count } = container(bytes);
      expect(count).toBe(30);
      expect(brand).toBe(format === "mov" ? "qt  " : "mp42");
      const shown = [0, 1, 14, 28, 29];
      const movie = await played(page, bytes, shown.map((k) => (k + 0.5) / perSecond));
      expect([movie.width, movie.height]).toEqual([size.cols + (size.cols % 2), size.rows + (size.rows % 2)]);
      expect(movie.duration).toBeCloseTo(30 / perSecond, 2);
      movie.frames.forEach((frame, i) => expect(furthest(frame, clipPoints(F, shown[i], size)), `frame ${shown[i] + 1}`).toBeLessThanOrEqual(12));
    });
  }

  test("one with an overlay plane: the overlay is in the movie, as the pane has it", async ({ page }, testInfo) => {
    const size = { rows: 96, cols: 128 };
    const F = await openMade(page, testInfo, (F, wasm) => F.colourClip(wasm, { frames: 30, overlay: true, ...size }));
    await page.evaluate(() => DV.viewportGrid.controllers[0].updateWindowLevel(128, 256));
    const movie = await played(page, await saveReal(page, { rate: 10 }), [0.05, 2.95]);
    const grey = (points) => points.map((_, i) => { const from = i - (i % 3); return (points[from] + points[from + 1] + points[from + 2]) / 3; });
    [0, 29].forEach((k, i) => {
      const expected = grey(clipPoints(F, k, size));
      for (let r = 0; r < GRID.rows; r++) for (let c = 0; c < GRID.columns; c++) {
        const value = movie.frames[i][(r * GRID.columns + c) * 3];
        const plain = expected[(r * GRID.columns + c) * 3];
        // The overlay is drawn over the top left quarter, half transparent.
        if (r < GRID.rows / 2 && c < GRID.columns / 2) expect(value, `frame ${k + 1} at ${r},${c}`).toBeGreaterThan(plain + 40);
        else expect(Math.abs(value - plain), `frame ${k + 1} at ${r},${c}`).toBeLessThanOrEqual(12);
      }
    });
  });

  for (const format of [undefined, "mov"]) {
    test(`3D, one turn: ${format || "mp4"}`, async ({ page }) => {
      test.setTimeout(120000);
      await openVolume(page);
      const size = (await paneState(page)).size;
      await openDialog(page);
      const preview = dialog(page).getByRole("img", { name: "The movie's first frame" });
      await expect(preview).toBeVisible({ timeout: 30000 });
      const first = await preview.evaluate((canvas, grid) => {
        const g = canvas.getContext("2d");
        const out = [];
        for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.columns; c++) out.push(...g.getImageData(Math.floor(((c + 0.5) * canvas.width) / grid.columns), Math.floor(((r + 0.5) * canvas.height) / grid.rows), 1, 1).data.slice(0, 3));
        return out;
      }, GRID);
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
      const bytes = await saveReal(page, { rate: 3, format }); // 8 seconds
      expect(container(bytes).count).toBe(24);
      const movie = await played(page, bytes, [0.5 / 3, 6.5 / 3, 23.5 / 3]);
      expect([movie.width, movie.height]).toEqual(size.map((n) => n + (n % 2)));
      expect(movie.duration).toBeCloseTo(8, 2);
      const mean = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
      expect(mean(movie.frames[0], first)).toBeLessThan(2);
      expect(furthest(movie.frames[0], movie.frames[1])).toBeGreaterThan(10); // it turned
    });
  }

  test("cancelled while the encoder is busy: no file, its worker is gone, and the next movie is made", async ({ page }) => {
    await openClip(page, "hd");
    let downloads = 0;
    page.on("download", () => (downloads += 1));
    const encoders = () => page.workers().filter((worker) => worker.url().endsWith("movie-worker.js")).length;
    await openDialog(page);
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await expect.poll(encoders).toBe(1);
    await expect(dialog(page)).toContainText(/Frame [1-9] of 10/, { timeout: 30000 }); // the next ones are being encoded
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect.poll(encoders).toBe(0);
    await page.waitForTimeout(500);
    expect(downloads).toBe(0);
    const bytes = await saveReal(page);
    expect(container(bytes).count).toBe(10);
    const movie = await played(page, bytes, [0.02]);
    expect([movie.width, movie.height]).toEqual([1280, 720]);
    await expect.poll(encoders).toBe(0);
  });
});
