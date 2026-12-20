// How long Save Movie takes and what memory it needs, in Chromium.
//   node bench/movie.mjs <file.dcm>...
// Opens each file in the viewer, saves its multi-frame image as a movie through the dialog, and prints a line of JSON: the
// time, the file's size, and the memory of the page's process, which has all workers in it, before and at its most (Linux).
import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { GPU_ARGS, serve } from "./lib.mjs";

const { server, port } = await serve();
const megabytes = (bytes) => Math.round(bytes / 1048576);
for (const file of process.argv.slice(2)) {
  const browser = await chromium.launch({ args: GPU_ARGS });
  const cdp = await browser.newBrowserCDPSession();
  const page = await browser.newPage();
  const pageMb = async () => {
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const sizes = processInfo.filter((p) => p.type === "renderer").map((p) => Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${p.id}/smaps_rollup`, "utf8"))[1]) * 1024);
    return megabytes(Math.max(...sizes));
  };
  await page.goto(`http://127.0.0.1:${port}/app/index.html`);
  await page.locator("#local-input-files").setInputFiles(resolve(file));
  await page.waitForFunction(() => typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.controllers[0] && DV.viewportGrid.controllers[0]._currentDisplayMode, null, { timeout: 60000 });
  await page.waitForTimeout(3000);
  const before = await pageMb();
  const frames = await page.evaluate(() => {
    const c = DV.viewportGrid.controllers[0];
    c.downloadCurrentMovie();
    return c.getSelectedImageFrameCount();
  });
  await page.locator("#movie-save-modal .movie-save-preview").waitFor({ state: "visible" });
  const startedAt = Date.now();
  const saved = page.waitForEvent("download", { timeout: 0 });
  await page.locator("#movie-save-modal .movie-save-ok").click();
  let most = 0;
  let done = false;
  saved.then(() => (done = true));
  while (!done) {
    most = Math.max(most, await pageMb());
    const error = await page.evaluate(() => document.querySelector("#movie-save-modal .movie-save-error")?.textContent || "");
    if (error) throw new Error(error);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const seconds = (Date.now() - startedAt) / 1000;
  const { size } = await stat(await (await saved).path());
  console.log(JSON.stringify({ file: basename(file), frames, seconds: Math.round(seconds * 10) / 10, msPerFrame: Math.round((seconds * 1000) / frames), movieMb: megabytes(size), pageMbBefore: before, pageMbMost: most }));
  await browser.close();
}
server.closeAllConnections();
server.close();
