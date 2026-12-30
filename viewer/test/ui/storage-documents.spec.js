const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A report, key object or PDF in a pane, of a study from a host's storage, when it is replaced, fails or is
// removed: what it said is off the screen in the event itself, never comes back, and the pane says why it is empty.

const pane = (page) => page.locator("#viewer .viewport-pane").nth(0);
const note = (page) => pane(page).locator(".viewer-not-here");
const level = (page) => page.evaluate(() => window.__s.level(0));
const near = (page, want) => expect.poll(async () => Math.abs(((await level(page)) ?? -99) - want) <= 2, { timeout: 15000 }).toBe(true);

// What each shows of `which` ("OLD", "NEW"), how it is called, and whether the pane shows it.
const KINDS = {
  report: { make: "(s, which, n = 1) => s.report(n, which + ' WORDS')", name: "report", has: (page, which) => expect(pane(page).locator(".viewer-sr")).toContainText(`${which} WORDS`) },
  "key object": {
    make: "(s, which, n = 1) => s.keyObject(n, which + ' WORDS', [s.made.stack[which === 'OLD' ? 2 : 4]])", name: "key object selection",
    has: async (page, which) => {
      await expect.poll(() => page.evaluate(() => DV.viewportGrid.controllers[0].keyImageNotes.join())).toContain(`${which} WORDS`);
      await near(page, which === "OLD" ? 56 : 72);
    },
  },
  PDF: { make: "(s, which, n = 1) => s.pdf(n, which + ' WORDS')", name: "document", has: (page) => expect(pane(page).locator(".viewer-pdf canvas").first()).toBeVisible() },
};

// The study whole with `count` documents of the kind, open, and the first document in the pane. What the pane shows is kept from
// the first "replaced" on: s.after() -> {now: in the event, when everything was told; ever: anything old in the time since}.
async function openDocument(page, kind, { header = true, count = 1 } = {}) {
  await storagePage(page);
  await page.evaluate(`(async () => {
    const s = window.__s;
    s.make = ${KINDS[kind].make};
    s.extra = Array.from({ length: ${count} }, (_, i) => s.make(s, "OLD", i + 1));
    s.study.list(s.extra, { header: ${header} });
    await s.arrive([...s.made.objects, ...s.extra].map((o) => o.sop));
    await s.open();
    const shown = () => {
      const visible = (el) => !!el && getComputedStyle(el).display !== "none" && !!el.getClientRects().length;
      const p = s.pane(0);
      return {
        text: p.querySelector(".viewer-sr").textContent + window.DV.viewportGrid.controllers[0].keyImageNotes.join(),
        pages: visible(p.querySelector(".viewer-pdf")) ? p.querySelectorAll(".viewer-pdf canvas").length : 0,
        level: s.level(0),
      };
    };
    let now = null;
    const seen = [];
    s.after = () => ({ now, seen });
    window.DV.studyViews.register({ name: "this test", shows: ["nothing"], replaced: () => {
      if (now) return;
      now = shown();
      setInterval(() => seen.push(shown()), 4);
    } });
  })()`);
  await near(page, 40);
  await show(page, kind);
}

const show = async (page, kind, which = "OLD") => {
  await page.evaluate(() => {
    const c = window.DV.viewportGrid.controllers[0];
    const index = c.studyEntry.seriesList.findIndex((series) => series.instances.some((i) => i.sopInstanceUID === window.__s.extra[0].sop));
    return window.DV.viewportGrid.activateSeriesInPane(0, c.studyEntry.studyInstanceUID, index);
  });
  await KINDS[kind].has(page, which);
};

// Nothing of the old document in the event, nor since.
async function expectGone(page) {
  await page.waitForTimeout(400);
  const { now, seen } = await page.evaluate(() => window.__s.after());
  expect(now).toEqual({ text: "", pages: 0, level: null });
  expect(seen.length).toBeGreaterThan(20);
  expect(seen.filter((one) => one.text.includes("OLD") || one.pages || one.level !== null)).toEqual([]);
}

