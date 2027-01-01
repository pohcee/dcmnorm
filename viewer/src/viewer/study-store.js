/**
 * StudyStore - owns all per-study data for the viewer's page: related-study
 * search, full per-study metadata (lazy-loaded per study), and a cross-study
 * image/thumbnail prefetch, and what of it is there (Diagnostics).
 *
 * A single shared worker pool drains one priority queue across every loaded
 * StudyEntry. Priority = studyTier * TIER_OFFSET + withinStudyDistance, where
 * studyTier reflects how a study is currently being looked at ("active" in a
 * viewport vs merely "expanded" in the series accordion vs stale/background)
 * and withinStudyDistance is distance-from-selection within that study (same
 * scheme the single-study viewer used). This keeps on-screen work for *any*
 * currently-visible study - current or a related/baseline study - ahead of
 * background work, without starving anything outright. Call
 * setStudyVisibility()/setStudySelection() then reprioritizeQueue() whenever
 * what's being looked at changes.
 */
(function (DV, $, isModule) {
// Without DVI18n or require (a bare script context): English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : {
  t: (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all)),
};

// ---- Pure DICOM/series classification helpers (shared with the rest of the viewer) ----

function isPdfSopClassUid(uid) {
  return String(uid || "").trim() === "1.2.840.10008.5.1.4.1.1.104.1";
}

function isKeyObjectSelectionSopClassUid(uid) {
  return String(uid || "").trim() === "1.2.840.10008.5.1.4.1.1.88.59";
}

function isStructuredReportSopClassUid(uid) {
  const normalized = String(uid || "").trim();
  if (!normalized) return false;
  if (isKeyObjectSelectionSopClassUid(normalized)) return false;
  return normalized.startsWith("1.2.840.10008.5.1.4.1.1.88.");
}

const PRESENTATION_STATE_SOP_CLASS_UIDS = new Set([
  "1.2.840.10008.5.1.4.1.1.11.1", // Grayscale Softcopy Presentation State Storage
  "1.2.840.10008.5.1.4.1.1.11.2", // Color Softcopy Presentation State Storage
  "1.2.840.10008.5.1.4.1.1.11.3", // Pseudo-Color Softcopy Presentation State Storage
  "1.2.840.10008.5.1.4.1.1.11.4", // Blending Softcopy Presentation State Storage
]);
function isPresentationStateSopClassUid(uid) {
  return PRESENTATION_STATE_SOP_CLASS_UIDS.has(String(uid || "").trim());
}

// What segments images, or draws on them, and is no image of its own though it may have Rows and Columns: shown on the images it is
// of (segmentation-store.js). In DV.plainSegmentations: those the reader wants to see as the frames they are.
const SEGMENTATION_SOP_CLASS_UIDS = new Set([
  "1.2.840.10008.5.1.4.1.1.66.4", // Segmentation Storage
  "1.2.840.10008.5.1.4.1.1.66.5", // Surface Segmentation Storage
  "1.2.840.10008.5.1.4.1.1.66.7", // Label Map Segmentation Storage
  "1.2.840.10008.5.1.4.1.1.66.8", // Height Map Segmentation Storage
  "1.2.840.10008.5.1.4.1.1.481.3", // RT Structure Set Storage
  "1.2.840.10008.5.1.4.1.1.91.1", // Microscopy Bulk Simple Annotations Storage
]);
const plainSegmentations = new Set(); // SOP Instance UIDs
// A number for each pixel of the images it is of: shown over them too (parametric-map-store.js).
const PARAMETRIC_MAP_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.30";

// What an object's kind is known by: what classifyInstanceKind reads, its own and isReportInCapture's, and buildSeriesList of a map.
const KIND_ATTRIBUTES = ["SOPClassUID", "SOPInstanceUID", "EncapsulatedDocument", "Rows", "Columns", "BitsAllocated"];

function classifyInstanceKind(instance) {
  const sopClassUID = String(instance.SOPClassUID || "").trim();
  if (SEGMENTATION_SOP_CLASS_UIDS.has(sopClassUID) && !plainSegmentations.has(String(instance.SOPInstanceUID || "").trim())) return "segmentation";
  if (sopClassUID === PARAMETRIC_MAP_SOP_CLASS_UID && !plainSegmentations.has(String(instance.SOPInstanceUID || "").trim())) return "map";
  if (isPdfSopClassUid(sopClassUID) || !!instance.EncapsulatedDocument) return "pdf";
  if (isKeyObjectSelectionSopClassUid(sopClassUID)) return "kos";
  if (isStructuredReportSopClassUid(sopClassUID) || seriesParts().isReportInCapture(instance)) return "sr";
  if (isPresentationStateSopClassUid(sopClassUID)) return "pr";
  const rows = Number(instance.Rows);
  const cols = Number(instance.Columns);
  if (Number.isFinite(rows) && rows > 0 && Number.isFinite(cols) && cols > 0) return "image";
  return "other";
}

// The rule of what a series' images are listed as, which the headless preparer uses too
// (src/core/viewer-core/series-parts.js): the global that register.js leaves in the page; under node the module.
let _seriesParts = null;
function seriesParts() {
  if (_seriesParts) return _seriesParts;
  // eslint-disable-next-line no-undef
  if (typeof DVSeriesParts !== "undefined") _seriesParts = DVSeriesParts;
  else if (typeof require === "function") _seriesParts = require("../core/viewer-core/series-parts.js");
  else throw new Error("the viewer needs src/core/viewer-core/register.js (a module script) loaded first");
  return _seriesParts;
}

function instanceOrderValue(instance, fallback) {
  return seriesParts().instanceOrderValue(instance, fallback);
}

function parseDicomNumeric(value) {
  return seriesParts().parseDicomNumeric(value);
}

// The frames per second that an instance's header gives, or null: what it recommends, else what it records, as dcmnorm's
// src/dicom_io/timing.rs reads them. The first increment of a FrameTimeVector is 0 and says nothing about the rate. (A vector
// stored as UN, which is how one over 64 KB is written, is not in the metadata.)
function headerFrameRate({ recommendedDisplayFrameRateInFloat, recommendedDisplayFrameRate, cineRate, frameTime, frameTimeVector } = {}) {
  for (const value of [recommendedDisplayFrameRateInFloat, recommendedDisplayFrameRate, cineRate]) {
    const rate = parseDicomNumeric(value);
    if (rate > 0) return rate;
  }
  const ms = parseDicomNumeric(frameTime);
  if (ms > 0) return 1000 / ms;
  const listed = frameTimeVector && Array.isArray(frameTimeVector.Value) ? frameTimeVector.Value : frameTimeVector;
  const times = (Array.isArray(listed) ? listed : String(listed ?? "").split("\\")).map(Number).filter((t) => Number.isFinite(t) && t > 0);
  return times.length ? 1000 / (times.reduce((sum, t) => sum + t, 0) / times.length) : null;
}

function getFrameCountForInstance(instanceInfo) {
  return seriesParts().getFrameCountForInstance(instanceInfo);
}

const WSI_SOP_CLASS_UID = "1.2.840.10008.5.1.4.1.1.77.1.6";

// Value 3 of a record's ImageType: VOLUME, THUMBNAIL, LABEL, OVERVIEW, or "".
function wsiImageTypeValue3(instance) {
  return seriesParts().wsiImageTypeValue3(instance);
}

// The slide an all-WSI series is, or null (series-parts.js groupSlideSeries, over its images).
function groupSlideSeries(instances) {
  return seriesParts().groupSlideSeries((instances || []).filter((inst) => inst.kind === "image"));
}

// True when `sop` is any instance of the series entry's slide: a level (or a same-size instance left out of
// the levels), the OVERVIEW or the LABEL.
function slideOwnsSop(seriesInfo, sop) {
  const g = seriesInfo && seriesInfo.slide;
  return !!(g && sop && [...g.levels, ...(g.members || []), g.label, g.overview].some((inst) => inst && inst.sopInstanceUID === sop));
}

// The instance record of `sop` when it belongs to a slide in `entry` (any level, its OVERVIEW or its LABEL), or null.
function findSlideMemberInStudy(entry, sop) {
  const series = findSlideSeriesForSop(entry, sop);
  const g = series && series.slide;
  return g ? [...g.levels, ...(g.members || []), g.label, g.overview].find((inst) => inst && inst.sopInstanceUID === sop) || null : null;
}

// The slide series entry of `entry` that owns `sop` (any level, its OVERVIEW or its LABEL), or null.
function findSlideSeriesForSop(entry, sop) {
  const seriesList = (entry && entry.seriesList) || [];
  return seriesList.find((series) => slideOwnsSop(series, sop)) || null;
}

// How many optical paths a slide has, by the headers of its levels: in one file, or in a file per channel (fluorescence).
// 1 where they don't say.
function slideChannelCount(slide, rawInstances) {
  const levels = new Set(slide.members.filter((inst) => !["LABEL", "OVERVIEW"].includes(wsiImageTypeValue3(inst))).map((inst) => inst.sopInstanceUID));
  const paths = new Set();
  let most = 1;
  for (const inst of rawInstances) {
    if (!levels.has(inst.SOPInstanceUID)) continue;
    for (const item of Array.isArray(inst.OpticalPathSequence) ? inst.OpticalPathSequence : []) {
      const identifier = dicomText(item && item.OpticalPathIdentifier);
      if (identifier) paths.add(identifier);
    }
    most = Math.max(most, parseDicomNumeric(inst.NumberOfOpticalPaths) || 1);
  }
  return Math.max(most, paths.size);
}

function isSlideSeries(seriesInfo) {
  return !!(seriesInfo && seriesInfo.slide);
}

function getSeriesImageInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => inst.kind === "image");
}
function getSeriesPdfInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => inst.kind === "pdf");
}
function getSeriesSrInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => inst.kind === "sr");
}
function getSeriesKosInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => inst.kind === "kos");
}
function getSeriesOtherInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => ["other", "segmentation", "map"].includes(inst.kind));
}
function getSeriesPrInstances(seriesInfo) {
  return (seriesInfo.instances || []).filter((inst) => inst.kind === "pr");
}

function isSecondaryCaptureModality(modality) {
  return String(modality || "").trim().toUpperCase() === "SC";
}

function getSeriesRank(seriesInfo) {
  const imageCount = Number(seriesInfo.imageCount || 0);
  if (imageCount > 0) {
    const hasScImage = (seriesInfo.instances || []).some((inst) => inst.kind === "image" && isSecondaryCaptureModality(inst.modality || seriesInfo.modality));
    const hasNonScImage = (seriesInfo.instances || []).some((inst) => inst.kind === "image" && !isSecondaryCaptureModality(inst.modality || seriesInfo.modality));
    if (hasNonScImage) return 0;
    if (hasScImage) return 1;
    return 0;
  }
  const pdfCount = Number(seriesInfo.pdfCount || 0);
  if (pdfCount > 0) return 2;
  const srCount = Number(seriesInfo.srCount || 0);
  if (srCount > 0) return 3;
  const kosCount = Number(seriesInfo.kosCount || 0);
  if (kosCount > 0) return 4;
  const prCount = Number(seriesInfo.prCount || 0);
  if (prCount > 0) return 5;
  return 6;
}

// A source's codes meaning "these images can never share one frame-stack texture": permanent, so
// the series goes to per-image textures and never asks again.
// LOCAL_FILE_TOO_LARGE: the local source's stack export would read a file whole past its bound (each image then
// decodes frame by frame).
const STACK_UNSUPPORTED_CODES = new Set(["FRAME_DIMENSION_MISMATCH", "FRAME_STACK_MIXED", "COLOR_PASSTHROUGH_ELIGIBLE", "LOCAL_FILE_TOO_LARGE"]);

// True when a multi-image series can be one frame-stack texture: every image shares Rows/Columns,
// none carries a burned-in overlay or is JPEG-Baseline color (those stay on the passthrough/server
// path by design), and color isn't mixed with grayscale - the same rules a source
// enforces (viewer-core's), checked from metadata so an ineligible series goes straight to
// per-image textures instead of paying for (and retrying) a request that's bound to be refused.
// Frame stack size limits, in step with viewer-core's texture-rules.js: FRAME_STACK_DEFAULT_BYTES =
// its DEFAULT_MAX_FRAME_STACK_BYTES (what a source allows a request with no maxStackBytes, and this
// workstation's limit on an integrated, software or unknown GPU), FRAME_STACK_CEILING_BYTES = its
// MAX_FRAME_STACK_BYTES_CEILING (never more, whatever the workstation). Over the limit the source
// answers GPU_VOLUME_TOO_LARGE, so the viewer decides it from metadata and never asks.
const FRAME_STACK_DEFAULT_BYTES = 768 * 1024 * 1024;
const FRAME_STACK_CEILING_BYTES = 2 * 1024 * 1024 * 1024;
const GPU_MAX_STACK_OVERRIDE_KEY = "dv-gpu-max-stack-mb";

// The GPU class from WebGL's (unmasked) renderer string. "software": SwiftShader, llvmpipe and
// friends - no real GPU. "integrated": Intel (U)HD / Iris / "Intel(R) Graphics" (but not Arc) and
// AMD APUs ("Radeon(TM) Graphics", Vega N, 680M/780M) - VRAM carved out of system RAM, often small.
// "discrete": NVIDIA, AMD Radeon RX/Pro, Intel Arc - and Apple M-series, counted as
// discrete-class: unified memory, typically 16 GB+ shared with a GPU that addresses all of it.
// Anything else (a masked or unrecognised string, mobile GPUs): "unknown".
function classifyGpuRenderer(renderer) {
  const text = String(renderer || "");
  if (!text) return "unknown";
  if (/swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render|software (?:renderer|rasterizer)/i.test(text)) return "software";
  if (/\bintel\b.*\barc\b|\barc\b(?:\(tm\))? a\d{3}/i.test(text)) return "discrete";
  if (/\bintel\b/i.test(text)) return "integrated";
  if (/radeon\(tm\) graphics|radeon graphics|radeon vega|vega \d+ graphics|radeon \d{3}m\b/i.test(text)) return "integrated";
  if (/nvidia|geforce|quadro|tesla|\brtx\b|radeon rx|radeon pro|radeon r9|firepro|\bapple m\d/i.test(text)) return "discrete";
  return "unknown";
}

// Whether a study source holds the study's files (the capability `textureFirst`: the local viewer's WasmSource),
// so the viewer draws each stored image from its texture as the first and only paint: no lossy render before it, no
// lossy prefetch. Never assumed - a source without can() says no.
function studySourceDrawsStoredImage(source) {
  return !!(source && typeof source.can === "function" && source.can("textureFirst"));
}

// The colour JPEG passthrough rule (ViewportController's vcColorPassthroughEligible) for `source`, the store's (the page's
// open source) when none is given: never for a source that draws the stored image. False where the viewer's rule isn't
// loaded (a test of the store alone).
function colourPassthrough(metadata, source = stackSlabSource) {
  return typeof DV.vcColorPassthroughEligible === "function" && !!DV.vcColorPassthroughEligible(metadata, source);
}

// JPEG baseline and extended: the transfer syntaxes of a colour JPEG cine (StudyStore._isCineLoop).
const CINE_JPEG_SYNTAXES = new Set(["1.2.840.10008.1.2.4.50", "1.2.840.10008.1.2.4.51"]);

let gpuMaxStackBytesCache = null;

// This workstation's frame stack limit, sent as maxStackBytes with every studies.imageStackTexture
// and used for the metadata check (frameStackExceedsLimit): the ceiling on a discrete-class GPU,
// the default otherwise. localStorage `dv-gpu-max-stack-mb` (a positive number of MiB) overrides it
// for support. Decided once per page; lowerGpuMaxStackBytes lowers it after a GPU out-of-memory.
function gpuMaxStackBytes() {
  if (gpuMaxStackBytesCache != null) return gpuMaxStackBytesCache;
  let bytes = null;
  try {
    const override = typeof localStorage !== "undefined" ? Number(localStorage.getItem(GPU_MAX_STACK_OVERRIDE_KEY)) : NaN;
    if (Number.isFinite(override) && override > 0) bytes = Math.floor(override * 1024 * 1024);
  } catch (error) {
    // Storage blocked: no override.
  }
  if (bytes == null) {
    const caps = typeof DV.probeGpuTextureCapabilities === "function" ? DV.probeGpuTextureCapabilities() : null;
    bytes = classifyGpuRenderer(caps && caps.renderer) === "discrete" ? FRAME_STACK_CEILING_BYTES : FRAME_STACK_DEFAULT_BYTES;
  }
  gpuMaxStackBytesCache = Math.min(bytes, FRAME_STACK_CEILING_BYTES);
  return gpuMaxStackBytesCache;
}

// A stack of `failedBytes` ran the GPU out of memory (gpu-volume-renderer.js): this page's limit
// drops below it (to three quarters), so later stacks that size go per-image without trying.
function lowerGpuMaxStackBytes(failedBytes) {
  const failed = Number(failedBytes);
  if (!(failed > 0)) return gpuMaxStackBytes();
  gpuMaxStackBytesCache = Math.min(gpuMaxStackBytes(), Math.floor(failed * 0.75));
  return gpuMaxStackBytesCache;
}

// Tests only: forget the per-page decision.
function resetGpuMaxStackBytes() {
  gpuMaxStackBytesCache = null;
}

// Bytes a colour pixel of a stack layer takes from the source: its own colorTextureBytesPerPixel
// (the local WasmSource's RGBA8: 4), else RGB8's 3.
function stackColorBytesPerPixel(source = stackSlabSource) {
  const n = Number(source && source.colorTextureBytesPerPixel);
  return n > 0 ? n : 3;
}

// The server's own estimate: Rows x Columns x frames, 2 bytes a sample for grayscale (uint16
// worst case), stackColorBytesPerPixel for colour, before compression - against this
// workstation's limit. Unknown dimensions: not decided here (the server skips its check too).
function frameStackExceedsLimit(rows, columns, frameCount, isColor) {
  const r = Number(rows) || 0;
  const c = Number(columns) || 0;
  if (!(r > 0) || !(c > 0)) return false;
  return r * c * frameCount * (isColor ? stackColorBytesPerPixel() : 2) > gpuMaxStackBytes();
}

// A multiframe instance's own frames over the limit (a full-field tomosynthesis object): straight
// to per-frame textures, like a GPU_VOLUME_TOO_LARGE answer would send it.
function instanceFrameStackExceedsLimit(raw, frameCount) {
  if (!raw) return false;
  const isColor = typeof DV.vcIsColorImage === "function" ? !!DV.vcIsColorImage(raw) : false;
  return frameStackExceedsLimit(raw.Rows, raw.Columns, frameCount, isColor);
}

// ---- Frame stacks in slabs ----
// Where the source offers slabs (its stackSlabBytes / stackSlabMinBytes), a stack over this workstation's
// limit - which would otherwise take a request for every frame or image - and any stack of at least
// stackSlabMinBytes, whose whole build keeps the reader waiting, is asked for in slabs instead: runs of
// slabFrames layers (studies.imageStackTexture frameStart + frameCount), the slab of the layer on
// screen first, each shown as it lands (gpu-volume-renderer.js GpuSlabLayerReader). Within the
// limit the GPU holds the whole stack ("full"); over it only a window of layers around the one on
// screen ("window", half the limit, at least one slab). Each slab is its own browser-cache entry
// (getGpuStackSlabCacheKey). A source that doesn't offer slabs: the whole stack, or per frame / image over the limit.
let stackSlabSource = null;

// The source's slab offer, null when it makes none.
function stackSlabSettings() {
  const socket = stackSlabSource;
  const slabBytes = Number(socket && socket.stackSlabBytes) || 0;
  if (!(slabBytes > 0)) return null;
  return { slabBytes, minStackBytes: Number(socket.stackSlabMinBytes) || 0 };
}

// {totalFrames, frameBytes, slabFrames, slabCount, residency: "full"|"window", slots} for a stack of
// frameCount frames of rows x columns, or null when it is asked for whole (or not at all) as before.
// The server computes the same slabFrames (StudyService slabFramesFor), so a precomputed first slab is
// the one this asks for.
function planFrameStackSlabs(rows, columns, frameCount, isColor, settings = stackSlabSettings(), gpuLimit = gpuMaxStackBytes()) {
  if (!settings) return null;
  const r = Number(rows) || 0;
  const c = Number(columns) || 0;
  const frames = Math.floor(Number(frameCount) || 0);
  if (!(r > 0) || !(c > 0) || frames < 2) return null;
  const frameBytes = r * c * (isColor ? stackColorBytesPerPixel() : 2);
  const stackBytes = frameBytes * frames;
  if (stackBytes <= gpuLimit && stackBytes < settings.minStackBytes) return null;
  const slabFrames = Math.max(1, Math.floor(settings.slabBytes / frameBytes));
  if (slabFrames >= frames) return null;
  const full = stackBytes <= gpuLimit;
  const slots = full ? frames : Math.min(frames, Math.max(slabFrames, Math.floor(gpuLimit / 2 / frameBytes)));
  return { totalFrames: frames, frameBytes, slabFrames, slabCount: Math.ceil(frames / slabFrames), residency: full ? "full" : "window", slots };
}

// Slab `index` of a plan: {start, count}.
function stackSlabRange(plan, index) {
  const start = index * plan.slabFrames;
  return { start, count: Math.max(0, Math.min(plan.slabFrames, plan.totalFrames - start)) };
}

// One slab's browser-cache key: the stack's own key (getGpuStackCacheKey) and its layer range.
function getGpuStackSlabCacheKey(stackCacheKey, start, count) {
  return `${stackCacheKey}/slab/${start}+${count}`;
}

// A series' stack plan from its first image's size (as the server counts a series stack).
function seriesStackSlabPlan(rawInstances, imageInstances, isColor) {
  if (!imageInstances || imageInstances.length < 2) return null;
  const first = (rawInstances || []).find((inst) => inst && inst.SOPInstanceUID === imageInstances[0].sopInstanceUID) || {};
  return planFrameStackSlabs(first.Rows, first.Columns, imageInstances.length, isColor);
}

function isFrameStackEligible(rawInstances, imageInstances) {
  if (imageInstances.length < 2) return false;
  const bySop = new Map(rawInstances.map((inst) => [inst.SOPInstanceUID, inst]));
  let dims = null;
  let color = null;
  for (const image of imageInstances) {
    const raw = bySop.get(image.sopInstanceUID) || {};
    const key = `${Number(raw.Rows) || 0}x${Number(raw.Columns) || 0}`;
    if (dims == null) dims = key;
    else if (key !== dims) return false;
    if (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(raw, stackSlabSource)) return false;
    if (colourPassthrough(raw)) return false;
    const isColor = typeof DV.vcIsColorImage === "function" ? !!DV.vcIsColorImage(raw) : false;
    if (color == null) color = isColor;
    else if (isColor !== color) return false;
  }
  // One layer per image, the first image's size (as the server counts a series stack): a
  // MAMMOMAT tomosynthesis series of ~90 slices at 3328x1416 is over the limit.
  const first = bySop.get(imageInstances[0].sopInstanceUID) || {};
  // Unless it comes in slabs, which no limit applies to.
  if (frameStackExceedsLimit(first.Rows, first.Columns, imageInstances.length, !!color) && !planFrameStackSlabs(first.Rows, first.Columns, imageInstances.length, !!color)) return false;
  return true;
}

// True when every image instance has a parseable ImageOrientationPatient (6 values) and
// ImagePositionPatient (3) and all orientations agree - a parallel slice stack, the only thing
// dcmnorm builds a volume from (its MissingGeometry / InconsistentGeometry rejections; MPR's own
// checkGeometry applies the same rule). Checked from metadata so a series that can never become a
// volume never asks the server for one, never offers MPR, and goes straight to the frame-stack
// lossless tier instead.
function isParallelSliceStack(rawInstances, imageInstances) {
  if (imageInstances.length < 2) return false;
  const bySop = new Map(rawInstances.map((inst) => [inst.SOPInstanceUID, inst]));
  let reference = null;
  for (const image of imageInstances) {
    const raw = bySop.get(image.sopInstanceUID);
    const iop = raw ? splitDicomMultiValue(raw.ImageOrientationPatient) : [];
    const ipp = raw ? splitDicomMultiValue(raw.ImagePositionPatient) : [];
    if (iop.length < 6 || ipp.length < 3) return false;
    if (!reference) {
      reference = iop;
    } else if (iop.slice(0, 6).some((value, k) => Math.abs(value - reference[k]) > 0.01)) {
      return false;
    }
  }
  return true;
}

// Which layer of the series' volume is which image, as Map(SOP Instance UID -> layer), where the volume's layers are the images,
// one for one and untouched; else null. dcmnorm (volume.rs) makes other volumes: of several images at one position (the time points
// of a perfusion scan, b-values, echoes) it takes one, uneven gaps are resampled to even ones (IRREGULAR_SPACING_TOLERANCE), and a
// tilted stack is straightened (SHEAR_TOLERANCE_PX). No single image can be drawn from those. The limits here are its own, but for
// the way gaps within the tolerance add up: a layer is never more than a twentieth of a gap from its image.
function volumeLayersOfImages(rawInstances, imageInstances) {
  if (imageInstances.length < 2) return null;
  const bySop = new Map(rawInstances.map((inst) => [inst.SOPInstanceUID, inst]));
  const records = imageInstances.map((image) => bySop.get(image.sopInstanceUID) || {});
  const [first] = records;
  const iop = splitDicomMultiValue(first.ImageOrientationPatient);
  const spacing = splitDicomMultiValue(first.PixelSpacing);
  if (iop.length < 6 || !(spacing[0] > 0) || !(spacing[1] > 0)) return null;
  const isSame = (record) => String(record.Rows) === String(first.Rows) && String(record.Columns) === String(first.Columns)
    && splitDicomMultiValue(record.PixelSpacing).every((v, i) => Math.abs(v - spacing[i]) <= 1e-4 * spacing[i]);
  if (!records.every((record) => splitDicomMultiValue(record.ImagePositionPatient).length >= 3 && isSame(record))) return null;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const [row, column] = [iop.slice(0, 3), iop.slice(3, 6)];
  const normal = [0, 1, 2].map((i) => row[(i + 1) % 3] * column[(i + 2) % 3] - row[(i + 2) % 3] * column[(i + 1) % 3]);
  const places = records.map((record, i) => {
    const position = splitDicomMultiValue(record.ImagePositionPatient);
    return { sop: imageInstances[i].sopInstanceUID, position, along: dot(position, normal) };
  }).sort((a, b) => a.along - b.along);
  const nominal = (places[places.length - 1].along - places[0].along) / (places.length - 1);
  if (!(nominal > 1e-3)) return null;
  for (const [k, { position, along }] of places.entries()) {
    const from = position.map((v, i) => v - places[0].position[i]);
    if (Math.abs(dot(from, row)) > 0.05 * spacing[1] || Math.abs(dot(from, column)) > 0.05 * spacing[0]) return null;
    if (Math.abs(along - places[0].along - k * nominal) > 0.05 * nominal) return null;
    if (k > 0 && Math.abs(along - places[k - 1].along - nominal) > 0.01 * nominal + 1e-4) return null;
  }
  return new Map(places.map(({ sop }, k) => [sop, k]));
}

// ---- Virtual series ----
// A DICOM series holding several independently-viewed things - several cine clips (US), clips
// mixed with stills, images plus encapsulated PDFs, several PDFs, several Key Object Selections or
// several Presentation State "presentations" - becomes several seriesList entries ("parts"), so
// the 1x2/2x2 layouts (seriesList[pane0 + N]) and Shift+Up/Down series stepping treat each one as
// a series of its own. Purely client-side: every part keeps the REAL seriesInstanceUID for server
// requests and per-instance cache keys; only `id` (and whatever is keyed by it - thumbnails,
// cache progress, the series frame-stack texture) is per part.
//
// Pure: takes one series' instance records (buildSeriesList's shape, in display order) and
// returns its parts in display order as [{ instances, kind, label }] - a single part with
// kind/label null (the series unchanged) when no rule applies:
//   - PDF rule: >=1 PDF plus at least one other instance -> every PDF is its own part.
//   - Multiframe rule: >=1 multiframe image and >=2 images -> every multiframe image is its own part.
//   - KOS rule: >=2 KOS that aren't IOCM rejection notes -> every such KOS is its own part
//     (rejection notes stay in the remainder).
//   - PR rule: >=2 displayable PR groups (see getPresentationStateGroupKey) -> every group is its
//     own part; non-displayable "meta" PRs ride along in the first PR part (the resolver skips
//     them anyway, and a part of their own would show nothing).
//   - View rule: the images differ in (laterality, view position) - >=2 distinct pairs
//     among the images with a value -> the stills of every pair are its own part ("R CC"), in
//     order of first appearance; images with neither value stay in the remainder. Two images
//     with a multiframe among them fire the multiframe rule too, so a multiframe is always its
//     own clip (never split twice); clips are then labelled by their view ("L MLO" for a DBT
//     clip, "R CC Clip" when a stills part already has that label, "Clip N" without a view).
//   - Set rule: the images are the same slices several times, in complete sets that differ in a b-value, an echo time
//     and the like (series-sets.js) -> every set is its own part ("b 1000"), with an MPR and a 3D view of its own. Never
//     with one of the two rules above, and not for a series that is wanted whole (isWhole).
//   - A series whose images are all whole slide images keeps them together (no multiframe or view rule).
//   - Whatever is left stays together as one part, placed first (the "remainder").
// Part order: sets, remainder, view parts, clips, KOS, PR groups, PDFs.
function splitIntoVirtualSeries(instances, { isWhole = false } = {}) {
  const list = instances || [];
  const images = list.filter((inst) => inst.kind === "image");
  const pdfs = list.filter((inst) => inst.kind === "pdf");
  // What of the images is apart, by the multiframe rule and the view rule (series-parts.js splitImages).
  const { multiframes, views: viewGroups, splitViews, sets } = seriesParts().splitImages(images, { isWhole });
  const keyObjects = list.filter((inst) => inst.kind === "kos" && !inst.rejectionNote);
  const presentationStates = list.filter((inst) => inst.kind === "pr");
  const prGroups = groupPresentationStateRecords(presentationStates);
  const splitPdfs = pdfs.length > 0 && list.length >= 2;
  const splitMultiframes = multiframes.length > 0;
  const splitKos = keyObjects.length >= 2;
  const splitPr = prGroups.length >= 2;
  if (!splitPdfs && !splitMultiframes && !splitKos && !splitPr && !splitViews && !sets) return [{ instances: list, kind: null, label: null }];

  const separated = new Set([
    ...(splitPdfs ? pdfs : []), ...multiframes, ...[...viewGroups.values()].flat(),
    ...(splitKos ? keyObjects : []), ...(splitPr ? presentationStates : []), ...(sets ? images : []),
  ]);
  const remainder = list.filter((inst) => !separated.has(inst));
  const parts = [];
  // First, so that the series' UID alone names the first of them.
  if (sets) {
    const labels = seriesParts().setLabels(sets);
    sets.forEach((set, n) => parts.push({ instances: set.images, kind: "set", label: setLabelText(labels[n]), set: { index: n + 1, count: sets.length, values: labels[n] } }));
  }
  if (remainder.length > 0) parts.push({ instances: remainder, ...describeRemainderPart(remainder) });
  viewGroups.forEach((group, label) => parts.push({ instances: group, kind: "images", label }));
  if (splitMultiframes) {
    const labels = splitViews
      ? numberRepeatedLabels(multiframes.map((inst) => {
        const view = getImageViewLabel(inst);
        return view && viewGroups.has(view) ? t("{view} Clip", { view }) : view;
      }), (number) => t("Clip {number}", { number }))
      : multiframes.map((inst, n) => t("Clip {number}", { number: n + 1 }));
    multiframes.forEach((inst, n) => parts.push({ instances: [inst], kind: "multiframe", label: labels[n] }));
  }
  if (splitKos) {
    const labels = numberRepeatedLabels(keyObjects.map((inst) => inst.kosTitle || null), (number) => t("Key Objects {number}", { number }));
    keyObjects.forEach((inst, n) => parts.push({ instances: [inst], kind: "kos", label: labels[n] }));
  }
  if (splitPr) {
    const labels = labelPresentationStateGroups(prGroups);
    const nonDisplayable = new Set(presentationStates.filter((inst) => inst.prGroup && inst.prGroup.displayable === false));
    prGroups.forEach((group, n) => {
      const members = new Set(group.instances);
      // DICOM order within the part; the meta PRs join the first group.
      const partInstances = presentationStates.filter((inst) => members.has(inst) || (n === 0 && nonDisplayable.has(inst)));
      parts.push({ instances: partInstances, kind: "pr", label: labels[n] });
    });
  }
  if (splitPdfs) {
    pdfs.forEach((inst, n) => parts.push({ instances: [inst], kind: "pdf", label: t("PDF {number}", { number: n + 1 }) }));
  }
  return parts;
}

