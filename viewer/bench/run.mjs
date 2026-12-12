// Benchmark runner.
//   node bench/run.mjs <out.json> <file.dcm>...   full run (cold-cache eviction, OPFS, pipeline, volume)
//   node bench/run.mjs --smoke                    quick check on test/files/{wsi,ct}.dcm, no eviction/OPFS
// Env: BENCH_DATA (default bench/data), BENCH_OUT (default bench/out; browser profile and log go here).
import { chromium } from "@playwright/test";
import { writeFileSync, statSync, readdirSync, appendFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { OUT, REPO, GPU_ARGS, serve, evict, caller, allFinite } from "./lib.mjs";

const args = process.argv.slice(2);
const smoke = args[0] === "--smoke";
mkdirSync(OUT, { recursive: true });
const LOG = process.env.BENCH_LOG || join(OUT, "bench.log");
const say = (...a) => appendFileSync(LOG, new Date().toISOString().slice(11, 19) + " " + a.join(" ") + "\n");
const PROFILE = join(OUT, "profile");

let out, paths;
if (smoke) {
  out = join(OUT, "smoke.json");
  paths = ["wsi.dcm", "ct.dcm"].map((f) => join(REPO, "test", "files", f));
} else {
  [out, ...paths] = args;
  if (!out || !paths.length) { console.error("usage: run.mjs <out.json> <file>... | --smoke"); process.exit(2); }
}

const { server, port } = serve();
const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
const opfsFiles = () => { try { return walk(join(PROFILE, "Default", "File System")).filter((f) => statSync(f).size > 1e6); } catch { return []; } };
const maybeEvict = (files) => { if (!smoke) evict(files); };

const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, args: GPU_ARGS });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") say("[page]", m.text().slice(0, 300)); });
page.on("pageerror", (e) => say("[pageerror]", String(e).slice(0, 300)));
await page.goto(`http://localhost:${port}/index.html`);
await page.waitForFunction(() => window.benchReady);
await page.setInputFiles("#files", paths);
const B = caller(page, 180000, (fn, a) => say("start", fn, JSON.stringify(a).slice(0, 80)));
await B("setFiles");
const results = { renderer: await B("renderer"), limits: await B("limits"), datasets: {} };
say(results.renderer, JSON.stringify(results.limits));
if (!smoke) await B("opfsClear");

// Deterministic pseudo-random sample of frame indices (Fisher-Yates over a seeded PRNG).
const sample = (n, k, seed = 7) => { let a = seed >>> 0; const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; const idx = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; } return idx.slice(0, Math.min(n, k)); };
const JPEG = "1.2.840.10008.1.2.4.50";
// Full runs record a failed stage and continue; smoke lets it throw so it fails loudly.
const tryStage = async (log, key, fn) => { if (smoke) return log(key, await fn()); try { log(key, await fn()); } catch (e) { log(key, { error: String(e).slice(0, 300) }); } };

for (const path of paths) { try {
  const name = basename(path);
  const r = (results.datasets[name] = { bytes: statSync(path).size });
  const log = (k, v) => { r[k] = v; say(name, k, JSON.stringify(v)); };

  maybeEvict([path]);
  log("indexCold", await B("index", name));
  const info = r.indexCold.info;
  const n = info.fragments;
  const rand = sample(n, smoke ? 8 : info.encapsulated ? 300 : 20);

  for (const method of ["frs", "async"]) {
    maybeEvict([path]);
    log(`read_${method}_cold`, await B("readBench", name, rand, method, 1));
    log(`read_${method}_warm`, await B("readBench", name, rand, method, 1));
  }
  if (!smoke) {
    evict([path]);
    log("read_async_cold_c16", await B("readBench", name, rand, "async", 16));

    log("opfsCopy", await B("opfsCopy", name));
    await B("opfsReopen", name);
    evict(opfsFiles());
    log("read_opfs_cold", await B("readBench", name, rand, "opfs", 1));
    log("read_opfs_warm", await B("readBench", name, rand, "opfs", 1));
  }

  // Decode, single worker, bytes already in memory.
  const dIdx = rand.slice(0, smoke ? 4 : info.encapsulated ? 100 : 6);
  const color = info.spp === 3;
  const methods = color ? (info.ts === JPEG ? ["bitmap", "imagedecoder", "wasm-rgb"] : ["wasm-rgb"]) : info.encapsulated ? ["wasm-gray"] : ["raw"];
  for (const m of methods) await tryStage(log, `decode_${m}`, () => B("decodeBench", name, dIdx, m));

  // End to end through the pool into the GPU.
  const isWsi = !!info.totalCols;
  const pIdx = isWsi ? Array.from({ length: Math.min(n, smoke ? 8 : 60) }, (_, i) => Math.floor(n / 2) + i).filter((i) => i < n) : Array.from({ length: smoke ? Math.min(n, 8) : n }, (_, i) => i);
  const kind = color ? "rgba" : "u16";
  for (const m of methods) {
    const k2 = m === "wasm-rgb" ? "rgb" : kind;
    const opts = { w: info.cols, h: info.rows, kind: k2 };
    for (const read of smoke ? ["frs"] : ["frs", "opfs"]) {
      maybeEvict([path, ...(smoke ? [] : opfsFiles())]);
      await tryStage(log, `pipe_${read}_${m}_cold`, () => B("pipeline", name, pIdx, read, m, opts));
    }
    if (!smoke) await tryStage(log, `pipe_frs_${m}_warm`, () => B("pipeline", name, pIdx, "frs", m, opts));
  }
  if (!smoke) await B("opfsClear");
} catch (e) {
  say("DATASET FAILED", path, String(e).slice(0, 400));
  if (smoke) { console.error("smoke: dataset failed:", path, e); process.exitCode = 1; break; }
  try { await B("opfsClear"); } catch {}
} if (!smoke) writeFileSync(out, JSON.stringify(results, null, 2)); }

results.volume = await B("volume", smoke ? { w: 64, h: 64, d: 16 } : {});
console.log("volume", JSON.stringify(results.volume));
writeFileSync(out, JSON.stringify(results, null, 2));
await ctx.close();
server.close();

if (smoke) {
  const bad = allFinite(results);
  if (bad.length) { console.error("smoke: non-finite or errored values at:", bad.join(", ")); process.exitCode = 1; }
  else if (!process.exitCode) console.log("smoke ok");
}
