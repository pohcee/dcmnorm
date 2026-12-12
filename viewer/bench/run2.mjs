import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join, extname, basename } from "node:path";
import { execFileSync } from "node:child_process";
const HERE = "/tmp/claude-1000/s/730229006454/scratchpad/bench";
const [out, ...paths] = process.argv.slice(2);
const MIME = { ".js": "text/javascript", ".html": "text/html", ".wasm": "application/wasm" };
const server = createServer((req, res) => { try { const p = join(HERE, decodeURIComponent(new URL(req.url, "http://x").pathname)); const b = readFileSync(p); res.writeHead(200, { "content-type": MIME[extname(p)] || "application/octet-stream" }); res.end(b); } catch { res.writeHead(404); res.end(); } }).listen(0);
const evict = (f) => execFileSync("python3", ["-I", "-c", "import os,sys\nfor p in sys.argv[1:]:\n  fd=os.open(p,os.O_RDONLY); os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED); os.close(fd)", ...f]);
const browser = await chromium.launch({ headless: true, args: ["--use-angle=gl", "--enable-gpu", "--ignore-gpu-blocklist"] });
const page = await browser.newPage();
await page.goto(`http://localhost:${server.address().port}/index.html`);
await page.waitForFunction(() => window.benchReady);
await page.setInputFiles("#files", paths);
const B = (fn, ...a) => Promise.race([page.evaluate(([fn, a]) => window.bench[fn](...a), [fn, a]), new Promise((_, r) => setTimeout(() => r(new Error("timeout " + fn)), 180000))]);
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
