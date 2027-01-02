// What a host's storage says of one study (docs/viewer-host-contract.md 3.1, 3.2), as the viewer has applied it: the
// snapshot, then changes. Pure: no I/O, no clock. storage-source.js fills it and asks it; nothing else writes to it.
//
// An entry per instance: {sop, state (the host's InstanceState), version, read ("none" | "partial" | "complete": how
// much of the file the source has read its header and frame index from), damage, trouble and headerTrouble (its file,
// its header could not be had), undecoded (its pixels don't decode), correctedAt (the revision of its header's last
// correction, 0: none), lateHeader (the revision at which the host's first header came after its file was read without
// one), strange (the header taken for it has another patient ID than the summary has now), local (the bytes of an object
// that the viewer saved, until the host has it whole itself), listed (the host knows it: false only while it is local),
// ...what the source keeps of it}. `version` goes up when what may have been decoded from the instance is no longer its content: every cache key
// made from one has the version in it, so nothing decoded before can be taken for what is there now.
//
// The states a reader sees (stateOf, studyState) come from here alone, and err to one side: an instance is "complete" only when
// the host says that all its bytes are there and the viewer has read its header out of them, and a study only when its
// listing is complete and every instance is complete (or was removed).

import { ACCESS_DENIED, DATA_DAMAGED, STORAGE_FAILED, STUDY_NOT_FOUND, WORKERS_UNAVAILABLE } from "../../errors.js";

const BYTES = new Set(["none", "partial", "complete", "failed", "removed"]);
const HELD = new Set(["partial", "complete"]);
// What the host says can't change by asking again: refused, not there, damaged.
const FINAL = new Set([ACCESS_DENIED, STUDY_NOT_FOUND, DATA_DAMAGED]);

const text = (value) => (value === undefined || value === null ? "" : String(value));
const count = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined);

// What a summary says of the patient and the study, and not of what the study holds, as one text.
const namesOf = (s) => JSON.stringify([s.studyDate, s.studyTime, s.studyDescription, s.accessionNumber, s.patientName, s.patientId, s.patientBirthDate, s.patientSex].map(text));

// An InstanceState as it is kept: what the host left out or got wrong never reads as "complete".
function normalized(given) {
  const state = { ...given, sop: text(given.sop), series: text(given.series), sopClass: text(given.sopClass) };
  state.bytes = BYTES.has(given.bytes) ? given.bytes : "none";
  state.header = given.header === "ready" ? "ready" : "none";
  state.size = count(given.size);
  state.title = text(given.title).trim() || undefined;
  state.order = Number.isFinite(given.order) ? given.order : undefined;
  state.available = state.bytes === "partial" ? count(given.available) || 0 : undefined;
  // 1.2, a host that brings byte ranges on demand: how many bytes of the object it holds, holes and all (it only grows while
  // the content is the same). A change of it is news of bytes as `available`'s is.
  state.received = state.bytes === "partial" ? count(given.received) : undefined;
  if (state.bytes === "failed") {
    const error = given.error || {};
    state.error = { code: text(error.code) || STORAGE_FAILED, message: text(error.message) || "the object could not be fetched", retrying: error.retrying === true };
  } else state.error = undefined;
  return state;
}

// Whether the bytes behind `next` may be others than the ones behind `prev`, as far as two states can tell.
function bytesDiffer(prev, next) {
  if (!HELD.has(prev.bytes)) return false;
  if (!HELD.has(next.bytes)) return true;
  if (text(prev.content) !== text(next.content) && (prev.content !== undefined || prev.bytes === "complete")) return true;
  if (prev.size !== undefined && next.size !== undefined && prev.size !== next.size) return true;
  if (prev.transferSyntax && next.transferSyntax && prev.transferSyntax !== next.transferSyntax) return true;
  if (prev.bytes === "complete") return next.bytes !== "complete";
  return next.bytes === "partial" && next.available < prev.available;
}

