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
    await s.open({ sink, extensions: [{ id: "x.pictures", activate: (ctx) => void (s.view = ctx.session.view) }] });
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

// The host tells that the study has changed, and changes() doesn't say what: whether the picture is still right isn't known.
const UNTOLD = /^Not saved: the storage told of a change in this study and hasn't said yet what changed/;
const SILENT = {
  hangs: (s) => (s.study.before = (call) => (call === "changes" ? new Promise((resolve) => (s.answers = resolve)) : undefined)),
  fails: (s) => (s.study.before = async (call) => {
    if (call === "changes") throw new Error("the host is away");
  }),
};
// Each way out of the viewer: go(page) asks for the picture, out(page, files) says how many came out.
const WAYS = {
  "Save as DICOM": { go: (page) => page.locator("#viewer #btn-save-image-dicom").click(), out: (page) => page.evaluate(() => window.__s.sunk.length) },
  "Save Image": { go: (page) => page.locator("#viewer #btn-save-image").click(), out: (page, files) => files.length },
  "Save Movie": {
    before: async (page) => {
      await page.evaluate(() => window.DV.viewportGrid.activateSeriesInPane(0, window.__s.made.studyUid, 1));
      await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(120);
    },
    go: async (page) => {
      await page.locator("#viewer #btn-save-movie").click();
      await expect(page.locator("#movie-save-modal .movie-save-preview")).toBeVisible();
      await page.locator("#movie-save-modal .movie-save-ok").click();
    },
    out: (page, files) => files.length,
  },
};
async function silent(page, how, { one = 0 } = {}) {
  await page.evaluate(`(${SILENT[how]})(window.__s)`);
  await page.evaluate((i) => {
    const s = window.__s;
    const object = s.made.stack[i];
    s.study.replace(s.synthetic.syntheticImage({ study: object.study, series: object.series, sop: object.sop, number: 1, levels: [200] }));
  }, one);
}
const answersAgain = (page) => page.evaluate(async () => {
  const s = window.__s;
  const told = new Promise((resolve) => window.DV.studyViews.register({ name: "this test", shows: ["nothing"], reread: (event) => event.metadata && resolve() }));
  s.study.before = async () => {};
  if (s.answers) s.answers();
  for (const { sop } of s.made.stack.slice(0, 1)) await s.study.arrive(sop);
  await told;
});

for (const how of Object.keys(SILENT)) {
  for (const [way, { before, go, out }] of Object.entries(WAYS)) {
    test(`changes() ${how} after an event: ${way} gives nothing, says why, and works again once the host answers`, async ({ page }) => {
      const files = [];
      page.on("download", (download) => files.push(download.suggestedFilename()));
      await open(page, "null");
      if (before) await before(page);
      if (way === "Save as DICOM") {
        // The name is asked for once.
        await go(page);
        await page.locator("#dv-identity-name").fill("Reader");
        await page.locator("#dv-identity-save").click();
        await expect(status(page)).toHaveText(/^Saved 1 object/);
        await page.evaluate(() => (window.__s.sunk = []));
      }
      await silent(page, how);
      await go(page);
      await expect(status(page)).toHaveText(UNTOLD, { timeout: 9000 });
      expect(await out(page, files)).toBe(0);
      await answersAgain(page);
      if (!before) await expect.poll(() => page.evaluate(() => window.__s.level(0))).toBe(200);
      await go(page);
      await expect.poll(() => out(page, files), { timeout: 9000 }).toBe(1);
    });
  }

  test(`changes() ${how} after an event: "Download instead" gives nothing and says why`, async ({ page }) => {
    const files = [];
    page.on("download", (download) => files.push(download.suggestedFilename()));
    await open(page, "null");
    await page.evaluate(() => (window.__s.refuse = true));
    await page.locator("#viewer #btn-save-image-dicom").click();
    await page.locator("#dv-identity-name").fill("Reader");
    await page.locator("#dv-identity-save").click();
    await expect(status(page)).toContainText("1 failed (permission)");
    await silent(page, how);
    await page.evaluate(() => window.DVStudySave.downloadInstead());
    await expect(status(page)).toHaveText(UNTOLD);
    expect(files).toEqual([]);
  });

  test(`changes() ${how} after an event: a key image gets no picture of it, and an extension's capture is null`, async ({ page }) => {
    await open(page, "null");
    await silent(page, how);
    const { url, captured } = await page.evaluate(async () => {
      const s = window.__s;
      document.querySelector("#viewer .viewport-pane .hud-key").click();
      const captured = await s.view.capture();
      await new Promise((r) => setTimeout(r, 500));
      const pic = document.querySelector("#viewer #key-images-strip .kis-pic");
      const [, src] = /^url\("(.*)"\)$/.exec(pic.style.backgroundImage) || [];
      if (!src) return { url: false, captured };
      const img = new Image();
      img.src = src;
      await img.decode();
      return { url: img.naturalWidth !== img.naturalHeight, captured }; // the pane's shape: made from the pane
    });
    expect({ url, captured }).toEqual({ url: false, captured: null });
  });
}

