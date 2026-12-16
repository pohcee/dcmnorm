// A host that loses, repeats, merges and delays events while it lists, delivers, replaces, withdraws, corrects and fails objects at
// random, against a model of what is stored: what the source answers and says is compared with the model all the while and,
// once the host has come to rest, as a whole. Its store of prepared assets takes what the viewer makes and gives whatever it
// has, also what is out of date, sooner or later; a second viewer then opens the study from it. The seed is in every message; DV_SEEDS=from-to runs others.
const test = require("node:test");
const assert = require("node:assert/strict");

const [FROM, TO] = (process.env.DV_SEEDS || "1-10").split("-").map(Number);
const STEPS = 45;
const HTJ2K = "1.2.840.10008.1.2.4.201";
let K;
let T;
let R;
const open = new Set();
test.afterEach(() => open.forEach((source) => source.close()));
test.before(async () => {
  K = await import("./storage-kit.mjs");
  T = await import("../src/testing/synthetic.js");
  R = await import("../src/testing/random.js");
});

// What the storage holds, by content name: `c<n>` of an object -> its levels.
class Model {
  constructor(study) {
    this.study = study;
    this.levels = new Map(); // `${sop} c<n>` -> levels
    this.patient = new Map(); // `${sop} h<n>` -> the patient's name in that header
    this.whole = new Map(); // revision -> whether the study was complete then
    this.hurt = new Set(); // sops that had a damaged part
  }

  note() {
    const { study } = this;
    for (const item of study.items.values()) {
      this.levels.set(`${item.state.sop} c${item.content}`, item.object.levels);
      this.patient.set(`${item.state.sop} ${item.state.headerContent}`, item.given["00100010"].Value[0].Alphabetic);
    }
    const states = study.states();
    this.whole.set(study.revision, study.listing === "complete" && states.every((s) => s.bytes === "complete" || s.bytes === "removed"));
  }
}