export class StudyCatalog {
  // asksAgain: the host knows that what it failed for good is asked for once more on the reader's "Try again"
  // (contract 1.1).
  constructor(studyUid, { asksAgain = true } = {}) {
    this.studyUid = studyUid;
    this.asksAgain = asksAgain;
    this.onlyAsked = new Set(); // the SOP classes that the host brings no more of than is asked for (onDemand.rest: false)
    this.revision = -1;
    this.listing = "partial";
    this.expected = {};
    this.summary = { studyInstanceUID: studyUid, modalities: [] };
    this.summaryAt = 0; // the revision at which the summary's patient or study attributes last changed
    this.patientAt = 0; // the same of its patient ID; 0: it is still the first
    this.entries = new Map(); // sop -> entry
    this.members = new Map(); // series -> how often its list of instances, or one of them, changed
    this.wasListed = false; // the list has been complete: what is named after that joined the study
  }

  /** Whether a snapshot has been applied. */
  get known() {
    return this.revision >= 0;
  }

  _touchSeries(series) {
    this.members.set(series, (this.members.get(series) || 0) + 1);
  }

  /**
   * What was decoded from the entry no longer counts. `reason`: "replaced" (or withdrawn: what is on the screen is wrong) or
   * "read again" (the same content as far as is known, from bytes that are all there now).
   */
  bump(entry, reason) {
    entry.version += 1;
    entry.dropped = reason;
    entry.undecoded = null;
    if (reason === "replaced") Object.assign(entry, { read: "none", damage: null, trouble: null });
    this._touchSeries(entry.state.series);
  }

  /**
   * Applies a StudySnapshot -> the difference (see _diff), or null for one older than what is applied. An instance that it
   * doesn't have any more was removed: a snapshot is all there is.
   */
  applySnapshot(snapshot, { asked = 0 } = {}) {
    const revision = Number(snapshot && snapshot.revision);
    if (!Number.isFinite(revision) || revision < this.revision) return null;
    const instances = Array.isArray(snapshot.instances) ? snapshot.instances : [];
    const there = new Set(instances.map((i) => text(i && i.sop)));
    // What the viewer saved and the host never listed was not removed by it.
    const gone = [...this.entries.values()].filter((e) => !there.has(e.sop) && e.listed && e.state.bytes !== "removed").map((e) => ({ ...e.state, bytes: "removed" }));
    const { instances: all, bytes, series } = snapshot.expected || {};
    const ofSeries = Object.entries(series || {}).map(([uid, n]) => [uid, count(n)]).filter(([, n]) => n);
    this.expected = { instances: count(all), bytes: count(bytes), ...(ofSeries.length ? { series: Object.fromEntries(ofSeries) } : {}) };
    return this._apply(revision, { instances: [...instances, ...gone], listing: snapshot.listing, summary: snapshot.summary }, { asked, delta: false });
  }

  /**
   * Applies a StudyChanges -> the difference, or null for one older than what is applied. asked: how many demands had
   * been sent when it was asked for (StudyLink.said); only what is asked for after a demand can answer it.
   */
  applyChanges(changes, { asked = 0 } = {}) {
    if (!changes) return null;
    if (changes.full) return this.applySnapshot(changes.full, { asked });
    const revision = Number(changes.revision);
    if (!Number.isFinite(revision) || revision < this.revision) return null;
    return this._apply(revision, changes, { asked, delta: true });
  }

