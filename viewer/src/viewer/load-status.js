/**
 * The words for how far a study has come and what is wrong with it, for the status bar and the series list, and what of
 * it is read aloud. The panes say none of it (a line at a pane's foot while its series comes: study-arrival.js). What is counted comes from the source (src/core/storage/storage-index.js studyState);
 * nothing is counted here. StudyArrival (study-arrival.js) makes one LoadStatus per study and closes it with the study.
 *
 *  - Waiting is not failed, and a host that refuses a study is not offline: only the browser's own word is called that.
 *  - A study of which nothing more comes for a while (STALL_MS) isn't said to be loading, but that images are missing: a
 *    host that never says what became of an image must not leave the reader waiting for a picture without knowing it.
 *  - An image whose header is only read again (`renewing`) is here: correcting details never takes the count back.
 */
(function (DV) {
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

const FAILURES_NAMED = 8;
const SETTLE_MS = 1000; // a state that lasts less isn't read aloud
const QUIET_MS = 5000; // between two things that are
const STALL_MS = 20000; // nothing came for so long: what is missing is said, not that it loads

// One line per failure, for a title.
function failureLines(failures, named = FAILURES_NAMED) {
  const lines = failures.slice(0, named).map((f) => {
    const which = f.number !== undefined && f.number !== null && f.number !== "" ? t("Image {number}", { number: f.number }) : t("Object {sop}", { sop: f.sop });
    const reason = f.message || t("it failed");
    return `${which}: ${f.retrying ? t("{reason} (trying again)", { reason }) : reason}`;
  });
  if (failures.length > named) lines.push(t("and {count} more", { count: failures.length - named }));
  return lines.join("\n");
}

// Why the failures of a series failed, in one line: the first one's reason.
function failureReason(failures) {
  const [first] = failures;
  const reason = (f) => f.message || t("it failed");
  const said = failures.some((f) => reason(f) !== reason(first)) ? t("{reason}, and other reasons", { reason: reason(first) }) : reason(first);
  // Beside the reader's own "Try again" (f.again) the reason stands alone.
  return failures.some((f) => f.retrying && !f.again) ? t("{reason}. Trying again.", { reason: said }) : said;
}

const hereOf = (state) => state.complete + (state.renewing || 0);

/**
 * What is said of a study, or null when all of it is here: {kind: "loading" | "stalled" | "failed" | "offline", text,
 * title, failed: how many}. state: the source's studyState. isStalled: nothing of it has come for a while.
 */
function loadText(state, { isOffline = false, isStalled = false } = {}) {
  if (!state || state.done) return null;
  const { total, failed, failures } = state;
  const here = hereOf(state);
  const isListed = state.listing === "complete";
  const isComing = total > here + failed || !isListed;
  const title = [failed ? failureLines(failures) : "", isComing ? t("Not all images are here.") : ""].filter(Boolean).join("\n");
  const told = (kind, text) => ({ kind, text, title, failed });
  if (isOffline && (isComing || failed)) {
    const missing = [...state.series.values()].filter((series) => hereOf(series) < series.total).length;
    return told("offline", missing ? tn("Offline. {n} series not loaded.", "Offline. {n} series not loaded.", missing) : t("Offline. The study is not complete."));
  }
  if (isComing && isStalled) {
    const missing = total - here;
    const counted = missing > 0 ? tn("{missing} of {n} image can't be shown", "{missing} of {n} images can't be shown", total, { missing }) : t("The study may be incomplete");
    return told("stalled", t("{counted}. Nothing more has come for a while.", { counted }));
  }
  if (isComing) {
    if (!total) return told("loading", t("Loading the list of images"));
    const counted = total > here + failed ? t("Loading {here} of {total}", { here, total }) : tn("Loading. {n} image so far", "Loading. {n} images so far", here);
    return told("loading", failed ? t("{counted}, {failed} failed", { counted, failed }) : counted);
  }
  if (failed) return told("failed", tn("{failed} of {n} image failed", "{failed} of {n} images failed", total, { failed }));
  // Only details are read again: they change where they are shown, nothing is missing or wrong.
  return null;
}

/**
 * What the status row says of the opened study: loadText's, but one line that stays the same while the study comes ("Loading
 * the study", "Loading the study. Some images failed."), not a count that changes with every image. The count is in
 * `title`, and `share` (0 to 1) is how much of it is here, for the row's own line. Or null when all of it is here.
 */
function statusText(state, how) {
  const text = loadText(state, how);
  if (!text || text.kind !== "loading") return text;
  const share = state.total ? Math.min(1, hereOf(state) / state.total) : 0;
  const words = text.failed ? t("Loading the study. Some images failed.") : t("Loading the study");
  return { ...text, text: words, title: [text.text, text.title].filter(Boolean).join("\n"), share };
}

// How far a series has come, for its line, or null for none: nothing of it is on its way. state: one of studyState's
// series.
function seriesLoad(state) {
  if (!state || state.arriving <= (state.renewing || 0)) return null;
  return { here: hereOf(state), total: state.total };
}

class LoadStatus {
  // say(words): reads them aloud. onConnection(): the browser went offline, or is back, or nothing more comes (isStalled).
  constructor({ say, onConnection, win = globalThis.window, clock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) } }) {
    Object.assign(this, { say, onConnection, win, clock });
    this._timer = null;
    this._saidAt = -Infinity;
    this._said = ""; // the state that was read aloud last
    this._next = null; // {key, words} to be read aloud
    this.isStalled = false; // nothing of the study has come for STALL_MS, and it isn't all here
    this._progress = ""; // what was here when something last came
    this._stall = null; // the timer
    this._heard = () => this.onConnection();
    for (const type of ["online", "offline"]) win.addEventListener(type, this._heard);
  }

  get isOffline() {
    return !!this.win.navigator && this.win.navigator.onLine === false;
  }

  // The state as it is now, before anything is said of it: whether something came since the last one. Once nothing has for
  // STALL_MS, onConnection() has it said again.
  watch(state) {
    const isComing = !!state && ["loading", "stalled"].includes((loadText(state) || {}).kind);
    const progress = isComing ? JSON.stringify([state.total, hereOf(state), state.failed, state.received, state.listing]) : "";
    if (progress === this._progress) return;
    this._progress = progress;
    this.isStalled = false;
    this.clock.clearTimeout(this._stall);
    this._stall = !isComing ? null : this.clock.setTimeout(() => {
      this._stall = null;
      this.isStalled = true;
      this.onConnection();
    }, STALL_MS);
  }

  // The state as it is now. Aloud only what kind of state it is, and only once it has lasted: not the count of images.
  tell(state) {
    const text = loadText(state, this);
    const next = this._spoken(text);
    if (next && next.key === this._said) this._drop();
    else if (next && this._next && next.key === this._next.key) this._next = next;
    else {
      this._drop();
      if (!next) return;
      this._next = next;
      this._timer = this.clock.setTimeout(() => this._speak(), Math.max(SETTLE_MS, this._saidAt + QUIET_MS - this.clock.now()));
    }
  }

  _spoken(text) {
    if (!text) return this._said ? { key: "done", words: t("The study is loaded") } : null;
    if (text.kind === "loading") return text.failed ? { key: "loading, failed", words: t("Loading the study. Some images failed.") } : { key: "loading", words: t("Loading the study") };
    return { key: text.kind, words: text.text };
  }

  _speak() {
    const { key, words } = this._next;
    this._next = this._timer = null;
    this._said = key;
    this._saidAt = this.clock.now();
    this.say(words);
  }

  _drop() {
    if (this._timer !== null) this.clock.clearTimeout(this._timer);
    this._next = this._timer = null;
  }

  close() {
    this._drop();
    this.clock.clearTimeout(this._stall);
    for (const type of ["online", "offline"]) this.win.removeEventListener(type, this._heard);
  }
}

// What other files use.
Object.assign(DV, { LoadStatus, loadText, statusText, seriesLoad, failureLines, failureReason });
if (typeof module !== "undefined" && module.exports) module.exports = { LoadStatus, loadText, statusText, seriesLoad, failureLines, failureReason };
})((globalThis.DV = globalThis.DV || {}));
