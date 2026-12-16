const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { stationPage, openOn, surfacePage, showsImage } = require("./station");

// The patient's name and ID say whose images are on screen: they can be read at every width, beside any tools. The tools
// give way first (More tools), then the patient's other fields.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const SHORT = "SYNTHETIC^ALPHA";
const LONG = `SYNTHETIC^${"LONGNAMED ".repeat(5)}PERSON`.slice(0, 64);
const WIDE = "W".repeat(64);
// Right to left ("family^name name ..."), made up; the second as long as a name can be.
const RTL = `\u0639\u0627\u0626\u0644\u0629^${"\u0627\u0633\u0645 ".repeat(12)}\u0622\u062e\u0631`;
const RTL_LONG = `\u0639\u0627\u0626\u0644\u0629^${"\u0627\u0633\u0645 ".repeat(22)}`.slice(0, 64).trim();
const LONG_ID = `SYN-${"0123456789".repeat(6)}`;
const WIDTHS = [700, 899, 900, 1024, 1279, 1280, 1440, 1920];
const CORE = ["#btn-tool-mode-group", "#btn-tool-zoom-group", "#btn-layout-select", "#btn-protocol-select"];

async function open(page) {
  await hostPage(page);
  await page.evaluate((studyUid) => window.__host.open({ studyUid }), FIRST);
  await expectImage(page);
  await expect(page.locator("#viewer #btn-documents")).toBeVisible(); // beside the tools, not one of them
}

// Shows a patient in the bar, as another study would.
const patient = (page, { name, id = "SYN-A", fields = null }) =>
  page.evaluate(
    ([study, PatientName, PatientID, patientBar]) => {
      const { metadata } = globalThis.DV.studyStore.getEntry(study);
      const rest = { PatientSex: "F", PatientBirthDate: "19700101", AccessionNumber: "SYNACC1234567890" };
      Object.assign(metadata, { PatientName, PatientID, ...rest });
      window.__host.session.configure({ patientBar });
    },
    [FIRST, name, id, fields],
  );

// The series with a movie: the viewer itself shows the cine controls and Save Movie.
async function openMovie(page) {
  await page.evaluate((study) => {
    const { studyStore, viewportGrid, getSeriesImageInstances, getFrameCountForInstance } = globalThis.DV;
    const at = studyStore.getEntry(study).seriesList.findIndex((series) =>
      getSeriesImageInstances(series).some((instance) => getFrameCountForInstance(instance) > 1),
    );
    return viewportGrid.activateSeriesInPane(0, study, at);
  }, FIRST);
  // In the bar or in More tools.
  for (const id of ["multiframe-controls", "btn-save-movie"])
    await expect.poll(() => page.locator(`#viewer #${id}`).evaluate((el) => el.style.display), id).not.toBe("none");
}

