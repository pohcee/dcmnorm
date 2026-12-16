// The conformance suite (docs/viewer-host-contract.md section 11): what has to be true of the viewer over any StudyStorage that
// keeps to the contract. It runs in a page, with the viewer mounted over the host's own storage:
//
//   import { mount } from "dcmnorm-viewer";
//   import { runConformance } from "dcmnorm-viewer/testing";
//   const results = await runConformance({ mount, element, host });     // [{id, title, ok, error?}]
//
// `host` is how the suite gets objects into the storage (ConformanceHost in the types; fakeHost() is one over the fake storage):
//   storage                          the StudyStorage under test
//   list(studyUid, objects, more)    the study's objects are known, with their headers and no bytes. more: {summary, listing:
//                                    "complete" | "partial"}. Called again for a study: these objects are added
//   arrive(object, available?)       its first `available` bytes (default: all) are there
//   revoke(studyUid, reason)         the study is taken back ("access")
//   clear(studyUid)                  deletes the study's files; rejects while one of them is open
// All but `storage` may return a Promise. Objects are TestObjects (synthetic.js). Every case has a study of its own.
//
// The cases' ids are the numbers of the list in the contract; those that aren't here need what the viewer doesn't do yet.

import { createFakeStorage } from "./fake-storage.js";
import { opfsDisk } from "./disks.js";
import { viewerPage } from "./page.js";
import { seeded } from "./random.js";
import { summaryOf, syntheticStudy } from "./synthetic.js";

const RELEASED_MS = 2000; // after close and revoked (contract 3.2)
const near = (level, want) => level !== null && Math.abs(level - want) <= 2;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(ok, what) {
  if (!ok) throw new Error(what);
}

// ---- one case's surroundings ------------------------------------------------------------------------------------------------

