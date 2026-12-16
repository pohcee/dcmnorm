// The conformance suite (docs/viewer-host-contract.md section 11): what has to be true of the viewer over any StudyStorage that
// keeps to the contract. It runs in a page, with the viewer mounted over the host's own storage:
//
//   import { mount } from "dcmnorm-viewer";
//   import { runConformance } from "dcmnorm-viewer/testing";
//   const results = await runConformance({ mount, element, host });     // [{id, title, ok, error?, skipped?}]
//
// `host` is how the suite gets objects into the storage (ConformanceHost in the types; fakeHost() is one over the fake storage):
//   storage                          the StudyStorage under test
//   list(studyUid, objects, more)    the study's objects are known, with their headers and no bytes. more: {summary, listing:
//                                    "complete" | "partial"}. Called again for a study: these objects are added
//   arrive(object, available?)       its first `available` bytes (default: all) are there
//   revoke(studyUid, reason)         the study is taken back ("access")
//   clear(studyUid)                  deletes the study's files, and its assets; rejects while a file is open
// and, where the host keeps prepared assets (without it their cases are skipped, and the results say so):
//   prepare(studyUid, assets)        PreparedAssets are in the study's prepared store, as the host's own preparing would put
//                                    them; called again: those with the same key take the place of the ones before
// All but `storage` may return a Promise. Objects are TestObjects (synthetic.js). Every case has a study of its own.
//
// The cases' ids are the numbers of the list in the contract; those that aren't here need what the viewer doesn't do yet.

import { createFakeStorage } from "./fake-storage.js";
import { opfsDisk } from "./disks.js";
import { viewerPage } from "./page.js";
import { seeded } from "./random.js";
import { corrected, encapsulatedImage, jpegLosslessFragments, rleFragments, summaryOf, syntheticImage, syntheticStudy, uid } from "./synthetic.js";

const RELEASED_MS = 2000; // after close and revoked (contract 3.2)
// The transfer syntaxes of case 4, and whether their frames are stored prepared. `as`: the syntax that dcmnorm-wasm writes in
// its place, whose codestream is given its name: the viewer decodes both alike, and what else the standard asks of it (the
// order of its packets) isn't there. `fragments`: written here.
const HTJ2K = "1.2.840.10008.1.2.4.201";
const SYNTAXES = [
  ["1.2.840.10008.1.2.1", false], // Explicit VR Little Endian
  ["1.2.840.10008.1.2", false], // Implicit VR Little Endian
  ["1.2.840.10008.1.2.2", false], // Explicit VR Big Endian
  ["1.2.840.10008.1.2.1.99", false], // Deflated
  ["1.2.840.10008.1.2.5", false, { fragments: (samples, { frameBytes }) => rleFragments(samples, frameBytes) }], // RLE
  ["1.2.840.10008.1.2.4.57", true, { fragments: jpegLosslessFragments }], // JPEG Lossless
  ["1.2.840.10008.1.2.4.70", true, { fragments: jpegLosslessFragments }], // JPEG Lossless, first-order prediction
  ["1.2.840.10008.1.2.4.80", true], // JPEG-LS
  ["1.2.840.10008.1.2.4.81", true], // JPEG-LS near-lossless
  ["1.2.840.10008.1.2.4.90", true], // JPEG 2000 lossless
  ["1.2.840.10008.1.2.4.91", true], // JPEG 2000
  ["1.2.840.10008.1.2.4.92", true, { as: "1.2.840.10008.1.2.4.90" }], // JPEG 2000 multi-component lossless
  ["1.2.840.10008.1.2.4.110", true], // JPEG XL lossless
  ["1.2.840.10008.1.2.4.112", true, { as: "1.2.840.10008.1.2.4.110" }], // JPEG XL
  [HTJ2K, true], // HTJ2K lossless
  ["1.2.840.10008.1.2.4.202", true, { as: HTJ2K }], // HTJ2K lossless RPCL
  ["1.2.840.10008.1.2.4.203", true], // HTJ2K
];
// `by`: 4 where the images are stored with a loss.
const near = (level, want, by = 2) => level !== null && Math.abs(level - want) <= by;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The file with another transfer syntax, of as many letters, in its File Meta.
function renamed(bytes, from, to) {
  const at = new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).indexOf(from);
  bytes.set(new TextEncoder().encode(to), at);
  return bytes;
}

function check(ok, what) {
  if (!ok) throw new Error(what);
}

// ---- one case's surroundings ------------------------------------------------------------------------------------------------

