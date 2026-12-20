// The conformance suite's cases about the storage itself (docs/viewer-host-contract.md sections 3 and 4). They ask it as the
// viewer does, and compare what it says with what it was given: so they also find what a viewer can't see, or what it lives
// with. Those that take a `mount` then look at the page too. Each is a function over conformance.js's Kit.

import { RULES } from "./rules.js";
import { canonical, changesFault, differsAt, filesOf, headerFault, nameOf, readAll, readableFault, summaryFault } from "./answers.js";
import { corrected, summaryOf, syntheticImage, withLevels } from "./synthetic.js";

const half = (object) => Math.floor(object.bytes.length / 2);
const fault = (kit, found) => found && kit.check(false, ...found);

const PART_MS = 2000; // a storage needn't say that a part of an object is there: one that hasn't by then is taken not to
const NO_PART = `The storage didn't say within ${PART_MS / 1000} s that a part is there`;
const OTHER = Object.freeze({ name: "SYNTHETIC^GAMMA", id: "SYN-77", birthDate: "19750615", sex: "O" });
const NAMESAKE = Object.freeze({ name: "SYNTHETIC^ALPHA", id: "SYN-78", birthDate: "19810402", sex: "O" }); // of the kit's patient

// What a study goes through while it arrives: [what, do(), whether a snapshot says so, may it stay unsaid?].
function arrival(kit) {
  const { objects } = kit.made;
  const [first, late] = [objects.slice(0, 4), objects.slice(4)];
  const whole = (object) => [`all of ${nameOf(object)} arrived`, () => kit.host.arrive(object), (now) => now.of(object).bytes === "complete"];
  return [
    ["four objects were listed", () => kit.list(first, "partial", { studyDescription: "SYNTHETIC, EARLY" })],
    ...first.flatMap((object) => [
      [`half of ${nameOf(object)} arrived`, () => kit.host.arrive(object, half(object)), (now) => now.of(object).bytes === "partial", true],
      whole(object),
    ]),
    ["the other objects were listed", () => kit.list(late), (now) => now.listing === "complete" && late.every((o) => now.of(o))],
    ...late.map(whole),
  ];
}

// Does them one after the other -> {held, last, steps}. step(what, before, after): the snapshots around each that the stored state
// has told of.
async function arriving(kit, step = () => {}) {
  const [[, begin], ...steps] = arrival(kit);
  await begin();
  const held = await kit.hold();
  const listed = kit.made.objects.slice(0, 4);
  let before = await kit.state(held, (now) => listed.every((o) => now.of(o)), "the snapshot has the four objects that were listed", RULES.listing);
  step("the study was opened", null, before);
  let patience = PART_MS;
  for (const [what, go, said, optional] of steps) {
    await go();
    let after = null;
    if (optional) {
      after = await kit.state(held, said, "", RULES.partial, patience).catch(() => null);
      if (!after) patience = 100; // it won't say so of the next one either
    } else after = await kit.state(held, said, `the snapshot says that ${what}`, RULES.truth);
    if (!after) continue;
    step(what, before, after);
    before = after;
  }
  return { held, last: before, steps: steps.length };
}

export async function revisionRises(kit) {
  await arriving(kit, (what, before, after) => {
    kit.check(Number.isFinite(after.revision), `the snapshot's revision is ${JSON.stringify(after.revision)}, not a number`, RULES.revision);
    if (before) kit.check(after.revision > before.revision, `the revision was ${before.revision} and is ${after.revision} after ${what}`, RULES.revision);
  });
}

export async function changesTellAll(kit) {
  const seen = new Map();
  const { held } = await arriving(kit, (what, before, after) => seen.set(after.revision, after));
  for (const [revision, old] of seen) {
    for (;;) {
      const now = await held.snapshot();
      const changes = await held.ask("changes", revision);
      // Something was still on its way: asked again.
      if ((await held.snapshot()).revision !== now.revision) continue;
      fault(kit, changesFault(old, changes, now, `changes(${revision})`));
      break;
    }
  }
}