// "b 1000", "TE 90 ms", "Phase", "b 0, TE 90 ms": what a set is called (series-sets.js setLabels).
function setLabelText(values) {
  const texts = {
    b: (value) => t("b {value}", { value }), te: (value) => t("TE {value} ms", { value }), ti: (value) => t("TI {value} ms", { value }),
    fa: (value) => t("Flip angle {value}\u00b0", { value }), kv: (value) => `${value} kV`, kernel: (value) => value,
    type: (value) => (SET_TYPES[value] ? SET_TYPES[value]() : value),
  };
  return values.map(({ name, value }) => texts[name](value)).join(", ");
}
const SET_TYPES = {
  Magnitude: () => t("Magnitude"), Phase: () => t("Phase"), Real: () => t("Real part"), Imaginary: () => t("Imaginary part"),
  Water: () => t("Water"), Fat: () => t("Fat"), "In phase": () => t("In phase"), "Out of phase": () => t("Out of phase"),
};

// "R CC", "L MLO", "R" or "CC" for an image record (its own laterality/viewPosition, which
// buildSeriesList copies onto image records), "" with neither.
function getImageViewLabel(inst) {
  return seriesParts().getImageViewLabel(inst);
}

// Displayable PR records grouped by prGroup.key, in order of each group's first instance. A
// record without prGroup (no metadata to judge it by) counts as displayable with an empty key,
// so such records never split.
function groupPresentationStateRecords(prRecords) {
  const groups = new Map();
  prRecords.forEach((inst) => {
    const info = inst.prGroup || {};
    if (info.displayable === false) return;
    const key = info.key || "";
    if (!groups.has(key)) groups.set(key, { key, instances: [] });
    groups.get(key).instances.push(inst);
  });
  return [...groups.values()];
}

// labels[i] or fallback(i + 1) ("Clip 2") when missing; a label used more than once is numbered
// within its own repeats ("Of Interest 1", "Of Interest 2").
function numberRepeatedLabels(labels, fallback) {
  const filled = labels.map((label, n) => label || fallback(n + 1));
  const totals = new Map();
  filled.forEach((label) => totals.set(label, (totals.get(label) || 0) + 1));
  const seen = new Map();
  return filled.map((label) => {
    if (totals.get(label) < 2) return label;
    const k = (seen.get(label) || 0) + 1;
    seen.set(label, k);
    return `${label} ${k}`;
  });
}

// One label per PR group: the referenced image series' descriptions (prGroup.label, built by
// buildSeriesList), else "Presentation State N". Groups that still share a label are told apart
// by who saved them and when ("BONE (Jane Smith, 14:05)"), then numbered if even that collides.
function labelPresentationStateGroups(groups) {
  const base = groups.map((group, n) => {
    const info = group.instances[0].prGroup || {};
    return info.label || t("Presentation State {number}", { number: n + 1 });
  });
  const counts = new Map();
  base.forEach((label) => counts.set(label, (counts.get(label) || 0) + 1));
  const detailed = base.map((label, n) => {
    if (counts.get(label) < 2) return label;
    const info = groups[n].instances[0].prGroup || {};
    const detail = [info.creator, info.time].filter(Boolean).join(", ");
    return detail ? `${label} (${detail})` : label;
  });
  return numberRepeatedLabels(detailed, (number) => t("Presentation State {number}", { number }));
}

// The label of a remainder part of one kind, in the viewer's language.
function virtualPartKindLabel(kind) {
  if (kind === "sr") return "SR";
  if (kind === "kos") return t("Key Objects");
  if (kind === "pr") return t("Presentation State");
  return t("Other");
}

// Kind + label of a split series' remainder part (never holds a PDF: the PDF rule took them all).
function describeRemainderPart(instances) {
  const kinds = new Set(instances.map((inst) => inst.kind));
  if (kinds.size === 1 && kinds.has("image")) {
    // Only reachable via the PDF rule (e.g. one clip + a PDF): the lone clip stays here.
    if (instances.length === 1 && getFrameCountForInstance(instances[0]) > 1) return { kind: "multiframe", label: t("Clip") };
    return { kind: "images", label: t("Images") };
  }
  // Only reachable via the KOS rule: the IOCM rejection notes it left behind.
  if (kinds.size === 1 && kinds.has("kos") && instances.every((inst) => inst.rejectionNote)) {
    return { kind: "mixed", label: t("Rejection Note") };
  }
  const label = kinds.size === 1 ? virtualPartKindLabel([...kinds][0]) : t("Other");
  return { kind: "mixed", label };
}

// ---- Superseded viewer results ----
// A key image note or measurement GSPS written from a user's working set carries JSON in the creator's element (0099,xx11) {v: 1, user, set,
// supersedes: [SOP UIDs], empty?}. What one supersedes stays in the archive but is not
// shown, and neither is an empty one (a tombstone: everything was removed). Only that user's own objects can be superseded:
// a target must be marked with the same user (or be a measurement GSPS of that user from before the marker); a KOS of
// another user or another system is never hidden, whatever a marker lists.
const MEASURE_LABELS = ["DV_MEASURE"];
// The private-tags.js global in the page; under node the module (a vm test context supplies the global).
const _privateTags = typeof DVPrivateTags !== "undefined" ? DVPrivateTags : typeof require === "function" ? require("./private-tags.js") : null;

// The JSON in element `element` of the viewer's private block (its creator is looked up, not assumed to be in a slot).
function privateJson(inst, element) {
  const text = _privateTags.privateText(inst, element);
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function workspaceMarkerOf(inst) {
  const m = privateJson(inst, _privateTags.ELEMENT_MARKER);
  return m && m.v === 1 && Array.isArray(m.supersedes) ? m : null;
}

// An image that isn't of other images has no such record: of a study of thousands, only the few other objects are looked into.
function isPlainImage(inst) {
  const sopClass = String(inst.SOPClassUID || "").trim();
  return !!inst.Rows && !!sopClass && !SEGMENTATION_SOP_CLASS_UIDS.has(sopClass) && sopClass !== PARAMETRIC_MAP_SOP_CLASS_UID;
}

// metadata -> Set of SOP Instance UIDs the viewer leaves out of the series list and thumbnails.
function supersededSopUids(metadata) {
  const owners = new Map(); // sop -> lower-case owner of a recognised workspace object
  const marked = []; // {sop, marker}
  for (const series of (metadata && metadata.series) || []) {
    for (const inst of (series && series.instances) || []) {
      const sop = inst && inst.SOPInstanceUID;
      if (!sop || isPlainImage(inst)) continue;
      const marker = workspaceMarkerOf(inst);
      if (marker) {
        owners.set(sop, String(marker.user || "").toLowerCase());
        marked.push({ sop, marker });
      } else if (MEASURE_LABELS.includes(String(Array.isArray(inst.ContentLabel) ? inst.ContentLabel[0] : inst.ContentLabel || "").trim())) {
        const stored = privateJson(inst, _privateTags.ELEMENT_RECORDS);
        if (stored && stored.by) owners.set(sop, String(stored.by).toLowerCase());
      }
    }
  }
  const hidden = new Set();
  for (const { sop, marker } of marked) {
    if (marker.empty) hidden.add(sop);
    const user = String(marker.user || "").toLowerCase();
    for (const target of marker.supersedes) if (owners.get(target) === user) hidden.add(target);
  }
  return hidden;
}

// ---- Metadata the KOS/PR split rules read (buildSeriesList copies it onto the instance
// records, so splitIntoVirtualSeries stays pure over records) ----

// IOCM rejection note document titles (PS3.3 KOS Document Title, CID 7011): a "delete these
// instances" instruction, not a selection anyone reads.
const KOS_REJECTION_NOTE_CODES = new Set(["113001", "113037", "113038", "113039"]);

function dicomText(value) {
  return seriesParts().dicomText(value);
}

function getKosDocumentTitle(kosMetadata) {
  const code = Array.isArray(kosMetadata && kosMetadata.ConceptNameCodeSequence) ? kosMetadata.ConceptNameCodeSequence[0] : null;
  return {
    meaning: code ? dicomText(code.CodeMeaning) || null : null,
    value: code ? dicomText(code.CodeValue) : "",
    scheme: code ? dicomText(code.CodingSchemeDesignator) : "",
  };
}

function isKosRejectionNote(kosMetadata) {
  const title = getKosDocumentTitle(kosMetadata);
  return KOS_REJECTION_NOTE_CODES.has(title.value) && (!title.scheme || title.scheme === "DCM");
}

// ReferencedSeriesSequence of a PR. A Blending state has none of its own: that of the images underneath, which it is shown on.
// Some vendors leave the (required) sequence out and name the images only in the items for them: it is made of those then, each in
// the series that `seriesOf` (studySeriesOf) finds it in.
function presentationStateSeriesRefs(prMetadata, seriesOf = () => "") {
  const of = DV.colourStates ? DV.colourStates.underneath(prMetadata) : prMetadata;
  const listOf = (value) => (Array.isArray(value) ? value : []);
  const stated = listOf(of && of.ReferencedSeriesSequence);
  if (!of || stated.some((series) => series && listOf(series.ReferencedImageSequence).length)) return stated;
  const bySeries = new Map();
  const seen = new Set();
  for (const item of [of.SoftcopyVOILUTSequence, of.DisplayedAreaSelectionSequence, of.GraphicAnnotationSequence].flatMap(listOf)) {
    for (const ref of listOf(item && item.ReferencedImageSequence)) {
      const sop = dicomText(ref && ref.ReferencedSOPInstanceUID);
      if (!sop || seen.has(sop)) continue;
      seen.add(sop);
      const series = seriesOf(sop);
      if (!bySeries.has(series)) bySeries.set(series, { SeriesInstanceUID: series, ReferencedImageSequence: [] });
      bySeries.get(series).ReferencedImageSequence.push(ref);
    }
  }
  return bySeries.size ? [...bySeries.values()] : stated;
}

// (SOP Instance UID) -> its SeriesInstanceUID in the study, or "". Most states name the series themselves: nothing is read until it is asked.
function studySeriesOf(metadata) {
  let series = null;
  return (sop) => {
    if (!series) series = new Map(((metadata && metadata.series) || []).flatMap((s) => (s.instances || []).map((inst) => [inst.SOPInstanceUID, s.SeriesInstanceUID])));
    return series.get(sop) || "";
  };
}

// Sorted unique SeriesInstanceUIDs of the image series a PR references (PR-to-PR references,
// a "meta" PR's bookkeeping, don't count).
function getPresentationStateReferencedImageSeriesUids(prMetadata, seriesOf) {
  const uids = new Set();
  const seriesRefs = presentationStateSeriesRefs(prMetadata, seriesOf);
  seriesRefs.forEach((seriesRef) => {
    const uid = dicomText(seriesRef && seriesRef.SeriesInstanceUID);
    const imageRefs = Array.isArray(seriesRef && seriesRef.ReferencedImageSequence) ? seriesRef.ReferencedImageSequence : [];
    if (uid && imageRefs.some((ref) => !isPresentationStateSopClassUid(ref.ReferencedSOPClassUID))) uids.add(uid);
  });
  return [...uids].sort();
}

// A state is called after the series it is of (`names`); of more than these, what it calls itself says more.
const PR_LABEL_MAX_SERIES = 3;
function presentationStateLabel(names, prMetadata, seriesDescription = "") {
  const own = names.length > PR_LABEL_MAX_SERIES
    ? dicomText(prMetadata.ContentDescription) || seriesDescription || dicomText(prMetadata.ContentLabel) : "";
  return own || names.join(" + ");
}

// Which "presentation" a PR belongs to: PRs saved together in one session (same label, creation
// date/time and creator) over the same image series are one thing to a reader. Some workstations
// save one PR per annotated image of a series (one session -> 30 PRs, one group); Agfa saves one
// PR per series with identical label/time/creator (one session -> one group per series).
function getPresentationStateGroupKey(prMetadata, seriesOf) {
  const m = prMetadata || {};
  return [
    dicomText(m.ContentLabel), dicomText(m.PresentationCreationDate), dicomText(m.PresentationCreationTime),
    dicomText(m.ContentCreatorName), getPresentationStateReferencedImageSeriesUids(m, seriesOf).join(","),
    // Each state in colour is a look of its own.
    ...(DV.colourStates && DV.colourStates.isOne(m) ? [dicomText(m.SOPInstanceUID)] : []),
  ].join("|");
}

// "SMITH^JANE^Q" -> "Jane Smith" (the readable part of a DICOM PN; an all-caps name, as most
// systems store them, is title-cased).
function formatPersonNameShort(value) {
  const parts = dicomText(value).split("=")[0].split("^").map((p) => p.trim());
  const name = [parts[1], parts[0]].filter(Boolean).join(" ");
  if (name !== name.toUpperCase()) return name;
  return name.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (match, sep, letter) => sep + letter.toUpperCase());
}

// "HHMMSS.frac" (or the old "HH:MM:SS") -> "HH:MM", "" if unparseable.
function formatDicomTimeShort(value) {
  const match = dicomText(value).replace(/:/g, "").match(/^(\d{2})(\d{2})/);
  return match ? `${match[1]}:${match[2]}` : "";
}

// The record fields the view/KOS/PR split rules need (see splitIntoVirtualSeries); none for other kinds.
// seriesLabelByUid: SeriesInstanceUID -> display name, for a PR group's label; seriesOf: studySeriesOf.
function describeSplitFieldsForRecord(kind, inst, seriesLabelByUid, seriesOf) {
  if (kind === "image") {
    // The instance's own values only: series-level ones are one representative file's (see buildSeriesEntry).
    return { ...seriesParts().viewFields(inst), setFields: seriesParts().setFields(inst) };
  }
  if (kind === "kos") {
    return { kosTitle: getKosDocumentTitle(inst).meaning, rejectionNote: isKosRejectionNote(inst) };
  }
  if (kind === "pr") {
    const names = [...new Set(getPresentationStateReferencedImageSeriesUids(inst, seriesOf)
      .map((uid) => seriesLabelByUid.get(uid))
      .filter(Boolean))];
    return {
      prGroup: {
        key: getPresentationStateGroupKey(inst, seriesOf),
        displayable: isDisplayablePresentationState(inst),
        label: presentationStateLabel(names, inst) || null,
        creator: formatPersonNameShort(inst.ContentCreatorName) || null,
        time: formatDicomTimeShort(inst.PresentationCreationTime) || null,
      },
    };
  }
  return null;
}

// The first non-empty value of a DICOM keyword across raw records (dcmnorm reports an empty tag as null).
function firstRecordValue(records, keyword) {
  for (const record of records) {
    const value = record ? record[keyword] : null;
    if (value != null && value !== "") return value;
  }
  return null;
}

// What the Anatomic Region Sequence calls the body part, or null.
function recordAnatomicRegion(record) {
  const items = record ? record.AnatomicRegionSequence : null;
  const meaning = Array.isArray(items) && items[0] ? items[0].CodeMeaning : null;
  return meaning ? String(meaning) : null;
}

// ImageOrientationPatient as numbers, or null. Enhanced multi-frame files carry it in the functional
// groups instead of at the top level (shared, or per frame: the first frame's stands for the series).
function recordImageOrientation(records) {
  const plain = splitDicomMultiValue(firstRecordValue(records, "ImageOrientationPatient"));
  if (plain.length >= 6) return plain.slice(0, 6);
  for (const record of records) {
    for (const groups of [record && record.SharedFunctionalGroupsSequence, record && record.PerFrameFunctionalGroupsSequence]) {
      const plane = Array.isArray(groups) && groups[0] ? groups[0].PlaneOrientationSequence : null;
      const iop = Array.isArray(plane) && plane[0] ? splitDicomMultiValue(plane[0].ImageOrientationPatient) : [];
      if (iop.length >= 6) return iop.slice(0, 6);
    }
  }
  return null;
}

// One seriesList entry from a subset of a series' instance records (the whole series, or one
// virtual part). `virtual` is null for an unsplit series.
function buildSeriesEntry(metadata, series, sIndex, partInstances, allImageCount, virtual) {
  // An all-WSI part is one slide: its image instance is the base level (the viewer opens the rest by the
  // group), LABEL and OVERVIEW are not images of the series.
  // Only when the part holds every image of the series: a mixed series (WSI and other images) stays a normal one.
  const slide = partInstances.filter((inst) => inst.kind === "image").length === allImageCount ? groupSlideSeries(partInstances) : null;
  const instances = slide
    ? [...partInstances.filter((inst) => inst.kind !== "image"), ...slide.levels.slice(0, 1)]
    : partInstances;
  const imageInstances = instances.filter((inst) => inst.kind === "image");
  // The MPR volume is built from the whole series by UID, so only an entry holding every image of the series may use it -
  // at most one part per series. A set's is built of its own images (volumeSlices).
  const isSet = !!(virtual && virtual.set);
  const parallelStack = !slide && (isSet || imageInstances.length === allImageCount) && isParallelSliceStack(series.instances || [], imageInstances);
  const stackEligible = !slide && isFrameStackEligible(series.instances || [], imageInstances);
  const pdfInstances = instances.filter((inst) => inst.kind === "pdf");
  const srInstances = instances.filter((inst) => inst.kind === "sr");
  const kosInstances = instances.filter((inst) => inst.kind === "kos");
  const prInstances = instances.filter((inst) => inst.kind === "pr");
  // The first image, not a middle one - this doubles as the thumbnail source (loadThumbnail)
  // AND is what _selectSeriesIndex actually opens a series on (selectedSeriesImageIndex = 0).
  // Picking any other instance here means the thumbnail prefetch warms the cache for an
  // instance nobody's about to look at, while the real first-open fetch misses that cache
  // entirely and pays for its own separate round trip.
  const representative = slide
    ? slide.thumbnail
    : imageInstances.length > 0
    ? imageInstances[0]
    : (pdfInstances[0] || srInstances[0] || kosInstances[0] || prInstances[0] || instances[0] || null);

  // Tags for src/viewer/hanging-protocol.js, as read from the instance this entry opens on: series-level
  // values are just one file's (viewer-core's buildStudyMetadata spreads a representative row), and a
  // virtual part may hold different objects from that row. Unprocessed apart from orientation; null when absent.
  // A slide opens on its base level, whatever its thumbnail is.
  const rawInstances = series.instances || [];
  const opensOn = (slide && slide.levels[0]) || representative;
  const openingRecord = opensOn ? rawInstances.find((inst) => inst.SOPInstanceUID === opensOn.sopInstanceUID) : null;
  const tagRecords = [openingRecord, series, rawInstances[0]];
  // What differs from image to image is a part's own or nobody's: the series' row is another instance's. Only where no
  // instance has the attribute at all is the series' value every part's.
  const ownRecords = (...keywords) =>
    virtual && openingRecord && rawInstances.some((inst) => keywords.some((k) => firstRecordValue([inst], k) !== null)) ? [openingRecord] : tagRecords;
  const lateralityRecords = ownRecords("ImageLaterality", "Laterality");

  const baseId = series.SeriesInstanceUID || `series-${sIndex}`;
  return {
    id: virtual ? `${baseId}#${virtual.part}` : baseId,
    seriesInstanceUID: series.SeriesInstanceUID,
    seriesDescription: series.SeriesDescription || "",
    bodyPart: firstRecordValue(tagRecords, "BodyPartExamined"),
    anatomicRegion: tagRecords.map(recordAnatomicRegion).find(Boolean) || null,
    imageType: firstRecordValue(ownRecords("ImageType"), "ImageType"),
    protocolName: firstRecordValue(tagRecords, "ProtocolName"),
    laterality: firstRecordValue(lateralityRecords, "ImageLaterality") || firstRecordValue(lateralityRecords, "Laterality"),
    viewPosition: firstRecordValue(ownRecords("ViewPosition"), "ViewPosition"),
    // "FOR PROCESSING" (raw detector images, e.g. a mammo unit's tomo projections) is not for reading.
    presentationIntent: firstRecordValue(ownRecords("PresentationIntentType"), "PresentationIntentType"),
    imageOrientation: recordImageOrientation(virtual && openingRecord && rawInstances.some((inst) => recordImageOrientation([inst])) ? [openingRecord] : tagRecords),
    // Every image has full slice geometry and they all share one orientation - what a server
    // volume build requires (see isParallelSliceStack). MprController.isSeriesEligible gates the
    // volume/MPR path on it; set to false later if the server still rejects the volume.
    parallelStack,
    // Of a set: the images that its volume is made of, [{sop, frame}] (getSeriesVolumeCacheKey). null: the series' images.
    volumeSlices: isSet ? imageInstances.map((inst) => ({ sop: inst.sopInstanceUID, frame: 0 })) : null,
    // Which layer of its volume each image is, or null: then no image is drawn from the volume
    // (MprController.drawsImagesFromVolume). Null later, too, if the volume that came is another one.
    volumeLayers: parallelStack ? volumeLayersOfImages(series.instances || [], imageInstances) : null,
    // One shared frame-stack texture is possible (see isFrameStackEligible, incl. this
    // workstation's size limit, gpuMaxStackBytes); set false later if the server still refuses the stack
    // (STACK_UNSUPPORTED_CODES, GPU_VOLUME_TOO_LARGE).
    stackEligible,
    seriesNumber: series.SeriesNumber || (sIndex + 1),
    modality: series.Modality || metadata.Modality || "",
    sopClassUID: opensOn ? opensOn.sopClassUID || "" : "",
    instances,
    imageCount: imageInstances.length,
    pdfCount: pdfInstances.length,
    srCount: srInstances.length,
    kosCount: kosInstances.length,
    prCount: prInstances.length,
    otherCount: instances.length - imageInstances.length - pdfInstances.length - srInstances.length - kosInstances.length - prInstances.length,
    representative,
    ...(slide ? { slide, slideChannels: slideChannelCount(slide, rawInstances) } : {}),
    // { part (1-based), partCount, kind: "images"|"multiframe"|"set"|"pdf"|"kos"|"pr"|"mixed", label } for one part
    // of a split series (see splitIntoVirtualSeries), else null. Of a set also `set`: { index (1-based), count, values }.
    virtual: virtual || null,
  };
}

// Pure: takes a studies.metadata response's `.metadata` and returns the series array the rest of
// the viewer works with - one entry per series, or per part of a split series (see
// splitIntoVirtualSeries). No globals read or written. isWhole(seriesUid): whether the reader wants the sets of that series as
// one series; canSplit false: no series is split into sets.
function buildSeriesList(metadata, { isWhole = () => false, canSplit = true } = {}) {
  const out = [];
  const superseded = supersededSopUids(metadata);
  // The series has the attributes of its first object: whether an object holds a report, only its own say.
  // Only what its kind is known by: a copy of all attributes, for each of thousands of images, takes long.
  const withSeries = (series, inst) => {
    const of = { ValueType: inst.ValueType, ContentSequence: inst.ContentSequence };
    for (const name of KIND_ATTRIBUTES) of[name] = name in inst ? inst[name] : series[name];
    return of;
  };
  // Without an image to lie over, a map of whole numbers is shown as the images that it has.
  const hasImages = (metadata.series || []).some((series) => (series.instances || []).some((inst) => classifyInstanceKind(withSeries(series, inst)) === "image"));
  const kindOf = (instance) => {
    const kind = classifyInstanceKind(instance);
    return kind === "map" && !hasImages && Number(instance.BitsAllocated) > 0 && Number(instance.BitsAllocated) <= 16 ? "image" : kind;
  };
  const seriesLabelByUid = new Map();
  const seriesOf = studySeriesOf(metadata);
  (metadata.series || []).forEach((series, sIndex) => {
    if (series.SeriesInstanceUID) seriesLabelByUid.set(series.SeriesInstanceUID, series.SeriesDescription || t("Series {number}", { number: series.SeriesNumber || sIndex + 1 }));
  });
  (metadata.series || []).forEach((series, sIndex) => {
    const shown = (series.instances || []).filter((inst) => !!inst.SOPInstanceUID && !superseded.has(inst.SOPInstanceUID));
    // Every object of the series superseded (the key image or measurement series after a delete): no thumbnail.
    if (!shown.length && (series.instances || []).length) return;
    const instances = shown
      .map((inst, iIndex) => {
        const kind = kindOf(withSeries(series, inst));
        return {
          studyInstanceUID: metadata.StudyInstanceUID,
          seriesInstanceUID: series.SeriesInstanceUID,
          sopInstanceUID: inst.SOPInstanceUID,
          sopClassUID: inst.SOPClassUID || series.SOPClassUID || metadata.SOPClassUID || "",
          modality: inst.Modality || series.Modality || metadata.Modality || "",
          kind,
          title: inst.InstanceNumber || `${sIndex + 1}.${iIndex + 1}`,
          InstanceNumber: inst.InstanceNumber,
          numberOfFrames: inst.NumberOfFrames,
          recommendedDisplayFrameRate: inst.RecommendedDisplayFrameRate,
          cineRate: inst.CineRate,
          frameTime: inst.FrameTime,
          frameTimeVector: inst.FrameTimeVector,
          recommendedDisplayFrameRateInFloat: inst.RecommendedDisplayFrameRateInFloat,
          imageType: inst.ImageType,
          conversionType: inst.ConversionType,
          totalPixelMatrixColumns: inst.TotalPixelMatrixColumns,
          totalPixelMatrixRows: inst.TotalPixelMatrixRows,
          columns: inst.Columns,
          rows: inst.Rows,
          ...describeSplitFieldsForRecord(kind, inst, seriesLabelByUid, seriesOf),
        };
      })
      .sort((a, b) => instanceOrderValue(a, 0) - instanceOrderValue(b, 0));

    const allImageCount = instances.filter((inst) => inst.kind === "image").length;
    const asOne = canSplit && isWhole(series.SeriesInstanceUID);
    const parts = splitIntoVirtualSeries(instances, { isWhole: asOne || !canSplit });
    const held = asOne ? seriesParts().splitImages(instances.filter((inst) => inst.kind === "image")).sets : null;
    parts.forEach((part, partIndex) => {
      const virtual = parts.length > 1
        ? { part: partIndex + 1, partCount: parts.length, kind: part.kind, label: part.label, ...(part.set ? { set: part.set } : {}) }
        : null;
      const entry = buildSeriesEntry(metadata, series, sIndex, part.instances, allImageCount, virtual);
      // How many sets the series has, also while the reader has them as one series; 0: none.
      entry.setCount = virtual && virtual.set ? virtual.set.count : held ? held.length : 0;
      out.push(entry);
    });
  });

  out.sort((a, b) => {
    const rankDiff = getSeriesRank(a) - getSeriesRank(b);
    if (rankDiff !== 0) return rankDiff;
    const aSeriesNumber = Number(a.seriesNumber);
    const bSeriesNumber = Number(b.seriesNumber);
    if (Number.isFinite(aSeriesNumber) && Number.isFinite(bSeriesNumber) && aSeriesNumber !== bSeriesNumber) {
      return aSeriesNumber - bSeriesNumber;
    }
    const descDiff = String(a.seriesDescription || "").localeCompare(String(b.seriesDescription || ""));
    if (descDiff !== 0) return descDiff;
    // Parts of one split series stay in part order (only compared within the same series, so
    // two different series that tie on everything above keep their input order).
    if (a.virtual && b.virtual && a.seriesInstanceUID === b.seriesInstanceUID) return a.virtual.part - b.virtual.part;
    return 0;
  });

  return out;
}

