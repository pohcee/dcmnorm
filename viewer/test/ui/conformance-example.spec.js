// docs/viewer.md "Testing a host's storage": its example, word for word, as a host has it. The files are taken out of the page,
// put beside a copy of the npm package and a storage (the kit's fake one, under the names that the example's `db` has), and run
// by a Playwright of their own.
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("@playwright/test");

const ROOT = path.join(__dirname, "../..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };
const MY_STORAGE = `
import { fakeHost } from "./vendor/dcmnorm-viewer/testing.js";
const fake = fakeHost();
export const { storage } = fake;
export const db = {
  addObjects: fake.list, write: (object, bytes) => fake.arrive(object, bytes.length), takeBack: fake.revoke, deleteStudy: fake.clear,
  replaceFile: fake.replace, correctHeaders: (uid, objects, summary) => fake.correct(uid, objects, { summary }), markFailed: fake.fail,
  removeObject: fake.remove, setPriors: fake.relate, putAssets: fake.prepare,
};`;

// The example's files, by the name in each block's first line.
function example() {
  const text = fs.readFileSync(path.join(ROOT, "../docs/viewer.md"), "utf8").split("### Testing a host's storage\n")[1].split("\n### ")[0];
  const named = [...text.matchAll(/```(?:js|html)\n(?:\/\/|<!--) (\S+)(?: -->)?\n([\s\S]*?)```/g)].map(([, name, body]) => [name, body]);
  return Object.fromEntries(named);
}

async function serve(dir) {
  const server = http.createServer((req, res) => {
    const file = path.join(dir, decodeURIComponent(new URL(req.url, "http://x").pathname));
    const there = file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile();
    res.writeHead(there ? 200 : 404, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    res.end(there ? fs.readFileSync(file) : "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test.beforeEach(() => {
  test.skip(!!process.env.DV_UITEST_SITE, "the package it runs is the same either way");
});

test("the documented example runs in a host's own test runner: what it can do passes, what it can't is skipped", async () => {
  test.setTimeout(240000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-conformance-example-"));
  let server = null;
  try {
    const files = example();
    expect(Object.keys(files).sort()).toEqual(["conformance-host.js", "conformance.html", "conformance.js", "conformance.spec.js"]);
    const site = path.join(tmp, "site");
    const vendor = path.join(site, "vendor/dcmnorm-viewer");
    const { buildPackage } = await import("../../scripts/build-package.mjs");
    await buildPackage({ out: vendor });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(name.endsWith(".spec.js") ? tmp : site, name), text);
    fs.writeFileSync(path.join(site, "conformance.css"), "html, body, #viewer { height: 100%; margin: 0 }");
    fs.writeFileSync(path.join(site, "my-storage.js"), MY_STORAGE);
    fs.mkdirSync(path.join(tmp, "node_modules"));
    fs.symlinkSync(vendor, path.join(tmp, "node_modules/dcmnorm-viewer"), "dir");
    fs.symlinkSync(path.join(ROOT, "node_modules/@playwright"), path.join(tmp, "node_modules/@playwright"), "dir");
    fs.writeFileSync(path.join(tmp, "package.json"), '{ "type": "module" }');
    server = await serve(site);
    fs.writeFileSync(path.join(tmp, "playwright.config.js"), `export default { testDir: ".", workers: 1, reporter: "json", use: { baseURL: "${server.origin}" } };`);
    // Not a part of this run: none of its variables.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(TEST_|PLAYWRIGHT_(?!BROWSERS_PATH)|PW_|DV_|FORCE_COLOR|NODE_OPTIONS)/.test(name)));
    const cli = path.join(ROOT, "node_modules/@playwright/test/cli.js");
    const out = await new Promise((resolve) => {
      execFile(process.execPath, [cli, "test"], { cwd: tmp, env, maxBuffer: 1 << 26 }, (error, stdout, stderr) => resolve(stdout || stderr));
    });
    const ran = JSON.parse(out);
    const specs = ran.suites.flatMap((suite) => suite.specs).map(({ title, tests: [one] }) => ({ title, status: one.results[0].status, error: one.results[0].error && one.results[0].error.message, why: one.annotations.map((a) => a.description).join() }));
    const { CASES } = await import("../../src/testing/index.js");
    expect(specs.map((s) => s.title)).toEqual(CASES.map(({ id, title }) => `storage conformance, ${id}: ${title}`));
    expect(specs.filter((s) => s.status !== "passed")).toEqual([
      { title: expect.stringMatching(/withdrawal/), status: "skipped", error: undefined, why: expect.stringMatching(/^the host has no withdraw\(\)\. Not checked: /) },
    ]);
  } finally {
    if (server) await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
