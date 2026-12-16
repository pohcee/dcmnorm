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
// - `revoked` closes the source at once: workers ended (their access handles with them), nothing of the study kept.
//
// Beyond WasmSource's surface:
//   ready                      the first snapshot has been laid out as far as it can be; rejects with the host's own error
//   related(studyUid)          -> Promise<StudySummary[]>: the only other studies that can be opened (by asking for them)
//   studyState(studyUid)       storage-index.js studyState(), or null for a study that isn't open
//   instanceState(studyUid, sop)
//   contentVersion(studyUid, seriesUid, sop?)  a text that changes when what was decoded from the instance is no longer its
//                              content ("" until then; without studyUid: in whichever study it is); without sop: from the series, or when its list of instances changes
//   arrived(studyUid, sop, frameIndex?)        whether a request for that frame (without one: the whole object) needs no waiting
//   demand(items)              [{studyUid, sop | series, frames?, priority}] for the handles' demand() (section 4)
//   on("studychanged", fn)     {studyUid, layout: boolean (studies.metadata has something new), summary, replaced: Set(sop: what
//                              was drawn of it is wrong), reread: Set(sop), arrived: Set(sop), failed: Set(sop)}; merged over
//                              `gather` ms, but for `replaced`, `failed` and removals, which are told at once
//   on("revoked", fn)          {studyUid, reason}, before anything is dropped
//
// Loaded as a module script; registers globalThis.DVStorageStudySource, which DVStudySource.create("storage", opts) uses.

import { DATA_PENDING, STORAGE_FAILED, STUDY_NOT_FOUND, UNSUPPORTED } from "../../errors.js";
import { coded, frameCountOf } from "../decode/frame-jobs.js";
import { isVideo } from "../decode/video-source.js";
import { WasmStudySource } from "../decode/wasm-source.js";
import { studySummary } from "../index/file-index.js";
import { StudyCatalog, damaged } from "./storage-index.js";

// No `render`: a pane draws the stored image or nothing. (studies.render still answers: the series list's small pictures and
// the colour images that the browser draws itself come from it.)
export const STORAGE_CAPABILITIES = Object.freeze(["textureFirst", "metadata", "imageTexture", "imageStackTexture", "mprVolumeTexture", "pdf", "histogram", "addObjects", "wsi"]);

const TIMING = Object.freeze({
  poll: 5000, // changes() without an event, while something is still to come
  idle: 60000, // and when nothing is
  answer: 30000, // a call of the host that takes longer is taken for lost
  gather: 400, // between two "studychanged" that are not urgent
  reindex: 300, // between two looks at an object that is still arriving
  layout: 2000, // `ready` waits no longer than this for headers
});
const HEADER_BATCH = 200; // headers asked of the host in one call
const READ_BATCH = 16; // files read by one job
const HEADER_JOB = 64; // host headers turned into metadata by one job
const PATIENT = "storage"; // the one patient: who is the same patient is the host's to say

const closedError = () => coded("LOCAL_SOURCE_CLOSED", "the study is closed");
const cancelledError = () => coded("CANCELLED", "Request cancelled by the client before it finished");
const sopOf = (payload) => String((payload && payload.sopInstanceUID) || "").trim();
const studyOf = (payload) => String((payload && (payload.studyInstanceUID || payload.studyUid)) || "").trim();
const seriesOf = (payload) => String((payload && payload.seriesInstanceUID) || "").trim();

// The metadata without what only says where in the file something is.
const shownMetadata = (metadata) => JSON.stringify(metadata, (key, value) => (key === "PixelData" || key === "BulkDataURI" ? undefined : value));

const sameSpans = (a, b) => {
  if (!a || !b || !a.spans || !b.spans || b.spans.length < a.spans.length) return false;
  if (a.pixelDataOffset !== b.pixelDataOffset || JSON.stringify(a.pixel) !== JSON.stringify(b.pixel)) return false;
  for (let i = 0; i < a.spans.length; i += 1) if (a.spans[i] !== b.spans[i]) return false;
  return true;
};