// The name the viewer shows for a series: its description (or "Series N"), plus the part label
// for one part of a split series (see splitIntoVirtualSeries).
function getSeriesDisplayLabel(seriesInfo) {
  if (!seriesInfo) return "";
  const virtual = seriesInfo.virtual;
  // A KOS/PR part of an undescribed series (the usual case) is named by its part label alone
  // ("Of Interest", "BONE"): "Series 503 · BONE" only adds a number nobody reads by. The
  // thumbnail's KO/PR badge already says what it is.
  if (virtual && virtual.label && !seriesInfo.seriesDescription && (virtual.kind === "kos" || virtual.kind === "pr")) return virtual.label;
  const base = seriesInfo.seriesDescription || t("Series {number}", { number: seriesInfo.seriesNumber });
  return virtual && virtual.label ? `${base} · ${virtual.label}` : base;
}

// Index into seriesList of the entry holding a given instance - the right part of a split
// series - falling back to the first entry with that series UID, else -1.
function findSeriesIndexForInstance(seriesList, seriesInstanceUID, sopInstanceUID) {
  const list = seriesList || [];
  let firstForSeries = -1;
  for (let index = 0; index < list.length; index++) {
    const candidate = list[index];
    if (candidate.seriesInstanceUID !== seriesInstanceUID) continue;
    if (firstForSeries < 0) firstForSeries = index;
    if (sopInstanceUID && (candidate.instances || []).some((inst) => inst.sopInstanceUID === sopInstanceUID)) return index;
  }
  return firstForSeries;
}

// ---- KOS/Presentation State reference resolution (shared between series-panel.js's thumbnail
// rendering and viewport-controller.js's full pane-activation - both need "which real image(s)
// does this KOS/PR object point at", just at different levels of detail: a thumbnail only needs
// the first one, a pane activation needs the full annotation/crop/window plan) ----

function splitDicomMultiValue(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw.map(Number).filter((n) => Number.isFinite(n));
  }
  return String(raw)
    .split("\\")
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n));
}

// Recursively collects every IMAGE content item referenced by a KOS's (or SR's) ContentSequence.
function collectSrImageReferences(nodes, out) {
  if (!Array.isArray(nodes)) return;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    if (node.ValueType === "IMAGE") {
      const ref = Array.isArray(node.ReferencedSOPSequence) ? node.ReferencedSOPSequence[0] : null;
      const sopInstanceUID = ref ? ref.ReferencedSOPInstanceUID : null;
      if (sopInstanceUID) {
        let frameIndex = 0;
        const frameNumber = parseDicomNumeric(ref && ref.ReferencedFrameNumber);
        if (Number.isFinite(frameNumber) && frameNumber > 0) {
          frameIndex = frameNumber - 1;
        }
        out.push({ sopInstanceUID, frameIndex });
      }
    }
    if (Array.isArray(node.ContentSequence)) {
      collectSrImageReferences(node.ContentSequence, out);
    }
  }
}

// Flattens every entry across a Presentation State's ReferencedSeriesSequence[].
// ReferencedImageSequence[] into a simple list. Includes PR-to-PR references (a "meta" PR
// bundling other PRs instead of referencing real images) so callers can filter those out.
function collectPresentationStateReferencedImageRefs(prMetadata) {
  const out = [];
  const seriesRefs = presentationStateSeriesRefs(prMetadata);
  seriesRefs.forEach((seriesRef) => {
    const imageRefs = Array.isArray(seriesRef.ReferencedImageSequence) ? seriesRef.ReferencedImageSequence : [];
    imageRefs.forEach((imgRef) => {
      const sopInstanceUID = String(imgRef.ReferencedSOPInstanceUID || "").trim();
      if (!sopInstanceUID) return;
      out.push({
        sopInstanceUID,
        sopClassUID: String(imgRef.ReferencedSOPClassUID || "").trim(),
        frameNumber: parseDicomNumeric(imgRef.ReferencedFrameNumber),
      });
    });
  });
  return out;
}

// Some workstations (seen from Agfa) save a "meta" PR whose ReferencedSeriesSequence points at
// other PR objects rather than images - bookkeeping for their own UI, not a real display state.
// Only expose PR objects that reference at least one actual image.
function isDisplayablePresentationState(prMetadata) {
  return collectPresentationStateReferencedImageRefs(prMetadata)
    .some((ref) => !isPresentationStateSopClassUid(ref.sopClassUID));
}

// Standard DICOM graphic types that are literally an ordered list of points (safe to render as
// an SVG polyline with no further interpretation). ELLIPSE (4 points: the major axis end points, then
// the minor axis end points, PS3.3 C.10.5.1.2) is turned into a closed polygon by prEllipsePolygon -
// Measurement GSPS from other tools write ellipse ROIs that way. CIRCLE/POINT are not
// handled: we've never seen them in the field, and getting the math wrong would draw misleading
// shapes over a diagnostic image.
const PR_LITERAL_POINT_GRAPHIC_TYPES = new Set(["POLYLINE", "INTERPOLATED"]);

// ELLIPSE graphic data -> a closed polygon (72 segments) in the same image pixel space.
function prEllipsePolygon(points, segments = 72) {
  if (!Array.isArray(points) || points.length < 4) return null;
  const [a0, a1, b0, b1] = points;
  const cx = (a0[0] + a1[0]) / 2;
  const cy = (a0[1] + a1[1]) / 2;
  const major = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]) / 2;
  const minor = Math.hypot(b1[0] - b0[0], b1[1] - b0[1]) / 2;
  if (!(major > 0) || !(minor > 0)) return null;
  const angle = Math.atan2(a1[1] - a0[1], a1[0] - a0[0]);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const out = [];
  for (let i = 0; i <= segments; i++) {
    const t = (2 * Math.PI * i) / segments;
    const x = major * Math.cos(t);
    const y = minor * Math.sin(t);
    out.push([cx + x * cos - y * sin, cy + x * sin + y * cos]);
  }
  return out;
}

// What a state says that isn't drawn, as words: a reader who sees no more than the plain image has to know that there is more.
function unshownOfPresentationState(prMetadata) {
  const m = prMetadata || {};
  const listOf = (value) => (Array.isArray(value) ? value : []);
  const isBoxed = (text) => splitDicomMultiValue(text.BoundingBoxTopLeftHandCorner).length > 1 && splitDicomMultiValue(text.BoundingBoxBottomRightHandCorner).length > 1;
  const isDrawn = (graphic) => ["POLYLINE", "INTERPOLATED", "ELLIPSE"].includes(dicomText(graphic.GraphicType).toUpperCase());
  const hasMarks = listOf(m.GraphicAnnotationSequence).some((item) => (listOf(item.TextObjectSequence).length + listOf(item.GraphicObjectSequence).length > 0 && !listOf(item.ReferencedImageSequence).length)
    || listOf(item.TextObjectSequence).some((text) => text.UnformattedTextValue && !isBoxed(text)) || listOf(item.GraphicObjectSequence).some((graphic) => !isDrawn(graphic)));
  return [
    ...(hasMarks ? ["marks"] : []),
    ...(Number(dicomText(m.ImageRotation)) || dicomText(m.ImageHorizontalFlip) === "Y" ? ["turned"] : []),
    ...(dicomText(m.ShutterShape) ? ["shutter"] : []),
    ...(dicomText(m.PresentationLUTShape) === "INVERSE" ? ["inverted"] : []),
  ];
}

// What a plan does to its images, for the pane to say.
function describePresentationStatePlan(plan) {
  const entries = [...plan.perImage.values()];
  const some = (has) => entries.some(has);
  return { hasMarks: some((e) => e.annotations.length > 0), hasWindow: some((e) => e.windowCenter != null), hasArea: some((e) => !!e.crop), unshown: plan.unshown };
}

// Builds a per-referenced-image application plan for one Presentation State: window/level,
// displayed-area crop, and graphic annotations, keyed by SOPInstanceUID. Computed once when a PR
// is selected (not per-render) since it only depends on the PR object itself.
function buildPresentationStatePlan(prMetadata) {
  // seriesWindowCenter/seriesWindowWidth: the window/level of the first referenced image that
  // has one, used as a single stand-in value both to warm the whole target series' cache
  // (prefetchSeriesForWindowLevelChange/getFrameCacheKey only support one uniform value per
  // series) and as the thumbnail preview's own window. Real-world Presentation States we've seen
  // apply one WindowCenter/WindowWidth pair to their entire referenced series, so this is exact
  // for the common case; the per-image values in `perImage` below are still what actually gets
  // applied when each image renders in a viewport pane.
  const plan = { referencedSopSet: new Set(), perImage: new Map(), seriesWindowCenter: null, seriesWindowWidth: null, unshown: unshownOfPresentationState(prMetadata) };
  if (!prMetadata) return plan;

  function ensureEntry(sop) {
    let entry = plan.perImage.get(sop);
    if (!entry) {
      entry = { windowCenter: null, windowWidth: null, crop: null, annotations: [] };
      plan.perImage.set(sop, entry);
    }
    return entry;
  }

  collectPresentationStateReferencedImageRefs(prMetadata)
    .filter((ref) => !isPresentationStateSopClassUid(ref.sopClassUID))
    .forEach((ref) => {
      plan.referencedSopSet.add(ref.sopInstanceUID);
      ensureEntry(ref.sopInstanceUID);
    });

  const voiItems = Array.isArray(prMetadata.SoftcopyVOILUTSequence) ? prMetadata.SoftcopyVOILUTSequence : [];
  voiItems.forEach((item) => {
    const windowCenter = splitDicomMultiValue(item.WindowCenter)[0];
    const windowWidth = splitDicomMultiValue(item.WindowWidth)[0];
    if (!Number.isFinite(windowCenter) || !Number.isFinite(windowWidth)) return;
    const itemRefs = Array.isArray(item.ReferencedImageSequence) ? item.ReferencedImageSequence : [];
    const targets = itemRefs.length > 0
      ? itemRefs.map((r) => String(r.ReferencedSOPInstanceUID || "").trim()).filter(Boolean)
      : Array.from(plan.referencedSopSet); // no ReferencedImageSequence => applies to every referenced image
    targets.forEach((sop) => {
      const entry = plan.perImage.get(sop);
      if (entry && entry.windowCenter == null) {
        entry.windowCenter = windowCenter;
        entry.windowWidth = windowWidth;
      }
    });
    if (plan.seriesWindowCenter == null) {
      plan.seriesWindowCenter = windowCenter;
      plan.seriesWindowWidth = windowWidth;
    }
  });

  const areaItems = Array.isArray(prMetadata.DisplayedAreaSelectionSequence) ? prMetadata.DisplayedAreaSelectionSequence : [];
  areaItems.forEach((item) => {
    const topLeft = splitDicomMultiValue(item.DisplayedAreaTopLeftHandCorner);
    const bottomRight = splitDicomMultiValue(item.DisplayedAreaBottomRightHandCorner);
    if (topLeft.length < 2 || bottomRight.length < 2) return;
    const crop = { left: topLeft[0], top: topLeft[1], right: bottomRight[0], bottom: bottomRight[1] };
    if (!(crop.right > crop.left) || !(crop.bottom > crop.top)) return;
    const itemRefs = Array.isArray(item.ReferencedImageSequence) ? item.ReferencedImageSequence : [];
    const targets = itemRefs.length > 0
      ? itemRefs.map((r) => String(r.ReferencedSOPInstanceUID || "").trim()).filter(Boolean)
      : Array.from(plan.referencedSopSet);
    targets.forEach((sop) => {
      const entry = plan.perImage.get(sop);
      if (entry && entry.crop == null) entry.crop = crop;
    });
  });

  const layerColorByName = new Map();
  const layerItems = Array.isArray(prMetadata.GraphicLayerSequence) ? prMetadata.GraphicLayerSequence : [];
  layerItems.forEach((layer) => {
    const rgb = splitDicomMultiValue(layer.GraphicLayerRecommendedDisplayRGBValue);
    if (rgb.length >= 3 && layer.GraphicLayer) {
      const to255 = (v) => Math.max(0, Math.min(255, Math.round((v / 65535) * 255)));
      layerColorByName.set(String(layer.GraphicLayer), `rgb(${to255(rgb[0])}, ${to255(rgb[1])}, ${to255(rgb[2])})`);
    }
  });

  const drawnOn = new Map(); // image sop -> [{annotation, drawn: what the object says, as ofWhich takes it}]
  const addAnnotation = (sop, annotation, drawn) => {
    if (!plan.perImage.has(sop)) return;
    if (!drawnOn.has(sop)) drawnOn.set(sop, []);
    drawnOn.get(sop).push({ annotation, drawn });
  };
  const annotationItems = Array.isArray(prMetadata.GraphicAnnotationSequence) ? prMetadata.GraphicAnnotationSequence : [];
  annotationItems.forEach((item) => {
    const itemRefs = Array.isArray(item.ReferencedImageSequence) ? item.ReferencedImageSequence : [];
    const targets = itemRefs.map((r) => String(r.ReferencedSOPInstanceUID || "").trim()).filter(Boolean);
    if (targets.length === 0) return; // annotation with no anchor image isn't actionable here
    const color = layerColorByName.get(String(item.GraphicLayer || "")) || "#ffd54a";

    const textItems = Array.isArray(item.TextObjectSequence) ? item.TextObjectSequence : [];
    textItems.forEach((textItem) => {
      const text = textItem.UnformattedTextValue;
      if (!text) return;
      const topLeft = splitDicomMultiValue(textItem.BoundingBoxTopLeftHandCorner);
      const bottomRight = splitDicomMultiValue(textItem.BoundingBoxBottomRightHandCorner);
      if (topLeft.length < 2 || bottomRight.length < 2) return;
      const annotation = {
        type: "text",
        x0: topLeft[0], y0: topLeft[1], x1: bottomRight[0], y1: bottomRight[1],
        text: String(text),
        justification: textItem.BoundingBoxTextHorizontalJustification || "LEFT",
        color,
      };
      targets.forEach((sop) => addAnnotation(sop, annotation, { text: annotation.text, at: topLeft }));
    });

    const graphicItems = Array.isArray(item.GraphicObjectSequence) ? item.GraphicObjectSequence : [];
    graphicItems.forEach((graphicItem) => {
      const graphicType = String(graphicItem.GraphicType || "").trim().toUpperCase();
      const pointCount = Number(graphicItem.NumberOfGraphicPoints) || 0;
      const ellipse = graphicType === "ELLIPSE";
      if ((!PR_LITERAL_POINT_GRAPHIC_TYPES.has(graphicType) && !ellipse) || pointCount < 2) return;
      const coords = splitDicomMultiValue(graphicItem.GraphicData);
      if (coords.length < pointCount * 2) return;
      let points = [];
      for (let i = 0; i < pointCount; i++) {
        points.push([coords[i * 2], coords[i * 2 + 1]]);
      }
      const drawn = { points };
      if (ellipse) points = prEllipsePolygon(points);
      if (!points) return;
      const annotation = { type: "polyline", points, color };
      targets.forEach((sop) => addAnnotation(sop, annotation, drawn));
    });
  });

  // Of an object that the viewer saved an annotation's `of` says which measurements it may be of (the one, or all of the
  // image where they can't be told apart), so that the pane can draw them as they read now.
  const saves = globalThis.DVMeasurementSave;
  const saved = saves && typeof saves.savedIn === "function" ? saves.savedIn(prMetadata) : null;
  for (const [sop, list] of drawnOn) {
    const here = saved && saved.get(sop);
    const whose = here && saves.ofWhich(here, list.map(({ drawn }) => drawn));
    const ofThe = (i) => (whose ? whose[i] && [whose[i]] : here);
    plan.perImage.get(sop).annotations = list.map(({ annotation }, i) => (ofThe(i) ? { ...annotation, of: ofThe(i) } : annotation));
  }

  return plan;
}

// Finds a real image instance's lightweight record (as buildSeriesList produces it) anywhere in
// the study by SOP UID - a KOS/PR's referenced images are almost never in that object's own
// (pixel-less) series, so this has to search across the whole study, not just one series.
function findImageInstanceInStudy(entry, sopInstanceUID) {
  const seriesList = (entry && entry.seriesList) || [];
  for (const series of seriesList) {
    const found = (series.instances || []).find((inst) => inst.kind === "image" && inst.sopInstanceUID === sopInstanceUID);
    if (found) return found;
  }
  return null;
}

// Which real series (by index into entry.seriesList) contribute at least one image referenced by
// `referencedSopSet`, ranked by how many of that series' instances are referenced - used both to
// build a PR's display label (from the series it actually modifies, since PR objects themselves
// often have a blank/generic SeriesDescription) and to know which series' caches to warm.
function findContributingSeriesForReferences(entry, referencedSopSet) {
  const seriesList = (entry && entry.seriesList) || [];
  const contributing = [];
  seriesList.forEach((candidate, index) => {
    if ((candidate.imageCount || 0) === 0) return; // only ever resolve against real image series
    let overlap = 0;
    (candidate.instances || []).forEach((inst) => {
      if (referencedSopSet.has(inst.sopInstanceUID)) overlap++;
    });
    if (overlap > 0) contributing.push({ index, overlap, seriesInstanceUID: candidate.seriesInstanceUID, seriesId: candidate.id });
  });
  contributing.sort((a, b) => b.overlap - a.overlap);
  return contributing;
}

// Resolves the first displayable KOS instance in `seriesInfo` (a KOS-only series, per
// getSeriesKosInstances) into a render-ready reference to its first referenced real image -
// used for that series' thumbnail. KOS shows the plain (unwindowed) image, same as opening it
// directly - a KOS is just a curated pointer to key images, not a re-windowing tool.
function resolveFirstKosReferenceForSeries(seriesInfo, entry) {
  const kosInstances = getSeriesKosInstances(seriesInfo);
  if (kosInstances.length === 0) return null;
  const kosMetadata = findInstanceMetadataInStudy(entry.metadata, seriesInfo.seriesInstanceUID, kosInstances[0].sopInstanceUID);
  if (!kosMetadata) return null;
  const refs = [];
  collectSrImageReferences(kosMetadata.ContentSequence, refs);
  if (refs.length === 0) return null;
  // Any instance of a slide previews the slide's own thumbnail: never one base-level tile, never the LABEL or OVERVIEW.
  const slideSeries = findSlideSeriesForSop(entry, refs[0].sopInstanceUID);
  if (slideSeries) {
    const thumb = slideSeries.slide.thumbnail;
    if (!thumb) return null;
    return {
      studyInstanceUID: thumb.studyInstanceUID,
      seriesInstanceUID: thumb.seriesInstanceUID,
      sopInstanceUID: thumb.sopInstanceUID,
      frameIndex: 0,
      windowCenter: null,
      windowWidth: null,
    };
  }
  const image = findImageInstanceInStudy(entry, refs[0].sopInstanceUID);
  if (!image) return null;
  return {
    studyInstanceUID: image.studyInstanceUID,
    seriesInstanceUID: image.seriesInstanceUID,
    sopInstanceUID: image.sopInstanceUID,
    frameIndex: refs[0].frameIndex || 0,
    windowCenter: null,
    windowWidth: null,
  };
}

// Merges several PRs' plans (one presentation group, see getPresentationStateGroupKey) into one:
// the union of their referenced images, each image's window/crop/annotations from the first PR
// that references it, and the first series-wide window any of them has. A group of per-image
// GSPS (one PR per annotated image) thereby becomes one browsable stack in which every image
// still shows its own PR's settings.
function mergePresentationStatePlans(plans) {
  if (plans.length === 1) return plans[0];
  const merged = { referencedSopSet: new Set(), perImage: new Map(), seriesWindowCenter: null, seriesWindowWidth: null, unshown: [...new Set(plans.flatMap((plan) => plan.unshown))] };
  plans.forEach((plan) => {
    plan.referencedSopSet.forEach((sop) => merged.referencedSopSet.add(sop));
    plan.perImage.forEach((entry, sop) => {
      if (!merged.perImage.has(sop)) merged.perImage.set(sop, entry);
    });
    if (!merged.colours && plan.colours) merged.colours = plan.colours;
    if (merged.seriesWindowCenter == null && plan.seriesWindowCenter != null) {
      merged.seriesWindowCenter = plan.seriesWindowCenter;
      merged.seriesWindowWidth = plan.seriesWindowWidth;
    }
  });
  return merged;
}

// Attempts to fully resolve ONE presentation group (the PR instances of a series that share a
// getPresentationStateGroupKey, in DICOM order) into everything both a thumbnail preview and a
// full pane activation need: the group's merged application plan, a display label derived from
// whichever real series it actually modifies (falling back to the PR's own description), and a
// render-ready reference to its first referenced image *with the PR's own window applied* -
// unlike KOS, a PR's whole reason for existing is to look different (a different window, crop,
// or annotations) from the plain image, so a plain thumbnail would defeat the point. Members
// that aren't displayable (see isDisplayablePresentationState's own doc: a "meta" PR bundling
// other PRs instead of referencing images) or reference nothing are skipped; `null` if no member
// is left, or none of the group's referenced images is present in this study's already-loaded
// data. The one place both getDisplayablePresentationStateInstances (what's even reachable) and
// resolvePresentationStateForSeries (activating a specific one) agree on what "usable" means, so
// those two can never disagree about which groups exist.
function tryResolvePresentationStateGroup(prInstances, seriesInfo, entry) {
  const members = [];
  prInstances.forEach((prInstance) => {
    const prMetadata = findInstanceMetadataInStudy(entry.metadata, seriesInfo.seriesInstanceUID, prInstance.sopInstanceUID);
    if (!prMetadata || !isDisplayablePresentationState(prMetadata)) return;
    const plan = buildPresentationStatePlan(prMetadata);
    if (plan.referencedSopSet.size === 0) return;
    if (DV.colourStates) DV.colourStates.addTo(plan, prMetadata, (series, sop) => findInstanceMetadataInStudy(entry.metadata, series, sop));
    members.push({ prInstance, prMetadata, plan });
  });
  if (members.length === 0) return null;

  const plan = mergePresentationStatePlans(members.map((m) => m.plan));
  let firstImage = null;
  for (const sop of plan.referencedSopSet) {
    firstImage = findImageInstanceInStudy(entry, sop);
    if (firstImage) break;
  }
  if (!firstImage) return null;

  const contributing = findContributingSeriesForReferences(entry, plan.referencedSopSet);
  const over = plan.colours && plan.colours.over ? findContributingSeriesForReferences(entry, new Set(plan.colours.over.images.map((i) => i.sop))) : [];
  const labelParts = [];
  [...contributing, ...over].forEach(({ index }) => {
    const desc = entry.seriesList[index].seriesDescription || t("Series {number}", { number: entry.seriesList[index].seriesNumber });
    if (!labelParts.includes(desc)) labelParts.push(desc);
  });
  const label = labelParts.length > 0
    ? presentationStateLabel(labelParts, members[0].prMetadata, seriesInfo.seriesDescription)
    : (seriesInfo.seriesDescription || t("Series {number}", { number: seriesInfo.seriesNumber }));
  const firstEntry = plan.perImage.get(firstImage.sopInstanceUID);
  const hasOwnWindow = firstEntry && firstEntry.windowCenter != null;

  return {
    // The group's first displayable PR - an "a PR is active" marker and the group's identity.
    sopInstanceUID: members[0].prInstance.sopInstanceUID,
    prMetadata: members[0].prMetadata,
    prMetadataList: members.map((m) => m.prMetadata),
    plan,
    label,
    // seriesList ids (distinct per part of a split series) - what the W/L cache warm-up targets.
    contributingSeriesIds: contributing.map((c) => c.seriesId),
    thumbnailRef: {
      studyInstanceUID: firstImage.studyInstanceUID,
      seriesInstanceUID: firstImage.seriesInstanceUID,
      sopInstanceUID: firstImage.sopInstanceUID,
      frameIndex: 0,
      windowCenter: hasOwnWindow ? firstEntry.windowCenter : plan.seriesWindowCenter,
      windowWidth: hasOwnWindow ? firstEntry.windowWidth : plan.seriesWindowWidth,
    },
  };
}

// Every presentation group in `seriesInfo` (its PR instances grouped by
// getPresentationStateGroupKey, in DICOM order of each group's first instance) that
// tryResolvePresentationStateGroup can actually resolve - the canonical "reachable" sequence for
// Instance-level navigation and counting, so "Presentation State N/M" and prev/next (see
// ViewportController.navigateContainerInstances) only ever refer to groups that actually resolve
// to something. A group, not a single PR instance, is the unit: a workstation that saves
// one GSPS per annotated image would otherwise turn one reading session into 30 separate
// one-image "documents" to page through, where a reader expects one stack to scroll. Without
// the resolvability filter, a non-displayable "meta" PR could occupy a real slot in the sequence
// - initial activation would skip over it, but stepping back toward it would fail with no way to
// actually reach it, while the toolbar's Previous button showed as enabled the whole time.
// Computed fresh each call (a full plan build per PR) rather than cached - this only runs while a
// PR-bearing series is actually being displayed/navigated, not on every unrelated render.
function getDisplayablePresentationStateInstances(seriesInfo, entry) {
  const groups = new Map();
  const seriesOf = studySeriesOf(entry.metadata);
  getSeriesPrInstances(seriesInfo).forEach((prInstance) => {
    const prMetadata = findInstanceMetadataInStudy(entry.metadata, seriesInfo.seriesInstanceUID, prInstance.sopInstanceUID);
    if (!prMetadata || !isDisplayablePresentationState(prMetadata)) return;
    const key = getPresentationStateGroupKey(prMetadata, seriesOf);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(prInstance);
  });
  const out = [];
  groups.forEach((prInstances) => {
    const resolved = tryResolvePresentationStateGroup(prInstances, seriesInfo, entry);
    if (resolved) out.push(resolved);
  });
  return out;
}

// Why none of a series' presentation states can be shown: "states" (they are of other states), "none" (they name no image) or "away" (images that
// aren't in the study).
function whyNoPresentationState(seriesInfo, entry) {
  const states = getSeriesPrInstances(seriesInfo)
    .map(({ sopInstanceUID }) => findInstanceMetadataInStudy(entry.metadata, seriesInfo.seriesInstanceUID, sopInstanceUID)).filter(Boolean);
  if (states.some(isDisplayablePresentationState)) return "away";
  return states.some((pr) => collectPresentationStateReferencedImageRefs(pr).length) ? "states" : "none";
}

// Resolves the `displayableIndex`-th group (0-based) of getDisplayablePresentationStateInstances'
// own ordering - used both for the initial activation (index 0: the first reachable one) and for
// stepping (the caller already knows which reachable index it wants next/previous, since
// _containerInstanceKindAndList reports bounds/counts against this exact same list).
function resolvePresentationStateForSeries(seriesInfo, entry, displayableIndex = 0) {
  const resolvedList = getDisplayablePresentationStateInstances(seriesInfo, entry);
  const resolved = resolvedList[displayableIndex];
  return resolved ? { ...resolved, containerIndex: displayableIndex } : null;
}

// Single entry point series-panel.js uses to decide what a KOS/PR series' thumbnail should
// actually show - null for anything else (a plain image series already has its own path).
function resolveThumbnailReferenceForSeries(seriesInfo, entry) {
  const kind = seriesInfo.representative && seriesInfo.representative.kind;
  if (kind === "kos") return resolveFirstKosReferenceForSeries(seriesInfo, entry);
  if (kind === "pr") {
    const resolved = resolvePresentationStateForSeries(seriesInfo, entry);
    return resolved ? resolved.thumbnailRef : null;
  }
  return null;
}

// A global in the browser (series-panel.js and viewport-controller.js use it); delegates to the page's one
// helper (src/viewer/lib/html-escape.js) when the page loaded it, else (node tests) the same escaping inline.
function escapeHtml(value) {
  if (typeof DVHtml !== "undefined" && DVHtml && typeof DVHtml.escapeHtml === "function") return DVHtml.escapeHtml(value);
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/`/g, "&#96;");
}

function getInstanceCacheLookupKey(studyInstanceUID, seriesInstanceUID, sopInstanceUID) {
  return `${studyInstanceUID || ""}|${seriesInstanceUID || ""}|${sopInstanceUID || ""}`;
}

// Shared in-memory (StudyStore#seriesImageCache) key for a rendered frame. A manually-applied
// Window/Level gets its own slot per instance/frame (distinct from the "auto" slot).
function getFrameCacheKey(sopInstanceUID, frameIndex, windowCenter, windowWidth) {
  const windowSuffix = windowCenter != null && windowWidth != null ? `:w${windowCenter}:${windowWidth}` : "";
  return `${sopInstanceUID}${contentMark("", "", sopInstanceUID)}:f${frameIndex}${windowSuffix}`;
}

// A study from a host's storage changes while it is open: an object is replaced under its own UID, or a part of it was no
// good. Every key of something decoded has the content's version in it (contentVersion of the source, study-source.js), so
// what was made from the old bytes is never taken for the new, also when it lands late. "" where the source has no versions:
// the keys of files are as they were.
function contentHasVersions() {
  return !!stackSlabSource && typeof stackSlabSource.contentVersion === "function";
}

function contentMark(studyInstanceUID, seriesInstanceUID, sopInstanceUID) {
  if (!contentHasVersions()) return "";
  const version = stackSlabSource.contentVersion(studyInstanceUID, seriesInstanceUID, sopInstanceUID);
  return version ? `@${version}` : "";
}

// What was learnt of a series by asking for it (no shared stack, no volume) holds for the content that was asked for. It
// still does when the study is read again, not when the content is another one.
function noteRefused(seriesInfo, what) {
  seriesInfo[what] = false;
  const first = (seriesInfo.instances || [])[0];
  if (!contentHasVersions() || !first) return;
  const mark = contentMark(first.studyInstanceUID, seriesInfo.seriesInstanceUID);
  seriesInfo.refused = { ...seriesInfo.refused, [what]: mark };
}

function stillRefused(studyInstanceUID, seriesInfo) {
  const mark = contentMark(studyInstanceUID, seriesInfo.seriesInstanceUID);
  const held = Object.entries(seriesInfo.refused || {}).filter(([, of]) => of === mark);
  return { refused: Object.fromEntries(held), ...Object.fromEntries(held.map(([what]) => [what, false])) };
}

// A series' frame stack is packed in the order of its list of images, so its key has that list in it too: an image that came
// in between moves every later layer.
function seriesListMark(seriesInfo) {
  if (!contentHasVersions()) return "";
  if (seriesInfo.listMarkOf !== seriesInfo.instances) {
    let hash = 5381;
    for (const { sopInstanceUID } of seriesInfo.instances || []) {
      for (let i = 0; i < sopInstanceUID.length; i += 1) hash = (Math.imul(hash, 33) ^ sopInstanceUID.charCodeAt(i)) >>> 0;
    }
    Object.assign(seriesInfo, { listMarkOf: seriesInfo.instances, listMark: `.${(seriesInfo.instances || []).length}.${hash.toString(36)}` });
  }
  return seriesInfo.listMark;
}

// ---- GPU/lossless-texture OPFS cache keys - shared by every caller that fetches or caches a
// texture payload (per-pane background upgrades in mpr-controller.js/viewport-controller.js,
// and StudyStore's own background lossless-prefetch queue below). Pulled out as pure functions,
// not left as instance methods on whichever controller happened to fetch first, because the key
// format encodes no dimension/quality info at all - if two call sites ever computed a key
// differently, one side's cache write would silently never be found by the other's read. ----

function getGpuVolumeCacheKey(studyInstanceUID, seriesInstanceUID) {
  return `${studyInstanceUID}/${seriesInstanceUID}/volume${contentMark(studyInstanceUID, seriesInstanceUID)}`;
}

// What a volume's key ends with when it is made of some of its series' images, [{sop, frame}]; "" for null.
function volumeSlicesMark(slices) {
  return slices && slices.length ? `#${slices[0].sop}:${slices[0].frame}` : "";
}