// What can be seen of the bar (in the page, or in another window's copy of it).
const look = (page) =>
  page.locator("#patient-info-bar").evaluate(async (bar) => {
    const frame = () => new Promise((resolve) => bar.ownerDocument.defaultView.requestAnimationFrame(resolve));
    await frame();
    await frame();
    await frame();
    const seen = {};
    for (const item of bar.querySelectorAll(".meta-item")) {
      const value = item.querySelector(".meta-value");
      if (!item.offsetWidth) continue;
      // How many of its characters there is room for, with the "..." of a cut one.
      const pen = document.createElement("canvas").getContext("2d");
      pen.font = getComputedStyle(value).font;
      const text = value.textContent;
      const cut = value.scrollWidth > value.clientWidth;
      let chars = text.length;
      while (cut && chars > 0 && pen.measureText(`${text.slice(0, chars)}…`).width > value.clientWidth) chars -= 1;
      // Which of them are seen: not those past an edge of the box, nor those that the "..." is in the place of, at the
      // end of the line as the box is written.
      const box = value.getBoundingClientRect();
      const scale = box.width / value.offsetWidth;
      const dots = cut ? pen.measureText("\u2026").width * scale : 0;
      const rtl = getComputedStyle(value).direction === "rtl";
      const range = value.ownerDocument.createRange();
      let shown = "";
      for (let i = 0; i < text.length; i += 1) {
        range.setStart(value.firstChild, i);
        range.setEnd(value.firstChild, i + 1);
        const at = range.getBoundingClientRect();
        if (at.left >= box.left + (rtl ? dots : 0) - 1 && at.right <= box.right - (rtl ? 0 : dots) + 1) shown += text[i];
      }
      const { left } = item.getBoundingClientRect();
      const label = item.querySelector(".meta-label").getBoundingClientRect();
      seen[item.dataset.meta] = { chars, all: !cut, title: value.title, shown, left, labelled: label.right <= box.left };
    }
    // Nothing is over something else, or outside the bar.
    const boxes = [...bar.querySelectorAll(".meta-item, .btn")]
      .filter((el) => el.offsetWidth)
      .map((el) => ({ what: el.dataset.meta || el.id || el.title, r: el.getBoundingClientRect() }));
    const whole = bar.getBoundingClientRect();
    const wrong = [];
    for (const { what, r } of boxes) {
      if (r.left < whole.left || r.right > whole.right + 0.5 || r.top < whole.top || r.bottom > whole.bottom + 0.5)
        wrong.push(`${what} leaves the bar`);
    }
    for (const a of boxes) {
      for (const b of boxes) {
        const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (a !== b && a.r.left <= b.r.left && x > 2 && y > 2) wrong.push(`${a.what} is under ${b.what}`);
      }
    }
    const moved = [...bar.querySelectorAll("[data-tb-over]")].map((el) => `#${el.id}`);
    const rows = bar.hasAttribute("data-tb-wrap") ? 2 : 1;
    return { seen, wrong, moved, rows, height: bar.offsetHeight };
  });

const readable = (length) => Math.min(20, length);
function expectPatient(at, bar, { name, id = "SYN-A" }, least = 20) {
  expect({ at, wrong: bar.wrong }).toEqual({ at, wrong: [] });
  expect(bar.seen.name.chars, `${at}: characters of the name`).toBeGreaterThanOrEqual(Math.min(least, name.length));
  expect(bar.seen.name.title).toContain(name);
  expect(bar.seen.name.title).toContain(`ID: ${id}`);
  expect(bar.seen.id.chars, `${at}: characters of the ID`).toBeGreaterThanOrEqual(readable(id.length));
  expect(bar.seen.id.title).toBe(id);
}

test("the name and the ID can be read at every width, beside all the tools", async ({ page }) => {
  test.setTimeout(90000);
  await open(page);
  const order = ["accession", "birthDate", "sex", "id", "name"];
  const cases = [
    { what: "a name", name: SHORT },
    { what: "a long name", name: LONG },
    { what: "a wide name", name: WIDE, fields: order },
    { what: "a long name and ID", name: LONG, id: LONG_ID },
    { what: "a long name and ID, in another order", name: LONG, id: LONG_ID, fields: order },
  ];
  for (const given of cases) {
    await patient(page, given);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      const bar = await look(page);
      const at = `${given.what}, ${width} px`;
      expectPatient(at, bar, given);
      expect(bar.height, at).toBeLessThan(given.id ? 95 : 75); // two rows, and a line for the long ID
      if (given.name === SHORT) expect(bar.seen.name.all, at).toBe(true);
      if (!given.id) expect(bar.seen.id.all, at).toBe(true);
      // Tools make room, not the patient's other fields, as long as there is a tool to move; and no patient costs the
      // reader the tools that every image needs.
      if (bar.rows === 1 || given.name === SHORT) expect(Object.keys(bar.seen).length, at).toBe(5);
      for (const tool of CORE) expect(bar.moved, at).not.toContain(tool);
    }
  }
});

