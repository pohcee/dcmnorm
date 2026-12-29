const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openFiles } = require("./write-helpers");

// A colour JPEG baseline cine (an ultrasound loop) in the local viewer: its frames are decoded once, in the decode workers, into
// the pane's frame stack, and it plays from there by the clock, every frame in turn (it waits for one not decoded yet); no
// frame is rendered (decoded, windowed and encoded again) for the pane (the series list's thumbnail is). The session tells a host when a pane's cine starts and stops ("playback").

const SIZE = { rows: 96, cols: 128 };
const FRAMES = 40;
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();

async function openCine(page, testInfo, { frames = FRAMES, stackMb, slabKb, damaged = null, holdStacks = false } = {}) {
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const file = testInfo.outputPath("cine.dcm");
  const clip = F.colourClip(wasm, { frames, ...SIZE, ts: "1.2.840.10008.1.2.4.50" }).bytes;
  fs.writeFileSync(file, damaged === null ? clip : F.damageJpegFrame(clip, damaged));
  if (stackMb) await page.addInitScript((mb) => localStorage.setItem("dv-gpu-max-stack-mb", String(mb)), stackMb);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  // Every action the page asks of its source, and what the session tells of playback.
  await page.waitForFunction(() => !!globalThis.DVWasmStudySource);
  await page.evaluate(({ kb, hold }) => {
    window.__actions = [];
    // holdStacks: no frame stack is answered until window.__releaseStacks() (a cine then waits for its frames).
    let release = null;
    const held = hold ? new Promise((resolve) => (release = resolve)) : null;
    window.__releaseStacks = () => release && release();
    const proto = DVWasmStudySource.WasmStudySource.prototype;
    const { wsRequest } = proto;
    proto.wsRequest = function (action, ...args) {
      if (kb) this.stackSlabBytes = kb * 1024;
      // The series list's thumbnail (220x120) is a render of its own; the pane's are counted.
      const thumb = args[0] && args[0].viewportWidth === 220 && args[0].viewportHeight === 120;
      if (!thumb) window.__actions.push(action);
      if (held && action === "studies.imageStackTexture") return held.then(() => wsRequest.call(this, action, ...args));
      return wsRequest.call(this, action, ...args);
    };
  }, { kb: slabKb || 0, hold: holdStacks });
  await openFiles(page, [file]);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
  await page.evaluate(() => {
    window.__playback = [];
    DcmnormViewer.session.on("playback", (detail) => window.__playback.push(detail));
  });
  return F;
}

const state = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const clock = c.playbackClock;
    return {
      frame: c.selectedFrameIndex, count: c.getSelectedImageFrameCount(), playing: !!c.playbackTimer, stack: !!c._stackTextureKey,
      clock: !!clock, shown: clock ? clock.shown : 0, skipped: clock ? clock.skipped : 0, stalls: clock ? clock.stalls : 0,
      buffering: c.$root[0].hasAttribute("data-buffering"), drawn: window.__drawn || [],
      renders: window.__actions.filter((a) => a === "studies.render").length,
    };
  });

// Each frame the pane draws, in turn (window.__drawn).
const watchFrames = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const draw = c.renderCurrentSeriesImage.bind(c);
    window.__drawn = [];
    c.renderCurrentSeriesImage = (...args) => (window.__drawn.push(c.selectedFrameIndex), draw(...args));
  });

// No frame left out: each drawn frame is the last one again (a redraw) or the one after it (around the loop).
const inTurn = (drawn, count) => drawn.every((f, i) => i === 0 || f === drawn[i - 1] || f === (drawn[i - 1] + 1) % count);

// The mean colour of the bottom right quarter of the pane's picture at frame k: the quarter that tells the frame.
const quarter = (page, k) =>
  page.evaluate(async (k) => {
    const c = DV.viewportGrid.controllers[0];
    c.selectedFrameIndex = k;
    await c.renderCurrentSeriesImage();
    const canvas = c.$root.find(".viewer-gpu-canvas")[0];
    const image = c.getSelectedImageInstance();
    const metadata = c.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID);
    // Where the image is on the canvas: its corners through the pane's view.
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const g = copy.getContext("2d");
    g.drawImage(canvas, 0, 0);
    const { data, width, height } = g.getImageData(0, 0, copy.width, copy.height);
    // The picture fills the pane's width or height, centred; the clip is 4:3. Sample the middle of its bottom right quarter.
    const scale = Math.min(width / metadata.Columns, height / metadata.Rows);
    const left = (width - metadata.Columns * scale) / 2;
    const top = (height - metadata.Rows * scale) / 2;
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = top + metadata.Rows * scale * 0.65; y < top + metadata.Rows * scale * 0.85; y += 2) {
      for (let x = left + metadata.Columns * scale * 0.65; x < left + metadata.Columns * scale * 0.85; x += 2) {
        const i = (Math.floor(y) * width + Math.floor(x)) * 4;
        for (let ch = 0; ch < 3; ch++) sum[ch] += data[i + ch];
        n += 1;
      }
    }
    return sum.map((v) => v / n);
  }, k);