  // {added, joined (added to a list that was complete), exchanged (another content), header, replaced, more, failed, removed,
  // again (no longer failed), moved, entitled (the host's title or order of a document), answered (the host answered the reader's "Try again"), listed (saved objects that the
  // host lists now): [entry], listing, summary: boolean, any: boolean}
  _apply(revision, { instances, listing, summary }, opts) {
    const diff = { added: [], joined: [], exchanged: [], header: [], replaced: [], more: [], failed: [], removed: [], again: [], moved: [], entitled: [], answered: [], listed: [], listing: false, summary: false };
    this.revision = revision;
    for (const given of Array.isArray(instances) ? instances : []) if (given && given.sop) this._instance(normalized(given), diff, opts);
    if ((listing === "complete" || listing === "partial") && listing !== this.listing) {
      this.listing = listing;
      diff.listing = true;
    }
    if (this.wasListed) diff.joined = diff.added;
    this.wasListed = this.wasListed || this.listing === "complete";
    const said = summary && { ...summary, studyInstanceUID: this.studyUid };
    if (said && JSON.stringify(said) !== JSON.stringify(this.summary)) {
      if (namesOf(said) !== namesOf(this.summary)) {
        if (this.summaryAt && text(said.patientId).trim() !== text(this.summary.patientId).trim()) this.patientAt = revision;
        this.summaryAt = revision;
      }
      this.summary = said;
      diff.summary = true;
    }
    diff.any = diff.listing || diff.summary || Object.values(diff).some((v) => Array.isArray(v) && v.length > 0);
    return diff;
  }

  _add(state, more = {}) {
    const entry = { sop: state.sop, state, content: state.content, version: 0, dropped: null, record: null, read: "none", damage: null, trouble: null, headerTrouble: null, undecoded: null, correctedAt: 0, lateHeader: 0, strange: false, local: null, listed: true, ...more };
    this.entries.set(state.sop, entry);
    this._touchSeries(state.series);
    return entry;
  }

  /**
   * An object that the viewer saved, which the host doesn't list: {sop, series, sopClass?, transferSyntax?, bytes}. It is in the
   * study whole, from these bytes, until the host has it (_instance) -> the difference.
   */
  addLocal({ bytes, ...given }) {
    const was = this.entries.get(given.sop);
    const state = normalized({ ...given, bytes: "complete", size: bytes.length });
    const entry = this._add(state, { local: bytes, listed: false, version: was ? was.version + 1 : 0 });
    return { added: [entry], joined: [], exchanged: [], header: [], replaced: [], more: [], failed: [], removed: [], again: [], moved: [], entitled: [], answered: [], listed: [], listing: false, summary: false, any: true };
  }

  /** A local one that can't be read, or that the reader gave up, is no part of the study. */
  dropLocal(entry) {
    this.entries.delete(entry.sop);
    this._touchSeries(entry.state.series);
  }

  // What the host says of an object that the viewer has its own bytes of -> whether that is all there is to do. Until the host
  // has it whole too, the viewer's bytes stand in for the host's: nothing that is shown goes. Then they are read again from
  // the host, and what is shown stays meanwhile, unless they are others.
  _aboutLocal(entry, state) {
    entry.listed = entry.listed || state.bytes !== "failed";
    if (state.bytes !== "complete" && state.bytes !== "removed") return true;
    const held = entry.state;
    const size = held.size;
    entry.local = null;
    entry.state = { ...held, size: state.size, content: state.content, transferSyntax: state.transferSyntax || held.transferSyntax };
    if (state.bytes === "removed") return false;
    if (state.size !== undefined && state.size !== size) entry.state.size = size;
    else if (entry.read === "complete") entry.read = "partial";
    return false;
  }

