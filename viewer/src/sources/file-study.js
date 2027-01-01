// Studies whose files lie on a server that lists them and takes byte ranges, as a StudyStorage (docs/viewer-host-contract.md 3 and 4). A source of the
// start screen (docs/viewer.md "Sources of the start screen") says which files a study has, and how they are read.
//
// - The files' names don't say which object they are: the first bytes of each are read, one of every series first, and the object is listed as they come, with
//   its header. That of a derived object may go on after them: the viewer reads it from the file.
// - The rest of a file comes when the viewer is waiting for the object (demand), and is ended when it no longer is. Small derived objects (segmentations,
//   contours, reports), which are shown over the images, come unasked, and once nothing is waited for so does the rest of the study. Large series (LIMITS) are held back: not listed until the
//   reader loads them (load()).
// - Whole slide images are read by the byte ranges that the viewer asks for (3.5), which are kept in files of the browser while the study is open
//   (range-files.js): a level of a slide can be gigabytes.
// - An archive that says itself what a file is (`known`: a DICOMweb server, whose list has the headers) has no first bytes read. One that gives files only as
//   a whole (whole()) has no slides by ranges, and says how large a file is once it is here: until then its `estimate` stands for it.
// - A list that could not be read to its end stays "partial": never a part of a study for all of it.
import { WHOLE_MOST } from "../core/providers/worker-readable.js";
import { uncovered } from "../core/storage/ranged-index.js";
import { rangeFiles } from "./range-files.js";

const CONTRACT = "1.5";
const HEAD = 65536; // bytes read of each file to list it
const SLIDE_HEAD = 4 * HEAD; // of a slide's: its colour profile is in the header
const LONG_HEAD = 256 * HEAD; // at most, of an image whose header goes on: four times as much each time
const HEAD_MORE = 1024; // read of a file beyond the length that the header of another of its series has
const REQUESTS = 32; // at a time, for the files themselves
const HEADS = 64; // and for first bytes, which are small
const HEADS_BESIDE = 32; // of them while an object is waited for
const ORDER_MS = 5000; // how long the files of a series that is shown wait until all of it is listed
const REST = 4; // and for the rest of the study
const RANGE_GAP = 65536; // ranges with less between them are read as one
const RANGE_MOST = 4 * 1048576; // and no more than this at once
const ROOM = 4 * 1048576; // bytes that a browser with room for more can keep
const TELL_MS = 40; // changes are told together

export const LIMITS = Object.freeze({
  derived: 50e6, // bytes of a derived object that is loaded unasked
  derivedAll: 100e6, // and of all of them
  image: 300e6, // of an image that is loaded when it is shown
});

const SLIDE_IMAGE = "1.2.840.10008.5.1.4.1.1.77.1.6";
const DERIVED = new Set(["SEG", "ANN", "RTSTRUCT", "RTPLAN", "SR", "PR", "KO", "REG", "RWV", "FID", "M3D"]);

const coded = (code, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });
// Whether the browser can keep more. A private window keeps all files in memory, and once that is full its requests fail as if the network had.
const hasRoom = () => new Blob([new Uint8Array(ROOM)]).slice(-1).arrayBuffer().then(() => true, () => false);
const said = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== ""));

function textOf(dicom, tag) {
  const value = dicom[tag] && Array.isArray(dicom[tag].Value) ? dicom[tag].Value[0] : undefined;
  if (value === undefined || value === null) return undefined;
  return String(typeof value === "object" ? value.Alphabetic || "" : value);
}

/**
 * archive: {
 *   find(studyUid, signal) -> Promise<null (it has no such study) | { summary: a StudySummary as far as it is known, series: [{ uid, modality, name,
 *     objects: how many, bytes: of all of them, files(signal) -> Promise<[{ name, size, content?, known?, estimate? }]> }] }>
 *     known: {sop, sopClass, transferSyntax, dicom}, as head() gives it, and `blob`: the first bytes, where they were read for it.
 *   read(file, from, to, signal) -> Promise<Blob>, head(bytes, isWhole) -> what file-head.js's readHead gives
 *   frames?(series, sop, indexes, signal) -> Promise<{transferSyntax, frames}>, beside read: single frames of a slide (contract 1.5, 3.5)
 *   or, in the place of both, whole(file, signal) -> Promise<Blob>, with every file `known` }
 * text: {notFound, missing, failed, list, full, denied?}, for the reader. asked: a series that is never held back.
 * onState({found, held: [{series, name, modality, bytes}], problem}): each time what is to be said of the study changes. files(): range-files.js's.
 */
