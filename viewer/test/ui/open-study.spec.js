const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

// session.openStudy(uid) (docs/viewer.md "The next study"): the session goes on with another study of the host's storage.
// What can be seen is noted frame by frame in every window, text and pixels: the patients (and the image of which of them)
// are never two at once.

// Every window, from its first page on: who can be read in it, and whose image is in its panes (the grey level: patient A
// below 100, B from 110 to 170, C above 180).
async function watch(context) {
  const seen = [];
  await context.exposeBinding("__saw", (source, entry) => {
    seen.push(entry);
  });
  await context.addInitScript(() => {
    let last = "";
    const name = () => (window.name || "host").replace("screen-", "");
    const text = (el) => {
      const shadows = [...el.querySelectorAll(".dv-panel-body")].map((b) => (b.shadowRoot && b.getClientRects().length ? b.shadowRoot.textContent : ""));
      return [el.innerText, ...shadows, document.title].join(" ");
    };
    const look = () => {
      const said = document.body ? text(document.body) : "";
      const who = new Set([...said.matchAll(/ALPHA|BRAVO|CHARLIE/g)].map((m) => m[0][0]));
      const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
      for (const el of document.querySelectorAll(".viewer-gpu-canvas, .viewer-image")) {
        const width = el.naturalWidth || el.width;
        const style = getComputedStyle(el);
        if (!el.getClientRects().length || !width || style.visibility === "hidden" || style.opacity === "0") continue;
        context.drawImage(el, width / 2, (el.naturalHeight || el.height) / 2, 1, 1, 0, 0, 1, 1);
        const [level, , , alpha] = context.getImageData(0, 0, 1, 1).data;
        if (alpha && level > 20) who.add(level < 100 ? "A" : level < 175 ? "B" : "C");
      }
      return [...who].sort().join("");
    };
    const tell = (who) => {
      if (who === last || !window.__saw) return;
      last = who;
      window.__saw({ t: performance.timeOrigin + performance.now(), window: name(), who });
    };
    const frame = () => {
      tell(look());
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.addEventListener("pagehide", () => tell(""));
  });
  // What was on the screens, all windows together, in order: "A", "", "B"; "AB" must not be there.
  return () => {
    const now = {};
    const out = [];
    for (const { window: w, who } of seen.slice().sort((a, b) => a.t - b.t)) {
      now[w] = who;
      const all = [...new Set(Object.values(now).join(""))].sort().join("");
      if (out.at(-1) !== all) out.push(all);
    }
    return out.filter(Boolean);
  };
}

// __s beside storage-page.js's: .uids {A, B, C}, .next(who, options) -> what openStudy says, as text, .who(uid).
async function ready(page, { station = false, options = {} } = {}) {
  await storagePage(page, { list: false });
  if (station) await addStation(page, { screens: ["2"] });
  await page.evaluate(async ([root, hasStation, given]) => {
    const s = window.__s;
    const { syntheticImage, summaryOf, uid } = await import(`${root}/src/testing/synthetic.js`);
    const people = { A: ["ALPHA", 40], B: ["BRAVO", 120], C: ["CHARLIE", 190] };
    s.uids = {};
    s.objects = {};
    s.add = async (key, n, letter = key) => {
      const [name, level] = people[letter];
      const patient = { name: `SYNTHETIC^${name}`, id: `SYN-${letter}`, birthDate: "19600101", sex: "O" };
      const image = (series, i) => syntheticImage({ study: uid(n), series: uid(n, series), sop: uid(n, series, i), number: i, seriesNumber: series, levels: [level + 4 * i + 10 * series], patient, description: `STUDY ${key}` });
      const objects = [1, 2, 3].flatMap((series) => [1, 2, 3].map((i) => image(series, i)));
      const study = s.storage.study(uid(n));
      study.list(objects, { listing: "complete", summary: summaryOf(uid(n), objects, patient) });
      for (const object of objects) await study.arrive(object.sop);
      s.uids[key] = uid(n);
      s.objects[key] = objects;
      return study;
    };
    for (const [i, key] of Object.keys(people).entries()) await s.add(key, 101 + i);
    s.of = (key) => s.storage.study(s.uids[key]);
    s.told = [];
    s.start = async (more = {}) => {
      const { mount } = await import(`${root}/src/index.js`);
      s.session = await mount(document.getElementById("viewer"), {
        storage: s.storage, studyUid: s.uids.A, ...(hasStation ? { station: window.__station.host } : {}), ...more,
      });
      s.closed = null;
      s.session.on("closed", (event) => (s.closed = event));
      for (const name of ["study-opening", "study-laid-out", "first-image", "layout-ready"]) {
        s.session.on(name, ({ study }) => s.told.push(`${name} ${Object.keys(s.uids).find((k) => s.uids[k] === study)}`));
      }
      await s.session.opened;
    };
    s.next = (key, opts) => s.session.openStudy(s.uids[key] || key, opts).then(String, (error) => `${error.name} ${error.code || ""}`.trim());
    // Where anything of that study or its patient still is in the viewer's element, its scripts or its windows.
    s.left = (key) => {
      const name = (people[key] || people.A)[0]; // the studies that a test adds are of A, but for those of `add`
      const html = [document, ...Object.values((window.__station || { windows: {} }).windows).filter((w) => !w.closed).map((w) => w.document)].map((d) => d.documentElement.innerHTML).join("\n");
      const { DV, DVStudySave } = globalThis;
      return {
        html: html.includes(name) || html.includes(`${s.uids[key]}.`) || html.includes(`"${s.uids[key]}"`),
        handles: [...s.storage.opened].filter((h) => h.studyUid === s.uids[key]).length,
        entries: DV.studyStore ? DV.studyStore.entries.has(s.uids[key]) : false,
        caches: JSON.stringify([...(DV.opfsCache.memory || new Map()).keys()].slice(0, 5)).includes(s.uids[key]),
        saving: !!DVStudySave && DV.getStudyUid() === s.uids[key],
      };
    };
    if (!given.later) await s.start(given);
  }, [process.env.DV_UITEST_BASE, station, options]);
}

const NOTHING = { html: false, handles: 0, entries: false, caches: false, saving: false };
const shows = (page, who, timeout = 15000) => expect.poll(() => page.evaluate(() => {
  const level = window.__s.level(0);
  const name = (window.__s.patient().match(/ALPHA|BRAVO|CHARLIE/) || [""])[0][0] || "";
  return `${name} ${level === null ? "" : level < 100 ? "A" : level < 175 ? "B" : "C"}`;
}), { timeout }).toBe(`${who} ${who}`);
const next = (page, key, options) => page.evaluate(([k, o]) => window.__s.next(k, o), [key, options]);
// The next ones, started one after the other without waiting -> what each says, settled.
const nextAll = (page, keys) => page.evaluate((all) => Promise.all(all.map((k) => window.__s.next(k))), keys);
const inWindow = (other) => other.evaluate(() => {
  const content = document.querySelector(".surface-content");
  return content && content.getClientRects().length ? (document.body.innerText.match(/ALPHA|BRAVO|CHARLIE/) || [""])[0] : "";
});

test("the next study in the same session, with a second window: nothing of the first is left anywhere", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await shows(page, "A");
  await expect.poll(() => page.evaluate(() => window.__s.told.length)).toBe(4);
  await page.evaluate(() => {
    window.__first = { window: window.__station.windows["2"], session: window.__s.session, focused: window.__station.focused };
    window.__first.window.__mark = 1; // a window that is loaded again loses it
    window.__station.host.openSurface = () => {
      throw new Error("asked for a window");
    };
  });
  expect(await next(page, "B")).toBe("true");
  expect(await page.evaluate(() => window.__s.left("A"))).toEqual(NOTHING);
  await shows(page, "B");
  await expect.poll(() => inWindow(other)).toBe("BRAVO");
  await expect.poll(() => page.evaluate(() => window.__s.told.length)).toBe(8);
  expect(await page.evaluate(() => {
    const { session } = window.__s;
    return [session === window.__first.session, window.__first.window.__mark, window.__station.focused - window.__first.focused, session.windows.list(), window.__s.closed];
  })).toEqual([true, 1, 0, [{ screenId: "2", state: "open" }], null]);
  expect(await page.evaluate(() => window.__s.told)).toEqual(["study-opening A", "study-laid-out A", "first-image A", "layout-ready A", "study-opening B", "study-laid-out B", "first-image B", "layout-ready B"]);
  expect(await next(page, "C")).toBe("true");
  await shows(page, "C");
  await expect.poll(() => inWindow(other)).toBe("CHARLIE");
  expect(seen()).toEqual(["A", "B", "C"]);
  await page.evaluate(() => window.__s.session.close());
  expect(await page.evaluate(() => [window.__s.storage.opened.size, document.getElementById("viewer").children.length])).toEqual([0, 0]);
});