  _instance(state, diff, opts) {
    let entry = this.entries.get(state.sop);
    if (entry && entry.local) {
      const { listed } = entry;
      const done = this._aboutLocal(entry, state);
      if (entry.listed && !listed) diff.listed.push(entry);
      if (done) return;
    }
    if (!entry) {
      entry = this._add(state);
      diff.added.push(entry);
      if (state.bytes === "failed") diff.failed.push(entry);
      return;
    }
    const prev = entry.state;
    const differ = bytesDiffer(prev, state);
    entry.state = state;
    // The host's answer to the reader's "Try again": an update asked for after the demand that named it, which lists the
    // instance as changed (changes()) or shows it changed (a snapshot). Anything else may be from before the host knew.
    if (entry.askAgain && entry.askAgain.sent && entry.askAgain.sent <= opts.asked && (opts.delta || prev.bytes !== state.bytes || JSON.stringify(prev.error) !== JSON.stringify(state.error))) {
      entry.askAgain = false;
      diff.answered.push(entry);
    }
    if (state.content !== undefined && text(state.content) !== text(entry.content)) {
      if (entry.content !== undefined) diff.exchanged.push(entry);
      if (entry.content !== undefined) entry.exchanged = true; // until its new bytes are all here
      entry.content = state.content;
    }
    if (state.bytes === "complete") entry.exchanged = false;
    // The host took back what it had given, and hasn't given anything since.
    entry.withdrawn = !HELD.has(state.bytes) && (HELD.has(prev.bytes) || !!entry.withdrawn);
    if (prev.series !== state.series) {
      this._touchSeries(prev.series);
      this._touchSeries(state.series);
      diff.moved.push(entry);
    }
    if (prev.title !== state.title || prev.order !== state.order) diff.entitled.push(entry);
    const left = prev.bytes === "removed";
    const other = text(prev.headerContent) !== text(state.headerContent);
    if (prev.header === "ready" && state.header === "ready" && other) entry.correctedAt = this.revision;
    if (prev.header !== "ready" && state.header === "ready" && entry.read !== "none") entry.lateHeader = this.revision;
    // One that is back had only its place kept.
    if (prev.header !== state.header || other || (left && state.bytes !== "removed")) diff.header.push(entry);
    if (left !== (state.bytes === "removed")) this._touchSeries(state.series);
    if (differ) {
      this.bump(entry, "replaced");
      diff.replaced.push(entry);
    }
    const more = prev.available !== state.available || prev.received !== state.received;
    if (differ || prev.bytes !== state.bytes || more) entry.trouble = null;
    if (state.bytes !== prev.bytes || JSON.stringify(state.error) !== JSON.stringify(prev.error)) {
      if (state.bytes === "failed") diff.failed.push(entry);
      if (state.bytes === "removed") diff.removed.push(entry);
      if (prev.bytes === "failed" && state.bytes !== "failed" && state.bytes !== "removed") diff.again.push(entry);
    }
    if (HELD.has(state.bytes) && (prev.bytes !== state.bytes || more || differ)) diff.more.push(entry);
  }

  // ---- what a reader is told --------------------------------------------------------------------------------------------

  /**
   * stateOf without what only a look at the pixels says: whether a request for the entry is refused. An image that doesn't
   * decode can still be asked for.
   */
  reachable(entry) {
    const { state, damage, trouble, headerTrouble } = entry;
    if (state.bytes === "removed") return { state: "removed" };
    // Asked for once more by the reader (StudyLink.tryAgain), until the host answers.
    if (state.bytes === "failed") return entry.askAgain ? { state: "arriving" } : { state: "failed", error: state.error };
    if (state.bytes === "complete" && damage) return { state: "failed", error: damage };
    if (trouble || headerTrouble) return { state: "failed", error: trouble || headerTrouble };
    // A corrected header that has yet to be taken over: what is shown of the patient may be the old one's.
    const current = entry.read === "complete" && !entry.headerStale && !entry.reading && !entry.strange;
    return { state: state.bytes === "complete" && current ? "complete" : "arriving" };
  }

  /**
   * {state: "arriving" | "complete" | "failed" | "removed", error?: {code, message, retrying}}: of an instance, as the viewer
   * shows it. A complete object that can't be read, or doesn't decode, is as failed as one that never came.
   */
  stateOf(entry) {
    const of = this.reachable(entry);
    return entry.undecoded && !of.error && of.state !== "removed" ? { state: "failed", error: entry.undecoded.error } : of;
  }

