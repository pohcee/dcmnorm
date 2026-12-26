/**
 * The MPR panel's 3D pane controls (`#vr-pane-controls` in src/shell/markup.js): standard views (A/P/L/R/S/I),
 * the crop box (a cut from each patient side, src/viewer/volume-view.js) and the MPR clip plane. The state lives in the
 * active pane's MprController, changed through the pane's ViewportController methods of the same names; this file only
 * wires the controls (once, from ViewportGrid) and paints them from that state (from
 * ViewportController._updateMprToolControls, like the preset picker next to them).
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

// dispatch(fn): ViewportGrid's "run fn on the active pane".
function wireVolumePanel(dispatch) {
  const $panel = $("#vr-pane-controls");
  if (!$panel.length || $panel.data("vr-wired")) return;
  $panel.data("vr-wired", true);
  // The pane's own methods (ViewportController "MPR / 3D settings": its menu and HUD call the same), which also
  // repaint this panel (_updateMprToolControls -> paintVolumePanel).
  const inVolume = (fn) => dispatch((c) => {
    if (!c.mprController || !c.mprController.isVolumeRendering()) return;
    fn(c);
  });

  $panel.on("click", "[data-vr-camera]", (event) => {
    event.preventDefault();
    const side = event.currentTarget.getAttribute("data-vr-camera");
    inVolume((c) => c.setVolumeCameraSide(side));
  });
  // While a slider moves: interactive frames; on release ("change"): the full-quality frame.
  const crop = (event, settled) => {
    const input = event.currentTarget;
    const cut = Number(input.value) / 100;
    inVolume((c) => c.setVolumeCrop(input.getAttribute("data-vr-axis"), input.getAttribute("data-vr-side"), cut, { settled }));
  };
  $panel.on("input", "input[type=range][data-vr-axis]", (event) => crop(event, false));
  $panel.on("change", "input[type=range][data-vr-axis]", (event) => crop(event, true));
  $("#vr-crop-reset").on("click", (event) => {
    event.preventDefault();
    inVolume((c) => c.resetVolumeCrop());
  });
  $("#vr-segments-select").on("change", (event) => {
    const { value } = event.currentTarget;
    inVolume((c) => c.setVolumeSegments(value));
  });
  $("#vr-clip-toggle").on("change", (event) => {
    const follow = event.currentTarget.checked;
    inVolume((c) => c.setVolumeClip({ follow }));
  });
  $("#vr-clip-flip").on("change", (event) => {
    const flip = event.currentTarget.checked;
    inVolume((c) => c.setVolumeClip({ flip }));
  });
}


// The clip hint for the view of the MPR pane it follows.
function clipFollows(view) {
  switch (view) {
    case "axial": return t("Follows the axial view");
    case "coronal": return t("Follows the coronal view");
    case "sagittal": return t("Follows the sagittal view");
    case "oblique": return t("Follows the oblique view");
    default: return t("Follows the MPR view");
  }
}

// The controls from `mpr`'s state (a 3D pane); a no-op outside 3D.
function paintVolumePanel(mpr) {
  if (!mpr || !mpr.isVolumeRendering()) return;
  const $panel = $("#vr-pane-controls");
  if (!$panel.length) return;
  const side = DV.vrStandardViewOf(mpr.rowDir, mpr.colDir);
  $panel.find("[data-vr-camera]").each((_, button) => {
    const on = button.getAttribute("data-vr-camera") === side;
    button.classList.toggle("active", on);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  });
  const axes = mpr.getVolumeCropAxes();
  $panel.find("input[type=range][data-vr-axis]").each((_, input) => {
    const axis = axes.find((a) => a && a.id === input.getAttribute("data-vr-axis"));
    if (!axis) return;
    const value = Math.round(DV.vrCropCut(mpr.vrCrop, axis, input.getAttribute("data-vr-side")) * 100);
    if (Number(input.value) !== value) input.value = String(value);
  });
  $("#vr-crop-reset").prop("disabled", DV.vrIsFullCrop(mpr.vrCrop));
  $panel.find("[data-vr-segments]").prop("hidden", mpr.vrSegments === "over" && !(DV.segmentsForVolume && DV.segmentsForVolume(mpr.controller)));
  $("#vr-segments-select").val(mpr.vrSegments);
  const follow = !!mpr.vrClip.follow;
  $("#vr-clip-toggle").prop("checked", follow);
  $("#vr-clip-flip").prop("checked", follow && !!mpr.vrClip.flip).prop("disabled", !follow);
  let hint = "";
  if (follow) {
    const source = mpr.getVolumeClipSource();
    hint = source ? clipFollows(source.currentView) : t("Show this series in MPR in another pane to clip");
  }
  $("#vr-clip-hint").text(hint);
}

// What other files use.
Object.assign(DV, { wireVolumePanel, paintVolumePanel });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
