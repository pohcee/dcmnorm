/**
 * StudySource (#1511, docs/local-viewer.md section 1 "The source seam") - the one object the viewer reads a study
 * through. Every render-server caller in the browser viewer (StudyStore, ViewportGrid and its ViewportControllers,
 * MprController, PaneFusion, the histogram panel, PaneRegistration, SurfaceManager, ViewerMetrics, the viewer-page
 * study warmer) holds a source, never the RenderSocket itself. portal/viewer.html builds it once
 * (`studySource = SBStudySource.remote(renderSocket)`) and injects it into each constructor as `source`; modules
 * reach it as `this.source` / `controller.source` / `grid.source`.
 *
 * Interface (what callers use; a future WasmSource implements the same):
 *   wsRequest(action, payload, opts) -> Promise (the transport's own promise: `.requestId` on it is kept)
 *   on(event, fn)                    "status" | "ready" | "ping" | "session-ended" (render-socket.js)
 *   onRequestComplete(fn)            every finished request: { action, payload, ms, bytes, ok, response, errorCode }
 *   cancel(requestIds)               ids from a wsRequest promise's requestId
 *   hasPendingInteractive()          a pane's own render still waiting (#863)
 *   isInteractiveRequest(action, payload), and the same as a static on the class (StudyStore reads
 *                                    source.constructor.isInteractiveRequest)
 *   connect(opts), teardownForUnload(), watchActivity(win), unwatchActivity(win), getAveragePingLatencyMs()
 *   wsReady, requestCount, lastRequestId, stackSlabBytes, stackSlabMinBytes, bytesReceived, pingLatencySamplesMs
 *                                    (read-only, live)
 *   kind                             "remote" ("wasm" for SBStudySource.wasm, js/viewer/local/wasm-source.js: local files,
 *                                    capabilities metadata, render, imageTexture, imageStackTexture, mprVolumeTexture,
 *                                    pdf, histogram; also ready, selectPatient, studies(), priors(), close())
 *   capabilities / can(capability)   the frozen list of what the source can do; can() of an unknown one is false
 *   transport                        remote only: the RenderSocket, for transport-level code (the warmer's connect)
 *
 * Capabilities (SB_SOURCE_CAPABILITIES): metadata, render, imageTexture, imageStackTexture, mprVolumeTexture,
 * mprReformat, pdf, histogram, movie, register, warm, and `server` (every API-backed feature: reporting, notes, the
 * working set, registrations, protocols, metrics, reading bar). A remote source has all of them. Callers check a
 * server-only feature at its entry point (hide the UI or skip the call), never scattered through its code.
 * SB_LOCAL_ONLY_CAPABILITIES are what a remote source never has: `textureFirst` (#1535, the WasmSource: the files are
 * here, so a pane draws the stored image from its texture first and only - no lossy render, no lossy prefetch;
 * study-store.js studySourceDrawsStoredImage, which is false for a source without can()).
 *
 * Plain global (classic script) like the other viewer modules; module.exports under node for tests.
 */

const SB_SOURCE_CAPABILITIES = Object.freeze([
  "metadata",
  "render",
  "imageTexture",
  "imageStackTexture",
  "mprVolumeTexture",
  "mprReformat",
  "pdf",
  "histogram",
  "movie",
  "register",
  "warm",
  "server",
]);

// Never a remote source's (see above): the cloud viewer's lossy-first strategy stays as it is.
const SB_LOCAL_ONLY_CAPABILITIES = Object.freeze(["textureFirst"]);

class RemoteStudySource {
  // The transport's rule (RenderSocket.isInteractiveRequest), for callers that read it off the class.
  static isInteractiveRequest(action, payload) {
    // eslint-disable-next-line no-undef
    return typeof RenderSocket === "function" ? RenderSocket.isInteractiveRequest(action, payload) : false;
  }

  constructor(renderSocket) {
    if (!renderSocket || typeof renderSocket.wsRequest !== "function") throw new Error("SBStudySource.remote needs a RenderSocket");
    this.transport = renderSocket;
    this.kind = "remote";
    // A frozen list (a Set can't be frozen); can() is the check.
    this.capabilities = SB_SOURCE_CAPABILITIES;
  }

  can(capability) {
    return this.capabilities.includes(capability);
  }

  isInteractiveRequest(action, payload) {
    const rule = this.transport.constructor && this.transport.constructor.isInteractiveRequest;
    return typeof rule === "function" ? rule.call(this.transport.constructor, action, payload) : false;
  }

  wsRequest(action, payload, opts) {
    return this.transport.wsRequest(action, payload, opts);
  }

  on(event, fn) {
    return this.transport.on(event, fn);
  }

  onRequestComplete(fn) {
    return this.transport.onRequestComplete(fn);
  }

  cancel(requestIds) {
    return this.transport.cancel(requestIds);
  }

  hasPendingInteractive() {
    return typeof this.transport.hasPendingInteractive === "function" ? this.transport.hasPendingInteractive() : false;
  }

  connect(options) {
    return this.transport.connect(options);
  }

  teardownForUnload() {
    return this.transport.teardownForUnload();
  }

  watchActivity(win) {
    return this.transport.watchActivity(win);
  }

  unwatchActivity(win) {
    return this.transport.unwatchActivity(win);
  }

  getAveragePingLatencyMs() {
    return this.transport.getAveragePingLatencyMs();
  }

  get wsReady() {
    return this.transport.wsReady;
  }

  get requestCount() {
    return this.transport.requestCount;
  }

  get lastRequestId() {
    return this.transport.lastRequestId;
  }

  get stackSlabBytes() {
    return this.transport.stackSlabBytes;
  }

  get stackSlabMinBytes() {
    return this.transport.stackSlabMinBytes;
  }

  get bytesReceived() {
    return this.transport.bytesReceived;
  }

  get pingLatencySamplesMs() {
    return this.transport.pingLatencySamplesMs;
  }
}

// Whether `source` can do `capability`. Anything without can() (a test's fake socket) can do everything, as before.
function sbSourceCan(source, capability) {
  return !source || typeof source.can !== "function" || source.can(capability);
}

// SBStudySource.wasm(opts) (#1512): a WasmSource over local files, from js/viewer/local/wasm-source.js. That file is an ES
// module (its decode workers are module workers), loaded as a module script before this is called; it registers
// globalThis.SBWasmStudySource. opts: {files: File[] | FileSystemDirectoryHandle | one .zip/.tgz File, workers?, ...}.
function createWasmStudySource(opts) {
  const impl = typeof globalThis !== "undefined" ? globalThis.SBWasmStudySource : undefined;
  if (!impl || typeof impl.createWasmSource !== "function") {
    throw new Error("SBStudySource.wasm needs js/viewer/local/wasm-source.js (a module script) loaded first");
  }
  return impl.createWasmSource(opts);
}

const SBStudySource = Object.freeze({
  CAPABILITIES: SB_SOURCE_CAPABILITIES,
  LOCAL_ONLY_CAPABILITIES: SB_LOCAL_ONLY_CAPABILITIES,
  remote: (renderSocket) => new RemoteStudySource(renderSocket),
  wasm: createWasmStudySource,
  can: sbSourceCan,
  RemoteStudySource,
});

if (typeof window !== "undefined") window.SBStudySource = SBStudySource;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { SBStudySource, RemoteStudySource, SB_SOURCE_CAPABILITIES, SB_LOCAL_ONLY_CAPABILITIES, sbSourceCan };
}