for (const [kind, { name, has }] of Object.entries(KINDS)) {
  for (const header of [true, false]) {
    test(`a ${kind} that is replaced is gone at once, and what comes is the new one (${header ? "the host gives headers" : "no header from the host"})`, async ({ page }) => {
      await openDocument(page, kind, { header });
      await page.evaluate(() => window.__s.study.replace((window.__s.other = window.__s.make(window.__s, "NEW")), { header: false }));
      await expect(note(page)).toHaveText(header && kind !== "PDF" ? "" : `This ${name} has not arrived yet`);
      if (header && kind !== "PDF") {
        // The host's header is as it was, and so is what it says. Once the object failed nothing speaks for it.
        await has(page, "OLD");
        expect((await page.evaluate(() => window.__s.after())).now).toEqual({ text: "", pages: 0, level: null });
        await page.evaluate(() => window.__s.study.fail(window.__s.other.sop, { message: "the archive refused it" }));
        await expect(note(page)).toHaveText(`This ${name} could not be loaded: the archive refused it`);
        await expect(pane(page).locator(".viewer-sr").filter({ visible: true })).toHaveCount(0);
        expect(await level(page)).toBe(null);
        return;
      }
      await expectGone(page);
      await page.evaluate(() => window.__s.study.fail(window.__s.other.sop, { message: "the archive refused it" }));
      await expect(note(page)).toHaveText(`This ${name} could not be loaded: the archive refused it`);
      await expect(pane(page).locator(".viewer-placeholder")).toBeHidden();
      await expect(page.locator("#viewer #status-text")).not.toContainText("refused");
      await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
      await has(page, "NEW");
      await expect(note(page)).toBeHidden();
    });
  }

  test(`a ${kind} that is removed leaves its pane with a sentence, and can come back`, async ({ page }) => {
    await openDocument(page, kind);
    await page.evaluate(() => window.__s.study.remove(window.__s.extra[0].sop));
    await expect(note(page)).toHaveText(`This ${name} was removed from the study`);
    await expectGone(page);
    await expect(pane(page).locator(".viewer-placeholder")).toBeHidden();
    // No other series is marked in the list as the one that the active pane shows.
    await expect(page.locator("#viewer .thumb-item.selected")).toHaveCount(0);
    await page.evaluate(() => window.__s.arrive(window.__s.extra[0].sop));
    await has(page, "OLD");
    await expect(note(page)).toBeHidden();
  });
}

// A presentation state is over its series' images: without it they are there still, as they are.
const STATE = "(s, which, n = 1) => s.presentation(n, which === 'OLD' ? 90 : 160, [s.made.stack[0]])";
KINDS.state = { make: STATE, has: (page, which) => near(page, which === "OLD" ? 90 : 160) };
const isOn = (page) => page.evaluate(() => !!DV.viewportGrid.controllers[0].activePresentationStatePlan);

for (const header of [true, false]) {
  test(`a presentation state that is replaced is off at once, and what comes is the new one (${header ? "the host gives headers" : "no header from the host"})`, async ({ page }) => {
    await openDocument(page, "state", { header });
    const before = await page.evaluate(() => DV.viewportGrid.controllers[0].getSelectedImageInstance().sopInstanceUID);
    await page.evaluate(() => window.__s.study.replace((window.__s.other = window.__s.make(window.__s, "NEW")), { header: false }));
    expect((await page.evaluate(() => window.__s.after())).now.level).not.toBe(90);
    if (!header) {
      await near(page, 40); // plain, until it has come
      expect(await isOn(page)).toBe(false);
      await page.evaluate(() => window.__s.arrive(window.__s.other.sop));
      await near(page, 160);
      expect(await isOn(page)).toBe(true);
    } else await near(page, 90); // the host's header is as it was, and so is what it says
    expect(await page.evaluate(() => DV.viewportGrid.controllers[0].getSelectedImageInstance().sopInstanceUID)).toBe(before);
    await page.evaluate(() => window.__s.study.fail(window.__s.other.sop, { message: "the archive refused it" }));
    await near(page, 40);
    expect(await isOn(page)).toBe(false);
    await expect(note(page)).toBeHidden(); // the image is there
  });
}

test("a presentation state that is removed leaves its image as it is, and is on again when it comes back", async ({ page }) => {
  await openDocument(page, "state");
  await page.evaluate(() => window.__s.study.remove(window.__s.extra[0].sop));
  await near(page, 40);
  expect(await isOn(page)).toBe(false);
  await expect(pane(page).locator(".hud-objects")).toBeHidden();
  await page.evaluate(() => window.__s.arrive(window.__s.extra[0].sop));
  await near(page, 90);
  await expect(pane(page).locator(".hud-objects .is-on")).toBeVisible();
});

test("a report whose header was corrected with its content says the new words as soon as the header is there", async ({ page }) => {
  await openDocument(page, "report");
  await page.evaluate(() => window.__s.study.replace(window.__s.make(window.__s, "NEW")));
  await KINDS.report.has(page, "NEW");
  const { now, seen } = await page.evaluate(() => window.__s.after());
  expect(now.text).toBe("");
  expect(seen.filter((one) => one.text.includes("OLD"))).toEqual([]);
});

