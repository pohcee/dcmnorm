// A host with more than one screen, for the tests of the windows (docs/viewer-host-contract.md section 7): real windows
// that the host's page opens by name on src/surface/index.html, under a policy without 'unsafe-inline'.
//   stationPage(page, {screens, url})   hostPage() with window.__station beside __host; call it again to load the host's
//                                       page anew, with the windows there are. screens: the ids of the viewer screens
//       __station.host                  the HostStation for mount()'s `station`; __station.windows are its windows by id
//       __station.set(screens)          other screens from now on, which onScreensChanged's listeners hear of
//       __station.blocked               ids whose windows don't open
//       __station.delay                 milliseconds before a window is there
//   addStation(page, {screens, url})    the same beside the page that is loaded (storage-page.js's)
//   openOn(page, patient, options)      mounts over that patient's files on the station, and waits for an image
//   surfacePage(context, id)            the Page of that screen's window
//   record(context)                     before the first page: every window notes what can be seen in it, frame by frame.
//                                       -> () => [{ t, window: "host" | "<screen>", patient: "A" | "B" | "AB" | "", image }]
//                                       in the order of t, one entry for each change. `image`: a pane shows one
//   shownIn(page)                       the same, now: { patient, image, covered, text }
const { test, expect } = require("./fixtures");
const { hostPage, expectImage, CSP } = require("./host-page");

const SURFACE = () => `${process.env.DV_UITEST_BASE}/src/surface/index.html`;

// In every page: what a person sees. innerText has nothing of what isn't displayed.
function look() {
  const text = document.body ? document.body.innerText : "";
  const patient = (/ALPHA|SYN-A\b/.test(text) ? "A" : "") + (/BRAVO|SYN-B\b/.test(text) ? "B" : "");
  const image = [...document.querySelectorAll(".viewer-gpu-canvas, .viewer-image")].some(
    (el) => el.getClientRects().length && el.getClientRects()[0].width > 0 && getComputedStyle(el).visibility !== "hidden",
  );
  const content = document.querySelector(".surface-content");
  return { patient, image, covered: !!content && content.getClientRects().length === 0, text };
}

async function record(context) {
  const seen = [];
  await context.exposeBinding("__seen", (source, entry) => {
    seen.push(entry);
  });
  await context.addInitScript(`(() => {
    const look = ${look.toString()};
    let last = "";
    const frame = () => {
      const { patient, image } = look();
      const key = patient + image;
      if (key !== last && window.__seen) {
        last = key;
        window.__seen({ t: performance.timeOrigin + performance.now(), window: (window.name || "host").replace("screen-", ""), patient, image });
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  })()`);
  return () => seen.slice().sort((a, b) => a.t - b.t);
}

function stationScript({ screens, url }) {
  const listeners = new Set();
  const all = (ids) => [
    { id: "desk", role: "primary", bounds: { left: 0, top: 0, width: 1440, height: 900 } },
    ...ids.map((id, i) => ({ id, role: "viewer", bounds: { left: 1440 * (i + 1), top: 0, width: 1000, height: 800 } })),
  ];
  const station = {
    windows: {},
    blocked: [],
    delay: 0,
    focused: 0,
    list: all(screens),
    set(ids) {
      this.list = all(ids);
      listeners.forEach((fn) => fn());
    },
    host: {
      screens: async () => station.list,
      openSurface: async (id) => {
        if (station.blocked.includes(id)) return null;
        if (station.delay) await new Promise((resolve) => setTimeout(resolve, station.delay));
        // By name: the window that is there already, as it is; a new one is empty.
        const w = window.open("", `screen-${id}`, "popup,width=1400,height=800");
        if (w.location.href === "about:blank") w.location.replace(url);
        station.windows[id] = w;
        return w;
      },
      focus: () => {
        station.focused += 1;
      },
      onScreensChanged: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
  };
  window.__station = station;
}

const routed = new WeakSet();

async function stationPage(page, options) {
  test.skip(!!process.env.DV_UITEST_SITE, "src/surface is not a part of a built site");
  await hostPage(page);
  await addStation(page, options);
}

async function addStation(page, { screens = ["2", "3"], url = SURFACE() } = {}) {
  const context = page.context();
  if (!routed.has(context)) {
    routed.add(context);
    await context.route(`**${SURFACE()}`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": CSP } });
    });
  }
  await page.evaluate(stationScript, { screens, url });
}

async function mountOn(page, patient = "A", options = {}) {
  await page.evaluate(
    async ([who, opts]) => {
      await window.__host.mount({ patient: who, station: window.__station.host, ...opts });
    },
    [patient, options],
  );
}

async function openOn(page, patient, options) {
  await mountOn(page, patient, options);
  await expectImage(page);
}

async function surfacePage(context, id) {
  let found = null;
  await expect
    .poll(async () => {
      for (const candidate of context.pages()) {
        const name = await candidate.evaluate(() => window.name).catch(() => "");
        if (name === `screen-${id}` && candidate.url().includes("/surface/")) found = candidate;
      }
      return !!found;
    })
    .toBe(true);
  return found;
}

const shownIn = (page) => page.evaluate(look);

const showsImage = (page, patient = "A", timeout = 30000) =>
  expect.poll(() => shownIn(page), { timeout }).toMatchObject({ patient, image: true, covered: false });
// Patient B has one series: the other screens say who it is over empty panes.
const showsPatient = (page, patient) =>
  expect.poll(() => shownIn(page)).toMatchObject({ patient, covered: false });
const blank = (page, timeout) =>
  expect.poll(() => shownIn(page), { timeout, intervals: [50] }).toMatchObject({ patient: "", image: false, covered: true });

// The owner, and the two surfaces once they show patient A.
async function threeScreens(page, context) {
  await stationPage(page);
  await openOn(page, "A");
  const two = await surfacePage(context, "2");
  const three = await surfacePage(context, "3");
  await showsImage(two);
  await showsImage(three);
  return { two, three };
}

module.exports = {
  stationPage, addStation, openOn, mountOn, surfacePage, record, shownIn, showsImage, showsPatient, blank, threeScreens, SURFACE,
};
