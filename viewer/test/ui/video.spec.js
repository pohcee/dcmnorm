const fs = require("node:fs");
const { test, expect } = require("./fixtures");
const { repoFile, openFiles } = require("./write-helpers");

// Videos in the local viewer (docs/viewer.md "Video"): MPEG-2, H.264 and HEVC clips of test/files/video, decoded in segments by the
// decode workers, played from the pane's frame stack. The fixtures file fails a test on any console error or any request
// off the static origin.

const clip = (name) => repoFile(`video/${/^(h264|hevc)_/.exec(name)?.[1] || "mpeg2"}/${name}.dcm`);
const pane = (page) => page.locator("#viewport-grid .viewport-pane").first();
const note = (page) => pane(page).locator(".viewer-video-note");

// file: instead of the clip of that name. stackMb, slabKb: the GPU's limit and the slab size, so that a small clip counts as
// a long video.
async function openClip(page, name, { file = clip(name), stackMb, slabKb } = {}) {
  if (stackMb) await page.addInitScript((mb) => localStorage.setItem("dv-gpu-max-stack-mb", String(mb)), stackMb);
  await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
  if (slabKb) {
    await page.waitForFunction(() => !!globalThis.DVWasmStudySource);
    await page.evaluate((kb) => {
      const proto = DVWasmStudySource.WasmStudySource.prototype;
      const { wsRequest } = proto;
      proto.wsRequest = function (...args) {
        this.stackSlabBytes = kb * 1024;
        return wsRequest.apply(this, args);
      };
    }, slabKb);
  }
  await openFiles(page, [file]);
  await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
}

// The clip with other values in its header ((group, element) as a number -> text) and, with `frames`, another NumberOfFrames.
function changed(name, frames, values = {}) {
  let bytes = fs.readFileSync(clip(name));
  for (const [tag, text] of [[0x00280008, String(frames)], ...Object.entries(values).map(([t, v]) => [Number(t), v])]) {
    const key = Buffer.from([(tag >> 16) & 255, (tag >> 24) & 255, tag & 255, (tag >> 8) & 255]);
    const at = bytes.indexOf(key);
    if (at < 0) throw new Error(`no ${tag.toString(16)} in ${name}`);
    const value = Buffer.from(text.length % 2 ? `${text} ` : text);
    const length = Buffer.alloc(2);
    length.writeUInt16LE(value.length);
    bytes = Buffer.concat([bytes.subarray(0, at + 6), length, value, bytes.subarray(at + 8 + bytes.readUInt16LE(at + 6))]);
  }
  return bytes;
}
const NO_RATE = { 0x00181063: "0", 0x00180040: "0", 0x00082144: "0" };

const state = (page) =>
  page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    const clock = c.playbackClock;
    return { frame: c.selectedFrameIndex, count: c.getSelectedImageFrameCount(), fps: c.playbackFps, playing: !!c.playbackTimer, mode: c._currentDisplayMode, stack: !!c._stackTextureKey, ...(clock ? { shown: clock.shown, skipped: clock.skipped } : {}) };
  });

// The mean colour of the pane's picture, from what the GPU canvas holds after a redraw.
const picture = (page) =>
  page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    await c.renderCurrentSeriesImage();
    const canvas = c.$root.find(".viewer-gpu-canvas")[0];
    const copy = document.createElement("canvas");
    copy.width = 64;
    copy.height = 64;
    const g = copy.getContext("2d");
    g.drawImage(canvas, 0, 0, 64, 64);
    const { data } = g.getImageData(0, 0, 64, 64);
    const sum = [0, 0, 0];
    for (let i = 0; i < data.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += data[i + k];
    return sum.map((v) => v / (data.length / 4));
  });

async function seek(page, frame) {
  await page.evaluate(async (k) => {
    const c = DV.viewportGrid.controllers[0];
    c.selectedFrameIndex = k;
    await c.renderCurrentSeriesImage();
  }, frame);
}