test("one of three reports that is replaced or removed: the reader stays at it, and the others are a step away", async ({ page }) => {
  await openDocument(page, "report", { count: 3, header: false });
  const sr = pane(page).locator(".viewer-sr");
  const hud = pane(page).locator(".viewport-hud-top-left");
  const step = (by) => page.evaluate((d) => window.DV.viewportGrid.controllers[0].navigateInstance(d), by);
  await step(1);
  await expect(hud).toContainText("Instance 2/3");
  await page.evaluate(() => window.__s.study.replace(window.__s.make(window.__s, "NEW", 2)));
  await expect(note(page)).toHaveText("Report 2 of 3 has not arrived yet");
  await step(1);
  await expect(sr).toContainText("OLD WORDS");
  await expect(note(page)).toBeHidden();
  await step(-1);
  await expect(note(page)).toHaveText("Report 2 of 3 has not arrived yet");
  await page.evaluate(() => window.__s.arrive(window.__s.extra[1].sop));
  await expect(sr).toContainText("NEW WORDS");
  await expect(hud).toContainText("Instance 2/3");
  await page.evaluate(() => window.__s.study.remove(window.__s.extra[1].sop));
  await expect(note(page)).toHaveText("Report 2 of 3 was removed from the study");
  await expect(sr).toBeHidden();
  await step(1);
  await expect(hud).toContainText("Instance 2/2");
  await expect(sr).toContainText("OLD WORDS");
  await step(-1);
  await expect(hud).toContainText("Instance 1/2");
});

test("the documents window has the host's titles and order, also when they change while it is open", async ({ page }) => {
  await storagePage(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.docs = [1, 2, 3].map((n) => s.pdf(n, `WORDS ${n}`));
    s.study.list(s.docs);
    s.study.entitle(s.docs[2].sop, { title: "Referral", order: 1 });
    await s.arrive([...s.made.objects, ...s.docs].map((o) => o.sop));
    await s.open();
  });
  const button = page.locator("#btn-documents");
  await expect(button).toHaveText("Documents (4)"); // the study has a Secondary Capture too
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  const heads = popup.locator("section h2");
  await expect(heads).toHaveCount(4);
  await expect(heads.first()).toHaveText(/Referral$/);
  await page.evaluate(() => window.__s.study.entitle(window.__s.docs[1].sop, { title: "Consent", order: 0 }));
  await expect(heads.first()).toHaveText(/Consent$/);
  await expect(heads.nth(1)).toHaveText(/Referral$/);
});

test("of three reports the metadata is the one that was stepped to, and none once it was removed", async ({ page }) => {
  await openDocument(page, "report", { count: 3 });
  const shown = () => page.evaluate(() => {
    const c = window.DV.viewportGrid.controllers[0];
    const header = c.getSelectedInstanceMetadata();
    return [header && header.SOPInstanceUID, c.shownDocument() && c.shownDocument().sopInstanceUID];
  });
  const sops = await page.evaluate(() => window.__s.extra.map((e) => e.sop));
  const seen = [];
  for (const at of [0, 1, 2]) {
    if (at) await page.evaluate(() => window.DV.viewportGrid.controllers[0].navigateInstance(1));
    await expect(pane(page).locator(".viewport-hud-top-left")).toContainText(`${at + 1}/3`);
    const [header, document] = await shown();
    expect(header).toBe(document);
    seen.push(header);
  }
  expect([...seen].sort()).toEqual([...sops].sort());
  await page.evaluate((sop) => window.__s.study.remove(sop), seen[2]);
  await expect(note(page)).toHaveText(/was removed from the study/);
  expect(await shown()).toEqual([null, null]);
});

test("an image that key images name says so, and shows them and its series again from there", async ({ page }) => {
  await openDocument(page, "key object");
  const at = () => page.evaluate(() => { const c = DV.viewportGrid.controllers[0]; return [c.getSelectedImageInstance().sopInstanceUID, DV.getSeriesImageInstances(c.selectedSeries).length]; });
  const [named, count] = await page.evaluate(() => [window.__s.made.stack[2].sop, window.__s.made.stack.length]);
  const button = pane(page).locator(".hud-objects");
  const star = button.locator('[data-object-kind="key-images"]');
  const row = page.locator(".vp-ctx-menu [role=menuitemcheckbox]");
  await expect(star).toHaveClass(/is-on/);
  expect(await at()).toEqual([named, 1]);
  await button.click();
  await expect(page.locator(".vp-ctx-note", { hasText: "OLD WORDS" })).toBeVisible();
  await row.click();
  await expect.poll(at).toEqual([named, count]); // the same image, among its series
  await expect(star).not.toHaveClass(/is-on/);
  await expect(star).toBeVisible();
  await button.click();
  await row.click();
  await expect.poll(at).toEqual([named, 1]);
  await expect(star).toHaveClass(/is-on/);
});

test("who goes to another image while key images are turned off stays where they went, also after coming back", async ({ page }) => {
  await openDocument(page, "key object");
  await expect(pane(page).locator('.hud-objects [data-object-kind="key-images"]')).toHaveClass(/is-on/);
  const [opened, after] = await page.evaluate(async () => {
    const c = DV.viewportGrid.controllers[0];
    const [key] = DV.studyObjects.list(c.studyEntry).filter(({ kind }) => kind === "key-images");
    const done = DV.studyObjects.setShown(key, false, c);
    const first = c.selectedSeriesImageIndex;
    c.navigateSeriesImages(1);
    c.navigateSeriesImages(-1);
    await done;
    return [first, c.selectedSeriesImageIndex];
  });
  expect(after).toBe(opened);
});
