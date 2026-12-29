// A study of IDC as a StudyStorage (docs/viewer-host-contract.md 3 and 4), over its DICOMweb service. Radiology: slides and their annotations aren't listed.
//
// - The list of the images comes first, in pages, then the headers of each series. A header is "ready" when it is here, never before: the viewer gives
//   headers() 30 s.
// - Images are fetched whole when the viewer is waiting for them (demand), and dropped from the queue when it no longer is. The service counts what is
//   taken from it, so nothing else is fetched but the small derived objects (segmentations, contours, reports), which the viewer shows over the images.
// - Large ones (LIMITS) are held back: not listed until the reader loads them (load()).
// - Once the service refuses requests nothing more is asked of it until the reader tries again.

export const CONTRACT = "1.4";
const PAGE = 1000; // rows of the list in one answer
const REQUESTS = 6; // at a time
const HEADER_REQUESTS = 4; // of them for headers, while an image is waited for
const ABOUT_MS = 3000; // for the sizes of the series, before they are guessed

export const LIMITS = Object.freeze({
  derived: 50e6, // bytes of a derived object that is loaded unasked
  derivedAll: 100e6, // and of all of them
  image: 300e6, // of an image that is loaded when it is shown
});

const SLIDES = new Set(["SM", "ANN"]);
const DERIVED = new Set(["SEG", "RTSTRUCT", "RTPLAN", "SR", "PR", "KO", "REG", "RWV", "FID"]);
const PIXELS = "7FE0"; // the group
const TRANSFER_SYNTAX = "00020010";

const coded = (code, message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { code });

// The first value of an element, a name as text; undefined where there is none.
function valueOf(row, tag) {
  const value = row && row[tag] && Array.isArray(row[tag].Value) ? row[tag].Value[0] : undefined;
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "object" ? value.Alphabetic : value;
}
const textOf = (row, tag) => {
  const value = valueOf(row, tag);
  return value === undefined ? undefined : String(value);
};
const said = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function summaryOf(study, row, modalities) {
  return said({
    studyInstanceUID: study,
    studyDate: textOf(row, "00080020"),
    studyTime: textOf(row, "00080030"),
    studyDescription: textOf(row, "00081030"),
    accessionNumber: textOf(row, "00080050"),
    modalities,
    patientName: textOf(row, "00100010"),
    patientId: textOf(row, "00100020"),
    patientBirthDate: textOf(row, "00100030"),
    patientSex: textOf(row, "00100040"),
  });
}

// Without Pixel Data and the file's own group, which isn't the header's.
const headerOf = (row) => Object.fromEntries(Object.entries(row).filter(([tag]) => !tag.startsWith("0002") && !tag.startsWith(PIXELS)));

// Uncompressed. Only for the time that IDC's API doesn't say it.
const guessedBytes = (row) => ["00280010", "00280011", "00280100"].reduce((n, tag) => n * (Number(valueOf(row, tag)) || 0), Number(valueOf(row, "00280008")) || 1) / 8;

/**
 * service: dicomWeb(). about(study, signal): aboutStudy() of IDC's API, or null. text: words().errors. series: the one that the page was asked for, never
 * held back. onState({about, held: [{series, name, modality, objects, bytes}], slides, problem}): what the page says of the study, each time it changes.
 */
export function idcStorage({ service, about = null, text, series = null, onState = () => {}, limits = LIMITS, page = PAGE }) {
  let open = null; // the last one opened, for load()
  return {
    contract: CONTRACT,
    async open(study, { signal } = {}) {
      const handle = new Study({ study, service, about, text, asked: series, onState, limits, page });
      open = handle;
      await handle.start(signal);
      return handle.face;
    },
    related: async () => [],
    /** Whether the open study has this series, and it is one of images. */
    hasImages: (uid) => !!open && open.hasImages(uid),
    /** Loads a series that was held back. */
    load: (uid) => open && open.load(uid),
  };
}

