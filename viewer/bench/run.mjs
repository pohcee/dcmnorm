// Throwaway benchmark runner. node run.mjs <out.json> <file>...   (run from a dir where `playwright` resolves)
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, statSync, readdirSync, appendFileSync } from "node:fs";
const LOG = process.env.BENCH_LOG || "/tmp/claude-1000/s/730229006454/scratchpad/bench/bench.log";
const say = (...a) => appendFileSync(LOG, new Date().toISOString().slice(11,19) + " " + a.join(" ") + "\n");
import { join, extname, basename } from "node:path";
import { execFileSync } from "node:child_process";

const HERE = "/tmp/claude-1000/s/730229006454/scratchpad/bench";
const PROFILE = "/tmp/claude-1000/s/730229006454/scratchpad/bench-profile";
const [out, ...paths] = process.argv.slice(2);
const MIME = { ".js": "text/javascript", ".html": "text/html", ".wasm": "application/wasm" };
const server = createServer((req, res) => {
  try {
    const p = join(HERE, decodeURIComponent(new URL(req.url, "http://x").pathname));
    const body = readFileSync(p);
    res.writeHead(200, { "content-type": MIME[extname(p)] || "application/octet-stream" });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const port = server.address().port;

const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
// Drop a file's pages from the OS page cache (no root needed): a cold read.
function evict(files) {
  execFileSync("python3", ["-I", "-c", "import os,sys\nfor p in sys.argv[1:]:\n  fd=os.open(p,os.O_RDONLY); os.fsync(fd) if False else None; os.posix_fadvise(fd,0,0,os.POSIX_FADV_DONTNEED); os.close(fd)", ...files]);
}
const opfsFiles = () => { try { return walk(join(PROFILE, "Default", "File System")).filter((f) => statSync(f).size > 1e6); } catch { return []; } };

const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, args: ["--use-angle=gl", "--enable-gpu", "--ignore-gpu-blocklist"] });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") say("[page]", m.text().slice(0,300)); });
page.on("pageerror", (e) => say("[pageerror]", String(e).slice(0,300)));
await page.goto(`http://localhost:${port}/index.html`);
await page.waitForFunction(() => window.benchReady);
await page.setInputFiles("#files", paths);
const B = (fn, ...args) => { say("start", fn, JSON.stringify(args).slice(0,80)); return Promise.race([page.evaluate(([fn, args]) => window.bench[fn](...args), [fn, args]), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout " + fn)), 180000))]); };
await B("setFiles");
const results = { renderer: await B("renderer"), limits: await B("limits"), datasets: {} };
say(results.renderer, JSON.stringify(results.limits));
await B("opfsClear");

// Deterministic pseudo-random sample of frame indices.
const sample = (n, k, seed = 7) => { let a = seed >>> 0; const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; const idx = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; } return idx.slice(0, Math.min(n, k)); };
const JPEG = "1.2.840.10008.1.2.4.50";

for (const path of paths) { try {
  const name = basename(path);
  const r = (results.datasets[name] = { bytes: statSync(path).size });
  const log = (k, v) => { r[k] = v; say(name, k, JSON.stringify(v)); };

  evict([path]);
  log("indexCold", await B("index", name));
  const info = r.indexCold.info;
  const n = info.fragments;
  const rand = sample(n, info.encapsulated ? 300 : 20);

  for (const method of ["frs", "async"]) {
    evict([path]);
    log(`read_${method}_cold`, await B("readBench", name, rand, method, 1));
    log(`read_${method}_warm`, await B("readBench", name, rand, method, 1));
  }
  evict([path]);
  log("read_async_cold_c16", await B("readBench", name, rand, "async", 16));

  log("opfsCopy", await B("opfsCopy", name));
  await B("opfsReopen", name);
  evict(opfsFiles());
  log("read_opfs_cold", await B("readBench", name, rand, "opfs", 1));
  log("read_opfs_warm", await B("readBench", name, rand, "opfs", 1));

  // Decode, single worker, bytes already in memory.
  const dIdx = rand.slice(0, info.encapsulated ? 100 : 6);
  const color = info.spp === 3;
  const methods = color ? (info.ts === JPEG ? ["bitmap", "imagedecoder", "wasm-rgb"] : ["wasm-rgb"]) : info.encapsulated ? ["wasm-gray"] : ["raw"];
  for (const m of methods) {
    try { log(`decode_${m}`, await B("decodeBench", name, dIdx, m)); } catch (e) { log(`decode_${m}`, { error: String(e).slice(0, 300) }); }
  }

  // End to end through the pool into the GPU.
  const isWsi = !!info.totalCols;
  const pIdx = isWsi ? Array.from({ length: Math.min(n, 60) }, (_, i) => Math.floor(n / 2) + i).filter((i) => i < n) : Array.from({ length: n }, (_, i) => i);
  const kind = color ? "rgba" : "u16";
  for (const m of methods) {
    const k2 = m === "wasm-rgb" ? "rgb" : kind;
    for (const read of ["frs", "opfs"]) {
      evict([path, ...opfsFiles()]);
      try { log(`pipe_${read}_${m}_cold`, await B("pipeline", name, pIdx, read, m, { w: info.cols, h: info.rows, kind: k2 })); } catch (e) { log(`pipe_${read}_${m}_cold`, { error: String(e).slice(0, 300) }); }
    }
    try { log(`pipe_frs_${m}_warm`, await B("pipeline", name, pIdx, "frs", m, { w: info.cols, h: info.rows, kind: k2 })); } catch (e) { log(`pipe_frs_${m}_warm`, { error: String(e).slice(0, 300) }); }
  }
  await B("opfsClear");
} catch (e) { say("DATASET FAILED", path, String(e).slice(0, 400)); try { await B("opfsClear"); } catch {} } writeFileSync(out, JSON.stringify(results, null, 2)); }

results.volume = await B("volume", {});
console.log("volume", JSON.stringify(results.volume));
writeFileSync(out, JSON.stringify(results, null, 2));
await ctx.close();
server.close();
