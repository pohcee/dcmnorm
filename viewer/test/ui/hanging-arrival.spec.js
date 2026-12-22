const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");

// A screening study with tomosynthesis and its prior, from a host's storage that lists every instance at once and has their
// headers (and bytes) a few at a time, the series that the protocol names last. Every pane is looked at every 20 ms from the
// moment the viewer is mounted: each one only ever shows the series that its protocol names, and a pane kept for something
// still to come (the prior, its series) never says how much of the open study has come.

const KINDS = ["2D", "C-VIEW", "TOMO"];
const VIEWS = [["R", "CC"], ["R", "MLO"], ["L", "CC"], ["L", "MLO"]];

async function setUp(page, { batch = 4, every = 250, relatedAfter = 400 } = {}) {
  await storagePage(page, { list: false });
  await page.evaluate(({ KINDS, VIEWS, batch, every, relatedAfter }) => {
    const s = window.__s;
    const { synthetic } = s;
    const one = (vr, value) => ({ vr, Value: [value] });
    // Study n: a 2D, a synthesized 2D and a tomo image of each side and view, each series one image of its own grey level.
    const study = (n, date) => {
      const studyUid = synthetic.uid(n);
      const objects = [];
      KINDS.forEach((kind, k) => VIEWS.forEach(([side, view], v) => {
        const number = 4 * k + v + 1;
        const image = synthetic.syntheticImage({ study: studyUid, series: synthetic.uid(n, number), sop: synthetic.uid(n, number, 1), seriesNumber: number, seriesDescription: `${kind} ${side} ${view}`, levels: [20 + 15 * number], date, description: "MG SCREENING TOMO" });
        objects.push(s.variant(image, { "00080060": one("CS", "MG"), "00200062": one("CS", side), "00185101": one("CS", view), "00180015": one("CS", "BREAST") }));
      }));
      const named = (o) => /^TOMO .* MLO$/.test(o.header["0008103E"].Value[0]);
      const summary = { ...synthetic.summaryOf(studyUid, objects), modalities: ["MG"], bodyParts: ["BREAST"] };
      const handle = n === 1 ? s.study : s.storage.study(studyUid);
      handle.describe(summary);
      const out = { studyUid, objects, handle, summary, want: (side) => objects.find((o) => named(o) && o.header["00200062"].Value[0] === side).series };
      // Every instance is listed, with no header yet; from the viewer's first look at the study on, `batch` of them have their
      // header and bytes every `every` ms, the series that the protocol names last.
      out.feed = () => {
        const order = [...out.objects.filter((o) => !named(o)), ...out.objects.filter(named)];
        handle.list(order, { header: false, listing: "complete", summary });
        let started = false;
        handle.before = async (call) => {
          if (call !== "snapshot" || started) return;
          started = true;
          for (let at = 0; at < order.length; at += batch) {
            setTimeout(async () => {
              const some = order.slice(at, at + batch);
              for (const o of some) handle.header(o.sop);
              await handle.arriveTogether(some.map((o) => o.sop));
            }, (at / batch + 1) * every);
          }
        };
      };
      return out;
    };
    s.current = study(1, "20261101");
    s.prior = study(2, "20251101");
    s.storage.relate(s.current.studyUid, new Promise((resolve) => setTimeout(() => resolve([s.prior.summary]), relatedAfter)));
    s.protocol = {
      id: "personal:tomo-mlo", name: "Tomo MLO compare", scope: "personal", enabled: true, auto: true, match: { modalities: ["MG"] },
      layout: "2x2", link: false,
      panes: [["prior", "R"], ["prior", "L"], ["current", "R"], ["current", "L"]].map(([which, side]) => ({ study: which, modality: "MG", laterality: side, viewPosition: "MLO", descriptions: ["TOMO"] })),
    };
    s.store = { load: async () => [s.protocol], list: () => [s.protocol], on: () => () => {}, refresh: async () => {} };
    s.wanted = [s.prior.want("R"), s.prior.want("L"), s.current.want("R"), s.current.want("L")];
  }, { KINDS, VIEWS, batch, every, relatedAfter });
}