export async function eventsTellStored(kit) {
  const answers = [];
  kit.heard = (handle, event) => {
    if (!event || event.type !== "changed") return;
    let asked = null;
    try {
      asked = handle.changes(0); // in the event, as the viewer does
    } catch (error) {
      asked = Promise.reject(error);
    }
    answers.push(kit.answer(() => asked, "changes(0)", RULES.hint).then((changes) => ({ event, revision: changes.revision }), (error) => ({ error })));
  };
  const { held, last, steps: changes } = await arriving(kit);
  // The last one may be late; or lost, where fewer came than there were changes.
  const named = () => Math.max(...held.events.filter((e) => e.type === "changed").map((e) => e.revision));
  await kit.until(() => named() >= last.revision, "", 1000).catch(() => {});
  if (answers.length >= changes) await kit.until(() => named() >= last.revision, "").catch(() => {});
  for (const { event, revision, error } of await Promise.all(answers)) {
    if (error) throw error;
    kit.check(Number.isFinite(event.revision), `an event "changed" has the revision ${JSON.stringify(event.revision)}`, RULES.hint);
    kit.check(revision >= event.revision, `an event told of revision ${event.revision}, and changes() asked in it was still at ${revision}: the event came before the change was stored, and the viewer, which has asked, won't again until it polls`, RULES.truth);
  }
  if (!answers.length) kit.untested("no event came while the study was open and arriving");
  kit.check(answers.length < changes || named() >= last.revision, `${answers.length} events came for ${changes} changes, and none names the last revision, ${last.revision} (the highest: ${named()}): a viewer that has applied that one already takes the event for an old one`, RULES.hint);
}

export async function bytesAreTheFiles(kit) {
  const { objects, stack } = kit.made;
  await kit.list();
  const held = await kit.hold();
  // What was handed out for a part of an object goes on being those bytes.
  const [object] = stack;
  await kit.host.arrive(object, half(object));
  const part = await kit.state(held, (now) => now.of(object).bytes === "partial", "", RULES.partial, PART_MS).catch(() => null);
  if (!part) kit.note("not checked: whether the part of an object that readable() gives stays as it is while the rest arrives. " + NO_PART);
  const early = part && (await held.ask("readable", object.sop));
  await kit.arrive(objects);
  const now = await kit.state(held, (s) => objects.every((o) => s.of(o).bytes === "complete"), "every instance is \"complete\"", RULES.answers);
  if (early) fault(kit, await readableFault(object, early, 0).then((found) => found && [`what readable() gave while the object was arriving is wrong now that it is whole: ${found[0]}`, RULES.published]));
  for (const o of objects) {
    const state = now.of(o);
    const says = (field, want, rule) => kit.check(state[field] === want, `the state of ${nameOf(o)} says ${field} ${JSON.stringify(state[field])}, the file ${JSON.stringify(want)}`, rule);
    says("series", o.series, RULES.listing);
    says("sopClass", o.sopClass, RULES.listing);
    if (state.size !== undefined) says("size", o.bytes.length, RULES.size);
    if (state.transferSyntax !== undefined) says("transferSyntax", o.transferSyntax, RULES.part10);
    if (state.frames !== undefined) says("frames", o.frames, RULES.listing);
    fault(kit, await readableFault(o, await held.ask("readable", o.sop)));
  }
}

export async function headersAreTheFiles(kit) {
  // One has a large binary element, which a header may leave out with a mark.
  const { studyUid, single, objects: made } = kit.made;
  const marked = syntheticImage({ study: studyUid, series: single.series, sop: single.sop, seriesNumber: 3, levels: single.levels, profile: 4096 });
  const objects = made.map((o) => (o === single ? marked : o));
  await kit.list(objects);
  await kit.arrive(objects);
  const held = await kit.hold();
  const now = await kit.state(held, (s) => objects.every((o) => s.of(o).bytes === "complete"), "every instance is \"complete\"", RULES.answers);
  const ready = (s) => objects.filter((o) => s.of(o).header === "ready");
  let own = ready(now);
  if (own.length < objects.length) await kit.until(async () => (own = ready(await held.snapshot())).length === objects.length, "", PART_MS).catch(() => {});
  if (!own.length) kit.untested("the storage has no headers (`header` stays \"none\", and the viewer reads the files)");
  if (own.length < objects.length) kit.note(`not checked: the headers of ${objects.length - own.length} instances whose \`header\` stays "none"`);
  const given = await held.headers(own.map((o) => o.sop));
  for (const object of own) {
    const its = given.filter(({ sop }) => sop === object.sop);
    kit.check(its.length === 1, `headers() of ${own.length} instances gives ${its.length} for ${nameOf(object)}`, RULES.header);
    fault(kit, headerFault(object, its[0].dicom));
  }
  kit.check(given.length === own.length, `headers() of ${own.length} instances gives ${given.length}`, RULES.header);
}

