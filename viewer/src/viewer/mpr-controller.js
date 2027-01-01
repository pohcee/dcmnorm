/**
 * MprController - per-pane Multiplanar Reformation (MPR) state/interaction, composed into a
 * ViewportController (see its `mprController` field) rather than folded into that already-large
 * class. The volume itself is never built or held client-side - it's built and resampled
 * by the source (its `studies.mprReformat` action; dcmnorm's `dicom_io::volume` does it).
 * This class only tracks the current cut-plane basis (patient/LPS millimeters) and asks the source
 * to resample+encode it, exactly like the normal 2D path asks for a rendered frame - the response
 * is a normal JPEG/PNG, displayed on the SAME <img class="viewer-image"> element the 2D path
 * already uses (see ViewportController.setViewerImageSource), so no new image-rendering surface is
 * needed for the reformatted plane itself.
 *
 * Reuses study-store.js's `splitDicomMultiValue` and viewport-controller.js's
 * `vcOrientationLabelForVector` (plain global functions, not ES module exports - safe to
 * reference here since all three files are loaded as classic <script> tags and every actual call
 * happens well after all scripts have executed, not at file-load time).
 */
(function (DV) {
// The viewer's i18n.js; a test that runs this file by itself has none: English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n
  : typeof require === "function" ? require("./i18n.js") : { t: (s, p) => (p ? s.replace(/\{(\w+)\}/g, (a, k) => (k in p ? String(p[k]) : a)) : s) };

// ---- Pure vec3 helpers (patient/LPS millimeters throughout) ----

function mprDot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function mprCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function mprSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function mprAdd(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function mprScale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function mprNorm(a) { return Math.sqrt(mprDot(a, a)); }
function mprNormalize(a) {
  const n = mprNorm(a);
  return n < 1e-9 ? a : [a[0] / n, a[1] / n, a[2] / n];
}
function mprVectorsClose(a, b, tolerance) {
  return mprNorm(mprSub(a, b)) <= (tolerance == null ? 0.01 : tolerance);
}

// Rodrigues' rotation formula - rotates vector `v` by `degrees` about unit axis `axis`. Mirrors
// dcmnorm's own Rust `rotate_about_axis` (pohcee/dcmnorm src/dicom_io/volume.rs) so client
// and server rotation math agree.
function mprRotateAboutAxis(v, axis, degrees) {
  if (Math.abs(degrees) < 1e-9) return v;
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const term1 = mprScale(v, cos);
  const term2 = mprScale(mprCross(axis, v), sin);
  const term3 = mprScale(axis, mprDot(axis, v) * (1 - cos));
  return mprAdd(mprAdd(term1, term2), term3);
}

// Which canonical LPS axis a series' own acquisition/reconstruction plane is most closely
// aligned with, judged by its normal (nativeRowDir x nativeColDir). A typical axial CT/MR series
// - even gantry-tilted, which can skew this normal by up to a few tens of degrees - still has
// this normal dominated by its Z (Superior/Inferior) component, so this stays "axial" for those.
// It's "coronal"/"sagittal" instead for a series that was itself acquired or reconstructed along
// a different plane entirely (e.g. a bone-algorithm coronal reformat saved as its own series,
// like "BONE COR") - see mprCanonicalBasis for why that distinction matters.
function mprNativeAxisAlignment(nativeRowDir, nativeColDir) {
  const normal = mprNormalize(mprCross(nativeRowDir, nativeColDir));
  const absComponents = normal.map(Math.abs);
  const maxComponent = Math.max(...absComponents);
  if (absComponents[2] === maxComponent) return "axial";
  if (absComponents[1] === maxComponent) return "coronal";
  return "sagittal";
}

// Same LPS convention/canonical planes as dcmnorm's Rust `canonical_view_basis`, with one
// deliberate client-side refinement: "coronal"/"sagittal" are always the fixed patient-anatomy
// planes below, independent of acquisition angle, but "axial" only reuses the series' own
// acquisition basis when that basis is ITSELF already axial-like (per mprNativeAxisAlignment) -
// the common case, including gantry tilt, where reusing it preserves the tilt-corrected framing
// radiologists expect. For a series whose native orientation is actually coronal or sagittal
// (e.g. viewing MPR on an already-coronal "BONE COR" reconstruction), reusing that basis for
// "Axial" would just redisplay the series' own coronal/sagittal orientation under a misleading
// "Axial" label - so it falls back to the same fixed, true axial plane the CLI's Rust
// `canonical_view_basis` always uses instead.
function mprCanonicalBasis(view, nativeRowDir, nativeColDir) {
  if (view === "coronal") return { rowDir: [1, 0, 0], colDir: [0, 0, -1] };
  if (view === "sagittal") return { rowDir: [0, 1, 0], colDir: [0, 0, -1] };
  if (nativeRowDir && nativeColDir && mprNativeAxisAlignment(nativeRowDir, nativeColDir) === "axial") {
    return { rowDir: nativeRowDir, colDir: nativeColDir };
  }
  return { rowDir: [1, 0, 0], colDir: [0, 1, 0] };
}

// World-space (mm) offset from a slice's ImagePositionPatient (the centre of its first pixel,
// row=0,col=0) to the physical center of its row/col extent - PixelSpacing is DICOM's own [row spacing,
// column spacing] order (row spacing = step along colDir, column spacing = step along rowDir).
// Returns null if Rows/Columns/PixelSpacing aren't present/parseable: checkGeometry then takes the
// first pixel's centre for the slice's, drawInstanceAsPlaneFromVolume draws nothing.
function computeInPlaneCenterOffset(metadata, rowDir, colDir) {
  if (!metadata) return null;
  const spacing = DV.splitDicomMultiValue(metadata.PixelSpacing);
  const rows = Number(metadata.Rows);
  const cols = Number(metadata.Columns);
  if (spacing.length < 2 || !(spacing[0] > 0) || !(spacing[1] > 0) || !(rows > 0) || !(cols > 0)) return null;
  const rowSpacingMm = spacing[0];
  const colSpacingMm = spacing[1];
  return mprAdd(
    mprScale(rowDir, ((cols - 1) / 2) * colSpacingMm),
    mprScale(colDir, ((rows - 1) / 2) * rowSpacingMm),
  );
}

const MPR_ELIGIBLE_MODALITIES = new Set(["CT", "MR", "PT"]);
const MPR_MIN_IMAGE_COUNT = 4;
const MPR_ROTATE_SENSITIVITY_DEG_PER_PX = 0.3;
const MPR_IDLE_SETTLE_MS = 150;
const MPR_MAX_REQUESTS_PER_SECOND = 24;
// Volume rendering: "3d" is a view of MprController like axial/coronal/sagittal. The camera IS the MPR plane
// state (origin = what the view centres on, rowDir/colDir = screen right/down, spacingMm = mm per pixel): rays run
// into the screen through the whole volume (GpuVolumeRenderer.drawVolume), so the trackball, the orientation cube and
// the orientation labels are MPR's own. While dragging, the image is rendered at this fraction of the pane's pixels
// with twice the ray step, and redrawn at full quality on release / after MPR_IDLE_SETTLE_MS without input.
const MPR_VOLUME_VIEW = "3d";
// How long a failed reload of the selected series' GPU volume waits before a draw tries it again (ms).
const MPR_VOLUME_RELOAD_BACKOFF_MS = 5000;
// How often a plane of a volume still going up is drawn again while more of it comes in (gpu-volume-renderer.js onFilling).
const MPR_FILLING_REDRAW_MS = 200;
// What the pane says while its planes are drawn from a volume still going up.
const mprLoadingPlanesText = () => t("Loading planes\u2026");
// The standard planes a pane can show (MprController.setView), besides "oblique" (a rotated plane) and "3d".
// Why a volume could not be had when the viewer's decode workers aren't there (as a pane says of an image).
const noDecoderText = () => t("the viewer's own files are missing. Check the connection, then choose the view again");
const MPR_PLANE_VIEWS = Object.freeze(["axial", "coronal", "sagittal"]);
// The uncropped box (volume-view.js vrFullCrop; here too so a page without that module can construct the controller).
const mprFullCrop = () => ({ min: [0, 0, 0], max: [1, 1, 1] });
const mprNow = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
const VR_INTERACTIVE_RENDER_SCALE = 0.5;
const VR_ZOOM_STEP = 1.1;

// The images of the series that its volume is made of, [{sop, frame}], where that isn't all of them: a time point of a scan over
// time (the one that the pane shows, time-browse.js volumeSlices), or a set of the series (series-sets.js). null: the series'.
function mprSlices(controller, seriesInfo) {
  return (controller.time ? controller.time.volumeSlices(seriesInfo) : null) || seriesInfo.volumeSlices || null;
}

// The images that a series' volume is made of: [{metadata, frame}], frame null for an image of one frame; of a scan over time, those
// of the time point that the pane shows. null: one of them has no metadata. `controller` may be only the finder of metadata
// (extensions/view.js, for a series that no pane shows).
function mprVolumeImages(controller, seriesInfo) {
  const slices = mprSlices(controller, seriesInfo);
  const images = slices || DV.getSeriesImageInstances(seriesInfo);
  const out = [];
  for (const one of images) {
    const metadata = slices ? controller.findInstanceMetadataBySop(seriesInfo.seriesInstanceUID, one.sop) : controller.findInstanceMetadataBySop(one.seriesInstanceUID, one.sopInstanceUID);
    if (!metadata) return null;
    const frames = typeof DV.plgFrameCount === "function" ? Math.max(1, DV.plgFrameCount(metadata) || 1) : 1;
    if (slices) out.push({ metadata, frame: frames > 1 ? one.frame : null });
    else for (let f = 0; f < frames; f++) out.push({ metadata, frame: frames > 1 ? f : null });
  }
  return out;
}

class MprController {
  static MIN_IMAGE_COUNT = MPR_MIN_IMAGE_COUNT;

  constructor(controller) {
    this.controller = controller; // the owning ViewportController
    this.active = false;
    // True only for the span of activate()'s own initial reformat request - the one most likely
    // to trigger a cold volume build in the source.
    // Drives the "Building MPR volume..." overlay and blocks further interaction until it clears
    // - see activate() and the interaction-entry methods' guards below.
    this.buildingVolume = false;
    this._awaitingPlane = false; // _setAwaitingPlane
    this._viewChoices = 0; // how often the reader has chosen a view (setView)
    this.origin = null;
    this._baseOrigin = null;
    this._axialOrigin = null;
    this._centerOrigin = null;
    // See activate()'s own comment - whether "Axial" reuses the native acquisition basis.
    this._axialUsesNativeBasis = false;
    this.rowDir = null;
    this.colDir = null;
    this.nativeRowDir = null;
    this.nativeColDir = null;
    this.extentHalfVectors = null;
    this.spacingMm = 1;
    // The ORIGINAL acquisition's own pixel spacing - kept separate from spacingMm (the current
    // reformat's fit-to-viewport spacing) purely for the zoom% readout - see
    // getNativeResolutionEquivalent.
    this.nativeSpacingMm = 1;
    this.windowCenter = null;
    // Whether the window above was given (the reader's, a preset's, a presentation state's, the file's). One that was
    // not is only what the planes are drawn in until the volume's own is known (_takeVolumeWindow).
    this.windowGiven = false;
    this.windowWidth = null;
    this.slabThicknessMm = 0;
    this.slabProjection = "mip";
    this._requestSeq = 0;
    this._lastSentAt = 0;
    this._settleTimer = null;
    // The blob: URL of the most recently displayed MPR frame, owned entirely by this class -
    // see _requestReformat's own comment for why this must NOT be conflated with
    // controller.currentRenderedImageSrc (which may be a cached 2D render's URL).
    this._lastBlobUrl = null;
    // The plane the server-tier image shows ({rowDir, colDir, view}): its labels are shown until the next plane arrives.
    this._shownPlane = null;
    // Snapshot of the 2D viewerImageState saved by activate(), restored by deactivate() - see
    // both for why this exists.
    this._preMprViewerImageState = null;
    this._minRequestIntervalMs = 1000 / MPR_MAX_REQUESTS_PER_SECOND;

    // GPU volume-texture path (see src/viewer/gpu-volume-renderer.js) - decided ONCE per
    // activate() from probeGpuTextureCapabilities()'s memoized result (never re-probed per
    // interaction, and the SAME cached result the 2D large-image path reads too - see the
    // GPU-texture pipeline plan's decision #9: this is one consistent choice per client session,
    // not something that can diverge pane-to-pane or between the MPR/2D paths). `gpuRenderer` is
    // lazily created on first GPU-mode activation and reused across later activations of this
    // same pane (a fresh WebGL2 context per activation would be wasteful and risks hitting the
    // browser's cap on live contexts in a multi-pane layout) - only released by
    // disposeGpuRenderer(), called from ViewportController.destroy().
    this.gpuCaps = null;
    this.gpuMode = false;
    this.gpuRenderer = null;
    // Incremented on every activate()/deactivate() - the guard a progressive-loading background
    // full-res fetch (see _loadGpuVolume) checks before applying its result, so a stale response
    // arriving after the user left MPR or reactivated it for a different series never uploads
    // into a texture/canvas that's moved on. Same spirit as _requestSeq's existing stale-response
    // guard for the fallback path, just scoped to a whole activation instead of one reformat call.
    this._activationToken = 0;
    // Volume rendering, while currentView is "3d": the preset (transfer-functions.js), its lookup table,
    // shading on/off, and the MPR window to go back to when the pane leaves 3D for a plane.
    this.vrPreset = null;
    this._vrLookupTable = null;
    this.vrShading = true;
    this.vrSegments = "over"; // the segmentations in 3D: "over" the tissue, the "only" thing, or "off"
    this._windowBeforeVolume = null;
    // 3D pane mode (volume-view.js): the crop box (texel-axis fractions, drawVolume's cropMin/cropMax) and the
    // MPR clip plane (follow: clip at the plane of the MPR pane of this series moved last; flip: keep the near half).
    this.vrCrop = mprFullCrop();
    this.vrClip = { follow: false, flip: false };
    // Fast switch to 3D: true while this pane's renderer holds a downsampled volume drawn as the first 3D frame
    // while the full one loads. Never "resident" (isResidentVolumeFor): 2D, MPR planes and the probe wait for the full.
    this._coarseVolume = false;
    // The series that downsampled volume is of: the fast path back to 3D draws it only for that series.
    this._coarseSeriesUid = null;
    // The volume the renderer's slot holds while it goes up, shown as it fills ({ volumeId, meta }: _fillingHandler), or null.
    this._filling = null;
    this._fillingSized = false;
    this._fillingDrawn = null; // { meta, partial, at } of the last draw of it
    // The stack's image stands in for the first plane until the volume draws it (activate: _stackShowsPlane).
    this._stackStandsIn = false;
    // The series whose volume _reloadSelectedVolume is loading (one at a time), or null; and the last one that failed,
    // and when (it backs off).
    this._volumeReload = null;
    this._volumeReloadFailedUid = null;
    this._volumeReloadFailedAt = 0;
    // The switch to 3D being timed for viewer_sessions (requestedAt, whether the first / full frame were reported).
    this._vrTiming = null;
    // When this pane's MPR plane last moved (MprController._moveSeq): a 3D pane's clip plane follows the latest.
    this._planeMovedAt = 0;
    this._planeKey = null;
    MprController._live.add(this);
  }

  // Every MprController of this page (the panes of every window it drives): a 3D pane's clip plane looks for the MPR
  // panes of its series here. Removed in disposeGpuRenderer (ViewportController.destroy).
  static _live = new Set();
  // Orders plane moves across panes (_planeMovedAt): a counter, since two panes can move within one clock tick.
  static _moveSeq = 0;

  // ---- Volume rendering ----

  // Whether this client can show 3D at all: the GPU tier (one decision per session, resolveGpuRenderMode) and a
  // renderer that can ray-cast. There is no server-rendered 3D.
  static isVolumeRenderingAvailable() {
    return typeof DV.resolveGpuRenderMode === "function" && !!DV.resolveGpuRenderMode() &&
      typeof DV.GpuVolumeRenderer === "function" && typeof DV.GpuVolumeRenderer.prototype.drawVolume === "function" &&
      typeof DV.vrDefaultPreset === "function";
  }

  isVolumeRendering() {
    return this.active && this.currentView === MPR_VOLUME_VIEW;
  }

  // "axial", "coronal", "sagittal", "oblique" or "3d".
  get currentView() {
    return this._view;
  }

  set currentView(view) {
    const isAnother = view !== this._view;
    const wasVolume = this._view === MPR_VOLUME_VIEW;
    this._view = view;
    if (isAnother) this._tellView();
    // Into 3D or out of it: once this change is done, the pane's link and registration line are said again.
    if (isAnother && wasVolume !== (view === MPR_VOLUME_VIEW)) Promise.resolve().then(() => this._viewChanged());
  }

  // The presets this pane's series can use (its modality's transfer functions, then MIP/MinIP/AvgIP).
  getVolumePresets() {
    const series = this.controller.selectedSeries;
    return DV.vrPresetsForModality(series && series.modality);
  }

  // Camera + preset for a fresh 3D view: seen from the front (anterior), centred on the volume, zoomed so the volume's
  // bounding sphere fits (it never leaves the pane while orbiting), the series' default preset and its window.
  _resetVolumeCamera() {
    const basis = mprCanonicalBasis("coronal", this.nativeRowDir, this.nativeColDir);
    this.rowDir = basis.rowDir;
    this.colDir = basis.colDir;
    this._baseOrigin = this._centerOrigin;
    this.origin = this._centerOrigin;
    this.spacingMm = this._computeVolumeFitSpacingMm() || this.spacingMm;
  }

  _computeVolumeFitSpacingMm() {
    const viewport = this.controller.getViewportSize();
    if (!this.extentHalfVectors || !(viewport.width > 0) || !(viewport.height > 0)) return null;
    const diagonal = mprNorm(this.extentHalfVectors.reduce((sum, half) => mprAdd(sum, [Math.abs(half[0]), Math.abs(half[1]), Math.abs(half[2])]), [0, 0, 0]));
    // The sphere is generous for a long thin volume; 0.9 of it still keeps a typical CT inside while orbiting.
    return (2 * diagonal * 0.9) / Math.min(viewport.width, viewport.height);
  }

  // Switches this (active) MPR pane to 3D; the volume is loaded first when it is not on the GPU yet (no server
  // first paint exists for 3D). Resolves true once 3D shows, false when it cannot (no GPU tier, load failed).
  async _enterVolumeRendering() {
    const controller = this.controller;
    const seriesInfo = controller.selectedSeries;
    if (!MprController.isVolumeRenderingAvailable()) {
      this.controller.setStatusText(t("3D needs GPU rendering (WebGL2), which this browser or device does not offer"));
      return false;
    }
    if (!this.isVolumeRendering()) this._windowBeforeVolume = { center: this.windowCenter, width: this.windowWidth, given: this.windowGiven };
    this.currentView = MPR_VOLUME_VIEW;
    this._clearSettleTimer();
    this._resetVolumeCamera();
    const preset = DV.vrDefaultPreset(seriesInfo && seriesInfo.modality, seriesInfo && seriesInfo.seriesDescription);
    this._applyVolumePreset(preset);
    this._refreshOrientation();
    this.gpuCaps = DV.probeGpuTextureCapabilities();
    this._vrTiming = { requestedAt: mprNow(), first: false, full: false };
    if (this.gpuMode && this.isResidentVolumeFor(seriesInfo)) {
      this._drawGpuVolume("full");
      this._reportVolumeFrame("resident", true);
      return true;
    }
    // Back to 3D while the downsampled first frame is still the one on the GPU: draw it, the full one is on its way.
    if (this._coarseVolume && this.gpuRenderer && this.gpuRenderer.volumeMeta && this._fullVolumeLoad &&
        seriesInfo && this._coarseSeriesUid === `${seriesInfo.seriesInstanceUID}${this._slicesMark(seriesInfo)}`) {
      this.gpuMode = true;
      this._drawGpuVolume("full");
      this._reportVolumeFrame("downsampled", false);
      return true;
    }
    const activationToken = this._activationToken;
    const entry = (this._volumeEntry = {});
    // Left for the stack or another series, or 3D was chosen again: that one goes on.
    const isOver = () => activationToken !== this._activationToken || entry !== this._volumeEntry;
    // A plane was chosen meanwhile. Without a server's planes it is drawn from the same volume, which is loaded on for it.
    const isLeft = () => !this.isVolumeRendering() && this._sourceCanReformat();
    this.buildingVolume = true;
    this._showBuilding();
    // The stack frame (or the last plane) stays under the 3D camera's labels until the volume draws: hidden meanwhile.
    this._setAwaitingPlane(true);
    try {
      // Another pane's texture or the browser cache: as fast as resident (no network).
      let meta = await this._loadGpuVolume(seriesInfo, { cacheOnly: true });
      if (isOver()) return null;
      if (isLeft()) return false;
      if (meta) {
        if (this.isVolumeRendering()) this._reportVolumeFrame("cache", true);
        return this.isVolumeRendering();
      }
      // Cold: a downsampled volume first, the full one swapped in when it lands (same camera, preset, crop). Not
      // from local files: the downsampled volume decodes every slice as the full one does, so it would only
      // build the volume twice; the full one is the first frame.
      const storedVolumeFirst = typeof controller.drawsStoredImageDirectly === "function" && controller.drawsStoredImageDirectly();
      if (!storedVolumeFirst && this.isVolumeRendering() && (await this._showDownsampledFirstFrame(seriesInfo, activationToken))) return true;
      if (isOver()) return null;
      if (isLeft()) return false;
      meta = await this._loadCurrentVolume(seriesInfo, isOver);
      if (isOver()) return null;
      const shown = !!meta && this.isVolumeRendering();
      if (shown) this._reportVolumeFrame("full", true);
      return shown;
    } catch (error) {
      if (isOver()) return null;
      console.warn("[mpr] 3D: the GPU volume did not load", error);
      if (error && error.code === "VOLUME_UNSUPPORTED") {
        this._markVolumeUnsupported(seriesInfo);
        this.controller.setStatusText(t("3D is not available for this series: {reason}", { reason: error.message || t("its volume cannot be built") }));
      } else {
        const reason = this._failureReason(seriesInfo, error);
        this.controller.setStatusText(reason ? t("3D could not load this series' volume: {reason}", { reason }) : t("3D could not load this series' volume"));
      }
      this._leaveVolumeRendering();
      return false;
    } finally {
      if (!isOver()) {
        this.buildingVolume = false;
        controller.$root.find(".viewer-mpr-building").css("display", "none");
        this._setAwaitingPlane(false);
      }
    }
  }

  // 3D -> a plane: the MPR window from before 3D comes back (a preset's window is a transfer-function window).
  _leaveVolumeRendering() {
    if (this.currentView !== MPR_VOLUME_VIEW) return;
    this.currentView = "axial";
    this.vrPreset = null;
    this._vrLookupTable = null;
    this.vrCrop = mprFullCrop();
    this.vrClip = { follow: false, flip: false };
    this.vrSegments = "over";
    this._vrTiming = null;
    this._clearSettleTimer();
    const previous = this._windowBeforeVolume;
    this._windowBeforeVolume = null;
    if (previous) {
      this._useWindow(previous.center, previous.width, previous.given);
      this.controller._updateHudReadouts(null);
    }
  }

  // The series' volume size before it is built (first image's Columns/Rows, the slice count), or null.
  _volumeDims(seriesInfo) {
    const images = mprVolumeImages(this.controller, seriesInfo);
    if (!images || images.length === 0) return null;
    const [{ metadata }] = images;
    return { columns: Number(metadata.Columns) || 0, rows: Number(metadata.Rows) || 0, slices: images.length };
  }

  // A cold switch to 3D: fetches the volume downsampled (vrFirstFrameTargetDim: a few MB instead of ~100),
  // draws it, hides the overlay, then loads the full volume in the background (deduped with the prefetch queue,
  // cached in OPFS) and redraws with it, camera untouched. -> true once the downsampled frame shows; false when it is
  // not worth it (a small series) or it failed (the caller then loads the full volume as before).
  async _showDownsampledFirstFrame(seriesInfo, activationToken) {
    const targetMaxDim = DV.vrFirstFrameTargetDim(this._volumeDims(seriesInfo));
    if (!targetMaxDim) return false;
    const coarseId = `${seriesInfo.seriesInstanceUID}${this._slicesMark(seriesInfo)}`;
    const stillHere = () => activationToken === this._activationToken && this.active && coarseId === `${seriesInfo.seriesInstanceUID}${this._slicesMark(seriesInfo)}`;
    let response;
    try {
      // A pane's own first frame: ahead of the background texture work.
      response = await this._fetchGpuVolumeTexture(seriesInfo, targetMaxDim, { priority: "interactive" });
    } catch (error) {
      if (stillHere()) console.warn("[mpr] 3D: the downsampled first frame did not load, loading the full volume", error);
      return false;
    }
    if (!stillHere() || !this.isVolumeRendering()) return false;
    // The full volume may have landed meanwhile (the prefetch queue): then that one, not the coarse one.
    const full = await this._loadGpuVolume(seriesInfo, { cacheOnly: true });
    if (!stillHere()) return false;
    if (full) {
      this._reportVolumeFrame("cache", true);
      return true;
    }
    const renderer = this.ensureGpuRenderer();
    // Unkeyed: never shared with another pane, never cached, replaced (and freed) by the full upload.
    try {
      const meta = await renderer.uploadVolumeTexture(response.texture, response.dataBytes, { isWanted: () => stillHere() && this.isVolumeRendering() });
      if (!meta) return false;
    } catch (error) {
      if (stillHere()) console.warn("[mpr] 3D: the downsampled first frame did not upload, loading the full volume", error);
      return false;
    }
    if (!stillHere() || !this.isVolumeRendering()) return false;
    renderer.resize();
    this.gpuMode = true;
    this._coarseVolume = true;
    this._coarseSeriesUid = coarseId;
    this._residentVolumeSeriesUid = null;
    this._drawGpuVolume("full");
    this.controller.updateQualityHud(DV.classifyDisplayQuality({
      mode: "client", lossless: !!renderer.volumeMeta.lossless, downsampled: true,
      sourceIsLossy: this._findLossySourceTransferSyntax(seriesInfo) != null,
    }));
    this._reportVolumeFrame("downsampled", false);
    console.log(`[mpr] 3D first frame from a ${renderer.volumeMeta.width}x${renderer.volumeMeta.height}x${renderer.volumeMeta.depth} downsampled volume in ${Math.round(mprNow() - this._vrTiming.requestedAt)}ms, loading the full volume`);
    const load = this._loadGpuVolume(seriesInfo, { isStillRelevant: stillHere });
    this._fullVolumeLoad = load;
    load.then((meta) => {
      if (meta && this.isVolumeRendering()) this._reportVolumeFrame(null, true);
    }, (error) => {
      if (stillHere()) {
        console.warn("[mpr] 3D: the full volume did not load, staying on the downsampled one", error);
        this.controller.setStatusText(t("3D shows a downsampled volume: the full one could not load"));
      }
    }).finally(() => {
      if (this._fullVolumeLoad === load) this._fullVolumeLoad = null;
    });
    return true;
  }

  // A host's session metrics (a page global `viewerMetrics` with onVolumeRender, none in this viewer): the time from
  // the switch to 3D to its first frame
  // (`source` resident | cache | downsampled | full) and to its first full-resolution frame (`full`).
  _reportVolumeFrame(source, full) {
    const timing = this._vrTiming;
    if (!timing || typeof viewerMetrics === "undefined" || !viewerMetrics || typeof viewerMetrics.onVolumeRender !== "function") return;
    const elapsed = Math.round(mprNow() - timing.requestedAt);
    try {
      if (!timing.first && source) {
        timing.first = true;
        timing.full = !!full;
        viewerMetrics.onVolumeRender({ firstFrameMs: elapsed, source, fullFrameMs: full ? elapsed : undefined });
      } else if (timing.first && !timing.full && full) {
        timing.full = true;
        viewerMetrics.onVolumeRender({ fullFrameMs: elapsed });
      }
    } catch (error) {
      // observational only
    }
  }

  // ---- 3D pane mode: standard views, crop box, MPR clip plane ----

  // Camera from one side (volume-view.js VR_CAMERA_SIDES), centred and fitted like Reset view.
  setVolumeCameraSide(side) {
    if (!this.isVolumeRendering() || this.buildingVolume) return false;
    const basis = DV.vrStandardViewBasis(side);
    if (!basis) return false;
    this.rowDir = basis.rowDir;
    this.colDir = basis.colDir;
    this._baseOrigin = this._centerOrigin;
    this.origin = this._centerOrigin;
    this.spacingMm = this._computeVolumeFitSpacingMm() || this.spacingMm;
    this._refreshOrientation();
    this.controller._updateHudReadouts(null);
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    return true;
  }

  // The crop box's axes as the panel shows them (patient sides), from the volume on the GPU (or the series' native
  // orientation before it lands).
  getVolumeCropAxes() {
    const meta = this.gpuRenderer && this.gpuRenderer.volumeMeta;
    if (meta) return DV.vrCropAxes(meta);
    const normal = this.nativeRowDir && this.nativeColDir ? mprNormalize(mprCross(this.nativeRowDir, this.nativeColDir)) : null;
    return DV.vrCropAxes(normal ? { rowDir: this.nativeRowDir, colDir: this.nativeColDir, normalDir: normal } : null);
  }

  // Cuts `cut` (0..1) of the volume from one patient side; `patientAxis` is "rl" | "ap" | "is", side "low" | "high".
  // `settled` false while a slider is being dragged (interactive frames, full quality after the drag).
  setVolumeCrop(patientAxis, side, cut, { settled = true } = {}) {
    if (!this.isVolumeRendering() || this.buildingVolume) return false;
    const axis = this.getVolumeCropAxes().find((a) => a && a.id === patientAxis);
    if (!axis || (side !== "low" && side !== "high")) return false;
    this.vrCrop = DV.vrSetCropCut(this.vrCrop, axis, side, cut);
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: settled ? "trilinear" : "nearest", settled });
    if (!settled) this._scheduleSettle();
    return true;
  }

  resetVolumeCrop() {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    this.vrCrop = mprFullCrop();
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // The MPR clip plane: follow (on/off) and flip (keep the half on the MPR viewer's side).
  setVolumeClip({ follow, flip } = {}) {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    if (follow !== undefined) this.vrClip.follow = !!follow;
    if (flip !== undefined) this.vrClip.flip = !!flip;
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // The MPR pane the clip plane follows: another active plane MPR pane of the same study and series, the one moved
  // last (the first one found while none has moved). Null when there is none.
  getVolumeClipSource() {
    const own = this.controller;
    const study = own.studyEntry && own.studyEntry.studyInstanceUID;
    const series = own.selectedSeries && own.selectedSeries.seriesInstanceUID;
    if (!study || !series) return null;
    let best = null;
    for (const mpr of MprController._live) {
      if (mpr === this || !mpr.active || mpr.isVolumeRendering() || !mpr.origin || !mpr.rowDir || !mpr.colDir) continue;
      const c = mpr.controller;
      if (!c || c.destroyed || !c.studyEntry || c.studyEntry.studyInstanceUID !== study) continue;
      if (!c.selectedSeries || c.selectedSeries.seriesInstanceUID !== series) continue;
      if (!best || mpr._planeMovedAt > best._planeMovedAt) best = mpr;
    }
    return best;
  }

  // drawVolume's clipPlane now, or null (clip off, or no MPR pane to follow).
  _volumeClipPlane() {
    if (!this.vrClip.follow) return null;
    const source = this.getVolumeClipSource();
    return source ? DV.vrClipPlaneFromMpr(source, this.vrClip.flip) : null;
  }

  // An MPR plane moved (its _redrawOrRequest): every 3D pane following a plane of that series redraws (interactive
  // frames while it keeps moving, full quality once it stops).
  _notifyPlaneMoved() {
    // Only a real move counts: a redraw of the same plane (a resize, a window/level change) is not "moved last".
    const key = [this.origin, this.rowDir, this.colDir].map((v) => (v ? v.map((x) => x.toFixed(3)).join(",") : "")).join("|");
    if (key === this._planeKey) return;
    this._planeKey = key;
    MprController._moveSeq += 1;
    this._planeMovedAt = MprController._moveSeq;
    for (const mpr of MprController._live) {
      if (mpr === this || !mpr.isVolumeRendering() || !mpr.gpuMode || mpr.buildingVolume || !mpr.vrClip.follow) continue;
      if (mpr.getVolumeClipSource() !== this) continue;
      mpr._drawGpuVolume("interactive");
      mpr._scheduleSettle();
    }
  }

  // The 3D pane's own state (view-state.js, hanging protocols): preset, shading, crop, clip; camera is the plane state.
  getVolumeState() {
    if (!this.isVolumeRendering()) return null;
    return {
      preset: this.vrPreset ? this.vrPreset.id : null,
      shading: !!this.vrShading,
      crop: DV.vrIsFullCrop(this.vrCrop) ? null : { min: this.vrCrop.min.slice(), max: this.vrCrop.max.slice() },
      clip: this.vrClip.follow ? { flip: !!this.vrClip.flip } : null,
      segments: this.vrSegments,
      spacingMm: this.spacingMm,
    };
  }

  // Applies a saved 3D state (a report reference's view.mpr.vr, a hanging protocol pane's preset / camera) to this 3D
  // pane: preset first (its window, then the saved window over it by the caller), then shading, crop, clip, camera.
  applyVolumeState({ preset, shading, crop, clip, segments, camera, rowDir, colDir, origin, spacingMm } = {}) {
    if (!this.isVolumeRendering()) return false;
    if (preset) {
      const match = this.getVolumePresets().find((p) => p.id === preset);
      if (match) this._applyVolumePreset(match);
    }
    if (typeof shading === "boolean" && this.vrPreset && this.vrPreset.mode === "composite") this.vrShading = shading;
    if (crop) this.vrCrop = DV.vrClampCrop(crop);
    if (segments) this.vrSegments = segments;
    if (clip !== undefined) this.vrClip = { follow: !!clip, flip: !!(clip && clip.flip) };
    if (camera) {
      const basis = DV.vrStandardViewBasis(camera);
      if (basis) {
        this.rowDir = basis.rowDir;
        this.colDir = basis.colDir;
      }
    } else if (rowDir && colDir) {
      this.rowDir = mprNormalize(rowDir);
      this.colDir = mprNormalize(colDir);
    }
    if (origin) this.origin = origin;
    if (spacingMm > 0) {
      const fit = this._computeVolumeFitSpacingMm() || spacingMm;
      this.spacingMm = Math.max(fit / 40, Math.min(fit * 4, spacingMm));
    }
    this._refreshOrientation();
    this.controller._updateHudReadouts(null);
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    return true;
  }

  _applyVolumePreset(preset) {
    if (!preset) return;
    const series = this.controller.selectedSeries;
    this.vrPreset = preset;
    this._vrLookupTable = preset.mode === "composite" ? DV.vrBuildLookupTable(preset) : null;
    this.vrShading = !!preset.shading;
    const window = DV.vrPresetWindow(preset, series && series.modality);
    if (window) this._useWindow(window.center, window.width, true);
    this.controller._updateHudReadouts(null);
    this.controller._updateMprDepthHud();
  }

  // The 3D pane's preset (transfer-functions.js VR_PRESETS id): its window replaces the current one.
  setVolumePreset(id) {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    const preset = this.getVolumePresets().find((p) => p.id === id);
    if (!preset) return;
    this._applyVolumePreset(preset);
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  setVolumeShading(enabled) {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    this.vrShading = !!enabled;
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  /** The segmentations in 3D: "over" the tissue, "only" them, or "off". */
  setVolumeSegments(segments) {
    if (!this.isVolumeRendering() || this.buildingVolume || !["over", "only", "off"].includes(segments)) return;
    this.vrSegments = segments;
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // Camera zoom by `factor` (> 1 = closer), about the centre of the pane, or about the point {x, y} CSS px from it: what is
  // there stays there, also where the zoom has reached its limit.
  zoomVolumeBy(factor, about = null) {
    if (!this.isVolumeRendering() || this.buildingVolume || !(factor > 0)) return;
    const fit = this._computeVolumeFitSpacingMm() || this.spacingMm;
    const before = this.spacingMm;
    this.spacingMm = Math.max(fit / 40, Math.min(fit * 4, before / factor));
    if (about) {
      const mm = (before - this.spacingMm) / this.controller.getViewScale();
      this.origin = mprAdd(this.origin, mprAdd(mprScale(this.rowDir, about.x * mm), mprScale(this.colDir, about.y * mm)));
    }
    this.controller._updateHudReadouts(null);
    this._redrawOrRequest({ interpolation: "nearest" });
    this._scheduleSettle();
  }

  // Camera pan: the volume follows the pointer by (deltaX, deltaY) CSS px of the pane.
  panVolume(deltaX, deltaY) {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    const mmPerPx = this.spacingMm / this.controller.getViewScale();
    const shift = mprAdd(mprScale(this.rowDir, -deltaX * mmPerPx), mprScale(this.colDir, -deltaY * mmPerPx));
    this.origin = mprAdd(this.origin, shift);
    this._redrawOrRequest({ interpolation: "nearest" });
    this._scheduleSettle();
  }

  // Reset view in a 3D pane: the front view, fitted, and the preset's own window.
  resetVolumeView() {
    if (!this.isVolumeRendering() || this.buildingVolume) return;
    this._resetVolumeCamera();
    this._applyVolumePreset(this.vrPreset);
    this._refreshOrientation();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // A drag ended: draw at full quality now instead of after the idle delay.
  settleVolume() {
    if (!this.isVolumeRendering() || !this.gpuMode || !this._settleTimer) return;
    this._clearSettleTimer();
    this._drawGpuVolume("full");
  }

  _refreshOrientation() {
    const controller = this.controller;
    this._renderCube();
    controller._updateOrientationHud();
    controller._updateMprDepthHud();
  }

  _drawGpuVolume(quality) {
    const renderer = this.gpuRenderer;
    if (!renderer || !renderer.volumeMeta || !this.vrPreset) return;
    if (!this._holdsSelectedVolume()) return this._reloadSelectedVolume();
    this._takeVolumeWindow();
    const draw = this._volumeDraw(quality === "interactive");
    renderer.drawVolume(draw);
    if (DV.tellMapsInVolume) DV.tellMapsInVolume(this.controller, draw.segments);
    this.controller.showGpuCanvas();
  }

  // What the renderer needs to draw the volume as the pane has it now.
  _volumeDraw(interactive) {
    const renderer = this.gpuRenderer;
    const preset = this.vrPreset;
    const windowCenter = this.windowCenter != null ? this.windowCenter : renderer.volumeMeta.defaultWindowCenter;
    const windowWidth = this.windowWidth != null ? this.windowWidth : renderer.volumeMeta.defaultWindowWidth;
    const view = this.controller.getViewportSize();
    return {
      origin: this.origin,
      rowDir: this.rowDir,
      colDir: this.colDir,
      spacingMm: this.spacingMm,
      viewWidth: view.width,
      viewHeight: view.height,
      mode: preset.mode,
      lookupTable: this._vrLookupTable,
      lookupKey: preset.id,
      tfLow: windowCenter - windowWidth / 2,
      tfWidth: windowWidth,
      windowCenter,
      windowWidth,
      shading: this.vrShading,
      stepMm: DV.vrStepMm(renderer.volumeMeta, interactive ? "interactive" : "full"),
      referenceStepMm: DV.VR_REFERENCE_STEP_MM,
      renderScale: interactive ? VR_INTERACTIVE_RENDER_SCALE : 1,
      minipFloor: DV.vrPresetMinipFloor(preset, this.controller.selectedSeries && this.controller.selectedSeries.modality),
      cropMin: this.vrCrop.min,
      cropMax: this.vrCrop.max,
      clipPlane: this._volumeClipPlane(),
      segments: DV.segmentsForVolume ? DV.segmentsForVolume(this.controller) : null,
    };
  }

  // The volume as the pane shows it now, for Save Movie (movie-save.js), or null when there is none:
  // {width, height, draw(axis, degrees) -> the canvas, restore()}. draw() turns that view about the screen's vertical or
  // horizontal axis, at full quality and in the size of the canvas now, whatever the pane's view and size become since;
  // it throws once the volume is gone. restore() draws the pane's own view again.
  holdVolumeView() {
    const renderer = this.gpuRenderer;
    if (!this.isVolumeRendering() || !this.gpuMode || !this.vrPreset || !renderer || !renderer.volumeMeta || !this._holdsSelectedVolume()) return null;
    this.settleVolume();
    const view = { ...this._volumeDraw(false) };
    const { canvas, volumeTexture } = renderer;
    const { width, height } = canvas;
    const held = () => !renderer.disposed && renderer.volumeTexture === volumeTexture;
    return {
      width,
      height,
      maps: (view.segments && view.segments.maps) || [],
      draw: (axis, degrees) => {
        if (!held()) throw new Error("The volume is no longer shown, so no movie was saved.");
        if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
        renderer.useCanvasSize();
        const { rowDir, colDir } = view;
        const turned = axis === "horizontal" ? { colDir: mprNormalize(mprRotateAboutAxis(colDir, rowDir, degrees)) } : { rowDir: mprNormalize(mprRotateAboutAxis(rowDir, colDir, degrees)) };
        renderer.drawVolume({ ...view, ...turned });
        return canvas;
      },
      restore: () => {
        if (this.controller.destroyed || renderer !== this.gpuRenderer || !held()) return;
        renderer.resize();
        this._drawGpuVolume("full");
      },
    };
  }

  // ---- Availability ----

  // Cheap gate for whether to show the MPR toolbar button at all - modality + image count only,
  // using fields already on the lightweight seriesInfo (no per-instance metadata lookups). The
  // authoritative geometry check is checkGeometry() (run once, on activate()), and ultimately the
  // server's own volume build, which rejects a non-parallel/inconsistent stack outright.
  static isSeriesEligible(seriesInfo) {
    if (!seriesInfo) return false;
    const modality = String(seriesInfo.modality || "").trim().toUpperCase();
    if (!MPR_ELIGIBLE_MODALITIES.has(modality)) return false;
    // A volume needs a parallel slice stack (see study-store.js's isParallelSliceStack); also set
    // false once the server has rejected this series' volume (VOLUME_UNSUPPORTED).
    if (seriesInfo.parallelStack === false) return false;
    return (seriesInfo.imageCount || 0) >= MPR_MIN_IMAGE_COUNT;
  }

  // Whether the images of the series are drawn from its volume in 2D, too: only where its layers are the images themselves
  // (study-store.js volumeLayersOfImages). The images of any other are drawn from the frame stack or their own textures,
  // and the volume is for MPR and 3D.
  static drawsImagesFromVolume(seriesInfo) {
    return MprController.isSeriesEligible(seriesInfo) && !!seriesInfo.volumeLayers;
  }

  // An enhanced multi-frame volume: ONE image instance whose frames (at least
  // MPR_MIN_IMAGE_COUNT) carry parallel per-frame geometry - an enhanced CT/MR/PET. dcmnorm builds
  // its volume from the frames (>= 0.16.0). Only MPR uses this (isMprAvailable): the 2D frame path
  // and the lossless tiers keep treating it as a frame stack (isSeriesEligible stays false).
  // `enhancedVolume === false` once the server rejected the volume (markVolumeUnsupported), as
  // parallelStack for a stack of images.
  static isEnhancedVolume(seriesInfo, findMetadata) {
    if (!seriesInfo || seriesInfo.enhancedVolume === false) return false;
    const modality = String(seriesInfo.modality || "").trim().toUpperCase();
    if (!MPR_ELIGIBLE_MODALITIES.has(modality)) return false;
    const images = DV.getSeriesImageInstances(seriesInfo);
    if (images.length !== 1 || seriesInfo.enhancedVolume === false) return false;
    if (typeof findMetadata !== "function" || typeof DV.plgFrameGeometry !== "function") return DV.getFrameCountForInstance(images[0]) >= MPR_MIN_IMAGE_COUNT;
    const metadata = findMetadata(images[0].seriesInstanceUID, images[0].sopInstanceUID);
    if (!metadata || DV.plgFrameCount(metadata) < MPR_MIN_IMAGE_COUNT) return false;
    let reference = null;
    for (let f = 0; f < DV.plgFrameCount(metadata); f++) {
      const g = DV.plgFrameGeometry(metadata, f);
      if (g.iop.length < 6 || g.ipp.length < 3) return false;
      if (!reference) reference = g.iop;
      else if (g.iop.slice(0, 6).some((v, k) => Math.abs(v - reference[k]) > 0.01)) return false;
    }
    return true;
  }

  // MPR for this pane: a parallel stack of images, or an enhanced multi-frame volume.
  static isMprAvailable(seriesInfo, findMetadata) {
    return MprController.isSeriesEligible(seriesInfo) || MprController.isEnhancedVolume(seriesInfo, findMetadata);
  }

  // Full per-instance geometry check: every image instance needs a parseable
  // ImageOrientationPatient/ImagePositionPatient, and they must all agree on orientation (a
  // parallel stack). Returns { rowDir, colDir, axialOriginHint, centerOriginHint,
  // extentHalfVectors } on success, else null. extentHalfVectors are the volume's own three
  // half-extent vectors (along the native row
  // direction, native col direction, and the slice-stacking axis) - see _computeFitSpacingMm for
  // why every view (axial/coronal/sagittal/oblique) needs all three, not just the in-plane two.
  checkGeometry(seriesInfo) {
    let referenceIop = null;
    let ippFirst = null;
    let ippLast = null;
    // Offset from a slice's ImagePositionPatient (the centre of pixel row=0,col=0,
    // not of the slice) to the actual physical middle of its row/col extent.
    // Computed once, from the first image's own Rows/Columns/PixelSpacing.
    let inPlaneCenterOffset = null;
    let halfColExtent = null;
    let halfRowExtent = null;

    // Every slice: each image instance, or each frame of an enhanced multi-frame volume,
    // with its own geometry from the functional groups (plgFrameGeometry). Of a scan over time: of the time point shown.
    const slices = mprVolumeImages(this.controller, seriesInfo);
    if (!slices) return null;
    for (const { metadata, frame } of slices) {
      const fg = frame != null ? DV.plgFrameGeometry(metadata, frame) : null;
      const iop = fg ? fg.iop : DV.splitDicomMultiValue(metadata.ImageOrientationPatient);
      const ipp = fg ? fg.ipp : DV.splitDicomMultiValue(metadata.ImagePositionPatient);
      if (iop.length < 6 || ipp.length < 3) return null;

      const rowDir = iop.slice(0, 3);
      const colDir = iop.slice(3, 6);
      if (!referenceIop) {
        referenceIop = { rowDir, colDir };
        ippFirst = ipp;
        const spacingSource = fg ? { ...metadata, PixelSpacing: fg.spacing.join("\\") } : metadata;
        inPlaneCenterOffset = computeInPlaneCenterOffset(spacingSource, rowDir, colDir);
        const spacing = DV.splitDicomMultiValue(spacingSource.PixelSpacing);
        const rows = Number(metadata.Rows);
        const cols = Number(metadata.Columns);
        if (spacing.length >= 2 && spacing[0] > 0 && spacing[1] > 0 && rows > 0 && cols > 0) {
          halfColExtent = mprScale(mprNormalize(rowDir), (cols * spacing[1]) / 2);
          halfRowExtent = mprScale(mprNormalize(colDir), (rows * spacing[0]) / 2);
        }
      } else if (!mprVectorsClose(rowDir, referenceIop.rowDir) || !mprVectorsClose(colDir, referenceIop.colDir)) {
        return null;
      }
      ippLast = ipp;
    }

    if (!referenceIop) return null;
    // Two different default origins, both shifted from a slice's first pixel to the true in-plane
    // center (without that shift, this point - and therefore every rotation, which pivots around
    // it, see rotate() - sits near one edge of the volume instead of its middle, causing the
    // visible anatomy to swing off to one side as the plane tilts instead of rotating in place
    // like the orientation-cube widget does):
    //  - axialOriginHint anchors the SLICE-AXIS position on the FIRST slice (images[0], the exact
    //    same instance the 2D series navigator calls "Image 1"), so Axial's initial depth matches
    //    what the navigator would already be showing instead of jumping to the middle slice.
    //  - centerOriginHint anchors it on the stack's spatial midpoint instead. Axial's own
    //    slice-axis position becomes the VERTICAL framing for Coronal/Sagittal (their row/col
    //    directions run along the native slice axis) - using the first slice there, instead of
    //    the true middle, would center their vertical framing on one end of the scan range
    //    rather than the patient, leaving roughly half the frame outside the scanned volume.
    const firstSlicePixel = ippFirst || [0, 0, 0]; // first pixels' centres: the first slice's, and midway to the last's
    const centerPixel = ippFirst && ippLast ? mprScale(mprAdd(ippFirst, ippLast), 0.5) : firstSlicePixel;
    const axialOriginHint = inPlaneCenterOffset ? mprAdd(firstSlicePixel, inPlaneCenterOffset) : firstSlicePixel;
    const centerOriginHint = inPlaneCenterOffset ? mprAdd(centerPixel, inPlaneCenterOffset) : centerPixel;

    let extentHalfVectors = null;
    if (halfColExtent && halfRowExtent && ippFirst && ippLast) {
      const sliceSpan = mprSub(ippLast, ippFirst);
      const halfSliceExtent = mprScale(sliceSpan, 0.5);
      extentHalfVectors = [halfColExtent, halfRowExtent, halfSliceExtent];
    }

    return {
      rowDir: mprNormalize(referenceIop.rowDir),
      colDir: mprNormalize(referenceIop.colDir),
      axialOriginHint,
      centerOriginHint,
      extentHalfVectors,
    };
  }

  // Physical extent (mm) of the volume's own bounding box projected onto `direction` - the sum
  // of the three half-extent vectors' absolute projections, doubled for the full extent. Correct
  // for ANY direction (not just axis-aligned row/col), which is what lets both
  // _computeFitSpacingMm and getNativeResolutionEquivalent work for oblique views too.
  _projectedExtentMm(direction) {
    if (!this.extentHalfVectors) return null;
    return this.extentHalfVectors.reduce((sum, half) => sum + Math.abs(mprDot(half, direction)), 0) * 2;
  }

  // The isotropic mm-per-output-pixel spacing that makes the volume's own physical bounding box
  // fit within outputWidth x outputHeight for the CURRENT rowDir/colDir - i.e. "fit to viewport",
  // the MPR equivalent of the 2D path's own default fit-to-viewport zoom. Without this, using a
  // fixed native acquisition spacing (a few tenths of a mm) against an output canvas sized to the
  // viewport (hundreds to thousands of pixels, MUCH larger than a typical slice's own native
  // pixel count) requests a field of view many times larger than the actual patient - the
  // anatomy then only occupies a small fraction of the frame instead of filling it.
  _computeFitSpacingMm(rowDir, colDir) {
    const viewport = this.controller.getViewportSize();
    if (!(viewport.width > 0) || !(viewport.height > 0)) return null;
    const widthMm = this._projectedExtentMm(rowDir);
    const heightMm = this._projectedExtentMm(colDir);
    if (!(widthMm > 0) || !(heightMm > 0)) return null;
    return Math.max(widthMm / viewport.width, heightMm / viewport.height);
  }

  // "Native resolution" pixel dimensions for the CURRENT view, for the zoom% readout only (never
  // used for the actual reformat request) - i.e. how many pixels the current row/col physical
  // extent would be at the ORIGINAL acquisition's own pixel spacing, matching what the 2D path's
  // own Rows/Columns-based reading means. Without this, "100%" would mean two different things
  // in 2D vs MPR (native acquisition resolution vs. "fills the viewport", which - now that
  // _computeFitSpacingMm makes MPR fill the viewport by default - would always read ~100% and
  // convey nothing). For an axial view this reduces to exactly the original Rows/Columns; for
  // coronal/sagittal/oblique it's the equivalent for THAT cross-section's own physical size.
  getNativeResolutionEquivalent() {
    if (!this.active || !(this.nativeSpacingMm > 0)) return null;
    // 3D: the camera's mm per pixel is the zoom (no CSS zoom): the pane covers this many native pixels, so
    // 100% is one acquired pixel per screen pixel, as in 2D.
    if (this.isVolumeRendering()) {
      const viewport = this.controller.getViewportSize();
      if (!(viewport.width > 0) || !(viewport.height > 0) || !(this.spacingMm > 0)) return null;
      return { nativeColumns: (viewport.width * this.spacingMm) / this.nativeSpacingMm, nativeRows: (viewport.height * this.spacingMm) / this.nativeSpacingMm };
    }
    const widthMm = this._projectedExtentMm(this.rowDir);
    const heightMm = this._projectedExtentMm(this.colDir);
    if (!(widthMm > 0) || !(heightMm > 0)) return null;
    return { nativeColumns: widthMm / this.nativeSpacingMm, nativeRows: heightMm / this.nativeSpacingMm };
  }

  _estimateSpacingMm(seriesInfo) {
    const controller = this.controller;
    const images = DV.getSeriesImageInstances(seriesInfo);
    for (const image of images) {
      const metadata = controller.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID);
      const spacing = metadata ? DV.splitDicomMultiValue(metadata.PixelSpacing) : [];
      if (spacing.length >= 2 && spacing[0] > 0 && spacing[1] > 0) {
        return Math.min(spacing[0], spacing[1]);
      }
    }
    return 1;
  }

  // ---- Lifecycle ----

  async activate(view) {
    const controller = this.controller;
    const seriesInfo = controller.selectedSeries;
    if (!seriesInfo || !MprController.isMprAvailable(seriesInfo, (series, sop) => controller.findInstanceMetadataBySop(series, sop))) return false;
    if (view === MPR_VOLUME_VIEW && !MprController.isVolumeRenderingAvailable()) {
      this.controller.setStatusText(t("3D needs GPU rendering (WebGL2), which this browser or device does not offer"));
      return false;
    }

    // Invalidates any background GPU volume upgrade still in flight from a previous activation
    // (see _loadGpuVolume) before this one even starts. Captured locally so the background
    // upgrade kicked off near the end of this method can tell whether IT is still the current
    // activation once its own fetch resolves.
    this._activationToken += 1;
    const activationToken = this._activationToken;
    this._clearVolumeReloadBackoff();

    const geometry = this.checkGeometry(seriesInfo);
    if (!geometry) {
      this.controller.setStatusText(t("This series doesn't have consistent slice geometry for MPR"));
      return false;
    }

    this.nativeRowDir = geometry.rowDir;
    this.nativeColDir = geometry.colDir;
    // Whether "Axial" ends up reusing the native acquisition basis, or falls back to the fixed
    // true-axial plane (see mprCanonicalBasis/mprNativeAxisAlignment) - only in the former case
    // does _axialOrigin (anchored on the FIRST slice's own position, along the native stacking
    // axis) mean anything: that anchor is the series' own depth axis. When the fallback plane is
    // used instead, its depth axis is the fixed patient Z axis, unrelated to the native stack's
    // own axis - reusing _axialOrigin there would center the fallback plane's IN-PLANE framing on
    // one end of the native stack's extent instead of the anatomy's true middle, cutting off
    // roughly half the field of view (shown as background/black).
    this._axialUsesNativeBasis = mprNativeAxisAlignment(this.nativeRowDir, this.nativeColDir) === "axial";
    // Two candidate default origins (Axial's own initial depth vs. the true volume center) - see
    // checkGeometry's own comment for why they differ and setView() for how each view picks
    // between them, resetting to it on every switch rather than carrying over wherever
    // wheel-scrolling left this.origin in the PREVIOUS view (which can otherwise land well
    // outside the new view's actual anatomy).
    this._axialOrigin = geometry.axialOriginHint;
    this._centerOrigin = geometry.centerOriginHint;
    this.extentHalfVectors = geometry.extentHalfVectors;
    // The planes start in the window on screen. One that nobody gave is the shown frame's own range, not the volume's
    // (the volume would look different for each frame it was opened from): it only stands in until the volume's is known.
    this._useWindow(controller.currentWindowCenter, controller.currentWindowWidth, controller.shownWindowIsGiven());
    this.slabThicknessMm = 0;
    this.slabProjection = "mip";

    this.nativeSpacingMm = this._estimateSpacingMm(seriesInfo);

    // A plane needs the GPU volume or the server reformat: a source with neither (the local viewer without WebGL2)
    // never enters MPR, so the pane never shows a plane's labels over the stack's frame.
    if (view !== MPR_VOLUME_VIEW && !this._canDrawPlanes()) {
      this.controller.setStatusText(t("MPR needs GPU rendering (WebGL2), which this browser or device does not offer"));
      return false;
    }

    const resolvedView = view === MPR_VOLUME_VIEW ? "coronal" : (view || "axial");
    this.currentView = resolvedView;
    this.baseView = resolvedView; // the standard view "Reset plane" goes back to
    this._baseOrigin = (resolvedView === "axial" && this._axialUsesNativeBasis) ? this._axialOrigin : this._centerOrigin;
    this.origin = this._baseOrigin;
    const basis = mprCanonicalBasis(resolvedView, this.nativeRowDir, this.nativeColDir);
    this.rowDir = basis.rowDir;
    this.colDir = basis.colDir;
    // Fit the volume's own physical extent to the viewport by default (falling back to native
    // acquisition spacing only if the extent couldn't be computed) - see _computeFitSpacingMm.
    this.spacingMm = this._computeFitSpacingMm(this.rowDir, this.colDir) || this.nativeSpacingMm;

    this.active = true;
    if (DV.parametricMapPanel) DV.parametricMapPanel.viewChanged();
    if (DV.studyArrival) DV.studyArrival.viewChanged();
    controller.stopMultiframePlayback();
    controller.setViewerToolMode("mpr-rotate");
    // MPR is a different visualization from whatever 2D pan/zoom/rotation/flip the user had set
    // (and its own reformat is always requested at exactly the viewport's pixel size - see
    // _requestReformat - so it should always start out filling the pane at 1:1). Save the 2D
    // state rather than discarding it outright, so deactivate() can put it back exactly as the
    // user left it instead of resetting to plain defaults.
    this._preMprViewerImageState = { ...controller.viewerImageState };
    controller.resetViewerImageState();
    controller.applyViewerImageState();
    controller._updateMprDepthHud();
    if (controller.orientationCube) {
      controller.orientationCube.show();
      controller.orientationCube.render(this.rowDir, this.colDir, this._orientationCubeDepthFraction());
    }

    // Auto-progressive: always paint fast via the existing server-side single-plane reformat
    // first (this.gpuMode starts false), then - if this client is GPU-eligible - fetch/upload the
    // full volume in the BACKGROUND and silently upgrade in place once it lands (see
    // _loadGpuVolume/_applyGpuVolumeTexture, which flips gpuMode to true itself once the upload
    // succeeds). Interactions in between (rotate/scroll/W-L) keep working via the server path -
    // _redrawOrRequest's existing gpuMode branch takes over automatically the moment it flips.
    // `?render=client` (getGpuRenderModeOverride, src/viewer/lib/utils.js) is the one exception: a deliberate
    // QA escape hatch that skips the server-first paint entirely and blocks on the GPU path
    // directly, same as this used to unconditionally do. `?render=server` needs no special case -
    // resolveGpuRenderMode() already returns false for it, so the background upgrade below simply
    // never fires.
    // 3D: straight to the GPU volume, no server-rendered first paint.
    if (view === MPR_VOLUME_VIEW) {
      const choice = this._viewChoices;
      const shown = await this._enterVolumeRendering();
      if (shown === null) return this.active;
      // A plane that was chosen while the volume loaded stays.
      if (!shown && choice !== this._viewChoices && this.active && !this.isVolumeRendering() && this._canRedrawPlane()) return true;
      if (!shown && this.active && activationToken === this._activationToken) {
        this.deactivate();
        controller.paintToolbar();
      }
      return shown;
    }

    this.gpuCaps = DV.probeGpuTextureCapabilities();
    const renderModeOverride = DV.getGpuRenderModeOverride();
    // The GPU volume (studies.mprVolumeTexture) only where the study source has it: without it, the server-tier
    // reformat (studies.mprReformat) is the only MPR, as with ?render=server.
    const gpuEligible = DV.resolveGpuRenderMode() && (typeof controller.sourceCan !== "function" || controller.sourceCan("mprVolumeTexture"));

    // If this pane's GPU renderer already has THIS series' volume resident (an earlier
    // activation this session, or a plain-2D background upgrade that landed before the user
    // ever opened MPR - see ViewportController._performGpuUpgrade's volume branch and
    // isResidentVolumeFor's own doc), there is nothing to build or wait for: go straight to GPU
    // mode and draw. Skips the fast-first-paint reformat below entirely, not just the volume
    // upgrade - a resident volume already IS the sharp result that reformat exists to hold the
    // pane over until landing, so requesting it here would just be pure wasted latency.
    if (gpuEligible && this.isResidentVolumeFor(seriesInfo)) {
      this.gpuMode = true;
      this._drawGpuPlane(); // draws with the plane basis just computed above, then reveals
      const volumeMeta = this.gpuRenderer.volumeMeta;
      const lossySourceTransferSyntaxUid = this._findLossySourceTransferSyntax(seriesInfo);
      controller.updateQualityHud(DV.classifyDisplayQuality({
        mode: "client",
        lossless: volumeMeta.lossless,
        downsampled: volumeMeta.downsampled,
        sourceIsLossy: lossySourceTransferSyntaxUid != null,
      }));
      console.log("[mpr] volume already resident for this series - instant GPU activation, zero network/wait");
      return true;
    }

    // Not resident on THIS PANE's own renderer yet - but the volume might already be sitting in
    // OPFS cache (warmed by StudyStore's background lossless-prefetch queue, or a previous
    // activation this session whose renderer was later disposed - see
    // study-store.js's enqueueSeriesForLosslessPrefetch). Try that BEFORE the reformat-first
    // fallback below: a cache hit is a fast LOCAL decode+upload, no network at all, so there's
    // no reason to show the lossy reformat first if the sharp result is already sitting right
    // there. cacheOnly means this never blocks on a network round trip - a genuine cache miss
    // falls straight through to the existing reformat-then-background-upgrade path, unchanged.
    // The stack's image on the screen is the first plane itself (an axial pane on image 1 of a native axial stack): it
    // stays until the volume draws the plane, instead of an empty pane.
    this._stackStandsIn = gpuEligible && this._stackShowsPlane();
    if (gpuEligible) {
      this._setAwaitingPlane(!this._stackStandsIn); // the stack's image isn't this plane
      let volumeMeta = null;
      try {
        volumeMeta = await this._loadGpuVolume(seriesInfo, { cacheOnly: true });
      } catch (error) {
        if (error && error.code === "VOLUME_UNSUPPORTED") {
          console.warn("[mpr] the GPU volume was refused, back to the stack", error);
          this._refuseVolume(seriesInfo, error, activationToken);
          return false;
        }
        // It is loaded, or painted by the server, below.
        console.warn("[mpr] the volume in the cache could not be used", error);
      }
      // The pane moved on (a series switch or deactivate) while the cache was read: this activation sets nothing.
      if (activationToken !== this._activationToken || !this.active) return false;
      if (volumeMeta) {
        console.log("[mpr] volume already cached locally for this series - instant GPU activation from OPFS, zero network");
        return true;
      }
    }

    this.gpuMode = false;
    console.log(
      `[mpr] ${gpuEligible ? "server-first paint, background GPU volume upgrade" : "server-side only"}` +
      (renderModeOverride != null
        ? ` (?render=${renderModeOverride ? "client" : "server"} override)`
        : ` (capability probe: webgl2=${this.gpuCaps.webgl2}, max3DTextureSize=${this.gpuCaps.max3DTextureSize}, eligible=${this.gpuCaps.eligible})`)
    );

    // A source holding the files (the local viewer) has no server reformat to paint first: the volume is the first
    // paint, built with the building overlay up, the same as `?render=client`.
    const storedVolumeFirst = gpuEligible && typeof controller.drawsStoredImageDirectly === "function" && controller.drawsStoredImageDirectly();
    if (renderModeOverride === true || storedVolumeFirst) {
      this.buildingVolume = true;
      this._showBuilding();
      if (!this._stackStandsIn) this._setAwaitingPlane(true);
      try {
        await this._loadCurrentVolume(seriesInfo, () => activationToken !== this._activationToken);
      } catch (error) {
        // A volume refused for good (VOLUME_UNSUPPORTED), or any failure with no server reformat to fall back to:
        // back to the stack, labelled as the stack, with the reason on the status line.
        if ((error && error.code === "VOLUME_UNSUPPORTED") || !this._sourceCanReformat()) {
          console.warn("[mpr] the GPU volume did not load, back to the stack", error);
          this._refuseVolume(seriesInfo, error, activationToken);
          return false;
        }
        console.warn("[mpr] ?render=client forced GPU volume load failed, falling back to server-side reformat", error);
        this.gpuMode = false;
        await this._requestReformat({ interpolation: "trilinear", settled: true });
      } finally {
        if (activationToken === this._activationToken) {
          this.buildingVolume = false;
          this._stackStandsIn = false;
          controller.$root.find(".viewer-mpr-building").css("display", "none");
          this._setAwaitingPlane(false);
        }
      }
      return true;
    }

    this._stackStandsIn = false;
    this.buildingVolume = true;
    this._showBuilding();
    this._setAwaitingPlane(true);
    try {
      await this._requestReformat({ interpolation: "trilinear", settled: true });
    } finally {
      if (activationToken === this._activationToken) {
        this.buildingVolume = false;
        controller.$root.find(".viewer-mpr-building").css("display", "none");
        this._setAwaitingPlane(false);
      }
    }
    // The first plane was refused (_requestReformat went back to the stack): nothing more to load.
    if (!this.active || activationToken !== this._activationToken) return false;

    if (gpuEligible) {
      // Background upgrade - never blocks, never surfaces an error: the user is already looking
      // at a working server-rendered plane, so a failure here just means staying on it.
      // A server plane is shown meanwhile, whole: none of the volume is drawn before it is whole, and the plane moves.
      this._loadGpuVolume(seriesInfo, { showFilling: false }).catch((error) => {
        if (activationToken !== this._activationToken || !this.active) return; // stale - not worth logging
        console.warn("[mpr] background GPU volume upgrade failed, staying on server-side reformat", error);
      });
    }

    return true;
  }

  // The pane's series is being replaced (ViewportController.clearViewport): MPR ends without redrawing the old series
  // (a new one is about to load), and whatever it was still building is stale: its late answer, or failure, is dropped.
  abandon() {
    if (!this.active && !this.buildingVolume) return;
    if (this.controller.time) this.controller.time.leavePlanes();
    this._releaseVolumeSpare();
    this.active = false;
    if (DV.parametricMapPanel) DV.parametricMapPanel.viewChanged();
    this.buildingVolume = false;
    if (DV.studyArrival) DV.studyArrival.viewChanged();
    this.gpuMode = false;
    this._activationToken += 1;
    this._forgetCoarseVolume();
    this._lastPlaneDraw = null;
    this._filling = null;
    this._stackStandsIn = false;
    this.controller.$root.find(".viewer-mpr-building").css("display", "none");
    this._setAwaitingPlane(false);
    this._clearSettleTimer();
    this._shownPlane = null;
    if (this.currentView === MPR_VOLUME_VIEW) this.currentView = "axial";
    this.vrPreset = null;
    this._vrLookupTable = null;
    this._windowBeforeVolume = null;
    this.vrCrop = mprFullCrop();
    this.vrClip = { follow: false, flip: false };
    this.vrSegments = "over";
    this._vrTiming = null;
    this._planeMovedAt = 0;
    this._planeKey = null;
    this._preMprViewerImageState = null;
    if (this.controller.orientationCube) this.controller.orientationCube.hide();
    if (this._lastBlobUrl) {
      URL.revokeObjectURL(this._lastBlobUrl);
      this._lastBlobUrl = null;
    }
  }

  // The texture this pane's renderer reserved for a volume it was reading: no upload of this session will take it.
  _releaseVolumeSpare() {
    if (this.gpuRenderer && typeof this.gpuRenderer.releaseVolumeSpare === "function") this.gpuRenderer.releaseVolumeSpare();
  }

  // A downsampled 3D first frame is never drawn again once its 3D session ends (a series switch, leaving MPR): the next
  // switch to 3D loads its series' volume. Its full load in flight is dropped by the activation token.
  _forgetCoarseVolume() {
    this._coarseVolume = false;
    this._coarseSeriesUid = null;
    this._fullVolumeLoad = null;
  }

  deactivate() {
    if (!this.active) return;
    if (this.controller.time) this.controller.time.leavePlanes();
    this._releaseVolumeSpare();
    this.active = false;
    if (DV.parametricMapPanel) DV.parametricMapPanel.viewChanged();
    this.controller._contentGone = false; // of the volume: the stack sees to its own images
    this._shownPlane = null;
    this.buildingVolume = false;
    if (DV.studyArrival) DV.studyArrival.viewChanged();
    this.gpuMode = false;
    // Invalidates a progressive-loading background full-res fetch still in flight (see
    // _loadGpuVolume) - it must not upload into this pane's texture once MPR is no longer active.
    this._activationToken += 1;
    this._forgetCoarseVolume();
    this._lastPlaneDraw = null;
    this._filling = null;
    this._stackStandsIn = false;
    this.controller.$root.find(".viewer-mpr-building").css("display", "none");
    this._setAwaitingPlane(false);
    this._clearSettleTimer();
    if (this.currentView === MPR_VOLUME_VIEW) this.currentView = "axial";
    this.vrPreset = null;
    this._vrLookupTable = null;
    this._windowBeforeVolume = null;
    this.vrCrop = mprFullCrop();
    this.vrClip = { follow: false, flip: false };
    this.vrSegments = "over";
    this._vrTiming = null;
    // A downsampled first frame is never drawn outside 3D (isResidentVolumeFor is false for it): the next activation
    // loads the full volume (from OPFS by then, usually).
    this._planeMovedAt = 0;
    this._planeKey = null;
    const controller = this.controller;
    if (controller.orientationCube) controller.orientationCube.hide();
    controller.setViewerToolMode(controller.getDefaultToolMode());
    // Restore exactly the 2D pan/zoom/rotation/flip the user had before activate() saved it -
    // falling back to a plain reset only if, somehow, activate() never ran (shouldn't happen,
    // since deactivate() itself is a no-op unless this.active was already true).
    if (this._preMprViewerImageState) {
      controller.viewerImageState = this._preMprViewerImageState;
      this._preMprViewerImageState = null;
      controller.applyViewerImageState();
    } else {
      controller.resetViewerImageState();
    }
    // MPR's own last frame is never referenced again once we've left MPR (unlike a 2D render,
    // it's never cached in studyStore.seriesImageCache) - safe to revoke here.
    if (this._lastBlobUrl) {
      URL.revokeObjectURL(this._lastBlobUrl);
      this._lastBlobUrl = null;
    }
    controller.renderCurrentSeriesImage().catch((error) => {
      console.error(error);
      this.controller.setStatusText(error.message || t("Failed to restore image"));
    });
    this._viewChanged();
  }

  // The pane shows a plane, 3D or its stack now: its registration line is said again (none in 3D), whatever happened while
  // it showed the other.
  _viewChanged() {
    if (typeof this.controller.refreshLink === "function") this.controller.refreshLink();
  }

  setView(view) {
    if (!this.active) return;
    // Deliberately NOT gated on buildingVolume (unlike rotate/handleWheel/setWindowLevel/
    // setSlab*, which are incremental drags against an already-visible plane and can wait): this
    // is a discrete "show me this view" click, most likely to land while activate()'s own
    // initial reformat (a cold server-side volume build) is still in flight if the user opened
    // MPR straight into coronal/sagittal and immediately picked a different view. Bailing out
    // here would silently drop that click - the requested view would never get requested at all,
    // even after the volume finishes building - since nothing re-issues it once buildingVolume
    // clears. Issuing the request now is safe: _requestReformat's own sequence-number check
    // already discards activate()'s now-stale response if it resolves after this one.
    // Reset to this view's own default depth/in-plane position rather than keeping wherever
    // wheel-scrolling left this.origin in the previous view - see checkGeometry's own comment
    // (activate()) for why Axial and Coronal/Sagittal need DIFFERENT default origins.
    if (view === MPR_VOLUME_VIEW) {
      if (this.isVolumeRendering()) return Promise.resolve(true);
      const choice = ++this._viewChoices;
      // Resolves with whether 3D shows (applyViewState waits for it).
      const entering = this._enterVolumeRendering().then((shown) => {
        if (shown === null) return false;
        if (!shown && this.active && !this.isVolumeRendering()) {
          // A plane can only come back from the GPU volume (still resident) or the server reformat; with neither
          // (the volume was refused), the pane goes back to the stack rather than label a plane it cannot draw.
          // One that was chosen while the volume loaded stays.
          if (this._canRedrawPlane() && MprController.isMprAvailable(this.controller.selectedSeries, (series, sop) => this.controller.findInstanceMetadataBySop(series, sop))) {
            if (choice === this._viewChoices) this.setView("axial");
          } else this.deactivate();
        }
        this.controller.paintToolbar();
        return shown;
      }).catch((error) => {
        console.warn("[mpr] 3D failed", error);
        return false;
      });
      this.controller.paintToolbar();
      return entering;
    }
    this._viewChoices += 1;
    this._clearVolumeReloadBackoff(); // an explicit action: a failed volume reload may be tried again
    const wasVolume = this.isVolumeRendering();
    this._leaveVolumeRendering();
    if (wasVolume && (!this.gpuMode || this._coarseVolume || !this._holdsSelectedVolume())) {
      // The volume never landed (or the context was lost, or it is of images that have changed), or only the
      // downsampled 3D first frame did: planes come from the server until the full volume lands
      // (_applyGpuVolumeTexture turns GPU mode on then).
      this.gpuMode = false;
      // Without a server's plane the pane waits for the volume on, and says so.
      if (this._sourceCanReformat()) {
        this.buildingVolume = false;
        this.controller.$root.find(".viewer-mpr-building").css("display", "none");
        // The 3D render stays on the canvas until the server's plane arrives: hidden meanwhile (cleared when it draws,
        // or the pane goes back to the stack if it fails).
        this._setAwaitingPlane(true);
      }
    }
    this.currentView = view;
    if (MPR_PLANE_VIEWS.includes(view)) this.baseView = view;
    this._baseOrigin = (view === "axial" && this._axialUsesNativeBasis) ? this._axialOrigin : this._centerOrigin;
    this.origin = this._baseOrigin;
    const basis = mprCanonicalBasis(view, this.nativeRowDir, this.nativeColDir);
    this.rowDir = basis.rowDir;
    this.colDir = basis.colDir;
    // Re-fit spacing for the new basis - a coronal/sagittal cross-section generally has a very
    // different physical width/height than axial's, so the spacing that filled the viewport for
    // one won't for the other.
    this.spacingMm = this._computeFitSpacingMm(this.rowDir, this.colDir) || this.spacingMm;
    this._renderCube();
    this.controller.updateViewerToolControls();
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    if (wasVolume) this.controller.paintToolbar();
  }

  // Reset plane: the standard view the plane last started from (rotation, Match plane and depth undone), at its
  // default depth. A no-op in 3D (Reset view resets the camera there).
  resetPlane() {
    if (!this.active || this.isVolumeRendering()) return;
    this.setView(MPR_PLANE_VIEWS.includes(this.baseView) ? this.baseView : "axial");
  }

  // Called (via ViewportController.scheduleViewportRender) whenever this pane's own
  // .viewport-area is resized - e.g. the layout changing (1x1/1x2/2x2) or the browser window
  // resizing. (#viewer-tool-settings used to grow/shrink in flow and resize the grid beneath it
  // too when its chevron opened/closed; it's a floating overlay now - see .viewer-tool-settings in
  // app/css/viewer.css - so that no longer triggers a resize here at all.) Without this,
  // scheduleViewportRender's own renderCurrentSeriesImage() call (the plain 2D path, which knows
  // nothing about MPR) would fire instead and overwrite the current reformatted plane with a
  // normal 2D render of the selected instance - visually indistinguishable from MPR having
  // snapped back to its default view. Re-fits spacing to the new viewport size and re-requests
  // the SAME plane (rowDir/colDir/origin untouched) rather than resetting to any default.
  handleResize({ settled = true } = {}) {
    if (!this.active || this.buildingVolume) return;
    if (this.isVolumeRendering()) {
      // The camera keeps its zoom (mm per pixel): a bigger pane shows more around the volume.
      if (this.gpuMode && this.gpuRenderer) {
        this.gpuRenderer.resize();
        this._drawGpuVolume(settled ? "full" : "interactive");
      }
      this.controller.updateViewerToolControls();
      return;
    }
    this.spacingMm = this._computeFitSpacingMm(this.rowDir, this.colDir) || this.spacingMm;
    this.controller.updateViewerToolControls();
    if (this._drawsOnGpu()) this.gpuRenderer.resize();
    this._redrawOrRequest({ interpolation: "trilinear", settled });
  }

  // handleResize in the frame of the change, where the volume is here to be drawn from (a plane that the source makes is
  // an <img>, which keeps its shape until the next one is asked for).
  drawAtNewSize({ settled }) {
    if (this._drawsOnGpu()) this.handleResize({ settled });
  }

  _drawsOnGpu() {
    return !!this.gpuRenderer && (this.gpuMode || this._fillsSelectedVolume());
  }

  setWindowLevel(center, width) {
    if (!this.active || this.planesLocked()) return;
    this._useWindow(center, width, true);
    this.controller._updateHudReadouts(null);
    this._redrawOrRequest({ interpolation: "nearest" });
    this._scheduleSettle();
  }

  // The session's window, and the pane's (its HUD). `given`: see the constructor.
  _useWindow(center, width, given) {
    this.windowCenter = center;
    this.windowWidth = width;
    this.windowGiven = !!given;
    this.controller.currentWindowCenter = center;
    this.controller.currentWindowWidth = width;
  }

  // The window of the volume on the GPU (the range of every slice, or the file's) where none was given: again for each
  // volume, as the full one has another range than the downsampled one before it.
  _takeVolumeWindow() {
    const meta = this.gpuRenderer && this.gpuRenderer.volumeMeta;
    if (this.windowGiven || !meta || meta.defaultWindowCenter == null || !(this._holdsSelectedVolume() || this._fillsSelectedVolume())) return;
    if (this.windowCenter === meta.defaultWindowCenter && this.windowWidth === meta.defaultWindowWidth) return;
    this._useWindow(meta.defaultWindowCenter, meta.defaultWindowWidth, false);
    this.controller._updateHudReadouts(null);
  }

  // Thick-slab MPR: samples multiple depths spanning `mm` (centered on the current plane) and
  // combines them per slabProjection, instead of an infinitely-thin single plane - e.g. a 20mm
  // MIP slab makes a thin vessel visible even when it only crosses the exact center plane at one
  // point. 0 (the default) is a thin plane, matching the original single-voxel-thick behavior.
  setSlabThickness(mm) {
    if (!this.active || this.planesLocked() || this.isVolumeRendering()) return;
    const clamped = Math.max(0, Math.min(50, Number(mm) || 0));
    this.slabThicknessMm = clamped;
    this.controller._updateMprDepthHud(); // the image line says the slab
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // How slabThicknessMm's samples combine into one pixel - ignored server-side (but still sent)
  // only while slabThicknessMm is 0; ignored entirely by _requestReformat's payload in that case.
  setSlabProjection(projection) {
    if (!this.active || this.planesLocked() || this.isVolumeRendering()) return;
    if (!["mip", "minip", "average"].includes(projection)) return;
    this.slabProjection = projection;
    this.controller._updateMprDepthHud();
    if (this.slabThicknessMm > 0) this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // ---- Interaction ----

  // Called from ViewportController's own drag handling (viewerToolMode === "mpr-rotate") AND
  // from the orientation-cube widget's own drag handle - both drive the same rotation.
  // Direction (the OsiriX / Horos / syngo / Vitrea convention): the object follows the cursor like a ball under the
  // hand - drag right and its front turns right, drag up and it turns up. The basis is the camera, so turning the object
  // by +a about the screen's vertical is turning the camera by +a about colDir (screen down): a point in front of the
  // plane then moves +x on screen. Pitch keeps its old sign (it was already right); yaw had the camera's sign, so the
  // object turned against the drag.
  handleDragMove(deltaX, deltaY) {
    if (!this.active || this.planesLocked()) return;
    const yawDeg = deltaX * MPR_ROTATE_SENSITIVITY_DEG_PER_PX;
    const pitchDeg = -deltaY * MPR_ROTATE_SENSITIVITY_DEG_PER_PX;
    this.rotate(yawDeg, pitchDeg);
  }

  // A simple trackball: horizontal drag spins the plane around its own current "vertical" axis
  // (colDir), vertical drag around its own current "horizontal" axis (rowDir) - rotating each
  // vector around the OTHER (perpendicular) axis keeps them orthonormal at every step without
  // needing quaternions, and composes correctly across many small incremental calls.
  rotate(yawDeg, pitchDeg) {
    if (!this.active || this.planesLocked()) return;
    this.rowDir = mprNormalize(mprRotateAboutAxis(this.rowDir, this.colDir, yawDeg));
    this.colDir = mprNormalize(mprRotateAboutAxis(this.colDir, this.rowDir, pitchDeg));
    if (!this.isVolumeRendering()) this.currentView = "oblique";
    this._renderCube();
    this.controller._updateOrientationHud();
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "nearest" });
    this._scheduleSettle();
  }

  handleWheel(deltaY) {
    if (!this.active || this.planesLocked()) return;
    // 3D: the wheel zooms the camera (wheel up = closer).
    if (this.isVolumeRendering()) {
      this.zoomVolumeBy(deltaY > 0 ? 1 / VR_ZOOM_STEP : VR_ZOOM_STEP);
      return;
    }
    const normal = mprNormalize(mprCross(this.rowDir, this.colDir));
    const direction = deltaY > 0 ? 1 : -1;
    const candidateOrigin = mprAdd(this.origin, mprScale(normal, direction * this.spacingMm));
    // Clamp at the volume's own boundary along this normal (0%/100% in getDepthPosition's own
    // terms) - without this, wheel-scroll could move the plane arbitrarily far past the actual
    // volume, into the region the shader's own out-of-bounds check (gpu-volume-renderer.js)
    // correctly renders as black - not a rendering bug, but a pointless dead zone to scroll
    // through blindly with no content and no indication you've left the volume.
    if (this._centerOrigin) {
      const extentMm = this._projectedExtentMm(normal);
      if (extentMm > 0) {
        const offsetMm = mprDot(mprSub(candidateOrigin, this._centerOrigin), normal);
        if (Math.abs(offsetMm) > extentMm / 2) return;
      }
    }
    this.origin = candidateOrigin;
    this.controller._updateMprDepthHud();
    this._renderCube();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // Cross-pane linked "scroll": moves this plane's DEPTH (position along its own
  // normal) to match `patientPoint`'s position along that same normal, without touching the
  // in-plane framing (rowDir/colDir or the in-plane component of origin) - i.e. this pane keeps
  // its own orientation/crop, it just tracks the anatomic position another linked pane is
  // currently showing. Mirrors handleWheel's own volume-boundary clamp so a linked pane can't be
  // pushed further than manual scrolling could take it.
  //
  // `patientPoint` is in THIS series' frame (a registered prior's point was converted by
  // PaneLinkController). A point beyond the volume by more than one spacing (a prior that
  // does not cover it) leaves the plane where it is and returns false - the caller shows "outside
  // this series" - instead of silently pinning the plane to the last slice; just past the edge
  // still clamps onto it. -> true when the plane moved (or did not need to), false when outside.
  setDepthFromPatientPoint(patientPoint) {
    // 3D has no plane to put at a depth: linking is off there.
    if (!this.active || this.planesLocked() || !this.origin || this.isVolumeRendering()) return undefined;
    const normal = mprNormalize(mprCross(this.rowDir, this.colDir));
    const currentDepth = mprDot(this.origin, normal);
    const targetDepth = mprDot(patientPoint, normal);
    let candidateOrigin = mprAdd(this.origin, mprScale(normal, targetDepth - currentDepth));
    if (this._centerOrigin) {
      const extentMm = this._projectedExtentMm(normal);
      if (extentMm > 0) {
        const offsetMm = mprDot(mprSub(candidateOrigin, this._centerOrigin), normal);
        if (Math.abs(offsetMm) > extentMm / 2 + Math.max(this.spacingMm || 0, 1)) return false;
        if (Math.abs(offsetMm) > extentMm / 2) {
          const clampedOffsetMm = Math.sign(offsetMm) * (extentMm / 2);
          candidateOrigin = mprAdd(candidateOrigin, mprScale(normal, clampedOffsetMm - offsetMm));
        }
      }
    }
    this.origin = candidateOrigin;
    this.controller._updateMprDepthHud();
    this._renderCube();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    return true;
  }

  // "Match plane": show exactly this plane (patient LPS in THIS series' frame: the reference
  // pane's plane mapped through the registration by the caller) - origin, row and column direction
  // as given, so a registered prior shows the current's oblique plane, rotation included.
  setPlane({ origin, rowDir, colDir }) {
    if (!this.active || !origin || !rowDir || !colDir) return false;
    this.rowDir = mprNormalize(rowDir);
    // Re-orthogonalise the column against the row (a matrix with a little scale/shear).
    const normal = mprNormalize(mprCross(this.rowDir, colDir));
    this.colDir = mprNormalize(mprCross(normal, this.rowDir));
    this.origin = origin;
    this.currentView = "oblique";
    this.spacingMm = this._computeFitSpacingMm(this.rowDir, this.colDir) || this.spacingMm;
    this._renderCube();
    this.controller.updateViewerToolControls();
    this.controller._updateMprDepthHud();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    return true;
  }

  // Linked-scroll fallback - moves depth to `fraction` (0..1, same contract
  // getDepthPosition().percent/100 reports) of this plane's own extent along its normal, for a
  // SOURCE pane with no resolvable patient-space geometry of its own to report a real anatomic
  // point from (see ViewportController.getStackPositionFraction/applyLinkedScrollFraction) -
  // exactly getDepthPosition()'s own formula solved in reverse.
  setDepthFromFraction(fraction) {
    if (!this.active || this.planesLocked() || !this._centerOrigin || !this.origin || this.isVolumeRendering()) return;
    const normal = mprNormalize(mprCross(this.rowDir, this.colDir));
    const extentMm = this._projectedExtentMm(normal);
    if (!(extentMm > 0)) return;
    const clamped = Math.max(0, Math.min(1, fraction));
    // Delta-along-normal-only, like setDepthFromPatientPoint - never recenter the in-plane
    // (rowDir/colDir) component of origin, only its position along the normal.
    const targetDepth = mprDot(this._centerOrigin, normal) + (clamped - 0.5) * extentMm;
    const currentDepth = mprDot(this.origin, normal);
    this.origin = mprAdd(this.origin, mprScale(normal, targetDepth - currentDepth));
    this.controller._updateMprDepthHud();
    this._renderCube();
    this._redrawOrRequest({ interpolation: "trilinear", settled: true });
  }

  // -1 (one volume boundary along the current plane's normal) .. 0 (center) .. +1 (the other
  // boundary) - see OrientationCube.render's own depthFraction param.
  _orientationCubeDepthFraction() {
    const depth = this.getDepthPosition({ shown: true });
    return depth ? (depth.percent / 100) * 2 - 1 : 0;
  }

  // Where the current plane sits within the volume, along its own normal - "Image 1/140" (the
  // 2D per-instance HUD subtitle, left over from before MPR was activated) has no meaning once
  // reformatting is continuous rather than frame-indexed, so this replaces it (see
  // ViewportController._updateMprDepthHud). Signed mm offset from the volume's own physical
  // center, plus that offset as a percent of the volume's full extent along the same normal
  // (clamped to [0,100] - an oblique/rotated plane's own origin can end up slightly outside the
  // axis-aligned bounding box this is measured against without actually leaving the volume).
  // `shown`: of the plane drawn (the HUD, the cube: with the server reformat, the last plane that arrived), else of the
  // plane asked for (linked scrolling follows that one at once).
  getDepthPosition({ shown = false } = {}) {
    const { rowDir, colDir, origin } = shown ? this._labelPlane() : this;
    if (!rowDir || !colDir || !origin || !this._centerOrigin) return null;
    const normal = mprNormalize(mprCross(rowDir, colDir));
    const extentMm = this._projectedExtentMm(normal);
    if (!(extentMm > 0)) return null;
    const offsetMm = mprDot(mprSub(origin, this._centerOrigin), normal);
    const percent = Math.max(0, Math.min(100, (offsetMm / extentMm + 0.5) * 100));
    return { offsetMm, extentMm, percent };
  }

  // Edge HUD labels for the current oblique plane - same LPS vector->compass-label logic the 2D
  // path's vcComputeOrientationLabels already uses, applied directly to the plane's own
  // rowDir/colDir (MPR has no CSS rotate/flip transform to additionally account for).
  getOrientationLabels() {
    const { rowDir, colDir } = this._labelPlane();
    if (!rowDir || !colDir) return null;
    const negate = (v) => v.map((n) => -n);
    return {
      top: DV.vcOrientationLabelForVector(negate(colDir)),
      right: DV.vcOrientationLabelForVector(rowDir),
      bottom: DV.vcOrientationLabelForVector(colDir),
      left: DV.vcOrientationLabelForVector(negate(rowDir)),
    };
  }

  // The plane the labels describe: the one drawn. On the GPU (and in 3D) that is the current one, drawn at once; with
  // the server reformat it is the last plane that arrived (a view change, rotation or linked move is labelled when its
  // plane comes, never over the previous one).
  _labelPlane() {
    if (this.gpuMode || this.isVolumeRendering() || !this._shownPlane) return { rowDir: this.rowDir, colDir: this.colDir, view: this.currentView, origin: this.origin };
    return this._shownPlane;
  }

  // The view the pane shows ("axial", ... or "3d"): the HUD's and the menu's.
  labelView() {
    return this.isVolumeRendering() ? MPR_VOLUME_VIEW : this._labelPlane().view;
  }

  _renderCube() {
    const cube = this.controller.orientationCube;
    if (!cube) return;
    const { rowDir, colDir } = this._labelPlane();
    cube.render(rowDir, colDir, this._orientationCubeDepthFraction());
  }

  // ---- Network ----

  _clearSettleTimer() {
    if (this._settleTimer) {
      this.controller.win.clearTimeout(this._settleTimer);
      this._settleTimer = null;
    }
  }

  // Guarantees a final, crisp (trilinear) frame lands shortly after the last drag/wheel input,
  // even though live-drag frames themselves are rate-limited/nearest-neighbor for responsiveness.
  // A no-op in GPU mode: every _drawGpuPlane() call is already a full-quality local redraw (the
  // shader always samples trilinear, there's no rate limit to catch up from), so there's nothing
  // to "settle" toward.
  _scheduleSettle() {
    // 3D: a drag draws at interactive quality; the full-quality frame follows once input stops.
    if (this.isVolumeRendering()) {
      if (!this.gpuMode) return;
      this._clearSettleTimer();
      this._settleTimer = this.controller.win.setTimeout(() => {
        this._settleTimer = null;
        if (this.isVolumeRendering() && this.gpuMode) this._drawGpuVolume("full");
      }, MPR_IDLE_SETTLE_MS);
      return;
    }
    if (this.gpuMode) return;
    this._clearSettleTimer();
    // The pane's window's timer (see ViewportController's this.win), like its other render timers.
    this._settleTimer = this.controller.win.setTimeout(() => {
      this._settleTimer = null;
      this._requestReformat({ interpolation: "trilinear", settled: true });
    }, MPR_IDLE_SETTLE_MS);
  }

  // ---- GPU volume-texture path ----
  //
  // The seam every interaction-entry method above routes through instead of calling
  // _requestReformat directly: in GPU mode, a plane/window/slab change is a pure local redraw
  // (no network, no rate limiting, no live/settled distinction - see _scheduleSettle above);
  // otherwise it's exactly today's server round trip, untouched.

  _redrawOrRequest({ interpolation, settled }) {
    if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(this.controller);
    if (this.isVolumeRendering()) {
      // No server path for 3D: nothing to draw until the volume is (again) on the GPU.
      if (this.gpuMode) this._drawGpuVolume(settled ? "full" : "interactive");
      return;
    }
    // A 3D pane of this series may clip at this plane.
    this._notifyPlaneMoved();
    // The volume still going up is drawn as far as it is in (the slices to come draw it again).
    if (this.gpuMode || this._fillsSelectedVolume()) {
      this._drawGpuPlane();
      return;
    }
    this._requestReformat({ interpolation, settled });
  }

  // Lazily creates (or reuses) this pane's single GpuVolumeRenderer, bound to the pane's one
  // <canvas class="viewer-gpu-canvas">. Shared across BOTH the MPR volume path (this class) and
  // the 2D large-image path (viewport-controller.js's renderCurrentSeriesImage) - the two are
  // mutually exclusive for a given pane at any moment (a pane is either showing MPR or a plain
  // instance), so one WebGL2 context per pane is enough, and reusing it avoids the context-count
  // pressure a second context per pane would add in a multi-pane layout. Deliberately does NOT
  // reveal the canvas (see ViewportController.getGpuCanvasElement's own doc) - callers draw into
  // it first, then explicitly show it once painted (_drawGpuPlane does this for the MPR path).
  // The renderer draws through its window's one shared context (gpu-volume-renderer.js GpuSharedContext)
  // and the pane's canvas only receives the result; `?gpuShared=0` gives it its own context again.
  ensureGpuRenderer() {
    const canvas = this.controller.getGpuCanvasElement();
    if (!this.gpuRenderer) {
      this.gpuRenderer = new DV.GpuVolumeRenderer(canvas);
      this.gpuRenderer.onContextLost = () => this._handleGpuContextLost();
      this.gpuRenderer.onContextRestored = () => this._handleGpuContextRestored();
    }
    return this.gpuRenderer;
  }

  // The shared context was lost: every texture this pane drew from is gone. It forgets what it had resident, so
  // the next render goes the usual way (server render / reformat first, then the GPU upgrade); the pane's canvas keeps
  // showing the last image (a 2d canvas keeps its pixels) meanwhile.
  _handleGpuContextLost() {
    const controller = this.controller;
    this._residentVolumeSeriesUid = null;
    this._filling = null;
    // The volume that was going up is gone with the context: so is its "Loading planes" note.
    this._sayLoadingPlanes();
    this._lastPlaneDraw = null;
    this._volumeOutOfDate = false;
    this._forgetCoarseVolume();
    this.gpuMode = false;
    controller._gpuFrameTextureKey = null;
    controller._stackTextureKey = null;
  }

  // The pane's "Building" note; for a series that is still arriving, what is missing (nothing is built before it is whole).
  _showBuilding() {
    this.sayWhatIsMissing();
    this.controller.$root.find(".viewer-mpr-building").css("display", "flex");
  }

  sayWhatIsMissing() {
    const { studyEntry, selectedSeries, source, $root } = this.controller;
    const study = studyEntry && source && typeof source.studyState === "function" ? source.studyState(studyEntry.studyInstanceUID) : null;
    const series = study && selectedSeries ? study.series.get(selectedSeries.seriesInstanceUID) : null;
    const label = $root.find(".viewer-mpr-building-label");
    if (!label.length) return;
    if (this._buildingText === undefined) this._buildingText = label.text();
    label.text(!series || series.done ? this._buildingText : t("Waiting for the series: {complete} of {total} images are here", { complete: series.complete, total: series.total }));
  }

  // What _residentVolumeSeriesUid says of seriesInfo's volume: its series, and the version of its content where it has one
  // (study-store.js contentMark).
  _volumeId(seriesInfo) {
    const uid = seriesInfo.seriesInstanceUID;
    const entry = this.controller.studyEntry;
    return `${uid}${typeof DV.contentMark === "function" && entry ? DV.contentMark(entry.studyInstanceUID, uid) : ""}${this._slicesMark(seriesInfo)}`;
  }

  _volumeSlices(seriesInfo) {
    return mprSlices(this.controller, seriesInfo);
  }

  // Of a scan over time, the slices of the time point that is shown, else null.
  _timeSlices(seriesInfo) {
    const { time } = this.controller;
    return time ? time.volumeSlices(seriesInfo) : null;
  }

  _slicesMark(seriesInfo) {
    return DV.volumeSlicesMark(this._volumeSlices(seriesInfo));
  }

  // The pane shows another time point (time-browse.js goTo): the same plane, camera and window, of its volume. The picture
  // stays until that is here.
  timePointChanged() {
    this._clearVolumeReloadBackoff();
    if (this.windowCenter != null) this._useWindow(this.windowCenter, this.windowWidth, true);
    if (!this.buildingVolume && this.gpuMode) this._drawGpuPlane();
    else if (!this.buildingVolume) this._redrawOrRequest({ interpolation: "trilinear", settled: true });
    this.controller._updateMprDepthHud();
    if (DV.parametricMapPanel) DV.parametricMapPanel.viewChanged();
  }

  // A cine needs the volume on the GPU, also where a server's plane is shown: it is loaded, if nothing did or that failed.
  // -> false once it can't be had.
  needsVolume() {
    const series = this.controller.selectedSeries;
    if (this.gpuMode || !series) return true;
    if (this._volumeReloadFailedUid === this._volumeId(series) && !this._volumeReload) return false;
    this._reloadSelectedVolume();
    return true;
  }

  // Of the time point that was chosen: "shown", "loading", or "failed".
  timePointState() {
    if (!this.gpuMode || this._holdsSelectedVolume()) return "shown";
    const series = this.controller.selectedSeries;
    return series && this._volumeReloadFailedUid === this._volumeId(series) && !this._volumeReload ? "failed" : "loading";
  }

  // The version of each image of the series: what a volume made now is made of.
  _imageMarks(seriesInfo) {
    const entry = this.controller.studyEntry;
    const mark = (sop) => (typeof DV.contentMark === "function" && entry ? DV.contentMark(entry.studyInstanceUID, seriesInfo.seriesInstanceUID, sop) : "");
    return new Map((seriesInfo.instances || []).map(({ sopInstanceUID: sop }) => [sop, mark(sop)]));
  }

  // Images joined the series whose volume this is, and none of those in it changed: MPR and 3D go on with it until the new
  // one is here (reloadVolume); 2D doesn't, it would show an image between two others for the new one.
  keepVolumeMeanwhile(seriesInfo) {
    const [resident, time = ""] = String(this._residentVolumeSeriesUid || "").split("#");
    if (resident.split("@")[0] !== seriesInfo.seriesInstanceUID || (time && `#${time}`) !== this._slicesMark(seriesInfo)) return;
    if (this._residentVolumeSeriesUid === this._volumeId(seriesInfo)) return;
    // One of them is another one now, or was taken back, perhaps while the pane showed an image of the stack.
    const now = this._imageMarks(seriesInfo);
    if (!this._volumeImages || ![...this._volumeImages].every(([sop, mark]) => now.get(sop) === mark)) return;
    this._volumeOutOfDate = true;
    this._residentVolumeSeriesUid = this._volumeId(seriesInfo);
  }

  // The series' images are all here and the volume was made of fewer, or of others: it is made again.
  reloadVolume() {
    this._clearVolumeReloadBackoff();
    this._handleGpuContextLost();
    this._handleGpuContextRestored();
  }

  // Restored: upload again what the pane shows - from OPFS, where every texture it drew was cached.
  _handleGpuContextRestored() {
    const controller = this.controller;
    if (controller.destroyed) return;
    if (this.active && !this.buildingVolume && controller.selectedSeries && DV.resolveGpuRenderMode()) {
      this._loadGpuVolume(controller.selectedSeries).catch((error) => {
        if (controller.destroyed || (error && error.rendererDisposed)) return;
        console.warn("[mpr] volume upload after a context restore failed", error);
        // The pane is blank since its series changed: it must not stay so without a word.
        if (controller.waitsForImage) controller._sayNotHere(t("The view could not be made again: {reason}", { reason: (error && error.message) || t("it failed") }), "failed");
      });
      return;
    }
    if (typeof controller.scheduleViewportRender === "function") controller.scheduleViewportRender();
  }

  // A texture another pane of this window already has (the shared registry; ready, or being uploaded - then
  // waited for) taken into this pane's renderer -> its meta, or null. Never creates a renderer or a context unless the
  // window's shared context already holds the key, so a pane that has drawn nothing on the GPU still has no renderer.
  // `onFilling` (a volume): one another pane is still uploading is taken at once and shown as it fills
  // (gpu-volume-renderer.js uploadVolumeTexture).
  async adoptSharedGpuTexture(kind, key, isWanted, onFilling) {
    const shared = typeof DV.GpuSharedContext !== "undefined" ? DV.GpuSharedContext.existingFor(this.controller.getGpuCanvasElement()) : null;
    if (!shared || !shared.registry.get(key)) return null;
    return this.ensureGpuRenderer().adoptSharedTexture(kind, key, { isWanted, onFilling });
  }

  // ---- A volume shown while it goes up ----
  // The renderer's volume slot takes a volume as soon as its texture exists (uploadVolumeTexture's onFilling), and the
  // layers that are in grow from the one the pane looks at. Meanwhile the plane is drawn as far as it is in (the rest is
  // background), and a plane that lies wholly in what is in is the plane itself: an axial pane of the native stack shows
  // its slice at once. The pane counts as showing its content (showsPartialPlane) only then. gpuMode turns on once the
  // volume is whole, as before.

  // -> onFilling for a load of seriesInfo's volume (volumeId), or undefined where it isn't shown while it fills (3D: its
  // ray caster has no use for half a volume; it has the downsampled first frame).
  _fillingHandler(seriesInfo, volumeId, stillRelevant) {
    if (this.isVolumeRendering()) return undefined;
    return (meta) => {
      const renderer = this.gpuRenderer;
      if (!renderer || renderer.volumeMeta !== meta || !("filled" in meta)) return;
      // The slot holds this one from now on, not the one before (whatever was resident is gone from it).
      this._residentVolumeSeriesUid = null;
      this._coarseVolume = false;
      this._coarseSeriesUid = null;
      this._filling = { volumeId, meta };
      if (!stillRelevant() || !this.active || this.isVolumeRendering() || !meta.filled) return;
      if (this._volumeId(this.controller.selectedSeries || seriesInfo) !== volumeId) return;
      // A plane wholly in is not drawn again as more comes (it is the same picture); one still partial at most every
      // MPR_FILLING_REDRAW_MS (each draw costs the page a frame), and once more when it is all in.
      const partial = this.showsPartialPlane();
      const drawn = this._fillingDrawn;
      if (drawn && drawn.meta === meta) {
        if (!drawn.partial) return;
        if (partial && mprNow() - drawn.at < MPR_FILLING_REDRAW_MS) return;
      }
      this._fillingDrawn = { meta, partial, at: mprNow() };
      if (!this._fillingSized) {
        renderer.resize();
        this._fillingSized = true;
      }
      this._drawGpuPlane();
      this._stackStandsIn = false;
      this._sayLoadingPlanes();
      this._setAwaitingPlane(false);
      this._refreshOrientation();
      // What is shown may be whole now: the load events look again.
      if (this.controller.onPainted) this.controller.onPainted();
    };
  }

  // Whether the volume the slot holds is the selected series' one being filled.
  _fillsSelectedVolume() {
    const series = this.controller.selectedSeries;
    return !!(this._filling && series && this.gpuRenderer && this.gpuRenderer.volumeMeta === this._filling.meta &&
      "filled" in this._filling.meta && this._filling.volumeId === this._volumeId(series));
  }

  // Whether the pane's planes are drawn from the selected series' volume while it still goes up: the pane says so
  // ("Loading planes"), and the planes can't be moved, as while the volume is built. Partial planes are drawn meanwhile.
  fillingPlanes() {
    return this.active && !this.isVolumeRendering() && this._fillsSelectedVolume();
  }

  // Whether what the pane shows is drawn from the volume by the GPU: the segmentations and maps are in that picture itself. Not only
  // in gpuMode: also a plane that is there while the volume still goes up.
  showsVolume() {
    return this.active && (this.gpuMode || (this.fillingPlanes() && !!this._fillingDrawn && this._fillingDrawn.meta === this._filling.meta));
  }

  // What is drawn over the images changed while the volume goes up: a plane that was drawn whole is drawn again with what comes next,
  // at the latest once the volume is whole.
  drawAgainWhileFilling() {
    this._lastPlaneDraw = null;
    if (this._fillingDrawn) this._fillingDrawn.partial = true;
  }

  // Whether the plane can't be moved, scrolled, thickened or windowed now: its volume is built or still going up.
  planesLocked() {
    return this.buildingVolume || this.fillingPlanes();
  }

  // The pane's note while its planes are drawn from a volume still going up; gone once it is whole (unless it is built).
  _sayLoadingPlanes() {
    const $root = this.controller.$root;
    const note = $root.find(".viewer-mpr-building");
    if (this.fillingPlanes()) {
      const label = $root.find(".viewer-mpr-building-label");
      if (label.length) {
        if (this._buildingText === undefined) this._buildingText = label.text();
        label.text(mprLoadingPlanesText());
      }
      note.css("display", "flex");
    } else if (!this.buildingVolume) note.css("display", "none");
  }

  // A load of volumeId's volume is over (whole, or not taken): it stops being the one filling, unless a newer load of the
  // pane has taken its place meanwhile.
  _endFilling(volumeId) {
    if (!this._filling || this._filling.volumeId !== volumeId) return;
    this._filling = null;
    this._sayLoadingPlanes();
  }

  // Whether the pane draws a plane of a volume still going up that isn't all in yet: not its content yet.
  showsPartialPlane() {
    if (!this.active || this.isVolumeRendering() || !this._fillsSelectedVolume()) return false;
    const meta = this._filling.meta;
    // Nothing of it drawn yet: the stack's image of the plane is still what the pane shows, else nothing.
    if (!meta.filled) return !this._stackStandsIn;
    const [lo, hi] = meta.filled;
    const [zMin, zMax] = this._planeLayers(meta);
    return !(zMin >= lo - 1e-3 && zMax <= hi + 1e-3);
  }

  // Whether the pane shows the stack's image of the plane it is to show now: an axial plane in the native basis is at
  // image 1 (checkGeometry's axialOriginHint), the stack's own framing (both fit the image to the pane) and window.
  _stackShowsPlane() {
    const c = this.controller;
    if (this.currentView !== "axial" || !this._axialUsesNativeBasis || this.origin !== this._axialOrigin || this.slabThicknessMm > 0) return false;
    const at = c.time && c.time.place();
    if (at ? at.k !== 0 : c.selectedSeriesImageIndex !== 0 || c.selectedFrameIndex > 0) return false;
    if (c.$root.hasClass("mpr-awaiting-plane")) return false;
    // A series still arriving has no volume yet: the pane waits for it, and says what is missing.
    const { studyEntry, selectedSeries, source } = c;
    const study = studyEntry && source && typeof source.studyState === "function" ? source.studyState(studyEntry.studyInstanceUID) : null;
    const series = study && selectedSeries ? study.series.get(selectedSeries.seriesInstanceUID) : null;
    if (series && !series.done) return false;
    try {
      return !!c.showsItsContent;
    } catch (error) {
      return false;
    }
  }

  // The layers of `meta`'s volume ([first, last] texel z, within the volume) that the plane on screen reaches: its
  // corners and, with a slab, its thickness.
  _planeLayers(meta) {
    const view = this.controller.getViewportSize();
    const halfW = ((view.width || 0) / 2) * this.spacingMm;
    const halfH = ((view.height || 0) / 2) * this.spacingMm;
    const rowDir = mprNormalize(this.rowDir);
    const colDir = mprNormalize(this.colDir);
    const along = (point) => mprDot(mprSub(point, meta.origin), meta.normalDir) / Math.max(meta.sliceSpacingMm || 1, 1e-6);
    const zs = [];
    for (const a of [-halfW, halfW]) for (const b of [-halfH, halfH]) zs.push(along(mprAdd(mprAdd(this.origin, mprScale(rowDir, a)), mprScale(colDir, b))));
    const slab = this.slabThicknessMm > 0 ? (this.slabThicknessMm / 2) * Math.abs(mprDot(mprNormalize(mprCross(rowDir, colDir)), meta.normalDir)) / Math.max(meta.sliceSpacingMm || 1, 1e-6) : 0;
    const clamp = (z) => Math.min(meta.depth - 1, Math.max(0, z));
    return [clamp(Math.min(...zs) - slab), clamp(Math.max(...zs) + slab)];
  }

  // The layer of a volume (its texture meta) that the plane on screen goes through at its centre: where its upload begins.
  _focusLayer(texture) {
    if (!texture || !Array.isArray(texture.origin) || !Array.isArray(texture.normalDir) || !Array.isArray(this.origin)) return 0;
    const z = mprDot(mprSub(this.origin, texture.origin), texture.normalDir) / Math.max(texture.sliceSpacingMm || 1, 1e-6);
    return Number.isFinite(z) ? Math.min(Math.max(0, (texture.depth || 1) - 1), Math.max(0, Math.round(z))) : 0;
  }

  // Draws the current plane state and THEN reveals the canvas - never the other way around, so
  // a background volume upgrade landing (or a fresh MPR activation reusing an already-resident
  // volume) never shows a blip of stale/blank content before the correct plane appears. Safe to
  // call on every interactive redraw too (rotate/scroll/W-L drag, via _redrawOrRequest) - the
  // canvas is normally already visible by then, so showGpuCanvas() is just a harmless no-op.
  _drawGpuPlane() {
    if (!this.gpuRenderer) return;
    if (!this._holdsSelectedVolume() && !this._fillsSelectedVolume()) return this._reloadSelectedVolume();
    this._takeVolumeWindow();
    if (this.isVolumeRendering()) {
      // Another time point while the reader turns the volume: at the quality of the turn, which ends in a full one.
      this._drawGpuVolume(this._settleTimer ? "interactive" : "full");
      return;
    }
    const view = this.controller.getViewportSize();
    const fusion = this._fusionParams();
    const segments = DV.segmentsForVolume ? DV.segmentsForVolume(this.controller, fusion) : null;
    this.gpuRenderer.drawPlane({
      origin: this.origin,
      rowDir: this.rowDir,
      colDir: this.colDir,
      spacingMm: this.spacingMm,
      viewWidth: view.width,
      viewHeight: view.height,
      windowCenter: this.windowCenter,
      windowWidth: this.windowWidth,
      slabThicknessMm: this.slabThicknessMm,
      slabProjection: this.slabProjection,
      fusion,
      segments,
    });
    if (DV.tellMapsInVolume) DV.tellMapsInVolume(this.controller, segments);
    // What the pane shows now: _applyGpuVolumeTexture doesn't draw it again when it is this volume's, whole.
    const canvas = this.gpuRenderer.canvas;
    this._lastPlaneDraw = { meta: this.gpuRenderer.volumeMeta, whole: !this.showsPartialPlane(), width: canvas && canvas.width, height: canvas && canvas.height };
    this.controller.showGpuCanvas();
  }

  // Whether the renderer's one volume is the selected series' (the full one, or 3D's downsampled first frame): a draw
  // of any other would show that series' anatomy under this series' title, letters and cube.
  _holdsSelectedVolume() {
    const series = this.controller.selectedSeries;
    const uid = series && series.seriesInstanceUID;
    if (!uid) return false;
    return this._coarseVolume ? this._coarseSeriesUid === `${uid}${this._slicesMark(series)}` : this._residentVolumeSeriesUid === this._volumeId(series);
  }

  // Nothing drawn: the selected series' volume is loaded (once at a time) and drawn when it lands.
  // A reload that failed is not tried again on every draw: after VOLUME_RELOAD_BACKOFF_MS, or on the next explicit
  // action (activate, a view change: _clearVolumeReloadBackoff).
  _reloadSelectedVolume() {
    const series = this.controller.selectedSeries;
    // One at a time: the reader who goes through the time points gets the one they stop at next, not each they passed.
    if (!this.active || !series || this._volumeReload) return;
    const uid = this._volumeId(series);
    if (this._volumeReloadFailedUid === uid && mprNow() - this._volumeReloadFailedAt < MPR_VOLUME_RELOAD_BACKOFF_MS) return;
    this._volumeReload = uid;
    this._loadGpuVolume(series, { showFilling: !this._timeSlices(series) }).then(() => {
      if (this._volumeReloadFailedUid === uid) this._clearVolumeReloadBackoff();
    }, (error) => {
      console.warn("[mpr] the series' GPU volume did not reload", error);
      this._volumeReloadFailedUid = uid;
      this._volumeReloadFailedAt = mprNow();
    }).finally(() => {
      if (this._volumeReload !== uid) return;
      this._volumeReload = null;
      const now = this.controller.selectedSeries;
      if (this.active && now && this._volumeId(now) !== uid && !this._holdsSelectedVolume() && !this._fillsSelectedVolume()) this._reloadSelectedVolume();
      if (this.active && this.controller.time) this.controller._updateMprDepthHud();
    });
  }

  _clearVolumeReloadBackoff() {
    this._volumeReloadFailedUid = null;
    this._volumeReloadFailedAt = 0;
  }

  // The pane's colour map / fused overlay (fusion.js PaneFusion) for a plane draw, or null (a plain plane).
  _fusionParams() {
    const fusion = this.controller._fusion;
    return fusion && typeof fusion.drawParams === "function" ? fusion.drawParams() : null;
  }

  // Pure network fetch, no side effects - deliberately separate from applying the result (see
  // _applyGpuVolumeTexture) so _loadGpuVolume can check staleness AFTER the await but BEFORE
  // touching the renderer, which matters for the background full-resolution pass: applying a
  // response that arrived after the user already left MPR would upload into a stale/hidden
  // canvas, exactly the risk progressive loading introduces that the single-fetch (Phase 5) path
  // never had to guard against.
  _fetchGpuVolumeTexture(seriesInfo, targetMaxDim, { priority, slices = this._volumeSlices(seriesInfo) } = {}) {
    const controller = this.controller;
    const payload = {
      studyInstanceUID: controller.studyEntry.studyInstanceUID,
      seriesInstanceUID: seriesInfo.seriesInstanceUID,
      clientCapabilities: {
        webgl2: this.gpuCaps.webgl2,
        maxTextureSize: this.gpuCaps.maxTextureSize,
        max3DTextureSize: this.gpuCaps.max3DTextureSize,
      },
      targetMaxDim,
    };
    if (priority) payload.priority = priority;
    Object.assign(payload, DV.volumeSlicesPayload(slices));
    return controller.source.wsRequest("studies.mprVolumeTexture", payload);
  }

  // Uploads+seeds-window-level+draws an already-fetched texture response, and flips this pane
  // into GPU mode - the shared tail _loadGpuVolume runs through whether that's a blocking
  // ?render=client load or the normal background upgrade after a fast server-side first paint
  // (see activate()). gpuMode flipping HERE, not in activate(), is what makes the upgrade
  // "land": _redrawOrRequest's existing gpuMode branch picks up every following interaction
  // automatically the moment this resolves, with no other state to reconcile.
  // `draw` decides WHAT gets painted once the upload lands - defaults to _drawGpuPlane() (this
  // pane's own current MPR plane state: origin/rowDir/colDir/window), correct only when this is
  // actually an active MPR session (activate() has run and set that state). The plain-2D
  // background-upgrade path (ViewportController._performGpuUpgrade) is NOT an MPR session - it
  // passes its own callback (drawInstanceAsPlaneFromVolume) instead, since this.origin/rowDir/
  // colDir may be stale or never set at all if MPR was never activated this pane's lifetime.
  // `stillRelevant` (from _loadGpuVolume): checked again once the upload is done; when the pane moved on meanwhile (a
  // series switch, MPR left) the volume stays in the renderer, known as its series', but nothing is drawn, GPU mode
  // and the HUD are left alone, and it returns null.
  async _applyGpuVolumeTexture(seriesInfo, response, draw, stillRelevant, showFilling = true) {
    const controller = this.controller;
    // Reflects "the client now has this series' lossless volume available" - unconditional, not
    // gated on response.volumeBuilt (which only means "the SERVER just built it fresh this
    // call"; false both when reusing an already-resident server-side volume and when loading
    // from this client's own OPFS cache - either way the volume is genuinely available now, just
    // without a fresh build time to report).
    controller.studyStore.setSeriesVolumeBuilt(seriesInfo, response.volumeBuilt ? response.volumeBuildMs : null);
    // The lossless volume now covers every instance in the series - the lossy JPEG cache for
    // them is redundant, reclaim it (see study-store.js's purgeLossyFramesForSeries own doc).
    DV.purgeLossyFramesForSeries(seriesInfo);

    const renderer = this.ensureGpuRenderer();
    const cacheKey = this._gpuVolumeCacheKey(seriesInfo);
    const volumeId = this._volumeId(seriesInfo);
    const images = this._imageMarks(seriesInfo);
    // `response.adopted`: the volume another pane of this window holds, already in this renderer.
    // In MPR (whoever asked for the volume: the pane draws its plane either way) it is shown as it goes up.
    const onFilling = this.active && stillRelevant && showFilling ? this._fillingHandler(seriesInfo, volumeId, stillRelevant) : undefined;
    this._fillingSized = false;
    let volumeMeta;
    try {
      volumeMeta = response.adopted || await renderer.uploadVolumeTexture(response.texture, response.dataBytes, {
        textureKey: cacheKey,
        isWanted: stillRelevant,
        onFilling,
        focusLayer: onFilling ? this._focusLayer(response.texture) : undefined,
        onDecoded: (samples, effectiveIntercept) =>
          this._cacheDecodedGpuVolumeTexture(cacheKey, response.texture, samples, effectiveIntercept),
      });
    } finally {
      // Whole now, never shown while it filled, or failed (a lost context, a GL error): no "Loading planes" outlives the
      // load, unless another load of the pane fills the slot now.
      this._endFilling(volumeId);
    }
    // Not taken (the pane moved on before it was bound): the renderer still holds what it had.
    if (!volumeMeta) return null;
    // The full volume replaced a downsampled 3D first frame: planes, 2D and the probe may use it now.
    this._coarseVolume = false;
    this._coarseSeriesUid = null;
    this._residentVolumeSeriesUid = volumeId;
    this._volumeImages = images;
    this._volumeOutOfDate = false;
    if (stillRelevant && !stillRelevant()) return null;
    // The plane on screen is already this volume's, whole (drawn as it filled, or by the other load of this pane that
    // waited for the same upload): not drawn again.
    renderer.resize();
    const last = this._lastPlaneDraw;
    const drawnWhole = this.active && !this.isVolumeRendering() && !!last && last.meta === volumeMeta && last.whole &&
      last.width === renderer.canvas.width && last.height === renderer.canvas.height;
    this.gpuMode = true;
    // Which series' volume is actually resident right now - checked by
    // ViewportController.renderCurrentSeriesImage (via isResidentVolumeFor) to decide whether
    // plain 2D browsing can redraw locally instead of re-fetching a per-instance texture. Set
    // here regardless of which flow (MPR activation or plain-2D upgrade) triggered the upload -
    // either way, this pane's GPU renderer now genuinely holds this series' volume.
    this._residentVolumeSeriesUid = volumeId;

    // The volume's window, unless one was given (also one that the reader set on a server plane while this loaded).
    // Only in MPR and 3D: a plain 2D draw below resolves its own window.
    if (this.active) this._takeVolumeWindow();

    // The pane is in MPR or 3D: that view is drawn again here, whoever asked for the volume (the plain 2D upgrade's
    // own draw does nothing then, and the resize above cleared the canvas).
    if (!drawnWhole) (this.active || !draw ? () => this._drawGpuPlane() : draw)();
    if (this.active) {
      this._stackStandsIn = false;
      this._setAwaitingPlane(false);
      // The GPU plane is now the one shown: the labels, cube and depth follow it, not a server plane still pending.
      this._refreshOrientation();
      if (controller.time) controller._updateMprDepthHud(); // the time point is here
    }
    // In MPR the reader may switch to 3D next: compile the ray caster while the browser is idle, so the switch
    // does not wait for it.
    if (this.active && !this.isVolumeRendering() && typeof renderer.prepareVolumeRender === "function") {
      const win = controller.win || window;
      const warm = () => { try { renderer.prepareVolumeRender(); } catch (error) { console.warn("[mpr] 3D shader warm-up failed", error); } };
      if (typeof win.requestIdleCallback === "function") win.requestIdleCallback(warm, { timeout: 2000 });
    }
    const lossySourceTransferSyntaxUid = this._findLossySourceTransferSyntax(seriesInfo);
    controller.updateQualityHud(DV.classifyDisplayQuality({
      mode: "client",
      lossless: volumeMeta.lossless,
      downsampled: volumeMeta.downsampled,
      sourceIsLossy: lossySourceTransferSyntaxUid != null,
    }));
    return volumeMeta;
  }

  // Whether THIS pane's GPU renderer currently holds seriesInfo's own volume, resident and ready
  // for a zero-network plane redraw (see drawInstanceAsPlaneFromVolume) - checked by
  // ViewportController.renderCurrentSeriesImage before falling back to a per-instance texture
  // fetch or a server-side render.
  isResidentVolumeFor(seriesInfo) {
    return !!(this.gpuRenderer && this.gpuRenderer.volumeMeta && seriesInfo && (this.active || !this._volumeOutOfDate) &&
      this._residentVolumeSeriesUid === this._volumeId(seriesInfo));
  }

  // Renders a single 2D instance's own native slice as a plane through the resident volume
  // texture - lets plain 2D browsing of a volumetric series ride the exact same zero-refetch-
  // per-slice mechanism MPR itself uses, once the background volume upgrade has landed, WITHOUT
  // activating full MPR (this.active/rowDir/origin/toolbar mode/orientation cube are all
  // untouched - this is a one-shot stateless draw, not an MPR session). Returns null (caller
  // should fall back to the per-instance texture path) if the volume isn't resident yet or this
  // instance's own geometry can't be resolved from already-fetched metadata.
  drawInstanceAsPlaneFromVolume(seriesInfo, sopInstanceUID, windowCenter, windowWidth) {
    const renderer = this.gpuRenderer;
    if (!renderer || !renderer.volumeMeta || !MprController.drawsImagesFromVolume(seriesInfo)) return null;
    // One instance of many frames (an enhanced volume): its plane is per frame, the 2D frame path draws it.
    if (DV.getSeriesImageInstances(seriesInfo).length < 2) return null;
    const geometry = this.checkGeometry(seriesInfo);
    if (!geometry) return null;
    const metadata = this.controller.findInstanceMetadataBySop(seriesInfo.seriesInstanceUID, sopInstanceUID);
    const inPlaneCenterOffset = computeInPlaneCenterOffset(metadata, geometry.rowDir, geometry.colDir);
    const layer = seriesInfo.volumeLayers.get(sopInstanceUID);
    if (layer === undefined || !inPlaneCenterOffset) return null;
    const volume = renderer.volumeMeta;
    // Another volume than its images make (a source's own, or one made smaller): none of them is drawn from it.
    const isOfImages = !volume.downsampled && volume.depth === seriesInfo.volumeLayers.size &&
      volume.width === Number(metadata.Columns) && volume.height === Number(metadata.Rows);
    if (!isOfImages) {
      seriesInfo.volumeLayers = null;
      return null;
    }
    // Through the middle of the image's layer: at the image's own position, which may be a hair off, its neighbour's pixels
    // would be mixed in.
    const origin = mprAdd(mprAdd(volume.origin, mprScale(volume.normalDir, layer * volume.sliceSpacingMm)), inPlaneCenterOffset);
    // The image's own pixels, fitted into the pane as its other pictures are (its texture, its rendered image): the
    // overlays, the measurements and the probe all take the pane for those Columns x Rows square pixels.
    const [rowSpacingMm, spacingMm] = DV.splitDicomMultiValue(metadata.PixelSpacing).map(Number);

    const resolvedWindowCenter = windowCenter != null ? windowCenter : renderer.volumeMeta.defaultWindowCenter;
    const resolvedWindowWidth = windowWidth != null ? windowWidth : renderer.volumeMeta.defaultWindowWidth;

    renderer.resize();
    renderer.drawPlane({
      origin, rowDir: geometry.rowDir, colDir: geometry.colDir, spacingMm, rowSpacingMm,
      viewWidth: Number(metadata.Columns), viewHeight: Number(metadata.Rows),
      windowCenter: resolvedWindowCenter, windowWidth: resolvedWindowWidth,
      slabThicknessMm: 0, slabProjection: "mip",
      fusion: this._fusionParams(),
    });
    return {
      windowCenter: resolvedWindowCenter,
      windowWidth: resolvedWindowWidth,
      lossless: renderer.volumeMeta.lossless,
      downsampled: renderer.volumeMeta.downsampled,
    };
  }

  // The first lossy DICOM transfer syntax UID found across the series' image instances (see
  // src/viewer/lib/utils.js's lossySourceSyntax), or null if none are lossy - checked across every
  // instance, not just the first, since nothing guarantees a series is internally consistent,
  // though in practice it always is. Returns the actual UID (not just a boolean) so the HUD
  // tooltip can name it, not just say "a lossy transfer syntax". Cheap enough to call once per
  // texture apply (fires once or twice per MPR activation thanks to progressive loading/caching,
  // never per-interaction).
  _findLossySourceTransferSyntax(seriesInfo) {
    const controller = this.controller;
    for (const image of DV.getSeriesImageInstances(seriesInfo)) {
      const metadata = controller.findInstanceMetadataBySop(image.seriesInstanceUID, image.sopInstanceUID);
      const lossy = DV.lossySourceSyntax(metadata);
      if (lossy) return lossy;
    }
    return null;
  }

  // Client-side OPFS cache key for a series' full-resolution volume texture - study/series only
  // (no window/level or plane basis, since the raw texture is unwindowed and reused for every
  // plane/W-L the pane ever draws). Deliberately caches ONLY the full-resolution pass, not the
  // coarse one - the coarse pass is cheap enough to regenerate on demand, and a cache hit here
  // skips the progressive two-stage fetch entirely (see _loadGpuVolume), which is strictly
  // better than showing coarse-then-full again for a series already fully fetched once.
  _gpuVolumeCacheKey(seriesInfo) {
    return this.volumeKeyOf(seriesInfo, this._volumeSlices(seriesInfo));
  }

  // The same of the volume of `slices` of the series (null: all of them), also one that the pane doesn't show.
  volumeKeyOf(seriesInfo, slices) {
    return `${DV.getGpuVolumeCacheKey(this.controller.studyEntry.studyInstanceUID, seriesInfo.seriesInstanceUID)}${DV.volumeSlicesMark(slices)}`;
  }

  // That volume's payload, {texture, dataBytes}: out of the browser's cache or from the source. Nothing of the pane changes
  // (time-volumes.js loads ahead with it). `isCached`: whether the browser's cache gets it.
  async fetchVolume(seriesInfo, slices, { isCached = true } = {}) {
    const key = this.volumeKeyOf(seriesInfo, slices);
    const cached = await this._getCachedGpuVolumeTexture(key, seriesInfo);
    if (cached) return { texture: cached.meta, dataBytes: cached.dataBytes };
    return this.controller.studyStore.dedupedGpuFetch(
      key,
      () => this._fetchGpuVolumeTexture(seriesInfo, this.gpuCaps.max3DTextureSize, { slices }),
      (response) => (isCached ? this._cacheGpuVolumeTexture(key, response) : Promise.resolve()),
    );
  }

  async _getCachedGpuVolumeTexture(cacheKey, seriesInfo) {
    if (typeof DV.opfsVolumeCache !== "undefined" && DV.opfsVolumeCache.getEntry) {
      // Diagnostic timing (console only) - the OPFS/IndexedDB read itself, ahead of decompression
      // and GPU upload (see gpu-volume-renderer.js's own timing on uploadVolumeTexture) - together
      // these three numbers cover the whole "switch to an already-cached volume series" cost.
      const readStartedAt = performance.now();
      try {
        const result = await DV.opfsVolumeCache.getEntry(cacheKey);
        console.log(`[mpr] OPFS volume cache read: ${(performance.now() - readStartedAt).toFixed(0)}ms (${result ? "hit" : "miss"}) for ${cacheKey}`);
        return result;
      } catch (error) {
        return null;
      }
    }
    return null;
  }

  // Passed as dedupedGpuFetch's own cacheFn (see study-store.js's doc on why the cache write
  // lives INSIDE that deduped unit, not as a separate fire-and-forget step here) - the caller
  // (_loadGpuVolume below) never awaits this itself, so the draw is never blocked on it; only
  // the shared dedup window is.
  _cacheGpuVolumeTexture(cacheKey, response) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return Promise.resolve();
    return DV.opfsVolumeCache.setEntry(cacheKey, response.dataBytes, response.texture);
  }

  // Overwrites the cached entry's COMPRESSED bytes with its DECODED (decompressed + int16->uint16
  // rebiased, ready for gl.texImage3D as-is) form - fired from uploadVolumeTexture's onDecoded
  // callback (see gpu-volume-renderer.js's own doc) once real decode work has actually happened.
  // Confirmed via real console timing that decompression alone runs 600ms-1400ms for a large CT
  // volume, paid again on EVERY revisit to an already-cached series - this is what makes a second
  // (or third) visit skip straight to a cheap OPFS-read + GPU-upload instead. Fire-and-forget,
  // same discipline as every other OPFS write in this class - never blocks the current draw, and
  // a failure here just means the next revisit falls back to decoding from the (untouched,
  // originally-cached) compressed bytes again, same as before this existed.
  _cacheDecodedGpuVolumeTexture(cacheKey, originalMeta, samples, effectiveIntercept) {
    if (this.controller.destroyed || typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return;
    const decodedMeta = { ...originalMeta, compression: "none", sampleFormat: "uint16", rescaleIntercept: effectiveIntercept };
    // A per-layer rescale is against the original sampleFormat too: rebase it with the samples.
    const layerRescale = typeof DV.gpuRebiasedLayerRescale === "function" ? DV.gpuRebiasedLayerRescale(originalMeta) : null;
    if (layerRescale) decodedMeta.layerRescale = layerRescale;
    else delete decodedMeta.layerRescale;
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    DV.opfsVolumeCache.setEntry(cacheKey, bytes, decodedMeta, { overwrite: true }).catch((error) => {
      console.warn("[mpr] failed to cache decoded volume texture", error);
    });
  }

  // Fetches (or reuses an OPFS-cached) full-resolution volume texture and applies it. Called
  // either as a blocking ?render=client load, fire-and-forgot as the background upgrade after
  // activate()'s fast server-side first paint, OR (via ViewportController._performGpuUpgrade) as
  // the plain-2D background upgrade for a volumetric series NOT in MPR mode at all - three
  // different notions of "is this response still worth applying", so both the staleness check
  // and what gets drawn once uploaded are pluggable:
  //   - isStillRelevant: defaults to today's MPR check (same activationToken, still this.active).
  //     The plain-2D caller passes its own (e.g. "is this series still the selected one").
  //   - draw: defaults to _applyGpuVolumeTexture's own default (_drawGpuPlane, this pane's
  //     current MPR state). The plain-2D caller passes drawInstanceAsPlaneFromVolume instead.
  //   - cacheOnly: if true, returns null on a cache MISS instead of falling back to a network
  //     fetch - used by ViewportController.renderCurrentSeriesImage's own early "is the lossless
  //     asset already available locally" check (see renderCurrentSeriesImage's cache-only early-render block (the `gpuUpgradeEligible && this._freshSeriesSelection` check)), which must never
  //     block a render on a slow network round trip - only ever take the free, already-local win.
  // Checked AFTER each async step but BEFORE applying, so a response arriving after it's no
  // longer wanted is discarded rather than uploaded into a stale/hidden/reused renderer.
  async _loadGpuVolume(seriesInfo, { isStillRelevant, draw, cacheOnly, showFilling = true } = {}) {
    const activationToken = this._activationToken;
    const volumeId = this._volumeId(seriesInfo);
    const slices = this._volumeSlices(seriesInfo); // now: the reader may be at another time point when it is asked for
    const wanted = isStillRelevant || (() => activationToken === this._activationToken && this.active);
    const stillRelevant = () => volumeId === this._volumeId(seriesInfo) && wanted();
    const cacheKey = this._gpuVolumeCacheKey(seriesInfo);

    // Another pane of this window has the volume (MPR quad, a mirrored layout): no OPFS read, no decode, no upload.
    const onFilling = this.active && showFilling ? this._fillingHandler(seriesInfo, volumeId, stillRelevant) : undefined;
    this._fillingSized = false;
    let adopted;
    try {
      adopted = await this.adoptSharedGpuTexture("volume", cacheKey, stillRelevant, onFilling);
    } finally {
      if (onFilling) this._endFilling(volumeId);
    }
    if (!stillRelevant()) return null;
    if (adopted) return this._applyGpuVolumeTexture(seriesInfo, { adopted }, draw, stillRelevant, showFilling);

    const cached = await this._getCachedGpuVolumeTexture(cacheKey, seriesInfo);
    if (!stillRelevant()) return null;
    if (cached) {
      return this._applyGpuVolumeTexture(seriesInfo, { texture: cached.meta, dataBytes: cached.dataBytes }, draw, stillRelevant, showFilling);
    }
    if (cacheOnly) return null;

    // Deduped against StudyStore's own background lossless-prefetch queue (and any other pane)
    // possibly fetching this SAME series' volume concurrently - see study-store.js's
    // dedupedGpuFetch for why two independent subsystems can now race to fetch the same bytes,
    // and why the cache write is passed in here rather than called separately afterward.
    // The texture is made while the volume is read (its storage's first use is slow on some GPUs).
    if (this.active && this.gpuRenderer && typeof this.gpuRenderer.reserveVolumeTexture === "function") {
      const size = this._expectedVolumeSize(seriesInfo);
      if (size) this.gpuRenderer.reserveVolumeTexture(cacheKey, size);
    }
    // What was reserved for it goes when no upload will take it: the fetch failed (every load of it fails with it). A load
    // that is merely stale leaves it: another load of this pane may be about to take it, and a pane that moved on lets it
    // go itself (deactivate, abandon).
    let fullResponse;
    try {
      fullResponse = await this.controller.studyStore.dedupedGpuFetch(
        cacheKey,
        () => this._fetchGpuVolumeTexture(seriesInfo, this.gpuCaps.max3DTextureSize, { slices }),
        (response) => this._cacheGpuVolumeTexture(cacheKey, response),
      );
    } catch (error) {
      if (this.gpuRenderer && typeof this.gpuRenderer.releaseVolumeSpare === "function") this.gpuRenderer.releaseVolumeSpare(cacheKey);
      throw error;
    }
    if (!stillRelevant()) return null;
    return this._applyGpuVolumeTexture(seriesInfo, fullResponse, draw, stillRelevant, showFilling);
  }

  // The size of the volume of the series as its images give it ({ width, height, depth }: Columns, Rows, its frames), or
  // null when they don't share one. A volume made another size (resampled) doesn't take what was reserved for it.
  _expectedVolumeSize(seriesInfo) {
    let width = 0;
    let height = 0;
    let depth = 0;
    for (const { metadata } of (seriesInfo && mprVolumeImages(this.controller, seriesInfo)) || []) {
      const columns = Number(metadata.Columns);
      const rows = Number(metadata.Rows);
      if (!(columns > 0 && rows > 0) || (width && (columns !== width || rows !== height))) return null;
      width = columns;
      height = rows;
      depth += 1;
    }
    return depth > 1 ? { width, height, depth } : null;
  }

  // The volume of the series as it is when it lands: one whose images changed while it was made is asked for again.
  async _loadCurrentVolume(seriesInfo, isOver) {
    for (;;) {
      const { selectedSeries: now } = this.controller; // another object once the study has been read again
      const series = now && now.seriesInstanceUID === seriesInfo.seriesInstanceUID ? now : seriesInfo;
      const id = this._volumeId(series);
      const meta = await this._loadGpuVolume(series);
      if (meta || isOver() || id === this._volumeId(series)) return meta;
    }
  }

  // Called from ViewportController.destroy() - releases the WebGL2 context, if this pane ever
  // drove the GPU path. Not called on ordinary deactivate()/series-switch (the renderer and its
  // context are cheap to keep resident and reuse across activations of the SAME pane - only a
  // fresh context creation is expensive/context-count-limited, not re-uploading a texture into
  // an existing one).
  disposeGpuRenderer() {
    MprController._live.delete(this);
    if (this.controller.time) this.controller.time.leavePlanes();
    if (this.gpuRenderer) {
      this.gpuRenderer.dispose();
      this.gpuRenderer = null;
    }
  }

  async _requestReformat({ interpolation, settled }) {
    if (!this.active) return;
    // Server-tier MPR (studies.mprReformat) only where the study source has it: a source without it is GPU-only.
    if (typeof this.controller.sourceCan === "function" && !this.controller.sourceCan("mprReformat")) return;
    const now = (window.performance && performance.now) ? performance.now() : Date.now();
    if (!settled && now - this._lastSentAt < this._minRequestIntervalMs) return;
    this._lastSentAt = now;

    const controller = this.controller;
    const seriesInfo = controller.selectedSeries;
    if (!seriesInfo || !controller.studyEntry) return;

    const sequence = ++this._requestSeq;
    const activationToken = this._activationToken;
    const plane = { rowDir: this.rowDir, colDir: this.colDir, view: this.currentView, origin: this.origin };
    const viewportSize = controller.getViewportSize();

    const payload = {
      studyInstanceUID: controller.studyEntry.studyInstanceUID,
      seriesInstanceUID: seriesInfo.seriesInstanceUID,
      origin: this.origin,
      rowDir: this.rowDir,
      colDir: this.colDir,
      outputWidth: viewportSize.width,
      outputHeight: viewportSize.height,
      spacingMm: this.spacingMm,
      interpolation,
      format: "jpeg",
    };
    const slices = this._volumeSlices(seriesInfo);
    Object.assign(payload, DV.volumeSlicesPayload(slices));
    // Always the same window for every plane, the one the HUD shows: without one the server gives each plane its own range.
    this._takeVolumeWindow();
    if (this.windowCenter != null && this.windowWidth != null) {
      payload.windowCenter = this.windowCenter;
      payload.windowWidth = this.windowWidth;
    }
    if (this.slabThicknessMm > 0) {
      payload.slabThicknessMm = this.slabThicknessMm;
      payload.slabProjection = this.slabProjection;
    }

    try {
      const requestStartedAt = performance.now();
      const response = await controller.source.wsRequest("studies.mprReformat", payload);
      const waitMs = Math.round(performance.now() - requestStartedAt);
      // A newer request (or exiting MPR entirely, or another series) already superseded this one - drop the
      // stale response rather than clobbering a more recent rotate/scroll/window-level frame. Once the GPU volume
      // landed the pane draws its planes itself: a server plane arriving after that is older than what it shows.
      if (sequence !== this._requestSeq || !this.active || activationToken !== this._activationToken ||
          controller.selectedSeries !== seriesInfo || this.gpuMode) return;

      if (response.volumeBuilt) {
        controller.studyStore.setSeriesVolumeBuilt(seriesInfo, response.volumeBuildMs);
      }

      // Nothing was drawn before MPR: the first plane's window is the next ones'.
      if (this.windowCenter == null && Number.isFinite(response.windowCenter) && response.windowWidth > 0) {
        this._useWindow(response.windowCenter, response.windowWidth, false);
        controller._updateHudReadouts(null);
      }

      const blob = new Blob([response.dataBytes], { type: response.mimeType || "image/jpeg" });
      const url = URL.createObjectURL(blob);
      // Revoke only the PREVIOUS MPR frame's own blob URL (this._lastBlobUrl) - NOT whatever
      // controller.currentRenderedImageSrc happened to hold. On the very first reformat after
      // activate(), that's still the normal 2D view's blob URL, which is also the exact object
      // cached (by that same URL) in studyStore.seriesImageCache - revoking it would silently
      // and permanently break that cache entry, leaving a blank image the next time this
      // series/instance is displayed (including right after exiting MPR).
      controller.setViewerImageSource(url, response.mimeType, { paintSource: "server" });
      if (this._lastBlobUrl) URL.revokeObjectURL(this._lastBlobUrl);
      this._lastBlobUrl = url;
      // The labels now describe this plane.
      this._shownPlane = plane;
      this._setAwaitingPlane(false);
      this._refreshOrientation();
    } catch (error) {
      if (sequence !== this._requestSeq || !this.active || activationToken !== this._activationToken) return;
      // The pane can't show the plane it was asked for (refused for good, the first plane never came, or a later one
      // failed): back to the stack, labelled as the stack, with the reason on the status line, rather than leave
      // labels over a plane they do not describe. On the GPU the plane is drawn locally: nothing to undo.
      if (this.gpuMode && !(error && error.code === "VOLUME_UNSUPPORTED")) {
        console.error("[mpr] reformat failed", error);
        return;
      }
      console.warn("[mpr] reformat failed, back to the stack", error);
      this._refuseVolume(seriesInfo, error, activationToken, { reformat: !!this._lastBlobUrl });
    }
  }

  // ---- Refusals ----

  // While the first plane is being built, the pane still holds the stack's frame under the plane's labels: hidden (the
  // image, its presentation-state overlay, and orientation letters, viewer.css .mpr-awaiting-plane) until
  // the plane draws or the pane goes back to the stack, so no label ever sits over a plane it does not describe.
  _setAwaitingPlane(on) {
    const $root = this.controller.$root;
    if ($root && typeof $root.toggleClass === "function") $root.toggleClass("mpr-awaiting-plane", !!on);
    if (this._awaitingPlane === !!on) return;
    this._awaitingPlane = !!on;
    this._tellView();
  }

  // Another view, or it is (not) there to see now: the layout says both of the pane (layout-state.js).
  _tellView() {
    const { controller } = this;
    if (controller && controller.onPainted) controller.onPainted();
    if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(controller);
  }

  _sourceCanReformat() {
    return typeof this.controller.sourceCan !== "function" || this.controller.sourceCan("mprReformat");
  }

  _sourceCanLoadVolume() {
    return DV.resolveGpuRenderMode() && (typeof this.controller.sourceCan !== "function" || this.controller.sourceCan("mprVolumeTexture"));
  }

  // Whether this pane can draw an MPR plane at all: the GPU volume tier or the server reformat.
  _canDrawPlanes() {
    return this._sourceCanLoadVolume() || this._sourceCanReformat();
  }

  // Whether a plane can be drawn now, without a new volume load: the volume is on the GPU, or the server reformats.
  _canRedrawPlane() {
    return (this.gpuMode && !this._coarseVolume && this._holdsSelectedVolume()) || this._sourceCanReformat();
  }

  // VOLUME_UNSUPPORTED: the series has no volume (StudyStore.markVolumeUnsupported: MPR / 3D no longer offered for it,
  // its stack tiers queued instead). That one time point has none says nothing of the others.
  _markVolumeUnsupported(seriesInfo) {
    if (seriesInfo && this._timeSlices(seriesInfo)) return;
    const controller = this.controller;
    if (!seriesInfo || !controller.studyStore || typeof controller.studyStore.markVolumeUnsupported !== "function" || !controller.studyEntry) return;
    controller.studyStore.markVolumeUnsupported(controller.studyEntry, seriesInfo, (controller.studyEntry.seriesList || []).indexOf(seriesInfo));
  }

  // Why the volume did not load, for the status line. A source that keeps count of its images says in plain words which of
  // them failed; what a decoder said is in the console.
  _failureReason(seriesInfo, error) {
    const { source, studyEntry } = this.controller;
    // The viewer's decoder isn't there: nothing is wrong with the images.
    if (error && error.code === "DV_WORKERS_UNAVAILABLE") return noDecoderText();
    if (!source || typeof source.studyState !== "function") return (error && error.message) || "";
    if (!seriesInfo || !studyEntry) return "";
    const study = source.studyState(studyEntry.studyInstanceUID);
    const series = study && study.series.get(seriesInfo.seriesInstanceUID);
    const failure = series && series.failures[0];
    return failure ? DV.missingText(failure.number ? t("image {number}", { number: failure.number }) : t("an image"), { state: "failed", error: failure }) : "";
  }

  // The volume (or the first plane) could not be had: the series is marked volume-unsupported when it was refused for
  // good, the pane goes back to the stack (its own labels, the stored frame), the toolbar stops offering MPR, and the
  // status line says why. A no-op for a stale activation.
  // reformat: a plane after the first failed (the status line says so).
  _refuseVolume(seriesInfo, error, activationToken, { reformat = false } = {}) {
    if (activationToken !== this._activationToken) return;
    const unsupported = !!(error && error.code === "VOLUME_UNSUPPORTED");
    if (unsupported) this._markVolumeUnsupported(seriesInfo);
    this.deactivate();
    if (typeof this.controller.paintToolbar === "function") this.controller.paintToolbar();
    const reason = unsupported ? error.message : this._failureReason(seriesInfo, error);
    this.controller.setStatusText(unsupported
      ? t("MPR is not available for this series: {reason}", { reason: reason || t("its volume cannot be built") })
      : reformat
        ? (reason ? t("The MPR plane could not be drawn, back to the stack: {reason}", { reason }) : t("The MPR plane could not be drawn, back to the stack"))
        : (reason ? t("MPR could not load this series' volume: {reason}", { reason }) : t("MPR could not load this series' volume")));
  }
}

// What other files use.
Object.assign(DV, { mprSlices, mprDot, mprCross, mprSub, mprAdd, mprScale, mprNormalize, mprRotateAboutAxis, MprController });
})((globalThis.DV = globalThis.DV || {}));