class Study {
  constructor(given) {
    Object.assign(this, given);
    this.revision = 1;
    this.told = 0; // the last revision that the viewer has seen
    this.listing = "partial";
    this.summary = null;
    this.objects = new Map(); // SOP -> {state, revision, series, order, modality, header, blob}
    this.bySeries = new Map(); // series -> [object], in the images' order
    this.names = new Map(); // series -> its row of the search
    this.held = new Map(); // series -> {series, name, modality, bytes, rows}
    this.derivedBytes = 0;
    this.hasSlides = false;
    this.slides = 0;
    this.info = null;
    this.problem = null;
    this.refused = null;
    this.headers = []; // the series whose headers are still to be fetched
    this.wanted = []; // SOPs, by the viewer's need
    this.own = new Set(); // SOPs fetched without a demand: derived objects, and what the reader tried again
    this.running = new Map(); // SOP or "headers <series>" -> AbortController
    this.listeners = new Set();
    this.ended = new AbortController();
    this.face = {
      studyUid: this.study,
      prepared: null,
      snapshot: async () => this.snapshot(),
      changes: async (since) => this.changes(since),
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      headers: (sops) => this.given(sops),
      readable: async (sop) => this.readable(sop),
      demand: (items) => this.demand(items),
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
    const { study, service } = this;
    try {
      const sizes = this.askAbout(ended);
      const [row, series, first] = await Promise.all([service.study(study, ended), service.series(study, ended), service.instances(study, { limit: this.page, offset: 0 }, ended), sizes]);
      if (!row && !series.length) throw coded("DV_STUDY_NOT_FOUND", this.text.notFound);
      const modalities = [...new Set(series.map((s) => textOf(s, "00080060")).filter(Boolean))];
      this.hasSlides = modalities.some((m) => SLIDES.has(m));
      for (const s of series) this.names.set(textOf(s, "0020000E"), s);
      this.summary = summaryOf(study, row, modalities.filter((m) => !this.isLeftOut(m)));
      this.list(first);
      if (first.length < this.page) this.listing = "complete";
      if (!this.objects.size) for (const uid of [...this.held.keys()]) this.load(uid); // there is nothing else to look at
      if (this.listing === "complete" && !this.objects.size) throw coded("DV_UNSUPPORTED", this.slides ? this.text.slides : this.text.notFound);
    } catch (error) {
      const wasOpen = !ended.aborted;
      this.close();
      this.say();
      if (error.code || !wasOpen) throw error;
      throw this.errorOf(error, error.kind === "missing" ? "DV_STUDY_NOT_FOUND" : undefined);
    } finally {
      if (signal) signal.removeEventListener("abort", stop);
    }
    this.say();
    this.pump();
    if (this.listing === "partial") this.listRest();
  }

  // Never rejects, and lasts no longer than ABOUT_MS; what comes later is still told to the page.
  askAbout(signal) {
    if (!this.about) return null;
    const asked = Promise.resolve(this.about(this.study, signal)).then((info) => {
      this.info = info;
      if (this.summary) this.say();
    }, () => {}); // the study opens without it
    return Promise.race([asked, new Promise((resolve) => setTimeout(resolve, ABOUT_MS))]);
  }

  async listRest() {
    try {
      for (let offset = this.page; ; offset += this.page) {
        const rows = await this.service.instances(this.study, { limit: this.page, offset }, this.ended.signal);
        if (this.ended.signal.aborted) return;
        this.revision += 1;
        this.list(rows);
        if (rows.length < this.page) this.listing = "complete";
        this.emit();
        this.say();
        this.pump();
        if (this.listing === "complete") return;
      }
    } catch (error) {
      if (this.ended.signal.aborted) return;
      this.troubled(error, this.text.list); // the listing stays "partial": never a part of the study for all of it
    }
  }

  // ---- the list ---------------------------------------------------------------------------------------------------------

  // A segmentation of a study with slides is taken to be of a slide.
  isLeftOut(modality) {
    return SLIDES.has(modality) || (this.hasSlides && modality === "SEG");
  }

  list(rows) {
    const { limits } = this;
    for (const row of rows) {
      const [sop, series, modality] = [textOf(row, "00080018"), textOf(row, "0020000E"), textOf(row, "00080060")];
      if (!sop || !series || this.objects.has(sop)) continue;
      if (this.isLeftOut(modality)) {
        this.slides += 1;
        continue;
      }
      const isDerived = DERIVED.has(modality);
      const bytes = (this.info && this.info.objectBytes.get(series)) || guessedBytes(row);
      const isLarge = isDerived ? bytes > limits.derived || this.derivedBytes + bytes > limits.derivedAll : bytes > limits.image;
      if (this.held.has(series) || (isLarge && series !== this.asked && !this.bySeries.has(series))) {
        this.hold(series, modality, row, bytes);
        continue;
      }
      if (isDerived) {
        this.derivedBytes += bytes;
        this.own.add(sop);
      }
      this.add(row, sop, series, modality);
    }
    for (const objects of this.bySeries.values()) objects.sort((a, b) => a.order - b.order);
  }

  hasImages(series) {
    const modality = textOf(this.names.get(series), "00080060");
    return !!modality && !this.isLeftOut(modality) && !DERIVED.has(modality);
  }

  hold(series, modality, row, bytes) {
    const held = this.held.get(series) || { series, modality, name: textOf(this.names.get(series), "0008103E") || modality, bytes: 0, rows: [] };
    held.bytes += bytes;
    held.rows.push(row);
    this.held.set(series, held);
  }

  add(row, sop, series, modality) {
    const state = said({ sop, series, sopClass: textOf(row, "00080016") || "", frames: Number(valueOf(row, "00280008")) || undefined, header: "none", bytes: "none" });
    const number = valueOf(row, "00200013");
    const object = { state, series, modality, order: number === undefined ? Infinity : Number(number), revision: this.revision, header: null, blob: null };
    this.objects.set(sop, object);
    if (!this.bySeries.has(series)) {
      this.bySeries.set(series, []);
      this.headers.push(series);
    } else if (!this.headers.includes(series)) {
      this.headers.push(series); // its headers were fetched, or are being, before this one was listed
    }
    this.bySeries.get(series).push(object);
  }

  load(series) {
    const held = this.held.get(series);
    if (!held || this.ended.signal.aborted) return;
    this.held.delete(series);
    this.revision += 1;
    this.unblock();
    for (const row of held.rows) {
      const sop = textOf(row, "00080018");
      this.add(row, sop, series, held.modality);
      if (DERIVED.has(held.modality)) this.own.add(sop);
    }
    this.bySeries.get(series).sort((a, b) => a.order - b.order);
    this.emit();
    this.say();
    this.pump();
  }

  // ---- what the viewer asks ---------------------------------------------------------------------------------------------

  snapshot() {
    this.told = this.revision;
    return { revision: this.revision, listing: this.listing, summary: { ...this.summary }, instances: [...this.objects.values()].map(({ state }) => ({ ...state })) };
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
      if (object && object.header) yield { sop, dicom: object.header };
    }
  }