export async function summaryAgrees(kit) {
  const { objects, studyUid } = kit.made;
  await kit.list();
  await kit.arrive(objects);
  const held = await kit.hold();
  const { summary } = await kit.state(held, (now) => objects.every((o) => now.of(o)), "every instance is listed", RULES.listing);
  fault(kit, summaryFault(summary, summaryOf(studyUid, objects), "the snapshot"));
}

export async function contentChanges(kit) {
  const { stack, objects } = kit.made;
  const [old] = stack;
  await kit.list();
  await kit.arrive(objects);
  await kit.open();
  await kit.shows(old.levels[0], "the first image");
  const held = kit.viewers();
  const before = (await held.snapshot()).of(old);
  const handed = await held.ask("readable", old.sop);
  const next = withLevels(old, [200]);
  await kit.host.replace(next);
  await kit.host.arrive(next);
  // What the storage gives is the new file: only now can the fingerprint be blamed.
  let found = null;
  await kit.until(async () => {
    const readable = await held.ask("readable", old.sop).catch((error) => ((found = [error.message]), null));
    if (readable) found = await readableFault(next, readable);
    return !found;
  }, "readable() gives the new bytes of an object that was replaced").catch((late) => kit.check(false, `${late.message} (${found[0]})`, RULES.newBytes));
  const content = async () => (await held.snapshot()).of(old).content;
  const says = before.content === undefined ? "no `content`, before and after" : `the same \`content\` (${JSON.stringify(before.content)}) as before`;
  // A worker may still be reading what was handed out before.
  const { bytes } = await readAll(handed, nameOf(old));
  const at = bytes ? differsAt(bytes, old.bytes) : -1;
  kit.check(at < 0, `${nameOf(old)} was replaced, and what readable() gave before that gives other bytes now, from byte ${at} on: a worker that is reading it gets a picture that is half the old one and half the new`, RULES.published);
  await kit.late(async () => ![undefined, before.content].includes(await content()), "", RULES.content, "another `content` after the new bytes").catch(() =>
    kit.check(false, `the bytes of ${nameOf(old)} were replaced, and its state has ${says}: the viewer can't know, and goes on showing the old image`, RULES.content));
  await kit.shows(200, "the image that took its place", { wait: "follows" });
  await kit.whole();
}

export async function correctionReaches(kit) {
  const { studyUid, objects, stack } = kit.made;
  const [NAME, ID, ACCESSION] = ["00100010", "00100020", "00080050"];
  const { page } = kit;
  await kit.list();
  await kit.arrive(objects);
  await kit.open();
  await kit.shows(stack[0].levels[0], "the first image");
  kit.check(page.patient().includes("ALPHA"), `the patient is named before the correction, and not "${page.patient()}"`);
  const held = kit.viewers();
  // One after the other: a fingerprint made of some of them would miss the rest.
  const all = {};
  let summary = null;
  for (const [attribute, tag, to] of [["Patient ID", ID, "SYN-91"], ["Accession Number", ACCESSION, null], ["Patient's Name", NAME, "SYNTHETIC^BETA"]]) {
    all[tag] = to;
    const now = objects.map((o) => ({ ...o, header: corrected(o.header, all) }));
    summary = summaryOf(studyUid, now);
    await correctedOnce(kit, held, { now, summary, tag, what: to === null ? `the ${attribute} was removed` : `the ${attribute} was corrected` });
  }
  await kit.follows(() => page.patient().includes("BETA") && !page.patient().includes("ALPHA"), () => `the page names the corrected patient, and says "${page.patient()}"`);
  await kit.shows(stack[0].levels[0], "the image that was shown");
  await kit.whole();
}

