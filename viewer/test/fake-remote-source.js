"use strict";
// A StudySource that stands in for a host's remote one (SafeBridge's RemoteStudySource, which it registers with
// SBStudySource.register("remote", factory) from its own repo). It has a remote source's capabilities and never
// `textureFirst`, so the viewer takes the capability-gated remote paths with it. test/seam.test.js drives two of them:
// lossy-first (a pane asks studies.render before studies.imageTexture) and MPR painted by studies.mprReformat (with
// mprVolumeTexture left out). `movie` is answered here but no test drives Save Movie. `warm` is a host-provided capability
// with no viewer-side consumer (the host brings its own warmer); it is answered here only to fill out the capability list.
//
// It answers from a WasmStudySource underneath (`inner`, the local files): every action the inner source has is passed
// through; studies.mprReformat (which a WasmSource has not) is answered with a render of the series' middle image, and
// studies.movie / studies.warm with an empty answer. An action outside its capabilities is refused (code
// REMOTE_UNSUPPORTED_ACTION). Every action asked is recorded in `asked` ({action, payload}), in order.
//
//   new FakeRemoteSource(inner, { without?: string[] })   without: capabilities to leave out (e.g. "mprVolumeTexture")
//   createFakeRemoteSource({ inner, without })            the same, shaped as an SBStudySource factory

const REMOTE_CAPABILITIES = Object.freeze([
  "metadata",
  "render",
  "imageTexture",
  "imageStackTexture",
  "mprVolumeTexture",
  "mprReformat",
  "movie",
  "warm",
]);

const INTERACTIVE_ACTIONS = Object.freeze(["studies.render", "studies.pdf", "studies.histogram", "studies.mprReformat"]);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

class FakeRemoteSource {
  static isInteractiveRequest(action, payload) {
    if (!INTERACTIVE_ACTIONS.includes(action)) return false;
    const priority = payload && typeof payload === "object" ? payload.priority : undefined;
    return priority == null || priority === "interactive";
  }

  constructor(inner, { without = [] } = {}) {
    if (!inner || typeof inner.wsRequest !== "function") throw new Error("FakeRemoteSource needs a source underneath");
    this.inner = inner;
    this.kind = "remote";
    this.capabilities = Object.freeze(REMOTE_CAPABILITIES.filter((c) => !without.includes(c)));
    this.asked = [];
  }

  can(capability) {
    return this.capabilities.includes(capability);
  }

  isInteractiveRequest(action, payload) {
    return FakeRemoteSource.isInteractiveRequest(action, payload);
  }

  // The actions asked, without the transport's own (studies.cancel).
  actions() {
    return this.asked.map((a) => a.action).filter((a) => a !== "studies.cancel");
  }

  wsRequest(action, payload = {}, opts) {
    this.asked.push({ action, payload });
    if (action === "studies.cancel") return this.inner.wsRequest(action, payload, opts);
    const capability = String(action).replace(/^studies\./, "");
    if (!this.can(capability)) {
      return Promise.reject(coded("REMOTE_UNSUPPORTED_ACTION", `${action} is not offered by this source`));
    }
    if (action === "studies.mprReformat") return this._reformat(payload);
    if (action === "studies.movie" || action === "studies.warm") return Promise.resolve({});
    return this.inner.wsRequest(action, payload, opts);
  }

  // A stand-in plane: the series' middle image rendered by the source underneath.
  async _reformat(payload) {
    const { metadata } = await this.inner.wsRequest("studies.metadata", { studyInstanceUID: payload.studyInstanceUID });
    const series = (metadata.series || []).find((s) => s.SeriesInstanceUID === payload.seriesInstanceUID);
    if (!series || !series.instances || !series.instances.length) throw coded("VOLUME_UNSUPPORTED", "no such series");
    const middle = series.instances[Math.floor(series.instances.length / 2)];
    const rendered = await this.inner.wsRequest("studies.render", {
      studyInstanceUID: payload.studyInstanceUID,
      seriesInstanceUID: payload.seriesInstanceUID,
      sopInstanceUID: middle.SOPInstanceUID,
      viewportWidth: payload.outputWidth,
      viewportHeight: payload.outputHeight,
    });
    return { ...rendered, volumeBuilt: false };
  }

  on(event, fn) {
    return this.inner.on(event, fn);
  }

  onRequestComplete(fn) {
    return this.inner.onRequestComplete(fn);
  }

  cancel(requestIds) {
    return this.inner.cancel(requestIds);
  }

  hasPendingInteractive() {
    return this.inner.hasPendingInteractive();
  }

  connect(options) {
    return this.inner.connect(options);
  }

  teardownForUnload() {}

  watchActivity() {}

  unwatchActivity() {}

  getAveragePingLatencyMs() {
    return null;
  }

  get wsReady() {
    return true;
  }

  get requestCount() {
    return this.asked.length;
  }

  get lastRequestId() {
    return this.inner.lastRequestId;
  }

  get stackSlabBytes() {
    return this.inner.stackSlabBytes;
  }

  get stackSlabMinBytes() {
    return this.inner.stackSlabMinBytes;
  }

  get bytesReceived() {
    return this.inner.bytesReceived;
  }

  get pingLatencySamplesMs() {
    return [];
  }
}

function createFakeRemoteSource(opts = {}) {
  return new FakeRemoteSource(opts.inner, opts);
}

module.exports = { FakeRemoteSource, createFakeRemoteSource, REMOTE_CAPABILITIES };
