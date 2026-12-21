// How fast the viewer plays a video from a local file, in Chromium.
//   node bench/video.mjs <file.dcm>... [--seconds 10] [--cores 4]
// --cores: what the page takes the computer to have (it uses two decode workers fewer); run the script under `taskset -c`
// to give it no more than that.
// Prints a line of JSON per file: opening (until the first picture), one pass from the first frame on while nothing is
// decoded yet, at the video's own rate and then at 120 fps (how fast it could go): frames shown and dropped, the longest
// time without a new picture, the workers that decoded and how busy they were, and the page's JS heap.
import { chromium } from "@playwright/test";
import { basename, resolve } from "node:path";
import { cpus } from "node:os";
import { GPU_ARGS, serve } from "./lib.mjs";

const args = process.argv.slice(2);
const option = (name, otherwise) => {
  const at = args.indexOf(name);
  return at < 0 ? otherwise : Number(args.splice(at, 2)[1]);
};
const seconds = option("--seconds", 10);
const cores = option("--cores", 0);

const { server, port } = await serve();
const browser = await chromium.launch({ args: GPU_ARGS });
for (const file of args) {
  const out = { file: basename(file), machine: `${cpus()[0].model}, ${cpus().length} cores` };
  for (const [name, fps] of [["ownRate", null], ["flatOut", 120]]) {
    const page = await (await browser.newContext()).newPage();
    if (cores) await page.addInitScript((n) => Object.defineProperty(navigator, "hardwareConcurrency", { get: () => n }), cores);
    await page.goto(`http://127.0.0.1:${port}/app/index.html`);
    const startedAt = Date.now();
    await page.locator("#local-input-files").setInputFiles(resolve(file));
    await page.waitForFunction(() => typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.controllers[0] && DV.viewportGrid.controllers[0]._currentDisplayMode, null, { polling: 20, timeout: 60000 });
    const openMs = Date.now() - startedAt;
    out[name] = await page.evaluate(
      async ({ fps, seconds }) => {
        const c = DV.viewportGrid.controllers[0];
        if (fps) c.playbackFps = fps;
        const before = { ...c.source.stats.video };
        let longest = 0;
        let last = performance.now();
        const drawn = c.updateQualityHud;
        c.updateQualityHud = function (...a) {
          const now = performance.now();
          longest = Math.max(longest, now - last);
          last = now;
          return drawn.apply(this, a);
        };
        c.startMultiframePlayback();
        const clock = c.playbackClock;
        const t0 = performance.now();
        await new Promise((done) => setTimeout(done, seconds * 1000));
        const took = (performance.now() - t0) / 1000;
        const { shown, skipped, stalls, stalledMs } = clock;
        c.stopMultiframePlayback();
        const video = c.source.stats.video;
        return {
          frames: c.getSelectedImageFrameCount(), askedFps: Math.round(c.playbackFps * 100) / 100, shownFps: Math.round((shown / took) * 10) / 10, dropped: skipped, stalls, stalledMs: Math.round(stalledMs), longestGapMs: Math.round(longest),
          decoded: video.frames - before.frames, decodeMsPerFrame: Math.round(((video.decodeMs - before.decodeMs) / Math.max(1, video.frames - before.frames)) * 10) / 10,
          workers: __dvDecodePool.liveWorkers, workersBusy: Math.round(((video.decodeMs - before.decodeMs) / 1000 / took) * 10) / 10,
          heapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
        };
      },
      { fps, seconds },
    );
    out[name].openMs = openMs;
    await page.context().close();
  }
  console.log(JSON.stringify(out));
}
await browser.close();
server.closeAllConnections();
server.close();
