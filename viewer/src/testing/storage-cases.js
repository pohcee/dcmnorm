// The conformance suite's cases about the storage itself (docs/viewer-host-contract.md sections 3 and 4). They ask it as the
// viewer does, and compare what it says with what it was given: so they also find what a viewer can't see, or what it lives
// with. Those that take a `mount` then look at the page too. Each is a function over conformance.js's Kit.

import { RULES } from "./rules.js";
import { changesFault, filesOf, headerFault, nameOf, readableFault, summaryFault } from "./answers.js";
import { corrected, summaryOf, withLevels } from "./synthetic.js";

const half = (object) => Math.floor(object.bytes.length / 2);
const fault = (kit, found) => found && kit.check(false, ...found);

// What a study goes through while it arrives: [what, do()].
function arrival(kit) {
  const { objects } = kit.made;
  const [first, late] = [objects.slice(0, 4), objects.slice(4)];
  return [
    ["four objects were listed", () => kit.list(first, "partial", { studyDescription: "SYNTHETIC, EARLY" })],
    ...first.flatMap((object) => [
      [`half of ${nameOf(object)} arrived`, () => kit.host.arrive(object, half(object))],
      [`all of ${nameOf(object)} arrived`, () => kit.host.arrive(object)],
    ]),
    ["the other objects were listed", () => kit.list(late)],
    ...late.map((object) => [`all of ${nameOf(object)} arrived`, () => kit.host.arrive(object)]),
  ];
}