// The second window is as slow to show what is drawn in it as `ms` says; null: it never does.
const slowWindow = (other, ms) => other.evaluate((wait) => {
  const raf = window.requestAnimationFrame.bind(window);
  // The recorder's own frames go on.
  window.requestAnimationFrame = (fn) => (String(fn).includes("look()") ? raf(fn) : wait === null ? 0 : setTimeout(() => raf(fn), wait / 2));
}, ms);

for (const [what, ms] of [["that is slow to go blank", 700], ["that never says it is blank", null]]) {
  test(`a window ${what}: nothing of the next study is drawn before it is out of the way`, async ({ page, context }) => {
    const seen = await watch(context);
    await ready(page, { station: true });
    const other = await surfacePage(context, "2");
    await expect.poll(() => inWindow(other)).toBe("ALPHA");
    await shows(page, "A");
    await slowWindow(other, ms);
    const took = page.evaluate(async () => {
      const from = performance.now();
      const drawn = new Promise((resolve) => {
        const look = () => (document.getElementById("viewer").innerText.includes("BRAVO") ? resolve(performance.now() - from) : requestAnimationFrame(look));
        look();
      });
      const said = await window.__s.next("B");
      return { said, after: await drawn };
    });
    if (ms === null) {
      await expect.poll(() => other.isClosed()).toBe(true);
      const { said, after } = await took;
      expect(said).toBe("true");
      expect(after).toBeGreaterThan(900);
      expect(after).toBeLessThan(3000);
      await expect(page.locator("#viewer .surface-bar")).toContainText('Screen 2 was closed');
    } else {
      const { said, after } = await took;
      expect(said).toBe("true");
      expect(after).toBeGreaterThan(ms - 50);
      await expect.poll(() => inWindow(other)).toBe("BRAVO");
    }
    await shows(page, "B");
    expect(seen()).toEqual(["A", "B"]);
  });
}

test("a window that is slow to go blank, and another call meanwhile: the last study waits for it too", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await shows(page, "A");
  await slowWindow(other, 900);
  const after = await page.evaluate(async () => {
    const from = performance.now();
    window.__s.next("B");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const said = window.__s.next("C");
    await new Promise((resolve) => {
      const look = () => (document.getElementById("viewer").innerText.includes("CHARLIE") ? resolve() : requestAnimationFrame(look));
      look();
    });
    const drawn = performance.now() - from;
    return [await said, drawn];
  });
  expect(after[0]).toBe("true");
  expect(after[1]).toBeGreaterThan(850);
  await expect.poll(() => inWindow(other)).toBe("CHARLIE");
  expect(seen()).toEqual(["A", "C"]);
});

test("a host that doesn't name its screens for the next study: the window is blank, and is used when the answer comes", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await page.evaluate(() => {
    const { host } = window.__station;
    const { screens } = host;
    host.screens = () => new Promise((resolve) => (window.__answer = async () => resolve(await screens())));
  });
  expect(await next(page, "B")).toBe("true");
  await shows(page, "B");
  expect(await inWindow(other)).toBe("");
  expect(await page.evaluate(() => window.__s.session.windows.list())).toEqual([{ screenId: "2", state: "blank" }]);
  await page.evaluate(() => window.__answer());
  await expect.poll(() => inWindow(other)).toBe("BRAVO");
  // And one that is asked again before it has answered: the window goes on to the study after.
  expect(await next(page, "C")).toBe("true");
  expect(await next(page, "A")).toBe("true");
  await page.evaluate(() => window.__answer());
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  expect(seen()).toEqual(["A", "B", "C", "A"]);
});

test("a window that the reader closed stays closed, with the bar; its button opens it with the study there is now", async ({ page, context }) => {
  await ready(page, { station: true });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await other.close();
  await expect(page.locator("#viewer .surface-bar")).toContainText("Screen 2 was closed");
  expect(await next(page, "B")).toBe("true");
  await shows(page, "B");
  await expect(page.locator("#viewer .surface-bar")).toContainText("Screen 2 was closed");
  expect(context.pages()).toHaveLength(1);
  await page.locator("#viewer .surface-bar-open").click();
  await expect.poll(async () => inWindow(await surfacePage(context, "2"))).toBe("BRAVO");
});

test("one call after the other: the last one wins, and nothing of the others is ever drawn", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  await shows(page, "A");
  expect(await nextAll(page, ["B", "C"])).toEqual(["AbortError", "true"]);
  await shows(page, "C");
  // While the first is on its way: its storage, its headers or its files take long.
  for (const call of ["open", "snapshot", "headers", "readable"]) {
    const said = await page.evaluate(async (held) => {
      const s = window.__s;
      let let_;
      const gate = new Promise((resolve) => (let_ = resolve));
      s.of("B").before = async (name) => name === held && (await gate);
      const first = s.next("B");
      await new Promise((resolve) => setTimeout(resolve, 400));
      const second = s.next("A");
      const firstSays = await first;
      const secondSays = await second;
      let_();
      await new Promise((resolve) => setTimeout(resolve, 400));
      s.of("B").before = async () => {};
      const left = s.left("B");
      await s.next("C");
      return [firstSays, secondSays, left];
    }, call);
    expect(said, call).toEqual([call === "readable" ? "true" : "AbortError", "true", NOTHING]);
  }
  await shows(page, "C");
  // Back to the one that is being left: the question that would leave it is of no interest any more.
  expect(await nextAll(page, ["B", "C"])).toEqual(["AbortError", "true"]);
  expect(await page.evaluate(() => [...window.__s.storage.opened].map((h) => h.studyUid))).toEqual([await page.evaluate(() => window.__s.uids.C)]);
  expect(seen().join(" ")).not.toMatch(/[ABC]{2}/);
});

