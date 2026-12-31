// A StudyStorage (docs/viewer-host-contract.md section 3) that a test plays the host with: objects arrive in any order and
// in pieces, are replaced, withdrawn, removed or fail, and the events about it are lost, repeated, late or merged. It keeps to
// the contract all the while: the stored state (snapshot, changes) is always the truth. It knows nothing of the viewer.
//
//   const storage = createFakeStorage({ disk, onDemand }); a StudyStorage, and:
//   const study = storage.study(uid, { summary });      the study's controls, below (made when first asked for)
//   storage.opened                                      the handles open now
//   storage.disk                                        disks.js
//   storage.relate(uid, summaries)                      what related(uid) answers
//   storage.clear(uid)                                  the study and its files are deleted, and related() doesn't name it any more;
//                                                       rejects while one of them is open
//
// onDemand: { bytes: true } (contract 1.2): its handles say that they bring any byte range of an instance on demand. A study
// then answers each demand's `ranges` by itself (study.serve, by default: the ranges of the latest demand, highest priority
// first, after `study.latency` ms), keeps them as parts with holes, and counts what it brought (study.fetched: bytes per sop).

import { memoryDisk } from "./disks.js";

const CONTRACT = "1.5";

const coded = (code, message) => Object.assign(new Error(message), { code });
const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * The prepared store (5.3) of one study. `assets` (by key) is what it has, each {key, format, from, meta, bytes}; put() adds
 * to it when `takes` is set. It gives an asset that is made of what the study has now, unless it is `careless`: then it
 * gives whatever is under the key. before(call, key) is awaited first and may throw, as FakeStudy's.
 */
class FakePrepared {
  constructor(study) {
    this.study = study;
    this.assets = new Map();
    this.takes = false;
    this.careless = false;
    this.before = async () => {};
    this.asked = []; // the keys that get() was called with
    this.offered = []; // what put() was called with
    this._files = new Map(); // asset -> Promise of its file
    this.store = { get: (key, formats) => this._get(key, formats), put: (asset) => this._put(asset) };
  }

  static nameOf({ kind, uid, params }) {
    return JSON.stringify([kind, uid, params === undefined ? null : params]);
  }

  add(...assets) {
    for (const asset of assets) this.assets.set(FakePrepared.nameOf(asset.key), asset);
  }

  _isCurrent({ key, from }) {
    const states = this.study.states();
    const named = new Map(from.map((f) => [f.sop, f]));
    const ofSeries = key.kind === "index" || key.kind === "volume";
    const now = states.filter((s) => (ofSeries ? s.series === key.uid && s.bytes !== "removed" && s.bytes !== "failed" : named.has(s.sop)));
    return now.length === from.length && now.every((s) => {
      const f = named.get(s.sop);
      return f && f.content === s.content && (key.kind !== "index" || f.headerContent === s.headerContent);
    });
  }

  async _get(key, formats) {
    this.asked.push(clone(key));
    await this.before("get", key);
    const asset = this.assets.get(FakePrepared.nameOf(key));
    if (!asset || (!this.careless && !(formats.includes(asset.format) && this._isCurrent(asset)))) return null;
    const { format, from, meta, bytes } = asset;
    const { storage } = this.study;
    if (!this._files.has(asset)) this._files.set(asset, this.study._write(`prepared-${(storage.files += 1)}`, new Uint8Array(bytes)));
    const handle = await this._files.get(asset);
    return { format, from: from && clone(from), meta: clone(meta), readable: { kind: "opfs", handle } };
  }

  async _put(asset) {
    this.offered.push(asset);
    await this.before("put", asset.key);
    if (!this.takes) return "declined";
    this.add(asset);
    return "stored";
  }
}

/**
 * One study of the fake storage. Objects are TestObjects (synthetic.js), or anything with {series, sop, sopClass,
 * transferSyntax, frames, size, header, bytes}. Each change makes a new revision and an event.
 */
