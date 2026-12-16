// Benchmark runner.
//   node bench/run.mjs <out.json> <file.dcm | dir>...   full run (cold-cache eviction, OPFS, pipeline, volume)
//   node bench/run.mjs --smoke                          quick check on test/files/{wsi,ct}.dcm, no eviction/OPFS, then a
//                                                       synthetic 100000 x 100000 slide (make_slide.mjs) opened in the viewer
// A directory argument benches the largest file in it (recursively) and names the dataset after the directory (a slide
// from fetch-slides.sh: 3DHISTECH-2); a file is named by its basename (tomo_htj2k.dcm). Each dataset records
// {dataset, file, bytes}. Env: BENCH_DATA (default bench/data), BENCH_OUT (default bench/out; browser profile and log),
// BENCH_MACHINE (a label for the machine, recorded in the results' `machine` beside its CPU, cores and memory).
import { chromium } from "@playwright/test";
import { writeFileSync, statSync, readdirSync, appendFileSync, mkdirSync, existsSync, rmSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { join, basename, resolve, isAbsolute } from "node:path";
import { cpus, totalmem, platform, tmpdir } from "node:os";
import { OUT, REPO, GPU_ARGS, PAGE, serve, evict, caller, allFinite, recordedPath } from "./lib.mjs";
import { makeSlide } from "./make_slide.mjs";

// The keys every smoke dataset must have (besides every number being finite).
const SMOKE_KEYS = ["indexCold", "indexFrames_4m_cold", "decode_framedecoder", "pipe_frs_framedecoder_cold", "source_cold"];

// The smoke's slide: slideOpenMs (the files chosen until the viewer shows the slide), slideTileRequests (the tiles the
// viewer asked the source for while opening it and zooming to the base level, which must stay under SLIDE_MAX_TILE_REQUESTS:
// only the visible tiles are fetched) and slideHeapMb (the page's JS heap, reported, not gated).
// slideBaseTiles (the base level's tiles decoded and uploaded at the end) and slideTileErrors (tiles that failed) say the
// slide was actually shown: requests are counted before decoding, and the level is the camera's choice, not its content.
const SMOKE_SLIDE_KEYS = ["slideOpenMs", "slideTileRequests", "slideHeapMb", "slideLevelAtEnd", "slideBaseTiles", "slideTileErrors"];
const SLIDE_MAX_TILE_REQUESTS = 200;
const SLIDE_FILES = [0, 1, 2, 3, 4].map((level) => `slide_l${level}.dcm`);

const args = process.argv.slice(2);
const smoke = args[0] === "--smoke";
mkdirSync(OUT, { recursive: true });
const LOG = process.env.BENCH_LOG || join(OUT, "bench.log");
const say = (...a) => appendFileSync(LOG, new Date().toISOString().slice(11, 19) + " " + a.join(" ") + "\n");
const PROFILE = join(OUT, "profile");

// The slide (about 370 MB, five files) is written once, outside the repository: under BENCH_OUT when it is set, else the
// OS temp directory. Delete it when done (it is never committed). Its .complete marker records what wrote it (the options,
// the files and a hash of make_slide.mjs): a slide written with other options or by another generator is written again.
const SLIDE_DIR = process.env.BENCH_OUT ? join(OUT, "slide") : join(tmpdir(), "dcmnorm-bench-slide");
const SLIDE_OPTIONS = { size: 100000, tile: 256 };
async function ensureSlide() {
  const done = join(SLIDE_DIR, ".complete");
  const generator = createHash("sha256").update(readFileSync(fileURLToPath(new URL("./make_slide.mjs", import.meta.url)))).digest("hex");
  const marker = JSON.stringify({ ...SLIDE_OPTIONS, files: SLIDE_FILES, generator }) + "\n";
  const current = existsSync(done) && readFileSync(done, "utf8") === marker && SLIDE_FILES.every((f) => existsSync(join(SLIDE_DIR, f)));
  if (!current) {
    rmSync(SLIDE_DIR, { recursive: true, force: true });
    say("make_slide", SLIDE_DIR);
    await makeSlide(SLIDE_DIR, SLIDE_OPTIONS);
    writeFileSync(done, marker);
  }
  return SLIDE_FILES.map((f) => join(SLIDE_DIR, f));
}

// Opens the slide in the viewer page itself (the real slide viewport), zooms to the base level at the centre, waits for the
// tiles, and counts the wsiTile requests the source saw. -> the SMOKE_SLIDE_KEYS.
async function slideSmoke(ctx, port, files) {
  const page = await ctx.newPage();
  try {
    page.on("pageerror", (e) => say("[slide pageerror]", String(e).slice(0, 300)));
    await page.goto(`http://127.0.0.1:${port}/app/index.html`);
    const t0 = Date.now();
    await page.locator("#local-input-files").setInputFiles(files);
    const active = () => { const c = typeof DV.viewportGrid !== "undefined" && DV.viewportGrid && DV.viewportGrid.activeController; return !!(c && c.slideViewport && c.slideViewport.active); };
    await page.waitForFunction(active, null, { timeout: 120000 });
    const slideOpenMs = Date.now() - t0;
    await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
    await page.evaluate(() => DV.viewportGrid.activeController.slideViewport.zoomTo("1:1"));
    await page.evaluate(() => DV.viewportGrid.activeController.slideViewport._idleForTest());
    const out = await page.evaluate(() => {
      const s = DV.viewportGrid.activeController.slideViewport;
      const memory = performance.memory ? performance.memory.usedJSHeapSize : 0;
      return {
        slideTileRequests: window.__dvSource.requestLog.filter((r) => r.action === "studies.wsiTile").length,
        slideLevelAtEnd: s.levelIndex, slideHeapMb: memory / 1048576,
        slideBaseTiles: [...s._ownKeys].filter((k) => { const e = s.cache.get(k); return e && e.level === 0; }).length,
        slideTileErrors: s._errors.size,
      };
    });
    return { slideOpenMs, ...out };
  } finally {
    await page.close();
  }
}

const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
// A dataset argument -> {name, path}: a directory's largest file under the directory's name, a file under its own.
// Archives a slide directory keeps beside its files (fetch-slides.sh leaves the .zip) are skipped.
function datasetOf(arg) {
  const p = resolve(arg);
  if (!statSync(p).isDirectory()) return { name: basename(p), path: p };
  const files = walk(p).filter((f) => !/\.(zip|tar|tgz|gz)$/i.test(f)).map((f) => ({ f, size: statSync(f).size }));
  if (!files.length) throw new Error(`no files in ${arg}`);
  return { name: basename(p), path: files.reduce((a, b) => (b.size > a.size ? b : a)).f };
}

let out, datasets;
if (smoke) {
  out = join(OUT, "smoke.json");
  datasets = ["wsi.dcm", "ct.dcm"].map((f) => datasetOf(join(REPO, "test", "files", f)));
} else {
  let args2;
  [out, ...args2] = args;
  if (!out || !args2.length) { console.error("usage: run.mjs <out.json> <file | dir>... | --smoke"); process.exit(2); }
  datasets = args2.map(datasetOf);
}
const dup = datasets.map((d) => d.name).find((n, i, all) => all.indexOf(n) !== i);
if (dup) { console.error(`two datasets are named ${dup}`); process.exit(2); }
const paths = datasets.map((d) => d.path);

const { server, port } = await serve();
const opfsFiles = () => { try { return walk(join(PROFILE, "Default", "File System")).filter((f) => statSync(f).size > 1e6); } catch { return []; } };
const maybeEvict = (files) => { if (!smoke) evict(files); };

const ctx = await chromium.launchPersistentContext(PROFILE, { headless: true, args: GPU_ARGS });
const page = await ctx.newPage();
page.on("console", (m) => { if (m.type() === "error") say("[page]", m.text().slice(0, 300)); });
page.on("pageerror", (e) => say("[pageerror]", String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${port}${PAGE}`);
await page.waitForFunction(() => window.benchReady);
await page.setInputFiles("#files", paths);
const B = caller(page, 180000, (fn, a) => say("start", fn, JSON.stringify(a).slice(0, 80)));
const sizes = await B("setFiles", datasets.map((d) => d.name));
for (const d of datasets) if (sizes[d.name] !== statSync(d.path).size) throw new Error(`the page's ${d.name} is not ${d.path}`);
// The machine: BENCH_MACHINE labels it (for example "reference laptop"); the rest is read here.
const machine = { label: process.env.BENCH_MACHINE || null, cpu: cpus()[0]?.model || null, cores: cpus().length, memGB: Math.round(totalmem() / 1024 ** 3), os: platform(), node: process.version };
const results = { machine, renderer: await B("renderer"), limits: await B("limits"), datasets: {} };
say(results.renderer, JSON.stringify(results.limits));
if (!smoke) await B("opfsClear");

// Deterministic pseudo-random sample of frame indices (Fisher-Yates over a seeded PRNG).
const sample = (n, k, seed = 7) => { let a = seed >>> 0; const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; const idx = Array.from({ length: n }, (_, i) => i); for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; } return idx.slice(0, Math.min(n, k)); };
const JPEG = "1.2.840.10008.1.2.4.50";
// Full runs record a failed stage and continue; smoke lets it throw so it fails loudly.
const tryStage = async (log, key, fn) => { if (smoke) return log(key, await fn()); try { log(key, await fn()); } catch (e) { log(key, { error: String(e).slice(0, 300) }); } };

for (const { name, path } of datasets) { try {
  const r = (results.datasets[name] = { dataset: name, file: recordedPath(path), bytes: statSync(path).size });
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

  // The frame APIs: indexFrames at three window sizes (cold), FrameDecoder (and, for JPEG, ImageDecoder + copyTo) over
  // the spans, and the pool through FrameDecoder into the GPU.
  for (const [tag, win] of [["64k", 64 << 10], ["1m", 1 << 20], ["4m", 4 << 20]]) {
    maybeEvict([path]);
    await tryStage(log, `indexFrames_${tag}_cold`, () => B("indexFrames", name, win));
  }
  const fx = r.indexFrames_4m_cold;
  const nf = fx && !fx.error ? fx.frames : 0;
  if (nf > 0 && fx.decoder && fx.decoder.sampleFormat) {
    const fIdx = sample(nf, smoke ? 4 : info.encapsulated ? 100 : 6);
    await tryStage(log, "decode_framedecoder", () => B("decodeBench", name, fIdx, "framedecoder"));
    if (info.ts === JPEG) await tryStage(log, "decode_framedecoder_copy", () => B("decodeBench", name, fIdx, "framedecoder-copy"));
    const fpIdx = isWsi ? Array.from({ length: Math.min(nf, smoke ? 8 : 60) }, (_, i) => Math.floor(nf / 2) + i).filter((i) => i < nf) : Array.from({ length: smoke ? Math.min(nf, 8) : nf }, (_, i) => i);
    const fopts = { w: fx.decoder.width, h: fx.decoder.height, kind: fx.decoder.sampleFormat === "rgba8" ? "rgba" : "u16" };
    maybeEvict([path]);
    await tryStage(log, "pipe_frs_framedecoder_cold", () => B("pipeline", name, fpIdx, "frs", "framedecoder", fopts));
    if (!smoke) await tryStage(log, "pipe_frs_framedecoder_warm", () => B("pipeline", name, fpIdx, "frs", "framedecoder", fopts));
  } else {
    // Recorded, so the gates read a skip as a failure, not as data that was never asked for.
    const reason = !fx ? "indexFrames_4m_cold did not run" : fx.error ? `indexFrames failed: ${fx.error}` : fx.unsupported ? `indexFrames: unsupported ${fx.unsupported}` : nf === 0 ? "indexFrames found no frames" : `FrameDecoder: ${(fx.decoder && fx.decoder.unsupported) || "no decoder"}`;
    for (const k of ["decode_framedecoder", "pipe_frs_framedecoder_cold"]) log(k, { skipped: true, reason });
  }

  // The real viewer path: WasmStudySource over the file (cold: page cache evicted, empty frame-index cache; warm: the
  // cold run's frame index, file in the page cache).
  maybeEvict([path]);
  await tryStage(log, "source_cold", () => B("source", name, { warm: false, tiles: smoke ? 8 : 60 }));
  await tryStage(log, "source_warm", () => B("source", name, { warm: true, tiles: smoke ? 8 : 60 }));

  if (!smoke) await B("opfsClear");
} catch (e) {
  say("DATASET FAILED", path, String(e).slice(0, 400));
  // A dataset that threw: its gates fail (gates.mjs), they are not missing.
  results.datasets[name] = { ...(results.datasets[name] || { dataset: name, file: recordedPath(path) }), error: String(e).slice(0, 400) };
  if (smoke) { console.error("smoke: dataset failed:", path, e); process.exitCode = 1; break; }
  try { await B("opfsClear"); } catch {}
} if (!smoke) writeFileSync(out, JSON.stringify(results, null, 2)); }

results.volume = await B("volume", smoke ? { w: 64, h: 64, d: 16 } : {});
// packStoredLayers / finishVolume (targetMaxDim 256) over a 512x512x400 stored-u16 volume, mixed per-slice rescale.
Object.assign(results.volume, { wasm: await B("volumeWasm", smoke ? { w: 64, h: 64, d: 16, targetMaxDim: 32 } : { targetMaxDim: 256 }) });
console.log("volume", JSON.stringify(results.volume));
if (smoke) {
  try { results.slide = await slideSmoke(ctx, port, await ensureSlide()); say("slide", JSON.stringify(results.slide)); }
  catch (e) {
    // On the console too (a timeout waiting for the slide included), as a failed dataset is: the log file is not CI's output.
    say("SLIDE FAILED", String(e).slice(0, 400));
    console.error("smoke: slide failed:", e);
    results.slide = { error: String(e).slice(0, 400) };
  }
}
writeFileSync(out, JSON.stringify(results, null, 2));
await ctx.close();
server.close();

if (smoke) {
  const bad = allFinite(results);
  for (const { name } of datasets) {
    const r = results.datasets[name] || {};
    for (const k of SMOKE_KEYS) if (!(k in r)) bad.push(`${name}: missing ${k}`);
    if (typeof r.file !== "string" || isAbsolute(r.file)) bad.push(`${name}: file is not a relative path (${r.file})`);
  }
  const slide = results.slide || {};
  for (const k of SMOKE_SLIDE_KEYS) if (!(k in slide)) bad.push(`slide: missing ${k}${slide.error ? ` (${slide.error})` : ""}`);
  if (!(slide.slideTileRequests > 0 && slide.slideTileRequests < SLIDE_MAX_TILE_REQUESTS)) bad.push(`slide tile requests ${slide.slideTileRequests} (want 1..${SLIDE_MAX_TILE_REQUESTS - 1})`);
  if (slide.slideLevelAtEnd !== 0) bad.push(`slide level at the end ${slide.slideLevelAtEnd}, want 0 (zoomed to the base level)`);
  if (!(slide.slideBaseTiles > 0)) bad.push(`slide base tiles shown ${slide.slideBaseTiles}, want at least 1`);
  if (slide.slideTileErrors !== 0) bad.push(`slide tiles that failed ${slide.slideTileErrors}, want 0`);
  // recordedPath: under BENCH_DATA -> relative; elsewhere -> basename; never absolute.
  for (const [p, d, want] of [["/d/slides/X/4_1", "/d", "slides/X/4_1"], ["/elsewhere/t.dcm", "/d", "t.dcm"], ["/d/../e/t.dcm", "/d", "t.dcm"]]) {
    if (recordedPath(p, d) !== want) bad.push(`recordedPath(${p}, ${d}) = ${recordedPath(p, d)}, want ${want}`);
  }
  if (bad.length) { console.error("smoke: missing keys, or non-finite or errored values at:", bad.join(", ")); process.exitCode = 1; }
  else if (!process.exitCode) console.log("smoke ok");
}