// Does them one after the other. step(what, before, after): the snapshots around each, once it is in the stored state.
async function arriving(kit, step = () => {}) {
  const [[, begin], ...steps] = arrival(kit);
  await begin();
  const held = await kit.hold();
  let before = await held.snapshot();
  step("the study was opened", null, before);
  for (const [what, go] of steps) {
    await go();
    const was = JSON.stringify({ ...before, revision: 0 });
    const after = await kit.state(held, (now) => JSON.stringify({ ...now, revision: 0 }) !== was, `the snapshot says that ${what}`, RULES.truth);
    step(what, before, after);
    before = after;
  }
  return { held, last: before };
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
  let changes = 0;
  const { held, last } = await arriving(kit, (what, before) => (changes += before ? 1 : 0));
  // The last one may be late.
  const named = () => Math.max(...held.events.filter((e) => e.type === "changed").map((e) => e.revision));
  await kit.until(() => named() >= last.revision, "", 1000).catch(() => {});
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
  await kit.state(held, (now) => now.of(object).bytes !== "none", `bytes of ${nameOf(object)} are there`, RULES.answers);
  const early = await held.ask("readable", object.sop);
  await kit.arrive(objects);
  const now = await kit.state(held, (s) => objects.every((o) => s.of(o).bytes === "complete"), "every instance is \"complete\"", RULES.answers);
  fault(kit, await readableFault(object, early, 0).then((found) => found && [`what readable() gave while the object was arriving is wrong now that it is whole: ${found[0]}`, RULES.published]));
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
  const { objects } = kit.made;
  await kit.list();
  await kit.arrive(objects);
  const held = await kit.hold();
  await kit.state(held, (now) => objects.every((o) => now.of(o).header === "ready"), "every instance's header is \"ready\"", RULES.layout);
  const given = await held.headers(objects.map((o) => o.sop));
  for (const object of objects) {
    const own = given.filter(({ sop }) => sop === object.sop);
    kit.check(own.length === 1, `headers() of ${objects.length} instances gives ${own.length} for ${nameOf(object)}`, RULES.header);
    fault(kit, headerFault(object, own[0].dicom));
  }
  kit.check(given.length === objects.length, `headers() of ${objects.length} instances gives ${given.length}`, RULES.header);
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
  await kit.until(async () => ![undefined, before.content].includes(await content()), "", 1000).catch(() =>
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
  const before = await held.snapshot();
  const now = objects.map((o) => ({ ...o, header: corrected(o.header, { [NAME]: "SYNTHETIC^BETA", [ID]: "SYN-91", [ACCESSION]: null }) }));
  const summary = summaryOf(studyUid, now);
  await kit.host.correct(studyUid, now, { summary });
  const value = (dicom, tag) => JSON.stringify((dicom[tag] && dicom[tag].Value) || null);
  let given = [];
  await kit.until(async () => {
    given = await held.headers(objects.map((o) => o.sop));
    return now.every((o) => given.some(({ sop, dicom }) => sop === o.sop && value(dicom, NAME) === value(o.header, NAME) && value(dicom, ID) === value(o.header, ID)));
  }, "headers() gives every instance's corrected name and ID").catch((late) => kit.check(false, late.message, RULES.corrected));
  for (const { sop, dicom } of given) kit.check(!dicom[ACCESSION], `the Accession Number was removed, and the header of ${sop} still has ${dicom[ACCESSION] && dicom[ACCESSION].Value ? `"${dicom[ACCESSION].Value}"` : "the element (as left out: the viewer reads it from the file)"}`, RULES.left);
  let after = null;
  const still = () => objects.find((o) => [undefined, before.of(o).headerContent].includes(after.of(o).headerContent));
  await kit.until(async () => ((after = await held.snapshot()), !still()), "", 1000).catch(() =>
    kit.check(false, `the header of ${nameOf(still())} was corrected, and its state has ${after.of(still()).headerContent === undefined ? "no `headerContent`" : "the same `headerContent` as before"}: the viewer doesn't read it again, and shows the old patient`, RULES.headerContent));
  await kit.state(held, (s) => !["patientName", "patientId"].some((f) => s.summary[f] !== undefined && s.summary[f] !== summary[f]) && !s.summary.accessionNumber, "the summary has the corrected name and ID, and no accession number", RULES.summary, 1000);
  await kit.follows(() => page.patient().includes("BETA") && !page.patient().includes("ALPHA"), () => `the page names the corrected patient, and says "${page.patient()}"`);
  await kit.shows(stack[0].levels[0], "the image that was shown");
  await kit.whole();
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
  page.scroll();
  await kit.until(() => page.level() === null && page.note(), "the pane shows no image and says why");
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

export async function priorsOpen(kit) {
  // One of which everything is here, one of which nothing has been stored yet.
  const [near, far] = [kit.study(1, { date: "20250301" }), kit.study(2, { date: "20240301" })];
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
  await kit.list();
  await kit.arrive(objects);
  const held = await kit.hold();
  await kit.state(held, (now) => objects.every((o) => now.of(o).bytes === "complete"), "every instance is \"complete\"", RULES.answers);
  const files = [];
  for (const { sop } of objects) files.push(...filesOf(await held.ask("readable", sop)));
  held.close();
  if (!files.length) {
    await kit.host.clear(kit.made.studyUid);
    kit.untested("the storage gives no files of the private file system, so whether they were deleted can't be seen");
  }
  const left = async () => (await Promise.all(files.map((f) => f.getFile().then(() => 1, () => 0)))).reduce((n, one) => n + one, 0);
  // While one of them is in use (as a worker has it), clear() has to reject: what it says is how the suite finds a file left open.
  const lock = await inUse(files[files.length - 1]);
  if (lock) {
    const error = await kit.host.clear(kit.made.studyUid).then(() => null, (e) => e);
    const there = await left();
    await lock();
    kit.check(error || !there, `clear() resolved while a file of the study was open and could not be deleted: cases 7 and 9 would miss a file that is left open`, RULES.released);
  }
  let last = null;
  await kit.until(() => kit.host.clear(kit.made.studyUid).then(() => true, (e) => ((last = e), false)), "clear() deletes the files of a study that is closed").catch((late) => kit.check(false, `${late.message} (${last && last.message})`, RULES.holds));
  kit.check(!(await left()), `clear() resolved, and ${await left()} of ${files.length} files of the study are still there: cases 7 and 9 would pass without a look at any file`, RULES.released);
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