test.describe("a colour JPEG cine in the local viewer", () => {
  test("plays from its frame stack by the clock, every frame as the file has it, and none is rendered", async ({ page }, testInfo) => {
    const F = await openCine(page, testInfo);
    await watchFrames(page);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).stack, { timeout: 15000 }).toBe(true);
    await page.waitForTimeout(1500);
    const playing = await state(page);
    expect(playing).toMatchObject({ playing: true, clock: true, count: FRAMES, renders: 0, skipped: 0 });
    expect(playing.shown).toBeGreaterThan(10);
    // Every frame, in turn: it waits for one that isn't decoded yet rather than leaving it out.
    expect(inTurn(playing.drawn, FRAMES), `${playing.drawn}`).toBe(true);
    await page.locator("#btn-multiframe-play").click();
    expect((await state(page)).playing).toBe(false);
    // Each frame is its own: the grey of the quarter that tells the frame, within what JPEG leaves of it.
    for (const k of [0, 3, 17, FRAMES - 1]) {
      const want = F.clipColour(k, SIZE.rows - 1, SIZE.cols - 1, SIZE);
      const got = await quarter(page, k);
      got.forEach((v, ch) => expect(Math.abs(v - want[ch]), `frame ${k}: ${got} against ${want}`).toBeLessThan(10));
    }
    expect((await state(page)).renders).toBe(0);
  });

  test("a cine whose frames are all there already starts without buffering", async ({ page }, testInfo) => {
    await openCine(page, testInfo);
    // Play once until its stack is up, stop, and play again.
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).stack, { timeout: 15000 }).toBe(true);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(() => page.evaluate(() => window.__playback.at(-1).started)).toBe(false);
    await page.evaluate(() => (window.__playback = []));
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).shown).toBeGreaterThan(3);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(() => page.evaluate(() => window.__playback.at(-1).started)).toBe(false);
    const told = await page.evaluate(() => window.__playback);
    expect(told.map((d) => [d.started, d.buffering])).toEqual([[true, false], [false, false]]);
  });

  test("the session tells when a pane's cine starts and stops", async ({ page }, testInfo) => {
    await openCine(page, testInfo);
    const sop = await page.evaluate(() => DV.viewportGrid.controllers[0].getSelectedImageInstance().sopInstanceUID);
    await page.locator("#btn-multiframe-play").click();
    await page.waitForTimeout(300);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(() => page.evaluate(() => window.__playback.at(-1).started)).toBe(false);
    const told = await page.evaluate(() => window.__playback);
    expect(told[0]).toMatchObject({ playing: true, panes: 1, started: true, sop, clock: true });
    expect(told[0].fps).toBeGreaterThan(0);
    // In between only its buffering changes (started stays true); the last is the stop.
    expect(told.slice(1, -1).every((d) => d.started && d.sop === sop)).toBe(true);
    expect(told.at(-1)).toMatchObject({ playing: false, panes: 0, started: false, sop, buffering: false });
    expect(await page.evaluate(() => DcmnormViewer.session.features.includes("playback"))).toBe(true);
  });

  test("a host hears the stop when the session closes while a cine plays, and buffering while it waits", async ({ page }, testInfo) => {
    await openCine(page, testInfo, { holdStacks: true });
    await page.locator("#btn-multiframe-play").click();
    // Its stack isn't there yet: it waits.
    await expect.poll(() => page.evaluate(() => window.__playback.length)).toBeGreaterThan(0);
    await page.evaluate(() => window.__releaseStacks());
    await expect.poll(async () => (await state(page)).shown, { timeout: 15000 }).toBeGreaterThan(3);
    await page.evaluate(() => DcmnormViewer.session.close());
    await expect.poll(() => page.evaluate(() => window.__playback.at(-1))).toMatchObject({ playing: false, panes: 0, started: false, buffering: false });
    const told = await page.evaluate(() => window.__playback);
    // Play started buffering (nothing decoded ahead yet), then it moved.
    expect(told[0]).toMatchObject({ playing: true, started: true, buffering: true });
    expect(told.some((d) => d.started && d.buffering === false)).toBe(true);
  });

  test("a damaged frame is black with a note naming it, and the cine plays on past it", async ({ page }, testInfo) => {
    // 64 KiB slabs: frame 10 is a slab of its own, which still comes, with that layer black.
    await openCine(page, testInfo, { damaged: 10, slabKb: 64 });
    await watchFrames(page);
    await page.locator("#btn-multiframe-play").click();
    // Around the loop and on past frame 10, every frame in turn.
    await expect.poll(async () => (await state(page)).shown, { timeout: 20000 }).toBeGreaterThan(FRAMES + 5);
    const playing = await state(page);
    expect(playing).toMatchObject({ playing: true, clock: true, stack: true, renders: 0, skipped: 0 });
    expect(inTurn(playing.drawn, FRAMES), `${playing.drawn}`).toBe(true);
    await page.locator("#btn-multiframe-play").click();
    const note = pane(page).locator(".viewer-video-note");
    // On the damaged frame: it is black, and the note names it with why.
    const black = await quarter(page, 10);
    black.forEach((v) => expect(v).toBeLessThan(4));
    await expect(note).toBeVisible();
    await expect(note).toHaveText(/^Frame 11 is damaged and can't be shown: .+\.$/);
    // On another frame: the picture is there and the note lists the damaged one.
    const good = await quarter(page, 12);
    expect(Math.max(...good)).toBeGreaterThan(20);
    await expect(note).toHaveText("Frame 11 is damaged and can't be shown.");
    // Remembered: playing again decodes it no more.
    const damage = await page.evaluate(() => {
      const c = DV.viewportGrid.controllers[0];
      const image = c.getSelectedImageInstance();
      return c.source.frameDamage(image.studyInstanceUID, image.sopInstanceUID);
    });
    expect(damage.damagedFrames.map((f) => f.frameIndex)).toEqual([10]);
  });

  test("a damaged first frame in a slab of its own, the first one asked for: black from the header, and the stack stays", async ({ page }, testInfo) => {
    // A GPU limit under the stack: it comes in 64 KiB slabs of one frame, kept as a window; frame 0's slab comes first.
    await openCine(page, testInfo, { damaged: 0, slabKb: 64, stackMb: 1 });
    await watchFrames(page);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).shown, { timeout: 20000 }).toBeGreaterThan(FRAMES + 5);
    const playing = await state(page);
    expect(playing).toMatchObject({ playing: true, clock: true, stack: true, renders: 0, skipped: 0 });
    expect(inTurn(playing.drawn, FRAMES), `${playing.drawn}`).toBe(true);
    await page.locator("#btn-multiframe-play").click();
    (await quarter(page, 0)).forEach((v) => expect(v).toBeLessThan(4));
    await expect(pane(page).locator(".viewer-video-note")).toHaveText(/^Frame 1 is damaged and can't be shown: .+\.$/);
  });

  test("a frame that couldn't be shown (a worker out of memory) is asked for again on the next Play and shows", async ({ page }, testInfo) => {
    // Frame 5 fails for a reason that may pass until window.__healed: black in the stack, which is whole on the GPU.
    await page.addInitScript(() => {
      const wait = setInterval(() => {
        if (!globalThis.DVWasmStudySource) return;
        clearInterval(wait);
        const proto = DVWasmStudySource.WasmStudySource.prototype;
        const { _frame } = proto;
        proto._frame = function (entry, file, frameIndex, ...rest) {
          if (frameIndex === 5 && !window.__healed) return Promise.reject(new Error("RuntimeError: memory access out of bounds: out of memory"));
          return _frame.call(this, entry, file, frameIndex, ...rest);
        };
      }, 1);
    });
    await openCine(page, testInfo);
    const unshown = () => page.evaluate(() => {
      const c = DV.viewportGrid.controllers[0];
      const image = c.getSelectedImageInstance();
      const damage = c.source.frameDamage(image.studyInstanceUID, image.sopInstanceUID);
      return { stack: !!c._stackTextureKey, frames: damage ? damage.unshownFrames.map((f) => f.frameIndex) : [] };
    });
    await expect.poll(unshown, { timeout: 20000 }).toEqual({ stack: true, frames: [5] });
    (await quarter(page, 5)).forEach((v) => expect(v).toBeLessThan(4));
    await expect(pane(page).locator(".viewer-video-note")).toHaveText(/^Frame 6 couldn't be shown: .+\.$/);
    // The cause passed: Play asks for it again and its layer shows the picture, with no note.
    await page.evaluate(() => (window.__healed = true));
    await page.locator("#btn-multiframe-play").click();
    // Well within the 10 s after which it would be asked for again anyway.
    await expect.poll(async () => (await unshown()).frames, { timeout: 4000 }).toEqual([]);
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => Math.max(...(await quarter(page, 5))), { timeout: 10000 }).toBeGreaterThan(20);
    await expect(pane(page).locator(".viewer-video-note")).toBeHidden();
    expect((await state(page)).renders).toBe(0);
  });

  test("a long one is read in slabs ahead of the playhead and keeps a window on the GPU; it plays and loops", async ({ page }, testInfo) => {
    // 64 KiB slabs (a frame is 48 KiB as RGBA8: one frame a slab) and a GPU limit that holds a window of it only.
    await openCine(page, testInfo, { frames: 60, slabKb: 64, stackMb: 1 });
    await watchFrames(page);
    await page.locator("#btn-multiframe-play").click();
    // Around the end and on (15 fps, with no rate in the file), every frame in turn and none left out.
    await expect.poll(async () => (await state(page)).shown, { timeout: 20000 }).toBeGreaterThan(65);
    const playing = await state(page);
    expect(playing).toMatchObject({ playing: true, clock: true, renders: 0, skipped: 0 });
    expect(inTurn(playing.drawn, 60), `${playing.drawn}`).toBe(true);
    await page.locator("#btn-multiframe-play").click();
  });
});

