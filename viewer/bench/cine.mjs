// How fast the local viewer plays a multi-frame cine (any transfer syntax: colour JPEG, video, ...) from a file, in Chromium.
//   node bench/cine.mjs <file.dcm>... [--seconds 12] [--opens 2] [--gpu] [--cores n]
// Run it under `taskset -c 0,1` to give the browser two cores. --gpu: bench/lib.mjs's GPU flags (else the browser's own
// choice, which is a software WebGL2 on a machine without a GPU). --cores: what the page takes the computer to have.
// Each open is a new page of one browser profile: the first is cold (no frame index kept), the next ones open the same
// file again (its frame index from the page's cache).
// Play is pressed as soon as the pane shows its first frame, at the file's own rate. Prints a line of JSON per file and open:
//   openMs            until the first frame is drawn
//   nominalFps        the rate it plays at
//   firstPassFps      frames drawn per second until the playhead first came back to where it started (or the recording
//                     ended): what a reader sees while frames are still being decoded
//   firstMoveMs       from Play until the first frame after the one it started at is drawn (a cine that isn't a video
//                     buffers about a second of decoded frames first)
//   firstPassComplete whether the playhead came round within the recording; if not, the pass is the recording
//   firstPassSkipped  frames of the first pass (as far as it went) that the playhead went past without drawing them
//   stalls, stalledMs times playing waited for a frame not decoded yet, and how long in all (the clock's own counts)
//   reach90Ms         from Play until the frames drawn in a second first reach 90 % of nominalFps, null for never
//   steadyFps         frames drawn per second over the last half of the recording
//   longestGapMs      the longest time without a new frame, from Play to the end of the recording
import { chromium } from "@playwright/test";
import { basename, resolve } from "node:path";
import { cpus } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GPU_ARGS, serve } from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const at = args.indexOf(name);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
};
const option = (name, otherwise) => {
  const at = args.indexOf(name);
  return at < 0 ? otherwise : Number(args.splice(at, 2)[1]);
};
const seconds = option("--seconds", 12);
const opens = option("--opens", 2);
const cores = option("--cores", 0);
const gpu = flag("--gpu");

const { server, port } = await serve();
for (const file of args) {
  const profile = mkdtempSync(join(tmpdir(), "dv-cine-"));
  const context = await chromium.launchPersistentContext(profile, { headless: true, args: gpu ? GPU_ARGS : [] });
  for (let open = 0; open < opens; open += 1) {
    const page = await context.newPage();
    if (cores) await page.addInitScript((n) => Object.defineProperty(navigator, "hardwareConcurrency", { get: () => n }), cores);
    await page.goto(`http://127.0.0.1:${port}/app/index.html`);
    const startedAt = Date.now();
    await page.locator("#local-input-files").setInputFiles(resolve(file));
    await page.waitForFunction(() => typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.controllers[0] && DV.viewportGrid.controllers[0]._currentDisplayMode, null, { polling: 5, timeout: 120000 });
    const openMs = Date.now() - startedAt;
    const result = await page.evaluate(async (seconds) => {
      const c = DV.viewportGrid.controllers[0];
      const count = c.getSelectedImageFrameCount();
      const drawn = []; // [ms since Play, frame]
      let t0 = 0;
      let last = c.selectedFrameIndex;
      const render = c.renderCurrentSeriesImage;
      c.renderCurrentSeriesImage = function (...a) {
        const frame = this.selectedFrameIndex;
        return render.apply(this, a).then((value) => {
          if (t0 && frame !== last) {
            drawn.push([performance.now() - t0, frame]);
            last = frame;
          }
          return value;
        });
      };
      const start = c.selectedFrameIndex;
      t0 = performance.now();
      c.startMultiframePlayback();
      const fps = c.playbackFps;
      await new Promise((done) => setTimeout(done, seconds * 1000));
      c.stopMultiframePlayback();
      const total = seconds * 1000;
      // The first pass: until the playhead reaches (or passes) the frame it started at again. One that didn't come round
      // before the recording ended is incomplete: its time is the recording's, and only the frames it went past count as
      // skipped.
      let passEnd = drawn.length;
      let travelled = 0;
      let complete = false;
      for (let i = 0, prev = start; i < drawn.length; i += 1) {
        travelled += (drawn[i][1] - prev + count) % count;
        prev = drawn[i][1];
        if (travelled >= count) {
          passEnd = i + 1;
          complete = true;
          break;
        }
      }
      const passMs = complete ? drawn[passEnd - 1][0] : total;
      const passFrames = new Set(drawn.slice(0, passEnd).map(([, f]) => f));
      const passed = complete ? count : travelled; // frames the playhead went past (the last drawn one included)
      let reach90Ms = null;
      for (let i = 0, j = 0; i < drawn.length; i += 1) {
        while (drawn[i][0] - drawn[j][0] > 1000) j += 1;
        if (drawn[i][0] >= 1000 && i - j + 1 >= 0.9 * fps) {
          reach90Ms = Math.round(drawn[i][0]);
          break;
        }
      }
      const late = drawn.filter(([t]) => t >= total / 2).length;
      // From Play to the first new frame, between frames, and from the last to the end of the recording.
      const times = [0, ...drawn.map(([t]) => t), total];
      let longestGapMs = 0;
      for (let i = 1; i < times.length; i += 1) longestGapMs = Math.max(longestGapMs, times[i] - times[i - 1]);
      const r1 = (v) => Math.round(v * 10) / 10;
      const clock = c.playbackClock;
      return {
        frames: count, nominalFps: r1(fps), firstMoveMs: drawn.length ? Math.round(drawn[0][0]) : null, firstPassFps: r1((passEnd / passMs) * 1000), firstPassMs: Math.round(passMs), firstPassComplete: complete, firstPassSkipped: passed - passFrames.size,
        reach90Ms, steadyFps: r1(late / (total / 2000)), longestGapMs: Math.round(longestGapMs), drawn: drawn.length,
        stalls: clock && clock.stalls !== undefined ? clock.stalls : null, stalledMs: clock && clock.stalledMs !== undefined ? Math.round(clock.stalledMs) : null,
        skipped: clock ? clock.skipped : null, stack: !!c._stackTextureKey, clock: clock ? clock.constructor.name : null,
      };
    }, seconds);
    console.log(JSON.stringify({ file: basename(file), open: open === 0 ? "cold" : "again", openMs, ...result, cpus: `${cpus()[0].model}, ${cpus().length}`, hardwareConcurrency: await page.evaluate(() => navigator.hardwareConcurrency) }));
    await page.close();
  }
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}
server.closeAllConnections();
server.close();