// The volume of a seriesList entry: of its own images, where it is a set of the series.
function getSeriesVolumeCacheKey(studyInstanceUID, seriesInfo) {
  return `${getGpuVolumeCacheKey(studyInstanceUID, seriesInfo.seriesInstanceUID)}${volumeSlicesMark(seriesInfo.volumeSlices)}`;
}

// `slices` of a request for the volume of a seriesList entry, to be spread into its payload.
function volumeSlicesPayload(slices) {
  return slices ? { slices: slices.map(({ sop, frame }) => ({ sopInstanceUID: sop, ...(frame ? { frame } : {}) })) } : {};
}

function getGpuFrameCacheKey(studyInstanceUID, seriesInstanceUID, sopInstanceUID, frameIndex) {
  return `${studyInstanceUID}/${seriesInstanceUID}/${sopInstanceUID}/${frameIndex}${contentMark(studyInstanceUID, seriesInstanceUID, sopInstanceUID)}`;
}

// Whether a lossless texture is in OPFS (its row only, no file read). A row whose file went missing counts:
// the pane that reads it finds out, drops the row and fetches it again.
async function losslessTextureCached(cacheKey) {
  if (typeof DV.opfsVolumeCache === "undefined") return false;
  try {
    if (typeof DV.opfsVolumeCache.hasEntry === "function") return await DV.opfsVolumeCache.hasEntry(cacheKey);
    if (typeof DV.opfsVolumeCache.getEntry === "function") return !!(await DV.opfsVolumeCache.getEntry(cacheKey));
  } catch (error) {
    // Treated as not cached: fetched again.
  }
  return false;
}

const GPU_TEXTURE_BYTES_PER_SAMPLE = Object.freeze({ uint16: 2, int16: 2, rgb8: 3, rgba8: 4 });

// A slab stack's failures that are for good: the stack goes per frame / per image instead.
const SLAB_STACK_PERMANENT_CODES = new Set(["GPU_VOLUME_TOO_LARGE", "STACK_SLAB_INVALID", "STACK_SLAB_INCOMPATIBLE", "COLOR_PASSTHROUGH_ELIGIBLE", "FRAME_STACK_MIXED"]);

// A cached texture read whole -> {meta, dataBytes}, or null (not cached, unreadable). A slab is
// tens of MB, read in one go.
async function readCachedGpuTexture(cacheKey) {
  if (typeof DV.opfsVolumeCache === "undefined") return null;
  try {
    if (typeof DV.opfsVolumeCache.getEntryFile === "function") {
      const entry = await DV.opfsVolumeCache.getEntryFile(cacheKey);
      if (!entry) return null;
      return { meta: entry.meta, dataBytes: new Uint8Array(await entry.file.arrayBuffer()) };
    }
    if (typeof DV.opfsVolumeCache.getEntry === "function") return (await DV.opfsVolumeCache.getEntry(cacheKey)) || null;
  } catch (error) {
    // Unreadable: fetched again.
  }
  return null;
}

// A frame stack texture response stored DECODED: gunzipped, and an int16 payload rebiased to uint16 with the
// -32768*slope folded into the intercept - the same form the pane's decoded write-back has always stored after a
// full upload (viewport-controller.js _cacheDecodedGpuStackTexture). Applied to the fetch itself, before the OPFS
// write and before the pane uploads it, so every stack cached by the warmer, the lossless queue or a pane is one a
// hot open reads layer by layer (gpu-volume-renderer.js gpuStackTextureRangeReadable) with nothing to decompress.
// Streamed: DecompressionStream runs natively and the rebias touches one chunk at a time, so no long main-thread
// loop. Anything it cannot decode (no DecompressionStream, an unknown format, a size that does not match the dims)
// is returned as it came; the renderer decodes it the old way.
// Over HTTP the browser already gunzipped it (Content-Encoding, compression "none"): an int16 one is only rebiased.
async function decodeGpuStackTextureResponse(response) {
  const meta = response && response.texture;
  const bytes = response && response.dataBytes;
  const bytesPerSample = meta ? GPU_TEXTURE_BYTES_PER_SAMPLE[meta.sampleFormat] : null;
  if (meta && bytes instanceof Uint8Array && meta.compression === "none" && meta.sampleFormat === "int16") return rebiasGpuStackTextureResponse(response);
  if (!meta || !(bytes instanceof Uint8Array) || meta.compression !== "gzip" || !bytesPerSample) return response;
  if (typeof DecompressionStream === "undefined" || typeof ReadableStream === "undefined" || typeof Response === "undefined") return response;
  const signed = meta.sampleFormat === "int16";
  try {
    const CHUNK = 1 << 20;
    let stream = new ReadableStream({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += CHUNK) controller.enqueue(bytes.subarray(offset, offset + CHUNK));
        controller.close();
      },
    }).pipeThrough(new DecompressionStream("gzip"));
    if (signed) {
      // Little-endian int16 -> uint16 (+32768) is the high byte's top bit flipped: every byte at an odd offset.
      let offset = 0;
      stream = stream.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          for (let i = offset % 2 === 0 ? 1 : 0; i < chunk.length; i += 2) chunk[i] ^= 0x80;
          offset += chunk.length;
          controller.enqueue(chunk);
        },
      }));
    }
    const decoded = new Uint8Array(await new Response(stream).arrayBuffer());
    if (decoded.length !== meta.width * meta.height * meta.depth * bytesPerSample) {
      console.warn(`[study-store] stack texture decodes to ${decoded.length} bytes, not its dims; caching it as received`);
      return response;
    }
    const texture = { ...meta, compression: "none" };
    if (signed) {
      texture.sampleFormat = "uint16";
      texture.rescaleIntercept = meta.rescaleIntercept - 32768 * meta.rescaleSlope;
    }
    return { ...response, texture, dataBytes: decoded };
  } catch (error) {
    console.warn("[study-store] could not decode stack texture before caching it; caching it as received", error);
    return response;
  }
}

// An uncompressed int16 stack (bulk over HTTP) into the same stored form as above: rebiased to uint16 in place
// (the fetch's own buffer), a MiB at a time with a yield between, so no long main-thread loop.
async function rebiasGpuStackTextureResponse(response) {
  const meta = response.texture;
  const bytes = response.dataBytes;
  if (bytes.length !== meta.width * meta.height * meta.depth * 2) return response;
  const CHUNK = 1 << 20;
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const end = Math.min(bytes.length, offset + CHUNK);
    // Little-endian int16 -> uint16 (+32768): the high byte's top bit, every odd offset.
    for (let i = offset + 1; i < end; i += 2) bytes[i] ^= 0x80;
    if (end < bytes.length) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { ...response, texture: { ...meta, sampleFormat: "uint16", rescaleIntercept: meta.rescaleIntercept - 32768 * meta.rescaleSlope } };
}

// The study and series a GPU texture cache key names (getGpuVolumeCacheKey / getGpuFrameCacheKey /
// getGpuStackCacheKey: "<study>/<series or series#part>/..."), or null.
function gpuCacheKeySeries(cacheKey) {
  const parts = String(cacheKey || "").split("/");
  if (parts.length < 3 || !parts[0] || !parts[1]) return null;
  return { studyInstanceUID: parts[0], seriesInstanceUID: parts[1].split("#")[0] };
}

// A lossless task's "<studyUID>|<seriesIndex>" (the lanes' unit).
function losslessTaskSeriesKey(task) {
  return `${task.studyEntry ? task.studyEntry.studyInstanceUID : ""}|${task.seriesIndex}`;
}

// For kind "series" pass the seriesList entry's `id`, not its UID: each part of a split series
// (see splitIntoVirtualSeries) packs its own stack. Same string as before for an unsplit series.
function getGpuStackCacheKey(kind, studyInstanceUID, seriesInstanceUID, sopInstanceUID) {
  if (kind === "instance") {
    return `${studyInstanceUID}/${seriesInstanceUID}/${sopInstanceUID}/stack${contentMark(studyInstanceUID, seriesInstanceUID, sopInstanceUID)}`;
  }
  return `${studyInstanceUID}/${seriesInstanceUID}/stack${contentMark(studyInstanceUID, seriesInstanceUID)}`;
}

// The stack of all images of a seriesList entry.
function getSeriesStackCacheKey(studyInstanceUID, seriesInfo) {
  return `${getGpuStackCacheKey("series", studyInstanceUID, seriesInfo.id, null)}${seriesListMark(seriesInfo)}`;
}

// Once an instance's lossless GPU texture is cached, its lossy JPEG frame(s) (opfsCache,
// src/viewer/lib/cache-manager.js) are redundant - the lossless bytes are strictly better and already cover
// every frame this instance can be displayed at. Reclaims that space rather than keeping both
// copies around. Deliberately scoped to REAL frame indices only (0..frameCount-1) - never
// touches StudyStore.PDF_CACHE_FRAME_INDEX (still under opfsCache) or THUMBNAIL_CACHE_FRAME_INDEX
// (its own separate opfsThumbnailCache instance, see cache-manager.js), neither of which is
// superseded by a lossless texture. If opfsVolumeCache later evicts this
// texture (see cache-manager.js's own eviction doc), the lossy copy is simply gone too - the next
// display of this instance falls back to a fresh server render, same as any other cache miss.
function purgeLossyFrame(instanceInfo, frameIndex) {
  if (typeof DV.opfsCache === "undefined" || !DV.opfsCache.deleteFrame) return;
  DV.opfsCache.deleteFrame(instanceInfo.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID, frameIndex);
}

function purgeLossyFramesForInstance(instanceInfo) {
  const frameCount = getFrameCountForInstance(instanceInfo);
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    purgeLossyFrame(instanceInfo, frameIndex);
  }
}

// Series-wide counterpart - every image instance in the series, for the volume/stack-series
// tiers where one lossless asset covers the whole series at once (see purgeLossyFramesForInstance's
// own doc).
function purgeLossyFramesForSeries(seriesInfo) {
  for (const instanceInfo of getSeriesImageInstances(seriesInfo)) {
    purgeLossyFramesForInstance(instanceInfo);
  }
}

// Looks up the full (unfiltered) DICOM JSON for an instance by SOP within a study's own metadata
// payload - pure counterpart to ViewportController.findInstanceMetadataBySop (which just reads
// `this.studyEntry.metadata`, itself exactly this same shape), pulled out so StudyStore's
// background lossless-prefetch queue can look up overlay/color-exclusion metadata for a series
// nobody has a live pane open on. Series-scoped by default; omit seriesInstanceUID for a
// study-wide search (e.g. a Key Object Selection reference into another series).
//
// Lazily builds (and memoizes directly on studyMetadata, via a non-enumerable _sopIndex property
// so it never leaks into any serialization/iteration of the metadata object) a
// SOPInstanceUID -> instance Map on first use. Without this, a linear rescan of the WHOLE
// study's series/instances on every call made MprController.checkGeometry - which calls this
// ONCE PER IMAGE in the series being activated - scale with the STUDY's total instance count,
// not just the target series' own image count: genuinely slow (multi-second) for a real
// multi-series CT study with a large series activated late in the series list, and newly
// VISIBLE now that a background-cached volume switch has no network latency left to hide it
// behind. A SOPInstanceUID is unique within a study regardless of series (each instance's own
// metadata already carries its own SeriesInstanceUID, a standard DICOM attribute), so the index
// itself is study-wide - seriesInstanceUID, when given, is just a sanity check against it, not a
// second search.
function findInstanceMetadataInStudy(studyMetadata, seriesInstanceUID, sopInstanceUID) {
  if (!studyMetadata) return null;
  const sopUid = String(sopInstanceUID || "").trim();
  if (!sopUid) return null;

  if (!studyMetadata._sopIndex) {
    const index = new Map();
    for (const series of studyMetadata.series || []) {
      for (const instance of series.instances || []) {
        if (instance.SOPInstanceUID) index.set(String(instance.SOPInstanceUID).trim(), instance);
      }
    }
    Object.defineProperty(studyMetadata, "_sopIndex", { value: index, enumerable: false });
  }

  const instance = studyMetadata._sopIndex.get(sopUid);
  if (!instance) return null;
  const seriesUid = String(seriesInstanceUID || "").trim();
  if (seriesUid && String(instance.SeriesInstanceUID || "").trim() !== seriesUid) return null;
  return instance;
}

// Report smart references: every image a Key Object Selection in `entry` points at,
// in KOS then content order, deduplicated by sop+frame - what the report editor offers as key
// images. Plain descriptors (a report adapter turns them into the reference shape that a report keeps):
// { studyUid, seriesUid, sopUid, sopClass, frameIndex (0-based), frameCount, seriesNumber,
//   instanceNumber, kosSop, title }. A referenced image not in this study is skipped.
function collectKeyImageReferences(entry) {
  const out = [];
  if (!entry || !entry.metadata) return out;
  const seen = new Set();
  for (const series of entry.seriesList || []) {
    for (const kos of getSeriesKosInstances(series)) {
      const kosMetadata = findInstanceMetadataInStudy(entry.metadata, null, kos.sopInstanceUID);
      if (!kosMetadata) continue;
      const concept = Array.isArray(kosMetadata.ConceptNameCodeSequence) ? kosMetadata.ConceptNameCodeSequence[0] : null;
      const title = (concept && concept.CodeMeaning) || t("Key images");
      const refs = [];
      collectSrImageReferences(kosMetadata.ContentSequence, refs);
      for (const { sopInstanceUID, frameIndex } of refs) {
        const key = `${sopInstanceUID}:${frameIndex}`;
        if (seen.has(key)) continue;
        // A slide's other levels, OVERVIEW and LABEL are not images of its series entry: still a reference to the slide.
        const image = findImageInstanceInStudy(entry, sopInstanceUID) || findSlideMemberInStudy(entry, sopInstanceUID);
        if (!image) continue;
        seen.add(key);
        const home = (entry.seriesList || [])[findSeriesIndexForInstance(entry.seriesList, image.seriesInstanceUID, image.sopInstanceUID)];
        out.push({
          studyUid: image.studyInstanceUID || entry.studyInstanceUID,
          seriesUid: image.seriesInstanceUID,
          sopUid: image.sopInstanceUID,
          sopClass: image.sopClassUID || "",
          frameIndex,
          frameCount: getFrameCountForInstance(image),
          seriesNumber: home ? home.seriesNumber : null,
          instanceNumber: image.InstanceNumber,
          kosSop: kos.sopInstanceUID,
          title,
        });
      }
    }
  }
  return out;
}

// Where a task stands within its study: lower goes first. entry: { selection, visibleSeries }. Also the order planOpen
// (src/hanging/plan-open.js) lists a study's series in.
function withinStudyPriority(task, entry) {
  if (task.type === "thumbnail") return 0;
  const sel = entry.selection;
  if (sel.seriesIndex < 0) {
    const defaultFrameBias = task.frameIndex === 0 ? 0 : 10 + task.frameIndex;
    return (task.seriesIndex * 100000) + (task.imageIndex * 100) + defaultFrameBias;
  }
  if (task.seriesIndex === sel.seriesIndex) {
    if (task.imageIndex === sel.imageIndex) {
      return Math.abs(task.frameIndex - sel.frameIndex);
    }
    const imageDistance = Math.abs(task.imageIndex - sel.imageIndex);
    const frameBias = task.frameIndex === 0 ? 0 : 10 + task.frameIndex;
    return 100 + (imageDistance * 100) + frameBias;
  }
  // Another pane shows this series (ViewportGrid._recomputeStudyVisibility): after the lead pane's own series,
  // before every series not on screen (those start at 110000). In pane order, so a protocol's panes fill left to right.
  const paneRank = entry.visibleSeries ? entry.visibleSeries.indexOf(task.seriesIndex) : -1;
  if (paneRank >= 0) {
    const visibleFrameBias = task.frameIndex === 0 ? 0 : 1 + Math.min(task.frameIndex, 9);
    return 10000 + (paneRank * 10000) + Math.min(task.imageIndex * 10, 9000) + visibleFrameBias;
  }
  const seriesDistance = Math.abs(task.seriesIndex - sel.seriesIndex);
  const distantFrameBias = task.frameIndex === 0 ? 0 : 10 + task.frameIndex;
  return 10000 + (seriesDistance * 100000) + (task.imageIndex * 100) + distantFrameBias;
}

// The image series that follows `selected` (else the nearest one before it) that is read (not FOR PROCESSING) and not
// on screen, or -1. Also planOpen's.
function nextSeriesIndex(seriesList, selected, isOnScreen) {
  const candidate = (index) => {
    const seriesInfo = seriesList[index];
    if (!seriesInfo || isOnScreen(index)) return false;
    if (typeof DV.hpIsForProcessing === "function" && DV.hpIsForProcessing(seriesInfo)) return false;
    return getSeriesImageInstances(seriesInfo).length > 0;
  };
  for (let index = selected + 1; index < seriesList.length; index++) if (candidate(index)) return index;
  for (let index = selected - 1; index >= 0; index--) if (candidate(index)) return index;
  return -1;
}

class StudyStore {
  static TIER_OFFSET = 100000000;
  static PREFETCH_CONCURRENCY = 20;
  // Lossy-prefetch window for series the GPU tier will cover: images (or frames of a single
  // multiframe instance) on each side of the current position. The lossless texture supersedes
  // every lossy frame of such a series, so prefetching all of them only competed with building it
  // (the 2026-10-07 baseline: 1,282 lossy renders per thin-slice CT open).
  static PREFETCH_WINDOW_IMAGES = 12;
  static PREFETCH_WINDOW_FRAMES = 24;
  // Lossless lanes (runLosslessQueue): one per series on screen (every pane, a prior's
  // included), plus one background lane - the next series once nothing on screen is waiting, the
  // rest of the study only after LOSSLESS_IDLE_MS with nothing on screen or interactive waiting.
  // Lossless payloads (a full volume can be hundreds of MB) share the one socket with every pane's
  // render, so nothing off screen goes ahead of what the reader is looking at.
  static LOSSLESS_BACKGROUND_LANE = "background";
  static LOSSLESS_IDLE_MS = 3000;
  static LOSSLESS_IDLE_POLL_MS = 500;
  // A colour JPEG cine of a source that draws the stored image (_isCineLoop) has every frame decoded into its stack, and an
  // echo study may hold dozens of them: the queue builds the stacks of the open one and the next ones in series order only,
  // CINE_PREFETCH_LOOPS in all, within CINE_PREFETCH_CACHE_SHARE of the page's texture cache (_cineLoopPlan). A pane still
  // builds the stack of any cine it opens itself.
  static CINE_PREFETCH_LOOPS = 3;
  static CINE_PREFETCH_CACHE_SHARE = 0.5;
  static PDF_CACHE_FRAME_INDEX = 0;
  static THUMBNAIL_CACHE_FRAME_INDEX = -1;
  static LARGE_THUMBNAIL_CACHE_FRAME_INDEX = -2;
  static THUMBNAIL_SIZE = Object.freeze({ width: 220, height: 120 });
  static LARGE_THUMBNAIL_SIZE = Object.freeze({ width: 660, height: 360 });

  // options (all for a study warmer - the viewer passes none; the node tests use headless):
  // - headless: no panes and nothing kept in memory. Task runners write OPFS only (no blob URLs,
  //   no seriesImageCache/thumbnailCache growth), and runQueue/runLosslessQueue never start on
  //   their own - the warmer drives the queues with drainHeadless(), one task at a time per lane,
  //   so it can stop between any two tasks.
  // - priority: the priority class for every request (e.g. "background"), in
  //   place of the per-task defaults.
  // - viewportSize: () => {width, height} for lossy renders, in place of the global
  //   getViewportSize() (the viewer's primary pane; a page without panes has none).
  constructor(source, options = {}) {
    this.source = source;
    // Whose ready frame says whether frame stacks come in slabs (stackSlabSettings).
    stackSlabSource = source;
    this.headless = !!options.headless;
    // Set by close(). The caches of lib/cache-manager.js are the page's, and cleared as a session closes: what still
    // comes after a wait (an answer, a decode) looks here before it writes to one, or the next session would read it.
    this.closed = false;
    this.priorityClass = options.priority || null;
    this.viewportSizeFn = typeof options.viewportSize === "function" ? options.viewportSize : null;

    this.entries = new Map(); // studyInstanceUID -> StudyEntry

    // Shared across every study: SOP-Instance-UID-keyed, so no cross-study collisions.
    this.seriesImageCache = {};
    // "thumb|<seriesId>|<sop>:<frame>:<window>" -> {imageSrc, mimeType} | null. An entry a series no longer uses (its
    // picture changed) keeps its object URL unrevoked: an <img> on the page may still show it (docs/viewer.md limits).
    this.thumbnailCache = new Map();
    this.isThumbnailLarge = false; // for a wide sidebar (SeriesPanel)
    this.thumbnailLanes = 0;
    this.thumbnailKeyBySeries = new Map(); // seriesId -> the thumbnailCache key it last asked for
    this.thumbnailInFlightPromises = new Map();

    // Cache-progress bookkeeping. Keys already embed studyInstanceUID
    // (getInstanceCacheLookupKey) so cacheStateByInstanceKey is safe to share; grouping for the
    // per-study UI lives in studyCacheGroups.
    this.cacheStateByInstanceKey = new Map();
    this.cacheStateBySeriesId = new Map();
    this.studyCacheGroups = new Map(); // studyInstanceUID -> {entry, seriesOrder: []}

    this.queue = [];
    this.queuedKeys = new Set();
    this.inFlightKeys = new Set();
    this.loopActive = false;

    // Separate queue/worker pool for background lossless (GPU-texture) prefetch - see
    // enqueueSeriesForLosslessPrefetch/runLosslessQueue. Deliberately NOT merged into the queue
    // above: lossless payloads (a full volume can be tens of MB) must never compete for
    // bandwidth against the always-higher-priority lossy first-paint work, hence its own lanes
    // (LOSSLESS_BACKGROUND_LANE's doc).
    this.losslessQueue = [];
    this.losslessQueuedKeys = new Set();
    this.losslessInFlightKeys = new Set();
    // cacheKey -> the task running, for which series lossless work is in flight.
    this.losslessInFlightTasks = new Map();
    // Lane key ("<studyUID>|<seriesIndex>" or LOSSLESS_BACKGROUND_LANE) -> {key, promise}.
    this.losslessLanes = new Map();
    // When something on screen or interactive last waited (performance.now() clock), for the idle rule.
    this.losslessBusyAt = -Infinity;
    // The on-screen series last seen by runLosslessQueue: a change preempts off-screen textures.
    this._onScreenSignature = null;
    // The active pane's study (setLeadStudy): its next series is prefetched before the rest.
    this.leadStudyUid = null;
    // Cache keys already confirmed available (either found already in OPFS, or freshly fetched
    // and cached) THIS PAGE SESSION - checked by enqueueSeriesForLosslessPrefetch to avoid
    // re-enqueueing a series' already-done lossless task on every subsequent call.
    // initializeStudyPrefetchQueue runs on EVERY thumbnail click/pane activation (not just once
    // per study load), and losslessQueuedKeys alone only reflects "currently queued, not yet
    // dequeued" - once a task is dequeued and processed, nothing previously stopped it from
    // being re-added on the next click, adding OPFS-recheck churn across the whole study's
    // series list every time and, with only a few lanes (runLosslessQueue), measurably
    // delaying how quickly a genuinely not-yet-cached series gets its actual turn.
    this.losslessDoneKeys = new Set();
    // SeriesInstanceUIDs that the reader wants as one series though they are sets (showSeriesWhole).
    this.wholeSeries = new Set();

    // Cache keys confirmed to NEVER succeed - e.g. a multi-image series' shared frame-stack
    // texture rejected with FRAME_DIMENSION_MISMATCH (the images don't all share the same Rows/
    // Columns - common for multi-exposure DX/CR, see _runLosslessTask's catch handler). Checked
    // by the same dedup as losslessDoneKeys so a doomed fetch is never retried, but distinct from
    // it: losslessDoneKeys means "already have it" (see its own doc), this means "will never
    // have it, stop trying" - conflating the two would wrongly imply an OPFS cache hit exists.
    this.losslessUnavailableKeys = new Set();

    // Per-instance progress for the per-frame lossless fallback (see
    // markInstanceFrameLosslessCached / _enqueuePerFrameLosslessFallbackForInstance) - a
    // multiframe instance whose packed frame-stack texture was rejected as GPU_VOLUME_TOO_LARGE
    // falls back to fetching each frame's own lossless texture independently, landing across many
    // separate calls (from both this queue and any live pane) rather than one. sopInstanceUID ->
    // Set of frame indices already confirmed lossless-cached, so the "whole instance is now
    // lossless" signal (and the one-time purge of its now-redundant lossy JPEG cache) fires
    // exactly once, when the LAST frame lands - not prematurely on the first of many.
    this.instanceFrameFallbackProgress = new Map();
    // Slab stacks: stack cache key -> slab indices the queue has cached.
    this.stackSlabProgress = new Map();
    // The cines playing now ({study, series, sop}, setPlaying): while one plays, nothing else is fetched or decoded ahead of
    // time (_heldForPlayback); that cine's own work goes on.
    this.playing = [];
    // entry -> its _cineLoopPlan, and the last plan's signature of what it allows (_replanCineLoops).
    this._cineLoopPlans = new WeakMap();

    // cacheKey -> in-flight fetch Promise, shared by EVERY caller that fetches lossless texture
    // bytes - the background queue above AND every per-pane upgrade path (mpr-controller.js's
    // _loadGpuVolume, viewport-controller.js's _performFrameStackUpgrade/
    // _renderCurrentSeriesImageViaGpu). Two different subsystems can now both decide to fetch
    // the same texture (a pane's own settle-triggered upgrade racing the background queue
    // reaching the same series) with no other shared state between them - see dedupedGpuFetch.
    this.gpuFetchesInFlight = new Map();
    // cacheKey -> {requestId, studyInstanceUID, seriesInstanceUID, settled} for each of those
    // fetches, so one for a series the reader left can be cancelled (_preemptIfScreenChanged).
    this.gpuFetchRequests = new Map();
    // A pane's interactive render finishing counts as activity for the idle rule.
    const isInteractive = source && source.constructor && source.constructor.isInteractiveRequest;
    if (!this.headless && typeof isInteractive === "function" && typeof source.onRequestComplete === "function") {
      source.onRequestComplete((info) => {
        if (isInteractive(info.action, info.payload)) this.losslessBusyAt = this._losslessNow();
      });
    }

    // Optional session metrics (a host's ViewerMetrics), set by the host page - told about metadata loads,
    // per-series cache-state changes and image render times. Never affects behavior.
    this.metrics = null;
  }

  _notifyMetrics(fn) {
    if (!this.metrics) return;
    try {
      fn(this.metrics);
    } catch (error) {
      console.warn("[study-store] metrics observer failed", error);
    }
  }

  _notifyMetricsSeriesChanged(studyUid, seriesIndex) {
    if (!this.metrics || studyUid == null || seriesIndex == null) return;
    this._notifyMetrics((metrics) => metrics.onSeriesChanged(studyUid, seriesIndex));
  }

  _notifyMetricsForSeriesInfo(seriesInfo) {
    const seriesEntry = seriesInfo ? this.cacheStateBySeriesId.get(seriesInfo.id) : null;
    if (seriesEntry) this._notifyMetricsSeriesChanged(seriesEntry.studyInstanceUID, seriesEntry.seriesIndex);
  }

  _notifyMetricsForInstanceInfo(instanceInfo) {
    const state = instanceInfo ? this.getCacheStateForInstance(instanceInfo) : null;
    if (state) this._notifyMetricsSeriesChanged(instanceInfo.studyInstanceUID, state.seriesIndex);
  }

  // ---- Per-study full metadata (lazy, shared/deduped across callers) ----

  getEntry(studyInstanceUID) {
    return this.entries.get(studyInstanceUID) || null;
  }

  // Report smart references. The image instance `sop` of a loaded study, or null.
  findInstance(studyInstanceUID, sopInstanceUID) {
    const entry = this.getEntry(studyInstanceUID);
    return entry ? findImageInstanceInStudy(entry, sopInstanceUID) : null;
  }

  // ---- A study that is still arriving (a source with studyState, study-source.js; else everything is here) ----

  // Whether the image (or that frame of it) can be drawn now.
  imageArrived(instanceInfo, frameIndex) {
    if (typeof this.source.arrived !== "function") return true;
    return this.source.arrived(instanceInfo.studyInstanceUID, instanceInfo.sopInstanceUID, frameIndex);
  }

  // Whether all of the series is here, without a failure: nothing is made of a whole series before.
  seriesArrived(studyInstanceUID, seriesInfo) {
    if (typeof this.source.studyState !== "function") return true;
    const state = this.source.studyState(studyInstanceUID);
    const series = state && state.series.get(seriesInfo.seriesInstanceUID);
    return !!(series && series.done);
  }