async function correctedOnce(kit, held, { now, summary, tag, what }) {
  const before = await held.snapshot();
  const value = (dicom) => JSON.stringify((dicom[tag] && dicom[tag].Value) || null);
  await kit.host.correct(summary.studyInstanceUID, now, { summary });
  let given = [];
  const reached = async () => {
    given = await held.headers(now.map((o) => o.sop));
    return now.every((o) => given.some(({ sop, dicom }) => sop === o.sop && value(dicom) === value(o.header) && (o.header[tag] || !dicom[tag])));
  };
  await kit.late(reached, () => {
    const [still] = given.filter(({ sop, dicom }) => now.some((o) => o.sop === sop && !o.header[tag] && dicom[tag]));
    return still ? `${what}, and the header of ${still.sop} has the element no more (it is there ${still.dicom[tag].Value ? "as before" : "as left out: the viewer reads it from the file"})` : `${what}, and headers() gives it so for every instance`;
  }, now[0].header[tag] ? RULES.corrected : RULES.left, `${what}: headers()`);
  let after = null;
  const still = () => now.find((o) => [undefined, before.of(o).headerContent].includes(after.of(o).headerContent));
  await kit.late(async () => ((after = await held.snapshot()), !still()), "", RULES.headerContent, `${what}: another \`headerContent\``).catch(() =>
    kit.check(false, `${what} in the header of ${nameOf(still())}, and its state has ${after.of(still()).headerContent === undefined ? "no `headerContent`" : "the same `headerContent` as before"}: the viewer doesn't read it again, and shows the old patient's`, RULES.headerContent));
  const fields = ["patientName", "patientId", "accessionNumber"];
  let says = null;
  await kit.late(async () => ((says = (await held.snapshot()).summary), !fields.some((f) => says[f] !== undefined && says[f] !== null && says[f] !== (summary[f] ?? ""))),
    () => `${what}, and the summary says so (${fields.map((f) => `${f} ${JSON.stringify(says[f])}`).join(", ")})`, RULES.summary, `${what}: the summary`);
}

export async function partTakenBack(kit) {
  const { stack, objects } = kit.made;
  const [object] = stack;
  const { page } = kit;
  const kept = half(object);
  await kit.list();
  await kit.host.arrive(object, kept);
  await kit.arrive(objects);
  await kit.open();
  await kit.shows(object.levels[0], "the first image");
  const held = kit.viewers();
  await kit.host.withdraw(object, kept);
  const now = await kit.state(held, (s) => s.of(object).bytes !== "complete", `the bytes of ${nameOf(object)} from ${kept} on were taken back, and its state isn't "complete" any more`, RULES.withdrawn);
  await partFault(kit, held, object, now.of(object), kept);
  await kit.follows(() => page.level() === null && page.note() && page.studyMissing(), "the image goes from the screen, and the page says what is missing");
  await kit.host.arrive(object);
  await kit.shows(object.levels[0], "the image, once its bytes are there again");
  await kit.whole();
}

/** Checks what the storage says and gives of an object of which `most` bytes were given to it. */
export async function partFault(kit, held, object, state, most) {
  if (state.bytes === "none") return;
  const name = nameOf(object);
  kit.check(state.bytes === "partial", `the state of ${name}, of which ${most} bytes are there, is "${state.bytes}"`, RULES.partial);
  kit.check(Number.isInteger(state.available) && state.available <= most, `the state of ${name} says ${state.available} bytes are available, and ${most} are there`, RULES.partial);
  fault(kit, await readableFault(object, await held.ask("readable", object.sop), state.available));
}

