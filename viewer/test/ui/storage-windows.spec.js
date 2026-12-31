const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage, shownIn } = require("./station");

// A study from a host's storage (docs/viewer-host-contract.md section 3) with a window on another screen (section 7) and
// a host's panel (section 9.3): what the storage says reaches all of them, and a study that is taken back is in none.

// Within 2 levels of `want`, in the host's page ("main") or the other window.
const near = (page, want, where = "other", n = 0) =>
  expect
    .poll(
      async () => {
        const level = await page.evaluate(([w, k]) => window.__s[w].level(k), [where, n]);
        return level !== null && Math.abs(level - want) <= 2 ? want : level;
      },
      { timeout: 15000 },
    )
    .toBe(want);
const otherPane = (other, n = 0) => other.locator(".viewport-pane").nth(n);

// The study in the storage, whole unless `arrive` is false, not open yet. __s.main and __s.other read the viewer and the other window as a reader does
// (src/testing/page.js); __s.begin(options) opens it with the panel "notes"; __s.calls is what the host's code was told.
async function ready(page, { arrive = true } = {}) {
  await storagePage(page);
  await addStation(page, { screens: ["2"] });
  await page.evaluate(async ([root, all]) => {
    const s = window.__s;
    const { viewerPage } = await import(`${root}/src/testing/page.js`);
    s.calls = [];
    s.main = viewerPage(document.getElementById("viewer"));
    Object.defineProperty(s, "other", { get: () => viewerPage(window.__station.windows["2"].document.body) });
    s.text = () => [document, window.__station.windows["2"].document].map((d) => d.body.innerText).join("\n");
    s.notes = {
      id: "notes",
      activate({ session, signal }) {
        signal.addEventListener("abort", () => s.calls.push("ended"));
        session.panels.add({
          id: "notes",
          title: "Notes",
          side: "left",
          mount: (el) => (s.calls.push("mount"), (el.textContent = "A host's notes")),
          unmount: () => (s.calls.push("unmount"), s.onUnmount && s.onUnmount()),
        });
        session.badges.add({ target: "study", text: () => s.badge || null });
        session.before("close", () => (s.calls.push("asked"), "The notes aren't saved."));
      },
    };
    s.begin = (options = {}) => s.open({ station: window.__station.host, extensions: [s.notes], ...options });
    if (all) await s.arrive(s.made.objects.map((o) => o.sop));
  }, [process.env.DV_UITEST_BASE, arrive]);
}

// The first series of the open study in the other window too.
async function both(page) {
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await near(page, 120); // the protocol's own choice for that window: the second series
  await page.evaluate(() => {
    const grid = window.DV.viewportGrid;
    const at = grid.controllers.findIndex((c) => c.surfaceId !== "main");
    return grid.activateSeriesInPane(at, window.__s.made.studyUid, grid.controllers[0].seriesIndex);
  });
  await near(page, 40, "main");
  await near(page, 40);
  await expect(page.locator("#viewer .dv-panel")).toBeVisible();
  return other;
}

const addPrior = (page, { n = 2, date = "20240305", patient, list = true } = {}) =>
  page.evaluate(
    async ([k, studyDate, who, isListed]) => {
      const s = window.__s;
      const made = s.synthetic.syntheticStudy(k, { date: studyDate, ...(who ? { patient: who } : {}) });
      const study = s.storage.study(made.studyUid);
      const summary = s.synthetic.summaryOf(made.studyUid, made.objects);
      study.describe(summary);
      const prior = { made, study, summary, list: () => study.list(made.objects, { listing: "complete", summary }) };
      s.priors = [...(s.priors || []), prior];
      if (isListed) prior.list();
      s.storage.relate(s.made.studyUid, s.priors.map((p) => p.summary));
    },
    [n, date, patient, list],
  );
// What the list of studies says of a prior, and the rows of its box, which stays open.
const warning = (page) => page.locator("#viewer .study-panel-warning:visible");
const boxRows = async (page) => {
  if ((await warning(page).getAttribute("aria-expanded")) !== "true") await warning(page).click();
  return page.locator("#viewer .study-patient-box tbody tr").evaluateAll((rows) => rows.map((row) => [...row.children].map((cell) => cell.textContent)));
};
const compare = (page) => page.evaluate(() => window.__s.session.layout.applyProtocol("builtin:compare"));

test("an image that is withdrawn is off every screen in the event, and comes back there as it is now", async ({ page }) => {
  await ready(page);
  const other = await both(page);
  const inTheEvent = await page.evaluate(() => {
    const s = window.__s;
    const shown = new Promise((resolve) => {
      window.DV.studyViews.register({ name: "this test", shows: ["nothing"], replaced: () => resolve([s.main.level(0), s.other.level(0)]) });
    });
    s.study.withdraw(s.made.stack[0].sop);
    return shown;
  });
  expect(inTheEvent).toEqual([null, null]);
  await expect(otherPane(other).locator(".viewer-not-here")).toHaveText(/^Image 1 of 5 has not arrived yet/);
  await expect(otherPane(other).locator(".pane-arrival")).toHaveAttribute("title", "Series incomplete: 4 of 5 images");
  await page.evaluate(() => {
    const s = window.__s;
    const { study, series, sop } = s.made.stack[0];
    s.study.replace(s.synthetic.syntheticImage({ study, series, sop, number: 1, levels: [180] }));
    return s.arrive(sop);
  });
  await near(page, 180, "main");
  await near(page, 180);
  await expect(otherPane(other).locator(".viewer-not-here")).toBeHidden();
  expect(await page.evaluate(() => window.__s.calls)).toEqual(["mount"]);
});

test("a corrected patient is on every screen, and the host's badge is asked for again", async ({ page }) => {
  await ready(page);
  await page.evaluate(() => (window.__s.badge = "Notes on ALPHA"));
  const other = await both(page);
  await expect(page.locator("#viewer .dv-ext-badge")).toHaveText("Notes on ALPHA");
  await expect(other.locator("body")).toContainText("SYN-90");
  await page.evaluate(() => {
    const s = window.__s;
    const one = (vr, value) => ({ vr, Value: [value] });
    s.badge = "Notes on BETA";
    const deliver = s.study.deliver;
    s.study.deliver = () => {};
    for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00100010": { vr: "PN", Value: [{ Alphabetic: "OTHER^BETA" }] }, "00100020": one("LO", "NEW-11"), "00100030": one("DA", "19710203") });
    s.study.deliver = deliver;
    s.study.describe({ patientName: "OTHER^BETA", patientId: "NEW-11", patientBirthDate: "19710203" });
  });
  for (const words of ["BETA", "NEW-11", "1971"]) await expect(other.locator("body")).toContainText(words);
  await expect(page.locator("#viewer .dv-ext-badge")).toHaveText("Notes on BETA");
  // Old words nowhere, also not in what a name shows on hover.
  await expect
    .poll(() =>
      page.evaluate(() =>
        [document, window.__station.windows["2"].document].flatMap((d) =>
          [...d.body.querySelectorAll("*")].filter((el) => /ALPHA|SYN-90|1960/.test(`${el.title} ${[...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.data)}`)).map((el) => el.className),
        ),
      ),
    )
    .toEqual([]);
  await near(page, 40);
});