  // Objects have other content now, or are gone: no picture made of the old one is kept, nor its object URL. Called in the
  // event itself, after every view has let go of them, so there is none of the new content yet.
  dropReplacedPictures(sops) {
    const ofOld = (name) => sops.has(name.split(":")[0].split("@")[0]);
    const drop = (picture) => {
      const src = picture && picture.imageSrc;
      if (typeof src === "string" && src.startsWith("blob:")) URL.revokeObjectURL(src);
    };
    for (const [key, picture] of Object.entries(this.seriesImageCache)) {
      if (!ofOld(key)) continue;
      delete this.seriesImageCache[key];
      drop(picture);
    }
    for (const [key, picture] of this.thumbnailCache) {
      if (!ofOld(key.slice(key.lastIndexOf("|") + 1))) continue;
      this.thumbnailCache.delete(key);
      drop(picture);
    }
  }

  // Images arrived (or may be decoded again): what is fetched ahead of time for their series and wasn't there is asked for.
  enqueueArrived(studyInstanceUID, sops) {
    const entry = this.getEntry(studyInstanceUID);
    if (!entry || !entry.loaded || this.closed) return;
    entry.seriesList.forEach((series, index) => {
      if (!(series.instances || []).some((inst) => sops.has(inst.sopInstanceUID))) return;
      if (typeof DV.hpIsForProcessing === "function" && DV.hpIsForProcessing(series)) return;
      this.enqueueSeriesForPrefetch(entry, series, index);
      this.enqueueSeriesForLosslessPrefetch(entry, series, index);
    });
    this.recomputeAllPriorities();
    this.runQueue().catch((error) => console.warn("[study-store] prefetch queue failed", error && error.message ? error.message : error));
    this.runLosslessQueue().catch((error) => console.warn("[study-store] lossless prefetch queue failed", error && error.message ? error.message : error));
  }

  // Measurements and annotations drawn in this viewer (src/viewer/measurements.js), per image/frame or MPR plane,
  // for every open study, while the page is open; "Save annotations" (measurement-save.js) writes them into the
  // study as GSPS and loads them back. null without measurements.js.
  getMeasurementStore() {
    if (this._measurementStore === undefined) {
      const lib = typeof DVMeasurements !== "undefined" ? DVMeasurements : null; // eslint-disable-line no-undef
      this._measurementStore = lib ? new lib.MeasurementStore() : null;
    }
    return this._measurementStore;
  }

  // The loaded study's KOS key images as descriptors (collectKeyImageReferences); [] when not loaded.
  listKeyImageReferences(studyInstanceUID) {
    const entry = this.getEntry(studyInstanceUID);
    return entry && entry.loaded !== false ? collectKeyImageReferences(entry) : [];
  }

  // Returns a Promise<StudyEntry>. Concurrent calls for the same UID share one in-flight fetch.
  // loadTriggeredAt (performance.now() at whatever user action caused this call - thumbnail
  // click, accordion expand, or initial page load, optional) is only used to compute entry.initMs
  // below; it's ignored on a dedup hit (the fetch, and thus its Init time, already happened).
  // options.coldStart: ask the source to drop the study from its caches first, so the load is
  // measured cold - benchmark runs only (the `coldstart` URL parameter). A source may ignore it.
  getOrLoadStudy(studyInstanceUID, loadTriggeredAt, { coldStart = false } = {}) {
    const existing = this.entries.get(studyInstanceUID);
    if (existing) return existing.loadPromise;

    const entry = {
      studyInstanceUID,
      metadata: null,
      seriesList: [],
      loaded: false,
      // "active" (shown in a viewport) | "expanded" (accordion panel open, not displayed) |
      // "background" (loaded but neither of the above right now).
      visibility: "background",
      selection: { seriesIndex: -1, imageIndex: 0, frameIndex: 0 },
      loadPromise: null,
    };
    this.entries.set(studyInstanceUID, entry);
    // The lossless textures already in the browser cache for this study, read once while the metadata loads, so the
    // lossy prefetch can skip their images without a lookup per task. null until read.
    entry.cachedTextureKeys = null;
    if (typeof DV.opfsVolumeCache !== "undefined" && typeof DV.opfsVolumeCache.listKeys === "function") {
      DV.opfsVolumeCache.listKeys(studyInstanceUID).then((keys) => { entry.cachedTextureKeys = keys; }).catch(() => {});
    }

    const metadataRequestedAt = performance.now();
    // Gap between the triggering action and the metadata request actually firing - the timing
    // panel's Init segment (see _buildTimingHtmlForEntry). null when the caller has no such
    // timestamp (e.g. ViewportGrid's auto-populate-additional-pane path).
    entry.initMs = loadTriggeredAt != null ? Math.max(0, Math.round(metadataRequestedAt - loadTriggeredAt)) : null;
    // The warmer's priority ("background") tells the source that nobody waits for this load.
    entry.loadPromise = this.source.wsRequest("studies.metadata", { studyInstanceUID, ...(coldStart ? { coldStart: true } : {}), ...(this.priorityClass ? { priority: this.priorityClass } : {}) })
      .then(async (response) => {
        // A replaced instance keeps its SOP UID, so outdated pixels go before any are read.
        if (response.studyVersion && typeof dvBrowserCache !== "undefined") await dvBrowserCache.applyStudyVersion(studyInstanceUID, response.studyVersion);
        return response;
      })
      .then((response) => {
        entry.metadata = this._withoutRemoved(studyInstanceUID, response.metadata);
        entry.seriesList = this._seriesListOf(entry.metadata);
        entry.loaded = true;
        // Round-trip time for the whole studies.metadata request, as observed by the viewer -
        // includes network latency plus whatever the source did (getting and unpacking the
        // study on a cold fetch, or just a cache lookup), unlike retrieveMs/decompressMs below which
        // are server-side-only and only present on a cold fetch.
        entry.metadataMs = Math.round(performance.now() - metadataRequestedAt);
        // Only present when this request actually retrieved+decompressed the study archive (a
        // cold fetch). Absent when the source had it already.
        entry.retrieveMs = response.retrieveMs ?? null;
        entry.decompressMs = response.decompressMs ?? null;
        // Viewer session metrics only (a host's ViewerMetrics): server-side parse tail of a cold load
        // and the study's archive size.
        entry.metadataRequestedAt = metadataRequestedAt;
        entry.fromCache = !!response.fromCache;
        entry.parseMs = response.parseMs ?? null;
        entry.archiveBytes = response.archiveBytes ?? null;
        // this open joined a load that the source was already running ("warm" | "open" | "internal": who started it).
        entry.joinedLoad = response.joinedLoad || null;
        // instances the source couldn't read ({sopInstanceUID, reason}); the study opened without them.
        entry.unreadable = Array.isArray(response.unreadable) ? response.unreadable : [];
        if (entry.unreadable.length > 0 && typeof document !== "undefined" && typeof CustomEvent === "function") {
          document.dispatchEvent(new CustomEvent("dv:study-unreadable", { detail: { studyInstanceUID, unreadable: entry.unreadable } }));
        }
        this._registerStudyForCacheProgress(entry);
        this._notifyMetrics((metrics) => metrics.onStudyLoaded(entry));
        return entry;
      })
      .catch((error) => {
        this.entries.delete(studyInstanceUID);
        throw error;
      });
    return entry.loadPromise;
  }

  // The source keeps an instance that was removed from its study in the list, as removed. Nothing is made of it: the series,
  // their counts, stacks and volumes, what is hung, saved and exported are of the others.
  _withoutRemoved(studyInstanceUID, metadata) {
    const { source } = this;
    if (typeof source.instanceState !== "function" || !metadata) return metadata;
    const here = (instance) => (source.instanceState(studyInstanceUID, instance.SOPInstanceUID) || {}).state !== "removed";
    const series = (metadata.series || []).map((of) => ({ ...of, instances: (of.instances || []).filter(here) })).filter((of) => of.instances.length);
    return { ...metadata, series };
  }

  // Sets are listed apart only where the source makes volumes of some of a series' images, and the host and the reader want it.
  _seriesListOf(metadata) {
    const canSplit = typeof this.source.can === "function" && this.source.can("mprVolumeSlices") && !(DV.viewerConfig && DV.viewerConfig.toolOff("sets"));
    return buildSeriesList(metadata, { canSplit, isWhole: (uid) => this.wholeSeries.has(uid) });
  }

  // The reader wants the sets of a series as one series, or apart again. -> the study's entry
  async showSeriesWhole(studyInstanceUID, seriesInstanceUID, isWhole) {
    if (isWhole) this.wholeSeries.add(seriesInstanceUID);
    else this.wholeSeries.delete(seriesInstanceUID);
    return this.reloadStudyMetadata(studyInstanceUID, { isAgain: false });
  }