// The storage, with every handle noted: {closed, read: the SOPs whose files were asked for}. `deaf`: no event reaches the
// viewer. `prepared`: the store that the viewer is given in place of the host's (null: none).
function watched(storage, { deaf = false, prepared } = {}) {
  const handles = [];
  const open = async (...args) => {
    const handle = await storage.open(...args);
    const note = { closed: false, read: [] };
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
        if (name === "prepared" && prepared !== undefined) return prepared || undefined;
        if (name === "readable") {
          return (sop) => {
            note.read.push(sop);
            return target.readable(sop);
          };
        }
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

  // A study of one object of two frames for each [transfer syntax, levels, how (SYNTAXES)], each in a series of its own:
  // this case's.
  async compressed(list) {
    const { loadWasmModule } = await import("../core/decode/wasm-module.js");
    const wasm = await loadWasmModule();
    const { studyUid } = this.made;
    const objects = list.map(([transferSyntax, levels, { as = transferSyntax, fragments } = {}], i) => {
      const series = uid(...studyUid.split(".").slice(-1), i + 1);
      const object = syntheticImage({ study: studyUid, series, sop: `${series}.1`, seriesNumber: i + 1, levels });
      if (fragments) return encapsulatedImage(object, transferSyntax, fragments);
      const bytes = renamed(wasm.transcode(object.bytes, as), as, transferSyntax);
      return { ...object, transferSyntax, bytes, size: bytes.length };
    });
    this.made = { studyUid, objects };
    return objects;
  }

  // run(handle) with a study handle of the host's own.
  async withHandle(run) {
    const handle = await this.host.storage.open(this.made.studyUid);
    try {
      return await run(handle);
    } finally {
      handle.close();
    }
  }

  // The study prepared as a host does it. `correct`: what is made of each header first.
  assets(correct = (dicom) => dicom) {
    return this.withHandle(async (handle) => {
      const { createPreparer } = await import("../prepare/index.js");
      const preparer = createPreparer({ workers: 2 });
      try {
        const { instances, listing } = await handle.snapshot();
        const headers = [];
        for await (const { sop, dicom } of handle.headers(instances.map((i) => i.sop))) headers.push({ sop, dicom: correct(dicom) });
        const assets = [];
        for (const item of preparer.plan(instances, headers, listing)) assets.push(...(await preparer.run(item, { handle })));
        return assets;
      } finally {
        preparer.close();
      }
    });
  }

  // Every frame of every series as the first pane shows it.
  async pictures() {
    const { objects } = this.made;
    const { page } = this;
    await this.until(() => page.series().length === objects.length, "every series is laid out");
    const pictures = [];
    for (const [i, object] of objects.entries()) {
      page.open(i);
      for (const [k, level] of object.levels.entries()) {
        if (k > 0) page.scroll();
        await this.shows(level, `frame ${k + 1} in ${object.transferSyntax}`, 0, 4);
        pictures.push({ what: `frame ${k + 1} in ${object.transferSyntax}`, ...page.picture() });
      }
    }
    return pictures;
  }

  // Pane n shows the image of this level.
  shows(level, what, n = 0, by = 2) {
    return this.until(() => near(this.page.level(n), level, by), `${what} (level ${level}) is shown, pane ${n} has ${this.page.level(n)}`);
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

async function preparedAndNot(kit) {
  // Levels that no two frames share.
  const objects = await kit.compressed(SYNTAXES.map(([syntax, , how], i) => [syntax, [30 + 13 * i, 36 + 13 * i], how]));
  await kit.list();
  await kit.arrive(objects);
  await kit.open({ prepared: null });
  const unprepared = await kit.pictures();
  await kit.session.close();
  await kit.host.prepare(kit.made.studyUid, await kit.assets());
  await kit.open();
  const prepared = await kit.pictures();
  const read = new Set(kit.handles.at(-1).flatMap((note) => note.read));
  for (const [i, [syntax, isStored]] of SYNTAXES.entries()) {
    check(!isStored || !read.has(objects[i].sop), `the image in ${syntax} comes from the prepared store, not from its file`);
  }
  for (const [i, { what, width, height, data }] of unprepared.entries()) {
    const other = prepared[i];
    check(other.width === width && other.height === height && data.every((v, at) => v === other.data[at]), `${what} looks the same, prepared and not`);
  }
}

async function staleAssets(kit) {
  const { page, host } = kit;
  const what = ["format", "content", "headerContent", "length"];
  const objects = await kit.compressed(what.map((_, i) => [HTJ2K, [60 + 20 * i, 70 + 20 * i]]));
  await kit.list();
  await kit.arrive(objects);
  // The assets of other bytes and of an older header: the images are nearly white, and the patient is another one.
  const stale = (await kit.assets((dicom) => corrected(dicom, { "00100010": "OTHER^PATIENT" }))).map((asset) => {
    const { key, format, from, bytes } = asset;
    const wrong = what[objects.findIndex((o) => o.series === key.uid || o.sop === key.uid)];
    const differs = (name) => from.map((f) => ({ ...f, [name]: `${f[name]}-before` }));
    // An index alone has a header.
    const isOld = wrong === "headerContent" && key.kind !== "index" ? "content" : wrong;
    return {
      ...asset,
      wrong: isOld,
      format: isOld === "format" ? format.replace(/\d+$/, "0") : format,
      from: isOld === "content" || isOld === "headerContent" ? differs(isOld) : from,
      bytes: (key.kind === "index" ? bytes : new Uint8Array(bytes.byteLength).fill(0xdc).buffer).slice(0, isOld === "length" ? bytes.byteLength >> 1 : undefined),
    };
  });
  const nameOf = ({ kind, uid: of, params = null }) => JSON.stringify([kind, of, params]);
  // The host's store doesn't give them.
  const kept = stale.filter((asset) => asset.wrong !== "length");
  await host.prepare(kit.made.studyUid, kept.map(({ wrong, ...asset }) => asset));
  await kit.withHandle(async (handle) => {
    check(handle.prepared, "the study has a prepared store");
    for (const { key, wrong } of kept) {
      check((await handle.prepared.get(key, [`${key.kind}/1`])) === null, `the store doesn't give the ${key.kind} asset with another ${wrong}`);
    }
  });
  // And the viewer doesn't use them where a store does.
  const disk = opfsDisk("dv-conformance-stale");
  const asked = new Set();
  const given = new Map();
  for (const [i, { key, bytes, ...asset }] of stale.entries()) {
    const { format, from, meta } = asset;
    const handle = await disk.write(`stale-${i}`, new Uint8Array(bytes));
    given.set(nameOf(key), { format, from, meta, readable: { kind: "opfs", handle } });
  }
  const careless = {
    get: async (key) => {
      asked.add(nameOf(key));
      return given.get(nameOf(key)) || null;
    },
    put: async () => "declined",
  };
  try {
    await kit.open({ prepared: careless });
    await kit.pictures();
    check(!kit.element.innerText.includes("OTHER"), "no text comes from an older header");
    check(page.patient().includes("SYNTHETIC"), "the patient is the one of the header now");
    for (const { key } of stale) if (key.kind !== "thumb") check(asked.has(nameOf(key)), `the viewer asked for the ${key.kind} asset`);
  } finally {
    await kit.session.close();
    await disk.clear().catch(() => {});
  }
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

/**
 * The cases, each {id (its number in the contract), title, run(kit), needs, unchecked}. `needs`: the names of ConformanceHost's
 * optional methods without which it is skipped; `unchecked`: what nobody has looked at then.
 */
export const CASES = Object.freeze([
  { id: 1, title: "layout from headers alone, then images in any order of arrival", run: headersAlone },
  { id: 2, title: "every event lost: the study still completes", run: eventsLost },
  { id: 3, title: "a multi-frame object shown while partial", run: partialMultiframe },
  { id: 4, title: "prepared and unprepared opening draw identical pixels", needs: ["prepare"], run: preparedAndNot },
  { id: 5, title: "an asset with an old format, content or headerContent is never used", needs: ["prepare"], run: staleAssets },
  { id: 6, title: "objects added while open: panes and measurements stay", run: objectsAdded },
  { id: 7, title: "revoked clears the viewer and releases every file", run: revoked },
  { id: 9, title: "after close() no file is open, and a second mount works", run: closedAndAgain },
].map((c) => Object.freeze({ needs: [], unchecked: c.title, ...c })));

// What a case can't be run without, in words, or "".
function lacks({ needs, unchecked }, host) {
  const missing = needs.filter((name) => typeof host[name] !== "function");
  if (!missing.length) return "";
  return `${missing.map((name) => `the host has no ${name}()`).join(" and ")}. Not checked: ${unchecked}`;
}

/**
 * Runs the cases one after the other -> [{id, title, ok, error?, skipped?}]. `ok` is null for a case that was skipped: nothing
 * is known of it, and `skipped` says why and what. Never rejects for a case that fails. `only`: ids. `timeout`: ms for what has to happen without a limit of its own in the contract (default 20000; the viewer asks for changes every 5 s).
 */
export async function runConformance({ mount, element, host, only = null, timeout = 20000 }) {
  const results = [];
  for (const one of CASES) {
    const { id, title, run } = one;
    if (only && !only.includes(id)) continue;
    const missing = lacks(one, host);
    if (missing) {
      results.push({ id, title, ok: null, skipped: missing });
      continue;
    }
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
    prepare: (studyUid, assets) => storage.study(studyUid).prepared.add(...assets),
    revoke: (studyUid, reason) => storage.study(studyUid).revoke(reason),
    clear(studyUid) {
      storage.study(studyUid).prepared.assets.clear();
      return disk.clear();
    },
  };
}