for (const [what, reason, prepare] of [
  ["while the host's question before closing is open", "access", "() => void window.__s.session.close()"],
  ["and the host's panel closes the session itself as it goes", "signed-out", "() => { window.__s.onUnmount = () => { window.__s.session.close({ ask: false }); throw new Error('the notes'); }; }"],
]) {
  test(`a study that is taken back is on no screen in the event, ${what}`, async ({ page, consoleErrors }) => {
    consoleErrors.allow(/unmount of "notes": Error: the notes/);
    await ready(page);
    const other = await both(page);
    await page.evaluate(`(${prepare})()`);
    if (/question/.test(what)) await expect(page.locator("#viewer #extension-ask")).toBeVisible();
    const got = await page.evaluate(async (why) => {
      const s = window.__s;
      s.study.revoke(why);
      const left = [document.getElementById("viewer").innerHTML, s.text(), document.querySelectorAll("dialog[open]").length, s.other.level(0)];
      for (const end = Date.now() + 2000; !s.closed && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
      const failed = await (async () => {
        for (const end = Date.now() + 2000; ; await new Promise((r) => setTimeout(r, 50))) {
          const error = await s.disk.clear().then(() => null, (e) => String(e));
          if (!error || Date.now() > end) return error;
        }
      })();
      return { left, closed: s.closed, failed, calls: s.calls };
    }, reason);
    expect(got.left[0]).toBe("");
    expect(got.left[1]).not.toMatch(/ALPHA|SYN-90|SYNTHETIC/);
    expect(got.left.slice(2)).toEqual([0, null]);
    expect(got).toMatchObject({ closed: { reason }, failed: null });
    expect(got.calls.filter((c) => c !== "asked").sort()).toEqual(["ended", "mount", "unmount"]);
    // The window stays, blank, for the next study.
    expect(await shownIn(other)).toMatchObject({ covered: true, image: false });
  });
}

test("a study that is taken back is on no screen, with every event lost but the answer of changes()", async ({ page }) => {
  await ready(page);
  const other = await both(page);
  await page.evaluate(() => {
    const { study } = window.__s;
    study.deliver = () => {};
    study.before = async (call) => {
      if (call === "changes") throw Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" });
    };
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => page.evaluate(() => window.__s.closed)).toEqual({ reason: "access" });
  expect(await shownIn(other)).toMatchObject({ covered: true, image: false });
});

test("a prior that is yet to come keeps its pane on the other screen, which says so, and is hung there", async ({ page }) => {
  await ready(page);
  await addPrior(page, { list: false });
  await page.evaluate(() => {
    const { storage } = window.__s;
    const { related } = storage;
    let calls = 0;
    storage.related = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error("busy");
      return related.apply(storage, args);
    };
  });
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  await expect(otherPane(other)).toContainText("The prior studies could not be looked up. Trying again.");
  await expect(otherPane(other)).toContainText("The prior study has not arrived yet", { timeout: 15000 });
  await near(page, 40, "main");
  await page.evaluate(() => window.__s.priors[0].list());
  await expect(otherPane(other).locator(".hud-prior")).toContainText("PRIOR");
  await expect(otherPane(other).locator(".pane-arrival")).toHaveAttribute("title", "Series incomplete: 0 of 5 images");
  await page.evaluate(() => window.__s.priors[0].study.arriveTogether(window.__s.priors[0].made.objects.map((o) => o.sop)));
  await near(page, 40);
  await expect(otherPane(other).locator(".pane-arrival")).toBeHidden();
});

test("a prior with another ID says whose it is on the other screen, where the window names the open study's patient", async ({ page }) => {
  await ready(page);
  await addPrior(page, { patient: { name: "OTHER^PERSON", id: "ZZ-1", birthDate: "19600101", sex: "O" } });
  await page.evaluate(() => window.__s.priors[0].study.arriveTogether(window.__s.priors[0].made.objects.map((o) => o.sop)));
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  await near(page, 40);
  await expect(otherPane(other).locator(".hud-patient")).toHaveText(/^OTHER\^PERSON\s+ID: ZZ-1\s+DOB: \S+\s+Not as in the open study: Patient ID, name$/);
  await expect(other.locator("#patient-info-meta")).toContainText("SYN-90");
  // Taken back, the prior is off that screen too.
  await page.evaluate(() => window.__s.priors[0].study.revoke("access"));
  expect(await shownIn(other)).toMatchObject({ covered: true, image: false });
  expect(await page.evaluate(() => window.__s.text())).not.toContain("ZZ-1");
});

test("a prior that the host refuses: the older one is hung on the other screen, which says that there is a newer one", async ({ page }) => {
  await ready(page);
  await addPrior(page);
  await addPrior(page, { n: 3, date: "20230105" });
  await page.evaluate(async () => {
    const [newer, older] = window.__s.priors;
    newer.study.before = async (call) => {
      if (call === "open") throw Object.assign(new Error("not for you"), { code: "DV_ACCESS_DENIED" });
    };
    await older.study.arriveTogether(older.made.objects.map((o) => o.sop));
    await window.__s.begin();
  });
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  await near(page, 40);
  const label = otherPane(other).locator(".hud-prior");
  await expect(label).toHaveText(/2023\S* \(a newer one can't be shown\)$/);
  await expect(label).toHaveAttribute("title", /2024\S* can't be shown: not for you$/);
});

// The host lays out the main screen while a protocol is at work on the other one: what the protocol began there is finished.
test.describe("the layout is set for the main screen only", () => {
  // Lays out the screens "main" and "other" that are named, one pane each with the single image.
  const set = (page, ...names) =>
    page.evaluate((list) => {
      const s = window.__s;
      const { layout } = s.session;
      const [main, other] = layout.get().screens.map(({ screenId }) => screenId);
      const { series, sop } = s.made.single;
      const panes = [{ study: s.made.studyUid, series, sop, view: "stack" }];
      return layout.set({ screens: list.map((name) => ({ screenId: name === "main" ? main : other, rows: 1, cols: 1, panes })) });
    }, names);
  const arrivePrior = (page) =>
    page.evaluate(() => {
      const [prior] = window.__s.priors;
      prior.list();
      return prior.study.arriveTogether(prior.made.objects.map((o) => o.sop));
    });
  const onOther = (page) => page.evaluate(() => window.__s.session.layout.get().screens[1].panes[0]);
  const isPrior = async (page) => (await onOther(page)).study === (await page.evaluate(() => window.__s.priors[0].made.studyUid));

  // Open, compared with a prior that hasn't come, whose pane is on the other screen.
  async function waiting(page) {
    await ready(page);
    await addPrior(page, { list: false });
    await page.evaluate(async () => {
      const s = window.__s;
      await s.begin();
    });
    const other = await surfacePage(page.context(), "2");
    await compare(page);
    await expect(otherPane(other)).toContainText("The prior study has not arrived yet");
    return other;
  }

  test("the prior is shown on the other one when it comes, and no protocol is told of", async ({ page }) => {
    const other = await waiting(page);
    const state = await set(page, "main");
    expect(state.protocol).toBe(undefined);
    expect(state.screens[1].panes[0].state).toBe("waiting");
    await near(page, 230, "main");
    await expect(otherPane(other)).toContainText("The prior study has not arrived yet");
    await arrivePrior(page);
    await near(page, 40);
    expect(await isPrior(page)).toBe(true);
    await expect(otherPane(other).locator(".hud-prior")).toContainText("PRIOR");
    await near(page, 230, "main");
    expect(await page.evaluate(() => window.__s.session.layout.get().protocol)).toBe(undefined);
  });

  test("set twice: the prior is shown on the other one all the same", async ({ page }) => {
    await waiting(page);
    await set(page, "main");
    await set(page, "main");
    await arrivePrior(page);
    await near(page, 40);
    expect(await isPrior(page)).toBe(true);
  });

  test("the layout is ready once the prior is there", async ({ page }) => {
    await ready(page);
    await addPrior(page, { list: false });
    // The study is laid out on the two screens by a protocol that has the prior on the second.
    await page.evaluate(() => {
      const s = window.__s;
      s.store = { load: async () => [s.protocol], list: () => [s.protocol], on: () => () => {}, refresh: async () => {} };
      s.protocol = { id: "p1", name: "BESIDE", match: { modalities: ["CT"] }, scope: "personal", enabled: true, auto: true, layout: "1x1", screens: [{ layout: "1x1" }, { layout: "1x1" }], panes: [{ study: "current" }, { study: "prior", screen: 1 }], version: 1 };
      return s.begin({ plugins: { protocolStore: s.store } }).then(() => {
        s.ready = [];
        s.session.on("layout-ready", (event) => s.ready.push(event));
      });
    });
    const other = await surfacePage(page.context(), "2");
    await expect(otherPane(other)).toContainText("The prior study has not arrived yet");
    await set(page, "main");
    await near(page, 230, "main");
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.__s.ready)).toEqual([]);
    await arrivePrior(page);
    await near(page, 40);
    await expect.poll(() => page.evaluate(() => window.__s.ready.length)).toBe(1);
    const [told, uid] = await page.evaluate(() => [window.__s.ready[0].priors, window.__s.priors[0].made.studyUid]);
    expect(told).toEqual([uid]);
  });

  test("while the priors are still looked up: the prior is shown on the other one", async ({ page }) => {
    await ready(page);
    await addPrior(page);
    await page.evaluate(async () => {
      const s = window.__s;
      const { related } = s.storage;
      const found = new Promise((resolve) => (s.found = resolve));
      s.storage.related = (...args) => found.then(() => related.apply(s.storage, args));
      const [prior] = s.priors;
      await prior.study.arriveTogether(prior.made.objects.map((o) => o.sop));
      await s.begin();
    });
    const other = await surfacePage(page.context(), "2");
    await compare(page);
    await expect(otherPane(other)).toContainText("Looking for prior");
    await set(page, "main");
    await page.evaluate(() => window.__s.found());
    await near(page, 40);
    expect(await isPrior(page)).toBe(true);
    await near(page, 230, "main");
  });

  test("the host doesn't open the prior: the other screen says so", async ({ page }) => {
    await ready(page);
    await addPrior(page);
    await page.evaluate(() => {
      const s = window.__s;
      const denied = new Promise((resolve) => (s.deny = resolve));
      s.priors[0].study.before = async (call) => {
        if (call !== "open") return;
        await denied;
        throw Object.assign(new Error("not for you"), { code: "DV_ACCESS_DENIED" });
      };
      return s.begin();
    });
    const other = await surfacePage(page.context(), "2");
    await compare(page);
    await expect(otherPane(other)).toContainText("Looking for prior");
    await set(page, "main");
    await page.evaluate(() => window.__s.deny());
    await expect(otherPane(other)).toContainText("can't be shown: not for you");
  });

  // What nobody sees isn't asked for: the host may keep a record of who opened which study.
  const priorCalls = (page) => page.evaluate(() => window.__s.priors[0].study.calls.open);

  // A protocol that has the prior on the other screen, or on the main one; __s.found() lets the host find it.
  async function lookingUp(page, screen) {
    await ready(page);
    await addPrior(page);
    await page.evaluate(async (at) => {
      const s = window.__s;
      const { related } = s.storage;
      const found = new Promise((resolve) => (s.found = resolve));
      s.storage.related = (...args) => found.then(() => related.apply(s.storage, args));
      const protocol = { id: "p1", name: "BESIDE", match: { modalities: ["CT"] }, scope: "personal", enabled: true, auto: true, layout: "1x1", screens: [{ layout: "1x1" }, { layout: "1x1" }], panes: [{ study: "current", screen: 1 - at }, { study: "prior", screen: at }], version: 1 };
      s.store = { load: async () => [protocol], list: () => [protocol], on: () => () => {}, refresh: async () => {} };
      await s.begin({ plugins: { protocolStore: s.store } });
    }, screen);
    const other = await surfacePage(page.context(), "2");
    await expect(screen ? otherPane(other) : page.locator("#viewer .viewport-pane").first()).toContainText("Looking for prior");
    return other;
  }

  for (const [what, screen, name] of [["other", 1, "other"], ["main", 0, "main"]]) {
    test(`the ${what} screen is named, which had the prior, while the priors are looked up: the host isn't asked to open it`, async ({ page }) => {
      await lookingUp(page, screen);
      await set(page, name);
      await page.evaluate(() => window.__s.found());
      await page.waitForTimeout(800);
      expect(await priorCalls(page)).toBe(0);
      // Asked for by the reader, it is.
      await compare(page);
      await expect.poll(() => priorCalls(page)).toBe(1);
    });
  }

  // The body part that all images of the open study, and of its prior, name.
  const nameParts = (page, own, prior) => page.evaluate(([own, prior]) => {
    const s = window.__s;
    for (const [of, part] of [[s, own], [s.priors[0], prior]]) {
      if (part) for (const o of of.made.objects) of.study.header(o.sop, { ...o.header, "00180015": { vr: "CS", Value: [part] } });
    }
  }, [own, prior]);
  const beginBeside = (page, more = {}) => page.evaluate(async (more) => {
    const s = window.__s;
    await s.priors[0].study.arriveTogether(s.priors[0].made.objects.map((o) => o.sop));
    const protocol = { id: "p1", name: "BESIDE", match: { modalities: ["CT"] }, scope: "personal", enabled: true, auto: true, layout: "1x1", screens: [{ layout: "1x1" }, { layout: "1x1" }], panes: [{ study: "current", screen: 0 }, { study: "prior", screen: 1 }], version: 1, ...more };
    await s.begin({ plugins: { protocolStore: { load: async () => [protocol], list: () => [protocol], on: () => () => {}, refresh: async () => {} } } });
  }, more);
  const onTheOther = (page) => page.evaluate(() => {
    const { studyEntry = null } = window.DV.viewportGrid.controllers[1] || {};
    return !studyEntry ? "" : studyEntry.studyInstanceUID === window.__s.made.studyUid ? "open" : "prior";
  });

  test("the main screen is laid out by the host while the prior loads: the protocol's own rule for priors still counts for the other", async ({ page }) => {
    await ready(page);
    await addPrior(page);
    await nameParts(page, "CHEST", "KNEE");
    await page.evaluate(() => {
      const { study } = window.__s.priors[0];
      study.before = (call) => (call === "open" ? new Promise((resolve) => (window.__s.letIn = resolve)) : undefined);
    });
    await beginBeside(page, { priors: { bodyPart: "any" } });
    await surfacePage(page.context(), "2");
    await expect.poll(() => page.evaluate(() => !!window.__s.letIn)).toBe(true);
    await set(page, "main");
    await page.evaluate(() => window.__s.letIn());
    await expect.poll(() => onTheOther(page)).toBe("prior");
  });

  test("a prior on the other screen that turns out to be of something else is off it, whatever takes its place", async ({ page }) => {
    await ready(page);
    await addPrior(page);
    await nameParts(page, "CHEST", null);
    await beginBeside(page);
    await surfacePage(page.context(), "2");
    await expect.poll(() => onTheOther(page)).toBe("prior");
    await nameParts(page, null, "KNEE");
    await expect.poll(() => onTheOther(page)).not.toBe("prior");
  });

  test("the window that waited for the prior is closed while the priors are looked up: the host isn't asked to open it", async ({ page }) => {
    await lookingUp(page, 1);
    await set(page, "main");
    await page.evaluate(() => window.__station.windows["2"].close());
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(1);
    await page.evaluate(() => window.__s.found());
    await page.waitForTimeout(800);
    expect(await priorCalls(page)).toBe(0);
  });

  test("and what is on the screen is saved as a protocol: the window that is opened again gets the prior", async ({ page }) => {
    await lookingUp(page, 1);
    await set(page, "main");
    await page.evaluate(() => window.__station.windows["2"].close());
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(1);
    await page.evaluate(() => window.__s.found());
    await page.waitForTimeout(800);
    await page.evaluate(() => {
      const s = window.__s;
      s.store.save = async (protocol) => ({ ...protocol, id: "p2", version: 1 });
      s.priors[0].study.arriveTogether(s.priors[0].made.objects.map((o) => o.sop));
    });
    await page.evaluate(() => [...document.querySelectorAll("#viewer a[data-action=save]")].at(-1).click());
    await page.locator("#viewer #hp-save-modal .hp-save-ok").click();
    await expect.poll(() => page.evaluate(() => (window.__s.session.layout.get().protocol || {}).id)).toBe("p2");
    expect(await priorCalls(page)).toBe(0);
    await page.locator("#viewer .surface-bar").getByRole("button", { name: "Open screen" }).click();
    await surfacePage(page.context(), "2");
    await near(page, 40);
    expect(await isPrior(page)).toBe(true);
    expect(await priorCalls(page)).toBe(1);
  });

  test("the window that waits for a prior that can't be opened now is closed: the host isn't asked again", async ({ page }) => {
    const other = await lookingUp(page, 1);
    await page.evaluate(() => {
      window.DV.HangingController.PRIOR_RETRY_MS = 1000;
      window.__s.priors[0].study.before = async (call) => {
        if (call === "open") throw new Error("busy");
      };
    });
    await set(page, "main");
    await page.evaluate(() => window.__s.found());
    await expect(otherPane(other)).toContainText("Trying again");
    await page.evaluate(() => window.__station.windows["2"].close());
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(1);
    const before = await priorCalls(page);
    await page.waitForTimeout(3000);
    expect(await priorCalls(page)).toBe(before);
  });

  for (const [what, names] of Object.entries({ "both screens are": ["main", "other"], "the other screen is": ["other"] })) {
    test(`${what} named: the prior that comes isn't shown there`, async ({ page }) => {
      await waiting(page);
      await set(page, ...names);
      await near(page, 230);
      await arrivePrior(page);
      await page.waitForTimeout(800);
      await near(page, 230);
      expect(await isPrior(page)).toBe(false);
    });
  }

  test("and the other one later: the prior that comes isn't shown there", async ({ page }) => {
    await waiting(page);
    await set(page, "main");
    await set(page, "other");
    await arrivePrior(page);
    await page.waitForTimeout(800);
    await near(page, 230);
    expect(await isPrior(page)).toBe(false);
  });

  test("and the reader fills the pane that waits: the prior that comes isn't shown there", async ({ page }) => {
    await waiting(page);
    await set(page, "main");
    await page.evaluate(() => {
      const { viewportGrid: grid } = window.DV;
      return grid.activateSeriesInPane(1, window.__s.made.studyUid, grid.controllers[0].seriesIndex);
    });
    await near(page, 230);
    await arrivePrior(page);
    await page.waitForTimeout(800);
    await near(page, 230);
    expect(await isPrior(page)).toBe(false);
  });

  test("and a protocol is chosen then: it hangs every screen", async ({ page }) => {
    await waiting(page);
    await set(page, "main");
    await compare(page);
    await near(page, 40, "main");
    expect(await page.evaluate(() => window.__s.session.layout.get().protocol.id)).toBe("builtin:compare");
    await arrivePrior(page);
    await near(page, 40);
    expect(await isPrior(page)).toBe(true);
  });

  test("a pane of the main screen that waits for its own series isn't told of the prior", async ({ page }) => {
    const other = await waiting(page);
    await page.evaluate(() => {
      const s = window.__s;
      const { layout } = s.session;
      const { summary } = s;
      s.study.list([], { listing: "partial", summary });
      const { screenId } = layout.get().screens[0];
      return layout.set({ screens: [{ screenId, rows: 1, cols: 1, panes: [{ study: s.made.studyUid, series: "1.2.826.0.1.3680043.10.1512.98.7", view: "stack" }] }] });
    });
    await expect(page.locator("#viewer .viewport-pane").first()).toContainText("Waiting for the series");
    await page.evaluate(() => window.__s.priors[0].study.list([], { listing: "complete", summary: window.__s.priors[0].summary }));
    await expect(otherPane(other)).toContainText("The prior study has no images");
    await expect(page.locator("#viewer .viewport-pane").first()).toContainText("Waiting for the series");
  });

  // The protocol has a plane on the other screen, whose volume is made until __s.give().
  async function making(page, view) {
    await ready(page);
    await page.evaluate((plane) => {
      const s = window.__s;
      const protocol = { id: "p1", name: "BESIDE", match: { modalities: ["CT"] }, scope: "personal", enabled: true, auto: false, layout: "1x1", screens: [{ layout: "1x1" }, { layout: "1x1" }], panes: [{ study: "current", sameAsPane: 1 }, { study: "current", view: plane, screen: 1 }], version: 1 };
      s.store = { load: async () => [protocol], list: () => [protocol], on: () => () => {}, refresh: async () => {} };
      return s.begin({ plugins: { protocolStore: s.store } });
    }, view);
    await surfacePage(page.context(), "2");
    await near(page, 120);
    await page.evaluate(() => {
      const s = window.__s;
      const pane = window.DV.viewportGrid.controllers[1];
      const { activateMpr } = pane;
      const given = new Promise((resolve) => (s.give = resolve));
      pane.activateMpr = async function (...args) {
        delete pane.activateMpr;
        s.isMaking = true;
        await activateMpr.apply(this, args);
        await given;
      };
      s.applied = s.session.layout.applyProtocol("p1");
    });
    await expect.poll(() => page.evaluate(() => !!window.__s.isMaking)).toBe(true);
  }
  const showsView = async (page, view) => {
    await expect.poll(() => onOther(page), { timeout: 15000 }).toMatchObject({ view, state: "ready" });
    await page.waitForTimeout(500);
    expect(await onOther(page)).toMatchObject({ view, state: "ready" });
  };

  for (const view of ["axial", "3d"]) {
    test(`while the protocol makes a view of the volume on the other one (${view}): it is shown there`, async ({ page }) => {
      await making(page, view);
      await set(page, "main");
      await page.evaluate(() => window.__s.give());
      await showsView(page, view);
    });
  }

  test("the other screen is named with a plane of its own while the protocol makes one there: the host's stays", async ({ page }) => {
    await making(page, "axial");
    await page.evaluate(() => {
      const s = window.__s;
      const { layout } = s.session;
      const { screenId } = layout.get().screens[1];
      return layout.set({ screens: [{ screenId, rows: 1, cols: 1, panes: [{ study: s.made.studyUid, series: s.made.stack[0].series, view: "coronal" }] }] });
    });
    await page.evaluate(() => window.__s.give());
    await showsView(page, "coronal");
  });

  test("the other screen's window is closed and opened again: it is empty, with the patient", async ({ page }) => {
    await waiting(page);
    await set(page, "main");
    await page.evaluate(() => window.__station.windows["2"].close());
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(1);
    await page.locator("#viewer .surface-bar").getByRole("button", { name: "Open screen" }).click();
    const other = await surfacePage(page.context(), "2");
    await expect(other.locator("body")).toContainText("SYN-90");
    await arrivePrior(page);
    await page.waitForTimeout(800);
    expect(await onOther(page)).toMatchObject({ state: "empty" });
  });
});

test("series that come later fill the panes that are left empty on the other screen, and no other", async ({ page }) => {
  await ready(page);
  await page.evaluate(async () => {
    const s = window.__s;
    const study = s.synthetic.syntheticStudy(4);
    s.late = { study, of: s.storage.study(study.studyUid) };
    s.late.of.list(study.stack, { listing: "partial", summary: s.synthetic.summaryOf(study.studyUid, study.objects) });
    await s.late.of.arriveTogether(study.stack.map((o) => o.sop));
    await s.begin({ studyUid: study.studyUid });
  });
  const other = await surfacePage(page.context(), "2");
  await near(page, 40, "main");
  await expect(otherPane(other).locator(".thumb-item, .hud-title")).toHaveCount(1);
  expect(await page.evaluate(() => window.__s.other.level(0))).toBe(null);
  await page.evaluate(async () => {
    const { study, of } = window.__s.late;
    of.list(study.objects.filter((o) => !study.stack.includes(o)), { listing: "complete" });
    await of.arriveTogether(study.objects.map((o) => o.sop));
  });
  await expect.poll(() => page.evaluate(() => window.__s.other.level(0)), { timeout: 15000 }).not.toBe(null);
  await near(page, 40, "main");
});

// What the host is asked for first: "main" and "other" are what those panes show.
const wanted = (page) =>
  page.evaluate(() => {
    const s = window.__s;
    const { controllers } = window.DV.viewportGrid;
    const of = (isMain) => controllers.filter((c) => (c.surfaceId === "main") === isMain && c.selectedSeries).map((c) => c.getSelectedImageInstance().sopInstanceUID);
    const now = (s.study.demands.at(-1) || []).filter((i) => i.priority === "interactive").map((i) => i.sop);
    const isIn = (list) => list.length > 0 && list.every((sop) => now.includes(sop));
    return { main: isIn(of(true)), other: isIn(of(false)), more: now.filter((sop) => ![...of(true), ...of(false)].includes(sop)) };
  });
// The other window, or the page itself, is minimized or a tab in the background, or comes back.
const hide = (page, isHidden, which = "other") =>
  page.evaluate(
    ([hidden, w]) => {
      const doc = w === "main" ? document : window.__station.windows["2"].document;
      Object.defineProperty(doc, "hidden", { configurable: true, get: () => hidden });
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    [isHidden, which],
  );

test("what every screen shows is asked for first, with a host's panel open too, and a window that can't be seen asks for nothing", async ({ page }) => {
  await ready(page, { arrive: false });
  await page.evaluate(() => window.__s.begin());
  await surfacePage(page.context(), "2");
  await expect(page.locator("#viewer .dv-panel")).toBeVisible();
  const both = { main: true, other: true, more: [] };
  await expect.poll(() => wanted(page)).toEqual(both);
  await hide(page, true);
  await expect.poll(() => wanted(page)).toEqual({ ...both, other: false });
  await hide(page, false);
  await expect.poll(() => wanted(page)).toEqual(both);
  await hide(page, true, "main");
  await expect.poll(() => wanted(page)).toEqual({ ...both, main: false });
  // Nothing of it can be seen: what it shows is what comes first when it can be again.
  await hide(page, true);
  await expect.poll(() => wanted(page)).toEqual(both);
  await hide(page, false, "main");
  await hide(page, false);
  await page.evaluate(() => window.__station.windows["2"].close());
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBe(1);
  await expect.poll(() => wanted(page)).toEqual({ ...both, other: false });
});

test("the layout is ready once every window that can be seen shows its images", async ({ page }) => {
  await ready(page, { arrive: false });
  const listen = () =>
    page.evaluate(async () => {
      const s = window.__s;
      await s.begin();
      s.told = [];
      for (const name of ["first-image", "layout-ready"]) s.session.on(name, (detail) => s.told.push([name, detail.prepared, s.main.level(0), s.other.level(0)]));
    });
  const told = () => page.evaluate(() => window.__s.told);
  await listen();
  await surfacePage(page.context(), "2");
  await expect.poll(() => wanted(page)).toMatchObject({ main: true, other: true });
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[0].sop));
  await near(page, 40, "main");
  await expect.poll(told).toEqual([["first-image", 0, expect.any(Number), null]]);
  await page.waitForTimeout(400);
  expect(await told()).toHaveLength(1);
  // Behind another window it would be waited for without an end: no frame is drawn there.
  await hide(page, true);
  await expect.poll(told).toEqual([expect.anything(), ["layout-ready", 0, expect.any(Number), null]]);
  await hide(page, false);
  // Opened again with both in sight.
  await page.evaluate(() => window.__s.session.close({ ask: false }));
  await listen();
  await near(page, 40, "main");
  await page.waitForTimeout(400);
  expect((await told()).map(([name]) => name)).toEqual(["first-image"]);
  await page.evaluate(() => window.__s.arrive(window.__s.made.multiframe.sop));
  await expect.poll(told).toEqual([expect.anything(), ["layout-ready", 0, expect.any(Number), expect.any(Number)]]);
});

// The study is hung on this page and on a window that is late or never comes: whether the panes are all there can't be said
// before that is known.
test.describe("a window that the study is hung on is still being opened", () => {
  // Opens the study, whole, where the host's openSurface() is `how`:
  //   "page"       the window is there at once, its page `ms` later (null: never)
  //   "window"     the window is there `ms` later (null: the host never answers)
  //   "blocked"    there is none
  // __s.told is [name, ms since study-opening, what the main pane shows, what the other window's does] of both events.
  async function open(page, how, ms = null, pageMs = 10000) {
    await ready(page);
    await page.evaluate(async ([root, kind, wait, until]) => {
      const s = window.__s;
      const station = window.__station;
      const { openSurface } = station.host;
      const later = () => new Promise((resolve) => wait !== null && setTimeout(resolve, wait));
      station.host.openSurface = async (id) => {
        if (kind === "blocked") return null;
        if (kind === "window") await later();
        if (kind !== "page") return openSurface(id);
        const w = (station.windows[id] = window.open("", `screen-${id}`, "popup,width=1400,height=800"));
        const url = `${root}/src/surface/index.html`;
        later().then(() => w.location.replace(url));
        return w;
      };
      const { load, mount } = await import(`${root}/src/index.js`);
      await load(document.body);
      window.DV.SurfaceManager.PAGE_MS = until;
      s.told = [];
      s.session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.made.studyUid, station: station.host });
      const other = () => (station.windows["2"] && !station.windows["2"].closed ? s.other.level(0) : null);
      for (const name of ["first-image", "layout-ready"]) s.session.on(name, (detail) => s.told.push([name, detail.ms, s.main.level(0), other()]));
    }, [process.env.DV_UITEST_BASE, how, ms, pageMs]);
  }
  const told = (page) => page.evaluate(() => window.__s.told);
  const names = async (page) => (await told(page)).map(([name]) => name);
  const isTold = (page, list) => expect.poll(() => names(page), { timeout: 20000 }).toEqual(list);

  for (const [what, how] of Object.entries({ "its page comes late": "page", "the host gives it late": "window" })) {
    test(`${what}: the layout is ready once it shows its image too`, async ({ page }) => {
      // Late by far: the page's panes come before it, after their hold of 300 ms (quiet-open), also on a slow machine.
      await open(page, how, 6000);
      await isTold(page, ["first-image", "layout-ready"]);
      const [first, all] = await told(page);
      expect(first[1]).toBeLessThan(6000);
      expect(all).toEqual(["layout-ready", expect.any(Number), expect.any(Number), expect.any(Number)]);
      expect(all[1]).toBeGreaterThanOrEqual(6000);
    });
  }

  for (const [what, how] of Object.entries({ "its page never comes": "page", "the host never answers": "window" })) {
    test(`${what}: the layout is ready once it is given up`, async ({ page }) => {
      await open(page, how, null, 5000);
      await isTold(page, ["first-image", "layout-ready"]);
      const [, all] = await told(page);
      expect(all).toEqual(["layout-ready", expect.any(Number), expect.any(Number), null]);
      expect(all[1]).toBeGreaterThanOrEqual(5000);
    });
  }

  test("it is blocked: the layout is ready without it", async ({ page }) => {
    await open(page, "blocked");
    await isTold(page, ["first-image", "layout-ready"]);
  });

  // Another viewer took one of the windows: this one opens none by itself, also not those that it let go of meanwhile.
  for (const [what, away, back] of [
    ["the viewer's element is taken out of the page and put back", () => (window.__home = document.getElementById("viewer").parentNode, window.__el = document.getElementById("viewer")).remove(), () => window.__home.append(window.__el)],
    ["the page comes back from the browser's cache", () => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })), () => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))],
  ]) {
    test(`none is after another viewer took one and ${what}: the layout is ready, and the screens can be opened`, async ({ page }) => {
      await ready(page);
      await addPrior(page, { list: false });
      await page.evaluate(async () => {
        const s = window.__s;
        window.__station.set(["2", "3"]);
        const protocol = { id: "p1", name: "BESIDE", match: { modalities: ["CT"] }, scope: "personal", enabled: true, auto: false, layout: "1x2", screens: [{ layout: "1x2" }, { layout: "1x1" }, { layout: "1x1" }], panes: [{ study: "current" }, { study: "prior" }, { study: "current", screen: 1 }, { study: "current", screen: 2 }], version: 1 };
        s.store = { load: async () => [protocol], list: () => [protocol], on: () => () => {}, refresh: async () => {} };
        await s.begin({ plugins: { protocolStore: s.store } });
        s.ready = [];
        s.session.on("layout-ready", (event) => s.ready.push(event));
        await s.session.layout.applyProtocol("p1");
      });
      const three = await surfacePage(page.context(), "3");
      await expect.poll(async () => (await shownIn(three)).image).toBe(true);
      await expect(page.locator("#viewer .viewport-pane").nth(1)).toContainText("The prior study has not arrived yet");
      expect(await page.evaluate(() => window.__s.ready)).toEqual([]);
      await page.evaluate(() => {
        window.__station.windows["2"].DVSurface.adopt(window, { studyUid: null, lost() {} });
      });
      const bar = page.locator("#viewer .surface-bar");
      await expect(bar).toContainText("is used by another viewer");
      await page.evaluate(away);
      await page.waitForTimeout(600);
      await page.evaluate(back);
      await expect(bar).toContainText("are used by another viewer");
      await page.evaluate(() => {
        const [prior] = window.__s.priors;
        prior.list();
        return prior.study.arriveTogether(prior.made.objects.map((o) => o.sop));
      });
      await expect.poll(() => page.evaluate(() => window.__s.ready.length)).toBe(1);
      await bar.getByRole("button", { name: /Open screens/ }).click();
      await expect.poll(async () => (await shownIn(three)).image, { timeout: 15000 }).toBe(true);
      await expect(bar).toBeHidden();
    });
  }

  for (const [what, end] of Object.entries({
    "the reader closes it": () => window.__station.windows["2"].close(),
    "the host has that screen no more": () => window.__station.set([]),
  })) {
    test(`${what}: the layout is ready without it`, async ({ page }) => {
      await open(page, "page", null, 60000);
      await isTold(page, ["first-image"]);
      await page.waitForTimeout(500);
      expect(await names(page)).toEqual(["first-image"]);
      await page.evaluate(end);
      await isTold(page, ["first-image", "layout-ready"]);
    });
  }
});