test("buttons of a host's beside the tools, and a tool that comes later, take nothing from the name", async ({ page }) => {
  await open(page);
  await patient(page, { name: SHORT });
  await page.evaluate(() => {
    const own = document.createElement("div");
    own.className = "btn-group";
    for (let i = 1; i <= 6; i += 1) {
      const button = document.createElement("button");
      button.className = "btn btn-default btn-sm";
      button.textContent = `Host ${i}`;
      own.append(button);
    }
    document.querySelector("#viewer .patient-info-toolbar").prepend(own);
  });
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    expectPatient(`${width} px`, await look(page), { name: SHORT });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await openMovie(page);
  expectPatient("with cine controls", await look(page), { name: SHORT });
});

test("the Documents button goes into More tools and works there", async ({ page }) => {
  await open(page);
  await patient(page, { name: LONG });
  await page.setViewportSize({ width: 1024, height: 900 });
  const button = page.locator("#viewer #btn-documents");
  await expect(button).toBeHidden();
  await page.locator("#viewer #btn-toolbar-more").click();
  await expect(button).toBeVisible();
  await expect(button).toHaveText(/Documents \(\d\)/);
  const [popup] = await Promise.all([page.waitForEvent("popup"), button.click()]);
  await popup.close();
  await expect(button).toBeHidden(); // the menu closed
});

// What is seen begins with the beginning of the value, as many as `least` characters of it.
const expectBeginning = (at, field, value, least = 20) =>
  expect({ at, shown: field.shown.slice(0, least) }).toEqual({ at, shown: value.slice(0, least) });

test("in a narrow viewer too: a short name is whole, a cut one or a cut ID says so", async ({ page }) => {
  await open(page);
  for (const width of [320, 360, 480, 640]) {
    await page.setViewportSize({ width, height: 900 });
    const at = (what) => `${what}, ${width} px`;
    const short = { name: SHORT, id: LONG_ID };
    await patient(page, short);
    let bar = await look(page);
    expectPatient(at("a short name, a long ID"), bar, short);
    expect(bar.seen.name.all, at("a short name, a long ID")).toBe(true);
    expectBeginning(at("a long ID"), bar.seen.id, LONG_ID);

    await patient(page, { name: LONG });
    bar = await look(page);
    expectPatient(at("a long name"), bar, { name: LONG });
    expect(bar.seen.id.all, at("a long name")).toBe(true);
    expectBeginning(at("a long name"), bar.seen.name, LONG);

    // 20 of these are as wide as the viewer: the ID has a line of its own.
    await patient(page, { name: WIDE, id: LONG_ID });
    bar = await look(page);
    expectPatient(at("a wide name, a long ID"), bar, { name: WIDE, id: LONG_ID });
    expectBeginning(at("a wide name, a long ID"), bar.seen.id, LONG_ID);
    await patient(page, { name: WIDE });
    bar = await look(page);
    expectPatient(at("a wide name"), bar, { name: WIDE });
    expect(bar.seen.id.all, at("a wide name")).toBe(true);
  }
  // The name goes under its 20 characters last, with the "...".
  await page.setViewportSize({ width: 240, height: 900 });
  await patient(page, { name: WIDE, id: LONG_ID });
  const bar = await look(page);
  expectPatient("240 px", bar, { name: WIDE, id: LONG_ID }, 8);
});

test("a name that is written from right to left: its beginning is seen, and nothing beside it changes places", async ({
  page,
}) => {
  await open(page);
  const order = async () => {
    const { seen } = await look(page);
    expect(Object.entries(seen).filter(([what, f]) => what !== "name" && !f.labelled)).toEqual([]);
    return Object.entries(seen).sort(([, a], [, b]) => a.left - b.left).map(([what]) => what);
  };
  for (const width of [350, 700, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const given of [{ name: RTL }, { name: RTL_LONG }, { name: RTL_LONG, id: LONG_ID }]) {
      await patient(page, given);
      const bar = await look(page);
      const at = `${given.name.length} characters, ${width} px`;
      expectPatient(at, bar, given);
      expectBeginning(at, bar.seen.name, given.name);
      expectBeginning(at, bar.seen.id, given.id || "SYN-A");
    }
  }
  await patient(page, { name: RTL });
  expect(await order()).toEqual(["name", "id", "sex", "dob", "accession"]);
  // An ID that begins with such a letter, too.
  await patient(page, { name: SHORT, id: "\u0631\u0642\u0645 12-34" });
  expect(await order()).toEqual(["name", "id", "sex", "dob", "accession"]);
});