test("the same study again: nothing changes", async ({ page }) => {
  await ready(page);
  await shows(page, "A");
  await page.evaluate(() => {
    window.__s.measure([0.3, 0.3], [0.6, 0.6]);
    window.__changes = 0;
    window.__pane = window.__s.pane(0);
    new MutationObserver((records) => (window.__changes += records.filter((r) => r.type === "childList").length)).observe(document.getElementById("viewer").firstElementChild, { childList: true });
  });
  const opened = await page.evaluate(() => window.__s.of("A").calls.open);
  expect(await next(page, "A")).toBe("true");
  expect(await page.evaluate(() => [window.__changes, window.__pane === window.__s.pane(0), window.__s.measurements(0).length, window.__s.of("A").calls.open])).toEqual([0, true, 1, opened]);
  // While it is being opened: the same opening.
  expect(await nextAll(page, ["B", "B"])).toEqual(["AbortError", "true"]);
  expect(await page.evaluate(() => window.__s.of("B").calls.open)).toBe(1);
  expect(await page.evaluate(async () => {
    const s = window.__s;
    const first = s.next("C");
    await new Promise((resolve) => setTimeout(resolve, 20));
    return [await s.next("C"), await first, s.of("C").calls.open];
  })).toEqual(["true", "true", 1]);
});

test("a study that is refused, missing or fails: the page says so, shows nothing of the one before, and the next one opens", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  await shows(page, "A");
  const other = await surfacePage(context, "2");
  for (const [code, message] of [["DV_ACCESS_DENIED", "not yours to see"], ["DV_STUDY_NOT_FOUND", "no such study"], ["DV_STORAGE_FAILED", "the disk is gone"]]) {
    const said = await page.evaluate(async ([c, m]) => {
      const s = window.__s;
      s.of("C").before = async (call) => {
        if (call === "open") throw Object.assign(new Error(m), { code: c });
      };
      return s.next("C");
    }, [code, message]);
    expect(said).toBe(`Error ${code}`);
    await expect(page.locator("#viewer #local-start-message")).toContainText(message);
    expect(await page.evaluate(() => [window.__s.left("A"), window.__s.left("C"), document.getElementById("viewer").innerText.includes("SYN-"), window.__s.closed])).toEqual([NOTHING, NOTHING, false, null]);
    expect(await inWindow(other)).toBe("");
    expect(await page.evaluate(() => window.__s.session.windows.list())).toEqual([{ screenId: "2", state: "blank" }]);
    // The same one again is asked for again; then another one.
    expect(await next(page, "C")).toBe(`Error ${code}`);
    expect(await next(page, "B")).toBe("true");
    await shows(page, "B");
    await expect.poll(() => inWindow(other)).toBe("BRAVO");
  }
  await page.evaluate(() => (window.__s.of("C").before = async () => {}));
  expect(await next(page, "C")).toBe("true");
  await shows(page, "C");
  expect(seen().join(" ")).not.toMatch(/[ABC]{2}/);
});

test("Try again on a study that openStudy couldn't open: nothing of it is drawn before the window of the one before is blank", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { station: true });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await shows(page, "A");
  // A window that is slow to go blank, of a host that hasn't named its screens for the next study yet.
  await page.evaluate(() => {
    const { host } = window.__station;
    const { screens } = host;
    host.screens = () => new Promise((resolve) => (window.__answer = async () => resolve(await screens())));
  });
  await slowWindow(other, 900);
  // The reader presses Try again as soon as it is there: before the window has had time to go blank.
  const { said, message, after, opened } = await page.evaluate(async () => {
    const s = window.__s;
    s.of("C").before = async (call) => {
      if (call === "open") throw Object.assign(new Error("the disk is busy"), { code: "DV_STORAGE_FAILED" });
    };
    const asked = performance.now();
    const said = await s.next("C");
    const message = document.querySelector("#viewer #local-start-message").innerText;
    s.of("C").before = async () => {};
    const again = document.querySelector("#viewer #local-start-again");
    await new Promise((resolve) => {
      const look = () => (again.getClientRects().length ? resolve() : requestAnimationFrame(look));
      look();
    });
    again.click();
    await new Promise((resolve) => {
      const look = () => (document.getElementById("viewer").innerText.includes("CHARLIE") ? resolve() : requestAnimationFrame(look));
      look();
    });
    return { said, message, after: performance.now() - asked, opened: await s.session.opened };
  });
  expect(said).toBe("Error DV_STORAGE_FAILED");
  expect(message).toContain("the disk is busy");
  expect(opened).toEqual({ studyUid: await page.evaluate(() => window.__s.uids.C) });
  // Nothing of C anywhere while the window still shows A; then the window shows C (it was blank in time, not closed).
  expect(seen()).toEqual(["A", "C"]);
  expect(after).toBeGreaterThan(850);
  await shows(page, "C");
  expect(await page.evaluate(() => window.__s.session.windows.list())).toEqual([{ screenId: "2", state: "blank" }]);
  await page.evaluate(() => window.__answer());
  await expect.poll(() => inWindow(other)).toBe("CHARLIE");
  expect(seen()).toEqual(["A", "C"]);
  expect(await page.evaluate(() => [window.__s.left("A"), window.__s.closed])).toEqual([NOTHING, null]);
});