test("a host that refuses a prior: what the older one shows in its place is asked for, and nothing of the refused one", async ({ page }) => {
  await ready(page);
  await addPrior(page, { n: 2, date: "20240305" });
  await addPrior(page, { n: 3, date: "20230207" });
  await page.evaluate(async () => {
    const s = window.__s;
    s.priors[0].study.before = async (call) => {
      if (call === "open") throw Object.assign(new Error("It is locked"), { code: "DV_ACCESS_DENIED" });
    };
    await s.begin();
  });
  await surfacePage(page.context(), "2");
  await compare(page);
  const older = () =>
    page.evaluate(() => {
      const [refused, shown] = window.__s.priors;
      const first = (shown.study.demands.at(-1) || []).filter((i) => i.priority === "interactive");
      const panes = window.DV.viewportGrid.controllers.filter((c) => c.studyEntry && c.studyEntry.studyInstanceUID === shown.made.studyUid);
      const sops = panes.map((c) => c.getSelectedImageInstance().sopInstanceUID);
      return { isShown: sops.length > 0, isAsked: sops.every((sop) => first.some((i) => i.sop === sop)), refused: refused.study.demands.length };
    });
  await expect.poll(older, { timeout: 15000 }).toEqual({ isShown: true, isAsked: true, refused: 0 });
});

