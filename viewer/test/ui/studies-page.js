const { storagePage } = require("./storage-page");
const { addStation } = require("./station");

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

module.exports = { ready, withSink };