  /**
   * Whether trying again can help now, for a failed entry: the viewer itself could not read or decode it, or the host
   * failed it for good with a reason that asking again may change (docs/viewer-host-contract.md section 4: the host is
   * asked once more). What the host refuses or calls damaged, what it already tries again itself, a damaged object and
   * another patient's header are not.
   */
  canTry(entry) {
    const { state, damage, trouble, headerTrouble, undecoded } = entry;
    if (state.bytes === "failed") return this.asksAgain && !entry.askAgain && !state.error.retrying && !FINAL.has(state.error.code);
    if (state.bytes === "removed" || (state.bytes === "complete" && damage)) return false;
    if (trouble || headerTrouble) return !entry.filePatient && !entry.strange && !entry.heldDicom && (trouble || headerTrouble).retrying;
    return !!undecoded && undecoded.error.code === WORKERS_UNAVAILABLE;
  }

  _tally(entries) {
    const out = { total: 0, complete: 0, arriving: 0, renewing: 0, failed: 0, removed: 0, size: 0, received: 0, failures: [] };
    for (const entry of entries) {
      const { state: own, error } = this.stateOf(entry);
      // Read as it is looked at, with nothing on its way but that: its header is all there is to wait for.
      const isOnlyAsked = own === "arriving" && this.onlyAsked.has(entry.state.sopClass) && !!entry.record && !entry.record.standIn;
      const state = isOnlyAsked ? "complete" : own;
      out[state] += 1;
      if (state === "arriving" && entry.state.bytes === "complete" && entry.read === "complete") out.renewing += 1;
      if (state !== "removed") out.total += 1;
      if (state === "complete") out.size += entry.state.size || 0;
      if (state === "arriving") out.received += entry.state.received || entry.state.available || (entry.state.bytes === "complete" && entry.state.size) || 0;
      if (state === "failed") out.failures.push({ sop: entry.sop, series: entry.state.series, number: entry.record ? entry.record.metadata.InstanceNumber : undefined, ...error, ...(this.canTry(entry) ? { again: true } : {}) });
    }
    return out;
  }

  /**
   * {complete: boolean, listing, total, complete count..., failures, series: Map(series -> the same)}. `done` is true only for
   * a study that the reader has all of, `whole` also for one whose details are being read again. `total` is at least
   * what the host expects. `renewing`: how many of `arriving` are here and only have their header read again. A failure
   * with `again` is one that StorageSource.tryAgain can do something about. `size`: of the files that are complete, in bytes;
   * `received`: what is here of those that aren't.
   */
  studyState() {
    const bySeries = new Map();
    for (const entry of this.entries.values()) {
      if (!bySeries.has(entry.state.series)) bySeries.set(entry.state.series, []);
      bySeries.get(entry.state.series).push(entry);
    }
    const all = this._tally(this.entries.values());
    const listed = this.listing === "complete";
    const done = (tally) => this.known && listed && !tally.arriving && !tally.failed;
    // All here, but for details that are read again.
    const whole = (tally) => this.known && listed && tally.arriving === tally.renewing && !tally.failed;
    const series = new Map([...bySeries].map(([uid, entries]) => {
      const tally = this._tally(entries);
      return [uid, { ...tally, done: done(tally), whole: whole(tally) }];
    }));
    const total = Math.max(all.total, listed ? 0 : this.expected.instances || 0);
    return { ...all, total, listing: this.listing, done: done(all), whole: whole(all), series };
  }

  /** A key for "the same instances with the same content": of a series, or of some entries. */
  seriesStamp(series) {
    return `${this.members.get(series) || 0}`;
  }

  seriesEntries(series) {
    return [...this.entries.values()].filter((e) => e.state.series === series);
  }

  /** The entries of the series that are, or may yet be, there: what a prepared asset of the whole series is made of. */
  heldEntries(series) {
    return this.seriesEntries(series).filter((e) => e.state.bytes !== "removed" && e.state.bytes !== "failed");
  }
}

/** The failure of a complete object that can't be read as DICOM, or is another one. */
export const damaged = (message) => ({ code: DATA_DAMAGED, message, retrying: false });