// ---- what the layout says of a pane is what the reader sees of it ----

// session.layout's state of every pane, the page's own first; __s.told is each that "layout-changed" told, once listen() ran.
const listen = (page) =>
  page.evaluate(() => {
    const s = window.__s;
    s.states = (layout) => layout.screens.flatMap((screen) => screen.panes.map((pane) => pane.state));
    s.told = [];
    s.session.on("layout-changed", (layout) => s.told.push(s.states(layout)));
  });
const states = (page, want) =>
  expect
    .poll(() => page.evaluate(() => ({ now: window.__s.states(window.__s.session.layout.get()), told: window.__s.told.at(-1) })), { timeout: 15000 })
    .toEqual({ now: want, told: want });

test("the layout says ready of a pane only while its image is there to see", async ({ page }) => {
  await ready(page, { arrive: false });
  await page.evaluate(() => window.__s.begin());
  await surfacePage(page.context(), "2");
  await listen(page);
  const stack = (i, fn) => page.evaluate(`(async () => { const s = window.__s; const one = s.made.stack[${i}]; await (${fn})(s, one); })()`);
  await page.evaluate(() => window.__s.arrive([window.__s.made.stack[0].sop, window.__s.made.multiframe.sop]));
  await states(page, ["ready", "ready"]);
  await page.evaluate(() => window.__s.main.scroll(0));
  await states(page, ["waiting", "ready"]);
  await page.evaluate(() => window.__s.main.scroll(0, -1));
  await states(page, ["ready", "ready"]);
  await stack(0, "(s, one) => s.study.withdraw(one.sop)");
  await states(page, ["waiting", "ready"]);
  await stack(0, "(s, one) => s.arrive(one.sop)");
  await states(page, ["ready", "ready"]);
  await page.evaluate(() => {
    const { study, made } = window.__s;
    study.withdraw(made.multiframe.sop);
    study.fail(made.multiframe.sop, { message: "the archive refused it" });
  });
  await states(page, ["ready", "failed"]);
  await page.evaluate(() => window.__s.arrive(window.__s.made.multiframe.sop));
  await states(page, ["ready", "ready"]);
  await stack(0, "(s, one) => s.study.remove(one.sop)");
  await states(page, ["waiting", "ready"]);
  // Nothing is asked for again because of what the layout says.
  const asked = () => page.evaluate(() => [window.__s.study.demands.length, window.__s.told.length]);
  await page.waitForTimeout(500);
  const before = await asked();
  await page.waitForTimeout(500);
  expect(await asked()).toEqual(before);
});