// Opens the study with every pane looked at every 20 ms, as the headers of both studies begin to come.
async function openWatched(page) {
  await page.evaluate(async () => {
    const s = window.__s;
    s.current.feed();
    s.prior.feed();
    s.seen = [[], [], [], []];
    s.said = new Set();
    s.watch = setInterval(() => {
      const panes = window.DV && window.DV.viewportGrid ? window.DV.viewportGrid.controllers : [];
      panes.slice(0, 4).forEach((pane, i) => {
        const series = pane.selectedSeries && pane.selectedSeries.seriesInstanceUID;
        if (series && s.seen[i][s.seen[i].length - 1] !== series) {
          s.seen[i].push(series);
          // How many of the open study's series were known when the pane got it.
          const entry = window.DV.viewportGrid.studyStore.getEntry(s.current.studyUid);
          s.knownThen = s.knownThen || [[], [], [], []];
          s.knownThen[i].push(entry ? entry.seriesList.length : 0);
        }
        const label = pane.$root && pane.$root.find(".hud-arrival");
        if (pane.isReserved && label && label.length && !label.prop("hidden") && label.text()) s.said.add(`${i}: ${label.text()}`);
      });
    }, 20);
    await s.open({ plugins: { protocolStore: s.store } });
  });
}

for (const [rate, relatedAfter] of [[1, 400], [4, 400], [1, 3000]]) {
  const how = [rate > 1 ? `at a CPU ${rate} times slower` : "", relatedAfter > 1000 ? "the prior found after the open study is hung" : ""].filter(Boolean).join(", ");
  test(`headers that come a few at a time: every pane only ever shows its protocol's series${how ? `, ${how}` : ""}`, async ({ page }) => {
    if (rate > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    }
    await setUp(page, { relatedAfter });
    await openWatched(page);
    const wanted = await page.evaluate(() => window.__s.wanted);
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.slice(0, 4).map((c) => (c.selectedSeries ? c.selectedSeries.seriesInstanceUID : null))), { timeout: 20000 }).toEqual(wanted);
    // A little longer: nothing takes their place.
    await page.waitForTimeout(500);
    const { seen, said } = await page.evaluate(() => {
      const s = window.__s;
      clearInterval(s.watch);
      return { seen: s.seen, said: [...s.said] };
    });
    expect(seen).toEqual(wanted.map((series) => [series]));
    expect(said).toEqual([]);
    await page.evaluate(() => window.__s.session.close());
  });
}

test("the series that a pane is for isn't in the study: the pane stays dark until the study's series are all here, then falls back", async ({ page }) => {
  await setUp(page, { every: 400 });
  // The current study's tomo L MLO is a tomo L CC: no series is what the last pane names.
  await page.evaluate(() => {
    const s = window.__s;
    const lMlo = s.current.objects.find((o) => o.series === s.current.want("L"));
    const other = s.variant(lMlo, { "00185101": { vr: "CS", Value: ["CC"] }, "0008103E": { vr: "LO", Value: ["TOMO L CC 2"] } });
    s.current.objects = s.current.objects.map((o) => (o === lMlo ? other : o));
  });
  await openWatched(page);
  const wantedR = await page.evaluate(() => window.__s.wanted[2]);
  await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers[2]?.selectedSeries?.seriesInstanceUID), { timeout: 20000 }).toBe(wantedR);
  // Falls back, but not before the study's series are all known.
  await expect.poll(() => page.evaluate(() => !!window.DV.viewportGrid.controllers[3]?.selectedSeries), { timeout: 20000 }).toBe(true);
  const { seen, knownThen, all } = await page.evaluate(() => {
    const s = window.__s;
    clearInterval(s.watch);
    return { seen: s.seen[3], knownThen: s.knownThen[3], all: s.current.objects.length };
  });
  expect(seen.length).toBe(1);
  expect(knownThen).toEqual([all]);
  await page.evaluate(() => window.__s.session.close());
});