test("what the storage says of the study that was left changes nothing; taken back, the new one ends the session", async ({ page }) => {
  await ready(page);
  const said = await page.evaluate(async () => {
    const s = window.__s;
    const { open } = s.storage;
    const heard = [];
    s.storage.open = async (uid, ...rest) => {
      const handle = await open.call(s.storage, uid, ...rest);
      const { subscribe } = handle;
      handle.subscribe = (fn) => {
        heard.push(fn);
        return subscribe.call(handle, fn);
      };
      return handle;
    };
    await s.next("B");
    await s.next("C");
    heard[0]({ type: "revoked", reason: "access" }); // of B, by a host that doesn't end what it was asked to end
    heard[0]({ type: "changed", revision: 99 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const before = [s.closed, s.patient()];
    heard[1]({ type: "revoked", reason: "access" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    return [...before, s.closed, document.getElementById("viewer").children.length, await s.next("A")];
  });
  expect(said[0]).toBe(null);
  expect(said[1]).toContain("CHARLIE");
  expect(said.slice(2)).toEqual([{ reason: "access" }, 0, "AbortError"]);
});

// A sink that keeps drafts, and stores when the test says so: __s.drafts by study, __s.stored [{ study, sop }].
const withSink = (page) => page.evaluate(() => {
  const s = window.__s;
  s.drafts = {};
  s.stored = [];
  s.sink = {
    kind: "server",
    capabilities: new Set(["gsps", "kos", "sr"]),
    store: async (objects) => {
      if (s.holdStore) await s.holdStore;
      for (const o of objects) s.stored.push(o.studyInstanceUid || o.studyInstanceUID || (o.dataset && o.dataset["0020000D"] && o.dataset["0020000D"].Value[0]) || JSON.stringify(Object.keys(o)));
      return { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
    },
    saveDraft: async (uid, draft) => {
      s.drafts[uid] = draft && JSON.parse(JSON.stringify(draft));
    },
    loadDraft: async (uid) => s.drafts[uid] || null,
  };
  s.identity = { current: () => ({ name: "A Reader" }) };
});
const question = (page) => page.locator("#viewer #extension-ask");
const drafted = (page, key) => page.evaluate((k) => JSON.stringify(window.__s.drafts[window.__s.uids[k]] || null).includes("length"), key);

test("unsaved work that a draft keeps: nobody is asked, and it is the draft of the study that was left", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => window.__s.start({ sink: window.__s.sink, stores: { identity: window.__s.identity } }));
  await shows(page, "A");
  // At once, in the moment after the change: its draft isn't written yet.
  expect(await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    return s.next("B");
  })).toBe("true");
  await expect(question(page)).toBeHidden();
  await shows(page, "B");
  expect(await page.evaluate(() => [window.__s.measurements(0).length, globalThis.DVMeasurementSave.studyRecords().length])).toEqual([0, 0]);
  await page.keyboard.press("Control+z");
  expect(await page.evaluate(() => globalThis.DVMeasurementSave.studyRecords().length)).toBe(0);
  expect(await drafted(page, "A")).toBe(true);
  expect(await drafted(page, "B")).toBe(false);

  expect(await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.measure([0.3, 0.6], [0.6, 0.3]);
    return s.next("A");
  })).toBe("true");
  await shows(page, "A");
  await expect.poll(() => page.evaluate(() => globalThis.DVMeasurementSave.studyRecords().length)).toBe(1);
  expect(await drafted(page, "B")).toBe(true);
  expect(await next(page, "B")).toBe("true");
  await expect.poll(() => page.evaluate(() => globalThis.DVMeasurementSave.studyRecords().length)).toBe(2);
  // Closing likewise: the draft is written, and the viewer goes.
  await page.evaluate(() => window.__s.measure([0.2, 0.2], [0.4, 0.4]));
  expect(await page.evaluate(() => window.__s.session.close())).toBe(true);
  await expect(question(page)).toHaveCount(0);
  const records = () => {
    const draft = window.__s.drafts[window.__s.uids.B];
    return Object.values(draft.users).flatMap((u) => (u.parts.measurements ? u.parts.measurements.records : [])).length;
  };
  expect(await page.evaluate(records)).toBe(3);
});

test("unsaved work that no draft can keep: the reader is asked; staying keeps the study, the last call wins", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => {
    const s = window.__s;
    delete s.sink.saveDraft;
    delete s.sink.loadDraft;
    return s.start({ sink: s.sink, stores: { identity: s.identity } });
  });
  await shows(page, "A");
  await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.asked = s.next("B");
  });
  await expect(question(page)).toContainText("Leave this study?");
  await expect(question(page)).toContainText("Leaving loses it: no draft can be kept.");
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe("false");
  await shows(page, "A");
  expect(await page.evaluate(() => window.__s.measurements(0).length)).toBe(1);

  // Overtaken while the question was up: "Stay" answers the last call; the first one is aborted all the same.
  await page.evaluate(() => {
    window.__s.first = window.__s.next("B");
  });
  await expect(question(page)).toBeVisible();
  await page.evaluate(() => {
    window.__s.asked = Promise.all([window.__s.first, window.__s.next("C")]);
  });
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await page.evaluate(() => window.__s.asked)).toEqual(["AbortError", "false"]);
  await shows(page, "A");

  // Two calls, one question: the last one is what the answer is about.
  await page.evaluate(() => {
    const s = window.__s;
    s.asked = Promise.all([s.next("B"), s.next("C")]);
  });
  await expect(question(page)).toBeVisible();
  await page.locator("#viewer #extension-ask-go").click();
  expect(await page.evaluate(() => window.__s.asked)).toEqual(["AbortError", "true"]);
  await shows(page, "C");
  expect(await page.evaluate(() => [window.__s.measurements(0).length, globalThis.DVMeasurementSave.studyRecords().length])).toEqual([0, 0]);

  // Asked to leave, and then not to: the question goes.
  await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.asked = s.next("B");
  });
  await expect(question(page)).toBeVisible();
  expect(await next(page, "C")).toBe("true");
  await expect(question(page)).toBeHidden();
  expect(await page.evaluate(() => window.__s.asked)).toBe("AbortError");
  await shows(page, "C");

  // Closing asks by the same rule.
  await page.evaluate(() => {
    window.__s.asked = window.__s.session.close();
  });
  await expect(question(page)).toContainText("Close the viewer?");
  await expect(question(page)).toContainText("Leaving loses it: no draft can be kept.");
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe(false);
  await shows(page, "C");
  expect(await page.evaluate(() => window.__s.session.close({ ask: false }))).toBe(true);
});

// Left in the same turn as the change, before the draft was first written: the draft is written then, and waited for.
for (const store of ["rejects", "never answers"]) {
  test(`a draft store that ${store} as the study is left: the reader is asked, by openStudy and by close()`, async ({ page }) => {
    test.setTimeout(60000);
    await ready(page, { options: { later: true } });
    await withSink(page);
    await page.evaluate((how) => {
      const s = window.__s;
      const full = () => Object.assign(new Error("browser storage is full"), { code: "DV_DRAFT_QUOTA" });
      s.sink.saveDraft = how === "rejects" ? async () => Promise.reject(full()) : () => new Promise(() => {});
      return s.start({ sink: s.sink, stores: { identity: s.identity } });
    }, store);
    await shows(page, "A");
    await page.evaluate(() => {
      const s = window.__s;
      s.measure([0.3, 0.3], [0.6, 0.6]);
      s.asked = s.next("B");
    });
    await expect(question(page)).toContainText("Leave this study?", { timeout: 10000 });
    const said = store === "rejects" ? "Leaving loses it: no draft can be kept." : "The draft store hasn't answered";
    await expect(question(page)).toContainText(said);
    await page.locator("#viewer #extension-ask-stay").click();
    expect(await page.evaluate(() => window.__s.asked)).toBe("false");
    await shows(page, "A");
    await page.evaluate(() => {
      const s = window.__s;
      s.measure([0.2, 0.6], [0.4, 0.8]);
      s.asked = s.session.close();
    });
    await expect(question(page)).toContainText("Close the viewer?", { timeout: 10000 });
    await page.locator("#viewer #extension-ask-stay").click();
    expect(await page.evaluate(() => window.__s.asked)).toBe(false);
    expect(await page.evaluate(() => window.__s.measurements(0).length)).toBe(2);
    expect(await page.evaluate(() => window.__s.session.close({ ask: false }))).toBe(true);
  });
}

// A draft store whose writes answer after `ms`: the first as `first` says, the others as `then` ("ok" or "fails").
const slowDrafts = (page, ms, first, then) => page.evaluate(([wait, one, rest]) => {
  const s = window.__s;
  const { saveDraft } = s.sink;
  s.writes = 0;
  s.sink.saveDraft = async (uid, draft) => {
    const how = s.writes++ ? rest : one;
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (how === "fails") throw Object.assign(new Error("browser storage is full"), { code: "DV_DRAFT_QUOTA" });
    return saveDraft(uid, draft);
  };
  return s.start({ sink: s.sink, stores: { identity: s.identity } });
}, [ms, first, then]);
const keeping = (page) => page.locator("#viewer .dv-keeping");
const draftRecords = (page, key) => page.evaluate((k) => {
  const draft = window.__s.drafts[window.__s.uids[k]];
  return draft ? Object.values(draft.users).flatMap((u) => (u.parts.measurements ? u.parts.measurements.records : [])).length : 0;
}, key);