test("the layout says ready of a plane and of tiles only while they are there to see", async ({ page }) => {
  await ready(page);
  const other = await both(page);
  await listen(page);
  const withdraw = (from, to) => page.evaluate(([a, b]) => window.__s.made.stack.slice(a, b).forEach((o) => window.__s.study.withdraw(o.sop)), [from, to]);
  const arrive = () => page.evaluate(() => window.__s.arrive(window.__s.made.stack.map((o) => o.sop)));
  const tiles = otherPane(other);
  const marks = async () => [await tiles.evaluate((el) => el.hasAttribute("data-picture")), await tiles.locator(".hud-orientation-top").isVisible()];
  await page.evaluate(() => {
    const { controllers } = window.DV.viewportGrid;
    controllers.find((c) => c.surfaceId !== "main").setTileGrid("2x2");
    return controllers[0].setMprView("axial");
  });
  await states(page, ["ready", "ready"]);
  expect(await marks()).toEqual([true, true]);
  // One tile of the page is empty.
  await withdraw(1, 2);
  await states(page, ["waiting", "waiting"]);
  expect(await marks()).toEqual([true, true]);
  await page.evaluate(() => window.__s.study.fail(window.__s.made.stack[1].sop, { message: "the archive refused it" }));
  await states(page, ["failed", "failed"]);
  await arrive();
  await states(page, ["ready", "ready"]);
  // All of them: nothing that is said of an image stays.
  await withdraw(0, 5);
  await states(page, ["waiting", "waiting"]);
  expect(await marks()).toEqual([false, false]);
  await arrive();
  await states(page, ["ready", "ready"]);
  expect(await marks()).toEqual([true, true]);
  await withdraw(0, 5);
  await states(page, ["waiting", "waiting"]);
  await page.evaluate(() => window.DV.viewportGrid.controllers.find((c) => c.surfaceId !== "main").setTileGrid("1x1"));
  await arrive();
  await near(page, 40);
  expect(await marks()).toEqual([true, true]);
});

