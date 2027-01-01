// The conformance suite (docs/viewer-host-contract.md section 11): what has to be true of a StudyStorage, and of the viewer over
// any that keeps to the contract. It runs in a page, with the viewer mounted over the host's own storage:
//
//   import { mount } from "dcmnorm-viewer";
//   import { conformanceReport, runConformance } from "dcmnorm-viewer/testing";
//   const results = await runConformance({ mount, element, host });     // [{id, title, ok, error?, contract?, skipped?}]
//
// `host` is how the suite gets objects into the storage (ConformanceHost in the types; fakeHost() is one over the fake storage):
//   storage                          the StudyStorage under test
//   list(studyUid, objects, more)    the study's objects are known, with their headers and no bytes. more: {summary, listing:
//                                    "complete" | "partial"}. Called again for a study: these objects are added
//   arrive(object, available?)       its first `available` bytes (default: all) are there
//   revoke(studyUid, reason)         the study is taken back ("access")
//   clear(studyUid)                  deletes the study's files, and its assets; rejects while one of them is open
// and, each of them optional, what may happen to a study later. A case that needs one that isn't there is skipped, and says so:
//   replace(object)                  another file under the same SOP Instance UID takes the old one's place; arrive() follows
//   correct(studyUid, objects, {summary})   the objects' headers and the study's summary were corrected, their bytes not
//   fail(object, error)              the object can't be fetched: {code, message, retrying}
//   withdraw(object, available)      its bytes from `available` on were no good: they are taken back
//   remove(object)                   the object is no longer part of the study
//   relate(studyUid, summaries)      the patient's other studies
//   prepare(studyUid, assets)        PreparedAssets are in the study's prepared store, as the host's own preparing would put
//                                    them; called again: those with the same key take the place of the ones before
// All but `storage` may return a Promise. Objects are TestObjects (synthetic.js). Every case has a study of its own.
//
// A case's id is its number in the list of the contract, or a name: what the host's developer is told in addition. Cases 10
// and 11 aren't here: they need what the viewer doesn't do yet. A new case is a function over Kit and an entry in CASES.

import { createFakeStorage } from "./fake-storage.js";
import { opfsDisk } from "./disks.js";
import { viewerPage } from "./page.js";
import * as preparedCases from "./prepared-cases.js";
import { seeded } from "./random.js";
import { RULES, quoted } from "./rules.js";
import * as storageCases from "./storage-cases.js";
import { summaryOf, syntheticImage, syntheticStudy, withLevels } from "./synthetic.js";

const RELEASED_MS = 2000; // after close and revoked (contract 3.2)
const EVENT_MS = 2000; // an event that hasn't come by then is taken for lost
const near = (level, want, by = 2) => level !== null && Math.abs(level - want) <= by;
const SLOW_MS = 1000; // what takes longer is said in the result
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What isn't as it has to be. `rule`: the sentence of the contract (rules.js); without one, the case's own.
class Broken extends Error {
  constructor(what, rule) {
    super(what);
    this.rule = rule;
  }
}

// The case could not be tried after all.
class Untested extends Error {}

const textOf = (error) => (error && error.message ? error.message : String(error));

function check(ok, what, rule) {
  if (!ok) throw new Broken(what, rule);
}

// ---- one case's surroundings ------------------------------------------------------------------------------------------------

// The storage, with every handle noted: {studyUid, handle, closed, read: the SOPs whose files were asked for}, and in `threw` what
// its calls threw while the viewer had it (it makes the best of that, and the host's developer would never know). heard(event):
// it reached the viewer. `deaf`: none does. `prepared`: the store that the viewer is given in place of the host's (null: none).
function watched(storage, heard, { deaf = false, prepared } = {}) {
  const handles = [];
  const threw = [];
  const call = (note, name, go) => {
    const failed = (error) => {
      if (!note.closed && !threw.some((t) => t.name === name)) threw.push({ name, error });
    };
    let answer;
    try {
      answer = go();
    } catch (error) {
      failed(error);
      throw error;
    }
    if (answer && typeof answer.then === "function") Promise.resolve(answer).catch(failed);
    return answer;
  };
  const open = async (studyUid, ...more) => {
    const handle = await storage.open(studyUid, ...more);
    const note = { studyUid, handle, closed: false, read: [], asked: [] };
    handles.push(note);
    // The handle's own prepared store, whose get() answers are noted: { key, given: Promise of { has: whether it gave an
    // asset } }.
    const store = handle.prepared && {
      get: (key, ...more) => {
        const answer = handle.prepared.get(key, ...more);
        note.asked.push({ key, given: Promise.resolve(answer).then((asset) => ({ has: !!asset }), () => ({ has: false })) });
        return answer;
      },
      put: (...args) => handle.prepared.put(...args),
    };
    // Over an object of its own: a Proxy of a frozen handle couldn't give other functions than that one has.
    return new Proxy({}, {
      get(own, name) {
        if (name === "prepared") return prepared !== undefined ? prepared || undefined : store || undefined;
        const value = handle[name];
        if (typeof value !== "function") return value;
        if (name === "subscribe" && deaf) return () => () => {};
        return (...args) =>
          call(note, name, () => {
            if (name === "close") queueMicrotask(() => (note.closed = true));
            if (name === "readable") note.read.push(args[0]);
            if (name === "subscribe") return handle.subscribe((event) => (heard(event), args[0](event)));
            return value.apply(handle, args);
          });
      },
    });
  };
  const related = (...args) => call({}, "related", () => storage.related(...args));
  return { handles, threw, storage: { contract: storage.contract, open, related } };
}