// `promise`, or a rejection once `ms` (null: no limit) have gone by or `signal` aborts.
function within(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = ms === null ? undefined : setTimeout(() => reject(coded(STORAGE_FAILED, "the storage did not answer")), ms);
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
    this.catalog = new StudyCatalog(studyUid);
    this.waiters = new Set();
    this.hinted = -1; // the highest revision an event told of
    this.lost = false;
    this._syncing = null;
    this._again = false;
    this._timers = new Map(); // name -> timeout
    this._asking = false; // a headers() call is running
    this._askLater = false; // the last one failed: the next poll asks again
    this._reading = 0;
    this.wanted = new Set(); // what the viewer's last demand() named first: read first
    this.wantedSeries = new Set();
    this._news = this._noNews();
    this._toldAt = 0;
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
    const opening = Promise.resolve(storage.open(this.studyUid, { signal }));
    // A handle that comes after the source was closed is given back.
    opening.then((handle) => this.closed && handle && handle !== this.handle && handle.close(), () => {});
    this.handle = await new Promise((resolve, reject) => {
      const stop = () => reject(closedError());
      signal.addEventListener("abort", stop, { once: true });
      opening.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
      if (signal.aborted) stop();
    });
    if (!this.handle) throw coded(STORAGE_FAILED, "the storage gave no study");
    // Listened to before the snapshot is asked for: nothing can change between the two unheard.
    this._unsubscribe = this.handle.subscribe((event) => this._heard(event));
    const snapshot = await this._ask(() => this.handle.snapshot());
    if (this.closed) throw closedError();
    this._applied(this.catalog.applySnapshot(snapshot));
    if (!this.catalog.known) throw coded(STORAGE_FAILED, "the storage gave no snapshot of the study");
    this._plan();
    await this._laidOut();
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
    // An event of something that is applied already is an old one.
    if (this.hinted > this.catalog.revision || !Number.isFinite(revision)) this.sync();
  }

  // Calls changes() once, or once more if one is running: what it answers may be from before the caller's reason to ask.
  sync() {
    if (this.closed || !this.catalog.known) return Promise.resolve();
    if (this._syncing) {
      this._again = true;
      return this._syncing;
    }
    const run = async () => {
      do {
        this._again = false;
        const changes = await this._ask(() => this.handle.changes(this.catalog.revision));
        if (this.closed) return;
        this._applied(this.catalog.applyChanges(changes));
      } while (this._again && !this.closed);
    };
    this._syncing = run()
      .catch(() => {}) // asked again by the next poll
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
    for (const entry of diff.replaced) {
      source._dropRecord(this, entry);
      news.replaced.add(entry.sop);
      news.layout = true;
    }
    for (const entry of diff.header) Object.assign(entry, { dicom: null, dicomAsked: false, headerStale: true });
    for (const entry of diff.moved) if (entry.record) source._placeRecord(this, entry, entry.record.metadata);
    for (const entry of [...diff.failed, ...diff.removed]) {
      news.failed.add(entry.sop);
      news.urgent = true;
    }
    // One that failed before its header came gets a place in its series that says so (_stand).
    if (diff.added.length || diff.moved.length || diff.removed.length || diff.listing || diff.failed.some((e) => !e.record)) news.layout = true;
    if (diff.replaced.length) news.urgent = true;
    if (diff.summary) news.summary = true;
    if (diff.failed.length || diff.removed.length) source._forget(this);
    news.any = true;
    this._tell();
    this.wake();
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
    return { any: false, urgent: false, layout: false, summary: false, replaced: new Set(), reread: new Set(), arrived: new Set(), failed: new Set() };
  }

  _tell() {
    const news = this._news;
    if (!news.any || this.closed) return;
    const send = () => {
      const { any, urgent, ...told } = this._news;
      this._news = this._noNews();
      this._toldAt = Date.now();
      this._stopTimer("news");
      this.source._emit("studychanged", { studyUid: this.studyUid, ...told });
    };
    const wait = this._toldAt + this.source.timing.gather - Date.now();
    if (news.urgent || wait <= 0) send();
    else this._timer("news", wait, send);
  }

  // ---- what to do next --------------------------------------------------------------------------------------------------

  _plan() {
    if (this.closed || !this.catalog.known) return;
    this._askHeaders();
    this._layHeaders();
    this._readFiles();
    this._stopTimer("poll");
    const { poll, idle } = this.source.timing;
    const open = this.hinted > this.catalog.revision || this.catalog.listing !== "complete" || [...this.catalog.entries.values()].some((e) => e.state.bytes !== "removed" && (e.read !== "complete" || e.trouble || e.state.bytes !== "complete"));
    this._timer("poll", open ? poll : idle, () => {
      for (const entry of this.catalog.entries.values()) {
        entry.retry = true;
        if (entry.dicomAsked && !entry.dicom && !this._asking) entry.dicomAsked = false;
      }
      this._askLater = false;
      this.sync();
    });
  }

  // The host's headers that are ready and not here.
  async _askHeaders() {
    if (this._asking || this._askLater) return;
    const entries = [...this.catalog.entries.values()].filter((e) => e.state.header === "ready" && !e.dicomAsked && e.state.bytes !== "removed").slice(0, HEADER_BATCH);
    if (!entries.length) return;
    this._asking = true;
    const asked = new Map(entries.map((e) => [e.sop, { entry: e, of: e.state.headerContent }]));
    for (const entry of entries) entry.dicomAsked = true;
    let failed = null;
    try {
      const answers = this.handle.headers([...asked.keys()])[Symbol.asyncIterator]();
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
        // Corrected while it was on its way: asked for again (dicomAsked is false then).
        if (ask.entry.state.headerContent !== ask.of) continue;
        Object.assign(ask.entry, { dicom: value.dicom, headerStale: true, headerMisses: 0, trouble: null });
        this._layHeaders(false);
      }
    } catch (error) {
      failed = error;
    }
    if (this.closed) return;
    // One that is ready and doesn't come: told after a few times, and asked for with every poll.
    for (const { entry } of asked.values()) {
      entry.headerMisses = (entry.headerMisses || 0) + 1;
      if (entry.headerMisses > 2) this.source._troubled(this, entry, { code: STORAGE_FAILED, message: (failed && failed.message) || "its header could not be read", retrying: true });
    }
    this._asking = false;
    this._askLater = failed !== null;
    this._plan();
  }

  // The host's headers of instances of which no file was read yet: turned into metadata by a worker, so that the study is laid
  // out before its files are read.
  _layHeaders(all = true) {
    const ready = [...this.catalog.entries.values()].filter((e) => e.headerStale && e.dicom && e.read === "none" && !e.laying && !e.reading && !(e.trouble && !e.retry));
    while (ready.length >= (all ? 1 : HEADER_JOB)) this._layBatch(ready.splice(0, HEADER_JOB));
  }

  async _layBatch(entries) {
    const looks = entries.map((entry) => ({ entry, version: entry.version, dicom: entry.dicom }));
    for (const entry of entries) Object.assign(entry, { laying: true, headerStale: false, retry: false });
    const results = await this._headersOf(entries.map((e) => ({ id: e.sop, path: e.sop, dicom: e.dicom, transferSyntax: e.state.transferSyntax, size: e.state.size })), "interactive");
    if (this.closed) return;
    looks.forEach(({ entry, version, dicom }, i) => {
      entry.laying = false;
      const result = results[i];
      if (entry.dicom !== dicom || entry.version !== version) entry.headerStale = true;
      else if (result.kind === "dicom") this.source._laid(this, entry, result.metadata);
      else {
        entry.headerStale = true;
        this.source._troubled(this, entry, { code: STORAGE_FAILED, message: (result.error && result.error.message) || "its header names no study, series or instance", retrying: true });
      }
    });
    this._after();
  }

  // Whether there are bytes of the entry that a look at the file would learn something from.
  _readable(entry) {
    const { state } = entry;
    if (entry.reading || entry.laying || entry.damage || (entry.trouble && !entry.retry)) return false;
    // A host's header that is on its way is waited for: the file's own could show what was corrected.
    if (state.header === "ready" && !entry.dicom) return false;
    if (entry.dicom && entry.headerStale && entry.read === "none") return false; // laid out first
    if (state.bytes === "complete") return entry.read !== "complete" || entry.headerStale;
    if (state.bytes !== "partial") return false;
    return (this._more(entry) || (entry.headerStale && entry.read === "partial")) && Date.now() >= (entry.lookAgain || 0);
  }

  // Whether more of a partial object is here than was looked at, and enough to learn something new.
  _more({ state, needBytes, looked, retry }) {
    return state.available >= (needBytes || 1) && (retry || looked === undefined || state.available > looked);
  }

  _readFiles() {
    const most = Math.max(2, this.source.poolSize + 1);
    const asked = new Set(this.wanted);
    for (const { sops } of this.waiters) if (sops) for (const sop of sops) asked.add(sop);
    while (this._reading < most) {
      const ready = [...this.catalog.entries.values()].filter((e) => this._readable(e));
      if (!ready.length) break;
      const wanted = ready.filter((e) => asked.has(e.sop));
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

  async _readBatch(entries, priority) {
    this._reading += 1;
    for (const entry of entries) entry.reading = true;
    const looks = entries.map((entry) => ({ entry, version: entry.version, dicom: entry.dicom, whole: entry.state.bytes === "complete" }));
    for (const { entry } of looks) Object.assign(entry, { headerStale: false, retry: false, looked: entry.state.available, lookAgain: Date.now() + this.source.timing.reindex });
    await Promise.all(looks.map(async (look) => {
      try {
        look.readable = await this._ask(() => this.handle.readable(look.entry.sop));
        if (!look.readable || typeof look.readable !== "object") throw coded(STORAGE_FAILED, "the storage gave nothing to read");
      } catch (error) {
        look.error = error;
      }
    }));
    const good = looks.filter((look) => !look.error);
    const items = good.map(({ entry, readable, whole, dicom }) => ({
      id: entry.sop, path: entry.sop, readable, size: readable.size === undefined ? entry.state.size : readable.size,
      ...(dicom ? { dicom } : {}),
      ...(!whole && entry.resume ? { resume: entry.resume } : {}),
    }));
    const results = this.closed ? [] : await this._headersOf(items, priority);
    this._reading -= 1;
    if (this.closed) return;
    good.forEach((look, i) => Object.assign(look, results[i].error ? { error: results[i].error } : { result: results[i] }));
    for (const look of looks) {
      look.entry.reading = false;
      this._took(look);
    }
    this._after();
  }

  // The header op over `items`; one that takes the job down with it is told from the others by asking for each alone.
  async _headersOf(items, priority) {
    if (!items.length) return [];
    try {
      return await this.source._headerJob(items, priority);
    } catch (error) {
      if (items.length === 1 || this.closed) return items.map(() => ({ error }));
      return (await Promise.all(items.map((item) => this._headersOf([item], priority)))).flat();
    }
  }

  _took({ entry, version, dicom, whole, readable, result, error }) {
    // Another content now, or another header: looked at again.
    if (entry.version !== version) return;
    if (entry.dicom !== dicom) {
      entry.headerStale = true;
      return;
    }
    if (error || (result.kind === "unreadable" && result.reason === "storage")) {
      const unsupported = error && error.code === "LOCAL_OPFS_UNSUPPORTED";
      this.source._troubled(this, entry, unsupported
        ? { code: UNSUPPORTED, message: error.message, retrying: false }
        : { code: (error && error.code) || STORAGE_FAILED, message: (error && error.message) || "its file could not be read", retrying: true });
      return;
    }
    entry.trouble = null;
    if (result.kind === "pending") {
      entry.needBytes = result.needBytes;
      entry.resume = result.resume || entry.resume;
      // The host says whole, its parts are not: what it says now is asked for.
      if (whole) this.source._troubled(this, entry, { code: STORAGE_FAILED, message: "the object is said to be complete, and a part of it is missing", retrying: true });
      return;
    }
    if (result.kind !== "dicom") {
      if (whole) this.source._isDamaged(this, entry, result.reason === "missing_uids" ? "it has no study, series or instance UID" : `it can't be read as DICOM (${result.reason || result.skip || result.kind})`);
      else entry.needBytes = Infinity; // what can be said of a part of it is said when it is whole
      return;
    }
    if (result.facts.sop !== entry.sop || result.facts.study !== this.studyUid) {
      if (whole) this.source._isDamaged(this, entry, "the stored file is another object's");
      else entry.needBytes = Infinity;
      return;
    }
    entry.needBytes = result.needBytes || (whole ? 0 : Infinity);
    entry.resume = whole ? null : result.resume || null;
    this.source._read(this, entry, readable, result, whole);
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
    this.wake();
    this.waiters.clear();
    this.catalog = new StudyCatalog(this.studyUid);
    this._news = this._noNews();
  }
}

// ---- the source ------------------------------------------------------------------------------------------------------------

export class StorageStudySource extends WasmStudySource {
  /**
   * opts: storage (a StudyStorage), studyUid, timing? (TIMING, for tests), and WasmSource's workers?, createWorker?,
   * wholeReadMaxBytes?, maxVolumeBytes?, textureCacheBytes?, wasmModuleUrl?, wasmModule?.
   */
  constructor(opts = {}) {
    super({ ...opts, frameIndexCache: false });
    this.kind = "storage";
    this.capabilities = STORAGE_CAPABILITIES;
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
    this._relatedTo = new Set(); // the studies that the host named
    this._kept = new Map(); // `${study}/${sop}` -> Set(LRU key)
    this._index = { patients: [{ patientKey: PATIENT, studies: [] }], studies: new Map(), files: new Map(), unreadable: [], skipped: { byKind: {} }, warnings: [], dicomdir: null };
    this._patient = this._index.patients[0];
    if (!this.studyUid) throw coded(STUDY_NOT_FOUND, "no study to open was named (studyUid)");
    if (typeof document !== "undefined") {
      this._seen = () => document.visibilityState === "visible" && this._links.forEach(({ link }) => link.sync());
      document.addEventListener("visibilitychange", this._seen);
    }
    await this._link(this.studyUid);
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
    for (const s of out) this._relatedTo.add(s.studyInstanceUID);
    return out;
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
    for (const entry of entries) if (!entry.record && catalog.stateOf(entry).state === "failed") this._stand(link, entry);
    const instances = entries.filter((e) => e.record).map((e) => e.record);
    const { summary } = catalog;
    const study = {
      studyUid, patientKey: PATIENT, instances, modalities: new Set(summary.modalities || []),
      facts: { studyDescription: summary.studyDescription || "", studyDate: summary.studyDate || "", patientName: summary.patientName, patientId: summary.patientId },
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

  _load(studyUid) {
    const loaded = super._load(studyUid);
    // Nothing laid out yet: who and what the study is, is known all the same.
    if (!loaded.metadata.series.length) Object.assign(loaded.metadata, this._summaryMetadata(this._openLink(studyUid).catalog.summary));
    return loaded;
  }

  // A row for an instance that failed before its header was known: it has a place in its series that says so.
  _stand(link, entry) {
    const { catalog } = link;
    const sibling = catalog.seriesEntries(entry.state.series).find((e) => e.record && !e.record.standIn);
    const of = sibling ? sibling.record.metadata : {};
    const modalities = catalog.summary.modalities || [];
    this._newRecord(link, entry, {
      ...this._summaryMetadata(catalog.summary),
      StudyInstanceUID: link.studyUid,
      SOPInstanceUID: entry.sop,
      SOPClassUID: entry.state.sopClass,
      Modality: of.Modality || (modalities.length === 1 ? modalities[0] : undefined),
      SeriesNumber: of.SeriesNumber,
      SeriesDescription: of.SeriesDescription,
      NumberOfFrames: entry.state.frames,
      Rows: of.Rows || 1,
      Columns: of.Columns || 1,
    }, { standIn: true });
  }

  // A record in the shape that frame-jobs.js and the index use. It is of one version of its instance.
  _newRecord(link, entry, metadata, more = {}) {
    if (entry.record) this._records.delete(entry.record.id);
    entry.record = { id: `${link.studyUid}/${entry.sop}#${entry.version}`, path: entry.sop, readable: null, size: entry.state.size, sop: entry.sop, lastModified: undefined, frameIndex: null, ...more };
    this._placeRecord(link, entry, metadata);
    this._records.set(entry.record.id, entry.record);
  }

  // The record's metadata, in the series and with the transfer syntax that the storage says.
  _placeRecord(link, entry, metadata) {
    const { record, state } = entry;
    record.metadata = { ...metadata, SeriesInstanceUID: state.series };
    if (!record.metadata.TransferSyntaxUID && state.transferSyntax) record.metadata.TransferSyntaxUID = state.transferSyntax;
    if (record.video) record.metadata.NumberOfFrames = record.video.frames;
    Object.assign(record, { series: state.series, frames: frameCountOf(record.metadata), ts: record.metadata.TransferSyntaxUID || "" });
    this._forget(link);
  }

  // What was decoded from the entry is not its content (any more): its record starts anew, without bytes.
  _dropRecord(link, entry) {
    Object.assign(entry, { needBytes: 0, looked: undefined, resume: null, lookAgain: 0, drawn: false, headerStale: !!entry.dicom });
    this._dropTextures(link, entry.sop);
    if (entry.record) this._newRecord(link, entry, entry.record.metadata, { standIn: entry.record.standIn });
  }

  _dropTextures(link, sop) {
    const name = `${link.studyUid}/${sop}`;
    for (const key of this._kept.get(name) || []) this._lru.delete(key);
    this._kept.delete(name);
  }

  // The host's header alone has been read.
  _laid(link, entry, metadata) {
    this._setMetadata(link, entry, metadata, () => this._newRecord(link, entry, metadata));
  }

  // The entry's record gets `metadata`; `make` makes one where there is none (or only a stand-in).
  _setMetadata(link, entry, metadata, make) {
    const news = link._news;
    news.any = true;
    if (!entry.record || entry.record.standIn) {
      make();
      news.layout = true;
      return;
    }
    const before = shownMetadata(entry.record.metadata);
    this._placeRecord(link, entry, metadata);
    if (shownMetadata(entry.record.metadata) !== before) news.layout = true;
  }

  // The file's header and frame index (of what is there of it) have been read.
  _read(link, entry, readable, result, whole) {
    const { catalog } = link;
    const news = link._news;
    const old = entry.record && !entry.record.standIn ? entry.record : null;
    const index = result.frameIndex;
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
    entry.read = whole ? "complete" : "partial";
    news.arrived.add(entry.sop);
  }

  _isDamaged(link, entry, message) {
    entry.damage = damaged(message);
    link._news.any = link._news.urgent = link._news.layout = true;
    link._news.failed.add(entry.sop);
    this._forget(link);
  }

  // Something of the entry could not be had: said, and tried again with the next poll (or when the host says something new).
  _troubled(link, entry, trouble) {
    const before = JSON.stringify(entry.trouble);
    entry.trouble = trouble;
    if (JSON.stringify(trouble) === before) return;
    link._news.any = link._news.urgent = link._news.layout = true;
    link._news.failed.add(entry.sop);
    this._forget(link);
    link.sync();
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
    else if (action === "studies.pdf" || action === "studies.videoInfo") entries = of(sopOf(payload), null);
    else if (action === "studies.imageStackTexture") {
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
      entries = catalog.seriesEntries(series).map((entry) => ({ entry, frames: null }));
    } else return null;
    const stamp = () => [...(series === null ? [] : [catalog.seriesStamp(series)]), ...entries.map(({ entry }) => entry.version)].join(".");
    return { entries, series, stamp };
  }

  // Whether what `need` asks for is there; throws for what will not come.
  _here(link, need) {
    const { catalog } = link;
    let here = need.series === null || catalog.listing === "complete";
    for (const { entry, frames } of need.entries) {
      const { state, error } = catalog.stateOf(entry);
      if (state === "removed") throw coded(STORAGE_FAILED, "the image was removed from the study");
      if (state === "failed") throw coded(error.code, error.message, { retrying: error.retrying });
      if (!this._frames(entry, frames)) here = false;
    }
    return here;
  }

  // Whether the frames (null: all of the object) can be decoded from what has been read.
  _frames(entry, frames) {
    const { record, read } = entry;
    if (!record || record.standIn || !record.readable) return false;
    if (read === "complete") return true;
    if (!frames || read !== "partial") return false;
    const spans = record.frameIndex && record.frameIndex.spans;
    return !!spans && frames.every((k) => 2 * k + 1 < spans.length);
  }

  async _run(entry, action, payload) {
    await Promise.resolve();
    const studyUid = studyOf(payload);
    if (action === "ping" || action === "studies.cancel" || !studyUid) return super._run(entry, action, payload);
    await this.ready;
    const link = await this._link(studyUid);
    for (let failures = 0; ; ) {
      if (this.closed || link.closed) throw closedError();
      if (entry.cancelled) throw cancelledError();
      const need = this._needs(link, action, payload);
      if (!need) return super._run(entry, action, payload);
      if (!this._here(link, need)) {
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
      if (code !== DATA_PENDING && code !== STORAGE_FAILED) throw failure;
      // The parts are not what they were: the stored state says what is there now, and the files are looked at again.
      failures += 1;
      if (failures > 3) throw failure;
      for (const { entry: e } of need.entries) if (e.read !== "none" && !e.reading) Object.assign(e, { read: "partial", drawn: true, needBytes: 0, lookAgain: 0, retry: true });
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
    for (const entry of entries) if (entry.cancelled && entry.wake) entry.wake();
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
      this._kept.get(name).add(own);
    }
    return super._texture(entry, own, produce);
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

  instanceState(studyUid, sop) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    return entry ? link.catalog.stateOf(entry) : null;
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

  arrived(studyUid, sop, frameIndex) {
    const link = this._openLink(studyUid);
    const entry = link && link.catalog.entries.get(String(sop || ""));
    if (!entry || link.catalog.stateOf(entry).error) return false;
    const video = entry.record && isVideo(entry.record.metadata);
    return this._frames(entry, frameIndex == null || video ? null : [Math.max(0, Number(frameIndex) || 0)]);
  }

  demand(items) {
    if (this.closed) return;
    const of = new Map([...this._links].filter(([, held]) => held.link.handle).map(([uid]) => [uid, []]));
    for (const { studyUid, ...item } of items) if (of.has(studyUid)) of.get(studyUid).push(item);
    for (const [uid, list] of of) {
      const { link } = this._links.get(uid);
      const said = JSON.stringify(list);
      if (said === (link.demanded || "[]")) continue;
      link.demanded = said;
      link.wanted = new Set(list.filter((i) => i.sop && i.priority === "interactive").map((i) => i.sop));
      link.wantedSeries = new Set(list.filter((i) => i.series && i.priority !== "next").map((i) => i.series));
      try {
        link.handle.demand(list);
      } catch (error) {
        console.error("[storage-source] the storage's demand threw", error);
      }
    }
  }

  /** Objects the viewer saved: the storage lists them as it does any other; this asks it to say so now. */
  async addObjects(objects) {
    const added = [];
    const skipped = [];
    const links = [...this._links.values()].map((held) => held.link);
    const of = (sop) => links.find((link) => link.catalog.entries.has(sop));
    const list = (objects || []).map((o) => o && o.sopInstanceUid).filter(Boolean);
    const before = new Set(list.filter(of));
    await Promise.all(links.map((link) => link.sync()));
    for (const sop of list) {
      if (before.has(sop) || !of(sop)) skipped.push({ sopInstanceUid: sop, reason: before.has(sop) ? "present" : "other_study" });
      else added.push(sop);
    }
    return { added, skipped, failed: [] };
  }

  _revoke(link, reason) {
    if (this.closed) return;
    this._emit("revoked", { studyUid: link.studyUid, reason });
    this.close();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    super.close();
    if (this._seen) document.removeEventListener("visibilitychange", this._seen);
    for (const entry of this._pending.values()) if (entry.wake) entry.wake();
    for (const { link } of this._links.values()) link.close();
    for (const map of [this._links, this._records, this._kept, this._index.studies, this._inflight, this._frameJobs, this._reindexing]) map.clear();
  }
}

/** A StorageSource over opts.storage (see the constructor). */
export function createStorageSource(opts) {
  return new StorageStudySource(opts);
}

if (typeof globalThis !== "undefined") globalThis.DVStorageStudySource = Object.freeze({ createStorageSource, StorageStudySource, STORAGE_CAPABILITIES });
