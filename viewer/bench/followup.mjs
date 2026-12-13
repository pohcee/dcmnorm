// Follow-up benchmark: chunked-scan window sizes and JPEG decode variants.
//   node bench/followup.mjs <out.json> <file.dcm>...
import { chromium } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { GPU_ARGS, PAGE, serve, evict, caller } from "./lib.mjs";

const [out, ...paths] = process.argv.slice(2);
if (!out || !paths.length) { console.error("usage: followup.mjs <out.json> <file>..."); process.exit(2); }
const { server, port } = await serve();
const browser = await chromium.launch({ headless: true, args: GPU_ARGS });
const page = await browser.newPage();
await page.goto(`http://127.0.0.1:${port}${PAGE}`);
await page.waitForFunction(() => window.benchReady);
await page.setInputFiles("#files", paths);
const B = caller(page);
await B("setFiles");
const res = {};
for (const path of paths) {
  const name = basename(path); const r = (res[name] = {});
  const ix = await B("index", name); const info = ix.info;
  for (const win of [64 << 10, 1 << 20, 4 << 20]) { evict([path]); r["scan_" + win] = await B("scanChunked", name, win); }
  if (info.ts !== "1.2.840.10008.1.2.4.50") continue;
  const n = info.fragments; const idx = Array.from({ length: Math.min(n, 60) }, (_, i) => Math.floor(n / 2) + i);
  for (const m of ["imagedecoder-copy", "bitmap-copy", "bitmap", "imagedecoder", "wasm-rgb"]) {
    const kind = m.endsWith("copy") ? "rgba" : m === "wasm-rgb" ? "rgb" : "rgba";
    const runs = [];
    for (let k = 0; k < 3; k++) runs.push(await B("pipeline", name, idx, "frs", m, { w: info.cols, h: info.rows, kind }));
    r["pipe_" + m] = runs.map((x) => ({ first: +x.firstMs.toFixed(1), all: +x.allMs.toFixed(1), dec: +x.decodeMeanMs.toFixed(2), up: +x.uploadCallMsTotal.toFixed(1) }));
  }
  console.log(name, JSON.stringify(r));
}
writeFileSync(out, JSON.stringify(res, null, 2));
await browser.close(); server.close();