test("the layout says which plane or volume a pane waits for, and its letters are of nothing else", async ({ page }) => {
  await ready(page);
  await page.evaluate(() => window.__s.begin());
  await near(page, 40, "main");
  await page.evaluate(() => {
    const s = window.__s;
    s.states = (layout) => layout.screens[0].panes.slice(0, 1).map((pane) => [pane.view, pane.state]);
    s.told = [];
    s.session.on("layout-changed", (layout) => s.told.push(s.states(layout)));
    s.view = (name) => void window.DV.viewportGrid.controllers[0].setMprView(name);
  });
  const letters = page.locator("#viewer .viewport-pane").first().locator(".hud-orientation-top");
  const building = page.locator("#viewer .viewport-pane").first().locator(".viewer-mpr-building");
  await expect(letters).toBeVisible();
  // An image of the volume that the pane doesn't show has gone: the pane's own is still there.
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
  for (const view of ["axial", "coronal", "3d", "sagittal"]) {
    await page.waitForTimeout(300); // nothing else is left to tell
    await page.evaluate((name) => window.__s.view(name), view);
    await states(page, [[view, "waiting"]]);
    await expect(letters).toBeHidden();
    await expect(building, view).toBeVisible();
  }
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
  await states(page, [["sagittal", "ready"]]);
  await expect(letters).toBeVisible();
  // The same where the pane went straight to 3D.
  await page.evaluate(() => {
    const s = window.__s;
    window.DV.viewportGrid.controllers[0].exitMpr();
    s.study.withdraw(s.made.stack[3].sop);
    s.view("3d");
  });
  await states(page, [["3d", "waiting"]]);
  await page.evaluate(() => window.__s.view("sagittal"));
  await states(page, [["sagittal", "waiting"]]);
  await page.evaluate(() => window.__s.arrive(window.__s.made.stack[3].sop));
  await states(page, [["sagittal", "ready"]]);
  await page.waitForTimeout(300);
  await states(page, [["sagittal", "ready"]]);
  // One that is there at once is told too, also when the reader turns it.
  await page.evaluate(() => window.__s.view("coronal"));
  await states(page, [["coronal", "ready"]]);
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].mprController.rotate(5, 0));
  await states(page, [["oblique", "ready"]]);
  // Back to the stack while a volume is awaited.
  await page.evaluate(() => window.__s.study.withdraw(window.__s.made.stack[3].sop));
  await states(page, [["oblique", "waiting"]]);
  await expect(letters).toBeHidden();
  await page.evaluate(() => window.DV.viewportGrid.controllers[0].exitMpr());
  await states(page, [["stack", "ready"]]);
  await expect(letters).toBeVisible();
});

// The open study's headers and summary with other details of the patient ("" for none); the host tells of both at once.
const correctOpen = (page, { name, id, born }) =>
  page.evaluate(([n, i, b]) => {
    const s = window.__s;
    const one = (vr, value) => (value ? { vr, Value: [value] } : { vr });
    const deliver = s.study.deliver;
    s.study.deliver = () => {};
    for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00100010": n ? { vr: "PN", Value: [{ Alphabetic: n }] } : { vr: "PN" }, "00100020": one("LO", i), "00100030": one("DA", b) });
    s.study.deliver = deliver;
    s.study.describe({ patientName: n, patientId: i, patientBirthDate: b });
  }, [name, id, born]);
async function priorOnTheOther(page, patient) {
  await ready(page);
  await addPrior(page, { patient });
  await page.evaluate(() => window.__s.priors[0].study.arriveTogether(window.__s.priors[0].made.objects.map((o) => o.sop)));
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  await near(page, 40);
  return other;
}

