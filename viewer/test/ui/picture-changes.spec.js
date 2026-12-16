const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A picture of an image that the host replaces, withdraws or corrects while the picture is on its way out of the viewer
// (src/viewer/shown-picture.js): it is stored nowhere, and the reader is told why.

const CHANGES = {
  "is replaced": [(s, one) => s.study.replace(s.synthetic.syntheticImage({ study: one.study, series: one.series, sop: one.sop, number: 1, levels: [200] })), /^Not saved: the image was replaced or withdrawn meanwhile/],
  "is withdrawn": [(s, one) => s.study.withdraw(one.sop), /^Not saved: the image was replaced or withdrawn meanwhile/],
  "is corrected": [
    (s) => {
      for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00100020": { vr: "LO", Value: ["NEW-11"] } });
      s.study.describe({ patientId: "NEW-11" });
    },
    /^Not saved: the image's details were corrected meanwhile/,
  ],
  "stays, while another one is withdrawn": [(s) => s.study.withdraw(s.made.stack[3].sop), null],
};

// The study open over a sink of the host's. s.change(): the host's change -> once the viewer has applied it all.
async function open(page, change) {
  await page.setViewportSize({ width: 2400, height: 900 });
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    await s.arrive(s.made.objects.map((o) => o.sop));
    s.sunk = [];
    const sink = {
      kind: "host",
      capabilities: new Set(["sc", "gsps", "kos"]),
      store: async (objects) => {
        s.sunk.push(...objects.map((o) => o.kind));
        return s.refuse ? { stored: [], failed: objects.map((o) => ({ sopInstanceUid: o.sopInstanceUid, error: "permission" })) } : { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
      },
    };
    await s.open({ sink });
    s.change = () => {
      const told = new Promise((resolve) => window.DV.studyViews.register({ name: "this test", shows: ["nothing"], reread: (event) => event.metadata && resolve() }));
      s.how(s, s.made.stack[0]);
      return told;
    };
    // Every picture that is encoded waits for s.encoded().
    const { toBlob } = HTMLCanvasElement.prototype;
    HTMLCanvasElement.prototype.toBlob = function (done, ...rest) {
      toBlob.call(this, (blob) => (s.hold ? s.hold(() => done(blob)) : done(blob)), ...rest);
    };
    s.encoding = () => new Promise((resolve) => (s.hold = (go) => ((s.hold = null), (s.go = go), resolve())));
  });
  await page.evaluate(`void (window.__s.how = ${change})`);
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(40);
}
const status = (page) => page.locator("#viewer #status-text");

for (const [what, [change, why]] of Object.entries(CHANGES)) {
  const outcome = why ? "not saved" : "saved";

  test(`the image ${what} while the name is asked for: ${outcome} as DICOM`, async ({ page }) => {
    await open(page, change);
    await page.locator("#viewer #btn-save-image-dicom").click();
    await page.locator("#dv-identity-name").fill("Reader");
    await page.evaluate(() => window.__s.change());
    await page.locator("#dv-identity-save").click();
    await expect(status(page)).toHaveText(why || /^Saved 1 object/);
    expect(await page.evaluate(() => window.__s.sunk)).toEqual(why ? [] : ["sc"]);
  });

  test(`the image ${what} just as the name is given: ${outcome} as DICOM`, async ({ page }) => {
    await open(page, change);
    await page.locator("#viewer #btn-save-image-dicom").click();
    await page.locator("#dv-identity-name").fill("Reader");
    // Nothing is waited for here: the study is read again while the object is made.
    await page.evaluate(() => {
      document.querySelector("#dv-identity-save").click();
      window.__s.change();
    });
    await expect(status(page)).toHaveText(why || /^Saved 1 object/);
    expect(await page.evaluate(() => window.__s.sunk)).toEqual(why ? [] : ["sc"]);
  });

  test(`the image ${what} while it is encoded: ${outcome} as a file`, async ({ page }) => {
    const files = [];
    page.on("download", (download) => files.push(download.suggestedFilename()));
    await open(page, change);
    await page.evaluate(async () => {
      const s = window.__s;
      const encoded = s.encoding();
      document.querySelector("#viewer #btn-save-image").click();
      await encoded;
      const changed = s.change();
      s.go();
      await changed;
    });
    if (why) {
      await expect(status(page)).toHaveText(why);
      expect(files).toEqual([]);
    } else await expect.poll(() => files.length).toBe(1);
  });

  test(`the image ${what} while its key image's picture is made: ${why ? "the old one is not kept" : "it is kept"}`, async ({ page }) => {
    await open(page, change);
    const kept = await page.evaluate(async () => {
      const s = window.__s;
      const encoded = s.encoding();
      document.querySelector("#viewer .viewport-pane .hud-key").click();
      await encoded;
      const changed = s.change();
      s.go();
      await changed;
      await new Promise((r) => setTimeout(r, 200));
      // The strip's picture: one of the pane's own has the pane's shape, the series panel's is square.
      const pic = document.querySelector("#viewer #key-images-strip .kis-pic");
      const [, url] = /^url\("(.*)"\)$/.exec(pic.style.backgroundImage) || [];
      if (!url) return { isOfPane: false, level: null };
      const img = new Image();
      img.src = url;
      await img.decode();
      const one = document.createElement("canvas");
      one.width = one.height = 1;
      const ctx = one.getContext("2d");
      ctx.drawImage(img, img.naturalWidth >> 1, img.naturalHeight >> 1, 1, 1, 0, 0, 1, 1);
      return { isOfPane: img.naturalWidth !== img.naturalHeight, level: ctx.getImageData(0, 0, 1, 1).data[0] };
    });
    expect(kept.isOfPane).toBe(!why);
    if (/^is (replaced|withdrawn)/.test(what)) expect(kept.level).not.toBe(40);
  });
}

test("a picture that the sink refused is not downloaded instead once its image was withdrawn", async ({ page }) => {
  const files = [];
  page.on("download", (download) => files.push(download.suggestedFilename()));
  await open(page, CHANGES["is withdrawn"][0]);
  await page.evaluate(() => (window.__s.refuse = true));
  await page.locator("#viewer #btn-save-image-dicom").click();
  await page.locator("#dv-identity-name").fill("Reader");
  await page.locator("#dv-identity-save").click();
  await expect(status(page)).toContainText("1 failed (permission)");
  await page.evaluate(() => window.__s.change());
  await page.evaluate(() => window.DVStudySave.downloadInstead());
  await expect(status(page)).toHaveText(CHANGES["is withdrawn"][1]);
  expect(files).toEqual([]);
});

test("a movie of images whose patient was corrected since its dialog was opened is not saved", async ({ page }) => {
  const files = [];
  page.on("download", (download) => files.push(download.suggestedFilename()));
  await open(page, CHANGES["is corrected"][0]);
  await page.evaluate(() => window.__s.session && window.DV.viewportGrid.activateSeriesInPane(0, window.__s.made.studyUid, 1));
  await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(120);
  await page.locator("#viewer #btn-save-movie").click();
  await expect(page.locator("#movie-save-modal .movie-save-preview")).toBeVisible();
  await page.evaluate(() => window.__s.change());
  await page.locator("#movie-save-modal .movie-save-ok").click();
  await expect(status(page)).toHaveText(CHANGES["is corrected"][1]);
  await expect(page.locator("#movie-save-modal")).toBeHidden();
  expect(files).toEqual([]);
});