  // Re-reads studies.metadata for a study already loaded (a saved object joined it: source.addObjects) and updates its
  // entry in place. The series list is rebuilt and re-sorted, so a new series can sort ahead of the one on screen:
  // an unchanged series keeps its seriesInfo object (a changed one is updated in place), and everything that names a
  // series by position - the selection, the visible-series list, queued prefetch tasks, the counts
  // of what is ready - is remapped by series id. Textures and selections otherwise stay. Then announces it: document
  // "dv:study-metadata-changed" {studyInstanceUID, seriesRemap: old index -> new index (-1: gone)}.
  // isAgain false: the metadata that the entry has already, only listed another way. turn(): awaited between the source's
  // answer and its use, for the page to draw and take input when both take long.
  async reloadStudyMetadata(studyInstanceUID, { isAgain = true, turn = null } = {}) {
    const entry = this.entries.get(studyInstanceUID);
    if (!entry) return this.getOrLoadStudy(studyInstanceUID);
    await entry.loadPromise;
    const asked = (entry.reloadsAsked = (entry.reloadsAsked || 0) + 1);
    const response = isAgain
      ? await this.source.wsRequest("studies.metadata", { studyInstanceUID, ...(this.priorityClass ? { priority: this.priorityClass } : {}) })
      : entry;
    if (turn) await turn();
    // One that was asked for later was faster (a save's, without the turn): what it has is newer.
    if (isAgain && asked < (entry.reloadApplied || 0)) return entry;
    if (isAgain) entry.reloadApplied = asked;
    const metadata = this._withoutRemoved(studyInstanceUID, (isAgain ? response : entry).metadata);
    const oldList = entry.seriesList;
    const oldById = new Map(oldList.map((series) => [series.id, series]));
    // A slide entry lists only its base level in `instances`: its other levels (same-size ones too), LABEL and OVERVIEW count too.
    const sig = (series) => {
      const g = series.slide;
      const slideUids = g ? [...g.levels, ...(g.members || []), g.label, g.overview].map((inst) => (inst ? inst.sopInstanceUID : "-")).join(",") : "";
      return `${(series.instances || []).map((inst) => `${inst.sopInstanceUID}:${inst.kind}`).join("|")}#${slideUids}`;
    };
    const arriving = typeof this.source.studyState === "function";
    const unchanged = new Set();
    const fresh = [];
    const newList = this._seriesListOf(metadata).map((series) => {
      const old = oldById.get(series.id);
      if (!old) {
        fresh.push(series);
        return series;
      }
      if (sig(old) === sig(series)) {
        unchanged.add(old.id);
        // A header may have been corrected, or come from the file now: the labels and the geometry are the new ones.
        if (arriving) Object.assign(old, series, stillRefused(studyInstanceUID, old));
        return old;
      }
      delete old.slide; // a slide that stopped being one must not keep its group
      Object.assign(old, series);
      fresh.push(old);
      return old;
    });
    const remap = oldList.map((series) => newList.indexOf(series));
    const to = (index) => (Number.isInteger(index) && index >= 0 && index < remap.length ? remap[index] : -1);
    entry.metadata = metadata;
    entry.seriesList = newList;
    if (entry.selection && entry.selection.seriesIndex >= 0) entry.selection = { ...entry.selection, seriesIndex: to(entry.selection.seriesIndex) };
    if (Array.isArray(entry.visibleSeries)) entry.visibleSeries = entry.visibleSeries.map(to).filter((index) => index >= 0);
    // A thumbnail's task names its series itself, not by position: it stays while the series does, and one that goes is
    // answered (null), for its picture waits on it.
    const kept = new Set(newList.map((series) => series.id));
    const remapQueue = (queue, keys) => {
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const task = queue[i];
        if (task.studyEntry !== entry) continue;
        const isThumbnail = task.type === "thumbnail";
        const index = isThumbnail ? (kept.has(task.seriesInfo.id) ? 0 : -1) : to(task.seriesIndex);
        if (index < 0) {
          queue.splice(i, 1);
          keys.delete(task.cacheKey);
          if (task.deferred) task.deferred.resolve(null);
        } else if (!isThumbnail) task.seriesIndex = index;
      }
    };
    remapQueue(this.queue, this.queuedKeys);
    remapQueue(this.losslessQueue, this.losslessQueuedKeys);
    for (const task of this.losslessInFlightTasks.values()) if (task.studyEntry === entry) task.seriesIndex = to(task.seriesIndex);
    this._registerStudyForCacheProgress(entry, unchanged);
    if (!this.headless) {
      newList.forEach((series, index) => {
        if (!fresh.includes(series) || (typeof DV.hpIsForProcessing === "function" && DV.hpIsForProcessing(series))) return;
        this.enqueueSeriesForPrefetch(entry, series, index);
        this.enqueueSeriesForLosslessPrefetch(entry, series, index);
      });
    }
    this.reprioritizeQueue();
    if (typeof document !== "undefined" && typeof CustomEvent === "function") {
      document.dispatchEvent(new CustomEvent("dv:study-metadata-changed", { detail: { studyInstanceUID, seriesRemap: remap } }));
    }
    return entry;
  }

  setStudyVisibility(studyInstanceUID, visibility) {
    const entry = this.entries.get(studyInstanceUID);
    if (!entry) return;
    entry.visibility = visibility;
  }

  setStudySelection(studyInstanceUID, selection) {
    const entry = this.entries.get(studyInstanceUID);
    if (!entry) return;
    entry.selection = { ...entry.selection, ...selection };
  }

  // The series on screen for this study, in pane order (a protocol shows several at once).
  setStudyVisibleSeries(studyInstanceUID, seriesIndexes) {
    const entry = this.entries.get(studyInstanceUID);
    if (!entry) return;
    entry.visibleSeries = seriesIndexes;
  }

  // The study of the active pane: its next series is the one the background lossless lane
  // prefetches first (_nextLosslessSeriesKey). null: the first study on screen.
  setLeadStudy(studyInstanceUID) {
    this.leadStudyUid = studyInstanceUID || null;
  }

  recomputeAllPriorities() {
    this.reprioritizeQueue();
    for (const task of this.losslessQueue) task.priority = this.getPriorityForTask(task);
    this.losslessQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
  }

  // ---- Cache-progress bookkeeping ----

  // keepIds (a reload): series ids whose instances did not change keep their cache state, only renumbered.
  _registerStudyForCacheProgress(entry, keepIds = null) {
    const seriesOrder = [];
    entry.seriesList.forEach((seriesInfo, seriesIndex) => {
      const kept = keepIds && keepIds.has(seriesInfo.id) ? this.cacheStateBySeriesId.get(seriesInfo.id) : null;
      if (kept && kept.studyInstanceUID === entry.studyInstanceUID) {
        // A header may have been corrected.
        Object.assign(kept, {
          seriesIndex, label: getSeriesDisplayLabel(seriesInfo), seriesNumber: seriesInfo.seriesNumber || seriesIndex + 1,
          seriesModality: String(seriesInfo.modality || "").trim() || t("N/A"),
        });
        kept.instances.forEach((state) => { state.seriesIndex = seriesIndex; });
        seriesOrder.push(kept);
        return;
      }
      const thumbnailTrackable = !!(seriesInfo.representative && ["image", "kos", "pr"].includes(seriesInfo.representative.kind));
      // MprController is defined by the time this actually runs (loaded later as a classic
      // <script>, but this only executes in response to a WS request completing, well after every
      // script has run) - same load-order assumption mpr-controller.js's own doc comment already
      // documents for its reverse reference into viewport-controller.js's globals.
      const mprEligible = typeof DV.MprController !== "undefined" && DV.MprController.drawsImagesFromVolume(seriesInfo);
      const seriesEntry = {
        seriesIndex,
        studyInstanceUID: entry.studyInstanceUID,
        id: seriesInfo.id,
        label: getSeriesDisplayLabel(seriesInfo),
        seriesNumber: seriesInfo.seriesNumber || seriesIndex + 1,
        seriesModality: String(seriesInfo.modality || "").trim() || t("N/A"),
        // ViewerMetrics leaves FOR PROCESSING series out of the study milestones.
        presentationIntent: seriesInfo.presentationIntent || null,
        thumbnailState: thumbnailTrackable ? {
          key: `thumb|${seriesInfo.id}`, kind: "thumbnail", label: "Thumb", totalFrames: 1,
          cachedFrames: new Set(), inFlightFrames: new Set(), failedFrames: new Set(),
        } : null,
        // MPR volume-build state, tracked separately from cachedFrames/totalFrames since a
        // "volume" isn't a per-frame asset - see getCacheStateForSeriesVolume/setSeriesVolumeBuilt.
        mprVolumeState: mprEligible ? { built: false, lastBuildMs: null } : null,
        // Frame-stack (series-wide texture array) build state - same "one shared asset, not a
        // per-frame thing" reasoning as mprVolumeState, for the non-MPR-eligible multi-image
        // series case (see enqueueSeriesForLosslessPrefetch's "stack-series" kind). Deliberately
        // NOT tracked via per-instance losslessCached marks here - marking every image in the
        // series individually would misleadingly suggest N independent per-slice fetches, when
        // it's really one shared fetch covering all of them (same reasoning mprVolumeState's own
        // dedicated cell already applies, and the same complaint that surfaced when volume-backed
        // series were ALSO (redundantly) marking every instance - see setSeriesStackBuilt).
        stackState: (!mprEligible && getSeriesImageInstances(seriesInfo).length > 1 && seriesInfo.stackEligible !== false) ? { built: false, lastBuildMs: null } : null,
        instances: [],
      };

      const forProcessing = typeof DV.hpIsForProcessing === "function" && DV.hpIsForProcessing(seriesInfo);
      (seriesInfo.instances || []).forEach((instanceInfo, instanceIndex) => {
        const totalFrames = instanceInfo.kind === "image"
          ? Math.max(1, getFrameCountForInstance(instanceInfo))
          : (instanceInfo.kind === "pdf" ? 1 : 0);
        const instanceKey = getInstanceCacheLookupKey(instanceInfo.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
        // Never gets a lossless texture (same exemptions as enqueueSeriesForLosslessPrefetch), so
        // viewer metrics don't wait for one before calling the series lossless.
        let losslessExempt = false;
        if (instanceInfo.kind === "image") {
          const instanceMetadata = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
          losslessExempt =
            (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(instanceMetadata, this.source)) ||
            colourPassthrough(instanceMetadata, this.source || undefined);
        }
        const state = {
          key: instanceKey, seriesIndex, instanceIndex, kind: instanceInfo.kind,
          sopInstanceUID: instanceInfo.sopInstanceUID,
          label: instanceInfo.InstanceNumber || `${seriesIndex + 1}.${instanceIndex + 1}`,
          totalFrames, cachedFrames: new Set(), inFlightFrames: new Set(), failedFrames: new Set(),
          // Independent of the lossy-JPEG cachedFrames tracking above - an instance can be
          // lossless-cached (see markInstanceLosslessCached) without its lossy JPEG being
          // cached at all, since the two queues are entirely separate (see
          // enqueueSeriesForLosslessPrefetch).
          losslessCached: false,
          losslessExempt: losslessExempt || !!seriesInfo.slide || this._isLocalVideo(entry.studyInstanceUID, instanceInfo.sopInstanceUID),
          // FOR PROCESSING images and local videos are never prefetched: left out of the cache ring, or it never fills.
          notRead: forProcessing || this._isLocalVideo(entry.studyInstanceUID, instanceInfo.sopInstanceUID),
        };
        this.cacheStateByInstanceKey.set(instanceKey, state);
        seriesEntry.instances.push(state);
      });

      this.cacheStateBySeriesId.set(seriesInfo.id, seriesEntry);
      seriesOrder.push(seriesEntry);
    });

    this.studyCacheGroups.set(entry.studyInstanceUID, { entry, seriesOrder });
    this.renderCacheProgressUi();
  }

  _isLocalVideo(studyUid, sopUid) {
    return typeof DVPaneVideo !== "undefined" && DVPaneVideo.isVideo(this.source, studyUid, sopUid);
  }

  // A local video is read when a pane first shows it: its stream says how many frames it has and how fast they go, which
  // is taken over here before anything counts them. Resolves at once for everything else.
  async openVideo(entry, instanceInfo) {
    if (typeof DVPaneVideo === "undefined" || !entry) return;
    const { studyInstanceUID } = entry;
    const { sopInstanceUID, seriesInstanceUID } = instanceInfo;
    if (!DVPaneVideo.needsOpen(this.source, studyInstanceUID, instanceInfo)) return;
    const info = await this.source.wsRequest("studies.videoInfo", { studyInstanceUID, sopInstanceUID });
    DVPaneVideo.applyInfo(instanceInfo, findInstanceMetadataInStudy(entry.metadata, seriesInstanceUID, sopInstanceUID), info);
    const state = this.cacheStateByInstanceKey.get(getInstanceCacheLookupKey(instanceInfo.studyInstanceUID, seriesInstanceUID, sopInstanceUID));
    if (state) state.totalFrames = info.frames;
  }

  getCacheStateForSeriesThumbnail(seriesInfo) {
    if (!seriesInfo) return null;
    const seriesEntry = this.cacheStateBySeriesId.get(seriesInfo.id);
    return (seriesEntry && seriesEntry.thumbnailState) || null;
  }

  getCacheStateForSeriesVolume(seriesInfo) {
    if (!seriesInfo) return null;
    const seriesEntry = this.cacheStateBySeriesId.get(seriesInfo.id);
    return (seriesEntry && seriesEntry.mprVolumeState) || null;
  }

  // Called from mpr-controller.js's _requestReformat when a reformat response reports
  // volumeBuilt - i.e. a fresh
  // server-side volume build just happened for this series, as opposed to reusing an
  // already-resident one.
  setSeriesVolumeBuilt(seriesInfo, volumeBuildMs) {
    const state = this.getCacheStateForSeriesVolume(seriesInfo);
    if (!state) return;
    state.built = true;
    state.lastBuildMs = volumeBuildMs;
    this.renderCacheProgressUi();
    this._notifyMetricsForSeriesInfo(seriesInfo);
  }

  getCacheStateForSeriesStack(seriesInfo) {
    if (!seriesInfo) return null;
    const seriesEntry = this.cacheStateBySeriesId.get(seriesInfo.id);
    return (seriesEntry && seriesEntry.stackState) || null;
  }

  // Series-wide frame-stack counterpart to setSeriesVolumeBuilt - called once the "stack-series"
  // texture array (covering every image in a non-MPR-eligible multi-image series) lands, from
  // both the background lossless-prefetch queue (_runLosslessStackTask) and the per-pane upgrade
  // path (ViewportController._performFrameStackUpgrade's "series" kind). lastBuildMs is
  // deliberately optional/omittable here (unlike the volume's own server-side build time) - a
  // frame stack has no separate "build" phase server-side, just packing at export time, so this
  // has nothing analogous to report when called from a client-side cache hit.
  setSeriesStackBuilt(seriesInfo, lastBuildMs) {
    const state = this.getCacheStateForSeriesStack(seriesInfo);
    if (!state) return;
    state.built = true;
    if (lastBuildMs != null) state.lastBuildMs = lastBuildMs;
    this.renderCacheProgressUi();
    this._notifyMetricsForSeriesInfo(seriesInfo);
  }

  setThumbnailInFlight(seriesInfo, isInFlight) {
    const state = this.getCacheStateForSeriesThumbnail(seriesInfo);
    if (!state || state.totalFrames <= 0) return;
    if (isInFlight) state.inFlightFrames.add(0);
    else state.inFlightFrames.delete(0);
    this.renderCacheProgressUi();
  }

  markThumbnailCached(seriesInfo) {
    const state = this.getCacheStateForSeriesThumbnail(seriesInfo);
    if (!state || state.totalFrames <= 0) return;
    state.inFlightFrames.delete(0);
    state.failedFrames.delete(0);
    state.cachedFrames.add(0);
    this.renderCacheProgressUi();
    this._notifyMetricsForSeriesInfo(seriesInfo);
  }

  markThumbnailFailed(seriesInfo) {
    const state = this.getCacheStateForSeriesThumbnail(seriesInfo);
    if (!state || state.totalFrames <= 0) return;
    state.inFlightFrames.delete(0);
    if (!state.cachedFrames.has(0)) state.failedFrames.add(0);
    this.renderCacheProgressUi();
    this._notifyMetricsForSeriesInfo(seriesInfo);
  }

  getCacheStateForInstance(instanceInfo) {
    const key = getInstanceCacheLookupKey(instanceInfo.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
    return this.cacheStateByInstanceKey.get(key) || null;
  }

  _normalizeCacheFrameIndex(instanceInfo, frameIndex) {
    if (instanceInfo.kind === "image") {
      const numeric = Number(frameIndex);
      return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : 0;
    }
    return StudyStore.PDF_CACHE_FRAME_INDEX;
  }

  setInstanceFrameInFlight(instanceInfo, frameIndex, isInFlight) {
    const state = this.getCacheStateForInstance(instanceInfo);
    if (!state || state.totalFrames <= 0) return;
    const normalizedFrame = this._normalizeCacheFrameIndex(instanceInfo, frameIndex);
    if (isInFlight) state.inFlightFrames.add(normalizedFrame);
    else state.inFlightFrames.delete(normalizedFrame);
    this.renderCacheProgressUi();
  }

  markInstanceFrameCached(instanceInfo, frameIndex) {
    const state = this.getCacheStateForInstance(instanceInfo);
    if (!state || state.totalFrames <= 0) return;
    const normalizedFrame = this._normalizeCacheFrameIndex(instanceInfo, frameIndex);
    state.inFlightFrames.delete(normalizedFrame);
    state.failedFrames.delete(normalizedFrame);
    state.cachedFrames.add(normalizedFrame);
    this.renderCacheProgressUi();
    this._notifyMetricsForInstanceInfo(instanceInfo);
  }

  markInstanceFrameFailed(instanceInfo, frameIndex) {
    const state = this.getCacheStateForInstance(instanceInfo);
    if (!state || state.totalFrames <= 0) return;
    const normalizedFrame = this._normalizeCacheFrameIndex(instanceInfo, frameIndex);
    state.inFlightFrames.delete(normalizedFrame);
    if (!state.cachedFrames.has(normalizedFrame)) state.failedFrames.add(normalizedFrame);
    this.renderCacheProgressUi();
  }

  // Marks one instance as having a lossless GPU texture resident in OPFS cache (or actually
  // uploaded, for a live pane - callers don't distinguish, both mean "no network round trip
  // needed next time"). Called from every lossless-upgrade landing point, both the background
  // queue below (_runLosslessTask) and the per-pane paths (mpr-controller.js's
  // _applyGpuVolumeTexture, viewport-controller.js's _performFrameStackUpgrade/
  // _renderCurrentSeriesImageViaGpu). Independent of the instance's own lossy-JPEG cache state.
  markInstanceLosslessCached(instanceInfo) {
    const state = this.getCacheStateForInstance(instanceInfo);
    if (!state) return;
    state.losslessCached = true;
    this.renderCacheProgressUi();
    this._notifyMetricsForInstanceInfo(instanceInfo);
  }

  // Frame-scoped counterpart used by the per-frame lossless fallback (a multiframe instance whose
  // shared frame-stack texture was rejected as GPU_VOLUME_TOO_LARGE - see
  // _enqueuePerFrameLosslessFallbackForInstance) - unlike markInstanceLosslessCached, a single
  // frame landing does NOT mean every frame this instance can display at is covered, so purging
  // the lossy JPEG cache (purgeLossyFramesForInstance) or flipping the instance-level state
  // (markInstanceLosslessCached) here would be premature: a not-yet-upgraded frame would
  // lose its lossy fallback with nothing lossless to replace it, forcing an avoidable server
  // re-render. Only this ONE frame's now-redundant lossy copy is purged immediately; the
  // instance-wide signal fires once, on the frame that completes the set. Idempotent against the
  // same frame being reported twice (e.g. a live pane and the background queue racing to fetch
  // the same frame) via the Set membership check below. A genuinely single-frame instance
  // (frameCount <= 1) keeps today's existing one-shot semantics unchanged.
  markInstanceFrameLosslessCached(instanceInfo, frameIndex) {
    const frameCount = getFrameCountForInstance(instanceInfo);
    if (frameCount <= 1) {
      this.markInstanceLosslessCached(instanceInfo);
      purgeLossyFramesForInstance(instanceInfo);
      return;
    }
    const key = instanceInfo.sopInstanceUID;
    let seen = this.instanceFrameFallbackProgress.get(key);
    if (!seen) {
      seen = new Set();
      this.instanceFrameFallbackProgress.set(key, seen);
    }
    if (seen.has(frameIndex)) return;
    seen.add(frameIndex);
    purgeLossyFrame(instanceInfo, frameIndex);
    if (seen.size >= frameCount) {
      this.markInstanceLosslessCached(instanceInfo);
      this.instanceFrameFallbackProgress.delete(key);
    }
  }

  // Most recent image-render duration for this study (ViewportController.renderCurrentSeriesImage
  // measuring its own start-to-paint time) - Diagnostics' Last image. Recorded
  // unconditionally for every render (initial view, scroll, window/level drag), not just the one
  // that first opened the study, so it always reflects "how long did the last one take".
  recordImageRenderTiming(studyUid, imageMs) {
    const entry = this.entries.get(studyUid);
    if (!entry) return;
    entry.lastImageMs = imageMs;
    this.renderCacheProgressUi();
    this._notifyMetrics((metrics) => metrics.onImageRender(studyUid, imageMs));
  }

  // Re-derives a series' cache-state entries against a specific Window/Level, since the
  // in-memory frame cache is keyed per window/level (getFrameCacheKey). windowCenter/windowWidth
  // of null means "Auto". seriesId is the seriesList entry's `id` (one part of a split series).
  refreshCacheStateForWindowLevelChange(seriesId, windowCenter, windowWidth) {
    const seriesEntry = this.cacheStateBySeriesId.get(seriesId);
    if (!seriesEntry) return;
    seriesEntry.instances.forEach((instanceState) => {
      if (instanceState.kind !== "image" || instanceState.totalFrames <= 0) return;
      const cachedFrames = new Set();
      for (let frameIndex = 0; frameIndex < instanceState.totalFrames; frameIndex++) {
        const cacheKey = getFrameCacheKey(instanceState.sopInstanceUID, frameIndex, windowCenter, windowWidth);
        if (this.seriesImageCache[cacheKey]) cachedFrames.add(frameIndex);
      }
      instanceState.cachedFrames = cachedFrames;
      instanceState.failedFrames = new Set();
    });
    this.renderCacheProgressUi();
  }

  // Something that is counted here changed, which Diagnostics shows (src/viewer/diagnostics.js). A headless store (the
  // study warmer) is nobody's.
  renderCacheProgressUi() {
    if (!this.headless && DV.diagnostics) DV.diagnostics.changed();
  }

  // ---- Cross-study priority queue + shared worker pool ----

  _tierForEntry(entry) {
    if (entry.visibility === "active") return 0;
    if (entry.visibility === "expanded") return 1;
    return 3;
  }

  _withinStudyPriority(task, entry) {
    return withinStudyPriority(task, entry);
  }

  getPriorityForTask(task) {
    return this._tierForEntry(task.studyEntry) * StudyStore.TIER_OFFSET + this._withinStudyPriority(task, task.studyEntry);
  }

  sortQueue() {
    this.queue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
  }

  reprioritizeQueue() {
    for (const task of this.queue) task.priority = this.getPriorityForTask(task);
    this.sortQueue();
  }

  // True when this series will be shown from a lossless GPU texture (volume, frame stack, or a
  // multiframe instance's own stack), so lossy JPEGs only need to cover the user's surroundings
  // until it lands. Non-GPU clients render everything server-side: full prefetch. A colour JPEG multiframe instance that the
  // source passes through never gets its stack, so it isn't covered: all of its frames are prefetched, so that a cine of it
  // has them all ahead and not a window around the playhead. (One with an overlay plane keeps the window: each of its frames
  // is a server render.)
  _isLosslessCovered(seriesInfo, entry = null) {
    if (typeof DV.resolveGpuRenderMode !== "function" || !DV.resolveGpuRenderMode()) return false;
    if (typeof DV.MprController !== "undefined" && DV.MprController.drawsImagesFromVolume(seriesInfo)) return true;
    const images = getSeriesImageInstances(seriesInfo);
    if (images.length > 1) return seriesInfo.stackEligible !== false;
    if (images.length !== 1 || getFrameCountForInstance(images[0]) <= 1) return false;
    if (!entry) return true;
    return !colourPassthrough(findInstanceMetadataInStudy(entry.metadata, images[0].seriesInstanceUID, images[0].sopInstanceUID), this.source || undefined);
  }

  // The (imageIndex, frameIndex) units to prefetch lossy for a lossless-covered series: a window
  // around the current position when it's the selected series, else its start.
  _prefetchWindow(entry, seriesInfo, seriesIndex, images) {
    const sel = entry.selection || {};
    const selected = sel.seriesIndex === seriesIndex;
    if (images.length === 1) {
      const frames = getFrameCountForInstance(images[0]);
      const center = selected ? Math.max(0, sel.frameIndex || 0) : 0;
      const w = StudyStore.PREFETCH_WINDOW_FRAMES;
      return { imageFrom: 0, imageTo: 0, frameFrom: Math.max(0, center - w), frameTo: Math.min(frames - 1, center + w) };
    }
    const center = selected ? Math.max(0, sel.imageIndex || 0) : 0;
    const w = StudyStore.PREFETCH_WINDOW_IMAGES;
    return { imageFrom: Math.max(0, center - w), imageTo: Math.min(images.length - 1, center + w), frameFrom: 0, frameTo: 0 };
  }

  // A pane moved within a series (scroll / instance step): slide that series' lossy-prefetch window
  // with it and re-sort the queue around the new position. Cheap no-op for series that
  // aren't lossless-covered (their whole series is already queued).
  slidePrefetchWindow(studyInstanceUID, seriesIndex, imageIndex, frameIndex) {
    const entry = this.entries.get(studyInstanceUID);
    if (!entry || !entry.loaded || seriesIndex == null || seriesIndex < 0) return;
    const seriesInfo = entry.seriesList[seriesIndex];
    if (!seriesInfo) return;
    entry.selection = { ...entry.selection, seriesIndex, imageIndex, frameIndex };
    this._replanCineLoops(entry);
    if (!this._isLosslessCovered(seriesInfo, entry)) return;
    this.enqueueSeriesForPrefetch(entry, seriesInfo, seriesIndex);
    this.reprioritizeQueue();
    this.runQueue().catch((error) => console.warn("[study-store] prefetch window slide failed", error && error.message ? error.message : error));
  }

  enqueueSeriesForPrefetch(entry, seriesInfo, seriesIndex, windowCenter = null, windowWidth = null) {
    // A slide's tiles are fetched by the slide viewport only.
    if (seriesInfo.slide) return;
    // Nothing to gain from queuing lossy JPEG fetches for a series whose lossless texture has
    // already landed - see _runImageTask's own doc for why a task reaching that state gets
    // skipped anyway. Checking here too avoids needlessly growing the queue at all:
    // initializeStudyPrefetchQueue re-calls this on every thumbnail click
    // (activateSeriesInPane), so without this an already-fully-covered series would keep having
    // its whole image list re-enqueued and immediately no-op'd on every single click. Scoped to
    // just the image loop below - PDFs are a separate asset type, never superseded by an
    // MPR volume/frame-stack texture, so they still need to be enqueued regardless.
    const volumeState = this.getCacheStateForSeriesVolume(seriesInfo);
    const stackState = this.getCacheStateForSeriesStack(seriesInfo);
    const alreadyLosslessCovered = !!((volumeState && volumeState.built) || (stackState && stackState.built));

    const images = alreadyLosslessCovered ? [] : getSeriesImageInstances(seriesInfo);
    // Lossless-covered series: only a window around the current position.
    const win = images.length > 0 && this._isLosslessCovered(seriesInfo, entry) ? this._prefetchWindow(entry, seriesInfo, seriesIndex, images) : null;
    // A source holding the files: an image the pane draws from its texture is never rendered lossy ahead of time.
    const drawnFromTexture = images.length > 0 && studySourceDrawsStoredImage(this.source) && typeof DV.resolveGpuRenderMode === "function" && DV.resolveGpuRenderMode();
    images.forEach((instanceInfo, imageIndex) => {
      if (win && (imageIndex < win.imageFrom || imageIndex > win.imageTo)) return;
      if (!this.imageArrived(instanceInfo)) return;
      if (drawnFromTexture && this._instanceDrawnFromTexture(entry, instanceInfo)) return;
      const frameCount = getFrameCountForInstance(instanceInfo);
      const firstFrame = win ? Math.min(win.frameFrom, frameCount - 1) : 0;
      const lastFrame = win ? Math.min(win.frameTo, frameCount - 1) : frameCount - 1;
      for (let frameIndex = firstFrame; frameIndex <= lastFrame; frameIndex++) {
        this._pushImageTask(entry, instanceInfo, seriesIndex, imageIndex, frameIndex, windowCenter, windowWidth);
      }
    });

    // PDFs are unaffected by window/level - always the "Auto" slot.
    const pdfs = getSeriesPdfInstances(seriesInfo);
    pdfs.forEach((instanceInfo, pdfIndex) => this.imageArrived(instanceInfo) && this._pushPdfTask(entry, instanceInfo, seriesIndex, pdfIndex));
  }

  // The pane's GPU rule for one instance (ViewportController gpuUpgradeEligible, less the per-pane overlay override): no
  // overlay plane, not a colour JPEG passthrough. Everything else is drawn from its texture on a GPU client.
  _instanceDrawnFromTexture(entry, instanceInfo) {
    const metadata = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
    if (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(metadata, this.source)) return false;
    if (colourPassthrough(metadata, this.source || undefined)) return false;
    return true;
  }

  // One lossy frame task - shared by enqueueSeriesForPrefetch and a study warmer, which picks
  // individual frames itself.
  _pushImageTask(entry, instanceInfo, seriesIndex, imageIndex, frameIndex, windowCenter = null, windowWidth = null) {
    const cacheKey = getFrameCacheKey(instanceInfo.sopInstanceUID, frameIndex, windowCenter, windowWidth);
    if (this.seriesImageCache[cacheKey]) return;
    if (this.queuedKeys.has(cacheKey)) return;
    if (this.inFlightKeys.has(cacheKey)) return;

    const task = {
      sequence: this.queue.length, priority: 0, cacheKey, type: "image", studyEntry: entry,
      studyInstanceUID: instanceInfo.studyInstanceUID, seriesInstanceUID: instanceInfo.seriesInstanceUID,
      sopInstanceUID: instanceInfo.sopInstanceUID, frameIndex, seriesIndex, imageIndex,
      windowCenter: windowCenter != null && windowWidth != null ? windowCenter : null,
      windowWidth: windowCenter != null && windowWidth != null ? windowWidth : null,
    };
    task.priority = this.getPriorityForTask(task);
    this.queue.push(task);
    this.queuedKeys.add(cacheKey);
  }

  _pushPdfTask(entry, instanceInfo, seriesIndex, pdfIndex) {
    const cacheKey = getFrameCacheKey(instanceInfo.sopInstanceUID, StudyStore.PDF_CACHE_FRAME_INDEX, null, null);
    if (this.seriesImageCache[cacheKey]) return;
    if (this.queuedKeys.has(cacheKey)) return;
    if (this.inFlightKeys.has(cacheKey)) return;

    const task = {
      sequence: this.queue.length, priority: 0, cacheKey, type: "pdf", studyEntry: entry,
      studyInstanceUID: instanceInfo.studyInstanceUID, seriesInstanceUID: instanceInfo.seriesInstanceUID,
      sopInstanceUID: instanceInfo.sopInstanceUID, frameIndex: StudyStore.PDF_CACHE_FRAME_INDEX,
      seriesIndex, imageIndex: pdfIndex,
    };
    task.priority = this.getPriorityForTask(task);
    this.queue.push(task);
    this.queuedKeys.add(cacheKey);
  }

  initializeStudyPrefetchQueue(entry) {
    entry.seriesList.forEach((seriesInfo, seriesIndex) => {
      // FOR PROCESSING series (raw mammo projections, ~30% of a 2D/3D study) are not read: nothing is fetched for them
      // ahead of time; a pane that opens one still loads it on demand.
      if (typeof DV.hpIsForProcessing === "function" && DV.hpIsForProcessing(seriesInfo)) return;
      this.enqueueSeriesForPrefetch(entry, seriesInfo, seriesIndex);
      this.enqueueSeriesForLosslessPrefetch(entry, seriesInfo, seriesIndex);
    });
    this.sortQueue();
    this.losslessQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
  }

  // One series only, for a prior a hanging protocol put on screen by itself: nobody asked for the rest of that
  // study, and the render limit is 500 requests/min per IP. A reader's own load takes the whole study as before.
  enqueueSingleSeriesPrefetch(entry, seriesIndex) {
    const seriesInfo = entry.seriesList[seriesIndex];
    if (!seriesInfo) return;
    this.enqueueSeriesForPrefetch(entry, seriesInfo, seriesIndex);
    this.enqueueSeriesForLosslessPrefetch(entry, seriesInfo, seriesIndex);
    this.sortQueue();
    this.losslessQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
  }

  // ---- Background lossless (GPU-texture) prefetch - separate queue/worker pool from the lossy
  // one above, reusing getPriorityForTask UNCHANGED so lossless tasks sort into the exact same
  // thumbnails-first -> visible-series -> nearby-series scheme the lossy queue already uses. See
  // this module's own doc for why this only warms an OPFS byte cache (no canvas/GPU upload) -
  // the per-pane upgrade paths (mpr-controller.js/viewport-controller.js) pick up the warm cache
  // themselves once a pane actually opens the series, unchanged. ----

  // Shared across the background queue below AND every per-pane upgrade path - see this.gpuFetchesInFlight's
  // own doc (constructor) for why two different subsystems fetching the same texture bytes needs
  // this at all. A second caller for a cacheKey already being fetched awaits the SAME promise
  // instead of issuing its own duplicate network request.
  //
  // `cacheFn` (optional), if given, is awaited as part of THIS SAME deduped unit, not left to
  // the caller as an uncoordinated fire-and-forget step afterward. That matters because the
  // per-pane upgrade paths deliberately don't await their own OPFS cache write (so it never
  // blocks the draw - see mpr-controller.js's own comment on this) - without folding it in here,
  // the dedup window could close (this fetch's promise resolves and gets removed from
  // gpuFetchesInFlight) BEFORE the write actually lands in OPFS. A second caller (e.g. the
  // background lossless-prefetch queue reaching the same series moments later) doing its own
  // "is this already in OPFS" pre-check in that gap would see a stale miss and redundantly
  // re-fetch - confirmed via E2E testing to happen in practice, not just theoretical. Errors from
  // cacheFn are swallowed (logged only), matching every per-pane cache write's own existing
  // "a failed cache write must never surface as a user-visible error" contract.
  //
  // Callers get the response as soon as it arrives - the OPFS write (cacheFn, often tens to hundreds
  // of MB) finishes in the background (the texture upload used to wait for it). The entry
  // stays in gpuFetchesInFlight until that write lands, so a caller arriving mid-write gets the
  // already-resolved response instead of an OPFS pre-check miss and a duplicate fetch.
  //
  // The server request fetchFn made (its id, from the socket's requestCount/lastRequestId) and the
  // series the cacheKey names are kept in gpuFetchRequests while it is on its way, so leaving that
  // series cancels it (_preemptIfScreenChanged); a shared fetch is cancelled for every caller,
  // which only happens once none of them shows the series.
  dedupedGpuFetch(cacheKey, fetchFn, cacheFn) {
    const existing = this.gpuFetchesInFlight.get(cacheKey);
    if (existing) return existing;
    const socket = this.source;
    const countBefore = socket ? socket.requestCount : undefined;
    const promise = fetchFn();
    this.gpuFetchesInFlight.set(cacheKey, promise);
    const series = gpuCacheKeySeries(cacheKey);
    const requestId = promise && promise.requestId
      ? promise.requestId
      : (socket && typeof countBefore === "number" && socket.requestCount === countBefore + 1 ? socket.lastRequestId : null);
    const request = { requestId, studyInstanceUID: series ? series.studyInstanceUID : null, seriesInstanceUID: series ? series.seriesInstanceUID : null, settled: false };
    this.gpuFetchRequests.set(cacheKey, request);
    const release = () => {
      if (this.gpuFetchesInFlight.get(cacheKey) === promise) this.gpuFetchesInFlight.delete(cacheKey);
      if (this.gpuFetchRequests.get(cacheKey) === request) this.gpuFetchRequests.delete(cacheKey);
    };
    promise.then(
      (response) => {
        request.settled = true;
        if (!cacheFn) return release();
        return Promise.resolve()
          .then(() => (this.closed ? undefined : cacheFn(response)))
          .catch((error) => console.warn("[study-store] failed to cache GPU texture", error))
          .finally(release);
      },
      release,
    );
    return promise;
  }

  // Enqueues background lossless prefetch tasks for one series - mirrors
  // ViewportController._performGpuUpgrade's own tier priority (real MPR volume > frame-stack for
  // a multiframe instance or non-MPR-eligible multi-image series > single-frame texture),
  // applied to every image in the series up front instead of reactively to whatever's currently
  // selected in a pane. Gated on resolveGpuRenderMode() (src/viewer/lib/utils.js) - the same one function
  // every other GPU-path decision in the viewer defers to - so a non-GPU-eligible client (or
  // ?render=server) never enqueues anything here at all.
  //
  // Known limitation, matching existing live-upgrade behavior rather than introducing a new
  // inconsistency: a "series" stack task doesn't pre-check every OTHER image in the series for
  // an overlay plane/color pixel data before attempting the stack build - if one exists, the
  // whole stack fetch fails server-side (dcmnorm rejects a color frame outright) and this task
  // just logs a warning, same as ViewportController._performGpuUpgrade's own series-stack
  // attempt already risks today.
  // Shared by enqueueSeriesForLosslessPrefetch's own pushTask closure AND
  // _enqueuePerImageLosslessFallback (triggered later, reactively, once the original closure is
  // long gone) - factored out so both push into the exact same queue/dedup state the same way.
  // losslessUnavailableKeys (distinct from losslessDoneKeys - see its own doc) skips a cacheKey
  // already confirmed to NEVER succeed, so a permanently-doomed task is never re-queued either.
  _pushLosslessTask(entry, seriesInfo, seriesIndex, type, imageIndex, extra) {
    const cacheKey = extra.cacheKey;
    if (this.losslessQueuedKeys.has(cacheKey) || this.losslessDoneKeys.has(cacheKey) || this.losslessUnavailableKeys.has(cacheKey)) return;
    const task = {
      sequence: this.losslessQueue.length, priority: 0, cacheKey, type, studyEntry: entry,
      seriesIndex, imageIndex, frameIndex: 0, seriesInfo, ...extra,
    };
    task.priority = this.getPriorityForTask(task);
    this.losslessQueue.push(task);
    this.losslessQueuedKeys.add(cacheKey);
  }

  enqueueSeriesForLosslessPrefetch(entry, seriesInfo, seriesIndex) {
    // A slide's tiles are fetched by the slide viewport only: never all of a level as a stack.
    if (seriesInfo.slide) return;
    if (typeof DV.resolveGpuRenderMode !== "function" || !DV.resolveGpuRenderMode()) return;
    const images = getSeriesImageInstances(seriesInfo);
    if (images.length === 0) return;
    // A task that waits for bytes would hold its lane: asked for when the series is here (enqueueArrived).
    if (!this.seriesArrived(entry.studyInstanceUID, seriesInfo)) return;

    // A local video is decoded for the pane that shows it, never ahead of that: it may be minutes long.
    if (images.some((image) => this._isLocalVideo(entry.studyInstanceUID, image.sopInstanceUID))) return;

    const pushTask = (type, imageIndex, extra) => this._pushLosslessTask(entry, seriesInfo, seriesIndex, type, imageIndex, extra);

    if (typeof DV.MprController !== "undefined" && DV.MprController.drawsImagesFromVolume(seriesInfo)) {
      pushTask("volume", 0, { cacheKey: getSeriesVolumeCacheKey(entry.studyInstanceUID, seriesInfo) });
      return;
    }

    images.forEach((instanceInfo, imageIndex) => {
      const metadata = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
      if (
        (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(metadata, this.source)) ||
        colourPassthrough(metadata, this.source || undefined)
      ) {
        return;
      }
      const frameCount = getFrameCountForInstance(instanceInfo);
      // A colour JPEG cine: only one the plan takes, and only as many of its slabs as it takes.
      const cineSlabs = this._isCineLoop(instanceInfo, metadata) ? this._cineLoopPlan(entry).allowed.get(instanceInfo.sopInstanceUID) || 0 : Infinity;
      if (cineSlabs === 0) return;
      const slabPlan = frameCount > 1 ? this.frameStackSlabPlan(entry, "instance", instanceInfo, null) : null;
      if (slabPlan) {
        this._pushStackSlabLosslessTasks(entry, seriesInfo, seriesIndex, imageIndex, "instance", instanceInfo, slabPlan, cineSlabs);
      } else if (frameCount > 1 && this.markInstanceStackUnavailableIfOversized(entry, instanceInfo)) {
        this._pushPerFrameLosslessTasks(entry, seriesInfo, seriesIndex, imageIndex, instanceInfo);
      } else if (frameCount > 1) {
        pushTask("stack-instance", imageIndex, {
          instanceInfo,
          cacheKey: getGpuStackCacheKey("instance", entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID),
        });
      } else if (images.length === 1) {
        pushTask("frame", imageIndex, {
          instanceInfo,
          cacheKey: getGpuFrameCacheKey(entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID, 0),
        });
      }
    });

    if (images.length > 1) {
      const slabPlan = this.frameStackSlabPlan(entry, "series", null, seriesInfo);
      if (slabPlan) {
        this._pushStackSlabLosslessTasks(entry, seriesInfo, seriesIndex, 0, "series", null, slabPlan);
      } else if (seriesInfo.stackEligible === false || this.markSeriesStackUnavailableIfOversized(entry, seriesInfo)) {
        this._enqueuePerImageLosslessFallback(entry, seriesInfo, seriesIndex);
      } else {
        // Keyed by the entry's id, not its UID: each part of a split series is its own stack.
        pushTask("stack-series", 0, { cacheKey: getSeriesStackCacheKey(entry.studyInstanceUID, seriesInfo) });
      }
    }
  }

  // The server refused this series' shared frame stack (STACK_UNSUPPORTED_CODES): it goes per-image
  // from now on, and its counts stop waiting for a stack that will never be built.
  markStackUnsupported(seriesInfo) {
    if (!seriesInfo) return;
    noteRefused(seriesInfo, "stackEligible");
    const seriesEntry = this.cacheStateBySeriesId.get(seriesInfo.id);
    if (seriesEntry && seriesEntry.stackState && !seriesEntry.stackState.built) seriesEntry.stackState = null;
  }

  // The server will never build this series' shared stack: a STACK_UNSUPPORTED_CODES refusal, or
  // GPU_VOLUME_TOO_LARGE (a MAMMOMAT tomosynthesis series of 70-100 full-field slices is over
  // the limit). Never asked for again (losslessUnavailableKeys, and
  // stackEligible = false so panes go straight to single frames), and every image is queued as its
  // own lossless texture instead. Shared by the background queue and ViewportController.
  markSeriesStackUnavailable(entry, seriesInfo, seriesIndex) {
    if (!entry || !seriesInfo) return;
    this.losslessUnavailableKeys.add(getSeriesStackCacheKey(entry.studyInstanceUID, seriesInfo));
    this.markStackUnsupported(seriesInfo);
    const index = seriesIndex != null && seriesIndex >= 0 ? seriesIndex : entry.seriesList.indexOf(seriesInfo);
    this._enqueuePerImageLosslessFallback(entry, seriesInfo, index);
  }

  // Fallback tasks are pushed while a loop may already be running (runLosslessQueue only sorts
  // when it starts), so they are sorted in here: images nearest the current selection first.
  _sortLosslessQueue() {
    for (const task of this.losslessQueue) task.priority = this.getPriorityForTask(task);
    this.losslessQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
  }

  // The server rejected this series' volume (VOLUME_UNSUPPORTED) - shared by the background queue
  // and ViewportController's own upgrade path. Marks the series non-volumetric (MprController.
  // isSeriesEligible -> false: no volume, no MPR button) and queues its non-volume lossless tiers
  // (frame-stack, else per-image) in place of the volume task.
  markVolumeUnsupported(entry, seriesInfo, seriesIndex) {
    if (!seriesInfo) return;
    noteRefused(seriesInfo, "parallelStack");
    // An enhanced multi-frame volume the server could not build: no MPR for it either (as parallelStack for a stack).
    if (getSeriesImageInstances(seriesInfo).length === 1) noteRefused(seriesInfo, "enhancedVolume");
    this.losslessUnavailableKeys.add(getSeriesVolumeCacheKey(entry.studyInstanceUID, seriesInfo));
    const seriesEntry = this.cacheStateBySeriesId.get(seriesInfo.id);
    // The series now tracks a stack, not a volume (see _registerStudyForCacheProgress).
    if (seriesEntry && seriesEntry.mprVolumeState && !seriesEntry.mprVolumeState.built) {
      seriesEntry.mprVolumeState = null;
      if (!seriesEntry.stackState && getSeriesImageInstances(seriesInfo).length > 1 && seriesInfo.stackEligible !== false) seriesEntry.stackState = { built: false, lastBuildMs: null };
    }
    const index = seriesIndex != null && seriesIndex >= 0 ? seriesIndex : entry.seriesList.indexOf(seriesInfo);
    this.enqueueSeriesForLosslessPrefetch(entry, seriesInfo, index);
    this.runLosslessQueue().catch((error) => {
      console.warn("[study-store] failed to restart lossless queue after volume fallback", error && error.message ? error.message : error);
    });
  }

  // Reactive fallback for a multi-image series whose shared "stack-series" task failed with
  // FRAME_DIMENSION_MISMATCH (see _runLosslessTask's catch handler) - the images don't all share
  // the same Rows/Columns (common for multi-exposure DX/CR with different collimation/crop per
  // shot), so no single texture array can ever cover the whole series. Rather than leaving every
  // image in it permanently stuck on the server-side JPEG path, each one gets queued for its own
  // independent single-frame texture instead - mirrors enqueueSeriesForLosslessPrefetch's own
  // per-image "frame" branch (images.length === 1 case), just triggered after the fact instead of
  // up front. A multiframe instance within the series (frameCount > 1) is skipped here - it's
  // covered by its own "stack-instance" task instead, unaffected by the series-wide failure (and,
  // if THAT fails too, by _enqueuePerFrameLosslessFallbackForInstance below).
  _enqueuePerImageLosslessFallback(entry, seriesInfo, seriesIndex) {
    const images = getSeriesImageInstances(seriesInfo);
    images.forEach((instanceInfo, imageIndex) => {
      if (getFrameCountForInstance(instanceInfo) > 1) return;
      const metadata = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
      if (
        (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(metadata, this.source)) ||
        colourPassthrough(metadata, this.source || undefined)
      ) {
        return;
      }
      this._pushLosslessTask(entry, seriesInfo, seriesIndex, "frame", imageIndex, {
        instanceInfo,
        cacheKey: getGpuFrameCacheKey(entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID, 0),
      });
    });
    this._sortLosslessQueue();
    // The lane that ran the failed stack-series task keeps going while its series has work, but
    // the new tasks may need a lane of their own (another series, or every lane had just ended) -
    // this starts what is missing the same fire-and-forget way viewport-grid.js/series-panel.js
    // already do. Lanes already running are left alone (_refreshLosslessLanes).
    this.runLosslessQueue().catch((error) => {
      console.warn("[study-store] failed to restart lossless queue after per-image fallback", error && error.message ? error.message : error);
    });
  }

  // Reactive fallback for a multiframe instance (cine/tomosynthesis) whose own "stack-instance"
  // task failed with GPU_VOLUME_TOO_LARGE (see _runLosslessTask's catch handler) - packing every
  // one of its frames into a single texture array exceeded the stack size
  // limit, so there's no one shared asset that can ever cover
  // this instance. Queues each frame for its own independent single-frame texture instead (the
  // same "frame" task type/kind enqueueSeriesForLosslessPrefetch already uses for a genuinely
  // single-frame instance, just with a real per-frame frameIndex instead of the implicit 0), so
  // the instance still lands lossless frame-by-frame rather than staying stuck on the server-side
  // JPEG path forever. imageIndex is passed through from the failed stack-instance task (its own
  // position within the series) so these fallback tasks keep the same "nearest frame to the
  // current selection loads first" priority every other task gets (see _withinStudyPriority).
  _enqueuePerFrameLosslessFallbackForInstance(entry, seriesInfo, seriesIndex, imageIndex, instanceInfo) {
    this._pushPerFrameLosslessTasks(entry, seriesInfo, seriesIndex, imageIndex, instanceInfo);
    this._sortLosslessQueue();
    this.runLosslessQueue().catch((error) => {
      console.warn("[study-store] failed to restart lossless queue after per-frame fallback", error && error.message ? error.message : error);
    });
  }

  _pushPerFrameLosslessTasks(entry, seriesInfo, seriesIndex, imageIndex, instanceInfo) {
    const frameCount = getFrameCountForInstance(instanceInfo);
    for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
      this._pushLosslessTask(entry, seriesInfo, seriesIndex, "frame", imageIndex, {
        instanceInfo,
        frameIndex,
        cacheKey: getGpuFrameCacheKey(entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID, frameIndex),
      });
    }
  }

  // True (and the series marked per-image, as markStackUnsupported does) when the series' shared
  // stack is over this workstation's limit - checked again at request time, since the limit
  // can drop after a GPU out-of-memory (lowerGpuMaxStackBytes) after buildSeriesEntry decided.
  markSeriesStackUnavailableIfOversized(entry, seriesInfo) {
    if (!entry || !seriesInfo || seriesInfo.stackEligible === false) return false;
    const images = getSeriesImageInstances(seriesInfo);
    if (images.length < 2) return false;
    const raw = findInstanceMetadataInStudy(entry.metadata, images[0].seriesInstanceUID, images[0].sopInstanceUID);
    const isColor = typeof DV.vcIsColorImage === "function" ? !!DV.vcIsColorImage(raw) : false;
    if (!raw || !frameStackExceedsLimit(raw.Rows, raw.Columns, images.length, isColor)) return false;
    // In slabs, no limit applies.
    if (planFrameStackSlabs(raw.Rows, raw.Columns, images.length, isColor)) return false;
    this.losslessUnavailableKeys.add(getSeriesStackCacheKey(entry.studyInstanceUID, seriesInfo));
    this.markStackUnsupported(seriesInfo);
    return true;
  }

  // True (and the instance's stack key recorded in losslessUnavailableKeys, which the pane's
  // instance branch checks) when a multiframe instance's own stack is over this workstation's limit
  //: it goes per frame from the start instead of asking the server for a stack it refuses.
  markInstanceStackUnavailableIfOversized(entry, instanceInfo) {
    const frameCount = getFrameCountForInstance(instanceInfo);
    if (frameCount <= 1) return false;
    const raw = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
    if (!instanceFrameStackExceedsLimit(raw, frameCount)) return false;
    if (this.frameStackSlabPlan(entry, "instance", instanceInfo, null)) return false; // in slabs
    this.losslessUnavailableKeys.add(getGpuStackCacheKey("instance", entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID));
    return true;
  }

  // The slab plan (planFrameStackSlabs) of a multiframe instance's own stack ("instance") or a
  // multi-image series' stack ("series"), or null: asked for whole, or not a stack at all.
  frameStackSlabPlan(entry, kind, instanceInfo, seriesInfo) {
    if (!entry || !stackSlabSettings()) return null;
    if (kind === "instance") {
      if (!instanceInfo) return null;
      const frameCount = getFrameCountForInstance(instanceInfo);
      if (frameCount <= 1) return null;
      const raw = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
      if (!raw) return null;
      const isColor = typeof DV.vcIsColorImage === "function" ? !!DV.vcIsColorImage(raw) : false;
      return planFrameStackSlabs(raw.Rows, raw.Columns, frameCount, isColor);
    }
    if (!seriesInfo || seriesInfo.stackEligible === false) return null;
    const images = getSeriesImageInstances(seriesInfo);
    if (images.length < 2) return null;
    const raw = findInstanceMetadataInStudy(entry.metadata, images[0].seriesInstanceUID, images[0].sopInstanceUID);
    if (!raw) return null;
    const isColor = typeof DV.vcIsColorImage === "function" ? !!DV.vcIsColorImage(raw) : false;
    return planFrameStackSlabs(raw.Rows, raw.Columns, images.length, isColor);
  }

  // The stack's own cache key (getGpuStackCacheKey) for a slab stack.
  _stackSlabBaseKey(entry, kind, instanceInfo, seriesInfo) {
    return kind === "instance"
      ? getGpuStackCacheKey("instance", entry.studyInstanceUID, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID)
      : getSeriesStackCacheKey(entry.studyInstanceUID, seriesInfo);
  }

  // studies.imageStackTexture for slab `range` of the stack: the whole stack's payload plus frameStart + frameCount.
  _stackSlabPayload(entry, kind, instanceInfo, seriesInfo, range, priority) {
    const base = kind === "instance"
      ? { studyInstanceUID: entry.studyInstanceUID, sopInstanceUID: instanceInfo.sopInstanceUID }
      : {
          studyInstanceUID: entry.studyInstanceUID,
          seriesInstanceUID: seriesInfo.seriesInstanceUID,
          sopInstanceUIDs: getSeriesImageInstances(seriesInfo).map((image) => image.sopInstanceUID),
        };
    return { ...base, frameStart: range.start, frameCount: range.count, maxStackBytes: gpuMaxStackBytes(), ...(priority ? { priority } : {}) };
  }

  // Slab `index` of a slab stack -> {texture, dataBytes} (uncompressed, decoded as every
  // stack is before it is cached): from the browser cache, else from the source (deduped with the
  // queue and other panes, written to the cache). null with cacheOnly when it isn't cached.
  async fetchStackSlab(entry, kind, instanceInfo, seriesInfo, plan, index, { priority = null, cacheOnly = false } = {}) {
    const range = stackSlabRange(plan, index);
    const cacheKey = getGpuStackSlabCacheKey(this._stackSlabBaseKey(entry, kind, instanceInfo, seriesInfo), range.start, range.count);
    const cached = await readCachedGpuTexture(cacheKey);
    if (cached && cached.meta && cached.meta.depth === range.count) return { texture: cached.meta, dataBytes: cached.dataBytes, frameStart: range.start };
    if (cacheOnly) return null;
    const payload = this._stackSlabPayload(entry, kind, instanceInfo, seriesInfo, range, priority);
    const response = await this.dedupedGpuFetch(
      cacheKey,
      () => this.source.wsRequest("studies.imageStackTexture", payload).then(decodeGpuStackTextureResponse),
      // A video's are decoded again from the file, or come from the source's own cache: a copy here would only cost memory.
      (r) => (instanceInfo && this._isLocalVideo(entry.studyInstanceUID, instanceInfo.sopInstanceUID) ? Promise.resolve() : this._writeGpuTextureToOpfs(cacheKey, r)),
    );
    // A server that ignored frameStart/frameCount sent the whole stack: not a slab.
    if (!response || !response.texture || response.texture.depth !== range.count) {
      const error = new Error(`frame stack slab ${range.start}+${range.count}: the server sent ${response && response.texture ? response.texture.depth : "no"} layers`);
      error.code = "STACK_SLAB_INCOMPATIBLE";
      throw error;
    }
    return response;
  }

  // A slab stack's queue tasks: one "stack-slab" task per slab, in layer order (the panes ask
  // for theirs, nearest the layer on screen, themselves), each fetched into the browser cache.
  _pushStackSlabLosslessTasks(entry, seriesInfo, seriesIndex, imageIndex, kind, instanceInfo, plan, limit = Infinity) {
    const baseKey = this._stackSlabBaseKey(entry, kind, instanceInfo, seriesInfo);
    if (this.losslessUnavailableKeys.has(baseKey)) return;
    for (let slab = 0; slab < Math.min(plan.slabCount, limit); slab++) {
      const range = stackSlabRange(plan, slab);
      this._pushLosslessTask(entry, seriesInfo, seriesIndex, "stack-slab", imageIndex, {
        instanceInfo: kind === "instance" ? instanceInfo : null,
        stackKind: kind,
        stackCacheKey: baseKey,
        slabIndex: slab,
        slabRange: range,
        // Its own frame for the task priority: a slab nearer the selection goes first (_withinStudyPriority).
        frameIndex: kind === "instance" ? range.start : 0,
        ...(kind === "series" ? { imageIndex: range.start } : {}),
        cacheKey: getGpuStackSlabCacheKey(baseKey, range.start, range.count),
      });
    }
  }

  async _runLosslessSlabTask(task) {
    const plan = this.frameStackSlabPlan(task.studyEntry, task.stackKind, task.instanceInfo, task.seriesInfo);
    // The plan changed under it (a reconnect to a server without slabs, another limit): the panes decide.
    const range = plan ? stackSlabRange(plan, task.slabIndex) : null;
    if (!range || range.start !== task.slabRange.start || range.count !== task.slabRange.count) return;
    if (!(await losslessTextureCached(task.cacheKey))) {
      await this.fetchStackSlab(task.studyEntry, task.stackKind, task.instanceInfo, task.seriesInfo, plan, task.slabIndex, { priority: this._losslessPriority(task) });
    }
    this._markStackSlabCached(task, plan);
  }

  // Cache progress for a slab stack: the instance (or the series' stack cell) counts as cached
  // once every slab is. Lossy frames are kept: a windowed stack shows them for layers not on the GPU.
  _markStackSlabCached(task, plan) {
    let seen = this.stackSlabProgress.get(task.stackCacheKey);
    if (!seen) {
      seen = new Set();
      this.stackSlabProgress.set(task.stackCacheKey, seen);
    }
    seen.add(task.slabIndex);
    if (seen.size < plan.slabCount) return;
    this.stackSlabProgress.delete(task.stackCacheKey);
    if (task.stackKind === "instance") this.markInstanceLosslessCached(task.instanceInfo);
    else this.setSeriesStackBuilt(task.seriesInfo, null);
  }

  // A slab stack that can never be put together (a slab refused for good, or one whose layers
  // don't fit the stack): the stack goes per frame / per image as an oversized stack did before.
  _markSlabStackUnavailable(entry, kind, instanceInfo, seriesInfo, seriesIndex, imageIndex) {
    if (!entry) return;
    const baseKey = this._stackSlabBaseKey(entry, kind, instanceInfo, seriesInfo);
    if (this.losslessUnavailableKeys.has(baseKey)) return;
    this.losslessUnavailableKeys.add(baseKey);
    this.losslessQueue = this.losslessQueue.filter((task) => {
      if (task.type !== "stack-slab" || task.stackCacheKey !== baseKey) return true;
      this.losslessQueuedKeys.delete(task.cacheKey);
      return false;
    });
    const index = seriesIndex != null && seriesIndex >= 0 ? seriesIndex : entry.seriesList.indexOf(seriesInfo);
    if (kind === "instance") this._enqueuePerFrameLosslessFallbackForInstance(entry, seriesInfo, index, Math.max(0, imageIndex || 0), instanceInfo);
    else this.markSeriesStackUnavailable(entry, seriesInfo, index);
  }

  // The priority class of a background lossless task:
  // a series some pane is showing - any pane, a prior's too - gets "texture", ahead of lossy
  // prefetch, since its one texture supersedes every lossy frame of it; everything else
  // "background", after all other work.
  _losslessPriority(task) {
    if (this.priorityClass) return this.priorityClass;
    return this._onScreenSeriesKeys().has(losslessTaskSeriesKey(task)) ? "texture" : "background";
  }

  // Shared cacheFn for every background lossless task below - passed into dedupedGpuFetch so the
  // OPFS write happens INSIDE the same deduped unit as the fetch (see dedupedGpuFetch's own doc
  // for why a separate, uncoordinated write here would reopen the exact race that method exists
  // to close).
  _writeGpuTextureToOpfs(cacheKey, response) {
    if (typeof DV.opfsVolumeCache === "undefined" || !DV.opfsVolumeCache.setEntry) return Promise.resolve();
    return DV.opfsVolumeCache.setEntry(cacheKey, response.dataBytes, response.texture);
  }

  // Marks the SERIES-LEVEL volume cell (not every instance individually - see stackState's own
  // doc for why marking every image in a series would misleadingly imply N independent fetches
  // instead of one shared one).
  async _runLosslessVolumeTask(task) {
    // Whether it is cached, not its bytes: getEntry read the whole file (300-800 MB for a DBT stack) only to
    // throw it away, for every cached texture of the study at open, while the panes read theirs.
    const cached = await losslessTextureCached(task.cacheKey);
    if (cached) {
      this.setSeriesVolumeBuilt(task.seriesInfo, null);
      purgeLossyFramesForSeries(task.seriesInfo);
      return;
    }
    const gpuCaps = DV.probeGpuTextureCapabilities();
    const payload = {
      studyInstanceUID: task.studyEntry.studyInstanceUID,
      seriesInstanceUID: task.seriesInfo.seriesInstanceUID,
      clientCapabilities: { webgl2: gpuCaps.webgl2, maxTextureSize: gpuCaps.maxTextureSize, max3DTextureSize: gpuCaps.max3DTextureSize },
      targetMaxDim: gpuCaps.max3DTextureSize,
      priority: this._losslessPriority(task),
      ...volumeSlicesPayload(task.seriesInfo.volumeSlices),
    };
    const response = await this.dedupedGpuFetch(
      task.cacheKey,
      () => this.source.wsRequest("studies.mprVolumeTexture", payload),
      (r) => this._writeGpuTextureToOpfs(task.cacheKey, r),
    );
    this.setSeriesVolumeBuilt(task.seriesInfo, response.volumeBuilt ? response.volumeBuildMs : null);
    purgeLossyFramesForSeries(task.seriesInfo);
  }

  // Marks the series-level stack cell for "stack-series" (every image in the series shares one
  // texture array), or the one covered instance for "stack-instance" (already 1:1, no shared-
  // asset ambiguity) - see stackState's own doc.
  async _runLosslessStackTask(task) {
    // Queued before this page's limit dropped (a GPU out-of-memory): per-image / per-frame now.
    if (task.type === "stack-series" && this.markSeriesStackUnavailableIfOversized(task.studyEntry, task.seriesInfo)) {
      this.markSeriesStackUnavailable(task.studyEntry, task.seriesInfo, task.seriesIndex);
      return;
    }
    if (task.type === "stack-instance" && this.markInstanceStackUnavailableIfOversized(task.studyEntry, task.instanceInfo)) {
      this._enqueuePerFrameLosslessFallbackForInstance(task.studyEntry, task.seriesInfo, task.seriesIndex, task.imageIndex, task.instanceInfo);
      return;
    }
    // Queued before the server offered slabs (a reconnect): in slabs now.
    const stackKind = task.type === "stack-instance" ? "instance" : "series";
    const slabPlan = this.frameStackSlabPlan(task.studyEntry, stackKind, task.instanceInfo, task.seriesInfo);
    if (slabPlan) {
      this._pushStackSlabLosslessTasks(task.studyEntry, task.seriesInfo, task.seriesIndex, task.imageIndex, stackKind, task.instanceInfo, slabPlan);
      this._sortLosslessQueue();
      return;
    }
    // Whether it is cached, not its bytes: getEntry read the whole file (300-800 MB for a DBT stack) only to
    // throw it away, for every cached texture of the study at open, while the panes read theirs.
    const cached = await losslessTextureCached(task.cacheKey);
    if (!cached) {
      const payload = task.type === "stack-instance"
        ? { studyInstanceUID: task.studyEntry.studyInstanceUID, sopInstanceUID: task.instanceInfo.sopInstanceUID, priority: this._losslessPriority(task), maxStackBytes: gpuMaxStackBytes() }
        : {
            studyInstanceUID: task.studyEntry.studyInstanceUID,
            seriesInstanceUID: task.seriesInfo.seriesInstanceUID,
            sopInstanceUIDs: getSeriesImageInstances(task.seriesInfo).map((image) => image.sopInstanceUID),
            priority: this._losslessPriority(task),
            // This workstation's limit.
            maxStackBytes: gpuMaxStackBytes(),
          };
      await this.dedupedGpuFetch(
        task.cacheKey,
        () => this.source.wsRequest("studies.imageStackTexture", payload).then(decodeGpuStackTextureResponse),
        (r) => this._writeGpuTextureToOpfs(task.cacheKey, r),
      );
    }
    if (task.type === "stack-instance") {
      this.markInstanceLosslessCached(task.instanceInfo);
      purgeLossyFramesForInstance(task.instanceInfo);
    } else {
      this.setSeriesStackBuilt(task.seriesInfo, null);
      purgeLossyFramesForSeries(task.seriesInfo);
    }
  }

  async _runLosslessFrameTask(task) {
    // task.frameIndex defaults to 0 (set by _pushLosslessTask) for a genuinely single-frame
    // instance's task; the per-frame fallback (_enqueuePerFrameLosslessFallbackForInstance) sets
    // it explicitly per frame of a multiframe instance.
    const frameIndex = task.frameIndex || 0;
    // Whether it is cached, not its bytes: getEntry read the whole file (300-800 MB for a DBT stack) only to
    // throw it away, for every cached texture of the study at open, while the panes read theirs.
    const cached = await losslessTextureCached(task.cacheKey);
    if (!cached) {
      const payload = {
        studyInstanceUID: task.studyEntry.studyInstanceUID,
        seriesInstanceUID: task.instanceInfo.seriesInstanceUID,
        sopInstanceUID: task.instanceInfo.sopInstanceUID,
        frameIndex,
        priority: this._losslessPriority(task),
      };
      await this.dedupedGpuFetch(
        task.cacheKey,
        () => this.source.wsRequest("studies.imageTexture", payload),
        (r) => this._writeGpuTextureToOpfs(task.cacheKey, r),
      );
    }
    // markInstanceFrameLosslessCached (not markInstanceLosslessCached directly) - for a
    // genuinely single-frame instance this is the same one-shot behavior as before; for a
    // multiframe instance's per-frame fallback task it only flips the instance-wide signal once
    // every frame has landed (see that method's own doc).
    this.markInstanceFrameLosslessCached(task.instanceInfo, frameIndex);
  }

  async _runLosslessTask(task) {
    try {
      if (task.type === "volume") {
        await this._runLosslessVolumeTask(task);
      } else if (task.type === "stack-series" || task.type === "stack-instance") {
        await this._runLosslessStackTask(task);
      } else if (task.type === "stack-slab") {
        await this._runLosslessSlabTask(task);
      } else if (task.type === "frame") {
        await this._runLosslessFrameTask(task);
      }
      // Only marked done on SUCCESS (not in the catch below) - a genuinely failed fetch stays
      // eligible to be retried on a later enqueueSeriesForLosslessPrefetch call, same as before
      // this tracking existed; this only skips re-enqueueing work that's ALREADY confirmed done.
      this.losslessDoneKeys.add(task.cacheKey);
    } catch (error) {
      // Cancelled (preempted when the reader left its series, or its connection went): not
      // a failure. Back in the queue once its lane lets go of it (_runLosslessLaneTask).
      if (error && error.code === "CANCELLED") {
        task.requeue = true;
        return;
      }
      // A slab refused for good (over the slab limit, outside the stack, a frame stack the
      // server can't pack) or one whose layers don't fit the stack: the stack goes per frame / image.
      if (task.type === "stack-slab" && error && (SLAB_STACK_PERMANENT_CODES.has(error.code) || STACK_UNSUPPORTED_CODES.has(error.code))) {
        this._markSlabStackUnavailable(task.studyEntry, task.stackKind, task.instanceInfo, task.seriesInfo, task.seriesIndex, task.imageIndex);
        return;
      }
      // VOLUME_UNSUPPORTED: the source
      // can never build this series into a volume (slice geometry its metadata didn't reveal).
      // Permanent - same treatment as the stack failures below: never retry it, and send the
      // series down the frame-stack / per-image tiers instead of leaving it on lossy JPEGs.
      if (error && error.code === "VOLUME_UNSUPPORTED" && task.type === "volume") {
        this.markVolumeUnsupported(task.studyEntry, task.seriesInfo, task.seriesIndex);
        return;
      }
      // FRAME_DIMENSION_MISMATCH is permanent,
      // not transient - this series' images will never share one texture array, so retrying the
      // same stack fetch on every future enqueueSeriesForLosslessPrefetch call would just fail
      // the same way forever. Recorded as unavailable (see losslessUnavailableKeys's own doc) and
      // each image gets its own independent fallback task instead of being stuck permanently.
      // GPU_VOLUME_TOO_LARGE on a series stack (an oversized tomosynthesis series) is just as
      // permanent and gets the same per-image fallback.
      if (error && (STACK_UNSUPPORTED_CODES.has(error.code) || error.code === "GPU_VOLUME_TOO_LARGE") && task.type === "stack-series") {
        this.markSeriesStackUnavailable(task.studyEntry, task.seriesInfo, task.seriesIndex);
        return;
      }
      // A multiframe instance whose frames can't be one stack (JPEG-Baseline color passthrough,
      // color/grayscale mix) or a single frame that's passthrough-only: permanent, never retry.
      if (error && (error.code === "COLOR_PASSTHROUGH_ELIGIBLE" || error.code === "FRAME_STACK_MIXED") && (task.type === "stack-instance" || task.type === "frame")) {
        this.losslessUnavailableKeys.add(task.cacheKey);
        return;
      }
      // GPU_VOLUME_TOO_LARGE on a "stack-instance"
      // task is the multiframe counterpart of the FRAME_DIMENSION_MISMATCH case above - this one
      // instance's frames will never fit in a single texture array, permanent for as long as the
      // instance itself doesn't change, so retrying the same oversized stack fetch on every future
      // enqueueSeriesForLosslessPrefetch call would fail the same way forever. Recorded as
      // unavailable and each of this instance's own frames gets its own independent fallback task
      // instead of the instance being stuck permanently on the server-side JPEG path.
      if (error && error.code === "GPU_VOLUME_TOO_LARGE" && task.type === "stack-instance") {
        this.losslessUnavailableKeys.add(task.cacheKey);
        this._enqueuePerFrameLosslessFallbackForInstance(task.studyEntry, task.seriesInfo, task.seriesIndex, task.imageIndex, task.instanceInfo);
        return;
      }
      // Background/best-effort - a failed lossless prefetch just means the per-pane path fetches
      // it itself later, same as any OPFS cache miss already does.
      console.warn(`[study-store] background lossless prefetch failed (${task.type})`, error && error.message ? error.message : error);
    }
  }

  _dequeueLosslessTask() {
    return this._takeLosslessTask(() => true);
  }

  // Removes and returns the first queued task `match` accepts (the queue is sorted), dropping on the
  // way what can't run: a key already in flight, or one found to never succeed while it sat here
  // (e.g. a series stack refused). null when none.
  _takeLosslessTask(match) {
    for (let i = 0; i < this.losslessQueue.length; i++) {
      const task = this.losslessQueue[i];
      if (!this._losslessTaskRunnable(task)) {
        this.losslessQueue.splice(i, 1);
        this.losslessQueuedKeys.delete(task.cacheKey);
        i -= 1;
        continue;
      }
      if (this._heldForPlayback(task) || !match(task)) continue;
      this.losslessQueue.splice(i, 1);
      this.losslessQueuedKeys.delete(task.cacheKey);
      return task;
    }
    return null;
  }

  _losslessTaskRunnable(task) {
    return !this.losslessInFlightKeys.has(task.cacheKey) && !this.losslessUnavailableKeys.has(task.cacheKey) && this._cineTaskAllowed(task);
  }

  // ---- Colour JPEG cines and playback ----

  // An 8-bit colour JPEG (baseline or extended) multiframe image of a source that draws the stored image: every frame is
  // decoded into its stack (a remote source passes a baseline one through and builds none).
  _isCineLoop(instanceInfo, metadata) {
    if (!studySourceDrawsStoredImage(this.source) || getFrameCountForInstance(instanceInfo) <= 1 || !metadata) return false;
    if (typeof DV.vcHasOverlayPlane === "function" && DV.vcHasOverlayPlane(metadata, this.source)) return false;
    if (typeof DV.vcIsColorImage !== "function" || !DV.vcIsColorImage(metadata)) return false;
    // 8-bit colour JPEG baseline or extended (the preparer's colour JPEG cine too: frameDecodeMsPerMb).
    const ts = String(metadata.TransferSyntaxUID || "").trim();
    return CINE_JPEG_SYNTAXES.has(ts) && (Number(metadata.BitsAllocated) || 8) === 8;
  }

  // Which colour JPEG cines of `entry` the queue builds ahead (CINE_PREFETCH_LOOPS' doc): the open one (the selection's, or
  // the first after it in series order) and the next ones, while their stacks fit in CINE_PREFETCH_CACHE_SHARE of the
  // page's texture cache. -> {allowed: Map(sop -> how many of its slabs, Infinity: its whole stack), signature}.
  _cineLoopPlan(entry) {
    const sel = entry.selection || {};
    const at = { series: Math.max(0, sel.seriesIndex ?? 0), image: Math.max(0, sel.imageIndex ?? 0) };
    const cache = typeof DV.opfsVolumeCache !== "undefined" && DV.opfsVolumeCache && DV.opfsVolumeCache.maxSizeBytes > 0 ? DV.opfsVolumeCache.maxSizeBytes : 1024 * 1024 * 1024;
    const budget = Math.floor(cache * StudyStore.CINE_PREFETCH_CACHE_SHARE);
    const key = `${at.series}|${at.image}|${budget}|${gpuMaxStackBytes()}`;
    const known = this._cineLoopPlans.get(entry);
    if (known && known.key === key && known.seriesList === entry.seriesList && known.metadata === entry.metadata) return known;
    // The study's cines, in series order: found again only when its series or metadata changed.
    let loops = known && known.seriesList === entry.seriesList && known.metadata === entry.metadata ? known.loopList : null;
    if (!loops) {
      loops = [];
      (entry.seriesList || []).forEach((seriesInfo, seriesIndex) => {
        getSeriesImageInstances(seriesInfo).forEach((instanceInfo, imageIndex) => {
          if (getFrameCountForInstance(instanceInfo) <= 1) return;
          const metadata = findInstanceMetadataInStudy(entry.metadata, instanceInfo.seriesInstanceUID, instanceInfo.sopInstanceUID);
          if (this._isCineLoop(instanceInfo, metadata)) loops.push({ seriesIndex, imageIndex, instanceInfo, metadata });
        });
      });
    }
    const open = loops.findIndex((l) => l.seriesIndex > at.series || (l.seriesIndex === at.series && l.imageIndex >= at.image));
    const allowed = new Map();
    let left = budget;
    for (const loop of open < 0 ? [] : loops.slice(open, open + StudyStore.CINE_PREFETCH_LOOPS)) {
      const frameBytes = (Number(loop.metadata.Rows) || 0) * (Number(loop.metadata.Columns) || 0) * stackColorBytesPerPixel(this.source);
      const plan = this.frameStackSlabPlan(entry, "instance", loop.instanceInfo, null);
      let slabs = 0;
      if (plan) {
        slabs = Math.max(0, Math.min(plan.slabCount, Math.floor(left / Math.max(1, plan.slabFrames * frameBytes))));
        left -= slabs * plan.slabFrames * frameBytes;
      } else {
        const whole = frameBytes * getFrameCountForInstance(loop.instanceInfo);
        if (whole <= left) {
          slabs = Infinity;
          left -= whole;
        }
      }
      allowed.set(loop.instanceInfo.sopInstanceUID, slabs);
    }
    const signature = [...allowed].map(([sop, n]) => `${sop}:${n}`).join(",");
    const result = { key, seriesList: entry.seriesList, metadata: entry.metadata, loopList: loops, loops: new Set(loops.map((l) => l.instanceInfo.sopInstanceUID)), allowed, signature };
    this._cineLoopPlans.set(entry, result);
    return result;
  }

  // Whether the plan still takes a queued task of a colour JPEG cine (any other task: yes). One it no longer takes leaves the
  // queue; it is queued again when the plan takes it again (_replanCineLoops).
  _cineTaskAllowed(task) {
    const sop = task.instanceInfo && task.instanceInfo.sopInstanceUID;
    if (!sop || !task.studyEntry || !studySourceDrawsStoredImage(this.source)) return true;
    const plan = this._cineLoopPlan(task.studyEntry);
    if (!plan.loops.has(sop)) return true;
    const slabs = plan.allowed.get(sop) || 0;
    return task.type === "stack-slab" ? task.slabIndex < slabs : slabs > 0;
  }

  // The selection moved: when that changes which cines are built ahead, the ones it takes now are queued.
  _replanCineLoops(entry) {
    if (!studySourceDrawsStoredImage(this.source) || !entry.loaded) return;
    const before = this._cineLoopPlans.get(entry);
    const plan = this._cineLoopPlan(entry);
    if (!before || before.signature === plan.signature) return;
    entry.seriesList.forEach((seriesInfo, seriesIndex) => {
      if (getSeriesImageInstances(seriesInfo).some((image) => plan.allowed.get(image.sopInstanceUID) > 0)) this.enqueueSeriesForLosslessPrefetch(entry, seriesInfo, seriesIndex);
    });
    this._sortLosslessQueue();
    this.runLosslessQueue().catch((error) => console.warn("[study-store] lossless prefetch queue failed", error && error.message ? error.message : error));
  }

  // The cines playing now (ViewportController's vcPlayback): [{study, series, sop}]. While one plays, the queues fetch and
  // decode nothing else ahead of time, so that the workers are its; when the last one stops they go on.
  setPlaying(playing) {
    const was = this.playing.length > 0;
    this.playing = (playing || []).filter((p) => p && p.sop).map(({ study, series, sop }) => ({ study, series, sop }));
    if (!was || this.playing.length > 0 || this.headless || this.closed) return;
    this.runQueue().catch((error) => console.warn("[study-store] prefetch queue failed", error && error.message ? error.message : error));
    this.runLosslessQueue().catch((error) => console.warn("[study-store] lossless prefetch queue failed", error && error.message ? error.message : error));
  }

  // Whether a queued task (lossy or lossless) waits for the cines playing now to stop: anything but the work of one of them.
  _heldForPlayback(task) {
    if (this.playing.length === 0) return false;
    const study = task.studyEntry ? task.studyEntry.studyInstanceUID : task.studyInstanceUID;
    const sop = task.sopInstanceUID || (task.instanceInfo && task.instanceInfo.sopInstanceUID) || (task.ref && task.ref.sopInstanceUID);
    return !this.playing.some((p) => p.study === study && p.sop === sop);
  }

  // One task on a lane. A cancelled one (task.requeue, see _runLosslessTask) goes back in the queue
  // only here, once its key is no longer in flight - a lane taking it in between would drop it.
  async _runLosslessLaneTask(task) {
    this.losslessInFlightKeys.add(task.cacheKey);
    this.losslessInFlightTasks.set(task.cacheKey, task);
    try {
      await this._runLosslessTask(task);
    } finally {
      this.losslessInFlightKeys.delete(task.cacheKey);
      this.losslessInFlightTasks.delete(task.cacheKey);
      if (task.requeue) {
        task.requeue = false;
        this._requeueLosslessTask(task);
      }
    }
  }

  _requeueLosslessTask(task) {
    if (this.losslessQueuedKeys.has(task.cacheKey) || this.losslessDoneKeys.has(task.cacheKey) || this.losslessUnavailableKeys.has(task.cacheKey)) return;
    task.priority = this.getPriorityForTask(task);
    this.losslessQueue.push(task);
    this.losslessQueuedKeys.add(task.cacheKey);
    this._sortLosslessQueue();
  }

  // ---- Lossless lanes ----
  // One lane per series on screen - every pane's, a prior's too; two panes on one series share it -
  // takes only that series' tasks, so a clicked series never waits behind another series' volume.
  // One background lane takes the rest: the lead study's next series as soon as nothing on screen
  // waits, everything else only once the viewer has been idle LOSSLESS_IDLE_MS (nothing on screen
  // queued or in flight, no pane render waiting). When the on-screen series change, every texture
  // still coming for a series that left the screen (other than the next one) is cancelled
  // - studies.cancel: the source drops or stops it, and nothing comes of it - and the queue's tasks go
  // back in the queue.

  // "<studyUID>|<seriesIndex>" of every series a pane shows (ViewportGrid._recomputeStudyVisibility:
  // visibleSeries), across every study on screen.
  _onScreenSeriesKeys() {
    const keys = new Set();
    for (const entry of this.entries.values()) {
      if (entry.visibility !== "active") continue;
      const shown = Array.isArray(entry.visibleSeries)
        ? entry.visibleSeries
        : (entry.selection && entry.selection.seriesIndex >= 0 ? [entry.selection.seriesIndex] : []);
      for (const index of shown) keys.add(`${entry.studyInstanceUID}|${index}`);
    }
    return keys;
  }

  // "<studyUID>|<SeriesInstanceUID>" for series keys (the form a GPU fetch's cache key names).
  _seriesUidKeys(seriesKeys) {
    const keys = new Set();
    for (const key of seriesKeys) {
      if (!key) continue;
      const cut = key.lastIndexOf("|");
      const uid = key.slice(0, cut);
      const entry = this.entries.get(uid);
      const seriesInfo = entry && entry.seriesList ? entry.seriesList[Number(key.slice(cut + 1))] : null;
      if (seriesInfo && seriesInfo.seriesInstanceUID) keys.add(`${uid}|${seriesInfo.seriesInstanceUID}`);
    }
    return keys;
  }

  _leadEntry() {
    const lead = this.leadStudyUid ? this.entries.get(this.leadStudyUid) : null;
    if (lead && lead.visibility === "active") return lead;
    for (const entry of this.entries.values()) if (entry.visibility === "active") return entry;
    return null;
  }

  // The series the reader most likely opens next: in the lead study, the first image series after
  // its selection that is off screen and read (not FOR PROCESSING) - else the nearest such one
  // before it. Fixed by the selection, not by what is left to fetch, so once it is in nothing else
  // counts as next. null when there is none.
  _nextLosslessSeriesKey(onScreen) {
    const entry = this._leadEntry();
    if (!entry || !Array.isArray(entry.seriesList)) return null;
    const selected = entry.selection && entry.selection.seriesIndex >= 0 ? entry.selection.seriesIndex : -1;
    const index = nextSeriesIndex(entry.seriesList, selected, (i) => onScreen.has(`${entry.studyInstanceUID}|${i}`));
    return index < 0 ? null : `${entry.studyInstanceUID}|${index}`;
  }

  _losslessNow() {
    return performance.now();
  }

  _losslessSleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Whether anything on screen or interactive waits right now: an on-screen series' lossless task
  // queued or running, a pane's own texture fetch for one, or a pane's render.
  _losslessBusy(onScreen) {
    for (const task of this.losslessQueue) if (onScreen.has(losslessTaskSeriesKey(task))) return true;
    for (const task of this.losslessInFlightTasks.values()) if (onScreen.has(losslessTaskSeriesKey(task))) return true;
    if (this.gpuFetchRequests.size > 0) {
      const onScreenUids = this._seriesUidKeys(onScreen);
      for (const request of this.gpuFetchRequests.values()) {
        if (!request.settled && onScreenUids.has(`${request.studyInstanceUID}|${request.seriesInstanceUID}`)) return true;
      }
    }
    const socket = this.source;
    return !!(socket && typeof socket.hasPendingInteractive === "function" && socket.hasPendingInteractive());
  }

  // What the background lane does next: {task} to run, {waitMs} when there is off-screen work it may
  // not start yet, or null when there is none.
  _nextBackgroundLosslessStep(now) {
    const onScreen = this._onScreenSeriesKeys();
    const nextKey = this._nextLosslessSeriesKey(onScreen);
    const busy = this._losslessBusy(onScreen);
    if (busy) this.losslessBusyAt = now;
    const offScreen = (task) => !onScreen.has(losslessTaskSeriesKey(task));
    if (!busy && nextKey) {
      const task = this._takeLosslessTask((t) => losslessTaskSeriesKey(t) === nextKey);
      if (task) return { task };
    }
    if (!busy && now - this.losslessBusyAt >= StudyStore.LOSSLESS_IDLE_MS) {
      const task = this._takeLosslessTask(offScreen);
      if (task) return { task };
    }
    const waiting = this.losslessQueue.some((task) => offScreen(task) && this._losslessTaskRunnable(task) && !this._heldForPlayback(task));
    return waiting ? { waitMs: StudyStore.LOSSLESS_IDLE_POLL_MS } : null;
  }

  // A lane's next task: its own series' while that is on screen (after that, the background lane
  // takes the rest).
  _nextPaneLosslessTask(laneKey) {
    if (!this._onScreenSeriesKeys().has(laneKey)) return null;
    return this._takeLosslessTask((task) => losslessTaskSeriesKey(task) === laneKey);
  }

  async _runLosslessLane(lane) {
    try {
      for (;;) {
        if (!this.source.wsReady) return;
        let task;
        if (lane.key === StudyStore.LOSSLESS_BACKGROUND_LANE) {
          const step = this._nextBackgroundLosslessStep(this._losslessNow());
          if (!step) return;
          if (step.waitMs != null) {
            await this._losslessSleep(step.waitMs);
            continue;
          }
          task = step.task;
        } else {
          task = this._nextPaneLosslessTask(lane.key);
          if (!task) return;
        }
        await this._runLosslessLaneTask(task);
      }
    } finally {
      if (this.losslessLanes.get(lane.key) === lane) this.losslessLanes.delete(lane.key);
      // What a lane left behind (its series left the screen, a task came back) gets a lane.
      Promise.resolve().then(() => this._refreshLosslessLanes());
    }
  }

  // Starts the lanes the queue needs now: one per on-screen series with runnable work, and the
  // background lane when there is off-screen work. Running lanes are left alone.
  _refreshLosslessLanes() {
    if (this.headless || !this.source.wsReady) return;
    const onScreen = this._onScreenSeriesKeys();
    const paneKeys = new Set();
    let offScreenWork = false;
    for (const task of this.losslessQueue) {
      if (!this._losslessTaskRunnable(task) || this._heldForPlayback(task)) continue;
      const key = losslessTaskSeriesKey(task);
      if (onScreen.has(key)) paneKeys.add(key);
      else offScreenWork = true;
    }
    for (const key of paneKeys) if (!this.losslessLanes.has(key)) this._startLosslessLane(key);
    if (offScreenWork && !this.losslessLanes.has(StudyStore.LOSSLESS_BACKGROUND_LANE)) this._startLosslessLane(StudyStore.LOSSLESS_BACKGROUND_LANE);
  }

  _startLosslessLane(key) {
    const lane = { key, promise: null };
    this.losslessLanes.set(key, lane);
    lane.promise = this._runLosslessLane(lane);
  }

  // The on-screen series changed since the last call: the reader moved to another series or prior.
  // Every texture fetch still on its way for a series no longer on screen - the background queue's
  // or a pane's - other than the next series is cancelled; the idle clock restarts.
  _preemptIfScreenChanged() {
    const onScreen = this._onScreenSeriesKeys();
    const signature = [...onScreen].sort().join(",");
    if (signature === this._onScreenSignature) return;
    this._onScreenSignature = signature;
    this.losslessBusyAt = this._losslessNow();
    const keep = this._seriesUidKeys([...onScreen, this._nextLosslessSeriesKey(onScreen)]);
    const ids = [];
    for (const request of this.gpuFetchRequests.values()) {
      if (request.settled || request.preempted || !request.requestId || !request.studyInstanceUID) continue;
      if (keep.has(`${request.studyInstanceUID}|${request.seriesInstanceUID}`)) continue;
      request.preempted = true;
      ids.push(request.requestId);
    }
    if (ids.length > 0 && typeof this.source.cancel === "function") this.source.cancel(ids);
  }

  // Called on every selection change, panel expand and reconnect: preempts what left the screen and
  // makes sure every lane the queue needs is running. Resolves when the lanes it saw have finished.
  async runLosslessQueue() {
    if (this.headless) return;
    if (!this.source.wsReady) return;
    this._sortLosslessQueue();
    this._preemptIfScreenChanged();
    this._refreshLosslessLanes();
    await Promise.allSettled([...this.losslessLanes.values()].map((lane) => lane.promise));
  }

  // Warms a whole series against a specific Window/Level (or back to "Auto") after the user
  // applies one - reuses the same queue/worker pool as initial prefetch. seriesId is the
  // seriesList entry's `id`, so only the part being viewed of a split series is re-warmed.
  prefetchSeriesForWindowLevelChange(entry, seriesId, windowCenter, windowWidth) {
    const seriesIndex = entry.seriesList.findIndex((s) => s.id === seriesId);
    if (seriesIndex < 0) return;
    this.enqueueSeriesForPrefetch(entry, entry.seriesList[seriesIndex], seriesIndex, windowCenter, windowWidth);
    this.sortQueue();
    this.runQueue().catch((error) => console.warn("[study-store] Window/Level prefetch failed", error && error.message ? error.message : error));
  }

  // Fetches (and caches) a series' representative thumbnail through the same priority queue as
  // instance prefetch, so it competes fairly across studies instead of racing it uncoordinated.
  // Returns {imageSrc, mimeType} | null (null = nothing to show or failed fetch). For a plain
  // image series this previews the representative instance itself; for a KOS/PR series (which
  // has no pixel data of its own) it previews the first real image that object resolves to -
  // resolveThumbnailReferenceForSeries's own doc covers why PR additionally applies its window.
  loadThumbnail(entry, seriesInfo) {
    const rep = seriesInfo.representative;
    if (!rep) return Promise.resolve(null);

    let ref = null;
    if (rep.kind === "image") {
      ref = {
        studyInstanceUID: rep.studyInstanceUID, seriesInstanceUID: rep.seriesInstanceUID, sopInstanceUID: rep.sopInstanceUID,
        frameIndex: 0, windowCenter: null, windowWidth: null,
      };
    } else if (rep.kind === "kos" || rep.kind === "pr") {
      ref = resolveThumbnailReferenceForSeries(seriesInfo, entry);
    }
    if (!ref) return Promise.resolve(null);
    const isHere = this.imageArrived(ref, ref.frameIndex || 0);
    // The panel asks again when it is here; but what only comes for a request that waits for it is asked for now.
    const waits = !isHere && typeof this.source.comesWhenAsked === "function" && this.source.comesWhenAsked(ref.studyInstanceUID, ref.sopInstanceUID);
    if (!isHere && !waits) return Promise.resolve(null);

    // Keyed by what it shows too: a series whose representative changes (a reload adding a slide's THUMBNAIL) asks for its
    // new picture, and an older one still in flight fills only its own, no longer asked-for, entry.
    const cacheKey = `thumb|${seriesInfo.id}|${ref.sopInstanceUID}${contentMark("", "", ref.sopInstanceUID)}:${ref.frameIndex || 0}:${ref.windowCenter},${ref.windowWidth}${this.isThumbnailLarge ? ":large" : ""}`;
    const previousKey = this.thumbnailKeyBySeries.get(seriesInfo.id);
    if (previousKey && previousKey !== cacheKey) this.thumbnailCache.delete(previousKey);
    this.thumbnailKeyBySeries.set(seriesInfo.id, cacheKey);
    if (this.thumbnailCache.has(cacheKey)) return Promise.resolve(this.thumbnailCache.get(cacheKey));
    if (this.thumbnailInFlightPromises.has(cacheKey)) return this.thumbnailInFlightPromises.get(cacheKey);

    const promise = new Promise((resolve, reject) => {
      const task = {
        sequence: this.queue.length, priority: 0, cacheKey, type: "thumbnail", studyEntry: entry,
        seriesInfo, ref, isLarge: this.isThumbnailLarge,
        deferred: { resolve, reject },
      };
      if (waits) {
        this._runQueuedTask(task); // not in a lane of the queue, which would be held until the host has brought it
        return;
      }
      task.priority = this.getPriorityForTask(task);
      this.queue.push(task);
      this.queuedKeys.add(cacheKey);
      this.sortQueue();
      // The queue runs in as many lanes as it had tasks when it began, which may be one: thumbnails don't wait for each other in it.
      if (this.loopActive) this._thumbnailLane();
      else this.runQueue().catch(reject);
    });
    this.thumbnailInFlightPromises.set(cacheKey, promise);
    promise.catch(() => {}).then(() => this.thumbnailInFlightPromises.delete(cacheKey));
    return promise;
  }

  async _runThumbnailTask(task) {
    const { ref, seriesInfo, isLarge = false } = task;
    const [size, cacheIndex] = isLarge ? [StudyStore.LARGE_THUMBNAIL_SIZE, StudyStore.LARGE_THUMBNAIL_CACHE_FRAME_INDEX] : [StudyStore.THUMBNAIL_SIZE, StudyStore.THUMBNAIL_CACHE_FRAME_INDEX];
    // A PR-windowed reference is a different rendering of the same image than that image's own
    // plain thumbnail (or another PR's), so it can't share the OPFS cache slot keyed only by
    // (study, series, sop, frame) - skip persistent caching for it and ask the source each
    // time instead.
    const windowed = ref.windowCenter != null && ref.windowWidth != null;
    this.setThumbnailInFlight(seriesInfo, true);
    try {
      let cachedThumb = null;
      if (!windowed && typeof DV.opfsThumbnailCache !== "undefined" && DV.opfsThumbnailCache.get) {
        cachedThumb = await DV.opfsThumbnailCache.get(ref.studyInstanceUID, ref.seriesInstanceUID, ref.sopInstanceUID, cacheIndex);
      }
      let result = null;
      if (cachedThumb && cachedThumb.dataBytes) {
        // Headless (the warmer): already in OPFS - nothing to keep in memory.
        if (!this.headless) {
          const blob = new Blob([cachedThumb.dataBytes], { type: cachedThumb.mimeType });
          result = { imageSrc: URL.createObjectURL(blob), mimeType: cachedThumb.mimeType };
        }
        this.markThumbnailCached(seriesInfo);
      } else {
        const payload = {
          studyInstanceUID: ref.studyInstanceUID,
          seriesInstanceUID: ref.seriesInstanceUID,
          sopInstanceUID: ref.sopInstanceUID,
          frameIndex: ref.frameIndex || 0,
          viewportWidth: size.width,
          viewportHeight: size.height,
          format: "jpeg",
          priority: this.priorityClass || "thumbnail",
        };
        if (windowed) {
          payload.windowCenter = ref.windowCenter;
          payload.windowWidth = ref.windowWidth;
        }
        const response = await this.source.wsRequest("studies.render", payload);
        if (response.dataBytes) {
          if (!this.headless) {
            const blob = new Blob([response.dataBytes], { type: response.mimeType });
            result = { imageSrc: URL.createObjectURL(blob), mimeType: response.mimeType };
          }
          this.markThumbnailCached(seriesInfo);
          if (!windowed && !this.closed && typeof DV.opfsThumbnailCache !== "undefined" && DV.opfsThumbnailCache.set) {
            await DV.opfsThumbnailCache.set(ref.studyInstanceUID, ref.seriesInstanceUID, ref.sopInstanceUID, cacheIndex, response);
          }
        } else {
          this.markThumbnailFailed(seriesInfo);
        }
      }
      // Not when the series has asked for another picture meanwhile (its representative changed).
      if (!this.headless && this.thumbnailKeyBySeries.get(seriesInfo.id) === task.cacheKey) this.thumbnailCache.set(task.cacheKey, result);
      task.deferred.resolve(result);
    } catch (error) {
      this.markThumbnailFailed(seriesInfo);
      task.deferred.reject(error);
    }
  }

  async _runPdfTask(task) {
    const instanceInfo = { studyInstanceUID: task.studyInstanceUID, seriesInstanceUID: task.seriesInstanceUID, sopInstanceUID: task.sopInstanceUID, kind: "pdf" };
    this.setInstanceFrameInFlight(instanceInfo, StudyStore.PDF_CACHE_FRAME_INDEX, true);

    const cachedPdf = await DV.opfsCache.get(task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID, StudyStore.PDF_CACHE_FRAME_INDEX);
    if (cachedPdf && cachedPdf.dataBytes instanceof Uint8Array && cachedPdf.dataBytes.length > 0) {
      this.markInstanceFrameCached(instanceInfo, StudyStore.PDF_CACHE_FRAME_INDEX);
      return;
    }

    let response;
    try {
      response = await this.source.wsRequest("studies.pdf", {
        studyInstanceUID: task.studyInstanceUID, seriesInstanceUID: task.seriesInstanceUID, sopInstanceUID: task.sopInstanceUID,
        priority: this.priorityClass || "prefetch",
      });
    } catch (error) {
      this.markInstanceFrameFailed(instanceInfo, StudyStore.PDF_CACHE_FRAME_INDEX);
      throw error;
    }
    if (this.closed) return;
    await DV.opfsCache.set(task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID, StudyStore.PDF_CACHE_FRAME_INDEX, response);
    this.markInstanceFrameCached(instanceInfo, StudyStore.PDF_CACHE_FRAME_INDEX);
  }

  // A lossless texture covering this image was in OPFS when the study opened (entry.cachedTextureKeys): its own frame
  // texture, its instance's or series' stack, or the series volume. False without GPU mode, where lossless is never drawn.
  _losslessCachedForImage(task, seriesInfo) {
    const keys = task.studyEntry && task.studyEntry.cachedTextureKeys;
    if (!keys || keys.size === 0) return false;
    if (typeof DV.resolveGpuRenderMode === "function" && !DV.resolveGpuRenderMode()) return false;
    if (keys.has(getGpuFrameCacheKey(task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID, task.frameIndex))) return true;
    if (keys.has(getGpuStackCacheKey("instance", task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID))) return true;
    return !!seriesInfo && (keys.has(getSeriesStackCacheKey(task.studyInstanceUID, seriesInfo))
      || keys.has(getSeriesVolumeCacheKey(task.studyInstanceUID, seriesInfo)));
  }

  async _runImageTask(task) {
    const instanceInfo = { studyInstanceUID: task.studyInstanceUID, seriesInstanceUID: task.seriesInstanceUID, sopInstanceUID: task.sopInstanceUID, kind: "image" };

    // If this series' lossless texture already covers every image (MPR volume, or a series-wide
    // frame-stack) by the time this task actually runs, fetching the lossy JPEG now is pure
    // waste - the pane never needs it once the texture is resident, and it would just get
    // deleted again the next time the lossless asset lands anyway (see
    // purgeLossyFramesForSeries's own call sites in mpr-controller.js/viewport-controller.js).
    // This is common: the lossless queue's own volume/stack build can finish well before the
    // lossy queue works through a large series' dozens of remaining images, since the two queues
    // run independently. Marked "cached" rather than left stuck mid-queue forever -
    // cachedFrames/markInstanceFrameCached is pure bookkeeping of what
    // Diagnostics shows, not the real cache; this instance IS genuinely ready to view, just
    // via the lossless path instead of a lossy JPEG.
    const seriesInfo = task.studyEntry.seriesList[task.seriesIndex];
    const volumeState = this.getCacheStateForSeriesVolume(seriesInfo);
    const stackState = this.getCacheStateForSeriesStack(seriesInfo);
    if ((volumeState && volumeState.built) || (stackState && stackState.built)) {
      this.markInstanceFrameCached(instanceInfo, task.frameIndex);
      return;
    }
    // Same for a lossless texture already in the browser cache (a warmer may store lossless only): the
    // pane draws from it, so a lossy JPEG would be a server render for nothing.
    if (task.windowCenter == null && this._losslessCachedForImage(task, seriesInfo)) {
      this.markInstanceFrameCached(instanceInfo, task.frameIndex);
      return;
    }

    this.setInstanceFrameInFlight(instanceInfo, task.frameIndex, true);

    const viewport = this.viewportSizeFn
      ? this.viewportSizeFn()
      : ((typeof DV.getViewportSize === "function") ? DV.getViewportSize() : { width: 512, height: 512 });
    const hasWindowLevel = task.windowCenter != null && task.windowWidth != null;

    if (!hasWindowLevel) {
      const cachedFrame = await DV.opfsCache.get(task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID, task.frameIndex);
      if (cachedFrame) {
        if (!(cachedFrame.dataBytes instanceof Uint8Array) || cachedFrame.dataBytes.length === 0) {
          this.markInstanceFrameFailed(instanceInfo, task.frameIndex);
          return;
        }
        if (this.headless) {
          this.markInstanceFrameCached(instanceInfo, task.frameIndex);
          return;
        }
        const imageSrc = URL.createObjectURL(new Blob([cachedFrame.dataBytes], { type: cachedFrame.mimeType }));
        this.seriesImageCache[task.cacheKey] = {
          imageSrc, mimeType: cachedFrame.mimeType,
          windowCenter: cachedFrame.windowCenter || null, windowWidth: cachedFrame.windowWidth || null,
          // Read from the browser cache, not fetched: a pane painting it is a local-warm image (viewer metrics).
          origin: "opfs",
        };
        this.markInstanceFrameCached(instanceInfo, task.frameIndex);
        return;
      }
    }

    let response;
    try {
      response = await this.source.wsRequest("studies.render", {
        studyInstanceUID: task.studyInstanceUID, seriesInstanceUID: task.seriesInstanceUID, sopInstanceUID: task.sopInstanceUID,
        frameIndex: task.frameIndex, viewportWidth: viewport.width, viewportHeight: viewport.height, format: "jpeg",
        ...(hasWindowLevel ? { windowCenter: task.windowCenter, windowWidth: task.windowWidth } : {}),
        ...(DV.vcWithoutPlanes ? DV.vcWithoutPlanes(this.source) : {}),
        priority: this.priorityClass || "prefetch",
      });
    } catch (error) {
      this.markInstanceFrameFailed(instanceInfo, task.frameIndex);
      throw error;
    }
    if (this.closed) return;
    if (!(response.dataBytes instanceof Uint8Array) || response.dataBytes.length === 0) {
      this.markInstanceFrameFailed(instanceInfo, task.frameIndex);
      return;
    }
    if (!this.headless) {
      const imageSrc = URL.createObjectURL(new Blob([response.dataBytes], { type: response.mimeType }));
      this.seriesImageCache[task.cacheKey] = {
        imageSrc, mimeType: response.mimeType,
        windowCenter: response.windowCenter || null, windowWidth: response.windowWidth || null,
      };
    }
    if (!hasWindowLevel) {
      await DV.opfsCache.set(task.studyInstanceUID, task.seriesInstanceUID, task.sopInstanceUID, task.frameIndex, response);
    }
    this.markInstanceFrameCached(instanceInfo, task.frameIndex);
  }

  // The viewer closes: nothing more is prefetched, and the pictures' object URLs go (nothing on the page shows them).
  close() {
    this.closed = true;
    this.headless = true;
    // A picture asked for and still queued is answered (none): nothing waits for ever on a store that is closed.
    for (const task of this.queue) if (task.deferred) task.deferred.resolve(null);
    this.queue.length = 0;
    this.losslessQueue.length = 0;
    for (const picture of [...this.thumbnailCache.values(), ...Object.values(this.seriesImageCache)]) {
      if (picture && typeof picture.imageSrc === "string" && picture.imageSrc.startsWith("blob:")) URL.revokeObjectURL(picture.imageSrc);
    }
    this.thumbnailCache.clear();
    this.seriesImageCache = {};
    this.entries.clear();
    if (stackSlabSource === this.source) stackSlabSource = null;
  }

  _dequeueTask({ thumbnails = false } = {}) {
    for (let i = 0; i < this.queue.length; ) {
      const task = this.queue[i];
      if (thumbnails && task.type !== "thumbnail") {
        i += 1;
        continue;
      }
      // A task that waits for the cines playing now stays queued (setPlaying runs the queue again once they stop).
      if (this._heldForPlayback(task)) {
        i += 1;
        continue;
      }
      this.queue.splice(i, 1);
      this.queuedKeys.delete(task.cacheKey);
      if (task.type === "thumbnail" ? this.thumbnailCache.has(task.cacheKey) : this.seriesImageCache[task.cacheKey]) {
        // Its picture was made meanwhile: what waits on the task has it.
        if (task.deferred) task.deferred.resolve(this.thumbnailCache.get(task.cacheKey));
        continue;
      }
      if (this.inFlightKeys.has(task.cacheKey)) {
        // Another task makes the same picture now (loadThumbnail asks once per key, so not one of its own): answered.
        if (task.deferred) task.deferred.resolve(null);
        continue;
      }
      return task;
    }
    return null;
  }

  async _worker() {
    for (;;) {
      if (!this.source.wsReady) return;
      const task = this._dequeueTask();
      if (!task) return;
      await this._runQueuedTask(task);
    }
  }

  // Beside the queue's own lanes: ends when no thumbnail is queued.
  async _thumbnailLane() {
    if (this.headless || !this.source.wsReady || this.thumbnailLanes >= StudyStore.PREFETCH_CONCURRENCY) return;
    this.thumbnailLanes += 1;
    for (let task = this._dequeueTask({ thumbnails: true }); task; task = this._dequeueTask({ thumbnails: true })) await this._runQueuedTask(task);
    this.thumbnailLanes -= 1;
  }

  async _runQueuedTask(task) {
    this.inFlightKeys.add(task.cacheKey);
    try {
      if (task.type === "thumbnail") await this._runThumbnailTask(task);
      else if (task.type === "pdf") await this._runPdfTask(task);
      else await this._runImageTask(task);
    } catch (error) {
      // Failure is already recorded on the cache-state entry by the task runner.
    } finally {
      this.inFlightKeys.delete(task.cacheKey);
    }
  }

  // Nothing queued or running in either queue and no texture fetch in flight - the viewer's study
  // warmer waits for this before warming another study on the same socket.
  isIdle() {
    return this.queue.length === 0 && !this.loopActive && this.inFlightKeys.size === 0
      && this.losslessQueue.length === 0 && this.losslessLanes.size === 0 && this.losslessInFlightKeys.size === 0
      && this.gpuFetchesInFlight.size === 0;
  }

  // Headless mode only (see the constructor): runs what is queued - lossy/thumbnail/PDF tasks
  // first, then lossless ones, including any fallback tasks a failed lossless task queues - on
  // `concurrency` lanes, awaiting shouldContinue() before every task. Resolves true once both
  // queues are empty, false when shouldContinue() said stop (whatever is left stays queued).
  async drainHeadless({ concurrency = 1, shouldContinue = () => true } = {}) {
    let stopped = false;
    const lane = async () => {
      for (;;) {
        if (stopped) return;
        if (this.queue.length === 0 && this.losslessQueue.length === 0) return;
        if (!(await shouldContinue())) {
          stopped = true;
          return;
        }
        const task = this._dequeueTask();
        if (task) {
          await this._runQueuedTask(task);
          continue;
        }
        const losslessTask = this._dequeueLosslessTask();
        // Nothing to take: what is left waits for a cine to stop (_heldForPlayback), or both queues are empty now.
        if (!losslessTask) return;
        await this._runLosslessLaneTask(losslessTask);
      }
    };
    this.sortQueue();
    this.losslessQueue.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.sequence - b.sequence));
    const lanes = [];
    for (let i = 0; i < Math.max(1, concurrency); i++) lanes.push(lane());
    await Promise.all(lanes);
    return !stopped;
  }

  async runQueue() {
    if (this.headless) return;
    if (this.loopActive) return;
    if (!this.source.wsReady) return;
    if (this.queue.length === 0) return;

    this.loopActive = true;
    try {
      this.reprioritizeQueue();
      const laneCount = Math.min(StudyStore.PREFETCH_CONCURRENCY, this.queue.length);
      const lanes = [];
      for (let i = 0; i < laneCount; i++) lanes.push(this._worker());
      await Promise.allSettled(lanes);
    } finally {
      this.loopActive = false;
    }
  }
}