test("a prior says whose it is where the open study was corrected to say nothing of its patient", async ({ page }) => {
  const other = await priorOnTheOther(page, { name: "THIRD^ONE", id: "ZZ-2", birthDate: "19550505", sex: "O" });
  await correctOpen(page, { name: "", id: "", born: "" });
  await expect(other.locator("body")).toContainText("This study has no patient name or ID");
  await expect(otherPane(other).locator(".hud-patient")).toHaveText(/^THIRD\^ONE\s+ID: ZZ-2\s+DOB: \S*1955\S*\s+Not as in the open study: Patient ID, birth date, name$/);
  // The same in the list of studies, and in a pane of the viewer's own page.
  const own = /THIRD\^ONE\s+ID: ZZ-2[^]*Not as in the open study: Patient ID, birth date, name/;
  await expect(warning(page)).toHaveText("Patient details differ");
  await expect.poll(() => boxRows(page)).toEqual([["Patient ID", "Not given", "ZZ-2"], ["birth date", "Not given", expect.stringContaining("1955")], ["name", "Not given", "THIRD^ONE"]]);
  await page.evaluate(() => window.DV.viewportGrid.activateSeriesInPane(0, window.__s.priors[0].made.studyUid, 0));
  await expect(page.locator("#viewer .viewport-pane .hud-patient").first()).toHaveText(own);
});

for (const [what, fail] of [["not here", false], ["failed for good", true]]) test(`a prior says whose it is while the open study's headers are ${what} and nothing else says whose that is`, async ({ page }) => {
  await ready(page, { arrive: false });
  await addPrior(page, { patient: { name: "THIRD^ONE", id: "ZZ-2", birthDate: "19550505", sex: "O" } });
  await page.evaluate(async (isFailed) => {
    const { study, made, summary, priors } = window.__s;
    await priors[0].study.arriveTogether(priors[0].made.objects.map((o) => o.sop));
    study.list(made.objects, { header: false, listing: "complete", summary: { ...summary, patientName: undefined, patientId: undefined, patientBirthDate: undefined } });
    if (isFailed) for (const o of made.objects) study.fail(o.sop);
  }, fail);
  await page.evaluate(() => void window.__s.begin().catch(() => {}));
  const other = await surfacePage(page.context(), "2");
  const own = /^THIRD\^ONE\s+ID: ZZ-2\s+DOB: \S*1955\S*$/;
  await expect(warning(page)).toHaveText("Check patient details");
  await expect.poll(() => boxRows(page)).toEqual([["Patient ID", "Not known", "ZZ-2"], ["birth date", "Not known", expect.stringContaining("1955")], ["name", "Not known", "THIRD^ONE"]]);
  // The reader shows it on the other screen.
  await page.evaluate(async () => {
    const grid = window.DV.viewportGrid;
    const uid = window.__s.priors[0].made.studyUid;
    await grid.studyStore.getOrLoadStudy(uid);
    await grid.activateSeriesInPane(grid.controllers.findIndex((c) => c.surfaceId !== "main"), uid, 0);
  });
  const line = otherPane(other).locator(".hud-patient");
  await near(page, 40);
  await expect(line).toHaveText(own);
  // The words of a difference need a header of the open study.
  await correctOpen(page, { name: "", id: "", born: "" });
  await expect(line).toHaveText(/Not as in the open study: Patient ID, birth date, name$/);
  await expect(warning(page)).toHaveText("Patient details differ");
  await expect.poll(() => boxRows(page)).toEqual([["Patient ID", "Not given", "ZZ-2"], ["birth date", "Not given", expect.stringContaining("1955")], ["name", "Not given", "THIRD^ONE"]]);
});

test("a prior that only lacks what the open study says has a quieter line that says so, on every screen, once a header of it is here", async ({ page }) => {
  await ready(page);
  await addPrior(page, { patient: { name: "SYNTHETIC^ALPHA", id: "SYN-90", birthDate: "", sex: "O" }, list: false });
  await page.evaluate(() => {
    const { made, study, summary } = window.__s.priors[0];
    study.list(made.objects, { header: false, listing: "complete", summary: { ...summary, patientBirthDate: "" } });
  });
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  const line = otherPane(other).locator(".hud-patient");
  const inList = page.locator("#viewer .study-panel-patient:visible");
  await expect(page.locator("#viewer .study-panel")).toHaveCount(2);
  await page.waitForTimeout(500);
  await expect(line).toBeHidden();
  await expect(inList).toHaveCount(0);
  await expect(warning(page)).toHaveCount(0);
  const header = (born) =>
    page.evaluate((date) => {
      const { made, study } = window.__s.priors[0];
      const deliver = study.deliver;
      study.deliver = () => {};
      for (const o of made.objects) study.header(o.sop, { ...o.header, "00100030": date ? { vr: "DA", Value: [date] } : { vr: "DA" } });
      study.deliver = deliver;
      study.describe({ patientBirthDate: date });
    }, born);
  await header("");
  await page.evaluate(() => window.__s.priors[0].study.arriveTogether(window.__s.priors[0].made.objects.map((o) => o.sop)));
  await near(page, 40);
  const said = "Not said in this study: birth date";
  await expect(line).toHaveText(said);
  await expect(inList).toHaveText(said);
  await expect(warning(page)).toHaveCount(0);
  await page.evaluate(() => window.DV.viewportGrid.activateSeriesInPane(0, window.__s.priors[0].made.studyUid, 0));
  const here = page.locator("#viewer .viewport-pane .hud-patient").first();
  await expect(here).toHaveText(said);
  const colour = (where) => where.locator(".patient-unsaid").evaluate((el) => getComputedStyle(el).color);
  const amber = "rgb(255, 181, 71)";
  for (const where of [line, inList, here]) expect(await colour(where)).not.toBe(amber);
  // One that is another too: both, each in its own words and colour.
  await correctOpen(page, { name: "SYNTHETIC^ALPHA", id: "NEW-11", born: "19710203" });
  for (const where of [line, here]) {
    await expect(where).toHaveText(/^SYNTHETIC\^ALPHA\s+ID: SYN-90\s+Not as in the open study: Patient ID\s+Not said in this study: birth date$/);
    expect(await where.locator(".patient-differs").evaluate((el) => getComputedStyle(el).color)).toBe(amber);
    expect(await colour(where)).not.toBe(amber);
  }
  await expect(inList).toHaveCount(0);
  await expect(warning(page)).toHaveText("Patient details differ");
  expect(await warning(page).evaluate((el) => getComputedStyle(el).color)).toBe(amber);
  await expect.poll(() => boxRows(page)).toEqual([["Patient ID", "NEW-11", "SYN-90"], ["birth date", expect.stringContaining("1971"), "Not given"]]);
  await header("19710203");
  await expect(line).toHaveText(/Not as in the open study: Patient ID$/);
  // The open box follows.
  await expect(warning(page)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => boxRows(page)).toEqual([["Patient ID", "NEW-11", "SYN-90"]]);
});

// A touch screen has no tooltip: what a narrow pane says of the patient is there to read.
test("in a very narrow low pane what a prior lacks, and what differs, are said whole", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 520 });
  await ready(page);
  await addPrior(page, { patient: { name: "SYNTHETIC^ALPHA", id: "SYN-90", birthDate: "", sex: "O" }, list: false });
  await page.evaluate(async () => {
    const { made, study, summary } = window.__s.priors[0];
    study.list(made.objects, { header: true, listing: "complete", summary: { ...summary, patientBirthDate: "" } });
    study.arriveTogether(made.objects.map((o) => o.sop));
    await window.__s.begin();
    const grid = window.DV.viewportGrid;
    grid.setLayout("2x2", { autoFill: false });
    await grid.studyStore.getOrLoadStudy(made.studyUid);
    await Promise.all(grid.controllers.map((c, i) => (c.surfaceId === "main" ? grid.activateSeriesInPane(i, made.studyUid, 0) : null)));
  });
  const pane = page.locator("#viewer .viewport-pane").first();
  const read = (row) =>
    pane.locator(row).evaluate((el) => {
      const own = el.getBoundingClientRect();
      const area = el.closest(".viewport-pane").getBoundingClientRect();
      const inside = own.left >= area.left && own.right <= area.right + 1 && own.top >= area.top && own.bottom <= area.bottom + 1;
      return { text: el.textContent.trim(), cut: el.scrollWidth > el.clientWidth + 1, inside, size: [area.width < 180, area.height < 260] };
    });
  const said = { cut: false, inside: true, size: [true, true] };
  await expect.poll(() => read(".patient-unsaid")).toEqual({ text: "Not said in this study: birth date", ...said });
  await correctOpen(page, { name: "SYNTHETIC^ALPHA", id: "NEW-11", born: "19710203" });
  await expect.poll(() => read(".patient-differs")).toEqual({ text: "Not as in the open study: Patient ID", ...said });
  expect(await read(".patient-unsaid")).toEqual({ text: "Not said in this study: birth date", ...said });
});