  readable(sop) {
    const object = this.objects.get(sop);
    if (!object || !object.blob) throw coded("DV_DATA_PENDING", "not here yet");
    return { kind: "file", file: object.blob };
  }

  demand(items) {
    const wanted = new Set();
    let isTriedAgain = false;
    for (const { sop, series } of items) {
      const named = sop ? [this.objects.get(sop)] : this.bySeries.get(series) || [];
      for (const object of named) {
        if (!object) continue;
        const { state } = object;
        // Named although it failed, by a viewer that has been told so: the reader's "Try again". Its priority may be any: a series' picture is named
        // as one.
        if (state.bytes === "failed" && sop && object.revision <= this.told) {
          if (!isTriedAgain) this.revision += 1;
          isTriedAgain = true;
          this.unblock();
          this.own.add(sop);
          this.set(object, { bytes: "none", error: undefined });
        }
        if (object.state.bytes === "none") wanted.add(state.sop);
      }
    }
    this.wanted = [...wanted];
    for (const [key, request] of this.running) if (this.objects.has(key) && !wanted.has(key) && !this.own.has(key)) request.abort();
    if (isTriedAgain) this.emit();
    if (this.refused) this.refuseAll();
    this.pump();
  }

  close() {
    this.ended.abort(coded("LOCAL_SOURCE_CLOSED", "the study is closed"));
    this.listeners.clear();
    this.objects.clear();
    this.bySeries.clear();
    this.wanted = [];
    this.own.clear();
    this.headers = [];
  }

  // ---- fetching ---------------------------------------------------------------------------------------------------------

  pump() {
    while (!this.refused && !this.ended.signal.aborted && this.running.size < REQUESTS) {
      const isFree = (sop) => !this.running.has(sop);
      const next = this.wanted.find(isFree);
      const own = next || [...this.own].find(isFree);
      const headersRunning = [...this.running.keys()].filter((key) => key.startsWith("headers ")).length;
      const series = headersRunning < (next ? HEADER_REQUESTS : REQUESTS) ? this.nextHeaders() : null;
      if (series) this.fetchHeaders(series);
      else if (own) this.fetchObject(own);
      else return;
    }
  }

  // The series that is waited for first, then the one that the page was asked for. Null: none, but for those that are being fetched.
  nextHeaders() {
    const free = this.headers.filter((uid) => !this.running.has(`headers ${uid}`));
    if (!free.length) return null;
    const first = this.wanted.map((sop) => this.objects.get(sop).series).find((uid) => free.includes(uid));
    const next = first || (free.includes(this.asked) ? this.asked : free[0]);
    this.headers = this.headers.filter((uid) => uid !== next);
    return next;
  }