test("while the work is kept as the study is left, the reader can change nothing, and is told", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await slowDrafts(page, 1500, "ok", "ok");
  await shows(page, "A");
  const [tool, area] = await page.evaluate(() => ['[data-measure-tool="length"]', ".viewport-pane .viewport-area"].map((q) => {
    const box = document.querySelector(`#viewer ${q}`).getBoundingClientRect();
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }));
  await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.asked = s.next("B");
  });
  await expect(keeping(page)).toHaveText("Keeping your work...");
  await expect(keeping(page)).toHaveAttribute("role", "status");
  await page.mouse.click(tool.x + tool.width / 2, tool.y + tool.height / 2);
  await page.mouse.move(area.x + area.width * 0.2, area.y + area.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.7, area.y + area.height * 0.4, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.press("Control+z");
  expect(await page.evaluate(() => window.__s.measurements(0).length)).toBe(1);
  expect(await page.evaluate(() => window.__s.asked)).toBe("true");
  await shows(page, "B");
  await expect(keeping(page)).toHaveCount(0);
  expect(await draftRecords(page, "A")).toBe(1);
});

test("a change that gets in while the work is kept is written too, and the reader is asked when that write fails", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await slowDrafts(page, 1500, "ok", "fails");
  await shows(page, "A");
  await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.asked = s.next("B");
  });
  await expect(keeping(page)).toBeVisible();
  // As a window on another screen, or a script, could: not through the page's own input.
  await page.evaluate(() => window.__s.measure([0.2, 0.6], [0.4, 0.8]));
  await expect(question(page)).toContainText("Leave this study?", { timeout: 10000 });
  await expect(question(page)).toContainText("Leaving loses them: no draft can be kept.");
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe("false");
  expect(await page.evaluate(() => window.__s.measurements(0).length)).toBe(2);
  expect(await page.evaluate(() => window.__s.writes)).toBeGreaterThanOrEqual(2);
});

// A length drawn in the window on screen 2: the length tool, then a drag of its own mouse over its first pane (away
// from the tool's settings, which open at its top left).
async function measureIn(other, from = [0.55, 0.6], to = [0.75, 0.8]) {
  const box = await other.locator(".viewport-pane .viewport-area").first().boundingBox();
  // The tool by script (its button is in a menu there); the drag is the reader's own.
  await other.evaluate(() => {
    const tool = document.querySelector('[data-measure-tool="length"]');
    if (tool.getAttribute("aria-pressed") !== "true") tool.click();
  });
  await other.mouse.move(box.x + box.width * from[0], box.y + box.height * from[1]);
  await other.mouse.down();
  await other.mouse.move(box.x + box.width * to[0], box.y + box.height * to[1], { steps: 4 });
  await other.mouse.up();
}
const records = (page) => page.evaluate(() => globalThis.DVMeasurementSave.studyRecords().length);
const inert = (other) =>
  other.evaluate(() => [...document.body.children].filter((el) => !el.classList.contains("dv-keeping")).every((el) => el.inert));

test("the window on another screen takes no input while the work is kept, and says so", async ({ page, context }) => {
  await ready(page, { station: true, options: { later: true } });
  await withSink(page);
  await slowDrafts(page, 1500, "ok", "ok");
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await measureIn(other);
  await expect.poll(() => records(page)).toBe(1);
  await page.evaluate(() => {
    window.__s.asked = window.__s.next("B");
  });
  await expect(other.locator(".dv-keeping")).toHaveText("Keeping your work...");
  expect(await inert(other)).toBe(true);
  await measureIn(other, [0.6, 0.55], [0.85, 0.7]);
  expect(await records(page)).toBe(1);
  expect(await page.evaluate(() => window.__s.asked)).toBe("true");
  await expect.poll(() => inWindow(other)).toBe("BRAVO");
  await expect(other.locator(".dv-keeping")).toHaveCount(0);
  expect(await inert(other)).toBe(false);
  expect(await draftRecords(page, "A")).toBe(1);
});

test("while the question stands the other windows take no input; what changed meanwhile is kept, or asked about again", async ({ page, context }) => {
  await ready(page, { station: true, options: { later: true } });
  await withSink(page);
  await page.evaluate(() => {
    window.__s.keep = { id: "keep", activate: ({ session }) => session.before("change-study", () => "keep me") };
  });
  await page.evaluate(() => {
    const s = window.__s;
    const { saveDraft } = s.sink;
    s.writes = 0;
    s.sink.saveDraft = async (uid, draft) => {
      if (s.writes++) throw Object.assign(new Error("browser storage is full"), { code: "DV_DRAFT_QUOTA" });
      return saveDraft(uid, draft);
    };
    return s.start({ sink: s.sink, stores: { identity: s.identity }, extensions: [s.keep] });
  });
  const other = await surfacePage(context, "2");
  await expect.poll(() => inWindow(other)).toBe("ALPHA");
  await measureIn(other);
  await expect.poll(() => records(page)).toBe(1);
  await page.evaluate(() => {
    window.__s.asked = window.__s.next("B");
  });
  await expect(question(page)).toContainText("keep me");
  await expect(question(page)).not.toContainText("isn't saved");
  // The reader's own mouse on screen 2 does nothing; a change that gets in all the same (a script) is asked about.
  await expect(other.locator(".dv-keeping")).toBeVisible();
  expect(await inert(other)).toBe(true);
  await measureIn(other, [0.6, 0.55], [0.85, 0.7]);
  expect(await records(page)).toBe(1);
  await page.evaluate(() => {
    // The tools act on the active pane, the one on screen 2: a press without a move makes the page's first one active.
    window.__s.measure([0.2, 0.2], [0.2, 0.2]);
    window.__s.measure([0.2, 0.2], [0.4, 0.4]);
  });
  expect(await records(page)).toBe(2);
  await page.locator("#viewer #extension-ask-go").click();
  await expect(question(page)).toContainText("Leaving loses them: no draft can be kept.");
  await page.locator("#viewer #extension-ask-stay").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe("false");
  await shows(page, "A");
  expect(await records(page)).toBe(2);
  await expect(other.locator(".dv-keeping")).toHaveCount(0);
  expect(await inert(other)).toBe(false);
  // Leaving after all, by close(): asked about the objection, then nothing changed, so no second question.
  await page.evaluate(() => {
    window.__s.asked = window.__s.session.close();
  });
  await expect(question(page)).toContainText("Close the viewer?");
  await page.locator("#viewer #extension-ask-go").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe(true);
});