// The storage, with every handle noted: {handle, closed}. `deaf`: no event reaches the viewer.
function watched(storage, { deaf = false } = {}) {
  const handles = [];
  const open = async (...args) => {
    const handle = await storage.open(...args);
    const note = { closed: false };
    handles.push(note);
    return new Proxy(handle, {
      get(target, name) {
        if (name === "close") {
          return () => {
            note.closed = true;
            target.close();
          };
        }
        if (name === "subscribe" && deaf) return () => () => {};
        const value = target[name];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { handles, storage: { contract: storage.contract, open, related: (...args) => storage.related(...args) } };
}

class Kit {
  constructor({ mount, element, host, timeout }, n) {
    Object.assign(this, { mount, element, host, timeout });
    this.made = syntheticStudy(n);
    this.page = viewerPage(element);
    this.session = null;
    this.closed = null;
    this.handles = [];
  }

  list(objects = this.made.objects, listing = "complete") {
    return this.host.list(this.made.studyUid, objects, { listing, summary: summaryOf(this.made.studyUid, this.made.objects) });
  }

  async arrive(objects) {
    for (const object of objects) await this.host.arrive(object);
  }

  async open(options) {
    const { handles, storage } = watched(this.host.storage, options);
    this.handles.push(handles); // filled as the viewer opens studies
    this.closed = null;
    this.session = await this.mount(this.element, { storage, studyUid: this.made.studyUid });
    this.session.on("closed", (event) => {
      this.closed = event;
    });
    await this.session.opened;
  }

  async until(is, what, ms = this.timeout) {
    const end = performance.now() + ms;
    for (;;) {
      if (await is()) return;
      if (performance.now() > end) throw new Error(`${what}: not within ${ms} ms`);
      await pause(20);
    }
  }

  // Pane n shows the image of this level.
  shows(level, what, n = 0) {
    return this.until(() => near(this.page.level(n), level), `${what} (level ${level}) is shown, pane ${n} has ${this.page.level(n)}`);
  }

  whole(what = "the study is whole") {
    return this.until(() => !this.page.studyMissing() && !this.page.missing(), `${what}, and says "${this.page.studyMissing() || this.page.missing()}"`);
  }

  // No handle open, and no file of the study.
  async released(since) {
    const left = () => Math.max(1, since + RELEASED_MS - performance.now());
    await this.until(() => this.handles.flat().every((note) => note.closed), "every study handle is closed", left());
    let error = null;
    await this.until(() => Promise.resolve(this.host.clear(this.made.studyUid)).then(() => true, (e) => ((error = e), false)), "every file can be deleted", left()).catch((late) => {
      throw new Error(`${late.message}${error ? ` (${error.message || error})` : ""}`);
    });
  }

  async end() {
    if (this.session) await this.session.close();
    this.session = null;
    await Promise.resolve(this.host.clear(this.made.studyUid)).catch(() => {});
  }
}

// ---- the cases --------------------------------------------------------------------------------------------------------------

async function headersAlone(kit) {
  const { made, page } = kit;
  await kit.list();
  await kit.open();
  await kit.until(() => page.series().length === 3, "three series are laid out from their headers");
  check(page.patient().includes("SYNTHETIC"), "the patient is named from the headers");
  check(page.level() === null, "no image is shown before one has come");
  await kit.until(() => page.missing() && page.studyMissing() && page.note(), "pane and status bar say that the study is incomplete");
  // Any order: a seed, so that a failure can be run again.
  const random = seeded(1);
  const order = [...made.objects];
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = random.int(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (const object of order) {
    check(page.studyMissing(), "the study says that it is incomplete while one of its images has yet to come");
    await kit.host.arrive(object);
    if (object === made.stack[0]) await kit.shows(made.stack[0].levels[0], "the first image");
    else if (page.level() !== null) check(near(page.level(), made.stack[0].levels[0]), "no other image is shown in the place of the one that is selected");
  }
  await kit.shows(made.stack[0].levels[0], "the first image");
  await kit.whole();
}

async function eventsLost(kit) {
  const { made, page } = kit;
  await kit.list(made.objects.slice(0, 3), "partial");
  await kit.open({ deaf: true });
  await kit.arrive(made.objects.slice(0, 3));
  await kit.shows(made.stack[0].levels[0], "the first image, without an event");
  check(page.studyMissing(), "the study says that it is incomplete while its list is");
  await kit.list(made.objects.slice(3), "complete");
  await kit.arrive(made.objects.slice(3));
  await kit.until(() => page.series().length === 3, "the series that were added are there");
  await kit.whole("the study is whole, without an event");
}

async function partialMultiframe(kit) {
  const { made, page } = kit;
  const { multiframe } = made;
  const frame = 64 * 64 * 2; // bytes
  await kit.list();
  // Two frames, and a part of the third.
  await kit.host.arrive(multiframe, multiframe.size - (multiframe.frames - 2) * frame + 100);
  await kit.open();
  await kit.until(() => page.series().length === 3, "three series are laid out");
  page.open(1);
  await kit.shows(multiframe.levels[0], "the first frame of a part of the object");
  check(page.missing(), "the pane says that its series is incomplete");
  page.scroll();
  await kit.shows(multiframe.levels[1], "the second frame of a part of the object");
  page.scroll();
  await kit.until(() => page.note() && page.level() === null, "the third frame, of which a part is there, isn't shown");
  await kit.host.arrive(multiframe);
  await kit.shows(multiframe.levels[2], "the third frame once it is there");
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
  // A length, as a reader draws one.
  globalThis.DV.studyStore.getMeasurementStore().add({
    type: "length", studyUid: shown.study, seriesUid: shown.series, sopUid: shown.sop, sopClass: shown.sopClass, space: "image",
    points: [[10, 10], [40, 40]], frameIndex: 0, frameCount: 1, modality: "CT", text: "", cal: { calibrated: true, colMm: 1, rowMm: 1, source: "PixelSpacing" }, gsps: null,
  });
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
  const since = performance.now();
  await host.revoke(made.studyUid, "access");
  await kit.until(() => !element.firstElementChild, "the element is empty", 500);
  check(page.level() === null && !element.ownerDocument.body.innerText.includes("SYNTHETIC"), "nothing of the patient is on the page");
  await kit.released(since);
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
  await kit.session.close();
  check(!element.firstElementChild, "the element is empty once close() is done");
  await kit.released(since);
  await kit.list();
  await kit.arrive(made.objects);
  await kit.open();
  await kit.shows(made.stack[0].levels[0], "the first image, in the second viewer");
  await kit.whole();
}

/** The cases, each {id (its number in the contract), title, run(kit)}. */
export const CASES = Object.freeze([
  { id: 1, title: "layout from headers alone, then images in any order of arrival", run: headersAlone },
  { id: 2, title: "every event lost: the study still completes", run: eventsLost },
  { id: 3, title: "a multi-frame object shown while partial", run: partialMultiframe },
  { id: 6, title: "objects added while open: panes and measurements stay", run: objectsAdded },
  { id: 7, title: "revoked clears the viewer and releases every file", run: revoked },
  { id: 9, title: "after close() no file is open, and a second mount works", run: closedAndAgain },
].map((c) => Object.freeze(c)));

/**
 * Runs the cases one after the other -> [{id, title, ok, error?}]. Never rejects for a case that fails. `only`: ids. `timeout`:
 * ms for what has to happen without a limit of its own in the contract (default 20000; the viewer asks for changes every 5 s).
 */
export async function runConformance({ mount, element, host, only = null, timeout = 20000 }) {
  const results = [];
  for (const { id, title, run } of CASES) {
    if (only && !only.includes(id)) continue;
    const kit = new Kit({ mount, element, host, timeout }, 100 + id);
    let error = null;
    try {
      await run(kit);
    } catch (e) {
      error = e;
    }
    await kit.end().catch((e) => {
      error = error || e;
    });
    results.push(error ? { id, title, ok: false, error: error.message || String(error) } : { id, title, ok: true });
  }
  return results;
}

/** A ConformanceHost over the fake storage: what the viewer's own tests run the suite with. */
export function fakeHost({ disk = opfsDisk() } = {}) {
  const storage = createFakeStorage({ disk });
  return {
    storage,
    list: (studyUid, objects, { summary, listing }) => void storage.study(studyUid).list(objects, { summary, listing }),
    arrive: (object, available) => storage.study(object.study).arrive(object.sop, available),
    revoke: (studyUid, reason) => storage.study(studyUid).revoke(reason),
    clear: () => disk.clear(),
  };
}
