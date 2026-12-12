/**
 * StudySource (#1511, docs/local-viewer.md section 1 "The source seam") - the one object the viewer reads a study
 * through. Every caller in the browser viewer (StudyStore, ViewportGrid and its ViewportControllers, MprController,
 * PaneFusion, the histogram panel, PaneRegistration, SurfaceManager) holds a source, never a transport. viewer-main.js's
 * startViewer(source) takes it once and injects it into each constructor as `source`; modules reach it as `this.source` /
 * `controller.source` / `grid.source`.
 *
 * Kinds: a source is made by a factory registered for its kind. "wasm" is built in (SBStudySource.wasm,
 * js/viewer/local/wasm-source.js: local files). A host registers its own, e.g. SafeBridge's remote source from its repo:
 *   SBStudySource.register(kind, factory)   factory(opts) -> a StudySource; a later register of the same kind replaces it
 *   SBStudySource.create(kind, opts)        -> factory(opts); throws for a kind nobody registered
 *   SBStudySource.kinds()                   -> the registered kinds
 *
 * Interface (what callers use; every source implements it):
 *   wsRequest(action, payload, opts) -> Promise (`.requestId` on it is kept)
 *   on(event, fn)                    "status" | "ready" | "ping" | "session-ended"
 *   onRequestComplete(fn)            every finished request: { action, payload, ms, bytes, ok, response, errorCode }
 *   cancel(requestIds)               ids from a wsRequest promise's requestId
 *   hasPendingInteractive()          a pane's own render still waiting (#863)
 *   isInteractiveRequest(action, payload), and the same as a static on the class (StudyStore reads
 *                                    source.constructor.isInteractiveRequest)
 *   connect(opts), teardownForUnload(), watchActivity(win), unwatchActivity(win), getAveragePingLatencyMs()
 *   wsReady, requestCount, lastRequestId, stackSlabBytes, stackSlabMinBytes, bytesReceived, pingLatencySamplesMs
 *                                    (read-only, live)
 *   kind                             "wasm" (local files; capabilities metadata, render, imageTexture, imageStackTexture,
 *                                    mprVolumeTexture, pdf, histogram, textureFirst; also ready, selectPatient, studies(),
 *                                    priors(), close()), or a registered kind such as "remote"
 *   capabilities / can(capability)   the frozen list of what the source can do; can() of an unknown one is false
 *
 * Capabilities (SB_SOURCE_CAPABILITIES): metadata, render, imageTexture, imageStackTexture, mprVolumeTexture,
 * mprReformat, pdf, histogram, movie, register, warm, and `server` (an API-backed feature of a host). A remote source has
 * the remote ones; the viewer keeps their capability-gated paths (lossy render first, studies.mprReformat, Save Movie),
 * so a host's remote source plugs straight in. `warm`: no viewer consumer — a host that sets it brings its own warmer. Callers check a capability at a feature's entry point (hide the UI
 * or skip the call), never scattered through its code.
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

// Never a remote source's (see above): a remote source keeps the lossy-first strategy.
const SB_LOCAL_ONLY_CAPABILITIES = Object.freeze(["textureFirst"]);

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

// kind -> factory(opts). "wasm" is built in; a host registers its own (SafeBridge: "remote").
const sbSourceFactories = new Map([["wasm", createWasmStudySource]]);

function registerStudySource(kind, factory) {
  if (typeof kind !== "string" || !kind.trim()) throw new Error("SBStudySource.register needs a kind (a non-empty string)");
  if (typeof factory !== "function") throw new Error(`SBStudySource.register("${kind}") needs a factory function`);
  sbSourceFactories.set(kind, factory);
}

function createStudySource(kind, opts) {
  const factory = sbSourceFactories.get(kind);
  if (!factory) throw new Error(`no StudySource registered for "${kind}"`);
  return factory(opts);
}

const SBStudySource = Object.freeze({
  CAPABILITIES: SB_SOURCE_CAPABILITIES,
  LOCAL_ONLY_CAPABILITIES: SB_LOCAL_ONLY_CAPABILITIES,
  register: registerStudySource,
  create: createStudySource,
  kinds: () => [...sbSourceFactories.keys()],
  wasm: (opts) => createStudySource("wasm", opts),
  can: sbSourceCan,
});

if (typeof window !== "undefined") window.SBStudySource = SBStudySource;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { SBStudySource, SB_SOURCE_CAPABILITIES, SB_LOCAL_ONLY_CAPABILITIES, sbSourceCan };
}