test("a draft store that answers after 6 s: the question says that it hasn't answered", async ({ page }) => {
  test.setTimeout(60000);
  await ready(page, { options: { later: true } });
  await withSink(page);
  await slowDrafts(page, 6000, "ok", "ok");
  await shows(page, "A");
  await page.evaluate(() => {
    const s = window.__s;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    s.asked = s.session.close();
  });
  await expect(question(page)).toContainText("The draft store hasn't answered", { timeout: 10000 });
  await expect(question(page)).not.toContainText("no draft can be kept");
  await page.locator("#viewer #extension-ask-go").click();
  expect(await page.evaluate(() => window.__s.asked)).toBe(true);
});

test("a save that is still on its way when the study is left ends for that study", async ({ page }) => {
  await ready(page, { options: { later: true } });
  await withSink(page);
  await page.evaluate(() => window.__s.start({ sink: window.__s.sink, stores: { identity: window.__s.identity } }));
  await shows(page, "A");
  const said = await page.evaluate(async () => {
    const s = window.__s;
    const { DVStudySave, DVMeasurementSave, DV } = globalThis;
    s.measure([0.3, 0.3], [0.6, 0.6]);
    let go;
    s.holdStore = new Promise((resolve) => (go = resolve));
    const saving = DVStudySave.save();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await s.next("B", { ask: false });
    s.measure([0.3, 0.3], [0.5, 0.5]);
    const status = DV.byId("status-text").textContent;
    go();
    const result = await saving;
    await new Promise((resolve) => setTimeout(resolve, 900));
    return { stored: result.stored.length, sent: s.stored.length, status: DV.byId("status-text").textContent === status, dirty: DVStudySave.state().dirty.measurements, records: DVMeasurementSave.studyRecords().map((r) => r.studyUid === s.uids.B), added: s.objects.B.length, b: JSON.stringify(s.drafts[s.uids.B]).includes(s.uids.A), a: JSON.stringify(s.drafts[s.uids.A] || null).includes(s.uids.B) };
  });
  expect(said).toEqual({ stored: 1, sent: 1, status: true, dirty: 1, records: [true], added: 9, b: false, a: false });
});

test("extensions stay; a panel is unmounted with its study and mounted with the next, and what was asked of it has an answer", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page, { options: { later: true } });
  await page.evaluate(() => {
    const s = window.__s;
    s.calls = [];
    const who = (uid) => Object.keys(s.uids).find((k) => s.uids[k] === uid) || "none";
    // It shows whose notes these are, and never looks again: the viewer ends it with the study.
    const notes = {
      id: "notes",
      activate({ session, signal }) {
        s.calls.push("activate");
        signal.addEventListener("abort", () => s.calls.push("ended"));
        s.ctx = session;
        let el = null;
        session.panels.add({
          id: "notes", title: "Notes", side: "left", resizable: true,
          mount(given) {
            el = given;
            const { study } = session.view.state();
            el.textContent = `Notes of ${{ A: "ALPHA", B: "BRAVO", C: "CHARLIE" }[who(study)]}`;
            s.calls.push(`mount ${who(study)}`);
          },
          unmount() {
            s.calls.push(`unmount ${who((session.view.state() || {}).study)}`);
            el = null;
          },
        });
        session.commands.register({ id: "seen", title: "Seen", run: () => s.calls.push("run") });
        session.toolbar.add({ command: "seen", group: "g" });
        session.overlay.add({ corner: "bl", text: (pane) => `of ${who(pane.study)}` });
      },
    };
    return s.start({ extensions: [notes] });
  });
  await shows(page, "A");
  await expect(page.locator("#viewer .dv-panel")).toContainText("Notes of ALPHA");
  await page.evaluate(() => (document.querySelector('#viewer .dv-panels[data-side="left"]').style.width = "333px"));
  const said = await page.evaluate(async () => {
    const s = window.__s;
    const { getOrLoadStudy } = globalThis.DV.studyStore;
    globalThis.DV.studyStore.getOrLoadStudy = () => new Promise(() => {}); // never answers
    const asked = s.ctx.view.open({ series: s.objects.A[8].series });
    await s.next("B");
    void getOrLoadStudy;
    return asked;
  });
  expect(said).toBe(false);
  await shows(page, "B");
  await expect(page.locator("#viewer .dv-panel")).toContainText("Notes of BRAVO");
  expect(await page.evaluate(() => document.querySelector('#viewer .dv-panels[data-side="left"]').offsetWidth)).toBe(333);
  await expect(page.locator("#viewer .viewport-pane").first()).toContainText("of B");
  await page.locator("#viewer #extension-tools button").click();
  expect(await page.evaluate(() => window.__s.calls)).toEqual(["activate", "mount A", "unmount A", "mount B", "run"]);
  expect(seen()).toEqual(["A", "B"]);
  await page.evaluate(() => window.__s.session.close());
  expect(await page.evaluate(() => window.__s.calls.slice(-2).sort())).toEqual(["ended", "unmount none"]);
});

test("a host's listener of study-opening has run before anything of the next study is drawn", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page);
  await shows(page, "A");
  await page.evaluate(() => {
    // The host's own header, beside the viewer.
    const own = document.body.insertBefore(document.createElement("p"), document.body.firstChild);
    own.textContent = "Patient: ALPHA";
    for (let i = 0; i < 30; i += 1) window.__s.session.on("study-opening", () => {});
    window.__s.session.on("study-opening", ({ study }) => {
      if (study === window.__s.uids.B) own.textContent = "Patient: BRAVO";
    });
  });
  expect(await next(page, "B")).toBe("true");
  await shows(page, "B");
  expect(seen()).toEqual(["A", "B"]);
});

test("dialogs, menus and the documents window of the study go with it", async ({ page, context }) => {
  const seen = await watch(context);
  await ready(page);
  await shows(page, "A");
  const open = {
    metadata: () => globalThis.DV.byId("btn-show-metadata").click(),
    histogram: () => globalThis.DV.byId("btn-tool-histogram").click(),
    menu: () => {
      const area = document.querySelector("#viewer .viewport-area");
      const box = area.getBoundingClientRect();
      area.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.x + 60, clientY: box.y + 60, button: 2 }));
    },
    protocol: () => window.__s.session.hanging.saveCurrentAs && document.querySelector("#viewer #btn-protocol-select button").click(),
  };
  let key = "A";
  for (const [name, fn] of Object.entries(open)) {
    await page.evaluate(fn);
    await page.waitForTimeout(400);
    key = key === "A" ? "B" : "A";
    expect(await next(page, key), name).toBe("true");
    await shows(page, key);
    expect(await page.evaluate(() => [...document.querySelectorAll("#viewer .modal.in, #viewer .modal-backdrop, #viewer .open, #viewer .viewport-context-menu, #viewer dialog[open]")].map((el) => el.id || el.className)), name).toEqual([]);
  }
  expect(seen().join(" ")).not.toMatch(/[ABC]{2}/);
});

test("openStudy is for a storage, needs a study, and not for a closed viewer", async ({ page }) => {
  await ready(page);
  const said = await page.evaluate(async () => {
    const s = window.__s;
    const out = [await s.next(""), await s.next(undefined)];
    const going = s.next("B");
    const closing = s.session.close();
    out.push(await going, await closing, await s.next("A"));
    return [...out, s.storage.opened.size];
  });
  expect(said).toEqual(["TypeError", "TypeError", "AbortError", true, "AbortError", 0]);
  expect(await page.evaluate(async (root) => {
    const { mount } = await import(`${root}/src/index.js`);
    const { session } = window.__host;
    void session;
    const other = await mount(document.getElementById("viewer"), {});
    return other.openStudy("1.2").then(String, (error) => error.name);
  }, process.env.DV_UITEST_BASE)).toBe("TypeError");
});

