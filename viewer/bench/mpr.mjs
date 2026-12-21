// How fast the viewer opens a CT as three MPR planes (axial, coronal, sagittal: a host's protocol that opens MPR), in
// Chromium, from a host's storage (src/testing/fake-storage.js over the page's private file system).
//   node bench/mpr.mjs [--slices 400] [--size 512] [--runs 3] [--syntaxes htj2k,native] [--states cold,frames,volume]
//                      [--modes protocol,toolbar]
//   taskset -c 0,1 node bench/mpr.mjs ...      as on a computer with 2 cores (the browser inherits the affinity)
// States: "cold", nothing prepared; "frames", what the preparer plans by default (index, thumbnails, decoded frames);
// "volume", that and the series' MPR volume (plan's `volumes: "mpr"`).
// The series is made by make_ct.mjs under $BENCH_OUT/mpr-ct (reused). Prints a line of JSON per syntax and state, the
// medians of the runs:
//   firstImageMs   the viewer's "first-image" (from "study-opening")
//   planesMs       until all three panes draw their plane from the whole volume on the GPU (mode "protocol"), or from the
//                  click until the one pane does (mode "toolbar": the series opens as a stack and MPR is chosen)
//   layoutReadyMs  the viewer's "layout-ready"
//   uploadMb       what the page gave WebGL to upload while it opened (textures of every kind)
//   volumeTextures 3D textures made (one per volume upload)
//   longestTaskMs  the longest task of the page's main thread from "study-opening" to planesMs
import { chromium } from "@playwright/test";
import { cpus } from "node:os";
import { join, relative } from "node:path";
import { GPU_ARGS, OUT, VIEWER, serve } from "./lib.mjs";
import { makeCt } from "./make_ct.mjs";

const args = process.argv.slice(2);
const option = (name, otherwise) => {
  const at = args.indexOf(name);
  return at < 0 ? otherwise : args.splice(at, 2)[1];
};
const slices = Number(option("--slices", 400));
const size = Number(option("--size", 512));
const runs = Number(option("--runs", 3));
const syntaxes = option("--syntaxes", "htj2k,native").split(",");
const states = option("--states", "cold,frames,volume").split(",");
const modes = option("--modes", "protocol").split(",");

const median = (values) => {
  const list = values.filter((v) => typeof v === "number").sort((a, b) => a - b);
  return list.length ? list[Math.floor((list.length - 1) / 2)] : null;
};

const { server, port } = await serve();
const browser = await chromium.launch({ args: GPU_ARGS });
try {
  for (const syntax of syntaxes) {
    const { dir, manifest } = await makeCt(join(OUT, "mpr-ct"), { syntax, slices, size });
    const url = `/${relative(VIEWER, dir).split("\\").join("/")}`;
    for (const mode of modes) for (const state of states) {
      const results = [];
      for (let run = 0; run < runs; run += 1) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        page.on("pageerror", (error) => console.error(`page error: ${error.message}`));
        if (process.env.BENCH_CONSOLE) page.on("console", (m) => console.error(`console: ${m.text().slice(0, 300)}`));
        await page.goto(`http://127.0.0.1:${port}/bench/mpr.html`);
        await page.waitForFunction(() => window.benchReady === true);
        await page.evaluate(([url, manifest]) => window.bench.load(url, manifest), [url, manifest]);
        const prepared = await page.evaluate((state) => window.bench.prepare(state), state);
        const result = await page.evaluate((mode) => window.bench.open({ mode }), mode);
        results.push({ ...result, prepared });
        await context.close();
      }
      const keys = ["firstImageMs", "planesMs", "layoutReadyMs", "uploadMb", "volumeTextures", "longestTaskMs"];
      const out = { syntax, mode, state, slices, size, runs, cores: cpus().length, affinity: process.env.BENCH_CPUS || null };
      for (const key of keys) out[key] = median(results.map((r) => r[key]));
      out.preparedKinds = results[0].prepared.kinds || {};
      out.runsRaw = results.map(({ prepared, ...r }) => r);
      console.log(JSON.stringify(out));
    }
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
