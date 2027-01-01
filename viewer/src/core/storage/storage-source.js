// StorageSource (docs/viewer-host-contract.md section 3): the viewer's StudySource over a host's StudyStorage. It answers the
// same actions as WasmSource (../decode/wasm-source.js) with the same decode path; where it differs is where the index and the
// bytes come from, and that they come late, in pieces, and may be taken back.
//
// - The study's state is the catalog (storage-index.js): a snapshot, then changes(since). Events are hints that only make the
//   next changes() come sooner; without any, it is asked every `poll` ms while the study isn't complete, and when the page
//   becomes visible. Calls are never side by side, and an answer older than what is applied is ignored.
// - An instance is laid out as soon as its header is known: the host's DICOM JSON, or else the file's own once it can be read.
//   The frame index comes from the file, also from a prefix of it: the frames that are whole in it can be drawn.
// - A request for bytes that aren't there waits. It is answered when they come, or rejected with the host's error when the
//   instance fails, is removed, or the source closes.
// - Every instance record is of one `version` of its instance (its id has it: jobs and shared frames are per record). A request
//   during which a version moved on is run again; what it decoded is dropped. Frames that came from a prefix count as another
//   version once the object is whole: a part may have been withdrawn and replaced in between, with the events merged into one.
// - Nothing is stored: no frame-index cache. A BulkDataURI in a header is never followed.
// - Where the host has prepared assets (handle.prepared; prepared.js checks every one of them), they are used in place of
//   reading and decoding: a series' index for its files' headers (the file is then asked for only when something has to be
//   read from it), thumbnails, frames and volumes. They never hold anything up for longer than `prepared` ms, and nothing
//   depends on one. What had to be made without is offered to the host's store.
// - `revoked` closes the source at once: workers ended (their access handles with them), nothing of the study kept.
//
// Beyond WasmSource's surface:
//   ready                      the first snapshot has been laid out as far as it can be; rejects with the host's own error
//   related(studyUid)          -> Promise<StudySummary[]>: the only other studies that can be opened (by asking for them)
//   headed(studyUid)           whether a header of that study is here
//   samePatient(openStudyUid, studyUid)  whether the host named that study for the open one (src/viewer/study-source.js)
//   studyState(studyUid)       storage-index.js studyState(), or null for a study that isn't open
//   seriesHeaded(studyUid)     {listing, headed: Set of series of which the header of an instance is here, waiting: Set of
//                              series of which none is, and one may still come}, or null for a study that isn't open:
//                              whether all of its series are known by what their headers say (a hanging protocol waits
//                              for that)
//   instanceState(studyUid, sop)   storage-index.js stateOf(), and `headed`: its row is made of its current header, not only
//                              of what the storage says (what a report says is in its header alone); `replaced` (only
//                              when true): it has other bytes now, still to come; `withdrawn` (only when true): the host took
//                              its bytes back and has given none since;
//                              `local: true` while the storage doesn't list it: the viewer saved it and shows its own copy (addObjects)
//   untold(studyUid, sop)      whether it has something new of the instance that "studychanged" is yet to tell of
//   changing(studyUid, sops, asked)   whether the host's latest word on these instances is yet to be applied, and when
//   contentVersion(studyUid, seriesUid, sop?)  a text that changes when what was decoded from the instance is no longer its
//                              content ("" until then; without studyUid: in whichever study it is); without sop: from the series, or when its list of instances changes
//   contentOf(studyUid, sop)   the host's `content` of the instance, "" without one or when it was removed
//   seriesContent(studyUid, seriesUid)  Map(sop -> the host's `content` of it) of the series' instances that have one, but
//                              removed ones: a registration says when one it was made on was replaced or removed since
//   arrived(studyUid, sop, frameIndex?)        whether a request for that frame (without one: the whole object) needs no waiting
//   isStored(studyUid, sop)    whether the whole file is here, also one that was not looked at yet
//   comesWhenAsked(studyUid, sop)              whether single frames of the object are only brought for a request that waits for
//                              them (a slide of a host that brings byte ranges): arrived() is false until then
//   tryAgain(studyUid, seriesUid?)  the reader's "Try again": what the viewer failed on is asked for now -> how many
//   demand(view)               what the panes show (demand.js), for the handles' demand() (section 4)
//   loadCounts(studyUid)       {prepared, source, waited}: the frames that were made ready to show since the study was opened, each
//                              one of each content once: out of a prepared asset, out of the file, and how many of them
//                              were asked for, or were to be on the screen, before they were here. Not the series list's pictures
//   on("studychanged", fn)     {studyUid, layout: boolean (studies.metadata has something new), summary, replaced: Set(sop: what
//                              is shown of it is wrong; also one that failed or was removed), reread: Set(sop), arrived: Set(sop),
//                              failed: Set(sop), added: Set(sop: named after the list had been complete), exchanged: Set(sop: the
//                              host says another content), corrected: Set(sop: its metadata is another)}; merged over `gather` ms, but for `replaced`, `failed` and removals,
//                              which are told at once
//   on("revoked", fn)          {studyUid, reason}, before anything is dropped
//
// Loaded as a module script; registers globalThis.DVStorageStudySource, which DVStudySource.create("storage", opts) uses.

import { ACCESS_DENIED, CODEC_UNSUPPORTED, DATA_DAMAGED, DATA_PENDING, STORAGE_FAILED, STUDY_NOT_FOUND, UNSUPPORTED, WORKERS_UNAVAILABLE } from "../../errors.js";
import { bySopFile, coded, fitDimensionsToViewport, frameCountOf, hasEmbeddedOverlay, renderOptions } from "../decode/frame-jobs.js";
import { withAskedWindow } from "../decode/frame-texture.js";
import { registrationSeries } from "../decode/registration-jobs.js";
import { isVideo } from "../decode/video-source.js";
import { partsCover, readRange } from "../providers/worker-readable.js";
import { WasmStudySource } from "../decode/wasm-source.js";
import { studySummary } from "../index/file-index.js";
import viewerCore from "../viewer-core/index.js";
import { THUMB_VIEWPORT } from "../../prepare/formats.js";
import { frameSlabs, indexParts, isVolumeOfPlan, storedVolume } from "../../prepare/series-assets.js";
import { Demand } from "./demand.js";
import { RangedFrames, headWanted, mergeRanges, uncovered } from "./ranged-index.js";
import { PreparedAssets, fromOf } from "./prepared.js";
import { ReadTurns } from "./read-turns.js";
import { StudyCatalog, damaged } from "./storage-index.js";

const VC = viewerCore;

// No `render`: a pane draws the stored image or nothing. (studies.render still answers: the series list's small pictures and
// the colour images that the browser draws itself come from it.)
export const STORAGE_CAPABILITIES = Object.freeze(["textureFirst", "metadata", "imageTexture", "imageStackTexture", "mprVolumeTexture", "mprVolumeSlices", "pdf", "histogram", "addObjects", "wsi", "register", "segmentations", "parametricMaps", "palettes", "overlays"]);

// How long what the host failed for good is asked for once more after the reader's "Try again" (contract section 4):
// with no answer by then, it is failed again as the host last said.
export const ASK_AGAIN_MS = 30000;

const TIMING = Object.freeze({
  poll: 5000, // changes() without an event, while something is still to come
  retry: 1000, // changes() again after it failed, while a picture that is being saved waits for it
  idle: 60000, // and when nothing is
  answer: 30000, // a call of the host that takes longer is taken for lost
  gather: 400, // between two "studychanged" that are not urgent
  reindex: 300, // between two looks at an object that is still arriving
  layout: 2000, // `ready` waits no longer than this for headers
  prepared: 1000, // and nothing longer than this for the store of prepared assets
  again: 2000, // an asset that wasn't there is asked for again after this
  askAgain: ASK_AGAIN_MS, // a host failure the reader tried again and the host didn't answer is failed again after this
});
const HEADER_BATCH = 200; // headers asked of the host in one call
const READ_BATCH = 16; // files read by one job
const HEADER_JOB = 64; // host headers turned into metadata by one job
const PATIENT = "storage"; // the one patient: who is the same patient is the host's to say

const GATHER_FILES = 10; // ms: files that the host gives within it are read by one job
const LATE_FILES = 250; // ms: a file that the host gives later than that no longer keeps others from being asked for
const SILENT_FILES = 64; // asked for, late and not given yet: with more of them only what a pane waits for is asked for
const HEADER_MISSES = 2; // how often a header may not come, or not fit, before it is told
const HEADER_THROWS = 4; // calls for headers that fail one after the other without an answer, before the next poll is waited for
const KEPT_KEYS = 64; // texture keys of one instance, before those that the cache let go are forgotten

// Contract 1.2: a host that brings byte ranges on demand (handle.onDemand.bytes). Of these objects the viewer asks for the
// header's bytes and then those of the frames that it draws, never all of them: whole slide images, whose levels are
// gigabytes and of which a view shows a few tiles.
const RANGED_SOP_CLASSES = new Set(["1.2.840.10008.5.1.4.1.1.77.1.6"]);
// The picture of a slide in the series list is its smallest level, of which one tile is drawn. A slide may have only a large one:
// where all of that would have to be fetched, it isn't for the picture alone.
const SLIDE_PICTURE_BYTES = 50e6;
// A request's priority (decode-pool.js) as the demand's (section 4): what the reader looks at, and what is loaded ahead.
const DEMAND_PRIORITY = { interactive: "interactive", texture: "interactive", thumbnail: "thumbnail", prefetch: "next", background: "background" };
const DEMAND_RANK = { interactive: 0, thumbnail: 1, visible: 2, next: 3, background: 4 };

// Contract 1.5: bytes of single frames (handle.frames) that are kept.
const BROUGHT_BYTES = 64 * 1048576;
// A frame's bytes as the fragment they are in a file: an item's tag and length before them, an even number of them.
function itemOf(bytes) {
  const length = bytes.length + (bytes.length % 2);
  const out = new Uint8Array(8 + length);
  out.set([0xfe, 0xff, 0x00, 0xe0]);
  new DataView(out.buffer).setUint32(4, length, true);
  out.set(bytes, 8);
  return out;
}

const closedError = () => coded("LOCAL_SOURCE_CLOSED", "the study is closed");
const cancelledError = () => coded("CANCELLED", "Request cancelled by the client before it finished");
const sopOf = (payload) => String((payload && payload.sopInstanceUID) || "").trim();
const studyOf = (payload) => String((payload && (payload.studyInstanceUID || payload.studyUid)) || "").trim();
const seriesOf = (payload) => String((payload && payload.seriesInstanceUID) || "").trim();

// The metadata without what only says where in the file something is.
const shownMetadata = (metadata) => JSON.stringify(metadata, (key, value) => (key === "PixelData" || key === "BulkDataURI" ? undefined : value));

// The first value of an element of a DICOM JSON header, as text.
function valueOf(dicom, tag) {
  const element = dicom[tag] || dicom[tag.toLowerCase()];
  const value = element && Array.isArray(element.Value) ? element.Value[0] : undefined;
  return value === undefined || value === null ? "" : String(value).replace(/\0+$/, "").trim();
}

// Whether the readable has all the bytes of its object. One of another kind than "parts" always does.
const allHere = ({ kind, size, parts }) => kind !== "parts" || !Array.isArray(parts) || parts.reduce((n, part) => n + part.length, 0) >= size;

// Whether nothing more comes of an object in this state (storage-index.js stateOf): it is here, was removed, or failed for good.
const isOver = ({ state, error }) => state === "complete" || state === "removed" || (state === "failed" && !(error && error.retrying));

// Whether the instance was read from its series' index, and no header came since.
const isIn = (entry) => entry.indexed && !entry.headerStale;

// Whether the host refuses the study with `error`, rather than failing to answer.
const refuses = (error) => !!error && typeof error.code === "string" && error.code.startsWith("DV_") && error.code !== STORAGE_FAILED;

// Whether it says that the study may not be shown (any more): open() throws these, and asking again doesn't help.
const takenBack = (error) => !!error && (error.code === ACCESS_DENIED || error.code === STUDY_NOT_FOUND);

// What a removed instance, or one that never came, says of itself; who and what study it is of is said by others (_stand).
const OWN_KEYS = ["Modality", "SeriesNumber", "SOPInstanceUID", "SOPClassUID", "TransferSyntaxUID", "InstanceNumber", "AcquisitionNumber", "NumberOfFrames", "Rows", "Columns", "SamplesPerPixel", "PhotometricInterpretation", "BitsAllocated", "BitsStored", "HighBit", "PixelRepresentation", "ImageType", "ImagePositionPatient", "ImageOrientationPatient", "SliceLocation", "PixelSpacing", "FrameOfReferenceUID"];
const STUDY_KEYS = ["StudyDate", "StudyTime", "StudyDescription", "AccessionNumber", "PatientName", "PatientID", "PatientBirthDate", "PatientSex"];
const SERIES_KEYS = ["Modality", "SeriesNumber", "SeriesDescription", "SeriesDate", "SeriesTime", "BodyPartExamined", "Laterality", "ProtocolName"];
const without = (from, keys) => Object.fromEntries(Object.entries(from).filter(([key]) => !keys.includes(key)));
const pick = (from, keys) => Object.fromEntries(keys.filter((key) => from[key] !== undefined).map((key) => [key, from[key]]));

// What a failure to decode says of the request or of this page, not of the image.
const NOT_THE_IMAGE = new Set([DATA_PENDING, STORAGE_FAILED, WORKERS_UNAVAILABLE, "CANCELLED", "LOCAL_SOURCE_CLOSED", "LOCAL_WORKER_FAILED", "LOCAL_FRAME_OUT_OF_RANGE"]);

// A decoder that stopped (no memory, a trap): what the browser says of it.
const STOPPED = /memory|unreachable|allocation|out of bounds|call stack/i;

// What is told of an image that can't be drawn though all of it is here; every other failure is its pixel data's.
const UNDECODED = {
  LOCAL_UNSUPPORTED_VIDEO: [CODEC_UNSUPPORTED, "this viewer can't play its kind of video"],
  LOCAL_FILE_TOO_LARGE: [UNSUPPORTED, "its file is too large to be read whole here"],
};

const sameSpans = (a, b) => {
  if (!a || !b || !a.spans || !b.spans || b.spans.length < a.spans.length) return false;
  if (a.pixelDataOffset !== b.pixelDataOffset || JSON.stringify(a.pixel) !== JSON.stringify(b.pixel)) return false;
  for (let i = 0; i < a.spans.length; i += 1) if (a.spans[i] !== b.spans[i]) return false;
  return true;
};

// `promise`, or a rejection once `ms` (null: no limit) have gone by (the error's `late`) or `signal` aborts.
function within(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = ms === null ? undefined : setTimeout(() => reject(Object.assign(coded(STORAGE_FAILED, "the storage did not answer"), { late: true })), ms);
    const stop = () => reject(closedError());
    signal.addEventListener("abort", stop, { once: true });
    const done = (settle) => (value) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      settle(value);
    };
    if (signal.aborted) stop();
    Promise.resolve(promise).then(done(resolve), done(reject));
  });
}

// ---- one open study --------------------------------------------------------------------------------------------------------

class StudyLink {
  constructor(source, studyUid) {
    this.source = source;
    this.studyUid = studyUid;
    this.handle = null;
    this.catalog = new StudyCatalog(studyUid, this._catalogOptions());
    this.waiters = new Set();
    this.hinted = -1; // the highest revision an event told of
    this._unnumbered = { heard: 0, answered: 0 }; // events that named no revision
    this._answers = 0; // calls of changes() that answered or failed
    this._onAnswer = new Set(); // what waits for the next one
    this.lost = false;
    this._syncing = null;
    this._again = false;
    this._timers = new Map(); // name -> timeout
    this.said = 0; // how many demands were sent to the host
    this._asking = false; // a headers() call is running
    this._askLater = false; // the last one failed: the next poll asks again
    this._headerBatch = HEADER_BATCH; // smaller while the host fails every call
    this._reading = 0; // files being asked for or read, in batches
    this._silent = 0; // files that the host was asked for and is late with
    this._pollAt = 0;
    this.wanted = new Map(); // sop -> its place in the viewer's last demand(): read in that order
    this.wantedSeries = new Set();
    this._news = this._noNews();
    this._toldAt = 0;
    this.prepared = new PreparedAssets({ store: null, timing: source.timing });
    this._indexes = new Map(); // series -> {name (what it is made of), isHeld, index}
    this._indexesAt = -1; // the revision of the last look at them
    this.counts = { prepared: 0, source: 0, waited: 0 };
    this.awaited = new Set(); // "sop" or "sop:frame": was to be on the screen, and wasn't here
    this.ranged = false; // the host brings byte ranges on demand (1.2: handle.onDemand.bytes)
    this.framed = false; // ...and single frames (1.5: handle.onDemand.frames)
  }

  // The host's readable of the instance. One of a host that brings ranges may have holes (worker-readable.js `sparse`).
  async readableOf(sop) {
    const readable = await this._ask(() => this.handle.readable(sop));
    return this.ranged && readable && readable.kind === "parts" ? { ...readable, sparse: true } : readable;
  }