test.describe("drawing on a cine that plays", () => {
  const press = async (page, x, y) => {
    const box = await page.locator(".viewport-pane.active .viewport-area").boundingBox();
    await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  };
  const records = (page) => page.evaluate(() => DV.viewportGrid.controllers[0].studyStore.getMeasurementStore().list().map((r) => ({ type: r.type, frame: r.frameIndex })));

  test("the first press of a measuring tool stops it at the frame on the screen, and the measurement is on that frame", async ({ page }, testInfo) => {
    await openCine(page, testInfo);
    await page.evaluate(() => DV.viewportGrid.controllers[0].setViewerToolMode("measure-length"));
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).frame, { timeout: 15000 }).toBeGreaterThan(3);
    await press(page, 0.4, 0.4);
    const held = await state(page);
    expect(held.playing).toBe(false);
    expect(await page.evaluate(() => DV.viewportGrid.controllers[0]._drawnFrame)).toBe(held.frame);
    await page.waitForTimeout(300);
    expect((await state(page)).frame).toBe(held.frame);
    await press(page, 0.6, 0.6);
    expect(await records(page)).toEqual([{ type: "length", frame: held.frame }]);
    // It plays on from there, and the measurement is still that frame's.
    await page.locator("#btn-multiframe-play").click();
    await expect.poll(async () => (await state(page)).frame).not.toBe(held.frame);
    expect(await records(page)).toEqual([{ type: "length", frame: held.frame }]);
  });

  test("pressed while the next frame is on its way, it is the one that was seen", async ({ page }, testInfo) => {
    // No frame stack: one that lands draws the selected frame, and frame 7 would then be the one that is seen.
    await openCine(page, testInfo, { holdStacks: true });
    const at = await page.evaluate(async () => {
      const c = DV.viewportGrid.controllers[0];
      c.selectedFrameIndex = 5;
      await c.renderCurrentSeriesImage();
      c.setViewerToolMode("measure-length");
      c.startMultiframePlayback();
      // As in a tick whose draw has not landed: the next frame is selected, the picture is still frame 6's.
      c.win.clearInterval(c.playbackTimer);
      const render = c.renderCurrentSeriesImage;
      c.renderCurrentSeriesImage = function (...args) {
        return this.selectedFrameIndex === 6 ? Promise.resolve() : render.apply(this, args); // a resize draws too
      };
      c.selectedFrameIndex = 6;
      return c._drawnFrame;
    });
    expect(at).toBe(5);
    await press(page, 0.4, 0.4);
    await press(page, 0.6, 0.6);
    expect(await records(page)).toEqual([{ type: "length", frame: 5 }]);
    expect(await state(page)).toMatchObject({ playing: false, frame: 5 });
  });
});