async function play(seed) {
  const random = R.seeded(seed);
  const studyUid = T.uid(700 + seed);
  let next = 0;
  const fresh = (series, frames, sop) => {
    next += 1;
    const object = T.syntheticImage({ study: studyUid, series: T.uid(700 + seed, series), sop: sop || T.uid(700 + seed, series, next), number: next, seriesNumber: series, rows: 12, cols: 12, levels: Array.from({ length: frames }, () => 1 + random.int(254)) });
    // One whose decoded frames are worth storing, or one that isn't.
    return random.chance(0.6) ? { ...object, ...K.objectOf(K.wasm.transcode(object.bytes, HTJ2K)) } : object;
  };
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  const model = new Model(study);
  // Every change passes here, so the model knows each revision before the viewer can hear of it.
  study.deliver = (event, send) => {
    model.note();
    if (random.chance(0.3)) return; // lost (or merged into the next)
    const wait = random.chance(0.5) ? 0 : random.int(25);
    setTimeout(send, wait, event);
    if (random.chance(0.2)) setTimeout(send, wait + random.int(30), event);
  };
  study.before = () => (random.chance(0.3) ? K.tick(random.int(6)) : undefined);
  Object.assign(study.prepared, { takes: true, careless: true, before: () => (random.chance(0.4) ? K.tick(random.int(12)) : undefined) });
  model.note();
  study.list([fresh(1, 1), fresh(1, 1), fresh(2, 4)], { header: random.chance(0.7), summary: { studyInstanceUID: studyUid, modalities: ["CT"] } });
  model.note();

  const source = K.openSource(storage, studyUid, { timing: { poll: 20, layout: 60, again: 5, prepared: 8 } });
  open.add(source);
  const say = (text) => `seed ${seed}: ${text}`;
  const problems = [];
  const check = (ok, text) => ok || problems.push(say(text()));
  const catalog = () => source._openLink(studyUid).catalog;
  const neverTooWhole = () => {
    if (source.closed || !source._openLink(studyUid)) return;
    const state = source.studyState(studyUid);
    if (state.done) check(model.whole.get(catalog().revision) === true, () => `complete at revision ${catalog().revision}, the stored study was not`);
  };
  source.on("studychanged", neverTooWhole);
  await source.ready;

  const asked = [];
  const ask = () => {
    const item = random.pick([...study.items.values()]);
    const { sop, frames } = item.object;
    const k = random.int(frames);
    const request = K.image(source, item.object, k).then(
      (answer) => {
        const entry = catalog().entries.get(sop);
        const levels = model.levels.get(`${sop} ${entry.state.content}`);
        const level = K.middle(answer);
        if (model.hurt.has(sop) && entry.state.bytes === "partial") return;
        check(levels && level === levels[k], () => `${sop} frame ${k}: ${level}, its content ${entry.state.content} has ${levels}`);
      },
      (error) => check(["DV_STORAGE_FAILED", "DV_DATA_DAMAGED", "LOCAL_SOURCE_CLOSED", "CANCELLED"].includes(error.code) || /not present/.test(error.message), () => `${sop}: ${error.code} ${error.stack}`)
    );
    asked.push(request);
  };

  for (let step = 0; step < STEPS; step += 1) {
    const items = [...study.items.values()].filter((i) => i.state.bytes !== "removed");
    const item = random.pick(items);
    const { sop, series, size, frames } = item.object;
    const here = item.state.bytes === "complete" ? size : item.state.available || 0;
    const what = random.next();
    if (what < 0.4) {
      const damaged = random.chance(0.15) && here < size;
      if (damaged) model.hurt.add(sop);
      const to = damaged ? here + random.int(size - here) : random.chance(0.5) ? size : here + random.int(size - here + 1);
      if (here < to) await study.arrive(sop, to, { damaged });
      // A damaged part is found out and taken back before the object is called whole.
      if (damaged) {
        ask();
        await K.tick(random.int(20));
        study.withdraw(sop, here);
      }
    } else if (what < 0.48) study.replace(fresh(Number(series.split(".").at(-1)), frames, sop));
    else if (what < 0.54) study.withdraw(sop, random.int(here + 1));
    else if (what < 0.6) study.fail(sop, { message: `broken ${step}` });
    else if (what < 0.63 && items.length > 2) study.remove(sop);
    else if (what < 0.7) study.header(sop, T.corrected(item.given, { "00100010": `SYNTHETIC^N${step}` }));
    else if (what < 0.78) study.list([fresh(1 + random.int(3), random.chance(0.5) ? 1 : 3)], { header: random.chance(0.6) });
    else if (what < 0.82) study.listed(random.chance(0.7) ? "complete" : "partial");
    else if (what < 0.86) study.forget();
    else ask();
    neverTooWhole();
    if (random.chance(0.6)) await K.tick(random.int(15));
  }

  // At rest: everything arrives but what failed for good; no event says so.
  for (const item of study.items.values()) if (["none", "partial"].includes(item.state.bytes)) await study.arrive(item.object.sop);
  study.listed();
  if (random.chance(0.5)) for (const item of study.items.values()) if (item.state.bytes === "failed") await study.arrive(item.object.sop);
  model.note();
  const states = study.states();
  const bytes = new Map(states.map((s) => [s.sop, s.bytes]));
  await K.until(() => catalog().revision === study.revision && states.every((s) => (source.instanceState(studyUid, s.sop) || {}).state === s.bytes), say("the source's states are the storage's")).catch((error) => {
    const seen = states.map((s) => `${s.sop.slice(-8)} ${s.bytes}/${JSON.stringify(source.instanceState(studyUid, s.sop))}`);
    throw new Error(`${error.message}\n${seen.join("\n")}\n${problems.join("\n")}`);
  });
  await Promise.all(asked);
  assert.equal(source.studyState(studyUid).done, [...bytes.values()].every((b) => b !== "failed"), say("complete"));
  const metadata = await K.metadata(source, studyUid);
  const shown = new Map(metadata.series.flatMap((s) => s.instances.map((i) => [i.SOPInstanceUID, { series: s.SeriesInstanceUID, patient: i.PatientName }])));
  for (const item of study.items.values()) {
    const { sop, frames, levels } = item.object;
    if (item.state.bytes !== "complete") continue;
    assert.deepEqual(shown.get(sop), { series: item.state.series, patient: item.given["00100010"].Value[0].Alphabetic }, say(`the row of ${sop}`));
    for (let k = 0; k < frames; k += 1) assert.equal(K.middle(await K.image(source, item.object, k)), levels[k], say(`${sop} frame ${k} at rest`));
  }
  const note = (of) => Object.entries(of.preparedStats).forEach(([kind, n]) => { used[kind] = (used[kind] || 0) + n; });
  note(source);
  source.close();

  // Another viewer, from what is in the store now. Every third asset there is of something else.
  [...study.prepared.assets.values()].filter((_, i) => i % 3 === 0).forEach((asset) => study.prepared.add({ ...asset, from: asset.from.map((f) => ({ ...f, content: "c99" })), bytes: new ArrayBuffer(asset.bytes.byteLength) }));
  const second = K.openSource(storage, studyUid);
  open.add(second);
  await second.ready;
  for (const item of study.items.values()) {
    const { sop, frames, levels } = item.object;
    if (item.state.bytes !== "complete") continue;
    for (let k = 0; k < frames; k += 1) assert.equal(K.middle(await K.image(second, item.object, k)), levels[k], say(`${sop} frame ${k} opened again`));
    const rows = (await K.metadata(second, studyUid)).series.flatMap((s) => s.instances);
    assert.equal(rows.find((i) => i.SOPInstanceUID === sop).PatientName, item.given["00100010"].Value[0].Alphabetic, say(`the row of ${sop} opened again`));
  }
  note(second);
  second.close();
  await K.tick(20);
  assert.equal(storage.disk.openHandles(), 0, say("no file is open"));
  assert.deepEqual(problems, []);
}

const used = {}; // of the prepared assets, over all seeds

test("whatever is lost, repeated, merged or late: never a wrong picture, never complete too early, and right in the end", { timeout: 120000 }, async () => {
  for (let seed = FROM; seed <= TO; seed += 1) await play(seed);
  if (TO - FROM >= 9) for (const kind of ["index", "frames", "refused"]) assert.ok(used[kind] > 0, `no ${kind} in any of them: ${JSON.stringify(used)}`);
});