class FakeStudy {
  constructor(storage, studyUid) {
    this.storage = storage;
    this.studyUid = studyUid;
    this.revision = 1;
    this.listing = "partial";
    this.expected = undefined;
    this.summary = { studyInstanceUID: studyUid, modalities: [] };
    this.items = new Map(); // sop -> {object, state, parts, changed (its revision), content, corrections}
    this.forgotten = 0; // changes(since) below this answers with a full snapshot
    this.levelChanged = 0; // the revision of the last change of listing, summary
    /** deliver(event, send): how an event reaches the viewer. Default: at once. */
    this.deliver = (event, send) => send(event);
    /** before(call): awaited before each answer ("open", "snapshot", "changes", "headers", "readable"); may throw. */
    this.before = async () => {};
    this.calls = { open: 0, snapshot: 0, changes: 0, headers: 0, readable: 0 };
    this.demands = [];
    /** The study's prepared assets (FakePrepared): none, and none is taken, unless the test says so. */
    this.prepared = new FakePrepared(this);
    this.written = new Set(); // the names of its files on the disk
    this.fetched = new Map(); // sop -> bytes brought for byte ranges that were demanded (onDemand)
    this.latency = 0; // ms before a demanded range is there
    /** serve(items): what the study does with a demand of a handle that brings ranges. null: nothing (a test brings them). */
    this.serve = (items) => this._serveRanges(items);
    this._serving = Promise.resolve();
    this.framed = []; // {sop, indexes, priority, signal}: the single frames that were asked for (onDemand.frames)
    /** serveFrames(asked) -> {transferSyntax, frames}: the test's, of a handle that brings single frames. */
    this.serveFrames = async () => { throw coded("DV_STORAGE_FAILED", "no frames"); };
  }

  /** Bytes [offset, offset + length) of the object are there too (as parts of their own: holes stay holes). */
  async arriveRange(sop, offset, length) {
    const item = this._item(sop);
    const { bytes } = item.object;
    const end = Math.min(bytes.length, offset + length);
    let brought = 0;
    for (const [from, to] of gapsOf(item.parts, offset, end)) {
      const before = item.parts.length % 3; // parts are not at the start of their files
      const held = new Uint8Array(before + to - from).fill(0xee);
      held.set(bytes.subarray(from, to), before);
      const name = `${sop}-${(this.storage.files += 1)}`;
      const handle = await this._write(name, held);
      if (this._item(sop) !== item) return 0; // replaced meanwhile
      item.parts.push({ at: from, handle, offset: before, length: to - from, name });
      brought += to - from;
    }
    item.parts.sort((a, b) => a.at - b.at);
    if (brought) this._bytes(item);
    return brought;
  }

  // The demanded ranges, the highest priority first, one demand after the other.
  _serveRanges(items) {
    const rank = { interactive: 0, visible: 1, thumbnail: 2, next: 3, background: 4 };
    const wanted = items.filter((i) => i.sop && Array.isArray(i.ranges)).sort((a, b) => (rank[a.priority] ?? 5) - (rank[b.priority] ?? 5));
    this._serving = this._serving.then(async () => {
      if (this.latency) await new Promise((resolve) => setTimeout(resolve, this.latency));
      for (const { sop, ranges } of wanted) {
        if (!this.items.has(sop)) continue;
        for (const [offset, length] of ranges) {
          const brought = await this.arriveRange(sop, offset, length);
          this.fetched.set(sop, (this.fetched.get(sop) || 0) + brought);
        }
      }
    }).catch(() => {});
    return this._serving;
  }

  _write(name, bytes) {
    this.written.add(name);
    return this.storage.disk.write(name, bytes);
  }

  _change(items, level = false) {
    this.revision += 1;
    for (const item of items) item.changed = this.revision;
    if (level) this.levelChanged = this.revision;
    this._send({ type: "changed", revision: this.revision });
  }

  _send(event) {
    for (const handle of this.storage.opened) if (handle.studyUid === this.studyUid) this.deliver(event, (e) => handle.tell(e));
  }

  _item(sop) {
    const item = this.items.get(sop);
    if (!item) throw new Error(`the fake storage has no object ${sop}`);
    return item;
  }

  /** The instances become known: their headers given or not, no bytes yet. */
  list(objects, { header = true, listing, summary, expected } = {}) {
    const items = objects.map((object) => {
      const { sop, series, sopClass, transferSyntax, frames, size } = object;
      const item = { object, parts: [], content: 0, corrections: 0, given: object.header };
      item.state = { sop, series, sopClass, transferSyntax, frames, size, header: header ? "ready" : "none", bytes: "none" };
      if (header) item.state.headerContent = "h0";
      this.items.set(sop, item);
      return item;
    });
    if (listing) this.listing = listing;
    if (summary) this.summary = summary;
    if (expected) this.expected = expected;
    this._change(items, !!(listing || summary || expected));
    return this;
  }

  /** Every instance that the study has is listed now (or not any more). */
  listed(listing = "complete") {
    this.listing = listing;
    this._change([], true);
  }

  describe(summary) {
    this.summary = { ...this.summary, ...summary };
    this._change([], true);
  }

  /** The host's own title and order of a document. */
  entitle(sop, { title, order } = {}) {
    const item = this._item(sop);
    item.state = { ...item.state, title, order };
    this._change([item]);
  }

  /** A header is given, or corrected: `header` is its DICOM JSON. */
  header(sop, header = this._item(sop).object.header) {
    const item = this._item(sop);
    if (item.state.header === "ready") item.corrections += 1;
    item.given = header;
    item.state = { ...item.state, header: "ready", headerContent: `h${item.corrections}` };
    const series = header["0020000E"];
    if (series && series.Value) item.state.series = series.Value[0];
    this._change([item]);
  }