test('"Open..." over a host\'s storage: no button, or the host\'s own answer, and never a page that loads again', async ({ page }) => {
  await ready(page);
  await expect(page.locator("#viewer #local-btn-open")).toBeHidden();
  await next(page, "B");
  await expect(page.locator("#viewer #local-btn-open")).toBeHidden();
  await page.evaluate(async () => {
    const s = window.__s;
    await s.session.close();
    window.__mark = 0;
    await s.start({ onOpen: () => (window.__mark += 1) });
  });
  await page.locator("#viewer #local-btn-open").click();
  await next(page, "B");
  await page.locator("#viewer #local-btn-open").click();
  expect(await page.evaluate(() => window.__mark)).toBe(2);
  await shows(page, "B");
});

// What the page has of everything that costs something while it lives. Counted from the page's first script on.
const COUNT = () => {
  const alive = (window.__alive = { workers: 0, intervals: 0, urls: 0, textures: 0, contexts: 0 });
  const Own = window.Worker;
  window.Worker = class extends Own {
    constructor(...args) {
      super(...args);
      alive.workers += 1;
    }
    terminate() {
      if (!this.ended) alive.workers -= 1;
      this.ended = true;
      super.terminate();
    }
  };
  const { setInterval: set, clearInterval: clear } = window;
  const intervals = new Set();
  window.setInterval = (...args) => {
    const id = set(...args);
    intervals.add(id);
    alive.intervals = intervals.size;
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    alive.intervals = intervals.size;
    clear(id);
  };
  const urls = new Set();
  const { createObjectURL: make, revokeObjectURL: end } = URL;
  URL.createObjectURL = (what) => {
    const url = make.call(URL, what);
    urls.add(url);
    alive.urls = urls.size;
    return url;
  };
  URL.revokeObjectURL = (url) => {
    urls.delete(url);
    alive.urls = urls.size;
    end.call(URL, url);
  };
  // A context that is lost has no textures.
  const of = new Map();
  const tell = () => Object.assign(alive, { contexts: of.size, textures: [...of.values()].reduce((n, set_) => n + set_.size, 0) });
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const gl = getContext.call(this, kind, ...rest);
    if (gl && kind.startsWith("webgl") && !of.has(gl) && !gl.isContextLost()) {
      of.set(gl, new Set());
      tell();
    }
    return gl;
  };
  const gl2 = WebGL2RenderingContext.prototype;
  const { createTexture, deleteTexture, getExtension } = gl2;
  gl2.createTexture = function () {
    const texture = createTexture.call(this);
    if (of.has(this)) of.get(this).add(texture);
    tell();
    return texture;
  };
  gl2.deleteTexture = function (texture) {
    if (of.has(this)) of.get(this).delete(texture);
    tell();
    deleteTexture.call(this, texture);
  };
  gl2.getExtension = function (name) {
    const extension = getExtension.call(this, name);
    if (name !== "WEBGL_lose_context" || !extension) return extension;
    return {
      loseContext: () => {
        of.delete(this);
        tell();
        extension.loseContext();
      },
      restoreContext: () => extension.restoreContext(),
    };
  };
};

test("in the middle of everything: a movie plays, a prior is compared, images are still to come, a layout waits", async ({ page, context }) => {
  const seen = await watch(context);
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await ready(page, { station: true, options: { later: true } });
  await page.evaluate(async (root) => {
    const s = window.__s;
    const { syntheticImage, summaryOf, uid } = await import(`${root}/src/testing/synthetic.js`);
    const patient = { name: "SYNTHETIC^ALPHA", id: "SYN-A", birthDate: "19600101", sex: "O" };
    const of = (n, date) => {
      const image = (series, i, levels) => syntheticImage({ study: uid(n), series: uid(n, series), sop: uid(n, series, i), number: i, seriesNumber: series, levels, patient, date, description: `STUDY ${n}` });
      return [image(1, 1, Array.from({ length: 12 }, (_, i) => 40 + i)), ...[1, 2, 3, 4].map((i) => image(2, i, [60 + i])), ...[1, 2, 3, 4].map((i) => image(3, i, [70 + i]))];
    };
    for (const [key, n, date] of [["M", 120, "20261101"], ["P", 121, "20250101"]]) {
      const objects = of(n, date);
      s.uids[key] = uid(n);
      s.objects[key] = objects;
      s.storage.study(uid(n)).list(objects, { listing: "complete", summary: summaryOf(uid(n), objects, patient) });
    }
    s.storage.relate(s.uids.M, [summaryOf(s.uids.P, s.objects.P, patient)]);
    for (const key of ["M", "P"]) for (const i of [0, 1, 2]) await s.of(key).arrive(s.objects[key][i].sop); // the rest is to come
    await s.start({ studyUid: s.uids.M });
  }, process.env.DV_UITEST_BASE);
  const other = await surfacePage(context, "2");
  await page.evaluate(() => window.__s.session.layout.applyProtocol("builtin:compare"));
  await expect.poll(() => page.evaluate(() => [...window.__s.storage.opened].length)).toBe(2); // the prior is open too
  await page.evaluate(() => {
    const { controllers } = window.DV.viewportGrid;
    const main = controllers.findIndex((c) => c.surfaceId === "main");
    return window.DV.viewportGrid.activateSeriesInPane(main, window.__s.uids.M, 0);
  });
  await page.locator("#viewer #btn-multiframe-play").click();
  await expect(page.locator("#viewer #btn-multiframe-play")).toHaveClass(/active/);
  const before = await page.evaluate(() => window.__s.told.length);
  const said = await page.evaluate(async () => {
    const s = window.__s;
    const { session } = s;
    const state = session.layout.get();
    const set = session.layout.set(state).then(() => "set", (error) => error.name);
    const old = { pane: new WeakRef(window.DV.viewportGrid), answer: null };
    let let_;
    for (const key of ["M", "P"]) s.of(key).before = () => new Promise((resolve) => (let_ = resolve)); // what is asked now is answered late
    for (const key of ["M", "P"]) await s.of(key).arrive(s.objects[key][3].sop);
    await new Promise((resolve) => setTimeout(resolve, 100));
    window.__old = old;
    const next = s.next("B");
    const waiting = session.layout.set(state).then(() => "set", (error) => error.name); // for the next one, before it runs
    const out = [await next, await set, await waiting];
    if (let_) let_();
    for (const key of ["M", "P"]) {
      s.of(key).before = async () => {};
      for (const i of [4, 5, 6, 7, 8]) await s.of(key).arrive(s.objects[key][i].sop);
    }
    return [...out, [...s.storage.opened].map((h) => h.studyUid === s.uids.B)];
  });
  expect(said[0]).toBe("true");
  expect(["set", "AbortError"]).toContain(said[1]);
  expect(["set", "AbortError"]).toContain(said[2]);
  expect(said[3]).toEqual([true]);
  await shows(page, "B");
  await expect(page.locator("#viewer #btn-multiframe-play")).not.toHaveClass(/active/);
  await page.waitForTimeout(800);
  await shows(page, "B");
  await expect.poll(() => inWindow(other)).toBe("BRAVO");
  expect(await page.evaluate(() => [window.__s.left("M"), window.__s.left("P")])).toEqual([NOTHING, NOTHING]);
  expect(await page.evaluate((from) => window.__s.told.slice(from), before)).toEqual(["study-opening B", "study-laid-out B", "first-image B", "layout-ready B"]);
  expect(errors).toEqual([]);
  expect(seen().join(" ")).not.toMatch(/[ABC]{2}/);
});