export async function failureIsTold(kit) {
  const { stack, objects } = kit.made;
  const [, object] = stack;
  const { page } = kit;
  await kit.list();
  await kit.arrive(objects.filter((o) => o !== object));
  await kit.open();
  await kit.shows(stack[0].levels[0], "the first image");
  const held = kit.viewers();
  await kit.host.fail(object, { code: "DV_STORAGE_FAILED", message: "the archive refused it", retrying: true });
  const now = await kit.state(held, (s) => s.of(object).bytes === "failed", `${nameOf(object)} could not be fetched, and its state is "failed"`, RULES.answers);
  const { error } = now.of(object);
  kit.check(error && error.code && error.message && typeof error.retrying === "boolean", `the state of ${nameOf(object)} is "failed" with the error ${JSON.stringify(error)}: a code, a message and \`retrying\` are for the reader`, RULES.failed);
  // Without its header the image has another place in its series: first down the series, then up.
  const said = () => page.level() === null && page.note();
  const known = now.of(object).header === "ready";
  for (let k = 0; k < (known ? 1 : 2 * stack.length) && !said(); k += 1) {
    page.scroll(0, k < stack.length ? 1 : -1);
    await kit.until(said, "", known ? undefined : 500).catch(() => {});
  }
  kit.check(said(), "an image of the series has failed, and its pane doesn't say so, or shows another one", RULES.failed);
  await kit.until(() => page.missing() && page.studyMissing(), "pane and status bar say that the study is incomplete");
  await kit.host.arrive(object);
  await kit.shows(object.levels[0], "the image that failed, once it is there");
  await kit.whole();
}

export async function removedStaysListed(kit) {
  const { stack, objects } = kit.made;
  const [, object] = stack;
  const { page } = kit;
  await kit.list();
  await kit.arrive(objects);
  await kit.open();
  await kit.shows(stack[0].levels[0], "the first image");
  page.scroll();
  await kit.shows(object.levels[0], "the image that will be removed");
  const held = kit.viewers();
  await kit.host.remove(object);
  const now = await kit.state(held, (s) => !s.of(object) || s.of(object).bytes === "removed", `${nameOf(object)} was removed, and its state is "removed"`, RULES.removed);
  kit.check(now.of(object), `${nameOf(object)} was removed, and the snapshot doesn't list it any more: changes() can't tell the viewer that it is gone`, RULES.removed);
  await kit.follows(() => page.level() !== object.levels[0], "the removed image goes from the screen");
  await kit.whole("what is left of the study is whole");
}

// Every study that related() names can be opened.
async function openAll(kit, named) {
  for (const { studyInstanceUID: uid } of named) {
    const held = await kit.hold(uid).catch((error) => kit.check(false, `related() names the study ${uid}, and it can't be opened: ${error.message}`, RULES.prior));
    await held.snapshot();
    held.close();
  }
}

async function relatedOf(kit) {
  const named = await kit.answer(() => kit.host.storage.related(kit.made.studyUid, {}), "related()", RULES.related);
  kit.check(Array.isArray(named), `related() gives ${named === null ? "null" : typeof named}, not a list`, RULES.related);
  kit.check(named.every((s) => s && typeof s.studyInstanceUID === "string" && s.studyInstanceUID), "a study that related() names has no studyInstanceUID", RULES.related);
  return named;
}

export async function relatedAnswers(kit) {
  await kit.list();
  await openAll(kit, await relatedOf(kit));
}

export async function othersNotNamed(kit) {
  const others = [];
  await kit.list();
  for (const [k, patient] of [[1, OTHER], [3, NAMESAKE]]) {
    const { studyUid, objects } = await kit.study(k, { patient });
    await kit.host.list(studyUid, objects, { listing: "complete", summary: summaryOf(studyUid, objects) });
    await kit.arrive(objects);
    others.push({ studyUid, patient });
  }
  if (kit.has("relate")) {
    const prior = await kit.study(2, { date: "20250301" });
    const summary = summaryOf(prior.studyUid, prior.objects);
    await kit.host.list(prior.studyUid, prior.objects, { listing: "complete", summary });
    await kit.host.relate(kit.made.studyUid, [summary]);
  }
  const named = await relatedOf(kit).catch((error) => kit.untested(`related() gives no list (${error.message}), which the case "related" is about`));
  const mine = summaryOf(kit.made.studyUid, kit.made.objects);
  for (const { studyUid, patient } of others) {
    const who = `${patient.name} (ID ${patient.id}, born ${patient.birthDate})`;
    kit.check(!named.some((s) => s.studyInstanceUID === studyUid), `related() of the study of ${mine.patientName} (ID ${mine.patientId}, born ${mine.patientBirthDate}) names the study ${studyUid} of ${who}, another patient: a reader would see that person's images as a prior of this one's. The viewer doesn't compare the patients, the host decides who is the same`, RULES.related);
  }
}