  /** The object's first `available` bytes are there (default: all), as one more part. `damaged`: they are not its bytes. */
  async arrive(sop, available, { damaged = false } = {}) {
    const item = this._item(sop);
    const { bytes } = item.object;
    const end = Math.min(available === undefined ? bytes.length : available, bytes.length);
    for (const [at, to] of gapsOf(item.parts, 0, end)) {
      const before = item.parts.length % 3; // parts are not at the start of their files
      const held = new Uint8Array(before + to - at).fill(0xee);
      held.set(bytes.subarray(at, to), before);
      if (damaged) for (let i = before; i < held.length; i += 1) held[i] ^= 0x55;
      const name = `${sop}-${(this.storage.files += 1)}`;
      const handle = await this._write(name, held);
      if (this._item(sop) !== item) return; // replaced meanwhile
      item.parts.push({ at, handle, offset: before, length: to - at, name });
      item.parts.sort((a, b) => a.at - b.at);
    }
    this._bytes(item);
  }

  // The state of what its parts hold: `available` from 0 without a hole, and (where there are holes) `received`, all of them.
  _bytes(item) {
    const { error, available: was, received: had, content, ...state } = item.state;
    let available = 0;
    for (const part of item.parts) if (part.at <= available) available = Math.max(available, part.at + part.length);
    const received = item.parts.reduce((n, p) => n + p.length, 0);
    const complete = available >= item.object.bytes.length;
    item.state = { ...state, bytes: complete ? "complete" : received > 0 ? "partial" : "none", content: `c${item.content}` };
    if (item.state.bytes === "partial") Object.assign(item.state, { available, ...(received > available ? { received } : {}) });
    this._change([item]);
  }

  /** Several objects whole, in one file. */
  async arriveTogether(sops) {
    const items = sops.map((sop) => this._item(sop));
    const pack = new Uint8Array(items.reduce((n, i) => n + i.object.bytes.length, 0));
    let at = 0;
    const offsets = items.map(({ object }) => {
      pack.set(object.bytes, at);
      at += object.bytes.length;
      return at - object.bytes.length;
    });
    const name = `pack-${(this.storage.files += 1)}`;
    const handle = await this._write(name, pack);
    items.forEach((item, i) => {
      const { length } = item.object.bytes;
      item.parts = [{ at: 0, handle, offset: offsets[i], length, name }];
      const { error, available, ...state } = item.state;
      item.state = { ...state, bytes: "complete", content: `c${item.content}` };
    });
    this._change(items);
  }

  /** The parts from `available` on were no good: they are taken back. */
  withdraw(sop, available = 0) {
    const item = this._item(sop);
    item.parts = item.parts.filter((p) => p.at + p.length <= available);
    this._bytes(item);
  }

  /** Other bytes under the same SOP Instance UID: the old ones are gone, the new ones have yet to arrive. */
  replace(object, { header = true } = {}) {
    const item = this._item(object.sop);
    item.object = object;
    item.parts = [];
    item.content += 1;
    const { transferSyntax, frames, size } = object;
    const { error, available, ...state } = item.state;
    item.state = { ...state, transferSyntax, frames, size, bytes: "none", content: `c${item.content}` };
    if (header && state.header === "ready") {
      item.corrections += 1;
      item.given = object.header;
      item.state.headerContent = `h${item.corrections}`;
    }
    this._change([item]);
  }

  fail(sop, error = {}) {
    const item = this._item(sop);
    item.parts = [];
    const { available, ...state } = item.state;
    item.state = { ...state, bytes: "failed", error: { code: "DV_STORAGE_FAILED", message: "the object could not be fetched", retrying: false, ...error } };
    this._change([item]);
  }

  remove(sop) {
    const item = this._item(sop);
    item.parts = [];
    const { available, error, ...state } = item.state;
    item.state = { ...state, bytes: "removed" };
    this._change([item]);
  }

  /** The next changes() can't say what changed: it answers with a full snapshot. */
  forget() {
    this.forgotten = this.revision + 1;
  }

  /** The viewer may have nothing of the study any more. */
  revoke(reason = "access") {
    this.revoked = reason;
    this._send({ type: "revoked", reason });
  }

  // ---- what the handle answers --------------------------------------------------------------------------------------

  states() {
    return [...this.items.values()].map((item) => clone(item.state));
  }

  snapshot() {
    return { revision: this.revision, listing: this.listing, ...(this.expected ? { expected: { ...this.expected } } : {}), summary: clone(this.summary), instances: this.states() };
  }