export function fileStudies({ archive, text, asked = null, onState = () => {}, limits, files = rangeFiles }) {
  let open = null; // the one opened last
  return {
    contract: CONTRACT,
    async open(studyUid, { signal } = {}) {
      const study = new FileStudy({ studyUid, archive, text, asked, onState, limits, files });
      open = study;
      await study.start(signal);
      return study.face;
    },
    related: async () => [],
    /** Whether the open study has this series, and it is one of images. */
    hasImages: (series) => !!open && open.hasImages(series),
    /** Loads a series that was held back. */
    load: (series) => open && open.load(series),
    /** Reads on where the list of the objects broke off. */
    listAgain: () => open && open.listAgain(),
  };
}

class FileStudy {
  constructor(given) {
    Object.assign(this, given);
    this.limits = { ...LIMITS, ...given.limits };
    this.revision = 1;
    this.told = 0; // the last revision that the viewer has seen
    this.summary = null;
    this.found = null;
    this.series = new Map(); // series -> as the archive gave it
    this.objects = new Map(); // SOP -> {state, revision, series, order, file, dicom, blob, parts, coming}
    this.bySeries = new Map(); // series -> [object], in the images' order
    this.held = new Map(); // series -> as the archive gave it
    this.loaded = new Set(); // series that the reader has loaded all the same
    this.derived = 0; // bytes of the derived objects that are not held
    this.lists = []; // the series whose files are still to be listed
    this.heads = []; // [{file, series}] whose first bytes are still to be read, those of `firsts` before
    this.firsts = new Set(); // series of which nothing is listed yet
    this.lost = []; // what of the two failed, to be tried again: functions
    this.problem = null;
    this.wanted = []; // SOPs, by the viewer's need
    this.urgent = new Set(); // those of them that are on the screen, or a thumbnail
    this.askedNow = new Set(); // the series of those
    this.inPanes = new Map(); // and of what it shows -> since when
    this.lookedAt = new Set(); // and of all that it has asked for
    this.headSizes = new Map(); // series -> bytes that its headers take
    this.ranges = new Map(); // SOP -> the byte ranges that the viewer waits for: a list for each of its priorities, the first before the others
    this.own = new Set(); // SOPs fetched without a demand: derived objects, and what the reader tried again
    this.running = new Map(); // SOP, or another name -> AbortController
    this.listeners = new Set();
    this.waiting = new Set(); // functions called at each change, until the opening is over
    this.ended = new AbortController();
    this.store = null; // of the ranges
    this.face = {
      studyUid: this.studyUid,
      prepared: null,
      onDemand: this.archive.whole ? undefined : { bytes: true, rest: false, frames: !!this.archive.frames },
      snapshot: async () => this.snapshot(),
      changes: async (since) => this.changes(since),
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      headers: (sops) => this.given(sops),
      readable: async (sop) => this.readable(sop),
      demand: (items) => this.demand(items),
      ...(this.archive.frames ? { frames: (sop, indexes, { signal }) => this.framesOf(sop, indexes, signal) } : {}),
      close: () => this.close(),
    };
  }

  // ---- opening ----------------------------------------------------------------------------------------------------------

