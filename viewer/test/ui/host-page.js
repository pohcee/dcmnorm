// A host's page for the tests of mount() (src/index.js): one element, #viewer, which the page gives the window's size,
// and a policy without 'unsafe-inline'.
//   hostPage(page, {head, body, assets, csp, files}) serves it as <static origin>/host/index.html, with `assets` ({name: text})
//   beside
//                                         it, opens it and puts window.__host there:
//     .open(options)     mounts the viewer in #viewer over the synthetic study of patient A (options.patient: "B" that
//     of
//                        patient B); -> what session.opened gives. The session is .session
//     .mount(options)    the same, and doesn't wait for the study
//     .provider(patient) the study's files; "AB": both patients' in one provider
//     .slow(patient)     the options of a source of the host's own over them, whose answers can be held (docs/viewer.md
//                        "A host's own StudySource"): .hold(stage) and .release(stage) with a stage of STAGES
//                                         files: more patients' files, as studyFiles() has them ({ C: [{path, base64}] })
//   expectImage(page)                     an image of the open study is on screen
const path = require("node:path");
const { expect } = require("./fixtures");

const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "media-src blob:",
  "worker-src 'self' blob:",
  "style-src 'self'",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const WEB = () => process.env.DV_UITEST_WEB;
// The viewer's folder on the static server: "" for viewer/ itself, "/app-<hash>" in a built site.
const base = () => process.env.DV_UITEST_BASE;
const VIEWER_STYLE = "html, body { height: 100%; margin: 0; } #viewer { height: 100%; }";

let made = null; // Promise<{ A: [{path, base64}], B }>
function studyFiles() {
  made =
    made ||
    (async () => {
      const F = await import(path.join(__dirname, "../fixtures.mjs"));
      const wasm = await F.loadWasm();
      const of = (patient) =>
        F.makeViewerFixtures(wasm, { patient }).map((f) => ({
          path: f.path,
          base64: Buffer.from(f.bytes).toString("base64"),
        }));
      return { A: of("A"), B: of("B") };
    })();
  return made;
}

// In the page.
function hostScript({ given, root }) {
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const files = {};
  for (const [patient, list] of Object.entries(given)) {
    files[patient] = {
      files: list.map((f) => new File([bytes(f.base64)], f.path.split("/").pop())),
      paths: list.map((f) => f.path),
    };
  }
  // What of a source's work is held: the connection, the metadata of the opened study, that of the patient's other
  // study (the prior), everything that is drawn.
  const STAGES = {
    connect: (action) => action === "connect",
    metadata: (action, payload, first) => action === "studies.metadata" && payload.studyInstanceUID === first,
    prior: (action, payload, first) => action === "studies.metadata" && payload.studyInstanceUID !== first,
    render: (action) => /^studies\.(render|image|mprVolume)/.test(action),
  };
  window.__host = {
    module: `${root}/src/index.js`,
    async provider(patient = "A") {
      const { FileListProvider } = await import(`${root}/src/core/providers/index.js`);
      // "AB": both patients' files in one provider.
      const of = [...patient].map((p) => files[p]);
      return new FileListProvider(of.flatMap((f) => f.files), { paths: of.flatMap((f) => f.paths) });
    },
    async mount({ patient = "A", ...options } = {}) {
      const { mount } = await import(this.module);
      const own = options.source ? {} : { provider: await this.provider(patient) };
      this.session = await mount(document.getElementById("viewer"), { ...own, ...options });
      return this.session;
    },
    async open(options) {
      return (await this.mount(options)).opened;
    },
    async slow(patient) {
      const { load } = await import(this.module);
      await load(document.body);
      const source = globalThis.DVStudySource.wasm({ provider: await this.provider(patient) });
      const held = {};
      const asked = [];
      let first = "";
      const pass = (action, payload, run) => {
        if (!first && action === "studies.metadata") first = payload.studyInstanceUID;
        const stage = Object.keys(held).find((name) => STAGES[name](action, payload, first));
        if (!stage) return run();
        asked.push(stage);
        const answer = held[stage].then(run);
        return Object.assign(answer, { requestId: `held-${asked.length}` });
      };
      const { wsRequest, connect } = source;
      source.wsRequest = (action, payload, opts) =>
        pass(action, payload, () => wsRequest.call(source, action, payload, opts));
      source.connect = (opts) => pass("connect", {}, () => connect.call(source, opts));
      // The files go on being read after close(): a host's server answers a closed viewer too.
      source.close = () => {};
      const releases = {};
      return {
        source,
        asked,
        hold: (stage) => {
          held[stage] = new Promise((resolve) => {
            releases[stage] = resolve;
          });
        },
        release: (stage) => {
          delete held[stage];
          releases[stage]();
        },
      };
    },
  };
}

async function hostPage(page, { head = "", body = '<div id="viewer"></div>', assets = {}, csp = CSP, files = {} } = {}) {
  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>A host</title>` +
    `<link rel="stylesheet" href="size.css">${head}</head><body>${body}</body></html>`;
  const served = { "index.html": html, "size.css": VIEWER_STYLE, ...assets };
  await page.route(`${WEB()}/host/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice("/host/".length);
    const type = name.endsWith(".css") ? "text/css" : name.endsWith(".js") ? "text/javascript" : "text/html";
    if (served[name] === undefined) return route.fulfill({ status: 404 });
    return route.fulfill({
      status: 200,
      headers: { "content-type": type, "content-security-policy": csp },
      body: served[name],
    });
  });
  await page.goto(`${WEB()}/host/index.html`);
  await page.evaluate(hostScript, { given: { ...(await studyFiles()), ...files }, root: base() });
}

async function expectImage(page) {
  await expect(page.locator("#viewer .thumb-item").first()).toBeVisible({ timeout: 30000 });
  // data-picture: what is on the screen (src/viewer/lib/utils.js classifyDisplayQuality).
  await expect(page.locator("#viewer .viewport-pane").first()).toHaveAttribute("data-picture", /^(full|reduced)$/, { timeout: 30000 });
}

module.exports = { hostPage, expectImage, studyFiles, CSP };