  get closed() {
    return this.source.closed || this.lost;
  }

  _ask(call) {
    return within(call(), this.source.timing.answer, this.source.signal);
  }

  _timer(name, ms, fn) {
    if (this._timers.has(name) || this.closed) return;
    this._timers.set(name, setTimeout(() => {
      this._timers.delete(name);
      if (!this.closed) fn();
    }, ms));
  }

  _stopTimer(name) {
    clearTimeout(this._timers.get(name));
    this._timers.delete(name);
  }

  async open() {
    const { storage, signal } = this.source;
    const until = Date.now() + this.source.timing.answer;
    const opening = Promise.resolve(storage.open(this.studyUid, { signal }));
    // A handle that comes after the source was closed, or too late, is given back.
    opening.then((handle) => this.closed && handle && handle !== this.handle && handle.close(), () => {});
    this.handle = await within(opening, this.source.timing.answer, signal);
    if (!this.handle) throw coded(STORAGE_FAILED, "the storage gave no study");
    this.prepared = new PreparedAssets({ store: this.handle.prepared, timing: this.source.timing, isBusy: () => this.source.hasPendingInteractive() });
    const { onDemand } = this.handle;
    this.ranged = !!onDemand && typeof onDemand === "object" && onDemand.bytes === true;
    this.framed = this.ranged && onDemand.frames === true && typeof this.handle.frames === "function";
    if (this.ranged && onDemand.rest === false) this.catalog.onlyAsked = RANGED_SOP_CLASSES;
    // Listened to before the snapshot is asked for: nothing can change between the two unheard.
    this._unsubscribe = this.handle.subscribe((event) => this._heard(event));
    this._applied(await this._snapshot(until));
    // What an event told of meanwhile may not be in it.
    if (this.hinted > this.catalog.revision) this.sync();
    this._plan();
    await this._laidOut();
  }

  // The first snapshot, applied -> its difference. A call that fails is made again until `until`, unless the host refuses.
  async _snapshot(until) {
    const { signal, timing } = this.source;
    for (;;) {
      let failure = null;
      try {
        const snapshot = await within(this.handle.snapshot(), Math.max(1, until - Date.now()), signal);
        if (this.closed) throw closedError();
        const diff = this.catalog.applySnapshot(snapshot);
        if (this.catalog.known) return diff;
      } catch (error) {
        failure = error;
      }
      if (this.closed) throw closedError();
      if (refuses(failure)) throw failure;
      if (Date.now() + timing.poll >= until) throw coded(STORAGE_FAILED, (failure && failure.message) || "the storage gave no snapshot of the study");
      await within(new Promise((resolve) => setTimeout(resolve, timing.poll)), null, signal);
    }
  }

  // Until every header that is there has been laid out; no longer than timing.layout, and not for what has yet to arrive.
  _laidOut() {
    const waiting = () => [...this.catalog.entries.values()].some((e) => !e.record && (e.state.header === "ready" || e.state.bytes === "complete") && !this.catalog.stateOf(e).error && e.state.bytes !== "removed");
    if (!waiting()) return undefined;
    return new Promise((resolve, reject) => {
      const waiter = { wake: () => (this.closed ? reject(closedError()) : !waiting() && done()) };
      const done = () => {
        this.waiters.delete(waiter);
        this._stopTimer("layout");
        resolve();
      };
      this.waiters.add(waiter);
      this._timer("layout", this.source.timing.layout, done);
    });
  }

  /** Whether an instance has its row: from its series' prepared index, or by a worker. */
  get isLaidOut() {
    return [...this.catalog.entries.values()].some((e) => !!e.record && !e.record.standIn && e.state.bytes !== "removed");
  }

  // Until an object that the viewer saved has its row -> null, or why it has none (it is no part of the study then).
  async localLaidOut(sop) {
    const until = Date.now() + this.source.timing.answer;
    while (!this.closed) {
      const entry = this.catalog.entries.get(sop);
      if (!entry) return "removed";
      if (entry.record && !entry.record.standIn && entry.read !== "none") return null;
      const { error } = this.catalog.stateOf(entry);
      if (entry.local && (error || Date.now() >= until)) {
        this.catalog.dropLocal(entry);
        this.source._forget(this);
        Object.assign(this._news, { any: true, layout: true });
        this._tell();
        return (error && error.message) || "unreadable";
      }
      if (!entry.local && error) return error.message;
      await Promise.race([this.next({}), new Promise((resolve) => setTimeout(resolve, 100))]);
    }
    return "closed";
  }

  // ---- the stored state --------------------------------------------------------------------------------------------------

  _heard(event) {
    if (this.closed || !event) return;
    if (event.type === "revoked") {
      this.source._revoke(this, event.reason);
      return;
    }
    if (event.type !== "changed") return;
    const revision = Number(event.revision);
    if (revision > this.hinted) this.hinted = revision;
    if (!Number.isFinite(revision)) this._unnumbered.heard += 1;
    // An event of something that is applied already is an old one. During a call it asks for one more after it: however
    // many come, that is one call, and what the running call answers may be from before the event.
    if (!Number.isFinite(revision) || this.hinted > this.catalog.revision) this.sync();
  }

  // Calls changes() once, or once more if one is running: what it answers may be from before the caller's reason to ask.
  sync() {
    if (this.closed || !this.catalog.known) return Promise.resolve();
    if (this._syncing) {
      this._again = true;
      return this._syncing;
    }
    const run = async () => {
      let since;
      do {
        this._again = false;
        since = this.catalog.revision;
        const asked = this.said;
        const { heard } = this._unnumbered;
        let changes;
        try {
          changes = await this._ask(() => this.handle.changes(since));
        } finally {
          this._answered();
        }
        if (this.closed) return;
        this._applied(this.catalog.applyChanges(changes, { asked }));
        this._unnumbered.answered = heard;
      } while (!this.closed && (this._again || (this.hinted > this.catalog.revision && this.catalog.revision > since)));
    };
    this._syncing = run()
      .catch((error) => {
        // The event "revoked" may have been lost. Any other failure: asked again by the next poll.
        if (takenBack(error) && !this.closed) this.source._revoke(this, "access");
      })
      .then(() => {
        this._syncing = null;
        this._plan();
      });
    return this._syncing;
  }

  _applied(diff) {
    if (!diff || !diff.any) return;
    const { source } = this;
    const news = this._news;
    // Answered: the host is told what is waited for without it.
    if (diff.answered.length) source._demand.again(this.studyUid);
    for (const entry of diff.replaced) {
      source._dropRecord(this, entry);
      news.replaced.add(entry.sop);
      news.layout = true;
    }
    this._letGo(diff.replaced);
    for (const entry of diff.header) {
      Object.assign(entry, { dicom: null, heldDicom: null, heldFor: 0, dicomAsked: false, headerIn: false, headerStale: true, headerTrouble: null });
      if (entry.filePatient) Object.assign(entry, { filePatient: "", trouble: null });
    }
    for (const entry of diff.moved) if (entry.record) source._placeRecord(this, entry, entry.record.metadata);
    for (const entry of [...diff.failed, ...diff.removed]) {
      news.failed.add(entry.sop);
      news.replaced.add(entry.sop); // whatever is shown of it goes at once: pictures, values, its header's words
      news.urgent = true;
    }
    // The host tries again: nothing says any more that it failed.
    for (const entry of diff.again) news.failed.add(entry.sop);
    // One that failed before its header came gets a place in its series that says so (_stand).
    if (diff.added.length || diff.moved.length || diff.entitled.length || diff.removed.length || diff.listing || [...diff.failed, ...diff.again].some((e) => !e.record)) news.layout = true;
    if (diff.replaced.length) news.urgent = true;
    if (diff.summary) {
      news.summary = true;
      for (const entry of this.catalog.entries.values()) this._comparePatient(entry);
    }
    for (const entry of diff.joined) news.added.add(entry.sop);
    for (const entry of diff.exchanged) if (!news.added.has(entry.sop)) news.exchanged.add(entry.sop);
    if (diff.failed.length || diff.again.length || diff.removed.length || diff.summary) source._forget(this);
    news.any = true;
    this._tell();
    this.wake();
  }

  // What was prepared from the entries, or of them with others, is not of what they are now. Nor is it what a pane waited for.
  _letGo(entries) {
    if (!entries.length) return;
    const sops = new Set(entries.map((e) => e.sop));
    this.prepared.letGo(sops);
    for (const { state } of entries) this._indexes.delete(state.series);
    for (const name of this.awaited) if (sops.has(name.split(":")[0])) this.awaited.delete(name);
  }

  wake() {
    for (const waiter of [...this.waiters]) waiter.wake();
  }

  /** Resolves at the next thing that changes here (applied, read, closed), or when `entry` is cancelled. */
  next(entry) {
    return new Promise((resolve) => {
      const waiter = {
        wake: () => {
          this.waiters.delete(waiter);
          resolve();
        },
      };
      this.waiters.add(waiter);
      entry.wake = waiter.wake;
      this._timer("plan", 0, () => this._plan());
    });
  }

  // ---- news ---------------------------------------------------------------------------------------------------------------

  _noNews() {
    return { any: false, urgent: false, layout: false, summary: false, replaced: new Set(), reread: new Set(), arrived: new Set(), failed: new Set(), added: new Set(), exchanged: new Set(), corrected: new Set() };
  }

  _tell() {
    const news = this._news;
    if (!news.any || this.closed) return;
    const wait = this._toldAt + this.source.timing.gather - Date.now();
    if (news.urgent || wait <= 0) this._send();
    else this._timer("news", wait, () => this._send());
  }

  _send() {
    const { any, urgent, ...told } = this._news;
    this._news = this._noNews();
    this._toldAt = Date.now();
    this._stopTimer("news");
    this.source._emit("studychanged", { studyUid: this.studyUid, ...told });
  }

  untold(sop) {
    const { replaced, reread, arrived, failed, corrected } = this._news;
    return [replaced, reread, arrived, failed, corrected].some((sops) => sops.has(sop));
  }

  _answered() {
    this._answers += 1;
    for (const resolve of this._onAnswer) resolve();
    this._onAnswer.clear();
  }

  // The next answer of changes() (or failure), asked for again soon after one that failed. While events come one after the other
  // a sync() goes on calling: what waits doesn't wait for its end.
  _answer() {
    if (this._syncing) return new Promise((resolve) => this._onAnswer.add(resolve));
    this._soon = this._soon || new Promise((resolve) => setTimeout(resolve, this.source.timing.retry)).then(() => {
      this._soon = null;
      this.sync();
      return this._syncing ? this._answer() : undefined;
    });
    return this._soon;
  }

  changing(sops, asked) {
    if (this.closed) return null;
    const of = asked[this.studyUid] = asked[this.studyUid] || { revision: this.hinted, events: this._unnumbered.heard, answers: this._answers };
    const isStale = (entry) => !!entry && (entry.headerStale || (!!entry.dicom && (entry.laying || entry.reading)));
    if (sops.some((sop) => isStale(this.catalog.entries.get(String(sop))))) return { done: this.next({}), isKnown: true };
    if (of.revision > this.catalog.revision || of.events > this._unnumbered.answered) return { done: this._answer(), isKnown: true, isUntold: true };
    // A call that runs is only waited for until it answers.
    if (this._syncing && this._answers === of.answers) return { done: this._answer(), isKnown: false };
    if (!this._news.any) return null;
    this._send();
    return { done: Promise.resolve(), isKnown: true };
  }

  // ---- what to do next --------------------------------------------------------------------------------------------------

  _plan() {
    if (this.closed || !this.catalog.known) return;
    this._lookForIndexes();
    for (const entry of this.catalog.entries.values()) if (this._toRead(entry)) this._hasHeader(entry);
    this._askHeaders();
    this._layHeaders();
    this._readFiles();
    const { poll, idle } = this.source.timing;
    const open = this.hinted > this.catalog.revision || this.catalog.listing !== "complete" || [...this.catalog.entries.values()].some((e) => e.state.bytes !== "removed" && (e.read !== "complete" || (e.local && e.listed) || e.trouble || e.headerTrouble || e.headerStale || e.strange || e.state.bytes !== "complete"));
    if (!open) this._offerIndexes();
    // Only ever brought forward: what the poll tries again must not wait for the events to stop.
    const at = Date.now() + (open ? poll : idle);
    if (this._timers.has("poll") && this._pollAt <= at) return;
    this._stopTimer("poll");
    this._pollAt = at;
    this._timer("poll", at - Date.now(), () => this._poll());
  }

  // Everything that failed is tried again.
  _poll() {
    for (const entry of this.catalog.entries.values()) {
      // Another patient's file stays that: the summary or a header has to say otherwise.
      entry.retry = !entry.filePatient;
      entry.headerRetry = true;
      this._comparePatient(entry, true);
      if (entry.heldDicom) continue;
      if (entry.dicomAsked && !entry.dicom && !entry.headerIn && !this._asking) entry.dicomAsked = false;
    }
    this._askLater = false;
    this._after();
    this.sync();
  }

  // What the reader asked the host for once more and it didn't answer within timing.askAgain is failed again, as the host
  // last said; it can be tried again.
  _askUntil() {
    const asked = [...this.catalog.entries.values()].filter((e) => e.askAgain);
    if (!asked.length) return;
    const first = Math.min(...asked.map((e) => e.askAgain.until));
    this._timer("askAgain", Math.max(0, first - Date.now()), () => {
      const now = Date.now();
      const over = asked.filter((e) => e.askAgain && e.askAgain.until <= now);
      for (const entry of over) {
        entry.askAgain = false;
        this._news.failed.add(entry.sop);
      }
      if (over.length) {
        this._news.any = this._news.urgent = true;
        this.source._demand.again(this.studyUid);
        this._after();
      }
      this._askUntil();
    });
  }

  // A storage written for contract 1.0 isn't asked again for what it failed for good: it may not know to answer.
  _catalogOptions() {
    const [major, minor] = String((this.source.storage && this.source.storage.contract) || "").split(".").map(Number);
    return { asksAgain: major > 1 || (major === 1 && minor >= 1) };
  }

  // The reader's "Try again", of a series or of the whole study: what the viewer failed on is asked for now and not
  // with the next poll, and is on its way until it fails again. What the host failed for good is named once more in
  // demand, until the host answers (docs/viewer-host-contract.md section 4). -> how many.
  tryAgain(series) {
    const { catalog } = this;
    const failed = [...catalog.entries.values()].filter((e) => (!series || e.state.series === series) && catalog.stateOf(e).state === "failed" && catalog.canTry(e));
    if (!failed.length) return 0;
    for (const entry of failed) {
      this._news.failed.add(entry.sop);
      if (entry.state.bytes === "failed") {
        // sent: the number of the demand that first named it (_sayDemand).
        entry.askAgain = { until: Date.now() + this.source.timing.askAgain, sent: 0 };
        this._askUntil();
        continue;
      }
      Object.assign(entry, { trouble: null, undecoded: null, retry: true, lookAgain: 0 });
      if (entry.headerTrouble) Object.assign(entry, { headerTrouble: null, headerRetry: true, headerMisses: HEADER_MISSES });
      if (!entry.dicom && !entry.headerIn && !this._asking) entry.dicomAsked = false;
      if (!entry.record) this._news.layout = true;
    }
    this.source._forget(this);
    this.source._demand.again(this.studyUid);
    this._news.any = this._news.urgent = true;
    this._askLater = false;
    this._after();
    this.sync();
    return failed.length;
  }

  // ---- prepared indexes ----------------------------------------------------------------------------------------------------

  // Asks the store for the index of every series that is all there and of which a file has yet to be read. Its headers and
  // files are left alone meanwhile, for no longer than timing.prepared.
  _lookForIndexes() {
    const { catalog, prepared } = this;
    if (!prepared.canGet || catalog.listing !== "complete" || this._indexesAt === catalog.revision) return;
    this._indexesAt = catalog.revision;
    for (const series of new Set([...catalog.entries.values()].map((e) => e.state.series))) {
      const unread = catalog.heldEntries(series).some((e) => e.read !== "complete" || e.headerStale);
      const name = unread ? this._seriesName(series) : null;
      const known = this._indexes.get(series);
      if (!name || (known && known.name === name)) continue;
      this._lookForIndex(series, name);
    }
  }

  // What an index of the series is made of now, as a text; null while it can have none.
  _seriesName(series) {
    const from = fromOf(this.catalog.heldEntries(series), { header: true });
    return from && JSON.stringify(from);
  }

  async _lookForIndex(series, name) {
    const look = { name, isHeld: true, index: null };
    this._indexes.set(series, look);
    const release = () => {
      look.isHeld = false;
      this._plan();
    };
    const timer = setTimeout(release, this.source.timing.prepared);
    const index = await this.prepared.index(series, () => fromOf(this.catalog.heldEntries(series), { header: true }));
    clearTimeout(timer);
    look.isHeld = false;
    if (this.closed || this._indexes.get(series) !== look) return;
    if (index && this._seriesName(series) === name) {
      look.index = index;
      this.source._indexed(this, series, index);
    }
    this._after();
  }

  _isHeld(entry) {
    const look = this._indexes.get(entry.state.series);
    return !!look && look.isHeld;
  }