  async start(signal) {
    const { signal: ended } = this.ended;
    const stop = () => this.close();
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, { once: true });
    }
    try {
      const found = await this.archive.find(this.studyUid, ended);
      ended.throwIfAborted();
      if (!found || !found.series.length) throw coded("DV_STUDY_NOT_FOUND", this.text.notFound);
      this.found = found;
      this.summary = said({ modalities: [...new Set(found.series.map((s) => s.modality).filter(Boolean))], ...found.summary, studyInstanceUID: this.studyUid });
      this.choose(found.series);
      this.say();
      this.pump();
      // What a series is decides where it is hung: one object of each, or what became of it.
      await this.until(() => !this.firsts.size);
      // With nothing but large ones they are listed all the same: there is nothing else to look at.
      if (!this.objects.size && this.held.size) {
        for (const series of [...this.held.keys()]) this.load(series);
        await this.until(() => !this.firsts.size);
      }
      if (!this.objects.size) throw this.lastError || coded("DV_STORAGE_FAILED", this.text.failed);
    } catch (error) {
      const wasOpen = !ended.aborted;
      this.close();
      if (error.code || !wasOpen) throw error;
      throw this.errorOf(error);
    } finally {
      if (signal) signal.removeEventListener("abort", stop);
    }
  }

  // Which series are listed, and which are held back.
  choose(all) {
    for (const series of all) this.series.set(series.uid, series);
    // The one that is asked for counts before the others.
    const isAsked = ({ uid }) => uid === this.asked;
    for (const series of [...all].sort((a, b) => isAsked(b) - isAsked(a))) {
      if (this.isLarge(series, series.objects ? series.bytes / series.objects : 0, series.bytes || 0)) this.held.set(series.uid, series);
    }
    const rank = ({ uid, modality }) => (uid === this.asked ? 0 : DERIVED.has(modality) ? 2 : 1);
    for (const series of all.filter(({ uid }) => !this.held.has(uid)).sort((a, b) => rank(a) - rank(b))) this.list(series.uid);
  }

  // each: bytes of its largest object, as far as that is known. all: of the series. One that isn't too large counts from now on.
  isLarge({ uid, modality }, each, all) {
    if (this.loaded.has(uid)) return false;
    const { limits } = this;
    if (uid === this.asked) {
      if (DERIVED.has(modality)) this.derived += all;
      return false;
    }
    if (!DERIVED.has(modality)) return each > limits.image && (modality !== "SM" || !!this.archive.whole);
    if (each > limits.derived || this.derived + all > limits.derivedAll) return true;
    this.derived += all;
    return false;
  }

  list(series) {
    this.firsts.add(series);
    this.lists.push(series);
  }

  until(is) {
    return new Promise((resolve, reject) => {
      const look = () => {
        if (this.ended.signal.aborted) reject(this.ended.signal.reason);
        else if (!is()) return;
        else resolve();
        this.waiting.delete(look);
      };
      this.waiting.add(look);
      look();
    });
  }

  get listing() {
    return this.lists.length || this.heads.length || this.lost.length || [...this.running.keys()].some((key) => key.includes(" ")) ? "partial" : "complete";
  }

  hasImages(series) {
    const given = this.series.get(series);
    return !!given && !DERIVED.has(given.modality);
  }

  load(series) {
    if (!this.held.has(series) || this.ended.signal.aborted) return;
    this.held.delete(series);
    this.loaded.add(series);
    this.list(series);
    this.changed();
    this.say();
    this.pump();
  }

  listAgain() {
    if (this.ended.signal.aborted) return;
    this.problem = null;
    for (const again of this.lost.splice(0)) again();
    this.changed();
    this.say();
    this.pump();
  }

  // ---- what the viewer asks ---------------------------------------------------------------------------------------------

  snapshot() {
    this.told = this.revision;
    const all = this.found.series.filter(({ uid }) => !this.held.has(uid));
    const sum = (name) => all.reduce((n, series) => n + (series[name] || 0), 0);
    const series = Object.fromEntries(all.filter((one) => one.objects).map(({ uid, objects }) => [uid, objects]));
    return {
      revision: this.revision, listing: this.listing, expected: { instances: sum("objects"), bytes: Math.round(sum("bytes")), series }, summary: { ...this.summary },
      instances: [...this.objects.values()].map(({ state }) => ({ ...state })),
    };
  }

  changes(since) {
    if (!(since >= 1 && since <= this.revision)) return { revision: this.revision, full: this.snapshot() };
    this.told = this.revision;
    const instances = [...this.objects.values()].filter((o) => o.revision > since).map(({ state }) => ({ ...state }));
    return { revision: this.revision, listing: this.listing, summary: { ...this.summary }, instances };
  }

  async *given(sops) {
    for (const sop of sops) {
      const object = this.objects.get(sop);
      if (object && object.dicom) yield { sop, dicom: object.dicom };
    }
  }

  readable(sop) {
    const object = this.objects.get(sop);
    if (object && object.state.bytes === "complete") return { kind: "file", file: object.blob };
    if (object && object.parts.length) return { kind: "parts", size: object.file.size, parts: [...object.parts] };
    throw coded("DV_DATA_PENDING", "not here yet");
  }

  async framesOf(sop, indexes, signal) {
    const object = this.objects.get(sop);
    if (!object) throw coded("DV_STORAGE_FAILED", "there is no such object");
    return this.archive.frames(object.series, sop, indexes, AbortSignal.any([signal, this.ended.signal]));
  }

  demand(items) {
    const wanted = new Set();
    this.ranges.clear();
    for (const { sop, series, ranges } of items) {
      const named = sop ? [this.objects.get(sop)] : this.bySeries.get(series) || [];
      for (const object of named) {
        if (!object) continue;
        const { state } = object;
        // Named although it failed, by a viewer that has been told so: the reader's "Try again".
        if (state.bytes === "failed" && sop && object.revision <= this.told) {
          if (!object.isRanged) this.own.add(sop);
          this.set(object, { bytes: object.parts.length ? "partial" : "none", error: undefined });
        }
        if (object.state.bytes === "complete" || object.state.bytes === "failed") continue;
        // A slide's levels only by the ranges that are asked for, but for one that the viewer says it needs whole.
        if (object.isRanged && ranges) this.ranges.set(state.sop, [...(this.ranges.get(state.sop) || []), ranges]);
        else if (object.isRanged && !sop) continue;
        wanted.add(state.sop);
      }
    }
    this.wanted = [...wanted];
    this.urgent = new Set(items.filter(({ sop, priority }) => sop && (!priority || priority === "interactive" || priority === "thumbnail")).map(({ sop }) => sop));
    // The viewer doesn't ask for what is here: what it asked for before may still be on the screen.
    this.askedNow = new Set(items.map(({ sop, series }) => series || (this.objects.get(sop) || {}).series).filter(Boolean));
    for (const series of this.askedNow) this.lookedAt.add(series);
    const shown = items.filter(({ priority }) => priority === "interactive" || priority === "visible");
    const before = this.inPanes;
    this.inPanes = new Map();
    for (const { sop, series = (this.objects.get(sop) || {}).series } of shown) if (series) this.inPanes.set(series, before.get(series) || Date.now());
    for (const [key, request] of this.running) {
      const [sop] = key.split("#");
      if (this.objects.has(sop) && !wanted.has(sop) && !this.own.has(sop)) request.abort();
    }
    this.pump();
  }

  close() {
    this.ended.abort(coded("LOCAL_SOURCE_CLOSED", "the study is closed"));
    clearTimeout(this.telling);
    this.listeners.clear();
    this.objects.clear();
    this.bySeries.clear();
    this.lists = [];
    this.heads = [];
    this.wanted = [];
    this.ranges.clear();
    this.own.clear();
    for (const look of [...this.waiting]) look();
    if (this.store) this.store.then((store) => store.close(), () => {});
    this.store = null;
  }

  // ---- fetching ---------------------------------------------------------------------------------------------------------

  // In this order: a first object of each series, the other objects of the series that are shown (only with all of them it is known which image
  // is the first), what is on the screen with the other objects of the list beside it, and once all is listed the rest of what the viewer waits for, what is
  // fetched unasked, and what nobody has asked for.
  pump() {
    const { running } = this;
    while (!this.ended.signal.aborted) {
      const beside = [...running.keys()].filter((key) => key.includes(" ")).length;
      const isFull = running.size - beside >= REQUESTS;
      const first = this.heads.findIndex(({ series }) => this.firsts.has(series) && !running.has(`first ${series}`));
      if (this.lists.length || first >= 0) {
        if (beside >= HEADS) return;
        if (this.lists.length) this.listFiles(this.lists.shift());
        else this.readHeadOf(this.heads.splice(first, 1)[0], true);
        continue;
      }
      const unlisted = new Set([...this.heads.map(({ series }) => series), ...[...running.keys()].filter((key) => key.startsWith("head ")).map((key) => key.split(" ")[1])]);
      const wanted = isFull ? undefined : this.wanted.find((sop) => (this.urgent.has(sop) || !unlisted.size) && this.isMissing(sop) && !this.waitsForOrder(sop, unlisted));
      const next = this.heads.length ? this.nextHead() : -1;
      const isShown = next >= 0 && this.inPanes.has(this.heads[next].series);
      if (next >= 0 && beside < (wanted && !isShown ? HEADS_BESIDE : HEADS)) {
        this.readHeadOf(this.heads.splice(next, 1)[0]);
        continue;
      }
      if (isFull) return;
      const own = wanted || (next < 0 && [...this.own].find((sop) => !running.has(sop)));
      if (own) this.fetchObject(own);
      else {
        const rest = running.size < REST && !this.firsts.size && this.nextOfRest(); // not of the first series alone, before the others are known
        if (!rest) return;
        this.own.add(rest);
        this.fetchObject(rest);
      }
    }
  }

  // Whether the object is of a series that is shown and about to be listed: another may be the one that is needed first.
  // unlisted: the series of which files are still to be listed.
  waitsForOrder(sop, unlisted) {
    const { series, isRanged } = this.objects.get(sop);
    if (isRanged || Date.now() - (this.inPanes.get(series) || 0) > ORDER_MS) return false;
    return unlisted.has(series);
  }

  // Of a series that is looked at and isn't all listed, if there is one: only then the viewer knows where it begins. Of several
  // that with the fewest to come, so that most of them are soon there; but what is shown goes before what else is asked for now, and that before what was.
  nextHead() {
    const left = new Map(); // series -> {at, count}
    this.heads.forEach(({ series }, i) => {
      if (!this.lookedAt.has(series) || this.firsts.has(series)) return;
      if (!left.has(series)) left.set(series, { at: i, count: 0 });
      left.get(series).count += 1;
    });
    for (const is of [this.inPanes, this.askedNow, this.lookedAt]) {
      const own = [...left].filter(([series]) => is.has(series)).map(([, one]) => one);
      if (own.length) return own.reduce((a, b) => (b.count < a.count ? b : a)).at;
    }
    return this.heads.findIndex(({ series }) => !this.firsts.has(series)); // how long its headers are is known with its first one
  }

  // What nobody has waited for yet: a study is all of its images. Not of slides that are read by ranges, whose levels are gigabytes. Those
  // of the fewest frames first: a slide's large levels, or a cine, that begin before the viewer has said what it needs hold up what it shows.
  nextOfRest() {
    let next = null;
    let least = Infinity;
    for (const [sop, { state, isRanged }] of this.objects) {
      if (state.bytes !== "none" || isRanged || this.running.has(sop) || (state.frames || 1) >= least) continue;
      next = sop;
      least = state.frames || 1;
      if (least === 1) break;
    }
    return next;
  }

  // Whether anything is still to be asked for of what the viewer waits for.
  isMissing(sop) {
    const object = this.objects.get(sop);
    if (!object || this.running.has(sop) || object.state.bytes === "failed" || object.state.bytes === "complete") return false;
    return !this.ranges.has(sop) || !!this.nextRange(sop);
  }

  // The first bytes that are neither here nor on their way -> [offset, length] or null.
  nextRange(sop) {
    const { parts, coming } = this.objects.get(sop);
    const known = [...parts, ...coming].sort((a, b) => a.at - b.at);
    for (const ranges of this.ranges.get(sop)) {
      const missing = uncovered(known, ranges);
      if (missing.length) return joined(missing, known);
    }
    return null;
  }

  // Runs one request; `took` with its answer, `failed` with its error, neither once it is no longer wanted.
  async run(key, ask, took, failed, ended = () => {}) {
    const request = new AbortController();
    this.running.set(key, request);
    let answer;
    let error = null;
    try {
      answer = await ask(AbortSignal.any([request.signal, this.ended.signal]));
    } catch (thrown) {
      error = thrown;
      if (!error.status && !error.code && !request.signal.aborted && !this.ended.signal.aborted && !(await hasRoom())) {
        error = coded("DV_STORAGE_FAILED", this.text.full, thrown);
        this.giveUp(error);
      }
    }
    this.running.delete(key);
    ended();
    if (this.ended.signal.aborted) return;
    if (!request.signal.aborted) {
      if (error) failed(error);
      else took(answer);
      this.changed();
    }
    this.pump();
  }

  listFiles(series) {
    this.run(`list ${series}`, (signal) => this.series.get(series).files(signal), (files) => {
      if (!files.length) this.firsts.delete(series);
      const known = files.filter((file) => file.known);
      const bytes = known.map((file) => file.size || file.estimate || 0);
      const given = this.series.get(series);
      // How large they are is known only now.
      if (known.length && !given.bytes && this.isLarge(given, Math.max(...bytes), bytes.reduce((a, b) => a + b, 0))) {
        this.held.set(series, Object.assign(given, { objects: files.length, bytes: bytes.reduce((a, b) => a + b, 0), files: async () => files }));
        this.firsts.delete(series);
        this.say();
        return;
      }
      for (const file of files) {
        if (file.known) this.add({ file, series }, file.known.blob || new Blob([]), file.known);
        else this.heads.push({ file, series });
      }
    }, (error) => this.broke(error, series, () => this.lists.push(series)));
  }

  readHeadOf(head, isFirst = false) {
    const { file, series } = head;
    const key = isFirst ? `first ${series}` : `head ${series} ${file.name}`;
    this.run(key, async (signal) => {
      const { modality } = this.series.get(series);
      let blob = new Blob([]);
      for (let length = this.headSizes.get(series) || (modality === "SM" ? SLIDE_HEAD : HEAD); ; length = Math.max(HEAD, length * 4)) {
        blob = new Blob([blob, await this.archive.read(file, blob.size, Math.min(length, file.size), signal)]);
        const is = this.archive.head(new Uint8Array(await blob.arrayBuffer()), blob.size === file.size);
        if (is.length && modality !== "SM") this.headSizes.set(series, Math.max(this.headSizes.get(series) || 0, is.length + HEAD_MORE));
        if (is.dicom || DERIVED.has(modality) || blob.size === file.size || length >= LONG_HEAD) return { blob, is };
      }
    }, ({ blob, is }) => this.add(head, blob, is), (error) => this.broke(error, series, () => this.heads.push(head)));
  }

  // A part of the list could not be read.
  broke(error, series, again) {
    this.lastError = this.errorOf(error);
    this.firsts.delete(series);
    this.lost.push(again);
    this.problem = this.text.list;
    this.say();
  }

  add({ file, series }, blob, { sop, sopClass, transferSyntax, dicom }) {
    this.firsts.delete(series);
    if (this.objects.has(sop)) return;
    const { modality } = this.series.get(series);
    const isRanged = sopClass === SLIDE_IMAGE && !this.archive.whole;
    const isWhole = blob.size === file.size;
    const state = said({
      sop, series, sopClass, transferSyntax, size: file.size, frames: dicom ? Number(textOf(dicom, "00280008")) || undefined : undefined, content: file.content || (file.size ? `s${file.size}` : undefined),
      header: dicom ? "ready" : "none", bytes: isWhole ? "complete" : "none",
    });
    const number = dicom ? textOf(dicom, "00200013") : undefined;
    const object = { state, series, order: number === undefined ? Infinity : Number(number), revision: 0, file, dicom, blob, parts: [], coming: [], isRanged };
    this.objects.set(sop, object);
    this.set(object, {});
    const all = this.bySeries.get(series) || [];
    const at = all.findIndex((other) => other.order > object.order);
    all.splice(at < 0 ? all.length : at, 0, object);
    this.bySeries.set(series, all);
    if (dicom) this.summarize(dicom);
    if (!isWhole && (DERIVED.has(modality) || !dicom)) this.own.add(sop);
  }

  // What the archive doesn't say of the study and its patient is in any header.
  summarize(dicom) {
    if (this.isSummarized) return;
    this.isSummarized = true;
    const tags = {
      studyDate: "00080020", studyTime: "00080030", studyDescription: "00081030", accessionNumber: "00080050", patientName: "00100010", patientId: "00100020",
      patientBirthDate: "00100030", patientSex: "00100040",
    };
    const given = Object.fromEntries(Object.entries(tags).map(([name, tag]) => [name, textOf(dicom, tag)]));
    this.summary = said({ ...this.summary, ...said(given) });
  }

  fetchObject(sop) {
    const object = this.objects.get(sop);
    const { file, blob } = object;
    const failed = (error) => {
      this.done(sop);
      const { code, message } = this.errorOf(error);
      this.set(object, { bytes: "failed", error: { code, message, retrying: false } });
    };
    if (this.ranges.has(sop)) {
      const [offset, length] = this.nextRange(sop);
      const span = { at: offset, length };
      object.coming.push(span);
      this.run(`${sop}#${offset}`, async (signal) => {
        if (!this.store) this.store = this.files();
        const store = await this.store;
        // What was read to list it isn't fetched again.
        const bytes = offset + length <= blob.size ? blob.slice(offset, offset + length) : await this.archive.read(file, offset, offset + length, signal);
        return { ...span, handle: await store.keep(bytes), offset: 0 };
      }, (part) => {
        object.parts = [...object.parts, part].sort((x, y) => x.at - y.at);
        let available = 0;
        for (const { at, length: more } of object.parts) if (at === available) available += more;
        this.set(object, { bytes: "partial", available, received: object.parts.reduce((n, own) => n + own.length, 0) });
      }, failed, () => object.coming.splice(object.coming.indexOf(span), 1));
      return;
    }
    this.run(sop, async (signal) => {
      const whole = this.archive.whole ? await this.archive.whole(file, signal) : new Blob([blob, await this.archive.read(file, blob.size, file.size, signal)]);
      // A Blob that the browser had no room for is made all the same, and can't be read. One of which only no slice can be made is (worker-readable.js).
      await whole.slice(-1).arrayBuffer().catch((error) => {
        if (whole.size > WHOLE_MOST) throw error;
        return whole.arrayBuffer();
      });
      return whole;
    }, (whole) => {
      this.done(sop);
      object.blob = whole;
      this.set(object, { bytes: "complete", size: whole.size, available: undefined, received: undefined });
    }, failed);
  }

  // The browser is full: what is not on its way can't come either, until the reader tries it again.
  giveUp({ code, message }) {
    for (const [sop, object] of this.objects) {
      if (object.isRanged || object.state.bytes !== "none" || this.running.has(sop)) continue;
      this.done(sop);
      this.set(object, { bytes: "failed", error: { code, message, retrying: false } });
    }
  }

  done(sop) {
    this.own.delete(sop);
    this.wanted = this.wanted.filter((other) => other !== sop);
  }

  errorOf(error) {
    if (error && typeof error.code === "string") return error;
    const { text } = this;
    const isDenied = text.denied && (error.status === 401 || error.status === 403);
    const what = isDenied ? text.denied : error.status >= 400 && error.status < 500 && error.status !== 429 ? text.missing : text.failed;
    return coded("DV_STORAGE_FAILED", `${what} (${error.message})`, error);
  }

  // ---- telling ----------------------------------------------------------------------------------------------------------

  set(object, change) {
    object.state = said({ ...object.state, ...change });
    this.revision += 1;
    object.revision = this.revision;
    this.tell();
  }

  // Something else than an object: the listing, the summary.
  changed() {
    this.revision += 1;
    this.tell();
    for (const look of [...this.waiting]) look();
  }

  tell() {
    if (this.telling) return;
    this.telling = setTimeout(() => {
      this.telling = null;
      const { revision } = this;
      for (const listener of [...this.listeners]) listener({ type: "changed", revision });
    }, TELL_MS);
  }

  say() {
    const held = [...this.held.values()].map(({ uid, name, modality, bytes }) => ({ series: uid, name: name || modality, modality, bytes }));
    this.onState({ found: this.found, held, problem: this.problem });
  }
}

// The first of `ranges`, with those that follow it closely and no part between them (parts never overlap).
function joined([[from, length], ...rest], known) {
  let to = from + Math.min(length, RANGE_MOST);
  if (length > RANGE_MOST) return [from, RANGE_MOST];
  for (const [offset, more] of rest) {
    const isApart = known.some(({ at }) => at >= to && at < offset);
    if (isApart || offset - to > RANGE_GAP || offset + more - from > RANGE_MOST) break;
    to = offset + more;
  }
  return [from, to - from];
}
