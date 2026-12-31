/**
 * StudySource - the one
 * object the viewer reads a study through. Every caller in the browser viewer (StudyStore, ViewportGrid and its
 * ViewportControllers, MprController, PaneFusion, the histogram panel, PaneRegistration, SurfaceManager) holds a source,
 * never a transport. viewer-main.js's
 * startViewer(source) takes it once and injects it into each constructor as `source`; modules reach it as `this.source` /
 * `controller.source` / `grid.source`.
 *
 * Kinds: a source is made by a factory registered for its kind. "wasm" is built in (DVStudySource.wasm,
 * src/core/decode/wasm-source.js: local files), and so is "storage" (src/core/storage/storage-source.js: a host's
 * StudyStorage, what mount's `storage` option opens). A host registers its own, e.g. a remote source from its own repo, and
 * opens it with DcmnormViewer.start({ source: { kind, options } }) (src/start.js):
 *   DVStudySource.register(kind, factory)   factory(opts) -> a StudySource; a later register of the same kind replaces it
 *   DVStudySource.create(kind, opts)        -> factory(opts); throws for a kind nobody registered
 *   DVStudySource.kinds                   -> the registered kinds
 *
 * Interface (what callers use; every source implements it):
 *   wsRequest(action, payload, opts) -> Promise (`.requestId` on it is kept)
 *   on(event, fn)                    "status" | "ready" | "ping" | "session-ended"
 *   onRequestComplete(fn)            every finished request: { action, payload, ms, bytes, ok, response, errorCode }
 *   cancel(requestIds)               ids from a wsRequest promise's requestId
 *   hasPendingInteractive          a pane's own render still waiting
 *   isInteractiveRequest(action, payload), and the same as a static on the class (StudyStore reads
 *                                    source.constructor.isInteractiveRequest)
 *   connect(opts), teardownForUnload, watchActivity(win), unwatchActivity(win), getAveragePingLatencyMs
 *   wsReady, requestCount, lastRequestId, stackSlabBytes, stackSlabMinBytes, bytesReceived, pingLatencySamplesMs
 *                                    (read-only, live)
 *   studyState(studyUid), instanceState(studyUid, sopUid), contentVersion(studyUid, seriesUid, sopUid?), arrived(studyUid,
 *   sopUid, frameIndex?), demand(items), tryAgain(studyUid, seriesUid?), related(studyUid), on("studychanged" |
 *   "revoked", fn)
 *                                    optional, together (the storage source has them): a study that is still arriving
 *                                    (src/viewer/study-arrival.js). instanceState: {state, error?,
 *                                    headed, local?}; headed false: what its metadata says isn't its current header;
 *                                    local: the viewer saved it, and the storage doesn't list it (yet)
 *   seriesHeaded(studyUid)           optional (the storage source has it): {listing, headed, waiting} (Sets of series UIDs) or
 *                                    null; whether every series of a study that is still arriving is known by its header
 *                                    (HangingController's seriesKnown, viewer-main.js). Without it they all are
 *   contentOf(studyUid, sopUid)      optional (the storage source has it): what the host says of the instance's content, "" for
 *                                    nothing; a saved measurement keeps it with its mean (measurement-save.js)
 *   seriesContent(studyUid, seriesUid)  optional (the storage source has it): Map(sop -> what the host says of its content);
 *                                    a kept registration whose images were replaced or removed since says so
 *                                    (registration-controller.js)
 *   kind                             "storage" (docs/viewer-host-contract.md section 2), "wasm" (local files; capabilities metadata, render, imageTexture, imageStackTexture,
 *                                    mprVolumeTexture, pdf, histogram, textureFirst, addObjects, wsi, register; also ready,
 *                                    selectPatient, studies, priors, close), or a registered kind such as "remote"
 *   addObjects(objects)              optional, gated on can("addObjects") (the WasmSource has it): StoredObjects (src/core/
 *                                    objects) just saved join the open study -> Promise<{added, skipped, failed}>: added [sop]; skipped [{sopInstanceUid,
 *                                    reason: "present" | "other_study" | "duplicate"}] (a SOP already there, or an object of another patient or
 *                                    study); failed [{sopInstanceUid, reason}] (could not be indexed: broken or not DICOM). The caller then asks the
 *                                    StudyStore to reloadStudyMetadata(studyUid).
 *   dropObjects(studyUid, sops)      optional (both have it): objects of addObjects that the reader gave up leave the study, but for those
 *                                    that the storage has, or that were opened. A source without studyState: the caller then asks the
 *                                    StudyStore to reloadStudyMetadata(studyUid)
 *   isVideo(studyUid, sopUid), videoStatus(studyUid, sopUid)
 *                                    optional (the WasmSource has them, with studies.videoInfo): a video that the source decodes itself, and
 *                                    what its stream says (docs/viewer.md "Video")
 *   frameDamage(studyUid, sopUid)    optional (the WasmSource has it): frames of a multiframe image shown black -> {damagedFrames
 *                                    (their bytes, for the session), unshownFrames (another reason, tried again later)}, each
 *                                    [{frameIndex, reason}], or null (docs/viewer.md "Cine")
 *   frameWarnings(studyUid, sopUid)  optional (the WasmSource has it): frames that are shown although something is wrong with
 *                                    them, of those decoded so far -> [{frameIndex, warning}] or null. "image_data_missing"
 *                                    puts "Image data missing" on their pictures (docs/viewer.md)
 *   seriesValues(studyUid, seriesUid)  optional (the WasmSource has it): of a series whose images hold two values in all, as far as
 *                                    they were decoded -> {low, high, seen, marked: [{sop, frameIndex, pixels}]}, else null; "seriesvalues"
 *                                    ({studyUid, seriesUid}) tells of a change (docs/viewer.md "Two values")
 *   seriesExpected(studyUid)         optional (the storage source has it): {series UID: how many objects it will have} of a study,
 *                                    as far as that is known (a series may be missing), or null
 *   samePatient(openStudyUid, studyUid)
 *                                    optional -> boolean, at once: the source knows which studies are one patient's
 *                                    (the host named them). true: that study may be shown beside the open one, whatever
 *                                    their headers say, and where it is shown its own ID, name and birth date are too if
 *                                    they differ. Anything else: it is refused. Asked again whenever a study is to be
 *                                    shown, and while it is. Without it the headers are compared (hanging-protocol.js
 *                                    studyRefusal)
 *   headed(studyUid)                 optional, with samePatient -> boolean: whether a header of that study is here. Until it
 *                                    is, nothing says that the study lacks a detail of the patient. Without it all have one
 *   capabilities / can(capability)   the frozen list of what the source can do; can of an unknown one is false
 *
 * Capabilities (DV_SOURCE_CAPABILITIES): metadata, render, imageTexture, imageStackTexture, mprVolumeTexture,
 * mprVolumeSlices, mprReformat, pdf, histogram, movie, register, warm, wsi, segmentations, and `server` (an API-backed feature of a host). A remote source has
 * the remote ones; the viewer keeps their capability-gated paths (lossy render first, studies.mprReformat, Save Movie),
 * so a host's remote source plugs straight in. `warm`: no viewer consumer — a host that sets it brings its own warmer. Callers check a capability at a feature's entry point (hide the UI
 * or skip the call), never scattered through its code.
 * `mprVolumeSlices`: studies.mprVolumeTexture (and studies.mprReformat, where the source has it) takes `slices`:
 * [{ sopInstanceUID, frame? (from 0; an image of several frames) }], and makes the volume of these images of the series alone:
 * those of the time point that is shown, of a series that took its slices again and again (time-points.js). Without the
 * capability it isn't sent, and MPR and 3D show the first time point and say so.
 * `movie`: a remote source with it answers studies.movie { studyInstanceUID, seriesInstanceUID, sopInstanceUID, viewportWidth,
 * viewportHeight, fps, windowCenter?, windowWidth? } -> { dataBytes } (an MP4). Without it the viewer draws
 * the frames and encodes them with dcmnorm-wasm (movie-save.js), as for local files.
 * `register`: one series registered to another of the same patient (registration-controller.js, its only caller):
 *   studies.register { studyInstanceUID, fixed, moving: { studyInstanceUID, seriesInstanceUID }, mode: "estimate" | "rigid",
 *                      initialMatrix?, sameSide?, midline?, priority? }
 *       -> { matrix, ... }: 16 numbers, row-major, moving -> fixed patient mm. "estimate" adds { type: "rigid" |
 *          "translation", confidence (from 0.3 up it is used as it is, so a source confirms an estimate by a rigid
 *          registration and keeps a bare one below: the panes then say "Not aligned"), qualityNote (why), engine, profiles,
 *          qualityLabel, consistent }, "rigid" { quality, qualityLabel: "good" | "fair" | "poor", qualityNote, sideNote
 *          (why nothing says that both are of one side, also when qualityNote says something else: the preview's line shows it;
 *          null when that is settled), metric, normalizedMetric, engine, consistent }. Both may add { sharedMm, checkedPart: { from, to } }: how many mm of the
 *          same anatomy the two series show, and where, a box in the fixed series' patient mm; the line in the pane says when
 *          it shows another part. sameSide: the headers of both state the same side of the body. midline: they name a part in
 *          the midline (a head, a spine). Without either, a source refuses a result that it can't tell from one to the other
 *          side, as a left knee to a right one: an MR always, and a CT that isn't in HU (code REGISTRATION_SIDE_UNKNOWN). Two that state different sides
 *          aren't asked about, nor are, by themselves, two studies that aren't provably of one patient.
 *          Rejects with code REGISTRATION_NO_OVERLAP, REGISTRATION_TOO_FEW_SLICES, REGISTRATION_SIDE_UNKNOWN, SINGLE_IMAGE or another.
 *          The controller cancels one that it no longer wants (cancel([promise.requestId])), and calls the optional
 *          releaseRegistration() when the last pair it asked about has left the screen (the local source's worker ends).
 * `segmentations`: SEG and label map objects drawn on their images (segmentation-store.js), RT Structure Sets, slide annotations and surfaces:
 *   studies.segmentation { studyInstanceUID, seriesInstanceUID, sopInstanceUID }
 *       -> what dcmnorm says of the object (readSegmentation in any of its bindings, `dcmnorm --seg-info`), from its header
 *   studies.segmentationFrames { ..., frames: [index from 0...] }
 *       -> { frames: [{ index, crop: { x, y, w, h, data } | null }] }: the part of each frame that isn't 0 (null: none is), a value a
 *          pixel, Uint8Array, or Uint16Array of a label map of 16 bits
 *   studies.structureSet { the same } -> { description, points, offsets }: what dcmnorm's readStructureSet gives
 *   studies.annotations { the same } -> { description, points, offsets }: what dcmnorm's readAnnotations gives
 *   studies.surfaces { the same } -> { description, points, triangles }: what dcmnorm's readSurfaceSegmentation gives
 *   studies.shape { name, args } -> what dcmnorm-wasm's removeIslands, fillHoles, smoothMask and interpolateSlices give for `args`, and
 *          fillContours (src/core/decode/shape-ops.js):
 *          masks as one byte a pixel, row by row, slice by slice, with their size [columns, rows, slices] (segmentation-work.js)
 * `parametricMaps`: Parametric Map objects drawn on their images (parametric-map-store.js):
 *   studies.parametricMap { studyInstanceUID, seriesInstanceUID, sopInstanceUID }
 *       -> what dcmnorm says of the object (readParametricMap in any of its bindings, `dcmnorm --pm-info`), from its header
 *   studies.parametricMapFrames { ..., map: number in `maps`, frames: [index from 0...], shrink }
 *       -> { frames: [{ index, values, width, height }] }: Float32Array in the map's unit, NaN where there is no value; shrink k: the mean of
 *          each 2^k x 2^k pixels in place of them
 * `palettes`: the colours of a Pseudo-Color or Blending presentation state (colour-state.js):
 *   studies.palette { studyInstanceUID, seriesInstanceUID, sopInstanceUID }
 *       -> { rgba }: its Palette Color Lookup Table spread over 256 entries (Uint8Array of 256 x 4), or null. A state that this viewer
 *          saved names one of the viewer's own colour maps and needs none.
 * `overlays`: the overlay planes of an image (groups 6000 to 601E) apart from its picture (overlay-planes.js):
 *   studies.overlays { studyInstanceUID, seriesInstanceUID, sopInstanceUID, frames: [index from 0...] }
 *       -> { frames, planes: [{ group, rows, columns, type, label, origin: [row, column] from 1, isEmbedded, frames: [Uint8Array | null...] }] }:
 *          what dcmnorm-wasm's readOverlays gives, with a bit a pixel for each frame asked for, null where the plane has nothing.
 *          The source then takes `showOverlays: false` in studies.render, too. Without the capability an image with a plane is drawn by
 *          studies.render with one plane in it (`overlayIndex`), and never as a texture.
 * `wsi`: the slide viewport's two actions (the slide viewport and tile layer read them only when can("wsi")):
 *   studies.wsiLayout { studyInstanceUID, seriesInstanceUID }
 *       -> { layout, sopByInputIndex }: layout is dcmnorm-wasm's describeWsiLayout (levels with their tile layouts, LABEL/OVERVIEW
 *          extras, skipped instances, optical paths; the shape of test/wsi_layout/expected.json) over the series' instances;
 *          sopByInputIndex[i] is the SOP instance UID of the layout's inputIndex i. Priority "interactive". Cached per series.
 *   studies.wsiTile { studyInstanceUID, sopInstanceUID, frameIndex, priority? }
 *       -> { sopInstanceUID, frameIndex, texture, dataBytes }: that one frame as a texture (the TextureMeta shape of
 *          studies.imageTexture), colour-managed with the selected optical path's ICC profile exactly once. Default priority
 *          "texture"; the caller cancels it with cancel([promise.requestId]) and keeps the tile in its own cache (the source
 *          keeps none). A remote source that can serve one frame of a stored instance by index can implement both: the
 *          layout from the instances' headers, the tile as the frame's decoded texture.
 * DV_LOCAL_ONLY_CAPABILITIES are what a remote source never has: `textureFirst` (the WasmSource: the files are
 * here, so a pane draws the stored image from its texture first and only - no lossy render, no lossy prefetch;
 * study-store.js studySourceDrawsStoredImage, which is false for a source without can).
 *
 * Plain global (classic script) like the other viewer modules; module.exports under node for tests.
 */