  /** The prepared index of the series as it is now, or null. */
  indexOf(series) {
    const look = this._indexes.get(series);
    return look && look.index && this._seriesName(series) === look.name ? look.index : null;
  }

  // Once the study is all there and read: the indexes that the store didn't have.
  _offerIndexes() {
    const { catalog } = this;
    if (catalog.listing !== "complete" || this._offeredAt === catalog.revision) return;
    // Not while a file is read again: what it was read as until then may have another header.
    if ([...catalog.entries.values()].some((e) => catalog.stateOf(e).state === "arriving")) return;
    this._offeredAt = catalog.revision;
    for (const series of new Set([...catalog.entries.values()].map((e) => e.state.series))) {
      const entries = catalog.heldEntries(series);
      const from = fromOf(entries, { header: true });
      if (!from || entries.every((e) => e.indexed) || !entries.every((e) => this.isRow(e))) continue;
      this.prepared.offerIndex(series, () => this.source._makeIndex(this, series, JSON.stringify(from)), from);
    }
  }

  /** Whether the entry's row is all that its file and the header that the host names now say: an index may have it. */
  isRow(entry) {
    return !!entry.header && entry.readWith === entry.state.headerContent && this.catalog.stateOf(entry).state === "complete";
  }

  // The host's headers that are ready and not here: the ones that didn't come before are asked for last, and first one of
  // each series that has none yet. What a series is (its modality, side, view, description) is in any of its headers: so
  // every series is known early, and a hanging protocol finds the series it names among them.
  async _askHeaders() {
    if (this._asking || this._askLater) return;
    const known = new Set([...this.catalog.entries.values()].filter((e) => e.dicom || e.dicomAsked || (e.record && !e.record.standIn)).map((e) => e.state.series));
    const firsts = new Set();
    const ready = [...this.catalog.entries.values()].filter((e) => e.state.header === "ready" && !e.dicomAsked && e.state.bytes !== "removed" && !this._isHeld(e));
    for (const e of ready) {
      if (known.has(e.state.series)) continue;
      known.add(e.state.series);
      firsts.add(e);
    }
    const entries = ready.sort((a, b) => (a.headerMisses || 0) - (b.headerMisses || 0) || (firsts.has(b) ? 1 : 0) - (firsts.has(a) ? 1 : 0)).slice(0, this._headerBatch);
    if (!entries.length) return;
    this._asking = true;
    const asked = new Map(entries.map((e) => [e.sop, { entry: e, of: e.state.headerContent }]));
    for (const entry of entries) entry.dicomAsked = true;
    const round = { throws: 0, down: null, late: false };
    await this._askThese(asked, [...asked.keys()], round);
    if (this.closed) return;
    // One that is ready and doesn't come: told after a few times, and asked for with every poll.
    for (const { entry, why } of asked.values()) {
      if (isIn(entry)) continue;
      entry.headerMisses = (entry.headerMisses || 0) + 1;
      if (entry.headerMisses > HEADER_MISSES) this._headerTroubled(entry, why || round.down || "its header could not be read");
    }
    this._asking = false;
    this._askLater = !!round.down;
    this._headerBatch = round.down && !round.late ? Math.max(1, this._headerBatch >> 2) : HEADER_BATCH;
    this._after();
  }

  // The headers of `sops`; what came is no longer in `asked`. One that the host can't give takes its call down with it: the rest
  // is asked for by halves, so that it keeps no other away. A host that fails every call is left alone (round.down), and at once
  // one that doesn't answer: each further call would wait as long again.
  async _askThese(asked, sops, round) {
    let failed = null;
    let answers = null;
    try {
      answers = this.handle.headers(sops)[Symbol.asyncIterator]();
      for (;;) {
        const { done, value } = await this._ask(() => answers.next());
        if (this.closed) {
          if (answers.return) Promise.resolve(answers.return()).catch(() => {});
          return;
        }
        if (done) break;
        const ask = value && asked.get(value.sop);
        if (!ask || !value.dicom || typeof value.dicom !== "object") continue;
        asked.delete(value.sop);
        round.throws = 0;
        // Corrected while it was on its way: asked for again (dicomAsked is false then).
        if (ask.entry.state.headerContent !== ask.of) continue;
        // Its series' index came first: that is this header, with the file's.
        if (isIn(ask.entry)) continue;
        this._fits(ask.entry, value.dicom);
        this._layHeaders(false);
      }
    } catch (error) {
      failed = error;
    }
    if (this.closed || !failed) return;
    round.throws += 1;
    const rest = sops.filter((sop) => asked.has(sop) && !isIn(asked.get(sop).entry));
    for (const sop of rest) asked.get(sop).why = failed.message;
    if (failed.late && answers) {
      if (answers.return) Promise.resolve(answers.return()).catch(() => {});
      if (!rest.length) return;
      Object.assign(round, { down: failed.message, late: true });
      // The host stood still at this one: the next call asks for it after the others.
      const { entry } = asked.get(rest[0]);
      entry.headerMisses = (entry.headerMisses || 0) + 1;
      return;
    }
    if (round.throws >= HEADER_THROWS && rest.length) {
      round.down = failed.message || "its header could not be read";
      return;
    }
    if (rest.length < 2) return;
    // The later half first: the one that failed is more often before the others.
    const middle = rest.length >> 1;
    for (const part of [rest.slice(middle), rest.slice(0, middle)]) if (!this.closed && !round.down) await this._askThese(asked, part, round);
  }

  // `code`: DV_STORAGE_FAILED, or DV_WORKERS_UNAVAILABLE where the viewer could not read it for want of a decode worker.
  _headerTroubled(entry, message, code = STORAGE_FAILED) {
    this.source._troubled(this, entry, { code, message, retrying: true }, "headerTrouble");
  }

  // Takes `dicom` as the entry's header if it is this instance's of this study, of the summary's patient. Nothing is made from
  // one that isn't: not a row, not a name.
  _fits(entry, dicom) {
    if (valueOf(dicom, "00080018") !== entry.sop || valueOf(dicom, "0020000D") !== this.studyUid) {
      this._headerTroubled(entry, "the header given for it is another object's");
      return;
    }
    if (this.otherPatient(valueOf(dicom, "00100020"))) {
      // While the patient is being corrected one of the two comes first: the other is waited for.
      entry.heldDicom = dicom;
      entry.heldFor = (entry.heldFor || 0) + 1;
      const correcting = entry.correctedAt > this.catalog.patientAt || this.catalog.patientAt > 0;
      if (!correcting || entry.heldFor > HEADER_MISSES) this._headerTroubled(entry, "its header has another patient ID than the study");
      return;
    }
    Object.assign(entry, { dicom, dicomOf: entry.state.headerContent, heldDicom: null, heldFor: 0, headerStale: true, headerMisses: 0, headerTrouble: null });
  }

  /** Whether `patientId` (an instance's) is another than the summary's; not known isn't another. */
  otherPatient(patientId) {
    const [own, told] = [patientId, this.catalog.summary.patientId].map((id) => String(id === undefined || id === null ? "" : id).trim());
    return !!own && !!told && own !== told;
  }

  // Compares what is held of the entry with the patient that the summary names now. A header, or a row made from one, that was
  // taken before the summary changed waits for its own correction: `again` counts how long, then it is said.
  _comparePatient(entry, again = false) {
    const { dicom, heldDicom, record } = entry;
    if (heldDicom) this._fits(entry, heldDicom);
    else if (dicom && this.otherPatient(valueOf(dicom, "00100020"))) {
      entry.dicom = null;
      this._fits(entry, dicom);
    }
    if (entry.filePatient && !this.otherPatient(entry.filePatient)) Object.assign(entry, { filePatient: "", trouble: null });
    const strange = !!record && !record.standIn && entry.state.bytes !== "removed" && this.otherPatient(record.names.PatientID);
    if (strange !== entry.strange) {
      entry.strange = strange;
      this.source._forget(this);
      this._news.any = this._news.layout = true;
    }
    if (strange) {
      if (!again || entry.heldDicom || entry.dicom) return; // another header is here for it
      entry.strangeFor = (entry.strangeFor || 0) + 1;
      if (entry.strangeFor <= HEADER_MISSES) return;
      entry.strangeTold = true;
      this._headerTroubled(entry, "its header has another patient ID than the study");
    } else if (entry.strangeFor) {
      if (entry.strangeTold && !entry.heldDicom) entry.headerTrouble = null;
      Object.assign(entry, { strangeFor: 0, strangeTold: false });
    }
  }

  // Whether the header is taken over without the file: no file was read yet, or it can't be.
  _aheadOfFile(entry) {
    return !!entry.dicom && entry.headerStale && (entry.read === "none" || !!entry.damage || !!entry.trouble);
  }

  // The host's headers of instances whose file wasn't read yet, or can't be: turned into metadata by a worker, so that the
  // study is laid out before its files are read, and a correction shows on one that never will be.
  // Not `all`: in jobs of HEADER_JOB, and soon (what came within GATHER_FILES) where one is the first of its series: what the
  // series is is known then.
  _layHeaders(all = true) {
    const ready = [...this.catalog.entries.values()].filter((e) => this._aheadOfFile(e) && e.state.bytes !== "removed" && !e.laying && !e.reading && !(e.headerTrouble && !e.headerRetry));
    if (!all && ready.length && ready.length < HEADER_JOB) {
      const laid = new Set([...this.catalog.entries.values()].filter((e) => e.laying || (e.record && !e.record.standIn)).map((e) => e.state.series));
      if (ready.some((e) => !laid.has(e.state.series))) this._timer("layFirst", GATHER_FILES, () => this._layHeaders());
    }
    while (ready.length >= (all ? 1 : HEADER_JOB)) this._layBatch(ready.splice(0, HEADER_JOB));
  }

  async _layBatch(entries) {
    const looks = entries.map((entry) => ({ entry, version: entry.version, dicom: entry.dicom }));
    for (const entry of entries) Object.assign(entry, { laying: true, headerStale: false, headerRetry: false });
    const results = await this._headersOf(entries.map((e) => ({ id: e.sop, path: e.sop, dicom: e.dicom, known: e.known, transferSyntax: e.state.transferSyntax, size: e.state.size })), "interactive");
    if (this.closed) return;
    looks.forEach(({ entry, version, dicom }, i) => {
      entry.laying = false;
      const result = results[i];
      if (this._isOvertaken(entry, dicom)) return;
      if (entry.dicom !== dicom || entry.version !== version) entry.headerStale = true;
      else if (result.kind === "dicom") {
        entry.headerTrouble = null;
        this.source._laid(this, entry, result.metadata);
      } else {
        entry.headerStale = true;
        const { error } = result;
        const code = error && error.code === WORKERS_UNAVAILABLE ? WORKERS_UNAVAILABLE : STORAGE_FAILED;
        this._headerTroubled(entry, (error && error.message) || "its header names no study, series or instance", code);
      }
    });
    this._after();
  }

  // The rule of every look at a file: where the host has a header, the file is never read without it, nor is anything taken from
  // one that was; by itself the file could say what was corrected. Asked when a file is chosen (_readable), when it is read
  // (_readBatch) and of what came of it (_took, with the header it was read with). It goes by what the host says now and by
  // what is held, however it came to be missing: one that isn't held (any more) is asked for again, and the file waits.
  _hasHeader(entry, dicom = entry.dicom) {
    if (entry.state.header !== "ready" || dicom) return true;
    this.source._askHeaderAgain(entry);
    return false;
  }

  // Whether the series' index came while something was read with `dicom`: the index has the same header, and the file's.
  _isOvertaken(entry, dicom) {
    return isIn(entry) && entry.dicom !== dicom;
  }

  // Whether the file can be read now; a host's header that is here is laid out first.
  _readable(entry) {
    return this._toRead(entry) && this._hasHeader(entry) && !this._aheadOfFile(entry);
  }

  // Whether there are bytes of the entry that a look at the file would learn something from.
  _toRead(entry) {
    const { state } = entry;
    if (entry.reading || entry.laying || entry.damage || (entry.trouble && !entry.retry) || this._isHeld(entry)) return false;
    if (state.bytes === "complete") return entry.read !== "complete" || entry.headerStale || !!entry.trouble;
    if (state.bytes !== "partial") return false;
    // Of an object read by ranges only the header is looked for this way: its frames are found by RangedFrames.
    if (this.source._rangedHeaded(this, entry) && !entry.headerStale) return false;
    return (this._more(entry) || (entry.headerStale && entry.read === "partial")) && Date.now() >= (entry.lookAgain || 0);
  }

  // Whether more of a partial object is here than was looked at, and enough to learn something new.
  _more({ state, needBytes, looked, retry }) {
    return state.available >= (needBytes || 1) && (retry || looked === undefined || state.available > looked);
  }

  _readFiles() {
    const most = Math.max(2, this.source.poolSize + 1);
    // What a request waits for, then what the demand names, in its order.
    const asked = new Map(this.wanted);
    for (const { sops } of this.waiters) if (sops) for (const sop of sops) asked.set(sop, -1);
    while (this._reading < most) {
      const ready = [...this.catalog.entries.values()].filter((e) => this._readable(e));
      if (!ready.length) break;
      const wanted = ready.filter((e) => asked.has(e.sop)).sort((a, b) => asked.get(a.sop) - asked.get(b.sop));
      if (!wanted.length && this._silent >= SILENT_FILES) break;
      const unseen = ready.filter((e) => !e.record);
      const shown = ready.filter((e) => this.wantedSeries.has(e.state.series));
      const [batch, priority] = wanted.length ? [wanted, "interactive"] : shown.length ? [shown, "visible"] : unseen.length ? [unseen, "thumbnail"] : [ready, "prefetch"];
      this._readBatch(batch.slice(0, READ_BATCH), priority);
    }
    // One that can be looked at again a little later.
    const now = Date.now();
    const later = [...this.catalog.entries.values()].filter((e) => e.state.bytes === "partial" && !e.reading && e.lookAgain > now && this._more(e));
    if (later.length) this._timer("reindex", Math.max(1, Math.min(...later.map((e) => e.lookAgain)) - now), () => this._readFiles());
  }

  // Asks the host for the entries' files and reads what it gives, what came together in one job: one that the host is slow
  // with holds up no other.
  _readBatch(entries, priority) {
    const looks = entries.filter((entry) => this._hasHeader(entry)).map((entry) => ({ entry, version: entry.version, dicom: entry.dicom, dicomOf: entry.dicom ? entry.dicomOf : undefined, stale: !!entry.headerStale, whole: entry.state.bytes === "complete" }));
    if (!looks.length) return;
    for (const { entry } of looks) Object.assign(entry, { reading: true, headerStale: false, retry: false, looked: entry.state.available, lookAgain: Date.now() + this.source.timing.reindex });
    this._reading += 1;
    let asked = looks.length;
    let jobs = 0;
    let late = false;
    let held = true; // the place among `_reading`
    let given = [];
    let gathering = null;
    const free = () => {
      if (!held || jobs || (asked && !late)) return;
      held = false;
      this._reading -= 1;
    };
    const lateTimer = setTimeout(() => {
      late = true;
      this._silent += asked;
      free();
      if (!this.closed) this._plan();
    }, LATE_FILES);
    const read = async () => {
      clearTimeout(gathering);
      gathering = null;
      const part = given;
      given = [];
      jobs += 1;
      await this._readGiven(part, priority);
      jobs -= 1;
      free();
      if (this.closed) return;
      for (const look of part) {
        look.entry.reading = false;
        this._took(look);
      }
      this._after();
    };
    for (const look of looks) {
      const answered = () => {
        asked -= 1;
        if (late) this._silent -= 1;
        given.push(look);
        if (!asked) clearTimeout(lateTimer);
        if (!asked) read();
        else if (!gathering) gathering = setTimeout(read, GATHER_FILES);
      };
      (async () => {
        try {
          const { local, sop } = look.entry;
          look.readable = local ? { kind: "bytes", bytes: local, size: local.length } : await this.readableOf(sop);
          if (!look.readable || typeof look.readable !== "object") throw coded(STORAGE_FAILED, "the storage gave nothing to read");
        } catch (error) {
          look.error = error;
        }
        answered();
      })();
    }
  }

  // The looks that have a readable get their result, or an error.
  async _readGiven(looks, priority) {
    const good = looks.filter((look) => !look.error);
    const items = good.map(({ entry, readable, whole, dicom }) => ({
      id: entry.sop, path: entry.sop, readable, size: readable.size === undefined ? entry.state.size : readable.size,
      ...(dicom ? { dicom } : {}),
      ...(!whole && entry.resume ? { resume: entry.resume } : {}),
    }));
    const results = this.closed ? [] : await this._headersOf(items, priority);
    if (this.closed) return;
    good.forEach((look, i) => Object.assign(look, results[i].error ? { error: results[i].error } : { result: results[i] }));
  }

  // The header op over `items`; one that takes the job down with it is told from the others by asking for each alone.
  async _headersOf(items, priority) {
    if (!items.length) return [];
    try {
      return await this.source._headerJob(items, priority);
    } catch (error) {
      if (items.length === 1 || this.closed || error.code === WORKERS_UNAVAILABLE) return items.map(() => ({ error }));
      return (await Promise.all(items.map((item) => this._headersOf([item], priority)))).flat();
    }
  }