// What the handle of one study says and gives is that study's: instances, summary, a header, an object's bytes. `flawed`: its
// headers aren't right with one study open either. The case "headers" is about that; here it only counts whose they are.
async function ownFault(kit, held, made, other, flawed) {
  const want = summaryOf(made.studyUid, made.objects);
  const others = summaryOf(other.studyUid, other.objects);
  const now = await held.snapshot();
  const whose = (what, of) => kit.check(false, `two studies were open at once, and the handle of the study ${made.studyUid} (${want.patientName}) gives ${what} of ${of}: a reader would see one patient's images under the other's name`, RULES.prior);
  const { summary } = now;
  if (summary.studyInstanceUID !== made.studyUid || summary.patientId === others.patientId) whose(`the summary of the study ${summary.studyInstanceUID},`, summary.patientName);
  const strange = now.instances.find((i) => !made.objects.some((o) => o.sop === i.sop));
  if (strange) whose(`the instance ${strange.sop}`, "another study");
  const [object] = made.objects;
  if (now.of(object).header === "ready") {
    const [{ dicom }] = await held.headers([object.sop]);
    const found = headerFault(object, dicom);
    const theirs = (tag) => dicom && dicom[tag] && canonical(dicom[tag].Value) === canonical(other.objects[0].header[tag].Value);
    if (found && (!flawed || ["0020000D", "00100010", "00100020"].some(theirs))) kit.check(false, `two studies were open at once, and ${found[0]}: a reader would see one patient's images under the other's name`, RULES.prior);
  }
  if (now.of(object).bytes === "complete") fault(kit, await readableFault(object, await held.ask("readable", object.sop)));
}

export async function studiesKeptApart(kit) {
  const other = await kit.study(1, { patient: OTHER });
  const both = [kit.made, other];
  const helds = [];
  for (const { studyUid, objects } of both) {
    await kit.host.list(studyUid, objects, { listing: "complete", summary: summaryOf(studyUid, objects) });
    await kit.host.arrive(objects[0]);
  }
  helds.push(await kit.hold());
  const [first] = kit.made.objects;
  const alone = (await helds[0].snapshot()).of(first);
  const flawed = alone && alone.header === "ready" && !!headerFault(first, ((await helds[0].headers([first.sop]))[0] || {}).dicom);
  helds.push(await kit.hold(other.studyUid));
  const each = async () => {
    for (const [i, made] of both.entries()) await ownFault(kit, helds[i], made, both[1 - i], flawed);
  };
  await each();
  const [mine, theirs] = helds;
  // A change to one of them is that one's alone.
  const before = await mine.snapshot();
  await kit.arrive(other.objects);
  await kit.state(theirs, (now) => other.objects.every((o) => now.of(o).bytes === "complete"), `every instance of the study ${other.studyUid} is "complete"`, RULES.answers);
  const { instances = [], full } = await mine.ask("changes", before.revision);
  const strange = [...instances, ...((full && full.instances) || [])].find((i) => !kit.made.objects.some((o) => o.sop === i.sop));
  kit.check(!strange, `two studies were open at once, and changes() of the study ${kit.made.studyUid} names the instance ${strange && strange.sop} of the other one`, RULES.prior);
  await each();
  theirs.close();
  await ownFault(kit, mine, kit.made, other, flawed);
}

export async function revokedForAll(kit) {
  const { studyUid, objects } = kit.made;
  await kit.list();
  await kit.arrive(objects);
  const open = [await kit.hold(), await kit.hold()]; // two pages of the same person, or two windows
  (await kit.hold()).close(); // and one that was closed, which ends nothing but itself
  await kit.host.revoke(studyUid, "access");
  const told = () => open.filter(({ events }) => events.some((e) => e && e.type === "revoked")).length;
  await kit.late(() => told() === open.length, () => `a study was taken back, and "revoked" was told ${told()} of ${open.length} open handles: the others go on showing it`, RULES.told, "`revoked`");
  const gave = await kit.within(() => kit.host.storage.open(studyUid, {}), "open()").then((handle) => ({ handle }), (error) => ({ error }));
  if (gave.handle && typeof gave.handle.close === "function") gave.handle.close();
  kit.check(gave.error, `a study was taken back, and open() gives it again: who may not see it any more has it back on the screen with the next click`, RULES.refused);
  kit.check(["DV_ACCESS_DENIED", "DV_STUDY_NOT_FOUND"].includes(gave.error.code), `open() of a study that was taken back rejects with the code ${JSON.stringify(gave.error.code)} (${gave.error.message}), not "DV_ACCESS_DENIED", or "DV_STUDY_NOT_FOUND" where it was deleted`, RULES.refused);
}