// The middle of every button in the open menu can be pointed at once the wheel has brought it there.
async function expectReached(page, at) {
  const entries = page.locator("#patient-info-bar [data-tb-over]");
  const n = await entries.count();
  const buttons = page.locator("#patient-info-bar [data-tb-over].btn:visible, #patient-info-bar [data-tb-over] .btn:visible");
  const all = await buttons.count();
  const panel = await page.locator("#toolbar-more-panel").boundingBox();
  const missed = [];
  await page.mouse.move(panel.x + 100, panel.y + Math.min(30, panel.height / 2));
  for (let i = 0; i < all; i += 1) {
    const reached = () =>
      buttons.nth(i).evaluate((el) => {
        const root = el.closest(".dv-viewer").getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const seen = r.top >= root.top && r.bottom <= Math.min(root.bottom, el.ownerDocument.defaultView.innerHeight);
        return seen && el.contains(el.ownerDocument.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2));
      });
    for (let turns = 0; turns < 60 && !(await reached()); turns += 1) {
      await page.mouse.wheel(0, 20);
      await page.waitForTimeout(16);
    }
    if (!(await reached())) missed.push(await buttons.nth(i).evaluate((el) => el.id || el.title));
  }
  expect({ at, missed, open: await page.locator("#toolbar-more-panel").isVisible() }).toEqual({ at, missed: [], open: true });
  return n;
}

test("every tool in More tools can be reached with the mouse, however low the viewer is", async ({ page }) => {
  test.setTimeout(90000);
  await open(page);
  await patient(page, { name: LONG });
  await openMovie(page);
  const more = page.locator("#viewer #btn-toolbar-more");
  for (const [width, height] of [[1280, 500], [1440, 600], [1024, 300], [700, 300], [320, 400]]) {
    await page.setViewportSize({ width, height });
    await look(page);
    await more.click();
    const n = await expectReached(page, `${width} x ${height}`);
    if (width > 1000) expect(n).toBeGreaterThan(10);
    await page.keyboard.press("Escape");
    await expect(page.locator("#viewer #toolbar-more-panel")).toBeHidden();
  }
  // While it is open the viewer gets lower.
  await page.setViewportSize({ width: 1280, height: 900 });
  await look(page);
  await more.click();
  await page.setViewportSize({ width: 1280, height: 400 });
  await look(page);
  await expectReached(page, "lower while open");
});

// An extension with five buttons, which note that they ran in the host's page.
const fiveButtons = (page) =>
  page.evaluate(() => {
    window.__ran = [];
    const titles = ["Send to the report", "Mark", "Show to a colleague", "Open the last report", "The last one"];
    const activate = ({ session }) =>
      titles.forEach((title, i) => {
        session.commands.register({ id: `c${i}`, title, run: () => void window.__ran.push(i) });
        session.toolbar.add({ command: `c${i}`, group: i < 2 ? "a" : "b" });
      });
    window.__extensions = [{ id: "host.tools", activate }];
  });