  _took({ entry, version, dicom, dicomOf, stale, whole, readable, result, error }) {
    // Another content now, or another header: looked at again.
    if (entry.version !== version || this._isOvertaken(entry, dicom)) return;
    if (entry.dicom !== dicom || !this._hasHeader(entry, dicom)) {
      entry.headerStale = true;
      return;
    }
    const troubled = (message, { code = STORAGE_FAILED, retrying = true } = {}) => {
      entry.headerStale = entry.headerStale || stale; // the header wasn't taken over
      this.source._troubled(this, entry, { code, message, retrying });
    };
    if (error || (result.kind === "unreadable" && result.reason === "storage")) {
      if (error && error.code === "LOCAL_OPFS_UNSUPPORTED") troubled(error.message, { code: UNSUPPORTED, retrying: false });
      else troubled((error && error.message) || "its file could not be read", { code: (error && error.code) || STORAGE_FAILED });
      return;
    }
    // The host says whole and its parts are not, whatever could be read of them: a part was withdrawn since, or never came.
    // What it says now is asked for.
    const short = whole && (result.kind === "pending" || !allHere(readable));
    const all = whole && !short;
    const missing = "the object is said to be complete, and a part of it is missing";
    if (result.kind === "pending") {
      entry.needBytes = result.needBytes;
      entry.resume = result.resume || entry.resume;
      if (short) troubled(missing);
      else {
        entry.headerStale = entry.headerStale || stale;
        entry.trouble = null;
      }
      return;
    }
    const another = result.kind === "dicom" && (result.facts.sop !== entry.sop || result.facts.study !== this.studyUid);
    if (result.kind !== "dicom" || another) {
      entry.headerStale = entry.headerStale || stale;
      entry.needBytes = Infinity; // what can be said of a part of it is said when it is whole
      if (short) troubled(missing);
      else entry.trouble = null;
      if (!all) return;
      if (another) this.source._isDamaged(this, entry, "the stored file is another object's");
      else this.source._isDamaged(this, entry, result.reason === "missing_uids" ? "it has no study, series or instance UID" : `it can't be read as DICOM (${result.reason || result.skip || result.kind})`);
      return;
    }
    // As a host's header is compared (_fits), where it gives none.
    if (!dicom && this.otherPatient(result.metadata.PatientID)) {
      troubled("its file has another patient ID than the study");
      entry.filePatient = result.metadata.PatientID;
      return;
    }
    entry.needBytes = result.needBytes || (all ? 0 : Infinity);
    entry.resume = all ? null : result.resume || null;
    if (!short) entry.trouble = null;
    this.source._read(this, entry, readable, result, all, dicomOf);
    if (short) troubled(missing);
  }

  _after() {
    this._tell();
    this.wake();
    this._plan();
  }

  close() {
    this.lost = true;
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    try {
      if (this._unsubscribe) this._unsubscribe();
    } catch (error) {
      console.error("[storage-source] the storage's unsubscribe threw", error);
    }
    try {
      if (this.handle) this.handle.close();
    } catch (error) {
      console.error("[storage-source] the storage's close threw", error);
    }
    this.handle = null;
    this._answered();
    this.wake();
    this.waiters.clear();
    this.prepared.close();
    for (const held of [this._indexes, this.wanted, this.wantedSeries, this.awaited]) held.clear();
    this.catalog = new StudyCatalog(this.studyUid, this._catalogOptions());
    this._news = this._noNews();
  }
}

// ---- the source ------------------------------------------------------------------------------------------------------------

export class StorageStudySource extends WasmStudySource {
  /**
   * opts: storage (a StudyStorage), studyUid, timing? (TIMING, for tests), and WasmSource's pool?, workers?,
   * createWorker?, wholeReadMaxBytes?, maxVolumeBytes?, textureCacheBytes?, wasmModuleUrl?, wasmModule?.
   */
  constructor(opts = {}) {
    super({ ...opts, frameIndexCache: false });
    this.kind = "storage";
    this.capabilities = this._registrar ? STORAGE_CAPABILITIES : Object.freeze(STORAGE_CAPABILITIES.filter((c) => c !== "register"));
  }

  // Called by WasmSource's constructor.
  async _build(opts) {
    this.storage = opts.storage;
    this.studyUid = String(opts.studyUid || "").trim();
    this.timing = { ...TIMING, ...opts.timing };
    this.closed = false;
    this.signal = this._abort.signal;
    this.poolSize = this._pool.size;
    this._links = new Map(); // study uid -> {link, opened: Promise}
    this._relatedTo = new Map(); // the studies that the host named for the open one: uid -> StudySummary
    this._kept = new Map(); // `${study}/${sop}` -> Set(LRU key)
    this._demand = new Demand({
      here: { image: (...of) => this._isHere(...of), series: (...of) => this._isSeriesHere(...of) },
      studies: () => [...this._links.values()].filter(({ link }) => link.ranged).map(({ link }) => link.studyUid),
      order: (uid, items) => this._order(uid, items),
      send: (uid, items) => this._sayDemand(uid, items),
    });
    this._bringing = new Map(); // `${record id}:${frame}` -> {holders: the requests that wait for it, stop}: single frames on their way
    this._brought = new Map(); // the same -> {header, item}: the file's bytes before Pixel Data, and the frame as a fragment; the last ones
    this._broughtBytes = 0; // of their frames
    this._reading = new Map(); // name -> a read of the store that runs (_shared)
    this._turns = new ReadTurns(() => this._isImageAhead());
    this._index = { patients: [{ patientKey: PATIENT, studies: [] }], studies: new Map(), files: new Map(), unreadable: [], skipped: { byKind: {} }, warnings: [], dicomdir: null };
    this._patient = this._index.patients[0];
    if (!this.studyUid) throw coded(STUDY_NOT_FOUND, "no study to open was named (studyUid)");
    if (typeof document !== "undefined") {
      this._seen = () => document.visibilityState === "visible" && this._links.forEach(({ link }) => link.sync());
      document.addEventListener("visibilitychange", this._seen);
    }
    try {
      const link = await this._link(this.studyUid);
      // What prepared assets give is seen without a decode worker: they start meanwhile, and what needs one later says so when
      // there is none. Where nothing is laid out yet, nothing can be seen without one.
      if (!link.isLaidOut) await this._pool.started;
    } catch (error) {
      for (const { link } of this._links.values()) link.close();
      this._links.clear();
      throw error;
    }
    return { studyUid: this.studyUid };
  }

  // The study's link, opened if it isn't (only the study asked for and the ones the host named as related).
  async _link(studyUid) {
    let held = this._links.get(studyUid);
    if (!held) {
      if (this.closed) throw closedError();
      if (studyUid !== this.studyUid && !this._relatedTo.has(studyUid)) throw coded("LOCAL_STUDY_NOT_FOUND", "the study is not one of this patient's that can be opened here");
      const link = new StudyLink(this, studyUid);
      held = { link, opened: link.open() };
      this._links.set(studyUid, held);
      held.opened.catch(() => {
        link.close();
        if (this._links.get(studyUid) === held) this._links.delete(studyUid);
      });
    }
    await held.opened;
    return held.link;
  }

  _openLink(studyUid) {
    const held = this._links.get(String(studyUid || ""));
    return held && held.link.catalog.known ? held.link : null;
  }

  // A host may have to look for them in an archive: however long it takes.
  async related(studyUid) {
    const list = await within(this.storage.related(studyUid, { signal: this.signal }), null, this.signal);
    const out = (Array.isArray(list) ? list : []).filter((s) => s && typeof s.studyInstanceUID === "string" && s.studyInstanceUID && s.studyInstanceUID !== studyUid);
    // Only what it names for the open study is that patient's, as of its last answer.
    if (studyUid === this.studyUid) this._relatedTo = new Map(out.map((s) => [s.studyInstanceUID, s]));
    return out;
  }

  // Who is the same patient is the host's to say: the open study, and what it named for it.
  samePatient(openStudyUid, studyUid) {
    return openStudyUid === this.studyUid && this._relatedTo.has(studyUid);
  }

  // ---- records ---------------------------------------------------------------------------------------------------------------

  // {.., dicom?, readable?} items through the worker's header op, in one job.
  _headerJob(items, priority) {
    return this._pool.run("header", { items, wholeReadMaxBytes: this.wholeReadMaxBytes }, { priority });
  }

  // The study's rows and everything made from them are made again when they are next asked for.
  _forget(link) {
    this._loaded.delete(link.studyUid);
    this._index.studies.delete(link.studyUid);
    this._forgetWsiLayouts(link.studyUid);
  }

  // The study as WasmSource's index has it, from the catalog.
  _study(studyUid) {
    const link = this._openLink(studyUid);
    if (!link) throw coded("LOCAL_STUDY_NOT_FOUND", "the study is not open");
    const known = this._index.studies.get(studyUid);
    if (known) return known;
    const { catalog } = link;
    const entries = [...catalog.entries.values()];
    const named = this._named(link);
    const speakers = this._speakers(link);
    for (const entry of entries) {
      const { state } = catalog.stateOf(entry);
      const { record } = entry;
      if (record ? record.standIn || state === "removed" : state === "failed") this._stand(link, entry, named, speakers.get(entry.state.series));
      else if (record && (entry.strange || record.masked)) {
        // Its header is of the patient that the summary doesn't name any more.
        record.metadata = { ...without(record.metadata, STUDY_KEYS), ...(entry.strange ? named : record.names) };
        record.masked = entry.strange;
      }
    }
    const instances = entries.filter((e) => e.record).map((e) => e.record);
    const study = {
      studyUid, patientKey: PATIENT, instances, modalities: new Set(catalog.summary.modalities || []),
      facts: { studyDescription: named.StudyDescription || "", studyDate: named.StudyDate || "", patientName: named.PatientName, patientId: named.PatientID },
    };
    this._index.studies.set(studyUid, study);
    return study;
  }

  // The attributes of a StudySummary, as metadata has them.
  _summaryMetadata(summary) {
    const named = {
      StudyDate: summary.studyDate, StudyTime: summary.studyTime, StudyDescription: summary.studyDescription, AccessionNumber: summary.accessionNumber,
      PatientName: summary.patientName, PatientID: summary.patientId, PatientBirthDate: summary.patientBirthDate, PatientSex: summary.patientSex,
    };
    return Object.fromEntries(Object.entries(named).filter(([, value]) => value !== undefined && value !== null));
  }

  // The instance whose header speaks for `entries` (a study's, a series'), or null: never a removed one, and first the one whose
  // names are from the last correction. Of two alike the one that has no correction to be taken over yet.
  _speaker(entries) {
    const rank = (e) => 2 * (e.namesAt || 0) + (e.headerStale || e.laying || e.reading ? 0 : 1);
    let best = null;
    for (const e of entries) {
      if (!e.record || e.record.standIn || e.state.bytes === "removed") continue;
      if (!best || rank(e) > rank(best) || (rank(e) === rank(best) && bySopFile(e.sop, best.sop) < 0)) best = e;
    }
    return best;
  }

  // series -> the instance that speaks for it.
  _speakers(link) {
    const of = new Map();
    for (const entry of link.catalog.entries.values()) {
      if (!of.has(entry.state.series)) of.set(entry.state.series, []);
      of.get(entry.state.series).push(entry);
    }
    return new Map([...of].map(([series, entries]) => [series, this._speaker(entries)]));
  }

  // Who and what the study is, as metadata: what the host's summary has, unless a header was corrected after it; else what the
  // header of an instance that isn't removed has. Until a prior's first header is here, what related() said of it fills in.
  _named(link) {
    const { summary, summaryAt, entries } = link.catalog;
    const told = this._summaryMetadata(summary);
    const speaker = this._speaker([...entries.values()].filter((e) => !e.strange));
    if (!speaker) return { ...this._summaryMetadata(this._relatedTo.get(link.studyUid) || {}), ...told };
    const own = speaker.record.names;
    return speaker.namesAt > summaryAt ? own : { ...own, ...told };
  }

  _load(studyUid) {
    const loaded = super._load(studyUid);
    if (loaded.fromCache) return loaded;
    const link = this._openLink(studyUid);
    const named = this._named(link);
    // Study and series have the attributes of the instance that speaks for them, and the study's own names.
    const speak = (object, speaker, { StudyInstanceUID, SeriesInstanceUID, series, instances }) => {
      const own = speaker ? speaker.record.metadata : { ...object };
      for (const key of Object.keys(object)) delete object[key];
      Object.assign(object, own);
      for (const key of STUDY_KEYS) delete object[key];
      Object.assign(object, named, { StudyInstanceUID: StudyInstanceUID || studyUid }, series ? { series } : { SeriesInstanceUID, instances });
    };
    const speakers = this._speakers(link);
    for (const series of loaded.metadata.series) speak(series, speakers.get(series.SeriesInstanceUID), series);
    speak(loaded.metadata, this._speaker(link.catalog.entries.values()), loaded.metadata);
    return loaded;
  }

  // A row for an instance that failed before its header was known, whose content is another now, or that was removed: it has a place in its series that says so,
  // and nothing that only its own header says of the patient, the study or the series.
  _stand(link, entry, named, speaker) {
    const { catalog } = link;
    const of = speaker ? speaker.record.metadata : {};
    const { record } = entry;
    const own = record && !record.madeUp ? pick(record.metadata, OWN_KEYS) : {};
    const corrected = record && record.names && entry.state.bytes !== "removed" && entry.namesAt > catalog.summaryAt;
    const modalities = catalog.summary.modalities || [];
    this._newRecord(link, entry, {
      ...(corrected ? record.names : named),
      ...pick(of, SERIES_KEYS),
      Modality: of.Modality || (modalities.length === 1 ? modalities[0] : undefined),
      NumberOfFrames: entry.state.frames,
      Rows: of.Rows || 1,
      Columns: of.Columns || 1,
      ...own,
      ...pick(of, ["Modality", "SeriesNumber"]),
      StudyInstanceUID: link.studyUid,
      SOPInstanceUID: entry.sop,
      SOPClassUID: entry.state.sopClass,
    }, { standIn: true, madeUp: !Object.keys(own).length, names: record && record.names });
  }

  // A record in the shape that frame-jobs.js and the index use. It is of one version of its instance.
  _newRecord(link, entry, metadata, more = {}) {
    if (entry.record) for (const map of [this._records, this._reindexing]) map.delete(entry.record.id);
    entry.record = { id: `${link.studyUid}/${entry.sop}#${entry.version}`, path: entry.sop, readable: null, size: entry.state.size, sop: entry.sop, lastModified: undefined, frameIndex: null, owner: { link, entry }, ...more };
    this._placeRecord(link, entry, metadata);
    this._records.set(entry.record.id, entry.record);
  }

  // The record's metadata, in the series and with the transfer syntax that the storage says.
  _placeRecord(link, entry, metadata) {
    const { record, state } = entry;
    record.metadata = { ...metadata, SeriesInstanceUID: state.series };
    if (!record.metadata.TransferSyntaxUID && state.transferSyntax) record.metadata.TransferSyntaxUID = state.transferSyntax;
    if (record.video) record.metadata.NumberOfFrames = record.video.frames;
    if (!record.standIn) Object.assign(record, { names: record.masked ? record.names : pick(metadata, STUDY_KEYS) });
    Object.assign(record, { series: state.series, frames: frameCountOf(record.metadata), ts: record.metadata.TransferSyntaxUID || "" });
    this._forget(link);
  }

  // What was decoded from the entry is not its content (any more): its record starts anew, without bytes. What the old file said
  // is not what the new one will: only a host's header that is as it was still counts.
  _dropRecord(link, entry) {
    Object.assign(entry, { needBytes: 0, looked: undefined, resume: null, lookAgain: 0, drawn: false, headerStale: !!entry.dicom || !!entry.headerIn, indexed: false, header: null, known: null });
    this._askHeaderAgain(entry);
    this._dropTextures(link, entry.sop);
    const { record } = entry;
    if (!record) return;
    const current = !record.standIn && entry.state.header === "ready" && entry.headerOf === entry.state.headerContent;
    if (current) this._newRecord(link, entry, record.masked ? { ...without(record.metadata, STUDY_KEYS), ...record.names } : record.metadata);
    else this._newRecord(link, entry, pick(record.metadata, OWN_KEYS), { standIn: true, madeUp: !!record.madeUp, names: record.names });
  }

  // The host's header isn't kept once the file was read with it: whoever reads the file again needs it again.
  _askHeaderAgain(entry) {
    if (entry.headerIn && !entry.dicom) Object.assign(entry, { headerIn: false, dicomAsked: false });
  }

  _dropTextures(link, sop) {
    const name = `${link.studyUid}/${sop}`;
    for (const key of this._kept.get(name) || []) this._lru.delete(key);
    this._kept.delete(name);
  }

  // The host's header alone has been read: with what the file said of its pixels (entry.known), where it was read before.
  _laid(link, entry, metadata) {
    link._news.any = true;
    this._setMetadata(link, entry, metadata, () => this._newRecord(link, entry, metadata));
  }