test("closed, or taken back, while the next one is being opened: that ends it, and nothing is left", async ({ page, context }) => {
  const seen = await watch(context);
  for (const [how, reason] of [["close", "closed"], ["revoke", "access"]]) {
    await ready(page, { station: true });
    const other = await surfacePage(context, "2");
    await shows(page, "A");
    const said = await page.evaluate(async (what) => {
      const s = window.__s;
      let let_;
      const gate = new Promise((resolve) => (let_ = resolve));
      s.of("B").before = async (name) => name === "headers" && (await gate);
      const opening = s.next("B");
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (what === "close") await s.session.close();
      else s.of("B").revoke("access");
      const out = await opening;
      let_();
      await new Promise((resolve) => setTimeout(resolve, 300));
      return [out, s.closed, s.storage.opened.size, document.getElementById("viewer").children.length, s.left("A").html, s.left("B").html, await s.next("C")];
    }, how);
    expect(said, how).toEqual([expect.stringMatching(/^(AbortError|Error DV_ACCESS_DENIED)/), { reason }, 0, 0, false, false, "AbortError"]);
    expect(await inWindow(other)).toBe(""); // the host's window stays, blank, until the host closes it
    await page.evaluate(() => window.__s.session.windows.closeAll());
    await expect.poll(() => other.isClosed()).toBe(true);
  }
  expect(seen().join(" ")).not.toMatch(/[ABC]{2}/);
});

test("fifty studies one after the other: nothing grows (the times to the first picture are recorded, not judged)", async ({ page, context }, info) => {
  test.setTimeout(240000);
  await context.addInitScript(COUNT);
  await ready(page, { station: true, options: { later: true } });
  await withSink(page);
  await page.evaluate(async () => {
    const s = window.__s;
    s.keys = [];
    for (let i = 0; i < 50; i += 1) {
      s.keys.push(`S${i}`);
      await s.add(`S${i}`, 200 + i, "ABC"[i % 3]);
    }
    s.times = { openStudy: [], mount: [] };
    s.grids = [];
    // Until the first picture is presented.
    s.timed = async (kind, uid, start) => {
      const from = performance.now();
      const session = await start();
      await new Promise((resolve) => {
        const off = session.on("first-image", ({ study }) => study === uid && (off(), resolve()));
      });
      s.times[kind].push(performance.now() - from);
      await new Promise((resolve) => {
        const off = session.on("layout-ready", ({ study }) => study === uid && (off(), resolve()));
      });
    };
    await s.start({ sink: s.sink, stores: { identity: s.identity }, extensions: [{ id: "x", activate({ session }) {
      session.panels.add({ id: "p", title: "P", side: "left", mount: (el) => (el.textContent = "panel"), unmount() {} });
      session.overlay.add({ corner: "bl", text: () => "line" });
    } }] });
  });
  const other = await surfacePage(context, "2");
  const clients = [];
  for (const p of [page, other]) {
    const client = await context.newCDPSession(p);
    await client.send("Performance.enable");
    await client.send("HeapProfiler.enable");
    clients.push(client);
  }
  const measure = async () => {
    await page.waitForTimeout(700);
    const out = {};
    // Both pages are one process: what one of them holds of the other is garbage in the second round.
    for (let n = 0; n < 4; n += 1) for (const client of clients) await client.send("HeapProfiler.collectGarbage");
    for (const [i, client] of clients.entries()) {
      const { metrics } = await client.send("Performance.getMetrics");
      const of = (name) => metrics.find((m) => m.name === name).value;
      out[["page", "window"][i]] = { listeners: of("JSEventListeners"), nodes: of("Nodes"), documents: of("Documents"), heap: of("JSHeapUsedSize") };
    }
    return { ...out, ...(await page.evaluate(() => {
      const s = window.__s;
      return {
        alive: { ...window.__alive },
        windowAlive: { ...window.__station.windows["2"].__alive },
        elements: document.querySelectorAll("*").length,
        held: s.grids.filter((ref) => ref.deref()).length, // the viewers of the studies that were left
        handles: s.storage.opened.size,
        subscriptions: [...s.storage.opened].reduce((n, h) => n + h._listeners.size, 0),
        drafts: Object.values(s.drafts).filter(Boolean).length,
        kept: localStorage.length,
      };
    })) };
  };
  const at = {};
  for (let n = 1; n <= 50; n += 1) {
    await page.evaluate((i) => {
      const s = window.__s;
      const uid = s.uids[s.keys[i]];
      s.grids.push(new WeakRef(DV.viewportGrid));
      if (i % 5 === 0) s.measure([0.3, 0.3], [0.6, 0.6]); // and some work, of which a draft is kept
      return s.timed("openStudy", uid, async () => {
        s.session.openStudy(uid, { ask: false });
        return s.session;
      });
    }, n - 1);
    if (n === 10 || n === 50) at[n] = await measure();
  }
  await page.evaluate(async (root) => {
    const { mount } = await import(`${root}/src/index.js`);
    const s = window.__s;
    for (const key of s.keys.slice(0, 10)) {
      await s.session.close({ ask: false });
      await s.timed("mount", s.uids[key], async () => {
        s.session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.uids[key], station: window.__station.host });
        return s.session;
      });
    }
  }, process.env.DV_UITEST_BASE);
  const times = await page.evaluate(() => Object.fromEntries(Object.entries(window.__s.times).map(([kind, list]) => {
    const sorted = list.slice().sort((a, b) => a - b);
    return [kind, { median: Math.round(sorted[sorted.length >> 1]), p90: Math.round(sorted[Math.floor(sorted.length * 0.9)]), n: list.length }];
  })));
  console.log(JSON.stringify({ at, times }, null, 1));
  await info.attach("fifty-studies.json", { body: JSON.stringify({ at, times }, null, 2), contentType: "application/json" });
  const [ten, fifty] = [at[10], at[50]];
  const exact = ({ alive, windowAlive, held, handles, subscriptions, kept, page: p, window: w }) => ({ alive, windowAlive, held, handles, subscriptions, kept, documents: [p.documents, w.documents] });
  expect(exact(fifty)).toEqual(exact(ten));
  expect(fifty.held).toBe(0); // of those that were left, the first one too
  expect(fifty.drafts).toBe(10); // of the studies that were worked on, one each
  for (const where of ["page", "window"]) {
    for (const what of ["listeners", "nodes"]) expect(fifty[where][what], `${where} ${what}`).toBeLessThan(ten[where][what] + 10);
  }
  // The fake storage keeps what it was asked; a study's own data would be more by far.
  expect(fifty.page.heap - ten.page.heap).toBeLessThan(40 * 100 * 1024);
});
