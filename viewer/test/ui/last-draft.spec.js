const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test, expect } = require("./fixtures");
const { initPage, opfsStudy, startOnOpfs, addLength } = require("./write-helpers");
const { storagePage } = require("./storage-page");

// What was changed in the moment before the page goes (docs/viewer-host-contract.md section 10.2): the page is closed, or goes to
// another one, about 100 ms after a mark, which is before the pause that a draft waits for, and the mark is there when the study is
// opened again. Over a host's store of drafts behind a round trip (server.js /drafts/), and over the browser's own.

const WEB = () => process.env.DV_UITEST_WEB;
const FOLDER = "study";
const AT_ONCE = 100;

let tmp;
test.beforeAll(async () => {
  const F = await import(path.resolve(__dirname, "../fixtures.mjs"));
  const wasm = await F.loadWasm();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dv-last-draft-"));
  for (const f of F.makeViewerFixtures(wasm, { patient: "A" })) {
    const out = path.join(tmp, FOLDER, f.path);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, f.bytes);
  }
});
test.afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const marks = (page) => page.evaluate(() => DV.studyStore.getMeasurementStore().list().length); // eslint-disable-line no-undef
const drawn = (page) => page.evaluate(() => DV.studyStore.getMeasurementStore().list().map((r) => r.points[1][0]).sort((a, b) => a - b)); // eslint-disable-line no-undef
const mark = (page, x) => addLength(page, { points: [[4, 4], [x, 20]] });

// The mark, and the page's end AT_ONCE later, timed in the page: `how` is "close" (the tab), "go" (to another page), or the host's
// own close() in beforeunload or pagehide as the page goes to another one.
async function markAndLeave(page, x, how) {
  await mark(page, x);
  await page.waitForTimeout(AT_ONCE);
  if (how === "close") return page.close({ runBeforeUnload: true });
  if (how !== "go") {
    await page.evaluate((name) => addEventListener(name, () => void window.__s.session.close({ ask: false })), how);
  }
  // Another page of the same site, there on the built site too: the manifest beside the viewer's page.
  return page.goto(new URL("manifest.webmanifest", `${WEB()}/${process.env.DV_UITEST_PAGE}`).href);
}

// ---- a host's store ----

// The sink as docs/viewer-host-contract.md section 10.2 has it: the revision of a draft goes with the draft itself.
async function hostStudy(page, name) {
  await storagePage(page);
  await page.evaluate(async (url) => {
    const s = window.__s;
    const revisions = new WeakMap();
    let empty = 0; // the revision at which there was no draft
    const revisionOf = (base) => (base === undefined ? "" : base ? revisions.get(base) : empty);
    const noted = (draft, rev) => void (draft ? revisions.set(draft, rev) : (empty = rev));
    s.sink = {
      kind: "server",
      capabilities: new Set(["gsps", "kos", "sr"]),
      store: async (objects) => ({ stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error: "not here" })) }),
      lastDraftMaxBytes: 60000,
      async loadDraft() {
        const { rev, drafts } = await (await fetch(url, { cache: "no-store" })).json();
        const draft = drafts.length ? drafts : null;
        noted(draft, rev);
        return draft;
      },
      async saveDraft(uid, draft, { base, last } = {}) {
        const res = await fetch(`${url}?on=${revisionOf(base)}${last ? "&last" : ""}`, { method: "POST", body: JSON.stringify(draft), keepalive: !!last });
        if (res.status === 409) throw Object.assign(new Error("another one is stored"), { code: "DV_DRAFT_CHANGED" });
        noted(draft, (await res.json()).rev);
      },
    };
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.open({ sink: s.sink, stores: { identity: { current: () => ({ name: "Ana" }) } } });
  }, `/drafts/${name}`);
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).not.toBeNull();
}
const stored = async (name) => (await fetch(`${WEB()}/drafts/${name}`)).json();

for (const [how, says] of [
  ["close", "the tab is closed"],
  ["go", "the page goes to another one"],
  ["beforeunload", "the host closes the viewer in beforeunload"],
  ["pagehide", "the host closes the viewer in pagehide"],
]) {
  test(`a host's store: a mark made ${AT_ONCE} ms before ${says} is there the next time`, async ({ page, context }, info) => {
    const name = `${how}-${info.workerIndex}`;
    await hostStudy(page, name);
    await markAndLeave(page, 30, how);
    const next = await context.newPage();
    await hostStudy(next, name);
    await expect.poll(() => drawn(next)).toEqual([30]);
  });
}

test("a host's store: the other window's newer draft survives the last one of this window, and both are there", async ({ page, context }, info) => {
  const name = `two-${info.workerIndex}`;
  await hostStudy(page, name);
  const other = await context.newPage();
  await hostStudy(other, name);
  await mark(other, 40);
  await expect.poll(async () => (await stored(name)).rev).toBe(1);
  await page.bringToFront();
  expect(await page.evaluate(() => window.__s.session.unsaved())).toBe(false);
  await mark(page, 30);
  // The host needs no question: what isn't stored yet goes with the page.
  expect(await page.evaluate(() => window.__s.session.unsaved())).toBe(false);
  await page.waitForTimeout(AT_ONCE);
  expect((await stored(name)).rev).toBe(1);
  await page.close({ runBeforeUnload: true });
  await expect.poll(async () => (await stored(name)).drafts.length).toBe(2);
  const next = await context.newPage();
  await hostStudy(next, name);
  await expect.poll(() => drawn(next)).toEqual([30, 40]);
  // The next draft of the window that stayed open has all of them, and is the only one again.
  await other.bringToFront();
  await mark(other, 50);
  expect(await other.evaluate(() => window.__s.session.drafted())).toBe(true);
  expect((await stored(name)).drafts.length).toBe(1);
  const { records } = (await stored(name)).drafts[0].users.ana.parts.measurements;
  expect(records.map((r) => r.points[1][0]).sort((a, b) => a - b)).toEqual([30, 40, 50]);
});

// ---- the browser's own ----

async function ownStudy(page, consoleErrors) {
  consoleErrors.allow(/LOCAL_UNSUPPORTED_VIDEO|video \(1\.2\.840\.10008\.1\.2\.4\.100\)/);
  await initPage(page);
  await page.goto(`${WEB()}/${process.env.DV_UITEST_PAGE}`);
  await opfsStudy(page, FOLDER, path.join(tmp, FOLDER));
  await startOnOpfs(page, FOLDER);
}

for (const how of ["close", "go"]) {
  test(`the browser's own store: a mark made ${AT_ONCE} ms before the page goes (${how}) is there the next time`, async ({ page, context, consoleErrors }) => {
    await ownStudy(page, consoleErrors);
    const before = await marks(page);
    await markAndLeave(page, 30, how);
    const next = await context.newPage();
    await ownStudy(next, consoleErrors);
    await expect.poll(() => marks(next)).toBe(before + 1);
  });
}

test("the browser's own store: two windows, the other one's newer draft survives", async ({ page, context, consoleErrors }) => {
  await ownStudy(page, consoleErrors);
  const other = await context.newPage();
  await ownStudy(other, consoleErrors);
  await mark(other, 40);
  await expect.poll(() => other.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith("dv-draft-")))).toBe(true);
  await page.bringToFront();
  await markAndLeave(page, 30, "close");
  const next = await context.newPage();
  await ownStudy(next, consoleErrors);
  await expect.poll(() => drawn(next)).toEqual([30, 40]);
});