  // The entry's record gets `metadata`; `make` makes one where there is none (or only a stand-in).
  _setMetadata(link, entry, metadata, make) {
    const news = link._news;
    const { record } = entry;
    // The host's first header, when the file was read without one: a correction if it says something else.
    if (entry.lateHeader) {
      const said = (from) => JSON.stringify(STUDY_KEYS.map((key) => from[key] || ""));
      if (!record || record.standIn || said(record.names) !== said(metadata)) entry.correctedAt = entry.lateHeader;
      entry.lateHeader = 0;
    }
    if (entry.strangeTold) entry.headerTrouble = null;
    Object.assign(entry, { namesAt: entry.correctedAt, headerOf: entry.state.header === "ready" ? entry.state.headerContent : undefined, strange: false, strangeFor: 0, strangeTold: false, filePatient: "" });
    if (!record || record.standIn) {
      make();
      news.any = news.layout = true;
      return;
    }
    const before = shownMetadata(record.metadata);
    record.masked = false;
    this._placeRecord(link, entry, metadata);
    if (shownMetadata(entry.record.metadata) === before) return;
    news.any = news.layout = true;
    news.corrected.add(entry.sop);
  }

  // The file's header and frame index (of what is there of it) have been read; `whole`: and that is all of it. readWith: the
  // `headerContent` of the host's header that it was read with, undefined without one.
  _read(link, entry, readable, result, whole, readWith) {
    const { catalog } = link;
    const news = link._news;
    const old = entry.record && !entry.record.standIn ? entry.record : null;
    // The frames that ranges found stay while the header read again is of the same pixels; all of the file says the rest.
    const was = old && old.frameIndex && old.frameIndex.ranged ? old.frameIndex : null;
    const fresh = result.frameIndex;
    const index = was && !whole && fresh && fresh.pixelDataOffset === was.pixelDataOffset && JSON.stringify(fresh.pixel) === JSON.stringify(was.pixel) ? was : fresh;
    if (old && old.frameIndex && !sameSpans(old.frameIndex, index)) {
      // Frames are elsewhere than a shorter prefix said: what was drawn of them may be anything.
      catalog.bump(entry, "replaced");
      this._dropRecord(link, entry);
      news.replaced.add(entry.sop);
      news.urgent = true;
    } else if (old && old.frameIndex && whole && entry.drawn) {
      catalog.bump(entry, "read again");
      this._dropTextures(link, entry.sop);
      entry.drawn = false;
      this._newRecord(link, entry, old.metadata);
      news.reread.add(entry.sop);
    }
    this._setMetadata(link, entry, result.metadata, () => this._newRecord(link, entry, result.metadata));
    Object.assign(entry.record, { readable, size: result.size, frameIndex: index || null });
    const more = whole || entry.read === "none" || !old || !sameSpans(index, old.frameIndex);
    entry.read = whole ? "complete" : "partial";
    entry.indexed = readable === null;
    entry.known = result.metadata;
    Object.assign(entry, whole ? { header: result.metadata, readWith } : { header: null, readWith: undefined });
    // Read with the host's header, or there is none: taken over either way.
    entry.headerStale = false;
    if (whole && entry.dicom) Object.assign(entry, { dicom: null, headerIn: true });
    if (!more) return;
    news.any = true;
    news.arrived.add(entry.sop);
    // Nothing of the study has been made ready to show yet: every pane waits, and is told at once.
    if (!link.counts.prepared && !link.counts.source) news.urgent = true;
  }

  // The same out of the series' prepared index: the file isn't asked for until something is read from it (_openFile).
  _indexed(link, series, index) {
    const results = new Map(index.instances.map((result) => [result.id, result]));
    for (const entry of link.catalog.heldEntries(series)) {
      const result = results.get(entry.sop);
      if (!result || result.kind !== "dicom" || result.facts.sop !== entry.sop || result.facts.study !== link.studyUid) continue;
      if (entry.read === "complete" && !entry.headerStale) continue;
      // One whose header names another patient than the study is asked for its header and refused as any other (_fits).
      if (link.otherPatient(result.metadata.PatientID)) continue;
      Object.assign(entry, {
        headerStale: false, retry: false, trouble: null, damage: null, needBytes: 0, resume: null,
        dicom: null, dicomAsked: true, headerIn: true, heldDicom: null, heldFor: 0, headerMisses: 0, headerTrouble: null,
      });
      this._read(link, entry, null, result, true, entry.state.headerContent); // the one that the index names (_lookForIndex)
    }
  }

  // The index of a series that was read from its files, as encodeIndex takes it; null when it isn't what `name` says any more.
  async _makeIndex(link, series, name) {
    const stamp = link.catalog.seriesStamp(series);
    const isNow = () => !this.closed && !link.closed && link.catalog.seriesStamp(series) === stamp && link._seriesName(series) === name && link.catalog.heldEntries(series).every((e) => link.isRow(e));
    if (!isNow()) return null;
    const entries = link.catalog.heldEntries(series);
    const quiet = { id: "index", priority: "background", jobs: [], cancelled: false };
    await Promise.all(entries.map((entry) => this._openFile(entry.record)));
    if (!isNow()) return null;
    const records = entries.map(({ sop, header, record }) => ({ id: sop, metadata: header, size: record.size, readable: record.readable, frameIndex: record.frameIndex }));
    const parts = await indexParts(series, records, {
      maxVolumeBytes: this.maxVolumeBytes,
      planVolume: (of) => super._planVolume(quiet, of),
      describeSlide: async (message) => {
        const { wholeRead, wholeReads, ...layout } = await this._job(quiet, "wsiLayout", { ...message, wholeReadMaxBytes: this.wholeReadMaxBytes });
        return layout;
      },
    });
    const instances = records.map(({ id, size, metadata, frameIndex }) => ({ sop: id, size, metadata, frameIndex }));
    return isNow() ? { series, instances: instances.sort((a, b) => bySopFile(a.sop, b.sop)), ...parts } : null;
  }

  // A record out of a prepared index gets its file. It is the object that the index describes: what the host says after it
  // gave the file is asked for, and another content is another record. One without a file whose entry is being looked at again
  // (another request couldn't get it) can't be read now: whoever asks tries again after that (_run).
  async _openFile(record) {
    if (!record.owner || record.readable) return;
    const { link, entry } = record.owner;
    if (!entry.indexed) throw link.closed ? closedError() : coded(STORAGE_FAILED, "its file could not be read");
    const open = async () => {
      let readable = null;
      try {
        readable = await link.readableOf(entry.sop);
      } catch (error) {
        throw link.closed ? closedError() : coded(STORAGE_FAILED, (error && error.message) || "its file could not be read");
      }
      if (!readable || typeof readable !== "object") throw coded(STORAGE_FAILED, "the storage gave nothing to read");
      await link.sync();
      record.readable = readable;
    };
    record.opening = record.opening || open().finally(() => { record.opening = null; });
    await record.opening;
  }

  _isDamaged(link, entry, message) {
    entry.damage = damaged(message);
    link._news.any = link._news.urgent = link._news.layout = true;
    link._news.failed.add(entry.sop);
    this._forget(link);
  }

  // Something of the entry could not be had (its file, or with `as` "headerTrouble" its header): said once, and tried again with
  // the next poll (or when the host says something new).
  _troubled(link, entry, trouble, as = "trouble") {
    const before = JSON.stringify(entry[as]);
    entry[as] = trouble;
    if (JSON.stringify(trouble) === before) return;
    link._news.any = link._news.urgent = link._news.layout = true;
    link._news.failed.add(entry.sop);
    this._forget(link);
    link.sync();
  }

  // ---- what doesn't decode ---------------------------------------------------------------------------------------------------

  // An image that is all here and doesn't decode is as failed as one that never came, until its content changes. A request for
  // it is not refused: other frames of it may be good.
  _decoded(recordId, frameIndex, error) {
    const at = recordId.indexOf("/");
    const link = this._openLink(recordId.slice(0, at));
    const entry = link && link.catalog.entries.get(recordId.slice(at + 1, recordId.lastIndexOf("#")));
    if (!entry || !entry.record || entry.record.id !== recordId) return;
    const { undecoded } = entry;
    if (!error) {
      if (!undecoded || undecoded.frameIndex !== frameIndex) return;
      entry.undecoded = null;
    } else {
      if (undecoded || entry.read !== "complete" || NOT_THE_IMAGE.has(error.code)) return;
      const stopped = !error.code && STOPPED.test(error.message || "") && [WORKERS_UNAVAILABLE, "the decoder stopped, the browser may be out of memory"];
      const [code, message] = UNDECODED[error.code] || stopped || [DATA_DAMAGED, "its pixel data can't be decoded"];
      entry.undecoded = { frameIndex, error: { code, message, retrying: false, detail: error.message, frameIndex } };
      link._news.failed.add(entry.sop);
    }
    link._news.any = link._news.urgent = true;
    link._tell();
  }

  // A failure without a code may be the worker's, and pass: the decoder is asked once more before it is called the image's.
  async _twice(entry, decode) {
    try {
      return await decode();
    } catch (error) {
      if (error.code || entry.cancelled || this.closed) throw error;
      return decode();
    }
  }

  async _frameOfFile(entry, file, frameIndex, opts) {
    try {
      const result = await this._twice(entry, () => super._frame(entry, file, frameIndex, opts));
      this._decoded(file.id, frameIndex, null);
      return result;
    } catch (error) {
      this._decoded(file.id, frameIndex, error);
      throw error;
    }
  }

  async _openVideo(instance, file) {
    if (isVideo(instance.metadata)) await this._openFile(this._recordOf(file.id));
    try {
      return await super._openVideo(instance, file);
    } catch (error) {
      this._decoded(file.id, 0, error);
      throw error;
    }
  }

  // A picture that the worker renders has no _frame: its one job says it. A frame that isn't where the index has it is looked
  // for again by the caller.
  _job(entry, op, msg, opts) {
    const id = op === "render" && msg.file && msg.file.id;
    const first = super._job(entry, op, msg, opts);
    if (!id) return first;
    let asked = 0;
    const job = this._twice(entry, () => (asked++ ? super._job(entry, op, msg, opts) : first));
    job.jobId = first.jobId;
    job.then(() => this._decoded(id, msg.frameIndex || 0, null), (error) => error.code !== "FRAME_SPAN_INVALID" && this._decoded(id, msg.frameIndex || 0, error));
    return job;
  }

  // The removed ones have a place in the list, not in a volume or a slide.
  _seriesInstances(loaded, series) {
    const { entries } = this._openLink(loaded.metadata.StudyInstanceUID).catalog;
    return super._seriesInstances(loaded, series).filter((i) => (entries.get(String(i.SOPInstanceUID)) || { state: {} }).state.bytes !== "removed");
  }

  // ---- requests ------------------------------------------------------------------------------------------------------------

  // What an action reads: {entries: [{entry, frames: [k...] | null (the whole object)}], series? (all of it), stamp()}, or null
  // for one that reads no bytes.
  _needs(link, action, payload) {
    const { catalog } = link;
    const of = (sop, frames) => {
      const entry = catalog.entries.get(String(sop || "").trim());
      if (!entry) return [];
      // A video's frames and an object without an index have no place of their own in the file.
      return [{ entry, frames: frames && !(entry.record && isVideo(entry.record.metadata)) ? frames : null }];
    };
    const frameOf = (entry, value) => Math.min(Math.max(0, Math.floor(Number(value)) || 0), entry && entry.record ? Math.max(0, frameCountOf(entry.record.metadata) - 1) : Infinity);
    const one = (value) => [frameOf(catalog.entries.get(sopOf(payload)), value)];
    let entries = null;
    let series = null;
    if (action === "studies.render" || action === "studies.imageTexture" || action === "studies.wsiTile") entries = of(sopOf(payload), one(payload.frameIndex));
    else if (action === "studies.histogram") entries = of(sopOf(payload), payload.frameIndex == null ? null : one(payload.frameIndex));
    else if (action === "studies.pdf" || action === "studies.videoInfo" || action === "studies.palette" || action === "studies.segmentation" || action === "studies.segmentationFrames" || action === "studies.parametricMap" || action === "studies.parametricMapFrames" || action === "studies.structureSet" || action === "studies.annotations" || action === "studies.surfaces") entries = of(sopOf(payload), null);
    else if (action === "studies.overlays") {
      const entry = catalog.entries.get(sopOf(payload));
      const frames = Array.isArray(payload.frames) ? payload.frames : [0];
      entries = of(sopOf(payload), entry && entry.record && hasEmbeddedOverlay(entry.record.metadata) ? frames.map((k) => frameOf(entry, k)) : []);
    } else if (action === "studies.imageStackTexture") {
      const start = Number(payload.frameStart);
      const size = Number(payload.frameCount);
      const slab = payload.frameStart != null && Number.isInteger(start) && size > 0 ? [start, start + size] : [0, Infinity];
      const sops = Array.isArray(payload.sopInstanceUIDs) ? payload.sopInstanceUIDs : [];
      if (sops.length) entries = sops.slice(slab[0], slab[1]).flatMap((sop) => of(sop, [0]));
      else {
        const entry = catalog.entries.get(sopOf(payload));
        const frames = entry && entry.record ? frameCountOf(entry.record.metadata) : 1;
        const to = Math.min(slab[1], frames);
        entries = of(sopOf(payload), Array.from({ length: Math.max(0, to - slab[0]) }, (_, i) => slab[0] + i));
      }
    } else if (action === "studies.mprVolumeTexture" || action === "studies.wsiLayout") {
      series = seriesOf(payload);
      // What was removed is not part of the series any more; only one of which nothing else is left is refused for it.
      const all = catalog.seriesEntries(series);
      const left = all.filter((entry) => entry.state.bytes !== "removed");
      // A slide's layout is in its instances' headers: of one read by ranges nothing more is needed ([]: no frame).
      const isLayout = action === "studies.wsiLayout";
      // Of a volume of some of the images only those are waited for.
      const wanted = !isLayout && payload.slices ? new Set(payload.slices.map(({ sopInstanceUID }) => String(sopInstanceUID))) : null;
      entries = (left.length ? left : all).filter((entry) => !wanted || wanted.has(entry.sop)).map((entry) => ({ entry, frames: isLayout && this._ranged(link, entry) ? [] : null }));
    } else return null;
    const stamp = () => [...(series === null ? [] : [catalog.seriesStamp(series)]), ...entries.map(({ entry }) => entry.version)].join(".");
    return { entries, series, stamp };
  }

  // Whether what `need` asks for is there; throws for what will not come.
  _here(link, need) {
    const { catalog } = link;
    let here = need.series === null || catalog.listing === "complete";
    for (const { entry, frames } of need.entries) {
      const { state, error } = catalog.reachable(entry);
      if (state === "removed") throw coded(STORAGE_FAILED, "the image was removed from the study");
      if (state === "failed") throw coded(error.code, error.message, { retrying: error.retrying });
      if (!this._frames(entry, frames)) here = false;
    }
    return here;
  }

  // Whether the frames (null: all of the object; []: its header) can be decoded from what has been read. Over a readable with
  // holes (1.2) a frame's bytes must be in its parts as well.
  _frames(entry, frames) {
    const { record, read } = entry;
    if (!record || record.standIn || !(record.readable || entry.indexed)) return false;
    if (read === "complete") return true;
    if (!frames || read !== "partial") return false;
    const spans = (record.frameIndex && record.frameIndex.spans) || [];
    const readable = record.readable;
    const isThere = (k) => 2 * k + 1 < spans.length && (!(readable && readable.sparse) || partsCover(readable.parts, spans[2 * k], spans[2 * k] + spans[2 * k + 1]));
    return frames.every((k) => isThere(k) || !!this._broughtFrame(record, k));
  }

  async _run(entry, action, payload) {
    await Promise.resolve();
    const studyUid = studyOf(payload);
    if (action === "ping" || action === "studies.cancel" || !studyUid) return super._run(entry, action, payload);
    await this.ready;
    const link = await this._link(studyUid);
    try {
      return await this._runIn(link, entry, action, payload);
    } finally {
      this._letGo(entry);
      if (entry.ranged) {
        entry.ranged = null;
        this._wantDemand();
      }
    }
  }