// All of More tools, the five among them, with the mouse and with the keyboard. shown: the window it is in, the host's
// page or another screen's.
async function expectFiveReached(page, shown, sizes) {
  const bar = shown.locator(".dv-viewer #patient-info-bar");
  const buttons = bar.locator("#extension-tools .btn");
  const more = bar.locator("#btn-toolbar-more");
  await expect(buttons).toHaveCount(5);
  for (const name of [SHORT, LONG]) {
    await patient(page, { name });
    await expect(bar.locator("[data-meta=name] .meta-value")).toHaveText(name);
    for (const [width, height] of sizes) {
      const at = `${name.length} characters, ${width} x ${height}`;
      await shown.setViewportSize({ width, height });
      await look(shown);
      await page.evaluate(() => window.__ran.splice(0));
      await expect(bar.locator("#extension-tools"), at).toHaveAttribute("data-tb-over", "");
      await more.click();
      expect(await expectReached(shown, at), at).toBeGreaterThan(4);
      await shown.keyboard.press("Escape");
      await more.click();
      // With the keyboard: the one with the focus is seen, also where the five don't fit in the menu together.
      for (const i of [4, 0, 2, 4]) {
        await buttons.nth(i).focus();
        await look(shown);
        const seen = await buttons.nth(i).evaluate((el) => {
          const { left, top, bottom } = el.getBoundingClientRect();
          return [top + 2, bottom - 2].every((y) => el.contains(document.elementFromPoint(left + 20, y)));
        });
        expect({ at, i, seen }).toEqual({ at, i, seen: true });
      }
      await shown.keyboard.press("Enter");
      await expect.poll(() => page.evaluate(() => window.__ran), at).toEqual([4]);
      await expect(bar.locator("#toolbar-more-panel")).toBeHidden();
    }
  }
}

test("five buttons of a host's in More tools, each on its own row, can all be reached in a low viewer", async ({ page }) => {
  await hostPage(page);
  await fiveButtons(page);
  await page.evaluate((studyUid) => window.__host.open({ studyUid, extensions: window.__extensions }), FIRST);
  await expectImage(page);
  await expectFiveReached(page, page, [[1280, 500], [1440, 600], [700, 300]]);
});

test("the same in a low window on another screen", async ({ page, context }) => {
  test.setTimeout(90000);
  await stationPage(page, { screens: ["2"] });
  await fiveButtons(page);
  await page.evaluate(
    (studyUid) => window.__host.mount({ studyUid, station: window.__station.host, extensions: window.__extensions }),
    FIRST,
  );
  await expectImage(page);
  const popup = await surfacePage(context, "2");
  await showsImage(popup);
  await expectFiveReached(page, popup, [[1280, 500], [1440, 600], [700, 300]]);
});

test("a tool in More tools that gets the focus is scrolled to, and its own menu is seen whole", async ({ page }) => {
  await open(page);
  await patient(page, { name: LONG });
  await page.setViewportSize({ width: 1280, height: 300 });
  await look(page);
  await page.locator("#viewer #btn-toolbar-more").click();
  for (const id of ["btn-save-image", "btn-documents", "btn-save-image"]) {
    await page.locator(`#viewer #${id}`).focus();
    await look(page);
    const seen = await page.evaluate((wanted) => {
      const el = document.querySelector(`#viewer #${wanted}`);
      const r = el.getBoundingClientRect();
      return [r.top + 2, r.bottom - 2].every((y) => el.contains(document.elementFromPoint(r.left + 20, y)));
    }, id);
    expect({ id, seen }).toEqual({ id, seen: true });
  }
  // Nothing else was scrolled to show it.
  expect(
    await page.evaluate(() =>
      [...document.querySelectorAll("html, body, #viewer, .dv-viewer, .viewer-shell, #patient-info-bar")].map((el) => el.scrollTop),
    ),
  ).not.toContainEqual(expect.not.closeTo(0, 5));

  for (const [group, items] of [["#btn-transform-select", 6], ["#btn-info-select", 2]]) {
    await page.locator(`#viewer ${group} .dropdown-toggle`).focus();
    await look(page);
    await page.locator(`#viewer ${group} .dropdown-toggle`).click();
    const links = page.locator(`#viewer ${group} .dropdown-menu a`);
    await expect(links).toHaveCount(items);
    for (let i = 0; i < items; i += 1) {
      const link = links.nth(i);
      const box = await links.first().boundingBox();
      await page.mouse.move(box.x + 20, Math.max(box.y, 4) + 10);
      const reached = () =>
        link.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.left + 20, (r.top + r.bottom) / 2));
        });
      const menu = await page.locator(`#viewer ${group} .dropdown-menu`).boundingBox();
      await page.mouse.move(menu.x + 30, menu.y + menu.height / 2);
      for (let turns = 0; turns < 30 && !(await reached()); turns += 1) {
        await page.mouse.wheel(0, 20);
        await page.waitForTimeout(16);
      }
      expect(await reached(), `${group}, entry ${i + 1}`).toBe(true);
    }
    await page.locator(`#viewer ${group} .dropdown-toggle`).click();
  }
});

