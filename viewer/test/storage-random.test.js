// A host that loses, repeats, merges and delays events and fails calls while it lists, delivers, replaces, withdraws, corrects,
// removes and fails objects at random, also between the state that it told and the file that it then gives, and moves the frames
// of one under the same content, against a model of what is stored: what the source answers and says is compared with the model
// all the while and, once the host has come to rest, as a whole. Its store of prepared assets takes what the viewer makes and
// gives whatever it has, also what is out of date, sooner or later; a second viewer then opens the study from it. The seed is
// in every message; DV_SEEDS=from-to runs others.
const test = require("node:test");
const assert = require("node:assert/strict");

const [FROM, TO] = (process.env.DV_SEEDS || "1-10").split("-").map(Number);
const STEPS = 45;
const HTJ2K = "1.2.840.10008.1.2.4.201";
const SIDE = 64; // of an image with several frames: large enough for a part of it to be read by itself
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
    this.number = new Map(); // `${sop} c<n>` -> its place in its series
    this.hurt = new Set(); // sops that had a damaged part, or whose frames were moved
    this.told = new Set(); // `${sop} c<n>` that the host called whole
  }

  note() {
    const { study } = this;
    for (const item of study.items.values()) {
      this.levels.set(`${item.state.sop} c${item.content}`, item.object.levels);
      if (item.state.bytes === "complete") this.told.add(`${item.state.sop} c${item.content}`);
      this.number.set(`${item.state.sop} c${item.content}`, Number(item.object.header["00200013"].Value[0]));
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
  // Every correction of the patient is a generation, in its name and in its ID: G<n>.
  let generation = 0;
  let patient = { name: "SYNTHETIC^G0", id: "SYN-90", birthDate: "19700101", sex: "O" };
  const generationOf = (text) => Number((/G(\d+)/.exec(text) || [0, 0])[1]);
  const fresh = (series, frames, sop, unsized) => {
    next += 1;
    // Some hosts don't know the size of an object before it is whole.
    const isUnsized = unsized === undefined ? random.chance(0.5) : unsized;
    const side = frames > 1 ? SIDE : 12;
    const made = T.syntheticImage({ patient, study: studyUid, series: T.uid(700 + seed, series), sop: sop || T.uid(700 + seed, series, next), number: next, seriesNumber: series, rows: side, cols: side, levels: Array.from({ length: frames }, () => 1 + random.int(254)) });
    // One whose decoded frames are worth storing, or one that isn't. Never one whose frames may be moved.
    const packed = !(isUnsized && frames > 1) && random.chance(0.6) ? K.objectOf(K.wasm.transcode(made.bytes, HTJ2K)) : {};
    return { ...made, ...packed, ...(isUnsized ? { size: undefined } : {}), padding: 0 };
  };
  // Other bytes of the same images, with their frames elsewhere, under the content that was told of: only of an object that was
  // never called whole, the one case that the host needn't tell by its content.
  const moveFrames = (item) => {
    const { object } = item;
    study.withdraw(object.sop, 0);
    const padding = object.padding + 100 + random.int(300);
    const own = (tag) => object.header[tag].Value[0];
    const made = T.syntheticImage({ study: studyUid, series: object.series, sop: object.sop, number: Number(own("00200013")), seriesNumber: Number(own("00200011")), rows: SIDE, cols: SIDE, levels: object.levels, padding, patient: { ...patient, name: own("00100010").Alphabetic, id: own("00100020") } });
    item.object = { ...made, size: undefined, padding };
    model.hurt.add(object.sop);
  };
  const storage = K.createFakeStorage();
  const study = storage.study(studyUid);
  const model = new Model(study);
  const idOf = new Map([[patient.id, 0]]); // the last generation that has the ID
  // Every change passes here, so the model knows each revision before the viewer can hear of it.
  study.deliver = (event, send) => {
    model.note();
    if (random.chance(0.3)) return; // lost (or merged into the next)
    const wait = random.chance(0.5) ? 0 : random.int(25);
    setTimeout(send, wait, event);
    if (random.chance(0.2)) setTimeout(send, wait + random.int(30), event);
  };
  Object.assign(study.prepared, { takes: true, careless: true, before: () => (random.chance(0.4) ? K.tick(random.int(12)) : undefined) });
  let faults = true;
  study.before = async (call) => {
    if (random.chance(0.3)) await K.tick(random.int(6));
    if (!faults) return;
    if (call !== "open" && random.chance(0.06)) throw new Error("busy");
    // A part is taken back after the state was told and before the file is given.
    if (call !== "readable" || !random.chance(0.06)) return;
    const held = [...study.items.values()].filter((i) => i.state.bytes === "complete");
    if (held.length) withdraw(random.pick(held), random.next());
  };
  const withdraw = (item, part) => study.withdraw(item.object.sop, Math.floor(part * (item.state.bytes === "complete" ? item.object.bytes.length : item.state.available || 0)));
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
  // Once a correction was read, the old name or ID never stands in its place again: in the study and its series once the summary
  // has it, in a row once it has shown it.
  const shownOf = new Map();
  const neverTheOld = () => {
    if (source.closed || !source._openLink(studyUid)) return;
    const { metadata } = source._load(studyUid);
    const { summary } = catalog();
    // [generation of the name, the last generation that has the ID]; what isn't said isn't old.
    const of = (name, id) => [name ? generationOf(name) : Infinity, id ? idOf.get(id) : Infinity];
    const asNewAs = (shown, known) => shown.every((g, i) => g >= known[i] || known[i] === Infinity);
    for (const o of [metadata, ...metadata.series]) check(asNewAs(of(o.PatientName, o.PatientID), of(summary.patientName, summary.patientId)), () => `${o.PatientName} ${o.PatientID} in the study or a series, the summary had ${summary.patientName} ${summary.patientId}`);
    for (const row of metadata.series.flatMap((s) => s.instances)) {
      if (catalog().entries.get(row.SOPInstanceUID).state.bytes === "removed") continue;
      const before = shownOf.get(row.SOPInstanceUID);
      if (before) check(asNewAs(of(row.PatientName, row.PatientID), of(before.PatientName, before.PatientID)), () => `${row.PatientName} ${row.PatientID} in the row of ${row.SOPInstanceUID}, which had ${before.PatientName} ${before.PatientID}`);
      shownOf.set(row.SOPInstanceUID, row);
    }
  };
  source.on("studychanged", neverTooWhole);
  source.on("studychanged", neverTheOld);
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
  // What a whole series has now, by the storage: the level of each of its images that wasn't removed, in order.
  const levelsOf = (entries) => entries.map((e) => ({ at: model.number.get(`${e.sop} ${e.state.content}`), levels: model.levels.get(`${e.sop} ${e.state.content}`) })).sort((a, b) => a.at - b.at).flatMap((e) => e.levels);
  const askSeries = () => {
    const series = T.uid(700 + seed, random.pick([1, 3]));
    const volume = random.chance(0.6);
    const left = () => catalog().seriesEntries(series).filter((e) => e.state.bytes !== "removed");
    const sops = left().map((e) => e.sop);
    if (!sops.length) return;
    const payload = volume ? { seriesInstanceUID: series } : { sopInstanceUID: sops[0], sopInstanceUIDs: sops };
    asked.push(source.wsRequest(volume ? "studies.mprVolumeTexture" : "studies.imageStackTexture", { studyInstanceUID: studyUid, ...payload }).then(
      (answer) => {
        const of = volume ? left() : sops.map((sop) => catalog().entries.get(sop));
        // Several frames without a place of their own are no slices: what a volume makes of them is not this test's.
        if (volume && of.some((e) => e.state.frames > 1)) return;
        const expected = volume ? levelsOf(of) : of.map((e) => (model.levels.get(`${e.sop} ${e.state.content}`) || [])[0]);
        const seen = Array.from({ length: volume ? answer.texture.depth : answer.frameCount }, (_, k) => K.middle(answer, k));
        const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
        const at = of.map((e) => model.number.get(`${e.sop} ${e.state.content}`)).sort((a, b) => a - b);
        if (volume && at.some((v, i) => i > 1 && v - at[i - 1] !== at[1] - at[0])) {
          // Slices that aren't evenly spaced are drawn between the images, in other samples: only the first is an image.
          check(Math.round(seen[0]) === expected[0] && seen.every((v) => v > Math.min(...expected) - 1 && v < Math.max(...expected) + 1), () => `volume of ${series}: ${seen}, between ${expected}`);
          return;
        }
        check(same(seen, expected) || (volume && same([...seen].reverse(), expected)), () => `${volume ? "volume" : "stack"} of ${series}: ${seen}, it has ${expected}`);
      },
      (error) => check(error.code || /not present|not image-renderable/.test(error.message), () => `series ${series}: ${error.stack}`)
    ));
  };

  for (let step = 0; step < STEPS; step += 1) {
    const items = [...study.items.values()].filter((i) => i.state.bytes !== "removed");
    const item = random.pick(items);
    const { sop, series, frames } = item.object;
    const size = item.object.bytes.length;
    const here = item.state.bytes === "complete" ? size : item.state.available || 0;
    const what = random.next();
    if (what < 0.33) {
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
    } else if (what < 0.39) study.replace(fresh(Number(series.split(".").at(-1)), frames, sop));
    else if (what < 0.44) study.withdraw(sop, random.int(here + 1));
    else if (what < 0.48) study.fail(sop, { message: `broken ${step}` });
    else if (what < 0.51 && items.length > 2) study.remove(sop);
    else if (what < 0.56) study.header(sop, T.corrected(item.given, { "00100010": `SYNTHETIC^G${generation}N${step}` }));
    else if (what < 0.62) {
      // The patient is corrected, in every header and in the summary, in either order; the removed ones keep the old name.
      generation += 1;
      patient = { ...patient, name: `SYNTHETIC^G${generation}P${step}`, id: random.chance(0.5) ? `SYN-G${generation}` : patient.id };
      idOf.set(patient.id, generation);
      const first = random.chance(0.5);
      const said = { patientName: patient.name, ...(random.chance(0.8) || study.summary.patientId ? { patientId: patient.id } : {}) };
      if (first) study.describe(said);
      for (const i of items) study.header(i.object.sop, T.corrected(i.given, { "00100010": patient.name, "00100020": patient.id }));
      if (!first) study.describe(said);
    } else if (what < 0.74) {
      const movable = items.filter((i) => ["none", "partial"].includes(i.state.bytes) && i.state.size === undefined && i.object.frames > 1 && !model.told.has(`${i.object.sop} c${i.content}`));
      if (!movable.length) study.list([fresh(2, 4, undefined, true)], { header: random.chance(0.8) });
      else {
        const moved = random.pick(movable);
        // Some of its frames are here first, for long enough to be read.
        const some = moved.object.bytes.length - 2 * SIDE * SIDE * (1 + random.int(moved.object.frames - 1));
        if (!((moved.state.available || 0) >= some)) await study.arrive(moved.object.sop, some);
        await K.tick(random.int(25));
        // Often told of once, when the other bytes are there.
        const { deliver } = study;
        if (random.chance(0.7)) study.deliver = () => model.note();
        moveFrames(moved);
        study.deliver = deliver;
        await study.arrive(moved.object.sop, random.chance(0.7) ? undefined : random.int(moved.object.bytes.length));
      }
    }
    else if (what < 0.78) study.list([fresh(1 + random.int(3), random.chance(0.5) ? 1 : 3)], { header: random.chance(0.6) });
    else if (what < 0.82) study.listed(random.chance(0.7) ? "complete" : "partial");
    else if (what < 0.86) study.forget();
    else if (what < 0.91) askSeries();
    else ask();
    neverTooWhole();
    neverTheOld();
    if (random.chance(0.6)) await K.tick(random.int(15));
  }

  // At rest: everything arrives but what failed for good; no event says so.
  faults = false;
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
  // Nothing says a name that only a removed image had, or a header that was corrected.
  const names = new Set([study.summary.patientName, ...[...study.items.values()].filter((i) => i.state.bytes !== "removed").map((i) => i.given["00100010"].Value[0].Alphabetic)]);
  neverTheOld();
  for (const name of JSON.stringify(metadata).match(/SYNTHETIC\^\w+/g) || []) assert.ok(names.has(name), say(`${name} is shown, the study has ${[...names]}`));
  const shown = new Map(metadata.series.flatMap((s) => s.instances.map((i) => [i.SOPInstanceUID, { series: s.SeriesInstanceUID, patient: i.PatientName, id: i.PatientID }])));
  for (const item of study.items.values()) {
    const { sop, frames, levels } = item.object;
    if (item.state.bytes !== "complete") continue;
    assert.deepEqual(shown.get(sop), { series: item.state.series, patient: item.given["00100010"].Value[0].Alphabetic, id: item.given["00100020"].Value[0] }, say(`the row of ${sop}`));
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