  async _runIn(link, entry, action, payload) {
    for (let failures = 0; ; ) {
      if (this.closed || link.closed) throw closedError();
      if (entry.cancelled) throw cancelledError();
      const need = this._needs(link, action, payload);
      if (!need) return super._run(entry, action, payload);
      if (link.ranged) await this._freshNeed(link, need);
      if (this.closed || link.closed) throw closedError();
      if (entry.cancelled) throw cancelledError();
      if (!this._here(link, need)) {
        entry.late = entry.late || this._late(need);
        if (link.ranged) this._wantRanges(link, entry, need);
        await this._wait(link, entry, need);
        continue;
      }
      const stamp = need.stamp();
      const keys = [];
      Object.assign(entry, { stamp, sops: need.entries.map((e) => e.entry.sop), keys, jobs: [] });
      for (const { entry: e } of need.entries) if (e.read === "partial") e.drawn = true;
      let answer = null;
      let failure = null;
      try {
        answer = await super._run(entry, action, payload);
      } catch (error) {
        failure = error;
      }
      if (this.closed || link.closed) throw closedError();
      if (entry.cancelled) throw cancelledError();
      // What was read is not the content any more: whatever came of it, it is done again.
      if (need.stamp() !== stamp) {
        for (const key of keys) this._lru.delete(key);
        continue;
      }
      if (!failure) return answer;
      const code = failure.code;
      // A frame that came by its number and doesn't decode is asked for anew by the next request for it.
      const damaged = code === DATA_PENDING || code === STORAGE_FAILED ? [] : need.entries.flatMap(({ entry: e, frames }) => (frames || []).filter((k) => this._broughtFrame(e.record, k)).map((k) => `${e.record.id}:${k}`));
      if (damaged.length) {
        for (const key of damaged) this._dropFrame(key);
        throw failure;
      }
      const ranged = need.entries.filter(({ entry: e }) => this._ranged(link, e));
      // Read by ranges: what the readable said was there wasn't, or a table's span was wrong (the frames are walked then).
      if (ranged.length && (code === DATA_PENDING || code === "FRAME_SPAN_INVALID") && failures < 3) {
        failures += 1;
        for (const { entry: e } of ranged) {
          if (code === "FRAME_SPAN_INVALID") this._rangedByScan(link, e);
          if (e.held) e.held.stale = true;
        }
        await this._wait(link, entry, need, true);
        continue;
      }
      if (code !== DATA_PENDING && code !== STORAGE_FAILED) throw failure;
      // The parts are not what they were: the stored state says what is there now, and the files are looked at again.
      failures += 1;
      if (failures > 3) throw failure;
      for (const { entry: e } of need.entries) {
        if (e.read === "none" || e.reading) continue;
        Object.assign(e, { read: "partial", indexed: false, drawn: true, needBytes: 0, lookAgain: 0, retry: true });
        this._askHeaderAgain(e);
      }
      await link.sync();
      if (code === DATA_PENDING || need.stamp() === stamp) await this._wait(link, entry, need, true);
    }
  }

  // Until something changes that `need` may be waiting for. `soon`: no longer than the next look at a file.
  async _wait(link, entry, need, soon = false) {
    const waiter = { sops: new Set(need.entries.map((e) => e.entry.sop)), wake: () => {} };
    link.waiters.add(waiter);
    let timer = null;
    try {
      const changed = link.next(entry);
      if (soon) timer = setTimeout(() => entry.wake && entry.wake(), this.timing.reindex);
      await changed;
    } finally {
      clearTimeout(timer);
      entry.wake = null;
      link.waiters.delete(waiter);
    }
  }

  // A request that waits for bytes keeps nothing else from being done.
  hasPendingInteractive() {
    return [...this._pending.values()].some((entry) => entry.interactive && !entry.wake);
  }

  cancel(ids) {
    const entries = (ids || []).map((id) => this._pending.get(id)).filter(Boolean);
    super.cancel(ids);
    for (const entry of entries) {
      if (!entry.cancelled) continue;
      this._letGo(entry);
      if (entry.wake) entry.wake();
    }
  }

  // The texture cache has the content's version in every key.
  _texture(entry, key, produce) {
    if (key === null || entry.stamp === undefined) return super._texture(entry, key, produce);
    const own = `${entry.stamp}|${key}`;
    entry.keys.push(own);
    const studyUid = JSON.parse(key)[1];
    for (const sop of entry.sops) {
      const name = `${studyUid}/${sop}`;
      if (!this._kept.has(name)) this._kept.set(name, new Set());
      const keys = this._kept.get(name);
      // Without the ones that the cache has let go of, now and then.
      if (keys.size >= KEPT_KEYS && keys.size % KEPT_KEYS === 0) for (const held of keys) if (!this._lru.has(held)) keys.delete(held);
      keys.add(own);
    }
    return super._texture(entry, own, produce);
  }

  // ---- byte ranges (contract 1.2) ------------------------------------------------------------------------------------------
  //
  // Of a host that brings any byte range of an instance on demand (handle.onDemand.bytes), a slide is read by ranges: its
  // header first (the bytes [0, n) that headWanted says), then RangedFrames finds where its frames are (ranged-index.js) and
  // only the frames that are asked for (the tiles in view, and those loaded ahead) are demanded, with their requests' priority.
  // A request that is cancelled is no longer in the next demand. What the host holds is read from its readable, which may
  // have holes: it is asked for again when the instance's state says that more is there.

  // Whether the entry is read by ranges: its host brings them, it is a slide, its frames can be found by ranges and not all of
  // it has been read.
  _ranged(link, entry) {
    if (!link || !link.ranged || !entry || entry.local || entry.rangedWhole || entry.read === "complete") return false;
    const { bytes, sopClass } = entry.state;
    return RANGED_SOP_CLASSES.has(sopClass) && bytes !== "removed" && bytes !== "failed";
  }

  // ...and its header has been read: the layout of its pixels and where Pixel Data is are known.
  _rangedHeaded(link, entry) {
    if (!this._ranged(link, entry) || entry.read !== "partial") return false;
    const { record } = entry;
    const index = record && !record.standIn ? record.frameIndex : null;
    return !!index && !!index.pixel && index.pixelDataOffset >= 0 && index.valueOffset > 0;
  }

  // What the host's state says of what it holds of the entry: its readable is asked for again when that changes.
  _heldStamp(entry) {
    const { bytes, available, received, content } = entry.state;
    return JSON.stringify([entry.version, bytes, available, received, content]);
  }

  // The entry's readable as the host has it now (one call for all that ask at once); its record reads from it. null: none.
  _fresh(link, entry) {
    const stamp = this._heldStamp(entry);
    const { held } = entry;
    if (held && held.stamp === stamp && !held.stale) return Promise.resolve(held.readable);
    if (entry.freshening && entry.freshening.stamp === stamp && !entry.freshening.done) return entry.freshening.promise;
    const { version } = entry;
    const freshening = { stamp, done: false, promise: null };
    freshening.promise = (entry.state.bytes === "none" ? Promise.resolve(null) : link.readableOf(entry.sop).catch(() => null)).then((readable) => {
      freshening.done = true;
      if (this.closed || link.closed || entry.version !== version) return null;
      const usable = readable && typeof readable === "object" ? readable : null;
      entry.held = { stamp, readable: usable, stale: false };
      const { record } = entry;
      if (usable && record && !record.standIn && record.owner && record.owner.entry === entry) record.readable = usable;
      this._wantDemand(); // what it holds now is no longer asked for
      return usable;
    });
    entry.freshening = freshening;
    return freshening.promise;
  }

  async _freshNeed(link, need) {
    const ranged = need.entries.filter(({ entry }) => this._ranged(link, entry) && entry.state.bytes !== "none");
    await Promise.all(ranged.map(({ entry }) => this._fresh(link, entry)));
  }

  // Of `ranges` of the entry, what its readable (the last one asked for) doesn't hold.
  _missing(entry, ranges) {
    const readable = (entry.held && entry.held.readable) || (entry.record && entry.record.readable);
    if (readable && readable.kind !== "parts") return [];
    const size = entry.state.size || (readable && readable.size);
    const within = ranges.map(([offset, length]) => [offset, Number.isFinite(size) ? Math.max(0, Math.min(length, size - offset)) : length]);
    return uncovered(readable ? readable.parts : [], within);
  }

  // The header bytes of a ranged entry that are still to come; none once it is read (or while it is being read).
  _headerRanges(link, entry) {
    if (this._rangedHeaded(link, entry) || entry.state.bytes === "complete") return [];
    const { size, available = 0 } = entry.state;
    const want = headWanted({ size, available, needBytes: entry.needBytes });
    return want > available ? this._missing(entry, [[0, want]]) : [];
  }

  // A request waits for frames of slides read by ranges: what it needs is demanded with its priority (and kept off the demand
  // once it is cancelled or done: _run), and where their frames are is looked for.
  _wantRanges(link, request, need) {
    const items = [];
    for (const { entry, frames } of need.entries) {
      if (!this._ranged(link, entry)) continue;
      const header = this._headerRanges(link, entry);
      if (header.length || !this._rangedHeaded(link, entry)) {
        items.push({ sop: entry.sop, ranges: header, index: false });
        continue;
      }
      const list = frames && frames.length ? frames : [];
      const ranges = [];
      let finding = false;
      const found = this._rangedFrames(link, entry);
      for (const k of list) {
        const span = found && found.spanOf(k);
        if (this._broughtFrame(entry.record, k)) continue;
        if (span) ranges.push(span);
        else if (found && this._isFramed(link, entry)) {
          if (entry.byNumber && entry.byNumber.version === entry.version) this._bringFrame(link, entry, k, request);
          else {
            finding = true;
            this._lookForTable(link, entry, found);
          }
        } else if (found) {
          finding = true;
          this._findFrame(link, entry, found, k);
        }
      }
      items.push({ sop: entry.sop, ranges: this._missing(entry, ranges), index: finding });
    }
    const said = JSON.stringify(items);
    const priority = DEMAND_PRIORITY[request.priority] || "interactive";
    if (request.ranged && request.ranged.said === said) return;
    request.ranged = { studyUid: link.studyUid, items, priority, said };
    this._wantDemand();
  }

  // The entry's RangedFrames, made from its header read (null while there is none).
  _rangedFrames(link, entry) {
    if (!this._rangedHeaded(link, entry)) return null;
    const { record, version } = entry;
    if (entry.rangedFrames && entry.rangedFrames.version === version && entry.rangedFrames.record === record) return entry.rangedFrames.found;
    let found = null;
    try {
      found = new RangedFrames({
        index: record.frameIndex, metadata: record.metadata, size: entry.state.size || record.size,
        read: (ranges) => this._rangedRead(link, entry, version, ranges), tables: !entry.rangedScan,
      });
    } catch {
      entry.rangedWhole = true; // no frames to find by ranges: the object is asked for whole, as before 1.2
      this._wantDemand();
      return null;
    }
    entry.rangedFrames = { version, record, found };
    return found;
  }

  // Looks for frame k of the entry. What is found goes into its record's frame index; what can't be found by ranges is
  // asked for whole.
  _findFrame(link, entry, found, k) {
    if (!entry.finding) entry.finding = new Set();
    if (entry.finding.has(k)) return;
    entry.finding.add(k);
    const { version } = entry;
    found.ensure(k).then(
      () => {
        if (this.closed || link.closed || entry.version !== version || !entry.rangedFrames || entry.rangedFrames.found !== found) return;
        const { record } = entry;
        if (found.unsupported && !found.spanOf(k)) {
          entry.rangedWhole = true;
          console.warn(`[storage-source] the frames of ${entry.sop} can't be found by ranges (${found.unsupported}): it is asked for whole`);
        } else if (record && record.frameIndex && record.frameIndex.spans !== found.spans) {
          record.frameIndex = { ...record.frameIndex, spans: found.spans, method: found.method, ranged: true };
        }
      },
      () => {}
    ).finally(() => {
      entry.finding.delete(k);
      if (!entry.finding.size) entry.indexWants = null;
      if (this.closed || link.closed) return;
      link.wake();
      this._wantDemand();
    });
  }

  // ---- single frames (contract 1.5) ------------------------------------------------------------------------------------------
  //
  // The frames of a file without an offset table are only found by a walk from its beginning, which for a level of a slide can
  // be thousands of reads. A host that says onDemand.frames gives them by their number instead (handle.frames). Each is kept
  // for a while as a file of its own: the instance's header and the frame. What the host refuses is walked for.

  // An uncompressed frame needs no table to be found.
  _isFramed(link, entry) {
    return link.framed && entry.record.frameIndex.pixel.encapsulated && (entry.byNumber === undefined || entry.byNumber.version !== entry.version || entry.byNumber.is);
  }

  _setFramed(entry, is) {
    entry.byNumber = { version: entry.version, is };
  }

  // Whether the entry's frames are to be asked for by number: where a table finds them, ranges do.
  _lookForTable(link, entry, found) {
    if (entry.lookingForTable === found) return;
    entry.lookingForTable = found;
    found.hasTable().then(
      (hasTable) => {
        if (this.closed || link.closed || !entry.rangedFrames || entry.rangedFrames.found !== found || entry.rangedFrames.version !== entry.version) return;
        this._setFramed(entry, !hasTable);
        const { record } = entry;
        if (hasTable && record && record.frameIndex) record.frameIndex = { ...record.frameIndex, spans: found.spans, method: found.method, ranged: true };
      },
      () => {}
    ).finally(() => {
      if (entry.lookingForTable === found) entry.lookingForTable = null;
      entry.indexWants = null;
      if (this.closed || link.closed) return;
      link.wake();
      this._wantDemand();
    });
  }

  // Asks the host for frame k, once for all the requests that wait for it: when the last of them is cancelled, so is that.
  _bringFrame(link, entry, k, request) {
    const key = `${entry.record.id}:${k}`;
    const running = this._bringing.get(key);
    if (running) {
      running.holders.add(request);
      return;
    }
    const { record, version } = entry;
    const one = { holders: new Set([request]), stop: new AbortController() };
    const { signal } = one.stop;
    this._bringing.set(key, one);
    const ask = async () => link.handle.frames(entry.sop, [k], { priority: DEMAND_PRIORITY[request.priority] || "interactive", signal });
    const { pixel, pixelDataOffset } = record.frameIndex;
    const bring = async () => {
      const [answer, header] = await Promise.all([ask(), this._headerOf(link, entry, version, pixelDataOffset)]);
      const bytes = answer && Array.isArray(answer.frames) ? answer.frames[0] : null;
      if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("no frame came");
      if (answer.transferSyntax !== pixel.transferSyntaxUid) throw new Error(`the frame is in ${answer.transferSyntax}, its file in ${pixel.transferSyntaxUid}`);
      return { header, item: itemOf(bytes) };
    };
    bring().then(
      (brought) => {
        if (signal.aborted || this.closed || link.closed || entry.version !== version) return;
        this._keepFrame(key, brought);
      },
      (error) => {
        if (signal.aborted || this.closed || link.closed || entry.version !== version) return;
        if (entry.byNumber && entry.byNumber.version === version && !entry.byNumber.is) return; // said for another tile
        this._setFramed(entry, false);
        console.warn(`[storage-source] the frames of ${entry.sop} don't come one by one (${(error && error.message) || error}): they are looked for in its file`);
      }
    ).finally(() => {
      if (this._bringing.get(key) === one) this._bringing.delete(key);
      if (!this.closed && !link.closed) link.wake();
    });
  }

  // The bytes before Pixel Data, read once for all the frames.
  _headerOf(link, entry, version, length) {
    if (!entry.headerFile || entry.headerFile.version !== version) {
      const promise = this._rangedRead(link, entry, version, [[0, length]]).then(([bytes]) => bytes);
      entry.headerFile = { version, promise };
      promise.catch(() => { entry.headerFile = null; });
    }
    return entry.headerFile.promise;
  }

  // The request waits no more: what nobody else waits for is no longer asked for.
  _letGo(request) {
    for (const [key, one] of this._bringing) {
      if (!one.holders.delete(request) || one.holders.size) continue;
      this._bringing.delete(key);
      one.stop.abort(cancelledError());
    }
  }

  // The last ones that came stay: a tile is asked for again when its texture had to go.
  _keepFrame(key, brought) {
    if (this._brought.has(key)) this._dropFrame(key);
    this._brought.set(key, brought);
    this._broughtBytes += brought.item.length;
    for (const old of this._brought.keys()) {
      if (this._broughtBytes <= BROUGHT_BYTES || old === key) break;
      this._dropFrame(old);
    }
  }

  _dropFrame(key) {
    this._broughtBytes -= this._brought.get(key).item.length;
    this._brought.delete(key);
  }

  _broughtFrame(record, k) {
    return this._brought.size && record ? this._brought.get(`${record.id}:${k}`) : undefined;
  }

  _frameRecord(record, k) {
    const brought = this._broughtFrame(record, k);
    if (!brought) return record;
    const { header, item } = brought;
    const bytes = new Uint8Array(header.length + item.length);
    bytes.set(header);
    bytes.set(item, header.length);
    const spans = [];
    spans[2 * k] = header.length;
    spans[2 * k + 1] = item.length;
    return { ...record, id: `${record.id}:${k}`, readable: { kind: "bytes", bytes }, size: bytes.length, frameIndex: { ...record.frameIndex, spans } };
  }

  // `ranges` of the entry once the host has them (RangedFrames' read): what isn't there is demanded, with the priority of
  // the requests that wait for the entry's frames, and only while one does.
  async _rangedRead(link, entry, version, ranges) {
    const size = entry.state.size;
    for (;;) {
      if (this.closed || link.closed) throw closedError();
      if (entry.version !== version) throw cancelledError();
      const readable = await this._fresh(link, entry);
      const missing = readable ? this._missing(entry, ranges) : ranges;
      if (readable && !missing.length) {
        try {
          const bytes = await Promise.all(ranges.map(([offset, length]) => readRange(readable, offset, Number.isFinite(size) ? Math.max(0, Math.min(length, size - offset)) : length)));
          entry.indexWants = null;
          return bytes;
        } catch {
          // Its parts aren't what the readable said: asked for again.
          if (entry.held) entry.held.stale = true;
        }
      } else {
        entry.indexWants = missing;
        this._wantDemand();
      }
      await this._nextChange(link);
    }
  }