test.describe("video in the local viewer", () => {
  test("a clip opens, plays at its own rate, loops, scrolls both ways and stops", async ({ page }) => {
    await openClip(page, "real_us_phantom");
    await expect(page.locator("#multiframe-frame-label")).toHaveText("Frame 1/60");
    await expect(page.locator("#btn-multiframe-play")).toBeVisible();
    await expect(note(page)).toBeHidden();
    expect(Math.max(...(await picture(page)))).toBeGreaterThan(2);
    const { fps } = await state(page);
    expect(fps).toBeGreaterThan(5);

    await page.locator("#btn-multiframe-play").click();
    await page.waitForTimeout(Math.ceil((1000 * 75) / fps)); // past the end and around
    const playing = await state(page);
    expect(playing.playing).toBe(true);
    expect(playing.shown).toBeGreaterThan(20);
    // The clock's time: frames shown and dropped together are the time that passed.
    expect(playing.shown + playing.skipped).toBeGreaterThanOrEqual(74);
    await page.locator("#btn-multiframe-play").click();
    const stopped = await state(page);
    expect(stopped.playing).toBe(false);
    await page.waitForTimeout(200);
    expect((await state(page)).frame).toBe(stopped.frame);

    await seek(page, 30);
    const box = await pane(page).locator(".viewport-area").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let n = 0; n < 5; n++) await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await state(page)).frame).toBe(25);
    for (let n = 0; n < 3; n++) await page.mouse.wheel(0, 120);
    await expect.poll(async () => (await state(page)).frame).toBe(28);
  });

  test("a damaged frame is named, and the good ones are shown", async ({ page }) => {
    await openClip(page, "flipped");
    await expect.poll(async () => (await state(page)).stack, { timeout: 30000 }).toBe(true);
    await expect(note(page)).toHaveText("Frame 12 is damaged and can't be shown.", { timeout: 30000 });
    const good = await picture(page);
    expect(Math.max(...good)).toBeGreaterThan(5);
    await seek(page, 11);
    await expect(note(page)).toHaveText(/^Frame 12 is damaged and can't be shown: .+\.$/);
    expect(Math.max(...(await picture(page)))).toBeLessThan(Math.max(...good));
    await seek(page, 12);
    await expect(note(page)).toHaveText("Frame 12 is damaged and can't be shown.");
  });

  // B-frames and open groups of pictures, bare and in an MP4 file. The block of 16 pixels number b from the left, at the
  // top, is white where the frame's number has bit b.
  for (const name of ["h264_open_gop", "h264_open_gop_mp4", "hevc_open_gop"]) {
    test(`${name}: plays, and any frame can be gone to`, async ({ page }) => {
      await openClip(page, name);
      await expect(page.locator("#multiframe-frame-label")).toHaveText("Frame 1/36");
      await expect(note(page)).toBeHidden();
      await expect.poll(async () => (await state(page)).stack, { timeout: 30000 }).toBe(true);
      const number = () =>
        page.evaluate(() => {
          const c = DV.viewportGrid.controllers[0];
          const canvas = c.$root.find(".viewer-gpu-canvas")[0];
          const copy = document.createElement("canvas");
          [copy.width, copy.height] = [canvas.width, canvas.height];
          const g = copy.getContext("2d");
          g.drawImage(canvas, 0, 0);
          // The picture fills the pane in one direction and is centred in the other.
          const scale = Math.min(canvas.width / 352, canvas.height / 288);
          const [left, top] = [(canvas.width - 352 * scale) / 2, (canvas.height - 288 * scale) / 2];
          let read = 0;
          for (let b = 0; b < 16; b++) if (g.getImageData(left + (16 * b + 8) * scale, top + 8 * scale, 1, 1).data[1] > 126) read |= 1 << b;
          return read;
        });
      // Both sides of the cuts between segments, and back.
      for (const k of [0, 17, 11, 12, 13, 23, 24, 25, 35, 1]) {
        await seek(page, k);
        await picture(page);
        expect(await number(), `frame ${k}`).toBe(k);
      }
      await page.locator("#btn-multiframe-play").click();
      await page.waitForTimeout(2000);
      const playing = await state(page);
      expect(playing).toMatchObject({ playing: true, count: 36, fps: 25 });
      expect(playing.shown).toBeGreaterThan(10);
    });
  }

  test("a damaged H.264 frame is named, and the good ones are shown", async ({ page }) => {
    await openClip(page, "h264_flipped");
    await expect(note(page)).toHaveText("Frame 14 is damaged and can't be shown.", { timeout: 30000 });
    expect(Math.max(...(await picture(page)))).toBeGreaterThan(5);
    await seek(page, 13);
    await expect(note(page)).toHaveText(/^Frame 14 is damaged and can't be shown: .+\.$/);
  });

  for (const [codec, from, stream, why] of [
    ["H.264", "h264_open_gop", "h264/upstream/unsupported_444.h264", "4:4:4"],
    ["HEVC", "hevc_main", "hevc/upstream/unsupported_422_x265_64x64.h265", "4:2:2"],
  ]) {
    test(`a stream of ${codec} that is refused says why in the pane`, async ({ page, consoleErrors }, testInfo) => {
      consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|is video \(|This series is a video, which/);
      const { h264File } = await import("../fixtures.mjs");
      const file = testInfo.outputPath("refused.dcm");
      fs.writeFileSync(file, h264File(fs.readFileSync(clip(from)), fs.readFileSync(repoFile(`video/${stream}`)), 64, 1));
      await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
      await openFiles(page, [file]);
      await expect(pane(page).locator(".viewer-placeholder")).toHaveText(new RegExp(`which the dcmnorm Viewer can't play: .*${why}.*\\. The rest of the study is shown\\.$`), { timeout: 30000 });
    });
  }

  test("a video that is cut short says so and plays what there is", async ({ page }, testInfo) => {
    const whole = fs.readFileSync(clip("real_us_phantom"));
    const file = testInfo.outputPath("cut.dcm");
    fs.writeFileSync(file, whole.subarray(0, Math.floor(whole.length * 0.6)));
    await openClip(page, "cut", { file });
    await expect(note(page)).toContainText("This video is incomplete");
    const { count } = await state(page);
    expect(count).toBeGreaterThan(5);
    await expect(page.locator("#multiframe-frame-label")).toHaveText(`Frame 1/${count}`);
  });

  for (const declared of [999, 2, 1]) {
    test(`NumberOfFrames ${declared}: the stream's 36 frames and its rate count, also when the thumbnail read the video first`, async ({ page }, testInfo) => {
      const files = ["ipb_closed", "ipb_open"].map((name) => {
        const file = testInfo.outputPath(`${name}.dcm`);
        fs.writeFileSync(file, changed(name, declared, NO_RATE));
        return file;
      });
      await page.goto(`${process.env.DV_UITEST_WEB}/${process.env.DV_UITEST_PAGE}`);
      await openFiles(page, files);
      await expect(pane(page)).toHaveAttribute("data-picture", /./, { timeout: 30000 });
      const opened = () =>
        page.evaluate(() => {
          const c = DV.viewportGrid.controllers[0];
          return c.studyEntry.seriesList.map((series) => !!c.source.videoStatus(c.studyEntry.studyInstanceUID, series.instances[0].sopInstanceUID));
        });
      await expect.poll(opened, { timeout: 30000 }).toEqual([true, true]); // the second by its thumbnail: no pane has shown it
      for (const index of [0, 1, 0]) {
        await page.evaluate((i) => DV.viewportGrid.controllers[0]._selectSeriesIndex(i), index);
        await expect(page.locator("#multiframe-frame-label")).toHaveText("Frame 1/36");
        await expect(page.locator("#btn-multiframe-play")).toBeVisible();
        await expect(note(page)).toHaveText(`The file says ${declared} frames, the video has 36.`);
        await expect(pane(page)).toContainText("Frame 1/36");
        expect(await state(page)).toMatchObject({ count: 36, fps: 25 });
        await seek(page, 35);
        expect((await state(page)).frame).toBe(35);
      }
      // The source refuses a frame that the stream does not have, rather than giving another one.
      const codes = await page.evaluate(async () => {
        const c = DV.viewportGrid.controllers[0];
        const { studyInstanceUID, seriesInstanceUID, sopInstanceUID } = c.getSelectedImageInstance();
        const ask = (action, frameIndex) => c.source.wsRequest(action, { studyInstanceUID, seriesInstanceUID, sopInstanceUID, frameIndex }).then(() => "given", (error) => error.code);
        return [await ask("studies.render", 36), await ask("studies.imageTexture", 500), await ask("studies.histogram", -1), await ask("studies.render", 35)];
      });
      expect(codes).toEqual(["LOCAL_FRAME_OUT_OF_RANGE", "LOCAL_FRAME_OUT_OF_RANGE", "LOCAL_FRAME_OUT_OF_RANGE", "given"]);
    });
  }

  test("a long video keeps a window of its frames on the GPU; seeking anywhere, playing and looping work", async ({ page }) => {
    test.setTimeout(90000);
    await openClip(page, "long_gop", { stackMb: 2, slabKb: 256 });
    await expect.poll(async () => (await state(page)).stack, { timeout: 30000 }).toBe(true);
    const held = () => page.evaluate(() => { const r = DV.viewportGrid.controllers[0].mprController.gpuRenderer; return { depth: r.stackMeta.depth, resident: r.stackMeta.residentLayers, windowed: !!(r._stackSchedule && r._stackSchedule.windowed) }; });
    const window = await held();
    expect(window.depth).toBe(600);
    expect(window.windowed).toBe(true);
    expect(window.resident).toBeLessThan(300);
    for (const k of [599, 0, 300, 299, 450]) {
      await seek(page, k);
      expect((await state(page)).frame).toBe(k);
      expect((await state(page)).mode).toBe("client");
    }
    await seek(page, 590);
    await page.evaluate(() => DV.viewportGrid.controllers[0].startMultiframePlayback());
    await expect.poll(async () => (await state(page)).frame, { timeout: 20000, intervals: [50] }).toBeLessThan(200);
    expect((await state(page)).playing).toBe(true);
  });

  test("a one-sample video has its window/level", async ({ page }) => {
    await openClip(page, "grey");
    const grey = await page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; return { window: c.isWindowLevelToolAvailable(), mode: c._currentDisplayMode }; });
    expect(grey).toEqual({ window: true, mode: "client" });
  });
});