// A handle of the storage as a case asks it. Every call has the suite's time limit, and a failure says which call it was.
class Held {
  constructor(kit, handle) {
    Object.assign(this, { kit, handle, events: [], unsubscribe: null });
  }

  ask(name, ...args) {
    return this.kit.answer(() => this.handle[name](...args), `${name}(${args.map((a) => JSON.stringify(a)).join(", ")})`, RULES.holds);
  }

  // The snapshot, with of(object): its state, or undefined.
  async snapshot() {
    const now = await this.ask("snapshot");
    check(now && Array.isArray(now.instances), "snapshot() gives no list of instances", RULES.listing);
    return Object.defineProperty({ ...now }, "of", { value: ({ sop }) => now.instances.find((i) => i.sop === sop), enumerable: false });
  }

  async headers(sops) {
    const out = [];
    const read = async () => {
      for await (const one of this.handle.headers(sops)) out.push(one);
      return out;
    };
    return this.kit.answer(read, `headers() of ${sops.length} instances`, RULES.header);
  }

  // For a case that isn't about close(): the one that is says what it throws.
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.handle.close();
    } catch {
      // the case "close"
    }
  }
}

class Kit {
  constructor({ mount, element, host, timeout }, n) {
    Object.assign(this, { mount, element, timeout, n, check, pause });
    this.host = this._timed(host);
    this.made = syntheticStudy(n);
    this.studies = [this.made.studyUid];
    this.page = viewerPage(element);
    this.session = null;
    this.closed = null;
    this.handles = []; // the viewer's, one list for each time it was mounted
    this.helds = []; // the case's own
    this.threw = [];
    this.heard = null; // (handle, event): called in the event
    this.told = 0; // events that the viewer got since the host was last told to do something
    this.revokedAt = null; // when the viewer was told `revoked`
    this.notes = [];
    this.cleared = new Set(); // studies that clear() has deleted, and nothing was listed for since
  }

  // The host, whose methods have the suite's time limit. (Over an object of its own, as in watched().)
  _timed(host) {
    const call = async (name, args) => {
      this.told = 0;
      if (name === "list") this.cleared.delete(args[0]);
      const answer = await this.within(() => host[name](...args), `host.${name}()`);
      if (name === "clear") this.cleared.add(args[0]);
      return answer;
    };
    return new Proxy({}, { get: (own, name) => (typeof host[name] === "function" ? (...args) => call(name, args) : host[name]) });
  }

  /** Nothing of an earlier run that was cut off is left: the UIDs are the same every time. */
  async begin() {
    await this.host.clear(this.made.studyUid).catch(() => {});
  }

  /** For the result of a case that passes: what a host's developer should know all the same. */
  note(what) {
    if (!this.notes.includes(what)) this.notes.push(what);
  }

  /** until() for what the contract allows to come late: the result says how long it took. */
  async late(is, what, rule, of = what) {
    const began = performance.now();
    await this.until(is, what, this.timeout, rule);
    const took = performance.now() - began;
    if (took > SLOW_MS) this.note(`${typeof of === "function" ? of() : of} took ${(took / 1000).toFixed(1)} s`);
  }