test("changes() fails once after an event: what changed is asked for again while the picture waits, and said", async ({ page }) => {
  await open(page, "null");
  await page.evaluate(() => {
    let left = 1;
    window.__s.study.before = async (call) => {
      if (call === "changes" && left) {
        left -= 1;
        throw new Error("the host is away");
      }
    };
    const { study, made } = window.__s;
    study.withdraw(made.stack[0].sop);
  });
  await page.locator("#viewer #btn-save-image").click();
  await expect(status(page)).toHaveText(CHANGES["is withdrawn"][1]);
});

test("a study that goes on arriving, and a host that is slow to say what came: the picture is saved", async ({ page }) => {
  await open(page, "null");
  await page.evaluate(() => {
    const { study, made, storage } = window.__s;
    // Each answer is on its way for longer than it takes until the next event.
    for (const handle of storage.opened) {
      const { changes } = handle;
      handle.changes = async (since) => {
        const answer = await changes.call(handle, since);
        await new Promise((resolve) => setTimeout(resolve, 400));
        return answer;
      };
    }
    const others = made.objects.filter(({ sop }) => sop !== made.stack[0].sop);
    let n = 0;
    setInterval(() => {
      const { sop, header } = others[(n += 1) % others.length];
      study.header(sop, { ...header, "00204000": { vr: "LT", Value: [String(n)] } });
    }, 100);
  });
  const files = [];
  page.on("download", (download) => files.push(download.suggestedFilename()));
  await page.waitForTimeout(1000);
  await page.locator("#viewer #btn-save-image").click();
  await expect.poll(() => files.length, { timeout: 4500 }).toBe(1);
});

test("the file is read after the header while its picture is saved: nothing was corrected, it is saved", async ({ page }) => {
  await storagePage(page);
  const files = [];
  page.on("download", (download) => files.push(download.suggestedFilename()));
  await page.evaluate(async () => {
    const s = window.__s;
    await s.open();
  });
  // Headers alone, and a pane that shows one: the watch begins, then the file comes.
  const why = await page.evaluate(async () => {
    const s = window.__s;
    const pane = window.DV.viewportGrid.controllers[0];
    const watched = window.DV.watchPicture(pane);
    const shown = window.DV.shownInstances(pane);
    const keys = () => Object.keys(window.DV.findInstanceMetadataInStudy(pane.studyEntry.metadata, shown[0].instance.seriesInstanceUID, shown[0].instance.sopInstanceUID)).length;
    const had = keys();
    await s.arrive(s.made.objects.map((o) => o.sop));
    await s.study.withdraw(s.made.stack[3].sop);
    while (keys() === had) await new Promise((r) => setTimeout(r, 20));
    return watched.outdated();
  });
  expect(why).toBe("");
});