  // Runs one request; `took` with its answer, `failed` with its error, neither once it is no longer wanted.
  async run(key, ask, took, failed) {
    const request = new AbortController();
    this.running.set(key, request);
    const isOver = () => request.signal.aborted || this.ended.signal.aborted;
    let answer;
    let error = null;
    try {
      answer = await ask(AbortSignal.any([request.signal, this.ended.signal]));
    } catch (thrown) {
      error = thrown;
    }
    this.running.delete(key);
    if (this.ended.signal.aborted) return;
    if (!isOver()) {
      this.revision += 1;
      if (error) failed(error);
      else took(answer);
      this.emit();
    }
    this.pump();
  }

  fetchHeaders(series) {
    this.run(`headers ${series}`, (signal) => this.service.metadata(this.study, series, signal), (rows) => {
      for (const row of rows) {
        const object = this.objects.get(textOf(row, "00080018"));
        if (!object || object.header) continue;
        object.header = headerOf(row);
        this.set(object, { header: "ready", transferSyntax: textOf(row, TRANSFER_SYNTAX) });
      }
    }, (error) => {
      if (error.kind === "refused") {
        this.headers.unshift(series);
        this.refuse(error);
        return;
      }
      // The viewer reads the header from the file then: one file says what the series is, and the others come when it is shown.
      const [first] = this.bySeries.get(series);
      if (first.state.bytes === "none") this.own.add(first.state.sop);
    });
  }

  fetchObject(sop) {
    const object = this.objects.get(sop);
    this.run(sop, (signal) => this.service.object(this.study, object.series, sop, signal), (blob) => {
      this.done(sop);
      object.blob = blob;
      this.set(object, { bytes: "complete", size: blob.size, content: `s${blob.size}` });
    }, (error) => {
      if (error.kind === "refused") return this.refuse(error);
      this.done(sop);
      this.fail(object, error);
    });
  }

  done(sop) {
    this.own.delete(sop);
    this.wanted = this.wanted.filter((other) => other !== sop);
  }

  // ---- what goes wrong --------------------------------------------------------------------------------------------------

  errorOf(error, code = "DV_STORAGE_FAILED") {
    const { text } = this;
    const what = { missing: text.missing, refused: text.refused }[error.kind] || text.failed;
    return coded(code, `${code === "DV_STUDY_NOT_FOUND" ? text.notFound : what} (${error.message})`, error);
  }

  fail(object, error) {
    const { code, message } = this.errorOf(error);
    this.set(object, { bytes: "failed", error: { code, message, retrying: false } });
  }

  // The service takes no more: what is waited for has failed, and so does what is asked for from now on.
  refuse(error) {
    this.refused = error;
    for (const [key, request] of this.running) {
      if (key.startsWith("headers ")) this.headers.push(key.slice("headers ".length));
      request.abort();
    }
    // A series without headers is nothing on the screen: one of its files fails for all, so that it can be tried again.
    for (const series of this.headers) this.own.add(this.bySeries.get(series)[0].state.sop);
    this.refuseAll();
    this.troubled(error);
  }

  refuseAll() {
    const all = [...new Set([...this.wanted, ...this.own])].map((sop) => this.objects.get(sop)).filter((o) => o.state.bytes === "none");
    if (all.length) this.revision += 1;
    for (const object of all) {
      this.fail(object, this.refused);
      object.isRefused = true;
    }
    this.wanted = [];
    this.own.clear();
    if (all.length) this.emit();
  }

  // In the revision that is being made. What the service refused was no fault of the objects: all of it is to come again, not only what was tried.
  unblock() {
    this.refused = null;
    for (const object of this.objects.values()) {
      if (!object.isRefused) continue;
      object.isRefused = false;
      this.set(object, { bytes: "none", error: undefined });
      if (DERIVED.has(object.modality)) this.own.add(object.state.sop);
    }
    this.problem = null;
    this.say();
  }

  troubled(error, message = this.errorOf(error).message) {
    this.problem = message;
    this.say();
  }

  // ---- telling ----------------------------------------------------------------------------------------------------------

  // In the revision that is being made.
  set(object, change) {
    object.state = said({ ...object.state, ...change });
    object.revision = this.revision;
  }

  emit() {
    const { revision } = this;
    for (const listener of [...this.listeners]) listener({ type: "changed", revision });
  }

  say() {
    const held = [...this.held.values()].map(({ series, name, modality, bytes, rows }) => ({ series, name, modality, bytes, objects: rows.length }));
    this.onState({ about: this.info, held, slides: this.slides, problem: this.problem });
  }
}