// An entry at the lower edge of the open menu, of which `seen` px are above the edge: -> a point on what is seen of it.
async function halfSeen(page, id, seen) {
  const more = page.locator("#viewer #btn-toolbar-more");
  const at = () =>
    page.evaluate((wanted) => {
      const r = document.querySelector(`#viewer #${wanted}`).getBoundingClientRect();
      const panel = document.querySelector("#viewer #toolbar-more-panel").getBoundingClientRect();
      return { x: r.left + 30, top: r.top, edge: panel.bottom };
    }, id);
  await page.setViewportSize({ width: 1280, height: 900 });
  await look(page);
  await more.click();
  const whole = await at();
  await page.setViewportSize({ width: 1280, height: 480 });
  await look(page);
  const low = await at();
  await page.setViewportSize({ width: 1280, height: Math.round(480 + whole.top + seen - low.edge) });
  await look(page);
  const now = await at();
  expect(Math.abs(now.edge - now.top - seen), `${id}: px seen`).toBeLessThan(3);
  const point = { x: now.x, y: now.top + seen / 2 };
  expect(
    await page.evaluate(([p, wanted]) => {
      const el = document.querySelector(`#viewer #${wanted}`);
      el.addEventListener("click", () => (window.__pressed = wanted), { once: true });
      return el.contains(document.elementFromPoint(p.x, p.y));
    }, [point, id]),
  ).toBe(true);
  return point;
}

for (const [id, seen] of [["btn-save-image", 8], ["btn-save-image", 16], ["btn-tool-link", 10], ["btn-info-select", 16]]) {
  test(`a press on the ${seen} px that are seen of an entry works: ${id}`, async ({ page }) => {
    await open(page);
    await patient(page, { name: LONG });
    const { x, y } = await halfSeen(page, id, seen);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await look(page); // three frames: as long as a person presses, at least
    await page.mouse.up();
    expect(await page.evaluate(() => window.__pressed)).toBe(id);
    if (id !== "btn-info-select") return;
    await expect(page.locator(`#viewer #${id}`)).toHaveClass(/open/); // its own menu, and all of the entry
    await look(page);
    const bottom = await page.locator(`#viewer #${id}`).evaluate((el) => el.getBoundingClientRect().bottom);
    const edge = await page.locator("#viewer #toolbar-more-panel").evaluate((el) => el.getBoundingClientRect().bottom);
    expect(bottom).toBeLessThanOrEqual(edge);
  });
}

test.describe("by touch", () => {
  test.use({ hasTouch: true });
  test("a tap on what is seen of an entry works", async ({ page }) => {
    await open(page);
    await patient(page, { name: LONG });
    const { x, y } = await halfSeen(page, "btn-save-image", 12);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await look(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => page.evaluate(() => window.__pressed)).toBe("btn-save-image");
  });

  test("a finger scrolls More tools, and presses nothing on the way", async ({ page }) => {
    await open(page);
    await patient(page, { name: LONG });
    await page.setViewportSize({ width: 1280, height: 400 });
    await look(page);
    await page.locator("#viewer #btn-toolbar-more").tap();
    const entry = await page.locator("#viewer #btn-transform-select").boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const send = (type, y) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === null ? [] : [{ x: entry.x + 60, y }] });
    await send("touchStart", entry.y + 18);
    for (let i = 1; i <= 8; i += 1) await send("touchMove", entry.y + 18 - i * 10);
    await send("touchEnd", null);
    const panel = page.locator("#viewer #toolbar-more-panel");
    await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(40);
    await expect(panel).toBeVisible();
    await expect(page.locator("#viewer #btn-transform-select")).not.toHaveClass(/open/);
    await page.waitForTimeout(600); // a tap at once after the drag would be part of the same gesture
    await page.locator("#viewer #btn-transform-select .dropdown-toggle").tap();
    await expect(page.locator("#viewer #btn-transform-select")).toHaveClass(/open/);
  });
});