export async function priorsOpen(kit) {
  // One of which everything is here, one of which nothing has been stored yet.
  const near = await kit.study(1, { date: "20250301" });
  const far = await kit.study(2, { date: "20240301" });
  const priors = [near, far];
  const want = new Map(priors.map((p) => [p.studyUid, summaryOf(p.studyUid, p.objects)]));
  await kit.list();
  await kit.host.list(near.studyUid, near.objects, { listing: "complete", summary: want.get(near.studyUid) });
  await kit.arrive(near.objects);
  await kit.host.list(far.studyUid, [], { listing: "partial", summary: want.get(far.studyUid) });
  await kit.host.relate(kit.made.studyUid, [...want.values()]);
  const named = await relatedOf(kit);
  await openAll(kit, named);
  for (const [uid, summary] of want) {
    const own = named.find((s) => s.studyInstanceUID === uid);
    kit.check(own, `related() doesn't name the study ${uid} of the same patient`, RULES.prior);
    fault(kit, summaryFault(own, summary, `the study ${uid} in related()`));
  }
}

export async function demandIsTaken(kit) {
  const { stack, multiframe, single, studyUid } = kit.made;
  await kit.list();
  const held = await kit.hold();
  const lists = [
    [{ sop: stack[0].sop, priority: "interactive" }, { series: stack[0].series, priority: "visible" }],
    [{ sop: multiframe.sop, frames: [2, 1], priority: "interactive" }, { sop: single.sop, priority: "thumbnail" }, { series: single.series, priority: "next" }],
    [{ series: multiframe.series, priority: "background" }],
    [{ sop: `${studyUid}.404`, priority: "visible" }], // removed, or of a list that is older than the demand
    [],
  ];
  for (const items of lists) {
    await kit.answer(() => held.handle.demand(items), `demand(${JSON.stringify(items)})`, RULES.demand);
  }
  // It still answers.
  await held.snapshot();
}

export async function closeEnds(kit) {
  const { objects } = kit.made;
  await kit.list();
  const held = await kit.hold();
  await kit.host.arrive(objects[0]);
  await kit.state(held, (now) => now.of(objects[0]).bytes === "complete", `${nameOf(objects[0])} is "complete"`, RULES.answers);
  kit.check(typeof held.unsubscribe === "function", `subscribe() gives ${typeof held.unsubscribe}, not a function that ends it`, RULES.holds);
  await kit.answer(() => held.handle.close(), "close()", RULES.holds);
  const heard = held.events.length;
  await kit.arrive(objects.slice(1));
  await kit.pause(300);
  kit.check(held.events.length === heard, `the handle was closed, and its listener was told of ${held.events.length - heard} more events: it is still in use in the storage`, RULES.holds);
  await kit.answer(() => held.unsubscribe(), "the unsubscribe function, after close(),", RULES.holds);
}

