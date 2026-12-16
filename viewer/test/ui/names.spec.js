const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { openPhantom } = require("./write-helpers");
const { scriptNames } = require("../script-names");

// Every name a classic script of the viewer takes from outside itself is there when it runs (test/script-names.js reads
// the names): the scripts share DV and the DV* names, and a name that nobody exports is only missed when a reader gets
// to it. Identifiers nothing in the file declares must be the browser's or a DV* name; what is read from DV, or looked
// up in it by text, must be on DV.

const SRC = path.join(__dirname, "../../src");
const list = /const SCRIPTS = \[([\s\S]*?)\];/.exec(fs.readFileSync(path.join(SRC, "shell/load.js"), "utf8"))[1];
const scripts = [...list.matchAll(/"\.\.\/([^"]+)"/g)].map(([, file]) => {
  return { file, ...scriptNames(fs.readFileSync(path.join(SRC, file), "utf8"), file) };
});

// Asked for with typeof, and not there in a browser or on a page that doesn't bring them.
const OPTIONAL = {
  module: "Node's: the scripts are also loaded by the tests that run in Node",
  require: "Node's",
  dvBrowserCache: "a page's own copy of the studies it has downloaded",
  viewerMetrics: "a page's own timings",
  ViewerReporting: "a page's own reporting window",
  DVReadingStation: "a page's own secondary screens",
  DV_PDFJS_LOADER: "set by a page that brings its own pdf.js",
  DV_DISC: "a disc's page",
  DV_DISC_CONTENT: "a disc's page",
};

test("the names of every classic script are there", async ({ page }) => {
  expect(scripts.length).toBeGreaterThan(50);
  const free = [...new Set(scripts.flatMap((s) => s.free))].filter((name) => !OPTIONAL[name]);
  const ofBrowser = new Set(await page.evaluate((names) => names.filter((name) => name in window), free));
  await openPhantom(page);
  const texts = scripts.flatMap((s) => s.byString.map((b) => b.name));
  const there = await page.evaluate(
    ({ dv, win }) => ({ dv: dv.filter((name) => name in globalThis.DV), win: win.filter((name) => name in window) }),
    { dv: [...scripts.flatMap((s) => s.shared), ...texts], win: [...free, ...texts] },
  );

  const missing = [];
  for (const { file, free: names, shared, byString } of scripts) {
    for (const name of names) {
      if (OPTIONAL[name] || ofBrowser.has(name) || (/^DV/.test(name) && there.win.includes(name))) continue;
      missing.push(`${file}: ${name} is not declared`);
    }
    for (const name of shared) if (!there.dv.includes(name)) missing.push(`${file}: DV.${name}`);
    for (const { name, on } of byString.filter((b) => !OPTIONAL[b.name])) {
      if (!(on === "DV" ? there.dv : there.win).includes(name)) missing.push(`${file}: "${name}" on ${on}`);
    }
  }
  expect(missing).toEqual([]);
});