test("what left the bar is in the metadata", async ({ page }) => {
  await open(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await look(page);
  await page.evaluate(() => document.querySelector("#viewer #btn-show-metadata").click());
  const text = page.locator("#viewer #instance-metadata-modal");
  for (const value of [SHORT, "SYN-A", "19700101", "ACC-LOCAL"]) await expect(text).toContainText(value);
});

for (const { what, style } of [
  { what: "drawn smaller", style: { transform: "scale(0.8)", transformOrigin: "0 0" } },
  { what: "zoomed", style: { zoom: "1.25" } },
  { what: "turned", style: { transform: "rotate(90deg)", transformOrigin: "50% 50%" } },
]) {
  test(`${what}, the name and the ID can be read too`, async ({ page }) => {
    await open(page);
    for (const given of [{ name: SHORT }, { name: LONG }]) {
      await patient(page, given);
      for (const width of [700, 1024, 1280]) {
        await page.evaluate(
          (s) => Object.assign(document.getElementById("viewer").style, s),
          { ...style, width: `${width}px`, height: "700px" },
        );
        const bar = await look(page);
        // What is over what is asked of the straight one only.
        expectPatient(`${what}, ${width} px`, what === "turned" ? { ...bar, wrong: [] } : bar, given);
        if (given.name === SHORT) expect(bar.seen.name.all).toBe(true);
      }
    }
  });
}

test("another screen's bar shows the name and the ID at its own width", async ({ page, context }) => {
  await stationPage(page, { screens: ["2"] });
  await openOn(page, "A");
  const popup = await surfacePage(context, "2");
  await showsImage(popup);
  for (const given of [{ name: SHORT }, { name: LONG }, { name: LONG, id: LONG_ID }, { name: RTL_LONG }]) {
    await patient(page, given);
    // As when the study's header was read again: the window's own line says it too.
    await page.evaluate((studyInstanceUID) => {
      document.dispatchEvent(new CustomEvent("dv:study-metadata-changed", { detail: { studyInstanceUID } }));
    }, FIRST);
    await expect(popup.locator("[data-meta=name] .meta-value")).toHaveText(given.name);
    for (const width of [400, 700, 1024, 1280, 1920]) {
      await popup.setViewportSize({ width, height: 500 });
      const bar = await look(popup);
      expectPatient(`another screen, ${width} px`, bar, given);
      expectBeginning(`another screen, ${width} px`, bar.seen.name, given.name);
      expectBeginning(`another screen, ${width} px`, bar.seen.id, given.id || "SYN-A");
      // What the toolbar doesn't show in full the window says in a line of its own.
      const whole = ["name", "id", "dob"].every((field) => bar.seen[field] && bar.seen[field].all);
      const line = popup.locator(".surface-patient");
      await expect(line).toBeVisible({ visible: !whole });
      if (whole) continue;
      await expect(line).toContainText(given.name);
      const cut = await line.evaluate((el) => el.scrollWidth > el.clientWidth);
      expect({ width, name: given.name, cut }).toEqual({ width, name: given.name, cut: false });
    }
  }
  await popup.setViewportSize({ width: 1024, height: 500 });
  await look(popup);
  await popup.locator("#btn-toolbar-more").click();
  expect(await expectReached(popup, "another screen")).toBeGreaterThan(7);
});
