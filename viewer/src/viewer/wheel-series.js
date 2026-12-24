/**
 * Wheel across series. At the last image of a projection X-ray series (CR, DX, MG, IO, PX, RG) or of a series of one
 * image, the wheel goes on to the next series that has images; at the first image it goes back to the previous series'
 * last. Stacks (CT, MR, ...) and series of multi-frame images (tomosynthesis, multi-frame PX or RG) stop at their ends,
 * also while cine plays. Reports, key-image views, presentation states, documents and scanned paperwork are passed
 * over: modality DOC, and Secondary Capture objects of Conversion Type SD whatever the modality (saved images and
 * reformats, modality SC or OT, are landed on). One series per flick: after a crossing the pane ignores the wheel while
 * the series loads, and until both WS_LOCKOUT_MS have passed since it loaded and WS_QUIET_MS since the last wheel event
 * (a flick's momentum goes on for a second or more; a change of direction does not end it). A selection by anything
 * else (the series panel, a drop, a hanging) ends the wait at once, and a load that does not settle in
 * WS_LOAD_TIMEOUT_MS no longer holds the wheel. A Scroll drag is unchanged (it never calls this).
 *
 * Classic script, loaded before viewport-controller.js, which calls DV.wsHandleWheel from its wheel listener;
 * module.exports under node for tests. State is per pane, kept here, not on the controller.
 */
(function (DV) {
// The viewer's words in its language (i18n.js); in a context without it (a test's own), in English.
const { t } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./i18n.js") : { t: (text) => text };
const WS_PROJECTION_MODALITIES = new Set(["CR", "DX", "MG", "IO", "PX", "RG"]);
// Never a place to land: reports, key-image and presentation objects, scanned paperwork and documents.
const WS_SKIPPED_MODALITIES = new Set(["SR", "KO", "PR", "DOC"]);
// Secondary Capture Image Storage and its sub-classes (7.1, 7.2, ...), not 77.* (VL, slide, ...).
const WS_SC_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.7";
const WS_LOCKOUT_MS = 350;
const WS_QUIET_MS = 150;
const WS_LOAD_TIMEOUT_MS = 5000;

const wsClock = { now: () => Date.now() };
const wsStates = new WeakMap();

function wsImages(series) {
  return ((series && series.instances) || []).filter((inst) => inst.kind === "image");
}

function wsModality(series) {
  return String((series && series.modality) || "").trim().toUpperCase();
}

// A value as study metadata has it: plain, the first of a list, or of a DICOM JSON element.
function wsText(value) {
  if (Array.isArray(value)) return String(value[0]).trim().toUpperCase();
  if (value && typeof value === "object" && "Value" in value) return wsText(value.Value);
  return String(value == null ? "" : value).trim().toUpperCase();
}

function wsFrames(instance) {
  const count = Array.isArray(instance.numberOfFrames) ? instance.numberOfFrames[0] : instance.numberOfFrames;
  return Math.max(1, Math.floor(Number(count)) || 1);
}

function wsIsSecondaryCapture(uid) {
  const text = String(uid || "").trim();
  return text === WS_SC_SOP_CLASS || text.startsWith(`${WS_SC_SOP_CLASS}.`);
}

// A scanned page or document: modality DOC, or images that are all Secondary Capture of Conversion Type SD (scanned
// document), whatever the modality says.
function wsIsPaperwork(series) {
  if (wsModality(series) === "DOC") return true;
  const images = wsImages(series);
  const isScan = (inst) => wsIsSecondaryCapture(inst.sopClassUID) && wsText(inst.conversionType) === "SD";
  return images.length > 0 && images.every(isScan);
}

// Whether the wheel may land on this series.
function wsIsLanding(series) {
  if (!series || series.isKosReference || series.isPresentationStateReference || series.slide) return false;
  if (WS_SKIPPED_MODALITIES.has(wsModality(series)) || wsIsPaperwork(series)) return false;
  return wsImages(series).length > 0;
}

// Whether the wheel may leave this series at its end: a projection series, or one image, of single-frame images.
function wsMayLeave(series) {
  if (!series || series.isKosReference || series.isPresentationStateReference || series.slide) return false;
  const images = wsImages(series);
  if (images.some((inst) => wsFrames(inst) > 1)) return false;
  return WS_PROJECTION_MODALITIES.has(wsModality(series)) || images.length === 1;
}

// The index in `seriesList` the wheel goes to from `from` in `direction` (+1 / -1), or -1.
function wsTargetIndex(seriesList, from, direction) {
  for (let i = from + direction; i >= 0 && i < seriesList.length; i += direction) {
    if (wsIsLanding(seriesList[i])) return i;
  }
  return -1;
}

// One wheel step of a pane (direction +1 forward / -1 back; 0, no vertical movement, is not a step). -> whether the
// event is the viewer's (preventDefault).
function wsHandleWheel(controller, direction) {
  if (!direction) return false;
  const now = wsClock.now();
  let state = wsStates.get(controller);
  if (!state) {
    state = { loading: false, locked: false, token: 0, loadingSince: 0, settledAt: 0, lastEvent: 0, count: 0 };
    wsStates.set(controller, state);
  }
  if (state.loading || state.locked) {
    if (controller._seriesSelectionCount !== state.count) {
      // Someone else chose a series: this crossing is no longer the pane's business.
      state.token += 1;
      state.loading = false;
      state.locked = false;
    } else if (state.loading && now - state.loadingSince > WS_LOAD_TIMEOUT_MS) {
      state.token += 1;
      state.loading = false;
      state.settledAt = now;
    }
  }
  if (state.loading) {
    state.lastEvent = now;
    return true;
  }
  if (state.locked) {
    const ended = now - state.settledAt >= WS_LOCKOUT_MS && now - state.lastEvent >= WS_QUIET_MS;
    state.lastEvent = now;
    if (!ended) return true;
    state.locked = false;
  }
  if (controller.stepImageSelection(direction)) return true;
  if (!controller.studyEntry || controller.seriesIndex < 0 || !controller.selectedSeries) return false;
  if (controller.tileMode && controller.tileMode.active) return false;
  if (typeof controller._slideOwnsPane === "function" && controller._slideOwnsPane()) return false;
  if (!controller.isImageSelectionActive() || !wsMayLeave(controller.selectedSeries)) return false;
  const target = wsTargetIndex(controller.studyEntry.seriesList || [], controller.seriesIndex, direction);
  if (target < 0) return false;
  const token = (state.token += 1);
  state.loading = true;
  state.locked = true;
  state.loadingSince = now;
  state.lastEvent = now;
  let pending;
  try {
    // Backwards the selection itself starts at the last image and frame: one render, nothing to follow up.
    pending = controller._selectSeriesIndex(target, { atEnd: direction < 0, byReader: true });
  } catch (error) {
    pending = Promise.reject(error);
  }
  state.count = controller._seriesSelectionCount;
  Promise.resolve(pending)
    .catch((error) => {
      // The pane went away, with its session maybe: the status line is the next one's.
      if (controller.destroyed) return;
      console.error(error);
      controller.setStatusText((error && error.message) || t("Series navigation failed"));
    })
    .finally(() => {
      if (state.token !== token) return;
      state.loading = false;
      state.settledAt = wsClock.now();
    });
  return true;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    WS_LOCKOUT_MS, WS_QUIET_MS, WS_LOAD_TIMEOUT_MS, wsClock,
    wsIsPaperwork, wsIsLanding, wsMayLeave, wsTargetIndex, wsHandleWheel,
  };
}

// What other files use.
Object.assign(DV, { wsTargetIndex, wsHandleWheel });
})((globalThis.DV = globalThis.DV || {}));
