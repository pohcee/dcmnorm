const { test, expect } = require("./fixtures");
const { storagePage } = require("./storage-page");
const { addStation, surfacePage } = require("./station");

// The patient's details of the open study and of a prior, corrected at random: what is said of the prior in a pane of the
// page, on another screen and in the list of studies follows from what both say now (docs/viewer.md, "A study from the host's storage"). DV_SEEDS="1-20" runs other seeds; a failure names its seed and its steps.

const SEEDS = (() => {
  const [from, to = from] = (process.env.DV_SEEDS || "1-2").split("-").map(Number);
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
})();
const STEPS = 20;

function random(seed) {
  let a = (seed + 500) * 0x9e3779b1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// null: the header doesn't have it at all.
const VALUES = {
  name: ["SYNTHETIC^ALPHA", "synthetic^alpha^", "OTHER^BETA", "", null],
  id: ["SYN-90", "SYN-90", "NEW-11", "", null],
  born: ["19600101", "19600101", "19710203", "", null],
  issuer: ["SITE-A", "SITE-B", "", null, null],
};

// What has to be said of `prior` beside `open`: what differs, what it doesn't say, and each with both values.
function rule(open, prior) {
  const plain = (text) => (text || "").toUpperCase().replace(/\^+$/, "");
  const differs = [];
  const unsaid = [];
  const items = [];
  for (const [field, said] of [["id", "Patient ID"], ["born", "birth date"], ["name", "name"]]) {
    const [a, b] = [plain(open[field]), plain(prior[field])];
    if ((b && a !== b) || (a && !b)) items.push([said, open[field] || "Not given", prior[field] || "Not given"]);
    if (b && a !== b) differs.push(said);
    else if (field === "id" && open.issuer && prior.issuer && open.issuer !== prior.issuer) {
      differs.push("issuer of the Patient ID");
      items.splice(items.length - (a && !b ? 1 : 0), 0, ["issuer of the Patient ID", open.issuer, prior.issuer]);
    }
    if (a && !b) unsaid.push(said);
  }
  return { differs: differs.join(", "), unsaid: unsaid.join(", "), items };
}

for (const seed of SEEDS) {
  test(`patient details corrected at random in the open study and in a prior, seed ${seed}`, async ({ page }) => {
    test.setTimeout(180000);
    const next = random(seed);
    const of = (list) => list[Math.floor(next() * list.length)];
    await page.setViewportSize({ width: 1600, height: 900 });
    await storagePage(page);
    await addStation(page, { screens: ["2"] });
    await page.evaluate(async () => {
      const s = window.__s;
      await s.arrive(s.made.objects.map((o) => o.sop));
      const made = s.synthetic.syntheticStudy(2, { date: "20240305" });
      const study = s.storage.study(made.studyUid);
      const summary = s.synthetic.summaryOf(made.studyUid, made.objects);
      study.list(made.objects, { listing: "complete", summary });
      s.storage.relate(s.made.studyUid, [summary]);
      await study.arriveTogether(made.objects.map((o) => o.sop));
      await s.open({ station: window.__station.host });
      const both = { open: { made: s.made, study: s.study }, prior: { made, study } };
      s.correct = (which, { name, id, born, issuer }) => {
        const { made: m, study: st } = both[which];
        const tag = (vr, value) => (value ? { vr, Value: [vr === "PN" ? { Alphabetic: value } : value] } : { vr });
        const given = { "00100010": ["PN", name], "00100020": ["LO", id], "00100021": ["LO", issuer], "00100030": ["DA", born] };
        const { deliver } = st;
        st.deliver = () => {};
        for (const o of m.objects) {
          const header = { ...o.header };
          for (const [key, [vr, value]] of Object.entries(given)) {
            if (value === null) delete header[key];
            else header[key] = tag(vr, value);
          }
          st.header(o.sop, header);
        }
        st.deliver = deliver;
        st.describe({ patientName: name || "", patientId: id || "", patientBirthDate: born || "" });
      };
    });
    const other = await surfacePage(page.context(), "2");
    await expect.poll(() => page.evaluate(() => window.DV.viewportGrid.controllers.length)).toBeGreaterThan(1);
    await page.evaluate(async () => {
      const grid = window.DV.viewportGrid;
      const prior = (await window.__s.storage.related(window.__s.made.studyUid))[0].studyInstanceUID;
      await grid.studyStore.getOrLoadStudy(prior);
      grid.setLayout("1x2", { autoFill: false });
      const last = grid.surfaceControllers("main")[1];
      for (const c of [last, grid.controllers.find((one) => one.surfaceId !== "main")]) await grid.activateSeriesInPane(grid.controllers.indexOf(c), prior, 0);
    });
    const places = {
      "the pane": page.locator("#viewer .viewport-pane .hud-patient").nth(1),
      "the other screen": other.locator(".viewport-pane .hud-patient").first(),
    };
    const now = { open: {}, prior: {} };
    const steps = [];
    for (let n = 0; n < STEPS; n += 1) {
      for (const which of n ? [of(["open", "prior"])] : ["open", "prior"]) {
        // One detail, or all of them.
        const fields = n && next() < 0.6 ? [of(Object.keys(VALUES))] : Object.keys(VALUES);
        for (const field of fields) now[which][field] = of(VALUES[field]);
        await page.evaluate(([w, details]) => window.__s.correct(w, details), [which, now[which]]);
        steps.push(`${which}: ${JSON.stringify(now[which])}`);
      }
      const { differs, unsaid, items } = rule(now.open, now.prior);
      const want = [...(differs ? [`Not as in the open study: ${differs}`] : []), ...(unsaid ? [`Not said in this study: ${unsaid}`] : [])];
      const read = async (where) => {
        const text = (await where.count()) && (await where.isVisible()) ? await where.innerText() : "";
        const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
        const said = lines.join(" ");
        const own = said.split(/Not (?:as in the open study|said in this study)/)[0];
        return {
          said: (said.match(/Not as in the open study: .*?(?= Not said|$)|Not said in this study: .*$/g) || []).map((line) => line.trim()),
          // Its own details stand there with a difference, and never the open study's.
          name: differs && now.prior.name ? own.toUpperCase().includes(now.prior.name.replace(/\^+$/, "").toUpperCase()) : true,
          id: differs && now.prior.id ? own.includes(`ID: ${now.prior.id}`) : !/ID: \S/.test(own),
        };
      };
      for (const [where, place] of Object.entries(places)) {
        await expect.poll(() => read(place), { timeout: 8000, message: `${where}, after ${steps.length} steps:\n${steps.slice(-4).join("\n")}` }).toEqual({ said: want, name: true, id: true });
      }
      // The list: a warning with each detail in its box, or the line of what the prior only lacks.
      const inList = () =>
        page.evaluate(() => {
          const visible = (selector) => [...document.querySelectorAll(`#viewer ${selector}`)].find((el) => el.offsetParent);
          const [line, button] = [visible(".study-panel-patient"), visible(".study-panel-warning")];
          if (button && button.getAttribute("aria-expanded") !== "true") button.click();
          const rows = [...document.querySelectorAll("#viewer .study-patient-box tbody tr")];
          return { line: line ? line.textContent.trim() : "", button: button ? button.textContent.trim() : "", rows: rows.map((row) => [...row.children].map((cell) => cell.textContent)) };
        });
      const rows = differs ? await page.evaluate((all) => all.map((row) => row.map((text) => (/^\d{8}$/.test(text) ? window.DVDateFormat.format(text) : text))), items) : [];
      const list = { line: differs ? "" : want.join(" "), button: differs ? "Patient details differ" : "", rows };
      await expect.poll(inList, { timeout: 8000, message: `the list, after ${steps.length} steps:\n${steps.slice(-4).join("\n")}` }).toEqual(list);
    }
  });
}
