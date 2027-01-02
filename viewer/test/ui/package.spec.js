// The npm package (scripts/build-package.mjs, docs/viewer-host-contract.md section 11) as a host has it: a copy of the
// folder somewhere on its own origin, under the policy of the contract, and the build without ES modules in a page
// opened from disk. It has its own server: the fixtures' one serves the repository, where a file that the package
// lacks would be found all the same.
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("@playwright/test");
const { CSP, studyFiles } = require("./host-page");
const { openList } = require("./list-helpers");

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".wasm": "application/wasm", ".png": "image/png", ".woff2": "font/woff2",
};
const PAGE = (head) =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>A host</title>${head}</head>` +
  `<body><div id="viewer"></div></body></html>`;
const STYLE = "html, body { height: 100%; margin: 0; } #viewer { height: 100%; }";
const STUDY = "1.2.826.0.1.3680043.10.1512.1";

const list = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();

let tmp;
let built;
test.beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-package-ui-"));
  built = path.join(tmp, "built");
  const { buildPackage } = await import("../../scripts/build-package.mjs");
  await buildPackage({ out: built });
});
test.afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// What the whole test sees of the browser: each request (workers' too), console error and page error.
function watch(context, page) {
  const seen = { requests: [], errors: [] };
  context.on("request", (request) => seen.requests.push(request.url()));
  page.on("console", (message) => message.type() === "error" && seen.errors.push(message.text()));
  page.on("pageerror", (error) => seen.errors.push(`uncaught: ${error.stack || error.message}`));
  return seen;
}

/** Serves `dir` on a free port, the policy on every response. -> { origin, asked: [path, status][], close } */
async function serve(dir) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).slice(1);
    const file = path.join(dir, name);
    const there = file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile();
    asked.push([name, there ? 200 : 404]);
    res.writeHead(there ? 200 : 404, {
      "content-type": TYPES[path.extname(name)] || "application/octet-stream",
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    res.end(there ? fs.readFileSync(file) : "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise((resolve) => (server.close(resolve), server.closeAllConnections()));
  return { origin: `http://127.0.0.1:${server.address().port}`, asked, close };
}

// The study of the fixtures in the viewer; window.viewerApi is what the entry point exports.
async function openStudy(page, given) {
  await page.evaluate((files) => {
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    window.hostFiles = files.map((f) => new File([bytes(f.base64)], f.path.split("/").pop()));
    window.hostPaths = files.map((f) => f.path);
  }, given);
  return page.evaluate(async () => {
    const element = document.getElementById("viewer");
    await window.viewerApi.load(element);
    const provider = new window.DVProviders.FileListProvider(window.hostFiles, { paths: window.hostPaths });
    window.session = await window.viewerApi.mount(element, { provider });
    return { ...(await window.session.opened), contract: window.session.contract };
  });
}

const seriesOf = (page, n) =>
  page.locator(".thumb-item", { has: page.locator(".thumb-title", { hasText: new RegExp(`^Series ${n}$`) }) });

// Series 5 and 7 are PDFs: in the list above the series.
async function openPdf(page, n) {
  const index = await page.evaluate((number) => window.DV.viewportGrid.activeController.studyEntry.seriesList.findIndex((s) => Number(s.seriesNumber) === number), n);
  await openList(page.locator(".object-list").first());
  await page.locator(`.object-list .ol-row[data-index="${index}"] .ol-open`).first().click();
}