  /** What `call` gives, or its own error; one that takes longer than the suite waits is an error too. */
  async within(call, what, rule) {
    let timer;
    const late = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Broken(`${what} didn't answer within ${this.timeout} ms`, rule)), this.timeout);
    });
    try {
      return await Promise.race([Promise.resolve().then(call), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The same; an error says which call it was of. */
  answer(call, what, rule) {
    return this.within(call, what, rule).catch((error) => {
      throw error instanceof Broken ? error : new Broken(`${what} failed: ${textOf(error)}`, rule);
    });
  }

  /** Whether the host has this optional method. */
  has(name) {
    return typeof this.host[name] === "function";
  }

  untested(why) {
    throw new Untested(why);
  }

  /** Another study for the case to list: of the same patient, or of options.patient. */
  async study(k, options) {
    const made = syntheticStudy(`${this.n}.${k}`, options);
    this.studies.push(made.studyUid);
    await this.host.clear(made.studyUid).catch(() => {});
    return made;
  }

  list(objects = this.made.objects, listing = "complete", summary = {}) {
    return this.host.list(this.made.studyUid, objects, { listing, summary: { ...summaryOf(this.made.studyUid, this.made.objects), ...summary } });
  }

  async arrive(objects) {
    for (const object of objects) await this.host.arrive(object);
  }

  /** The case opens a study itself, without a viewer -> Held. */
  async hold(studyUid = this.made.studyUid) {
    const handle = await this.answer(() => this.host.storage.open(studyUid, {}), `open("${studyUid}")`, RULES.open);
    check(handle && typeof handle.snapshot === "function", `open("${studyUid}") gives no study handle`, RULES.open);
    const held = new Held(this, handle);
    this.helds.push(held);
    const heard = (event) => {
      held.events.push(event);
      if (this.heard) this.heard(handle, event);
    };
    held.unsubscribe = await this.answer(() => handle.subscribe(heard), "subscribe()", RULES.holds);
    return held;
  }

  /** The handle that the viewer has of the case's study -> Held. */
  viewers() {
    const note = this.handles.flat().find((h) => h.studyUid === this.made.studyUid && !h.closed);
    check(note, "the viewer has the study open");
    return new Held(this, note.handle);
  }

  /** The first snapshot of which `is` is true. */
  async state(held, is, what, rule, ms) {
    let now = null;
    await this.until(async () => is((now = await held.snapshot())), what, ms, rule);
    return now;
  }

  async open(options) {
    const { handles, threw, storage } = watched(this.host.storage, (event) => {
      this.told += 1;
      if (event && event.type === "revoked") this.revokedAt = performance.now();
    }, options);
    this.handles.push(handles); // filled as the viewer opens studies
    this.threw.push(threw);
    this.closed = null;
    this.session = await this.mount(this.element, { storage, studyUid: this.made.studyUid });
    this.session.on("closed", (event) => {
      this.closed = event;
    });
    await this.within(() => this.session.opened, "the viewer's session.opened", RULES.open);
  }

  // `what`: text, or a function that gives it once it is late.
  async until(is, what, ms = this.timeout, rule) {
    const end = performance.now() + ms;
    for (;;) {
      if (await is()) return;
      const ended = this.closed && !this.ending;
      if (ended || performance.now() > end) {
        const said = typeof what === "function" ? what() : what;
        throw ended
          ? new Broken(`${said}: the storage ended the session before, with "revoked" (${this.closed.reason})`, RULES.revocation)
          : new Broken(`${said}: not within ${ms} ms`, rule);
      }
      await pause(20);
    }
  }

  /**
   * until() for what the viewer makes of a change to a study that was whole. It waits for nothing then, and asks by itself only
   * now and then: an event may be lost, so the page is made to look again, as when a reader comes back to it (contract 3.2).
   */
  async follows(is, what) {
    const soon = await this.until(is, what, EVENT_MS).then(() => true, () => false);
    if (soon) return;
    const { told } = this;
    document.dispatchEvent(new Event("visibilitychange"));
    await this.until(is, what);
    if (!told) this.note(`no event told the viewer within ${EVENT_MS / 1000} s of a change to a study that was whole: until a reader comes back to the page, or the viewer asks by itself, the old state stays on the screen`);
  }

  /** The viewer is closed, in the middle of a case. */
  async leave() {
    const { session } = this;
    this.session = null;
    if (session) await this.within(() => session.close(), "the session's close()", RULES.closed);
  }

  // Pane n shows the image of this level. `by`: how far off it may be.
  shows(level, what, { n = 0, wait = "until", by } = {}) {
    return this[wait](() => near(this.page.level(n), level, by), () => `${what} (level ${level}) is shown, pane ${n} has ${this.page.level(n)}`);
  }

  whole(what = "the study is whole") {
    return this.until(() => !this.page.studyMissing() && !this.page.missing(), () => `${what}, and the page says "${this.page.studyMissing() || this.page.missing()}"`);
  }

  // No handle open, and no file of the study.
  async released(since) {
    this.ending = true;
    const left = () => Math.max(1, since + RELEASED_MS - performance.now());
    await this.until(() => this.handles.flat().every((note) => note.closed), "every study handle is closed", left());
    let error = null;
    await this.until(() => Promise.resolve(this.host.clear(this.made.studyUid)).then(() => true, (e) => ((error = e), false)), "every file can be deleted", left()).catch((late) => {
      throw new Broken(`${late.message}${error ? ` (${textOf(error)})` : ""}`, RULES.released);
    });
  }

  async end() {
    this.heard = null;
    this.ending = true;
    await this.leave();
    for (const held of this.helds) held.close();
    // A file that a worker had is let go a moment after the session is closed.
    for (const studyUid of this.studies) {
      if (this.cleared.has(studyUid)) continue;
      const end = performance.now() + RELEASED_MS;
      for (;;) {
        const error = await this.host.clear(studyUid).then(() => null, (e) => e);
        if (!error) break;
        if (performance.now() < end) await pause(100);
        else {
          this.note(`clear() at the end of the case rejected (${textOf(error)}): files of the study ${studyUid} may be left`);
          break;
        }
      }
    }
  }

  /** What the storage's calls threw while the viewer had it, for the message of a case that failed. */
  alsoThrew() {
    const all = this.threw.flat().map(({ name, error }) => `${name}(): ${textOf(error)}`);
    return all.length ? `. Calls of the storage that failed meanwhile: ${all.join("; ")}` : "";
  }
}

// ---- the cases --------------------------------------------------------------------------------------------------------------

async function headersAlone(kit) {
  const { made, page } = kit;
  await kit.list();
  await kit.open();
  const held = kit.viewers();
  const none = async () => !(await held.snapshot()).instances.some((i) => i.header === "ready");
  // A header that is said to be ready and doesn't come is told as a failure after some 10 s, and its series is laid out from
  // the state alone: that isn't from its header.
  const failed = () => /failed/.test(page.studyMissing());
  const laidOut = () => page.series().length === 3 && !failed();
  const what = "three series are laid out from their headers";
  await kit.until(laidOut, "", EVENT_MS).catch(async () => {
    if (!(await none())) await kit.until(laidOut, what);
  });
  const headers = page.series().length === 3;
  check(page.patient().includes("SYNTHETIC"), "the patient is named before an image has come");
  check(page.level() === null, "no image is shown before one has come");
  // quiet-open (host contract 8.1): until its first image is there, nothing on the page says how far the open is.
  check(!page.missing() && !page.studyMissing() && !page.note(), "nothing says how far the study has come before its first image");
  check(!failed(), what);
  // Any order: a seed, so that a failure can be run again.
  const random = seeded(1);
  const order = [...made.objects];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = random.int(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (const object of order) {
    // From a second after the first images on.
    if (page.level() !== null) await kit.until(() => page.studyMissing(), "the study says that it is incomplete while one of its images has yet to come");
    await kit.host.arrive(object);
    if (!headers) continue; // which image is the first one isn't known yet
    if (object === made.stack[0]) await kit.shows(made.stack[0].levels[0], "the first image");
    else if (page.level() !== null) check(near(page.level(), made.stack[0].levels[0]), "no other image is shown in the place of the one that is selected");
  }
  if (headers) await kit.shows(made.stack[0].levels[0], "the first image");
  else await kit.until(() => page.level() !== null, "an image is shown");
  await kit.whole();
  if (!headers) kit.untested("the storage gives no header before the bytes are there (its state `header` is \"none\"), so the study can't be laid out before they are. The images came in any order, and are shown");
}

async function eventsLost(kit) {
  const { made, page } = kit;
  await kit.list(made.objects.slice(0, 3), "partial");
  await kit.open({ deaf: true });
  await kit.arrive(made.objects.slice(0, 3));
  await kit.shows(made.stack[0].levels[0], "the first image, without an event");
  await kit.until(() => page.studyMissing(), "the study says that it is incomplete while its list is");
  await kit.list(made.objects.slice(3), "complete");
  await kit.arrive(made.objects.slice(3));
  await kit.until(() => page.series().length === 3, "the series that were added are there");
  await kit.whole("the study is whole, without an event");
}

async function partialMultiframe(kit) {
  const { made, page } = kit;
  // Of a real size (4 MB), as a storage may say what is there of an object in steps.
  const multiframe = syntheticImage({ study: made.studyUid, series: made.multiframe.series, sop: made.multiframe.sop, seriesNumber: 2, rows: 512, cols: 512, levels: made.multiframe.levels });
  const { frames, levels, size } = multiframe;
  const frame = 512 * 512 * 2; // bytes
  const objects = made.objects.map((o) => (o === made.multiframe ? multiframe : o));
  await kit.list(objects);
  await kit.arrive(objects.filter((o) => o !== multiframe));
  // Two frames, and half of the third.
  const given = size - (frames - 2.5) * frame;
  await kit.host.arrive(multiframe, given);
  await kit.open();
  const held = kit.viewers();
  let state = null;
  await kit.until(async () => (state = (await held.snapshot()).of(multiframe)).bytes !== "none", "", EVENT_MS).catch(() => {});
  await storageCases.partFault(kit, held, multiframe, state, given);
  const whole = state.bytes === "partial" ? Math.max(0, Math.floor((state.available - (size - frames * frame)) / frame)) : 0;
  if (whole) {
    await kit.until(() => page.series().length === 3, "three series are laid out");
    page.open(1);
    for (let k = 0; k < whole; k += 1) {
      if (k) page.scroll();
      await kit.shows(levels[k], `frame ${k + 1} of a part of the object`);
      check(page.missing(), "the pane shows that its series is incomplete");
    }
    page.scroll();
    await kit.until(() => page.note() && page.level() === null, `frame ${whole + 1}, of which not all is there, isn't shown`);
  }
  await kit.host.arrive(multiframe);
  await kit.until(() => page.series().length === 3, "three series are laid out");
  if (!whole) page.open(1);
  await kit.shows(levels[whole], "the next frame, once all of the object is there");
  await kit.whole();
  if (!whole) kit.untested(`the storage didn't say within ${EVENT_MS / 1000} s that a part of an object is there (${given} of ${size} bytes were: it says "${state.bytes}"${state.available ? `, ${state.available} bytes` : ""}). It may; a large object is then shown only when all of it has come`);
}

async function objectsAdded(kit) {
  const { made, page } = kit;
  const late = [made.stack[0], made.stack[2], made.single];
  await kit.list(made.objects.filter((o) => !late.includes(o)), "partial");
  await kit.arrive(made.objects.filter((o) => !late.includes(o)));
  await kit.open();
  await kit.shows(made.stack[1].levels[0], "the first image of those that are there");
  page.scroll();
  const shown = made.stack[3];
  await kit.shows(shown.levels[0], "the next image");
  page.measure([0.4, 0.4], [0.6, 0.6]); // a length, as a reader draws one
  await kit.until(() => page.measurements().length === 1, "the measurement is drawn");
  const [mark] = page.measurements();
  const panes = page.panes();
  await kit.list(late, "complete");
  await kit.arrive(late);
  await kit.until(() => page.series().length === 3, "the series that was added is there");
  await kit.whole();
  check(page.panes() === panes, "the layout stays");
  check(near(page.level(), shown.levels[0]), `the image stays (level ${shown.levels[0]}, now ${page.level()})`);
  check(page.measurements().join() === mark, "the measurement stays");
  page.scroll(0, -1);
  await kit.shows(made.stack[2].levels[0], "the image that was added before it");
}

async function revoked(kit) {
  const { made, page, element, host } = kit;
  await kit.list();
  await kit.arrive(made.objects);
  await kit.open();
  await kit.shows(made.stack[0].levels[0], "the first image");
  kit.ending = true;
  await host.revoke(made.studyUid, "access");
  await kit.late(() => kit.revokedAt !== null, "the viewer's handle is told `revoked`", RULES.told);
  // From here on it is the viewer's time.
  await kit.until(() => !element.firstElementChild, "the element is empty", 500);
  check(page.level() === null && !element.ownerDocument.body.innerText.includes("SYNTHETIC"), "nothing of the patient is on the page");
  await kit.released(kit.revokedAt);
  await kit.until(() => kit.closed, "`closed` is told", RELEASED_MS);
  check(kit.closed.reason === "access", `closed has the reason "access", not "${kit.closed.reason}"`);
}

async function closedAndAgain(kit) {
  const { made, element } = kit;
  await kit.list();
  await kit.arrive(made.objects);
  await kit.open();
  await kit.shows(made.stack[0].levels[0], "the first image");
  const since = performance.now();
  kit.ending = true;
  await kit.session.close();
  check(!element.firstElementChild, "the element is empty once close() is done");
  await kit.released(since);
  kit.ending = false;
  await kit.list();
  await kit.arrive(made.objects);
  await kit.open();
  await kit.shows(made.stack[0].levels[0], "the first image, in the second viewer");
  await kit.whole();
}

// session.openStudy to another patient's study, whose images come only after the call: in no frame is the patient of
// one beside the other, or one's image under the other's name; the study before is let go of, and the next one is shown.
const NEXT_PATIENT = Object.freeze({ name: "SYNTHETIC^DELTA", id: "SYN-79", birthDate: "19700101", sex: "O" });
async function studyChanged(kit) {
  const { made, page, element, host } = kit;
  const next = await kit.study(1, { patient: NEXT_PATIENT });
  // Its first series from 190 on: no image of the study before is as light (its first is below 100).
  const objects = next.objects.map((o) => (o.series === next.stack[0].series ? withLevels(o, o.levels.map((l) => l + 150)) : o));
  const first = objects[0];
  await kit.list();
  await kit.arrive(made.objects);
  await host.list(next.studyUid, objects, { listing: "complete", summary: summaryOf(next.studyUid, objects, NEXT_PATIENT) });
  const stack = objects.filter((o) => o.series === first.series).map((o) => o.levels[0]);
  await kit.open();
  await kit.shows(made.stack[0].levels[0], "the first image");
  const seen = [];
  let watching = true;
  const look = () => {
    const text = `${element.innerText} ${element.ownerDocument.title}`;
    const [before, after] = [/ALPHA/.test(text), /DELTA/.test(text)];
    const level = page.level();
    const old = level !== null && level < 100;
    const fresh = level !== null && level >= 180;
    if (before && after) seen.push("both patients are named at once");
    if (after && old) seen.push("an image of the study before is shown under the next patient's name");
    if (before && fresh) seen.push("an image of the next study is shown under the patient of the study before");
    if (watching) requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
  try {
    const opening = kit.within(() => kit.session.openStudy(next.studyUid), "session.openStudy()", RULES.changing);
    const since = performance.now();
    await pause(200); // the next study is named and waits for its images
    // Without a header before the bytes, which image is the first one isn't known until the files are read (as in case 1).
    // Asked of the viewer's own handle: a storage may give a study only once.
    const opened = () => kit.handles.flat().find((note) => note.studyUid === next.studyUid && !note.closed);
    await kit.until(opened, "", EVENT_MS).catch(() => {});
    const headers = !opened() || (await new Held(kit, opened().handle).snapshot()).instances.some((i) => i.header === "ready");
    await kit.arrive(objects);
    await opening;
    if (headers) await kit.shows(first.levels[0], "the next study's first image");
    else await kit.until(() => stack.some((level) => near(page.level(), level)), () => `an image of the next study's first series is shown, pane 0 has ${page.level()}`);
    check(page.patient().includes("DELTA"), `the next patient is named, the patient line says "${page.patient()}"`, RULES.changing);
    const left = () => kit.handles.flat().filter((note) => note.studyUid === made.studyUid && !note.closed).length;
    await kit.until(() => !left(), "every handle of the study before is closed", Math.max(1, since + RELEASED_MS - performance.now()), RULES.leftStudy);
    let error = null;
    const deleted = () => Promise.resolve(host.clear(made.studyUid)).then(() => true, (e) => ((error = e), false));
    await kit.until(deleted, "every file of the study before can be deleted", Math.max(1, since + RELEASED_MS - performance.now()), RULES.leftStudy).catch((late) => {
      throw new Broken(`${late.message}${error ? ` (${textOf(error)})` : ""}`, RULES.leftStudy);
    });
  } finally {
    watching = false;
  }
  check(!seen.length, `${seen[0]}, in ${seen.length} frames`, RULES.changing);
}

const SEEN = ["mount"]; // what a case needs that looks at the viewer

/**
 * The cases, each {id (its number in the contract, or a name), title, rule, run(kit), needs?, unchecked?}. `needs`: the names of
 * ConformanceHost's optional methods without which it is skipped, and "mount"; `unchecked`: what nobody has looked at then.
 */
export const CASES = Object.freeze([
  { id: 1, title: "layout from headers alone, then images in any order of arrival", rule: RULES.layout, needs: SEEN, run: headersAlone },
  { id: 2, title: "every event lost: the study still completes", rule: RULES.events, needs: SEEN, run: eventsLost },
  { id: 3, title: "a multi-frame object shown while partial", rule: RULES.partial, needs: SEEN, run: partialMultiframe },
  { id: 4, title: "prepared and unprepared opening draw identical pixels", rule: RULES.identical, needs: [...SEEN, "prepare"], run: preparedCases.preparedAndNot },
  { id: 5, title: "an asset with an old format, content or headerContent is never used", rule: RULES.current, needs: [...SEEN, "prepare"], run: preparedCases.staleAssets },
  { id: 6, title: "objects added while open: panes and measurements stay", rule: RULES.keeps, needs: SEEN, run: objectsAdded },
  { id: 7, title: "revoked clears the viewer and releases every file", rule: RULES.revoked, needs: SEEN, run: revoked },
  { id: 8, title: "changing study never shows two patients, and lets go of the study before", rule: RULES.changing, needs: SEEN, run: studyChanged },
  { id: 9, title: "after close() no file is open, and a second mount works", rule: RULES.closed, needs: SEEN, run: closedAndAgain },
  { id: "revision", title: "the revision rises with every change", rule: RULES.revision, run: storageCases.revisionRises },
  { id: "changes", title: "changes() tells all that changed since any revision", rule: RULES.changed, run: storageCases.changesTellAll },
  { id: "events", title: "an event comes once the change is stored, and names its revision", rule: RULES.hint, run: storageCases.eventsTellStored },
  { id: "bytes", title: "a stored object is described as it is, and its bytes are its own", rule: RULES.part10, run: storageCases.bytesAreTheFiles },
  { id: "headers", title: "the headers are the objects' own, and whole", rule: RULES.header, run: storageCases.headersAreTheFiles },
  { id: "summary", title: "the summary says the same of patient and study as the headers", rule: RULES.summary, run: storageCases.summaryAgrees },
  {
    id: "content", title: "other bytes of an object have another `content`", rule: RULES.content, needs: [...SEEN, "replace"], run: storageCases.contentChanges,
    unchecked: "whether `content` changes when an object's bytes do. Without that the viewer shows the old image and can't know it",
  },
  {
    id: "correction", title: "a corrected patient replaces the old one everywhere", rule: RULES.corrected, needs: [...SEEN, "correct"], run: storageCases.correctionReaches,
    unchecked: "whether a corrected header comes with another `headerContent` and summary. Without that the viewer shows the old patient",
  },
  {
    id: "withdrawal", title: "bytes that were taken back are no longer said to be there", rule: RULES.withdrawn, needs: [...SEEN, "withdraw"], run: storageCases.partTakenBack,
    unchecked: "what the storage says of an object of which a damaged part was taken back",
  },
  {
    id: "failure", title: "an object that can't be fetched is told as failed, and heals", rule: RULES.answers, needs: [...SEEN, "fail"], run: storageCases.failureIsTold,
    unchecked: "whether the reader is told of an object that can't be fetched, or waits for it without end",
  },
  {
    id: "removal", title: "a removed object stays in the list, as removed", rule: RULES.removed, needs: [...SEEN, "remove"], run: storageCases.removedStaysListed,
    unchecked: "whether an image that was removed from the study goes from the screen",
  },
  { id: "revocation", title: "every handle of a study that was taken back is told, and it can't be opened again", rule: RULES.told, run: storageCases.revokedForAll },
  { id: "studies", title: "two studies open at once each answer for themselves", rule: RULES.prior, run: storageCases.studiesKeptApart },
  { id: "other-patient", title: "related() doesn't name another patient's study", rule: RULES.related, run: storageCases.othersNotNamed },
  { id: "related", title: "related() answers for a study without others, and names only what can be opened", rule: RULES.related, run: storageCases.relatedAnswers },
  {
    id: "priors", title: "the patient's other studies are named and can be opened, also before anything of them is stored", rule: RULES.prior, needs: ["relate"], run: storageCases.priorsOpen,
    unchecked: "whether related() names the patient's other studies, with the right patient and date, and whether they can be opened",
  },
  { id: "demand", title: "demand() takes every list", rule: RULES.demand, run: storageCases.demandIsTaken },
  { id: "close", title: "close() ends the handle, and nothing is told to it any more", rule: RULES.holds, run: storageCases.closeEnds },
  { id: "clear", title: "clear(), by which the suite finds files left open, deletes them and rejects when it can't", rule: RULES.released, run: storageCases.clearDeletes },
  { id: "unknown", title: "a study that isn't there is refused with a code", rule: RULES.notFound, run: storageCases.unknownIsRefused },
].map((c) => Object.freeze({ needs: [], unchecked: c.title, ...c })));

// What a case can't be run without, in words, or "".
function lacks({ needs, unchecked }, { mount, element, host }) {
  const missing = needs.filter((name) => (name === "mount" ? !mount || !element : typeof host[name] !== "function"));
  if (!missing.length) return "";
  const names = missing.map((name) => (name === "mount" ? "no viewer was given (mount, element)" : `the host has no ${name}()`));
  return `${names.join(" and ")}. Not checked: ${unchecked}`;
}

/**
 * Runs the cases one after the other -> [{id, title, ok, error?, contract?, skipped?, note?}]. `ok` is null for a case that was skipped:
 * nothing is known of it, and `skipped` says why and what. `contract`: the sentence that `error` breaks.
 * `note`: what the contract allows and a reader would still be better off without. Never rejects for a case
 * that fails. `only`: ids; one that isn't there is a TypeError. `timeout`: ms for what has to happen without a limit of its own in the contract (default 20000; the
 * viewer asks for changes every 5 s). Without `mount` and `element` only the cases run that ask the storage alone.
 */
export async function runConformance({ mount, element, host, only = null, timeout = 20000 }) {
  const unknown = (only || []).filter((id) => !CASES.some((c) => c.id === id));
  if (unknown.length) throw new TypeError(`there is no case ${unknown.map((id) => JSON.stringify(id)).join(", ")}. The cases: ${CASES.map((c) => c.id).join(", ")}`);
  const results = [];
  for (const [i, one] of CASES.entries()) {
    const { id, title, rule, run } = one;
    if (only && !only.includes(id)) continue;
    const missing = lacks(one, { mount, element, host });
    if (missing) {
      results.push({ id, title, ok: null, skipped: missing });
      continue;
    }
    const kit = new Kit({ mount, element, host, timeout }, 101 + i);
    let error = null;
    try {
      await kit.begin();
      await run(kit);
    } catch (e) {
      error = e;
    }
    await kit.end().catch((e) => {
      error = error || e;
    });
    if (error instanceof Untested) results.push({ id, title, ok: null, skipped: `${error.message}. Not checked: ${title}` });
    else if (error) results.push({ id, title, ok: false, error: `${textOf(error)}${kit.alsoThrew()}`, contract: quoted(error.rule || rule) });
    else results.push({ id, title, ok: true, ...(kit.notes.length ? { note: kit.notes.join("; ") } : {}) });
  }
  return results;
}

/** The results as text, for a log: what failed and against which sentence, what wasn't checked, and the count of each. */
export function conformanceReport(results) {
  const lines = results.flatMap(({ id, title, ok, error, contract, skipped, note }) => [
    `${ok === null ? "NOT CHECKED" : ok ? "passed     " : "FAILED     "} ${id}: ${title}`,
    ...(ok === false ? [`            ${error}`, `            the contract, ${contract}`] : []),
    ...(ok === null ? [`            ${skipped}`] : []),
    ...(note ? [`            but ${note}`] : []),
  ]);
  const count = (ok) => results.filter((r) => r.ok === ok).length;
  return [...lines, `${count(true)} passed, ${count(false)} failed, ${count(null)} not checked`].join("\n");
}

/** A ConformanceHost over the fake storage: what the viewer's own tests run the suite with. */
export function fakeHost({ disk = opfsDisk() } = {}) {
  const storage = createFakeStorage({ disk });
  const of = ({ study }) => storage.study(study);
  return {
    storage,
    list: (studyUid, objects, { summary, listing }) => void storage.study(studyUid).list(objects, { summary, listing }),
    arrive: (object, available) => of(object).arrive(object.sop, available),
    revoke: (studyUid, reason) => storage.study(studyUid).revoke(reason),
    clear: (studyUid) => storage.clear(studyUid),
    replace: (object) => of(object).replace(object, { header: false }),
    correct: (studyUid, objects, { summary }) => {
      const study = storage.study(studyUid);
      study.describe(summary);
      for (const { sop, header } of objects) study.header(sop, header);
    },
    fail: (object, error) => of(object).fail(object.sop, error),
    withdraw: (object, available) => of(object).withdraw(object.sop, available),
    remove: (object) => of(object).remove(object.sop),
    relate: (studyUid, summaries) => storage.relate(studyUid, summaries),
    prepare: (studyUid, assets) => storage.study(studyUid).prepared.add(...assets),
  };
}