  // The next thing that changes in the study, or the next poll.
  _nextChange(link) {
    return new Promise((resolve) => {
      const waiter = { sops: null, wake: () => done() };
      const timer = setTimeout(() => done(), this.timing.poll);
      const done = () => {
        clearTimeout(timer);
        link.waiters.delete(waiter);
        resolve();
      };
      link.waiters.add(waiter);
    });
  }

  // A table's span turned out wrong: the frames are asked for by number, or found by walking the fragments from now on.
  _rangedByScan(link, entry) {
    if (entry.rangedScan) return;
    entry.byNumber = undefined;
    entry.rangedScan = true;
    entry.rangedFrames = null;
    const { record } = entry;
    if (record && record.frameIndex && record.frameIndex.ranged) record.frameIndex = { ...record.frameIndex, spans: [], ranged: true };
  }

  // A frame index that ranges found is looked for again by RangedFrames (_rangedByScan), not by a header read.
  async _reindexOnce(record, used) {
    if (record.frameIndex && record.frameIndex.ranged) return false;
    return super._reindexOnce(record, used);
  }

  // The best priority of the requests that wait for frames of `sop` to be found, or null.
  _findingPriority(studyUid, sop) {
    let best = null;
    for (const request of this._pending.values()) {
      const { ranged } = request;
      if (!ranged || request.cancelled || ranged.studyUid !== studyUid) continue;
      if (!ranged.items.some((item) => item.sop === sop && item.index)) continue;
      if (best === null || DEMAND_RANK[ranged.priority] < DEMAND_RANK[best]) best = ranged.priority;
    }
    return best;
  }

  // The demand of a study whose host brings ranges (_order): a slide read by ranges is never named whole. Of a series or an
  // object the panes show, its header's bytes until that is read; of a frame, its bytes. What the requests wait for (the tiles
  // in view, those loaded ahead) and what finding frames needs, with their priority. Nothing twice: a range named at a higher
  // priority isn't named again at a lower one.
  _rangedOrder(link, items) {
    const { catalog } = link;
    const out = [];
    const add = (sop, ranges, priority) => ranges.length && out.push({ sop, ranges, priority });
    for (const item of items) {
      const isRanged = (entry) => this._ranged(link, entry);
      if (item.series) {
        const toCome = catalog.seriesEntries(item.series).filter((e) => !isOver(catalog.stateOf(e)));
        const ranged = toCome.filter(isRanged);
        for (const entry of ranged) add(entry.sop, this._headerRanges(link, entry), item.priority);
        if (ranged.length < toCome.length) out.push(item);
        continue;
      }
      const entry = item.sop ? catalog.entries.get(item.sop) : null;
      if (!entry || !isRanged(entry)) {
        out.push(item);
        continue;
      }
      const header = this._headerRanges(link, entry);
      if (header.length || !this._rangedHeaded(link, entry)) {
        add(entry.sop, header, item.priority);
        continue;
      }
      const found = entry.rangedFrames && entry.rangedFrames.found;
      const [first, count] = item.frames || [0, frameCountOf(entry.record.metadata) === 1 ? 1 : 0];
      const spans = [];
      for (let k = first; k < first + count; k += 1) {
        const span = found && found.spanOf(k);
        if (span) spans.push(span);
      }
      add(entry.sop, this._missing(entry, spans), item.priority);
    }
    for (const request of this._pending.values()) {
      const { ranged } = request;
      if (!ranged || request.cancelled || ranged.studyUid !== link.studyUid) continue;
      for (const { sop, ranges } of ranged.items) {
        const entry = catalog.entries.get(sop);
        if (entry && this._ranged(link, entry)) add(sop, this._missing(entry, ranges), ranged.priority);
      }
    }
    for (const entry of catalog.entries.values()) {
      if (!entry.indexWants || !entry.indexWants.length || !this._ranged(link, entry)) continue;
      const priority = this._findingPriority(link.studyUid, entry.sop);
      if (priority) add(entry.sop, this._missing(entry, entry.indexWants), priority);
    }
    // In priority order (stable), each sop's ranges merged once per priority, and without what a higher one names.
    const ranked = out.map((item, i) => ({ item, i })).sort((a, b) => (DEMAND_RANK[a.item.priority] ?? 5) - (DEMAND_RANK[b.item.priority] ?? 5) || a.i - b.i).map(({ item }) => item);
    const named = new Map(); // sop -> [{at, length}] as parts, for uncovered()
    const byKey = new Map();
    const list = [];
    for (const item of ranked) {
      if (!item.ranges) {
        list.push(item);
        continue;
      }
      const before = named.get(item.sop) || [];
      const ranges = uncovered(before, item.ranges);
      if (!ranges.length) continue;
      const key = `${item.sop}\n${item.priority}`;
      const held = byKey.get(key);
      if (held) held.ranges = mergeRanges([...held.ranges, ...ranges]);
      else {
        const one = { sop: item.sop, ranges, priority: item.priority };
        byKey.set(key, one);
        list.push(one);
      }
      named.set(item.sop, mergeRanges([...before.map((p) => [p.at, p.length]), ...ranges]).map(([at, length]) => ({ at, length })));
    }
    return list;
  }

  // ---- prepared assets in place of decoding -----------------------------------------------------------------------------

  // {link, entry} of a record that is its instance's now, and all of it; else null.
  _wholeOf(record) {
    const { owner } = record;
    return owner && owner.entry.record === record && owner.entry.read === "complete" ? owner : null;
  }

  // An image that a pane asked for and that has yet to be read from the store, or wasn't there. What the viewer fetches ahead
  // holds nothing up.
  _isImageAhead() {
    return [...this._pending.values()].some((e) => e.action === "studies.imageTexture" && e.priority !== "prefetch" && e.priority !== "background" && !e.wake && !e.isRead);
  }

  // Runs a read of the store for `entry`: at once, or for a stack or a volume when its turn comes (read-turns.js).
  // `ahead`: before the reads of the same priority that are waiting (a volume's lookup, ahead of the build beside it).
  _inTurn(entry, read, { ahead = false } = {}) {
    if (entry.action !== "studies.imageStackTexture" && entry.action !== "studies.mprVolumeTexture") return read();
    return this._turns.take(entry, read, { ahead }).then((found) => {
      if (entry.cancelled) throw cancelledError();
      return found;
    });
  }

  async _frame(entry, file, k, opts = {}) {
    const record = this._recordOf(file.id);
    const whole = this._wholeOf(record);
    const { metadata } = record;
    const isLimited = opts.targetMaxDim != null && opts.targetMaxDim < Math.max(Number(metadata.Rows), Number(metadata.Columns));
    const slab = whole && !isLimited ? frameSlabs(metadata, record.frames).find(({ first, count }) => k >= first && k < first + count) : null;
    const now = () => (this._wholeOf(record) ? fromOf([whole.entry]) : null);
    if (slab) {
      const { prepared } = whole.link;
      const values = record.frameIndex && record.frameIndex.values;
      const read = () => this._shared(`${record.id}:${k}`, () => prepared.frame(record.sop, slab, k, { metadata, values }, now));
      const found = prepared.canGet ? await this._inTurn(entry, read) : null;
      entry.isRead = true;
      if (found) {
        this._count(entry, record, k, "prepared");
        this._decoded(file.id, k, null);
        this._noteWarning(file.id, k, found.warning);
        return found;
      }
    }
    entry.isRead = true;
    const from = slab && now();
    if (!record.readable) await this._openFile(record);
    if (entry.cancelled) throw cancelledError();
    const result = await this._frameOfFile(entry, file, k, opts);
    this._count(entry, record, k, "source");
    if (from && JSON.stringify(now()) === JSON.stringify(from)) whole.link.prepared.offerFrame(record.sop, slab, k, result, from);
    return result;
  }

  // What of `need` the host doesn't have yet: "sop" or "sop:frame".
  _late({ entries }) {
    const isLate = (e, k) => e.state.bytes !== "complete" && !this._frames(e, k === null ? null : [k]);
    return new Set(entries.flatMap(({ entry, frames }) => (frames || [null]).filter((k) => isLate(entry, k)).map((k) => (k === null ? entry.sop : `${entry.sop}:${k}`))));
  }

  // A frame is ready to show. `entry`: the request that it came for. Each once for each content, however often it is read.
  _count(entry, record, k, from) {
    if (!record.owner || isVideo(record.metadata)) return;
    const { entry: of, link } = record.owner;
    if (!of.counted || of.counted.content !== of.content) of.counted = { content: of.content, frames: new Set() };
    if (of.counted.frames.has(k)) return;
    of.counted.frames.add(k);
    const { counts, awaited } = link;
    counts[from] += 1;
    if ([record.sop, `${record.sop}:${k}`].some((name) => awaited.has(name) || (entry.late && entry.late.has(name)))) counts.waited += 1;
  }

  loadCounts(studyUid) {
    const link = this._openLink(studyUid);
    return link ? { ...link.counts } : { prepared: 0, source: 0, waited: 0 };
  }

  // One read of the store for all that ask for the same at a time.
  _shared(name, read) {
    if (!this._reading.has(name)) this._reading.set(name, read().finally(() => this._reading.delete(name)));
    return this._reading.get(name);
  }

  async _renderFrame(entry, record, k, options) {
    const whole = this._wholeOf(record);
    const { metadata } = record;
    const size = fitDimensionsToViewport(metadata.Columns, metadata.Rows, THUMB_VIEWPORT.width, THUMB_VIEWPORT.height);
    const asked = renderOptions({ format: "jpeg", ...size, ...VC.resolveDefaultWindowOptions({}, metadata) });
    const isThumb = whole && k === 0 && JSON.stringify(options) === JSON.stringify(asked);
    const now = () => (this._wholeOf(record) ? fromOf([whole.entry]) : null);
    if (isThumb) {
      const found = await whole.link.prepared.thumb(record.series, record.sop, size, now);
      if (found) return found;
    }
    const from = isThumb && now();
    await this._openFile(record);
    if (entry.cancelled) throw cancelledError();
    const rendered = await super._renderFrame(entry, record, k, options);
    if (!isThumb) this._count(entry, record, k, "source");
    if (from && JSON.stringify(now()) === JSON.stringify(from)) whole.link.prepared.offerThumb(record.series, record.sop, rendered, VC.isColorInstance(metadata), from);
    return rendered;
  }

  // The index's plan when it is of these images, in this order.
  async _planVolume(entry, records, seriesUid, options = {}) {
    const index = !options.ofSome && records[0].owner ? records[0].owner.link.indexOf(seriesUid) : null;
    const planned = index && index.volumePlan;
    if (planned && planned.sops.length === records.length && records.every((r, i) => r.sop === planned.sops[i])) return planned.plan;
    await Promise.all(records.map((r) => this._openFile(r)));
    if (entry.cancelled) throw cancelledError();
    return super._planVolume(entry, records, seriesUid, options);
  }

  async _buildVolume(entry, volume) {
    if (volume.ofSome) return super._buildVolume(entry, volume); // the store's is of the whole series
    const { plan, records, window, targetMaxDim, seriesUid } = volume;
    // The one that is stored, if it is as large as the one that is asked for: also one that is the slices in order, which a
    // host prepares for a series it knows will be opened in MPR (plan's `volumes`).
    const stored = storedVolume(plan, { ordinary: true });
    const isSameSize = !!stored && (stored.targetMaxDim === undefined ? targetMaxDim == null || targetMaxDim >= Math.max(...stored.whole) : stored.targetMaxDim === targetMaxDim);
    const { link } = records[0].owner;
    const now = () => (isSameSize && link.catalog.listing === "complete" ? fromOf(link.catalog.heldEntries(seriesUid)) : null);
    // Its window is the files' own: that is what the store's is made with.
    const own = VC.resolveDefaultWindowOptions({}, this._seriesMetadata(link, seriesUid).instances[0]);
    const isFit = (texture) => isVolumeOfPlan(texture, plan, stored, own);
    const isAsked = window.windowCenter != null && window.windowWidth != null;
    const asFound = (found) => {
      const { sliceWarnings } = found.texture;
      plan.slices.forEach(({ file, frame }, i) => {
        this._count(entry, records[file], frame, "prepared");
        this._noteWarning(records[file].id, frame, sliceWarnings && sliceWarnings[i]);
      });
      return { ...found, texture: isAsked ? { ...withAskedWindow(found.texture, window), defaultWindowFromRange: false } : found.texture };
    };
    // The slices in order: a host prepares that one only for a series it knows is opened in MPR (plan's `volumes`), and
    // nothing says which. The build begins at once and the store is asked meanwhile; one found that fits stops the build.
    if (isSameSize && stored.ordinary) return this._buildOrFind(entry, volume, { stored, link, isFit, now, asFound });
    const found = isSameSize ? await link.prepared.volume(seriesUid, { targetMaxDim: stored.targetMaxDim, isFit }, (read) => this._inTurn(entry, read), now) : null;
    if (entry.cancelled) throw cancelledError();
    if (found) return asFound(found);
    // Only one that isn't the slices in order is offered: the store has the frames of the others.
    const from = stored && !stored.ordinary ? now() : null;
    const stamp = link.catalog.seriesStamp(seriesUid);
    const built = await super._buildVolume(entry, volume);
    if (from && link.catalog.seriesStamp(seriesUid) === stamp && JSON.stringify(own) === JSON.stringify(window) && JSON.stringify(now()) === JSON.stringify(from)) link.prepared.offerVolume(seriesUid, stored.targetMaxDim, built, from);
    return built;
  }

  // The volume built, and the store's looked for at the same time: the store's when it has one that fits (the build stops as
  // soon as that is known, before its bytes are read; it begins again if they can't be read), else the one built. The
  // lookup's reads go ahead of the build's, which are queued first. The store's being slow lets it be for this lookup only
  // (not for every asset), and once the build is done the lookup stops at its next piece.
  async _buildOrFind(entry, volume, { stored, link, isFit, now, asFound }) {
    const build = this._subEntry(entry);
    let isBuilt = false;
    let isStopped = false;
    const building = super._buildVolume(build, volume).then((built) => {
      isBuilt = true;
      return built;
    });
    building.catch(() => {});
    const onFit = () => {
      if (isBuilt || isStopped) return;
      isStopped = true;
      build.cancel();
    };
    const looking = link.prepared.volume(volume.seriesUid, { targetMaxDim: stored.targetMaxDim, isFit, mayQuiet: false, onFit },
      (read) => this._inTurn(entry, read, { ahead: true }), () => (isBuilt ? null : now()));
    looking.catch(() => {});
    const first = await Promise.race([building.then(() => "built", () => "built"), looking.then(() => "looked", () => "looked")]);
    if (first === "looked" || isStopped) {
      let found = null;
      try {
        found = await looking;
      } catch (error) {
        if (entry.cancelled) {
          build.cancel();
          throw error;
        }
      }
      if (entry.cancelled) {
        build.cancel();
        throw cancelledError();
      }
      if (found && !isBuilt) {
        build.cancel();
        return asFound(found);
      }
      // Stopped for one whose bytes couldn't be read after all: built after all.
      if (isStopped && !isBuilt) return super._buildVolume(entry, volume);
    }
    try {
      return await building;
    } catch (error) {
      if (entry.cancelled) throw error;
      // The build failed: one the store has may still be found.
      const found = await looking.catch(() => null);
      if (entry.cancelled) throw cancelledError();
      if (found) return asFound(found);
      throw error;
    }
  }

  // The two series of a registration as they are now, every byte of their images here (what isn't is asked for first). A
  // removed image isn't one of them; an image that came, went or was replaced since, or a header corrected so that the worker
  // would be told something else, makes them not what was read (isNow false); watch's changed() is called when that may be so.
  async _registrationSides(entry, sides) {
    try {
      return await this._registrationSidesNow(entry, sides);
    } finally {
      this._unwantWhole(entry);
    }
  }