// An image in full quality, a volume built in the workers and drawn, and a PDF.
async function useStudy(page) {
  const pane = page.locator("#viewer .viewport-pane").first();
  await expect(pane).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  const series = (n) => seriesOf(page, n);
  await expect
    .poll(() => series(6).locator(".series-thumb-media img").evaluate((el) => el.naturalWidth), { timeout: 30000 })
    .toBeGreaterThan(0);
  await series(6).click();
  await expect(pane.locator(".hud-title")).toHaveText("Series 6");
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].setMprView("coronal"));
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const { active, buildingVolume, gpuMode, gpuRenderer } = window.DV.viewportGrid.controllers[0].mprController;
          const drawn = gpuRenderer && gpuRenderer._lastDraw && gpuRenderer._lastDraw.method;
          return [active, !!buildingVolume, !!gpuMode, drawn];
        }),
      { timeout: 60000 },
    )
    .toEqual([true, false, true, "drawPlane"]);
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].setMprView("stack"));
  await openPdf(page, 5);
  await expect(page.locator(".viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });
}

const ownNames = () => Object.getOwnPropertyNames(window).filter((name) => name.startsWith("DV")).sort();

// What the two tests below don't make the page ask for, and why it is in the package all the same.
const NOT_ASKED = [
  [/^version\.json$/, "asked for some seconds after the start (src/updates.js)"],
  [/^(LICENSE|NOTICE|README\.md|licenses\/.+|package\.json)$|\/(MIT-)?(LICENSE|NOTICE)[^/]*$/, "documents"],
  [/^[a-z]+(-[a-z]+)*\.d\.ts$/, "types"],
  [/^src\/viewer\/package\.json$/, "for Node: these files are plain scripts"],
  [/^classic\//, "for a page opened from disk, tested below"],
  [/^src\/hanging\/vectors\.json$/, "the test vectors of a host's own tests"],
  [/^src\/messages\/[\w-]+\.js$/, "a language's catalog, loaded only for that language (language.spec.js)"],
  [/^((src\/)?(labeling|model)(\/[\w-]+)?\.js)$/, "for labeling, and a host that asks a model (labeling.spec.js)"],
  [/^(src\/)?sources(\/[\w-]+)*\.js$/, "for a page whose start screen has more than the files of this computer (idc.spec.js)"],
  [/^(overlay-rules|src\/overlay-rules\/index)\.js$/, "the rules of the text on the images without a viewer (overlay-rules.test.js)"],
  [/^(reading|src\/reading\/index)\.js$/, "reading protocols checked without a viewer (reading-check.test.js)"],
  [/^surface\.js$/, "for a page of the host's own on a second screen"],
  [/^src\/core\/movie\/movie-(worker|writer)\.js$/, "the worker of Save movie (movie.spec.js)"],
  [/^src\/core\/decode\/registration-(worker|match|volume)\.js$/, "the worker that registers a prior (registration.spec.js)"],
  [/^app\/vendor\/pdfjs-[\d.]+\/(standard_fonts|iccs|wasm)\/[^/]+$/, "pdf.js asks for one when a PDF needs it"],
  [/^app\/vendor\/(bootstrap|fontawesome)[^/]+\/.+\.woff2$/, "a font is asked for with its first icon"],
];

test("the folder under any path, with the contract's policy: opens a study from its own files alone", async ({
  page,
  context,
}) => {
  test.setTimeout(150000);
  const folder = "a host/static/v 1.2+3/viewer";
  const site = fs.mkdtempSync(path.join(tmp, "site-"));
  fs.cpSync(built, path.join(site, folder), { recursive: true });
  fs.writeFileSync(path.join(site, "index.html"), PAGE('<link rel="stylesheet" href="size.css">'));
  fs.writeFileSync(path.join(site, "size.css"), STYLE);
  const server = await serve(site);
  const seen = watch(context, page);
  try {
    await page.goto(`${server.origin}/index.html`);
    const root = `${server.origin}/${encodeURI(folder)}`;

    // The modules without a viewer: what they leave on the page is what their types say.
    const before = await page.evaluate(ownNames);
    const hanging = await page.evaluate(async (at) => {
      const { planOpen, selectProtocol } = await import(`${at}/hanging.js`);
      const summary = { studyInstanceUID: "1.2", modalities: ["CT"], studyDate: "20260601" };
      return [planOpen({ current: { summary } }).priors, selectProtocol(summary).name.length > 0];
    }, root);
    expect(hanging).toEqual([[], true]);
    const left = (await page.evaluate(ownNames)).filter((name) => !before.includes(name));
    expect(left).toEqual(["DVBodyParts", "DVHangingRules", "DVPrivateTags", "DVSeriesParts", "DVStudyStoreApi"]);
    const text = fs.readFileSync(path.join(built, "hanging.d.ts"), "utf8");
    for (const name of left) expect(text, "the types say so").toContain(name);

    const formats = await page.evaluate(async (at) => {
      const { createPreparer, FORMATS } = await import(`${at}/prepare.js`);
      const preparer = createPreparer({ workers: 1 });
      const same = JSON.stringify(preparer.formats()) === JSON.stringify(FORMATS);
      preparer.close();
      return same && Object.keys(FORMATS);
    }, root);
    expect(formats).toEqual(["index", "thumb", "frames", "volume"]);

    // The conformance suite, as a host runs it.
    const results = await page.evaluate(async (at) => {
      const { fakeHost, runConformance } = await import(`${at}/testing.js`);
      const { mount } = await import(`${at}/index.js`);
      return runConformance({ mount, element: document.getElementById("viewer"), host: fakeHost(), only: [1, 7] });
    }, root);
    expect(results.map(({ id, ok, error }) => ({ id, ok, error }))).toEqual([1, 7].map((id) => ({ id, ok: true, error: undefined })));

    // The page for a second screen: it waits for a viewer, under the same policy.
    const surface = await context.newPage();
    await surface.goto(`${root}/src/surface/index.html`);
    await expect.poll(() => surface.evaluate(() => !!window.DVSurface && window.DVSurface.owned)).toBe(false);
    await expect(surface.locator(".surface-cover")).toHaveText("Waiting for the viewer...");
    await surface.close();

    // Another contract major: refused, and the element as it was.
    const refused = await page.evaluate(async (at) => {
      window.viewerApi = await import(`${at}/index.js`);
      const element = document.getElementById("viewer");
      const changes = new MutationObserver(() => {});
      changes.observe(document, { childList: true, attributes: true, subtree: true });
      const storage = { contract: "2.0", open: async () => ({}), related: async () => [] };
      const error = await window.viewerApi.mount(element, { storage, studyUid: "1.2" }).catch((e) => e);
      return [error instanceof Error, error.code, changes.takeRecords().length];
    }, root);
    expect(refused).toEqual([true, "DV_CONTRACT_MISMATCH", 0]);

    expect(await openStudy(page, (await studyFiles()).A)).toEqual({ studyUid: STUDY, contract: "1.5" });
    await useStudy(page);
    await page.evaluate(() => window.session.close());

    expect(seen.errors).toEqual([]);
    // Everything it asks for is in the folder...
    const own = new Set(["index.html", "size.css", "favicon.ico"]);
    const asked = server.asked.filter(([name]) => !own.has(name));
    expect(asked.filter(([name, status]) => status !== 200 || !name.startsWith(`${folder}/`))).toEqual([]);
    const outside = seen.requests.filter((url) => !/^(blob|data):/.test(url) && !url.startsWith(`${server.origin}/`));
    expect(outside).toEqual([]);
    // ...and everything in the folder is asked for, or has a reason to be there.
    const used = new Set(asked.map(([name]) => name.slice(folder.length + 1)));
    const idle = list(built).filter((file) => !used.has(file));
    expect(idle.filter((file) => !NOT_ASKED.some(([re]) => re.test(file)))).toEqual([]);
    for (const [re, why] of NOT_ASKED) expect(idle.some((file) => re.test(file)), why).toBe(true);
  } finally {
    await server.close();
  }
});

// classic/ alone beside a page, in a path with a space and a "#", as a disc or a download has it. -> its file: address
function makeDisc() {
  const disc = path.join(fs.mkdtempSync(path.join(tmp, "disc-")), "study #1");
  fs.cpSync(path.join(built, "classic"), path.join(disc, "viewer"), { recursive: true });
  const script = '<script src="viewer/dcmnorm-viewer.js"></script>';
  fs.writeFileSync(path.join(disc, "index.html"), PAGE(`<style>${STYLE}</style>${script}`));
  return pathToFileURL(disc).href;
}

test("the build without ES modules: a page opened from disk opens a study and requests nothing", async ({
  page,
  context,
}) => {
  test.setTimeout(150000);
  const at = makeDisc();
  // What a page of this origin can't do: fetch, module scripts and workers, a worker from a file.
  await page.addInitScript(() => {
    window.forbidden = [];
    const { fetch, Worker } = window;
    const { open } = window.XMLHttpRequest.prototype;
    window.fetch = (...args) => (window.forbidden.push(`fetch ${args[0]}`), fetch(...args));
    window.XMLHttpRequest.prototype.open = function (...args) {
      window.forbidden.push(`XMLHttpRequest ${args[1]}`);
      return open.apply(this, args);
    };
    window.Worker = class extends Worker {
      constructor(url, options = {}) {
        if (!String(url).startsWith("blob:") || options.type === "module")
          window.forbidden.push(`${options.type || "classic"} worker ${url}`);
        super(url, options);
      }
    };
  });
  const seen = watch(context, page);
  await page.goto(`${at}/index.html`);

  const api = await page.evaluate(() => {
    window.viewerApi = window.DcmnormViewer;
    return Object.keys(window.DcmnormViewer);
  });
  expect(api).toEqual(["CONTRACT", "FEATURES", "VERSION", "load", "mount"]);
  const refused = await page.evaluate(() =>
    window.viewerApi.mount(document.getElementById("viewer"), { storage: { contract: "2.0" } }).catch((e) => e.code),
  );
  expect(refused).toBe("DV_CONTRACT_MISMATCH");
  expect(await openStudy(page, (await studyFiles()).A)).toEqual({ studyUid: STUDY, contract: "1.5" });
  await useStudy(page);

  // The viewer's icons and pictures are there: they are in the stylesheet and the script.
  expect(await page.evaluate(() => document.fonts.check('900 16px "Font Awesome 5 Free"'))).toBe(true);
  // The page's own names are left to it.
  const taken = ["$", "jQuery", "pdfjsLib", "_pdfjsTestingUtils", "pdfjsWorker"];
  expect(await page.evaluate((names) => names.filter((name) => name in window), taken)).toEqual([]);
  expect(await page.evaluate(() => Object.keys(window.DcmnormViewer))).toEqual(api);
  expect(await page.evaluate(() => window.forbidden)).toEqual([]);
  await page.evaluate(() => window.session.close());

  expect(seen.errors).toEqual([]);
  // Nothing but the scripts and the stylesheet beside the page.
  const asked = [...new Set(seen.requests.filter((url) => !/^(blob|data):/.test(url)))].sort();
  const files = ["dcmnorm-viewer.css", "dcmnorm-viewer.js", "dcmnorm-wasm.js", "pdf.js"];
  expect(asked).toEqual(["index.html", ...files.map((file) => `viewer/${file}`)].map((file) => `${at}/${file}`));
});

test("the build without ES modules: its wasm script refused once opens; refused again, mount says so and the next one works", async ({
  page,
  context,
}) => {
  test.setTimeout(90000);
  const at = makeDisc();
  let left = 1;
  await context.route("**/viewer/dcmnorm-wasm.js*", (route) =>
    (left -= 1) >= 0 ? route.abort("connectionreset") : route.continue(),
  );
  await page.goto(`${at}/index.html`);
  const open = async (patient) => {
    await page.evaluate(() => {
      window.viewerApi = window.DcmnormViewer;
    });
    return openStudy(page, patient).catch((error) => error.message);
  };
  const { A } = await studyFiles();
  expect(await open(A)).toEqual({ studyUid: STUDY, contract: "1.5" });

  left = 2;
  await page.reload();
  expect(await open(A)).toContain("the viewer's dcmnorm-wasm.js could not be loaded");
  expect(left).toBe(0);
  const rest = await page.evaluate(() => {
    const element = document.getElementById("viewer");
    return [element.childElementCount, document.querySelectorAll('script[src*="dcmnorm-wasm"]').length];
  });
  expect(rest, "nothing of it is left").toEqual([0, 0]);
  expect(await open(A)).toEqual({ studyUid: STUDY, contract: "1.5" });
});

test("the build without ES modules: a prior is registered in its own worker", async ({ page, context }) => {
  test.setTimeout(120000);
  const seen = watch(context, page);
  await page.goto(`${makeDisc()}/index.html`);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const R = await import(path.join(__dirname, "../registration-fixtures.mjs"));
  const wasm = await F.loadWasm();
  const org = "1.2.826.0.1.3680043.10.1512.79";
  const truth = R.transform([0, 0, 4], [9, -7, 22]);
  const study = (n, seen) => {
    const grid = { cols: 64, rows: 52, slices: 48, spacing: 6, step: 5, centre: [0, 10, 60] };
    const given = { volume: R.bodyVolume("CT", grid, seen), study: `${org}.${n}`, series: `${org}.${n}.1` };
    return R.bodyFiles(wasm, given).map((f) => ({ path: f.path, base64: Buffer.from(f.bytes).toString("base64") }));
  };
  await page.evaluate(() => {
    window.viewerApi = window.DcmnormViewer;
  });
  await openStudy(page, [...study(1), ...study(2, truth)]);
  const answer = await page.evaluate(async (id) => {
    const side = (n) => ({ studyInstanceUID: `${id}.${n}`, seriesInstanceUID: `${id}.${n}.1` });
    const asked = { studyInstanceUID: side(1).studyInstanceUID, fixed: side(1), moving: side(2), mode: "estimate" };
    return window.DV.studySource.wsRequest("studies.register", asked);
  }, org);
  expect(answer.type).toBe("rigid");
  expect(R.errorMm(answer.matrix, truth)).toBeLessThan(4);
  await page.evaluate(() => window.session.close());
  expect(seen.errors).toEqual([]);
});

test("a page on a disc with names of its own: the viewer's files, the disc's script, its label, the start screen and the name", async ({
  page,
  context,
}) => {
  test.setTimeout(90000);
  const top = path.join(fs.mkdtempSync(path.join(tmp, "named-")), "IMAGES_1");
  const app = path.join(top, "APP");
  fs.mkdirSync(app, { recursive: true });
  const names = { "dcmnorm-viewer.js": "V.JS", "dcmnorm-viewer.css": "V.CSS", "dcmnorm-wasm.js": "W.JS", "pdf.js": "P.JS" };
  for (const [from, to] of Object.entries(names)) fs.copyFileSync(path.join(built, "classic", from), path.join(app, to));
  for (const { path: name, base64 } of (await studyFiles()).A) {
    if (!name.startsWith("DISC/DICOM/")) continue;
    const file = path.join(top, name.slice("DISC/".length));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(base64, "base64"));
  }
  const disc = (discId) => {
    const studies = [{ key: "0", date: "20261101", description: "CT CHEST", modalities: ["CT"] }];
    return `window.DV_DISC_CONTENT = ${JSON.stringify({ v: 1, discId, fileSetId: "S", volumeId: "V", studies })};\n`;
  };
  fs.writeFileSync(path.join(app, "D.JS"), disc("disc-1"));
  const script = '<script src="D.JS"></script><script src="V.JS" data-styles="V.CSS" data-wasm="W.JS" data-pdf="P.JS"></script>';
  fs.writeFileSync(path.join(app, "INDEX.HTM"), PAGE(`<style>${STYLE}</style>${script}`));
  const other = path.join(tmp, "other-disc");
  fs.mkdirSync(path.join(other, "APP"), { recursive: true });
  fs.writeFileSync(path.join(other, "APP", "D.JS"), disc("disc-2"));

  await page.addInitScript(() => {
    delete window.showDirectoryPicker;
    // A browser without module workers: the option isn't read.
    const { Worker } = window;
    window.Worker = function (url) {
      return new Worker(url);
    };
  });
  const seen = watch(context, page);
  await page.goto(pathToFileURL(path.join(app, "INDEX.HTM")).href);
  const start = { title: "Your images", lead: "From the clinic.", folder: "Open this disc", drop: "", footer: "Ask the clinic." };
  const branding = { name: "Host View", links: false, helpUrl: null, subtitle: "", start };
  const mount = (given) =>
    page.evaluate(async (options) => {
      if (window.session) await window.session.close();
      window.session = await window.DcmnormViewer.mount(document.getElementById("viewer"), options);
      window.session.opened.catch(() => {});
    }, { disc: { label: "Clinic images", script: "APP/D.JS" }, ...given });
  await mount({ branding });
  const screen = page.locator("#viewer #local-start");
  await expect(screen.locator("h1")).toHaveText("Your images");
  await expect(screen.locator(".local-start-lead")).toHaveText("From the clinic.");
  await expect(screen.locator("#local-btn-folder")).toHaveText("Open this disc");
  await expect(screen.locator("#local-btn-files")).toHaveText("Open files...");
  await expect(screen.locator("#local-drop")).toBeHidden();
  await expect(screen.locator(".local-start-footer")).toHaveText("Ask the clinic.");
  await expect(screen.locator("#disc-where")).toHaveText("Choose the disc IMAGES_1.");
  const links = () => page.evaluate(() => [...document.querySelectorAll("#viewer a[href]")].filter((a) => a.checkVisibility()).map((a) => a.href));
  expect(await links()).toEqual([]);
  await expect(page.locator("#viewer .dv-brand-version")).toBeHidden();

  await screen.locator("#local-input-folder").setInputFiles(other);
  await expect(screen.locator("#local-start-message")).toHaveText("That's not this disc. Choose the disc IMAGES_1.");
  await screen.locator("#local-input-folder").setInputFiles(top);
  await page.evaluate(() => window.session.opened);
  await openPdf(page, 5);
  await expect(page.locator("#viewer .viewer-pdf-page canvas").first()).toBeVisible({ timeout: 30000 });
  const refused = () =>
    page.evaluate(() => {
      const { localLoadFailureText } = window.DV.viewportGrid.controllers[0].constructor;
      return localLoadFailureText({ code: "LOCAL_UNSUPPORTED_VIDEO", reason: "4:4:4" });
    });
  const told = await page.evaluate(() => [
    window.session.features === window.DcmnormViewer.FEATURES,
    window.session.features.includes("draft-base"),
    typeof window.DVStudySave.wouldLose,
  ]);
  expect(told).toEqual([true, true, "function"]);
  expect(await refused()).toBe("This series is a video, which Host View can't play: 4:4:4. The rest of the study is shown.");

  // Without a host's texts: the viewer's own.
  await mount({});
  await expect(screen.locator("h1")).toHaveText("Open a study");
  await expect(screen.locator("#local-btn-folder")).toHaveText("Open folder or disc...");
  await expect(screen.locator("#local-drop")).toBeVisible();
  expect((await links()).length).toBeGreaterThan(3);
  await page.evaluate(() => window.session.close());

  expect(seen.errors).toEqual([]);
  const asked = [...new Set(seen.requests.filter((url) => !/^(blob|data):/.test(url)))].map((url) => url.split("/").pop()).sort();
  expect(asked).toEqual(["D.JS", "INDEX.HTM", "P.JS", "V.CSS", "V.JS", "W.JS"]);
});

// fixtures.mjs's picturesPdf drawn: the page, and how dark the middle of each of its three pictures is.
async function picturesSeen(page, at, files) {
  await openStudy(page, files);
  await openPdf(page, 7);
  await expect(page.locator("#viewer .viewport-pane .hud-title").first()).toHaveText("Series 7");
  const canvas = page.locator("#viewer .viewer-pdf-page canvas");
  await expect(canvas).toHaveCount(1, { timeout: 30000 });
  return canvas.evaluate((el, places) => {
    const grey = ([x, y]) => el.getContext("2d").getImageData(Math.floor(x * el.width), Math.floor(y * el.height), 1, 1).data[0];
    const greys = Object.fromEntries(Object.entries(places).map(([name, place]) => [name, grey(place)]));
    return { greys, page: el.toDataURL() };
  }, at);
}

test("the build without ES modules: a PDF's JPEG 2000 and JBIG2 pictures and a symbol font it doesn't have in it, as on a web server", async ({ page, context }) => {
  test.setTimeout(90000);
  const seen = watch(context, page);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  const second = F.secondPdf(wasm, "", F.picturesPdf(wasm));
  const files = [...(await studyFiles()).A, { path: second.path, base64: Buffer.from(second.bytes).toString("base64") }];
  const site = fs.mkdtempSync(path.join(tmp, "site-"));
  fs.cpSync(built, path.join(site, "viewer"), { recursive: true });
  fs.writeFileSync(path.join(site, "index.html"), PAGE('<link rel="stylesheet" href="size.css">'));
  fs.writeFileSync(path.join(site, "size.css"), STYLE);
  const server = await serve(site);
  try {
    await page.goto(`${server.origin}/index.html`);
    await page.evaluate(async () => {
      window.viewerApi = await import("/viewer/index.js");
    });
    const served = await picturesSeen(page, F.PICTURES_AT, files);
    expect(served.greys).toEqual({ jpeg2000: 0, jbig2: 0, font: 0 });
    await page.goto(`${makeDisc()}/index.html`);
    await page.evaluate(() => {
      window.viewerApi = window.DcmnormViewer;
    });
    const fromDisk = await picturesSeen(page, F.PICTURES_AT, files);
    expect(fromDisk.greys).toEqual(served.greys);
    expect(fromDisk.page === served.page, "the same page").toBe(true);
  } finally {
    await server.close();
  }
  expect(seen.errors).toEqual([]);
});

test("the build without ES modules: one PDF after the other, and several at once", async ({ page, context }) => {
  test.setTimeout(150000);
  await page.addInitScript(() => {
    window.running = new Set();
    const { Worker } = window;
    window.Worker = class extends Worker {
      constructor(...args) {
        super(...args);
        window.running.add(this);
      }
      terminate() {
        window.running.delete(this);
        super.terminate();
      }
    };
  });
  const seen = watch(context, page);
  await page.goto(`${makeDisc()}/index.html`);
  const F = await import(path.join(__dirname, "../fixtures.mjs"));
  const second = F.secondPdf(await F.loadWasm());
  const base64 = Buffer.from(second.bytes).toString("base64");
  const files = [...(await studyFiles()).A, { path: second.path, base64 }];
  await page.evaluate(() => {
    window.viewerApi = window.DcmnormViewer;
  });
  await openStudy(page, files);
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
  const workers = await page.evaluate(() => window.running.size);

  const canvas = page.locator("#viewer .viewer-pdf-page canvas");
  const picture = (where) => where.evaluate((el) => el.toDataURL());
  const drawn = {};
  // Each is drawn, and as itself, however often the two take turns.
  for (const n of [5, 7, 5, 7, 5, 7]) {
    await openPdf(page, n);
    await expect(page.locator("#viewer .viewport-pane .hud-title").first()).toHaveText(`Series ${n}`);
    await expect(canvas).toHaveCount(1, { timeout: 30000 });
    await expect(page.locator(".viewer-pdf-failed")).toHaveCount(0);
    if (!drawn[n]) drawn[n] = await picture(canvas);
    else await expect.poll(() => picture(canvas)).toBe(drawn[n]);
  }
  expect(drawn[5]).not.toBe(drawn[7]);
  await expect.poll(() => page.evaluate(() => window.running.size)).toBe(workers + 1);

  // The documents window shows both while the pane shows one, and keeps them when the pane goes to the other.
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#btn-documents").click()]);
  await expect(popup.locator("section[data-kind=pdf] canvas")).toHaveCount(2, { timeout: 30000 });
  await openPdf(page, 5);
  await expect.poll(() => canvas.count().then((n) => n === 1 && picture(canvas)), { timeout: 30000 }).toBe(drawn[5]);
  await expect(popup.locator("section[data-kind=pdf] canvas")).toHaveCount(2);
  await expect(popup.locator(".doc-pdf-failed")).toHaveCount(0);

  // Each document's worker ends with it.
  await page.evaluate(() => window.session.close());
  await expect.poll(() => page.evaluate(() => window.running.size)).toBe(0);
  expect(seen.errors).toEqual([]);
});