test("a prior whose name is the open study's says its Patient ID where the open study has none, and that it has none itself", async ({ page }) => {
  const other = await priorOnTheOther(page);
  const line = otherPane(other).locator(".hud-patient");
  await expect(line).toBeHidden();
  const said = await page.evaluate(() => window.__s.priors[0].summary);
  await correctOpen(page, { name: said.patientName, id: "", born: said.patientBirthDate });
  await expect(line).toHaveText(new RegExp(`ID: ${said.patientId}\\s+DOB: \\S+\\s+Not as in the open study: Patient ID$`));
  // The other way round: never the open study's own.
  await correctOpen(page, { name: "OTHER^BETA", id: "NEW-11", born: "19710203" });
  await page.evaluate(() => {
    const { priors } = window.__s;
    const { study, made } = priors[0];
    const deliver = study.deliver;
    study.deliver = () => {};
    for (const o of made.objects) study.header(o.sop, { ...o.header, "00100020": { vr: "LO" } });
    study.deliver = deliver;
    study.describe({ patientId: "" });
  });
  await expect(line).toHaveText(/Not as in the open study: birth date, name\s+Not said in this study: Patient ID$/);
  await expect(line).not.toContainText("NEW-11");
  await expect(line).not.toContainText("ID:");
});

test("a prior that the host refuses once the open study was corrected to be older: its pane says so", async ({ page, consoleErrors }) => {
  consoleErrors.allow(/never/);
  await ready(page);
  await addPrior(page);
  await addPrior(page, { n: 3, date: "20230105" });
  await page.evaluate(() => {
    const s = window.__s;
    s.unhandled = [];
    window.addEventListener("unhandledrejection", (event) => s.unhandled.push(String(event.reason)));
    s.refuse = null;
    s.priors[0].study.before = (call) =>
      call === "open" ? new Promise((resolve, reject) => (s.refuse = () => reject(Object.assign(new Error("not for you"), { code: "DV_ACCESS_DENIED" })))) : undefined;
  });
  await page.evaluate(() => window.__s.begin());
  const other = await surfacePage(page.context(), "2");
  await compare(page);
  await expect.poll(() => page.evaluate(() => !!window.__s.refuse)).toBe(true);
  await page.evaluate(() => {
    const s = window.__s;
    const deliver = s.study.deliver;
    s.study.deliver = () => {};
    for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, "00080020": { vr: "DA", Value: ["20200101"] } });
    s.study.deliver = deliver;
    s.study.describe({ studyDate: "20200101" });
  });
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[0].studyEntry.metadata.StudyDate)).toBe("20200101");
  await page.evaluate(() => window.__s.refuse());
  await expect(otherPane(other)).toContainText(/The prior study of 2024\S* can't be shown: not for you/);
  expect(await page.evaluate(() => window.__s.unhandled)).toEqual([]);
});

for (const [what, change, isGiven] of [
  ["replaced", "(s, one) => s.study.replace(s.synthetic.syntheticImage({ study: one.study, series: one.series, sop: one.sop, number: 1, levels: [180] }))", false],
  ["withdrawn", "(s, one) => s.study.withdraw(one.sop)", false],
  ["of a patient whose ID is corrected", "(s) => { for (const o of s.made.objects) s.study.header(o.sop, { ...o.header, '00100020': { vr: 'LO', Value: ['NEW-11'] } }); s.study.describe({ patientId: 'NEW-11' }); }", false],
  ["left alone while another one is withdrawn", "(s) => s.study.withdraw(s.made.stack[3].sop)", true],
]) {
  test(`a picture for an extension of an image that is ${what} while it is made: ${isGiven ? "given" : "none"}`, async ({ page }) => {
    await ready(page);
    await page.evaluate(async () => {
      const s = window.__s;
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (done, ...rest) {
        toBlob.call(this, (blob) => (s.encoded ? s.encoded(() => done(blob)) : done(blob)), ...rest);
      };
      await s.begin({ extensions: [{ id: "view", activate: ({ session }) => void (s.view = session.view) }] });
    });
    await surfacePage(page.context(), "2");
    await near(page, 40, "main");
    expect(await page.evaluate(async () => (await window.__s.view.capture(0)).type)).toBe("image/png");
    const got = await page.evaluate(`(async () => {
      const s = window.__s;
      const told = new Promise((resolve) => window.DV.studyViews.register({ name: "this test", shows: ["nothing"], reread: (change) => change.metadata && resolve() }));
      const encoded = new Promise((resolve) => (s.encoded = resolve));
      const asked = s.view.capture(0);
      const hand = await encoded;
      (${change})(s, s.made.stack[0]);
      await told;
      hand();
      return (await asked) ? "a picture" : null;
    })()`);
    expect(got).toBe(isGiven ? "a picture" : null);
  });
}

test("a study that is taken back is out of sight on every screen before any code of the host runs", async ({ page }) => {
  await ready(page);
  const other = await both(page);
  expect(await shownIn(other)).toMatchObject({ covered: false, image: true });
  const seen = await page.evaluate(() => {
    const s = window.__s;
    const look = () => [s.main.level(0), s.other.level(0), /ALPHA|SYN-90|SYNTHETIC/.test(s.text())];
    const before = look();
    return new Promise((resolve) => {
      s.onUnmount = () => resolve({ before, then: look() });
      s.study.revoke("access");
    });
  });
  expect(seen).toEqual({ before: [expect.any(Number), expect.any(Number), true], then: [null, null, false] });
});

// The four ways to a study that is taken back, with its documents in a window of their own.
const takenBack = {
  "the storage's event": () => window.__s.study.revoke("access"),
  "the answer of changes()": () => {
    const { study } = window.__s;
    study.deliver = () => {};
    study.before = async (call) => {
      if (call === "changes") throw Object.assign(new Error("not yours"), { code: "DV_ACCESS_DENIED" });
    };
    document.dispatchEvent(new Event("visibilitychange"));
  },
  "a prior, whose documents they are": () => window.__s.priors[0].study.revoke("access"),
  "while it is asked whether to close": () => window.__s.study.revoke("storage-cleared"),
};
for (const [way, revoke] of Object.entries(takenBack)) test(`the documents window shows nothing any more before any code of the host runs: ${way}`, async ({ page }) => {
  await ready(page);
  const isPrior = /prior/.test(way);
  if (isPrior) await addPrior(page, { patient: { name: "THIRD^ONE", id: "ZZ-2", birthDate: "19550505", sex: "O" } });
  await page.evaluate(async (withPrior) => {
    const s = window.__s;
    if (withPrior) await s.priors[0].study.arriveTogether(s.priors[0].made.objects.map((o) => o.sop));
    await s.begin();
    const { open } = window;
    window.open = (...args) => (s.documents = open.apply(window, args));
  }, isPrior);
  await surfacePage(page.context(), "2");
  await near(page, 40, "main");
  if (isPrior) {
    await page.evaluate(async () => {
      const grid = window.DV.viewportGrid;
      const uid = window.__s.priors[0].made.studyUid;
      await grid.activateSeriesInPane(0, uid, 0);
    });
    await expect(page.locator("#viewer .viewport-pane .hud-patient").first()).toContainText("THIRD^ONE");
  }
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#viewer #btn-documents").click()]);
  await expect(popup.locator("img").first()).toBeAttached();
  await page.evaluate(() => {
    const s = window.__s;
    const { documents } = s;
    s.look = () => {
      const { title, body } = documents.document;
      return { said: /ALPHA|THIRD|SYN|ZZ-2|19[56]\d/.test(`${title} ${body.textContent}`), images: body.querySelectorAll("img, canvas").length };
    };
    s.before = s.look();
    s.onUnmount = () => (s.then = s.look());
  });
  expect(await page.evaluate(() => window.__s.before)).toEqual({ said: true, images: expect.any(Number) });
  if (/asked/.test(way)) {
    await page.evaluate(() => void window.__s.session.close());
    await expect(page.locator("#viewer #extension-ask")).toContainText("The notes aren't saved.");
  }
  const gone = popup.waitForEvent("close");
  await page.evaluate(revoke);
  await expect.poll(() => page.evaluate(() => window.__s.then)).toEqual({ said: false, images: 0 });
  await gone;
});