  changes(since) {
    if (since < this.forgotten) return { revision: this.revision, full: this.snapshot() };
    const out = { revision: this.revision, instances: [...this.items.values()].filter((i) => i.changed > since).map((i) => clone(i.state)) };
    if (this.levelChanged > since) Object.assign(out, { listing: this.listing, summary: clone(this.summary) });
    return out;
  }

  readable(sop) {
    const item = this._item(sop);
    if (!item.parts.length) throw coded("DV_STORAGE_FAILED", "no byte of the object is here");
    return { kind: "parts", size: item.object.bytes.length, parts: item.parts.map(({ at, handle, offset, length }) => ({ at, handle, offset, length })) };
  }
}

class FakeHandle {
  constructor(storage, study) {
    this.storage = storage;
    this.studyUid = study.studyUid;
    this._study = study;
    this._listeners = new Set();
    this.closed = false;
    this.prepared = study.prepared.store;
    if (storage.onDemand) this.onDemand = { ...storage.onDemand };
    if (storage.onDemand && storage.onDemand.frames) this.frames = (sop, indexes, options) => this._frames(sop, indexes, options);
  }

  tell(event) {
    if (!this.closed) for (const fn of [...this._listeners]) fn(event);
  }

  async _answer(call, make) {
    this._study.calls[call] += 1;
    await this._study.before(call);
    if (this.closed) throw coded("DV_STORAGE_FAILED", "the handle is closed");
    return make();
  }

  snapshot() {
    return this._answer("snapshot", () => this._study.snapshot());
  }

  changes(since) {
    return this._answer("changes", () => this._study.changes(since));
  }

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  async *headers(sops) {
    for (const sop of sops) yield await this._answer("headers", () => ({ sop, dicom: clone(this._study._item(sop).given) }));
  }

  // onDemand.frames: what the study's `serveFrames` gives, and what was asked in `framed`.
  async _frames(sop, indexes, { priority, signal }) {
    const asked = { sop, indexes: [...indexes], priority, signal };
    this._study.framed.push(asked);
    const answer = await this._study.serveFrames(asked);
    signal.throwIfAborted();
    return answer;
  }

  readable(sop) {
    return this._answer("readable", () => this._study.readable(sop));
  }

  demand(items) {
    this._study.demands.push(clone(items));
    if (this.onDemand && this._study.serve) this._study.serve(clone(items));
  }

  close() {
    this.closed = true;
    this._listeners.clear();
    this.storage.opened.delete(this);
  }
}

// The pieces of [from, to) that `parts` (in order) don't hold: [[from, to], ...].
function gapsOf(parts, from, to) {
  const out = [];
  let at = from;
  for (const part of [...parts].sort((a, b) => a.at - b.at)) {
    if (at >= to) break;
    if (part.at + part.length <= at) continue;
    if (part.at >= to) break;
    if (part.at > at) out.push([at, part.at]);
    at = Math.max(at, part.at + part.length);
  }
  if (at < to) out.push([at, to]);
  return out;
}

export function createFakeStorage({ disk = memoryDisk(), contract = CONTRACT, onDemand = null } = {}) {
  const studies = new Map();
  const related = new Map(); // studyUid -> {summaries, cleared: the studies that were deleted since}
  const storage = {
    contract,
    onDemand,
    disk,
    files: 0,
    opened: new Set(),
    study(studyUid) {
      if (!studies.has(studyUid)) studies.set(studyUid, new FakeStudy(storage, studyUid));
      return studies.get(studyUid);
    },
    relate(studyUid, summaries) {
      related.set(studyUid, { summaries, cleared: new Set() });
    },
    async clear(studyUid) {
      const study = studies.get(studyUid);
      let failed = null;
      for (const name of study ? [...study.written] : []) {
        await disk.remove(name).then(() => study.written.delete(name), (error) => (failed = error));
      }
      if (failed) throw failed;
      studies.delete(studyUid);
      related.delete(studyUid);
      for (const { cleared } of related.values()) cleared.add(studyUid);
    },
    async open(studyUid, { signal } = {}) {
      const study = studies.get(studyUid);
      if (!study) throw coded("DV_STUDY_NOT_FOUND", "there is no such study here");
      study.calls.open += 1;
      await study.before("open");
      if (signal && signal.aborted) throw signal.reason;
      if (study.revoked) throw coded("DV_ACCESS_DENIED", "the study may not be opened any more");
      const handle = new FakeHandle(storage, study);
      storage.opened.add(handle);
      return handle;
    },
    async related(studyUid) {
      const { summaries, cleared } = related.get(studyUid) || { summaries: [], cleared: new Set() };
      return clone((await summaries).filter((s) => !cleared.has(s.studyInstanceUID)));
    },
  };
  return storage;
}