  async _registrationSidesNow(entry, sides) {
    for (;;) {
      if (this.closed) throw closedError();
      if (entry.cancelled) throw cancelledError();
      const links = await Promise.all(sides.map((side) => this._link(side.studyInstanceUID)));
      const needs = links.map((link, i) => this._needs(link, "studies.mprVolumeTexture", sides[i]));
      const waiting = links.findIndex((link, i) => !this._here(link, needs[i]));
      if (waiting >= 0) {
        // Both series are asked for whole while it waits (section 4), not only what the panes show of them.
        this._wholeWanted = this._wholeWanted || new Map();
        if (!this._wholeWanted.has(entry)) {
          this._wholeWanted.set(entry, sides.map(({ studyInstanceUID, seriesInstanceUID }) => ({ studyUid: studyInstanceUID, series: seriesInstanceUID.split("#")[0] })));
          this._wantDemand();
        }
        entry.late = this._late(needs[waiting]);
        await this._wait(links[waiting], entry, needs[waiting]);
        continue;
      }
      const records = needs.map(({ entries }) => entries.map((e) => e.entry.record).filter((r) => VC.isRenderableImageInstance({ metadata: r.metadata })));
      if (records.some((list) => !list.length)) throw new Error("Requested series is not present in study metadata");
      // What the worker is told of them: which files, of which content, and what their headers say of the side (the
      // series' modality, a CT's scale) for checkSide.
      const said = () => needs.map((need) => {
        const list = need.entries.map((e) => e.entry.record).filter((r) => r && VC.isRenderableImageInstance({ metadata: r.metadata }));
        let told = null;
        try {
          const { modality, showsSide } = registrationSeries(list, "", { isVideo });
          told = { modality, showsSide };
        } catch (error) {
          told = error.code || "refused";
        }
        return JSON.stringify([need.stamp(), list.map((r) => r.id), told]);
      }).join("\n");
      const was = said();
      const isNow = () => !this.closed && links.every((link) => !link.closed) && needs.every((need, i) => this._needs(links[i], "studies.mprVolumeTexture", sides[i]).stamp() === need.stamp()) && said() === was;
      await Promise.all(records.flat().map((r) => this._openFile(r)));
      if (entry.cancelled) throw cancelledError();
      if (!isNow()) continue;
      const watch = (changed) => {
        const waiter = { sops: null, wake: () => !isNow() && changed() };
        for (const link of links) link.waiters.add(waiter);
        return () => links.forEach((link) => link.waiters.delete(waiter));
      };
      return { records, isNow, watch };
    }
  }

  _unwantWhole(entry) {
    if (this._wholeWanted && this._wholeWanted.delete(entry)) this._wantDemand();
  }

  _seriesMetadata(link, seriesUid) {
    const loaded = this._load(link.studyUid);
    const series = loaded.metadata.series.find((s) => String(s.SeriesInstanceUID) === seriesUid);
    return { instances: series ? this._seriesInstances(loaded, series) : [{}] };
  }

  async _describeSlide(entry, studyUid, seriesUid, job) {
    const link = this._openLink(studyUid);
    const index = link.indexOf(seriesUid);
    const sops = this._seriesMetadata(link, seriesUid).instances.map((i) => String(i.SOPInstanceUID));
    if (index && index.slide && JSON.stringify(index.slide.sopByInputIndex) === JSON.stringify(sops)) return index.slide;
    await Promise.all(link.catalog.heldEntries(seriesUid).map((e) => e.record && this._openFile(e.record)));
    return super._describeSlide(entry, studyUid, seriesUid, job);
  }

  async _pdf(entry, payload) {
    await this._openAsked(payload);
    return super._pdf(entry, payload);
  }

  async _palette(entry, payload) {
    await this._openAsked(payload);
    return super._palette(entry, payload);
  }

  async _overlays(entry, payload) {
    await this._openAsked(payload);
    return super._overlays(entry, payload);
  }

  // The whole object: its header says where its frames are, and they are read from the file (segmentation-ops.js).
  async _segmentation(entry, payload) {
    await this._openAsked(payload);
    return super._segmentation(entry, payload);
  }

  async _segmentationFrames(entry, payload, job) {
    await this._openAsked(payload);
    return super._segmentationFrames(entry, payload, job);
  }

  async _parametricMap(entry, payload) {
    await this._openAsked(payload);
    return super._parametricMap(entry, payload);
  }

  async _parametricMapFrames(entry, payload) {
    await this._openAsked(payload);
    return super._parametricMapFrames(entry, payload);
  }

  async _structureSet(entry, payload) {
    await this._openAsked(payload);
    return super._structureSet(entry, payload);
  }

  async _surfaces(entry, payload) {
    await this._openAsked(payload);
    return super._surfaces(entry, payload);
  }

  async _annotations(entry, payload) {
    await this._openAsked(payload);
    return super._annotations(entry, payload);
  }

  async _openAsked(payload) {
    const held = this._openLink(studyOf(payload));
    const asked = held && held.catalog.entries.get(sopOf(payload));
    if (asked && asked.record) await this._openFile(asked.record);
  }

  /** What prepared assets were used for and offered, over the open studies: {index, thumb, frames, volume, refused, put, stored}. */
  get preparedStats() {
    const all = [...this._links.values()].map(({ link }) => link.prepared.stats);
    return all.reduce((sum, stats) => Object.fromEntries(Object.entries(stats).map(([k, n]) => [k, n + (sum[k] || 0)])), {});
  }

  /**
   * The keys of the assets that were passed over at least once because their store was too slow (contract 5.3), over the open
   * studies: what they give was read from the file then, also when it came from the store later.
   */
  get preparedPassedOver() {
    return [...this._links.values()].flatMap(({ link }) => [...link.prepared.passedOver.values()]);
  }

  // ---- what the viewer asks ------------------------------------------------------------------------------------------------

  studies() {
    return this._openLink(this.studyUid) ? [studySummary(this._study(this.studyUid))] : [];
  }

  /** The other studies are the host's to name (related). */
  priors() {
    return [];
  }

  studyState(studyUid) {
    const link = this._openLink(studyUid);
    return link ? link.catalog.studyState() : null;
  }

  seriesHeaded(studyUid) {
    const link = this._openLink(studyUid);
    if (!link) return null;
    const { catalog } = link;
    const headed = new Set();
    const open = new Set();
    for (const entry of catalog.entries.values()) {
      const { series } = entry.state;
      if (entry.record && !entry.record.standIn && entry.state.bytes !== "removed") headed.add(series);
      else if (!["removed", "failed"].includes(catalog.stateOf(entry).state)) open.add(series);
    }
    return { listing: catalog.known ? catalog.listing : "partial", headed, waiting: new Set([...open].filter((series) => !headed.has(series))) };
  }

  seriesExpected(studyUid) {
    const link = this._openLink(studyUid);
    if (!link || !link.catalog.known) return null;
    const { catalog } = link;
    if (catalog.listing !== "complete") return catalog.expected.series || null;
    // As many as are listed: the viewer may not have read all of them yet.
    const counts = {};
    for (const { state } of catalog.entries.values()) if (state.bytes !== "removed") counts[state.series] = (counts[state.series] || 0) + 1;
    return counts;
  }

  instanceState(studyUid, sop) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    if (!entry) return null;
    const { title, order } = entry.state;
    const said = { ...(title === undefined ? {} : { title }), ...(order === undefined ? {} : { order }) };
    return { ...link.catalog.stateOf(entry), ...said, headed: !!entry.record && !entry.record.standIn, ...(entry.exchanged ? { replaced: true } : entry.withdrawn ? { withdrawn: true } : {}), ...(entry.listed ? {} : { local: true }) };
  }

  untold(studyUid, sop) {
    const link = this._openLink(studyUid);
    return !!link && link.untold(String(sop || ""));
  }

  /**
   * For what must not be given away with an older word of the host on the instances `sops`: null when the latest one that was
   * told of is applied, else {done: a Promise of the next step towards it, isKnown: whether there is another word, isUntold:
   * whether the host has only told that there is one}. `asked`: an object that the caller gives with each question about one
   * picture, {} at first: what the host tells of after the first one isn't waited for, a study that arrives has always more.
   */
  changing(studyUid, sops, asked = {}) {
    const link = this._openLink(studyUid);
    return link ? link.changing([...sops], asked) : null;
  }

  /** Which of the host's headers the metadata of the instance is made of: its headerContent, "" without one. */
  headerVersion(studyUid, sop) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    return (entry && entry.headerOf) || "";
  }

  /** Whether a header of the study is here: what it says of the patient is known then. */
  headed(studyUid) {
    const link = this._openLink(studyUid);
    return !!link && !!this._speaker([...link.catalog.entries.values()]);
  }

  contentVersion(studyUid, seriesUid, sop) {
    // A SOP Instance UID alone names its instance in any of the studies.
    const link = studyUid ? this._openLink(studyUid) : [...this._links.values()].map((held) => held.link).find(({ catalog }) => catalog.entries.has(String(sop)));
    if (!link) return "";
    if (sop) {
      const entry = link.catalog.entries.get(String(sop));
      return entry && entry.version ? String(entry.version) : "";
    }
    // A series split for the viewer has "#<part>" after its UID.
    return link.catalog.seriesStamp(String(seriesUid || "").split("#")[0]);
  }

  contentOf(studyUid, sop) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    return entry && entry.state.bytes !== "removed" && entry.content != null ? String(entry.content) : "";
  }

  seriesContent(studyUid, seriesUid) {
    const link = this._openLink(studyUid);
    const out = new Map();
    if (!link) return out;
    for (const entry of link.catalog.seriesEntries(String(seriesUid || "").split("#")[0])) {
      if (entry.state.bytes !== "removed" && entry.content != null && entry.content !== "") out.set(entry.sop, String(entry.content));
    }
    return out;
  }

  arrived(studyUid, sop, frameIndex) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    if (!entry || link.catalog.reachable(entry).error) return false;
    const video = entry.record && isVideo(entry.record.metadata);
    return this._frames(entry, frameIndex == null || video ? null : [Math.max(0, Number(frameIndex) || 0)]);
  }

  /** Whether the whole file is on this computer, also one that was not looked at yet: its image comes in a moment. */
  isStored(studyUid, sop) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    return !!entry && !entry.damage && entry.state.bytes === "complete";
  }

  comesWhenAsked(studyUid, sop) {
    const link = this._openLink(studyUid);
    return !!link && this._ranged(link, link.catalog.entries.get(String(sop || "")));
  }

  /** Tries again what the viewer itself failed on, of one series or of the study -> how many images that are. */
  tryAgain(studyUid, seriesUid = "") {
    const link = this._openLink(studyUid);
    return link ? link.tryAgain(String(seriesUid || "").split("#")[0]) : 0;
  }

  /** view() -> what the panes show (demand.js demandOf's): asked for when the host is told what is waited for. */
  demand(view) {
    this._view = view;
    this._wantDemand();
  }

  // The panes' demand, and the series that a registration waits for.
  _wantDemand() {
    if (this.closed) return;
    const view = this._view;
    if (!view && !this._wholeWanted && ![...this._links.values()].some(({ link }) => link.ranged)) return;
    const whole = [...(this._wholeWanted || new Map()).values()].flat();
    this._demand.want(() => ({ panes: [], ...(view ? view() : {}), whole }));
  }

  // Whether what `sop` shows is here, or never comes.
  _isHere(studyUid, sop, frame) {
    const state = this.instanceState(studyUid, sop);
    return (!!state && isOver(state)) || this.arrived(studyUid, sop, frame);
  }

  _isSeriesHere(studyUid, series) {
    const link = this._openLink(studyUid);
    const entries = link ? link.catalog.seriesEntries(series) : [];
    return entries.every((entry) => isOver(link.catalog.stateOf(entry)));
  }

  // What the panes wait for of a study is the order in which its files are read -> that of it which the host is to bring:
  // an object that is whole there needs no more of it. null: the study isn't open.
  _order(studyUid, items) {
    const { link } = this._links.get(studyUid) || {};
    if (!link || !link.handle) return null;
    const { catalog } = link;
    items = items.filter((item) => item.priority !== "thumbnail" || !this._isTooLargeForPicture(link, catalog.entries.get(item.sop)));
    if (link.ranged) items = this._rangedOrder(link, items);
    const first = items.filter((i) => i.sop && i.priority !== "next").map((i) => i.sop);
    link.wanted = new Map(first.map((sop, i) => [sop, i]));
    link.wantedSeries = new Set(items.filter((i) => i.series && i.priority !== "next").map((i) => i.series));
    const isToCome = (entry) => entry.state.bytes !== "complete" && !isOver(catalog.stateOf(entry));
    const toCome = items.filter(({ sop, series }) => (sop ? !catalog.entries.has(sop) || isToCome(catalog.entries.get(sop)) : catalog.seriesEntries(series).some(isToCome)));
    // What the reader asked to be tried again, shown or not: once more, until the host answers.
    const named = new Set(toCome.map((item) => item.sop));
    for (const entry of catalog.entries.values()) if (entry.askAgain && !named.has(entry.sop)) toCome.push({ sop: entry.sop, priority: "interactive" });
    for (const { sop, frames: [at, count] = [], priority } of toCome) {
      const entry = priority === "interactive" && sop ? catalog.entries.get(sop) : null;
      if (entry) for (const name of this._late({ entries: [{ entry, frames: at === undefined ? null : Array.from({ length: count }, (_, i) => at + i) }] })) link.awaited.add(name);
    }
    return toCome;
  }

  _isTooLargeForPicture(link, entry) {
    if (!entry || !RANGED_SOP_CLASSES.has(entry.state.sopClass) || this._ranged(link, entry)) return false;
    if (entry.state.size) return entry.state.size > SLIDE_PICTURE_BYTES;
    // A host that doesn't know the size: about a tenth of the pixels' bytes.
    const { Rows, Columns, SamplesPerPixel } = (entry.record && entry.record.metadata) || {};
    return (frameCountOf((entry.record && entry.record.metadata) || {}) * (Rows || 0) * (Columns || 0) * (SamplesPerPixel || 1)) / 10 > SLIDE_PICTURE_BYTES;
  }

  _sayDemand(studyUid, items) {
    const held = this._links.get(studyUid);
    if (!held) return;
    const { link } = held;
    link.said += 1;
    for (const { sop } of items) {
      const entry = sop && link.catalog.entries.get(sop);
      if (entry && entry.askAgain && !entry.askAgain.sent) entry.askAgain.sent = link.said;
    }
    try {
      link.handle.demand(items);
    } catch (error) {
      console.error("[storage-source] the storage's demand threw", error);
    }
  }

  /**
   * Objects the viewer saved. The storage is asked what it has first; one that it doesn't list (it may have it queued) is in its
   * study at once from the viewer's own bytes, until the storage reports it. Resolves when they are laid out.
   */
  async addObjects(objects) {
    const added = [];
    const skipped = [];
    const failed = [];
    const links = [...this._links.values()].map((held) => held.link).filter((link) => link.catalog.known);
    const entryOf = (link, sop) => {
      const entry = link.catalog.entries.get(sop);
      return entry && entry.state.bytes !== "removed" ? entry : null;
    };
    const of = (sop) => links.find((link) => entryOf(link, sop));
    const list = [...new Map((objects || []).filter((o) => o && o.sopInstanceUid).map((o) => [o.sopInstanceUid, o])).values()];
    const before = new Set(list.map((o) => o.sopInstanceUid).filter(of));
    await Promise.all(links.map((link) => link.sync()));
    const laid = [];
    for (const { sopInstanceUid: sop, studyUid, seriesUid, bytes } of list) {
      const link = links.find((l) => l.studyUid === studyUid && !l.closed);
      if (before.has(sop)) skipped.push({ sopInstanceUid: sop, reason: "present" });
      else if (of(sop)) added.push(sop);
      else if (!link || !seriesUid || !(bytes instanceof Uint8Array)) skipped.push({ sopInstanceUid: sop, reason: "other_study" });
      else {
        link._applied(link.catalog.addLocal({ sop, series: seriesUid, bytes }));
        link._plan();
        laid.push(link.localLaidOut(sop).then((reason) => (reason ? failed.push({ sopInstanceUid: sop, reason }) : added.push(sop))));
      }
    }
    await Promise.all(laid);
    return { added, skipped, failed };
  }

  /** Saved objects that the reader gave up: out of the study, unless the storage has them. */
  dropObjects(studyUid, sops) {
    const link = this._openLink(studyUid);
    if (!link) return;
    const entries = [...new Set(sops || [])].map((sop) => link.catalog.entries.get(String(sop))).filter((entry) => entry && entry.local && !entry.listed);
    if (!entries.length) return;
    for (const entry of entries) {
      link.catalog.dropLocal(entry);
      this._dropTextures(link, entry.sop);
      link._news.failed.add(entry.sop); // whatever is shown of it goes at once
      link._news.replaced.add(entry.sop);
    }
    this._forget(link);
    Object.assign(link._news, { any: true, layout: true, urgent: true });
    link._tell();
    link._plan();
  }

  _revoke(link, reason) {
    if (this.closed) return;
    this._emit("revoked", { studyUid: link.studyUid, reason });
    this.close();
  }

  close() {
    if (this.closed) return;
    this._demand.close();
    this.closed = true;
    super.close();
    if (this._seen) document.removeEventListener("visibilitychange", this._seen);
    for (const entry of this._pending.values()) if (entry.wake) entry.wake();
    for (const { link } of this._links.values()) link.close();
    for (const { stop } of this._bringing.values()) stop.abort(closedError());
    for (const map of [this._bringing, this._brought, this._links, this._records, this._kept, this._index.studies, this._inflight, this._frameJobs, this._reindexing]) map.clear();
  }
}

/** A StorageSource over opts.storage (see the constructor). */
export function createStorageSource(opts) {
  return new StorageStudySource(opts);
}

if (typeof globalThis !== "undefined") globalThis.DVStorageStudySource = Object.freeze({ createStorageSource, StorageStudySource, STORAGE_CAPABILITIES });