export async function clearDeletes(kit) {
  const { objects } = kit.made;
  const [replaced, withdrawn, removed, halved] = objects;
  await kit.list();
  const held = await kit.hold();
  const files = [];
  const collect = async (some) => {
    for (const { sop } of some) {
      for (const file of filesOf(await held.ask("readable", sop))) {
        const had = await Promise.all(files.map((f) => typeof f.isSameEntry === "function" && f.isSameEntry(file)));
        if (!had.includes(true)) files.push(file);
      }
    }
  };
  // The file of a part stays behind where a whole one takes its place.
  await kit.host.arrive(halved, half(halved));
  if (await kit.state(held, (now) => now.of(halved).bytes === "partial", "", RULES.partial, PART_MS).catch(() => null)) await collect([halved]);
  else kit.note("not checked: whether clear() deletes the file of a part of an object too. " + NO_PART);
  await kit.arrive(objects);
  await kit.state(held, (now) => objects.every((o) => now.of(o).bytes === "complete"), "every instance is \"complete\"", RULES.answers);
  await collect(objects);
  // Files that are no longer an object's are the study's too.
  if (kit.has("replace")) {
    const next = withLevels(replaced, [200]);
    await kit.host.replace(next);
    await kit.host.arrive(next);
    await kit.until(async () => !(await held.ask("readable", next.sop).then((r) => readableFault(next, r), () => true)), "readable() gives the new bytes of an object that was replaced", undefined, RULES.newBytes);
    await collect([next]);
  }
  if (kit.has("withdraw")) await kit.host.withdraw(withdrawn, 0);
  if (kit.has("remove")) await kit.host.remove(removed);
  held.close();
  const refused = async () => {
    const gave = await kit.within(() => kit.host.storage.open(kit.made.studyUid, {}), "open()").then((handle) => ({ handle }), () => null);
    if (!gave || !gave.handle) return;
    const { summary } = await kit.within(() => gave.handle.snapshot(), "snapshot()").catch(() => ({ summary: null }));
    gave.handle.close();
    kit.check(false, `clear() resolved, and the study can still be opened, as ${(summary && summary.patientName) || "someone"}'s: its name and headers were kept`, RULES.notFound);
  };
  if (!files.length) {
    await kit.host.clear(kit.made.studyUid);
    await refused();
    kit.untested("the storage gives no files of the private file system, so whether they were deleted can't be seen");
  }
  const left = async () => (await Promise.all(files.map((f) => f.getFile().then(() => 1, () => 0)))).reduce((n, one) => n + one, 0);
  // While one of them is in use (as a worker has it), clear() has to reject: what it says is how the suite finds a file left open.
  let lock = null;
  for (let i = files.length - 1; i >= 0 && !lock; i -= 1) lock = await inUse(files[i]);
  if (lock) {
    const error = await kit.host.clear(kit.made.studyUid).then(() => null, (e) => e);
    const there = await left();
    await lock();
    kit.check(error || !there, `clear() resolved while a file of the study was open and could not be deleted: cases 7 and 9 would miss a file that is left open`, RULES.released);
  } else kit.note("not checked: whether clear() rejects while a file is open. No file of the study could be opened for writing to see it; cases 7 and 9 rely on it");
  let last = null;
  await kit.until(() => kit.host.clear(kit.made.studyUid).then(() => true, (e) => ((last = e), false)), "clear() deletes the files of a study that is closed").catch((late) => kit.check(false, `${late.message} (${last && last.message})`, RULES.holds));
  kit.check(!(await left()), `clear() resolved, and ${await left()} of ${files.length} files of the study are still there (those of parts, and of objects that were replaced, taken back or removed, are the study's too): a person's data stays, and cases 7 and 9 would pass without a look at any file`, RULES.released);
  await refused();
}

// Opens the file as something that keeps it from being deleted -> a function that lets go, or null where that can't be done.
async function inUse(handle) {
  try {
    if (typeof handle.createSyncAccessHandle === "function") {
      const access = await handle.createSyncAccessHandle();
      return () => access.close();
    }
    const stream = await handle.createWritable({ keepExistingData: true });
    return () => stream.abort();
  } catch {
    return null;
  }
}

export async function unknownIsRefused(kit) {
  const uid = `${kit.made.studyUid}.404`;
  let handle = null;
  const error = await kit.within(() => kit.host.storage.open(uid, {}), "open()").then((h) => ((handle = h), null), (e) => e);
  if (handle && typeof handle.close === "function") handle.close();
  kit.check(error, `open() of a study that isn't there gives ${handle ? "a handle" : String(handle)}: the reader would wait for it without end`, RULES.notFound);
  kit.check(["DV_STUDY_NOT_FOUND", "DV_ACCESS_DENIED"].includes(error.code), `open() of a study that isn't there rejects with the code ${JSON.stringify(error.code)} (${error.message}), not "DV_STUDY_NOT_FOUND"`, RULES.notFound);
}

