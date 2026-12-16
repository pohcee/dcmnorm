/**
 * Wheel across series. At the last image of a projection X-ray series (CR, DX, MG, IO, PX, RG) or of a series of one
 * image, the wheel goes on to the next series that has images; at the first image it goes back to the previous series'
 * last. Stacks (CT, MR, ...) stop at their ends, and reports, documents, key-image views and scanned paperwork are
 * passed over. One series per flick: wheel events of the pane are swallowed while the series loads and for
 * WS_LOCKOUT_MS after. A drag with the Scroll tool is unchanged (it never calls this).
 *
 * Plain globals (classic script, loaded before viewport-controller.js, which calls wsHandleWheel from its wheel
 * listener); module.exports under node for tests. State is per pane, kept here, not on the controller.
 */
const WS_PROJECTION_MODALITIES = new Set(["CR", "DX", "MG", "IO", "PX", "RG"]);
// Never a place to land: reports, key-image and presentation objects, scanned paperwork and documents.
const WS_SKIPPED_MODALITIES = new Set(["SR", "KO", "PR", "DOC", "OT", "SC"]);
const WS_LOCKOUT_MS = 350;

const wsClock = { now: () => Date.now() };
const wsStates = new WeakMap();

function wsImages(series) {
  return ((series && series.instances) || []).filter((inst) => inst.kind === "image");
}

function wsModality(series) {
  return String((series && series.modality) || "").trim().toUpperCase();
}

// Whether the wheel may land on this series.
function wsIsLanding(series) {
  if (!series || series.isKosReference || series.isPresentationStateReference || series.slide) return false;
  if (WS_SKIPPED_MODALITIES.has(wsModality(series))) return false;
  return wsImages(series).length > 0;
}

// Whether the wheel may leave this series at its end: a projection series, or one image (one frame).
function wsMayLeave(series) {
  if (!series || series.isKosReference || series.isPresentationStateReference || series.slide) return false;
  if (WS_PROJECTION_MODALITIES.has(wsModality(series))) return true;
  const images = wsImages(series);
  if (images.length !== 1) return false;
  const frames = Math.floor(Number(images[0].numberOfFrames));
  return !(frames > 1);
}

// The index in `seriesList` the wheel goes to from `from` in `direction` (+1 / -1), or -1.
function wsTargetIndex(seriesList, from, direction) {
  for (let i = from + direction; i >= 0 && i < seriesList.length; i += direction) {
    if (wsIsLanding(seriesList[i])) return i;
  }
  return -1;
}

// One wheel step of a pane (direction +1 forward / -1 back). -> whether the event is the viewer's (preventDefault).
function wsHandleWheel(controller, direction) {
  let state = wsStates.get(controller);
  if (!state) wsStates.set(controller, (state = { loading: false, until: 0 }));
  if (state.loading || wsClock.now() < state.until) return true;
  if (controller.stepImageSelection(direction)) return true;
  if (!controller.studyEntry || controller.seriesIndex < 0 || !controller.selectedSeries) return false;
  if ((controller.tileMode && controller.tileMode.active) || (typeof controller._slideOwnsPane === "function" && controller._slideOwnsPane())) return false;
  if (!controller.isImageSelectionActive() || !wsMayLeave(controller.selectedSeries)) return false;
  const target = wsTargetIndex(controller.studyEntry.seriesList || [], controller.seriesIndex, direction);
  if (target < 0) return false;
  state.loading = true;
  Promise.resolve()
    .then(() => controller._selectSeriesIndex(target))
    .then(() => (direction < 0 ? controller.goToImageEdge("last") : null))
    .catch((error) => {
      console.error(error);
      if (typeof setStatusText === "function") setStatusText((error && error.message) || "Series navigation failed");
    })
    .finally(() => {
      state.loading = false;
      state.until = wsClock.now() + WS_LOCKOUT_MS;
    });
  return true;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { WS_LOCKOUT_MS, wsClock, wsIsLanding, wsMayLeave, wsTargetIndex, wsHandleWheel };
}
