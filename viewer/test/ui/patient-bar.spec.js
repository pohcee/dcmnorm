const { test, expect } = require("./fixtures");
const { hostPage, expectImage } = require("./host-page");
const { openSecondaryScreen } = require("./write-helpers");

// The patient's name and ID say whose images are on screen: they can be read at every width, beside any tools. The tools
// give way first (More tools), then the patient's other fields.

const FIRST = "1.2.826.0.1.3680043.10.1512.1";
const SHORT = "SYNTHETIC^ALPHA";
const LONG = `SYNTHETIC^${"LONGNAMED ".repeat(5)}PERSON`.slice(0, 64);
const WIDE = "W".repeat(64);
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
      seen[item.dataset.meta] = { chars, all: !cut, title: value.title };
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
function expectPatient(at, bar, { name, id = "SYN-A" }) {
  expect({ at, wrong: bar.wrong }).toEqual({ at, wrong: [] });
  expect(bar.seen.name.chars, `${at}: characters of the name`).toBeGreaterThanOrEqual(readable(name.length));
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
      expect(bar.height, at).toBeLessThan(90); // two rows at most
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
  await page.evaluate(() => {
    document.querySelector("#viewer #multiframe-controls").style.display = "";
  });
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
  await open(page);
  await page.unrouteAll(); // the host's page is there; with a route, the other window's stylesheet never comes
  const popup = await openSecondaryScreen(page, context);
  // The look of the viewer there, as a station's screens get it.
  await page.evaluate(() => {
    const { doc } = window.__dvTestMirror;
    globalThis.DV.SurfaceManager.prototype._copyStyles.call({}, doc);
    doc.body.style.height = "400px";
  });
  await expect(popup.locator("#patient-info-bar")).toHaveCSS("display", "flex");
  for (const given of [{ name: SHORT }, { name: LONG }, { name: LONG, id: LONG_ID }]) {
    await patient(page, given);
    await expect(popup.locator("[data-meta=name] .meta-value")).toHaveText(given.name);
    for (const width of [700, 1024, 1280, 1920]) {
      await popup.setViewportSize({ width, height: 500 });
      expectPatient(`another screen, ${width} px`, await look(popup), given);
    }
  }
});