(function (DV) {

const DV_SOURCE_CAPABILITIES = Object.freeze([
  "metadata",
  "render",
  "imageTexture",
  "imageStackTexture",
  "mprVolumeTexture",
  "mprVolumeSlices",
  "mprReformat",
  "pdf",
  "histogram",
  "movie",
  "register",
  "warm",
  "wsi",
  "segmentations",
  "parametricMaps",
  "palettes",
  "overlays",
  "server",
]);

// Never a remote source's (see above): a remote source keeps the lossy-first strategy.
const DV_LOCAL_ONLY_CAPABILITIES = Object.freeze(["textureFirst"]);

// Whether `source` can do `capability`. Anything without can() (a test's fake socket) can do everything, as before.
function dvSourceCan(source, capability) {
  return !source || typeof source.can !== "function" || source.can(capability);
}

// DVStudySource.wasm(opts): a WasmSource over local files, from src/core/decode/wasm-source.js. That file is an ES
// module (its decode workers are module workers), loaded as a module script before this is called; it registers
// globalThis.DVWasmStudySource. opts: {provider: a StudyFileProvider (src/core/providers/)} or {files: File[] |
// FileSystemDirectoryHandle | one .zip/.tgz File}, workers?, ....
function createWasmStudySource(opts) {
  const impl = typeof globalThis !== "undefined" ? globalThis.DVWasmStudySource : undefined;
  if (!impl || typeof impl.createWasmSource !== "function") {
    throw new Error("DVStudySource.wasm needs src/core/decode/wasm-source.js (a module script) loaded first");
  }
  return impl.createWasmSource(opts);
}

// A source over a host's StudyStorage: opts.storage, opts.studyUid (src/core/storage/storage-source.js, loaded the same way).
function createStorageStudySource(opts) {
  const impl = globalThis.DVStorageStudySource;
  if (!impl) throw new Error("a storage needs src/core/storage/storage-source.js (a module script) loaded first");
  return impl.createStorageSource(opts);
}

// kind -> factory(opts). "wasm" and "storage" are built in; a host registers its own (e.g. "remote").
const dvSourceFactories = new Map([["wasm", createWasmStudySource], ["storage", createStorageStudySource]]);

function registerStudySource(kind, factory) {
  if (typeof kind !== "string" || !kind.trim()) throw new Error("DVStudySource.register needs a kind (a non-empty string)");
  if (typeof factory !== "function") throw new Error(`DVStudySource.register("${kind}") needs a factory function`);
  dvSourceFactories.set(kind, factory);
}

function createStudySource(kind, opts) {
  const factory = dvSourceFactories.get(kind);
  if (!factory) throw new Error(`no StudySource registered for "${kind}"`);
  return factory(opts);
}

const DVStudySource = Object.freeze({
  CAPABILITIES: DV_SOURCE_CAPABILITIES,
  LOCAL_ONLY_CAPABILITIES: DV_LOCAL_ONLY_CAPABILITIES,
  register: registerStudySource,
  create: createStudySource,
  kinds: () => [...dvSourceFactories.keys()],
  wasm: (opts) => createStudySource("wasm", opts),
  can: dvSourceCan,
});

if (typeof window !== "undefined") window.DVStudySource = DVStudySource;

if (typeof module !== "undefined" && module.exports) {
  module.exports = { DVStudySource, DV_SOURCE_CAPABILITIES, DV_LOCAL_ONLY_CAPABILITIES, dvSourceCan };
}

// What other files use.
Object.assign(DV, { dvSourceCan });
})((globalThis.DV = globalThis.DV || {}));