// module.exports in node; DVStudyStoreApi for the headless hanging module (src/hanging/rules.js), which loads this file
// as an ES module. A viewer on the same page keeps its own on DV then.
const api = {
  buildSeriesList, groupSlideSeries, slideOwnsSop, findSlideSeriesForSop, wsiImageTypeValue3, isSlideSeries, WSI_SOP_CLASS_UID, supersededSopUids, splitIntoVirtualSeries, getSeriesDisplayLabel, volumeSlicesMark, volumeSlicesPayload, getSeriesVolumeCacheKey, findSeriesIndexForInstance,
  findContributingSeriesForReferences, findImageInstanceInStudy, getGpuStackCacheKey, decodeGpuStackTextureResponse, losslessTextureCached,
  planFrameStackSlabs, stackColorBytesPerPixel, stackSlabRange, getGpuStackSlabCacheKey, stackSlabSettings, readCachedGpuTexture, SLAB_STACK_PERMANENT_CODES,
  getGpuVolumeCacheKey, getGpuFrameCacheKey, gpuCacheKeySeries, losslessTaskSeriesKey, getSeriesImageInstances, FRAME_STACK_DEFAULT_BYTES, FRAME_STACK_CEILING_BYTES, frameStackExceedsLimit, isFrameStackEligible,
  classifyGpuRenderer, gpuMaxStackBytes, lowerGpuMaxStackBytes, resetGpuMaxStackBytes, getSeriesPdfInstances, getFrameCountForInstance, StudyStore,
  getPresentationStateGroupKey, getDisplayablePresentationStateInstances, resolvePresentationStateForSeries,
  resolveThumbnailReferenceForSeries, mergePresentationStatePlans, describePresentationStatePlan, whyNoPresentationState, collectKeyImageReferences, prEllipsePolygon, buildPresentationStatePlan,
  splitDicomMultiValue, studySourceDrawsStoredImage, headerFrameRate, withinStudyPriority, nextSeriesIndex, plainSegmentations,
};
if (typeof module !== "undefined" && module.exports) module.exports = api;
if (isModule) globalThis.DVStudyStoreApi = api;
// What other files use.
else Object.assign(DV, {
  describePresentationStatePlan, whyNoPresentationState, classifyGpuRenderer, instanceOrderValue, headerFrameRate, getFrameCountForInstance, slideOwnsSop,
  findSlideSeriesForSop, getSeriesImageInstances, getSeriesPdfInstances, getSeriesSrInstances, getSeriesKosInstances,
  getSeriesOtherInstances, getSeriesPrInstances, plainSegmentations, classifyInstanceKind, STACK_UNSUPPORTED_CODES, studySourceDrawsStoredImage,
  gpuMaxStackBytes, lowerGpuMaxStackBytes, stackSlabRange, supersededSopUids, getSeriesDisplayLabel,
  findSeriesIndexForInstance, splitDicomMultiValue, collectSrImageReferences,
  getDisplayablePresentationStateInstances, resolvePresentationStateForSeries, escapeHtml, getFrameCacheKey,
  getGpuVolumeCacheKey, getSeriesVolumeCacheKey, volumeSlicesMark, volumeSlicesPayload, getGpuFrameCacheKey, SLAB_STACK_PERMANENT_CODES, decodeGpuStackTextureResponse,
  getGpuStackCacheKey, getSeriesStackCacheKey, contentMark, contentHasVersions, purgeLossyFramesForInstance, purgeLossyFramesForSeries, findInstanceMetadataInStudy, StudyStore
  });
// At a file's top level `this` is undefined only in an ES module (a bundler keeps to that too). That one leaves no DV.
})(...(this === undefined ? [{}, undefined, true] : [(globalThis.DV = globalThis.DV || {}), globalThis.DV.$, false]));
