/**
 * ViewportKinds (docs/viewer.md "Tools by viewport kind") - which toolbar controls and keyboard shortcuts exist for each
 * kind of viewport: stack, tiles (tile mode), slide (whole slide viewport), mpr, 3d and document (pdf, sr, kos, pr or
 * nothing selected). A pure table (UMD, no DOM); the viewer reads it, the page's controls are the ids of app/index.html.
 *
 *   KINDS                      the six kinds
 *   TOOLBAR_CONTROLS           every control id of the toolbar row the table covers, in toolbar order
 *   TOOLS_BY_KIND              { kind: Set<id> } the controls that CAN apply to the kind. Ids are toolbar controls, the
 *                              zoom panel's "btn-zoom-fit" and "btn-zoom-native-100", "measure:<tool>" for each
 *                              measuring tool (DVMeasurements.TOOLS) and "key-image" (the K key and the pane's star)
 *   DATA_DEPENDENT             { kind: Set<id> } controls of the kind that the page shows only when the open data allows
 *                              them (a stack: MPR needs a volume, cine a multi-frame image, Save Movie a source that can,
 *                              Overlay a fusion-capable series; MPR: Overlay). They are in TOOLS_BY_KIND, and the audit
 *                              does not expect them shown. A control not listed for the kind must be shown in it
 *   NEVER_USABLE               { mpr, "3d" } controls that are shown but greyed out in every MPR / 3D state because they
 *                              can never apply there. The audit found none (every greyed control it saw is state:
 *                              "Previous instance" on the first image, Crosshair without a link), so both are empty.
 *   SHORTCUT_CONTROL           { key: id } the control a shortcut stands for
 *   viewportKindOf(controller) the kind of a ViewportController
 *   shortcutAllowed(kind, key) false only for a key that stands for a control the kind does not have
 *   applyToolbarKind(...)      Task 15 (hiding); nothing calls it yet, so the toolbar is as it was
 *
 * stack, mpr, 3d and document are today's toolbar, recorded by test/ui/toolbar-kinds.spec.js; slide and tiles are the
 * design's (docs/viewer.md): a slide has no scroll, MPR, crosshair, cine, histogram or link; tiles are a stack's tools
 * without MPR / 3D, crosshair, cine, histogram and the single-image saves. btn-tool-window-group is in the slide set
 * because it applies to a monochrome slide; the colour check (hide it on a colour slide) is Task 15's.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ViewportKinds = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const KINDS = Object.freeze(["stack", "tiles", "slide", "mpr", "3d", "document"]);

  const TOOLBAR_CONTROLS = Object.freeze([
    "btn-nav-group",
    "btn-tool-scroll",
    "btn-tool-mpr-rotate",
    "btn-tool-window-group",
    "btn-tool-zoom-group",
    "btn-tool-pan",
    "btn-tool-measure-group",
    "multiframe-controls",
    "btn-transform-select",
    "btn-mpr-select",
    "btn-tool-crosshair-group",
    "btn-link-select",
    "btn-overlay-select",
    "btn-info-select",
    "btn-show-metadata",
    "btn-tool-histogram",
    "btn-save-image",
    "btn-save-image-dicom",
    "btn-save-movie",
    "btn-layout-select",
    "btn-protocol-select",
  ]);

  const DATA_DEPENDENT = Object.freeze({
    stack: new Set(["multiframe-controls", "btn-mpr-select", "btn-overlay-select", "btn-save-movie"]),
    tiles: new Set(),
    slide: new Set(),
    mpr: new Set(["btn-overlay-select"]),
    "3d": new Set(),
    document: new Set(),
  });

  // Every measuring tool of DVMeasurements.TOOLS (measurements.js); a slide offers the first five (annotations and Cobb
  // are not saved on a slide, and it has no use for them).
  const MEASURE_TOOLS = Object.freeze(["length", "angle", "cobb", "ellipse", "rect", "freehand", "arrow", "text"]);
  const SLIDE_MEASURE_TOOLS = Object.freeze(["length", "angle", "ellipse", "rect", "freehand"]);
  const measure = (tools) => tools.map((tool) => `measure:${tool}`);

  const GLOBAL = ["btn-nav-group", "btn-info-select", "btn-show-metadata", "btn-layout-select", "btn-protocol-select"];

  const TOOLS_BY_KIND = Object.freeze({
    stack: new Set([
      ...GLOBAL, "btn-tool-scroll", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group",
      "btn-transform-select", "btn-tool-crosshair-group", "btn-link-select", "btn-tool-histogram", "btn-save-image",
      "btn-save-image-dicom", "multiframe-controls", "btn-mpr-select", "btn-overlay-select", "btn-save-movie",
      "btn-zoom-fit", "btn-zoom-native-100", "key-image", ...measure(MEASURE_TOOLS),
    ]),
    tiles: new Set([
      ...GLOBAL, "btn-tool-scroll", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group",
      "btn-transform-select", "btn-link-select", "btn-zoom-fit", "btn-zoom-native-100", "key-image", ...measure(MEASURE_TOOLS),
    ]),
    slide: new Set([
      ...GLOBAL, "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-transform-select",
      "btn-zoom-fit", "btn-zoom-native-100", "key-image", ...measure(SLIDE_MEASURE_TOOLS),
    ]),
    mpr: new Set([
      ...GLOBAL, "btn-tool-mpr-rotate", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group",
      "btn-mpr-select", "btn-tool-crosshair-group", "btn-link-select", "btn-overlay-select", "btn-save-image", "btn-save-image-dicom",
      "btn-zoom-fit", "btn-zoom-native-100", ...measure(MEASURE_TOOLS),
    ]),
    "3d": new Set([
      ...GLOBAL, "btn-tool-mpr-rotate", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-mpr-select",
      "btn-link-select", "btn-save-image", "btn-save-image-dicom",
    ]),
    document: new Set([...GLOBAL, "btn-tool-scroll", "btn-link-select"]),
  });

  const NEVER_USABLE = Object.freeze({ mpr: new Set(), "3d": new Set() });

  const SHORTCUT_CONTROL = Object.freeze({
    s: "btn-tool-scroll",
    w: "btn-tool-window-group",
    z: "btn-tool-zoom-group",
    p: "btn-tool-pan",
    c: "btn-tool-crosshair-group",
    m: "measure:length",
    g: "measure:angle",
    o: "measure:cobb",
    e: "measure:ellipse",
    x: "measure:rect",
    f: "measure:freehand",
    q: "measure:arrow",
    t: "measure:text",
    a: "btn-tool-window-group", // auto window
    ...Object.fromEntries("0123456789".split("").map((digit) => [digit, "btn-tool-window-group"])), // window presets
    l: "btn-link-select", // cycle the pane's link group
    k: "key-image",
    h: "btn-overlay-select",
    "[": "btn-overlay-select",
    "]": "btn-overlay-select",
    v: "btn-mpr-select",
  });

  function viewportKindOf(controller) {
    if (!controller) return "document";
    if (controller.slideViewport && controller.slideViewport.active) return "slide";
    if (controller.tileMode && controller.tileMode.active) return "tiles";
    const mpr = controller.mprController;
    if (mpr && mpr.active) return typeof controller._isVolumeRendering === "function" && controller._isVolumeRendering() ? "3d" : "mpr";
    if (typeof controller.isImageSelectionActive === "function" && !controller.isImageSelectionActive()) return "document";
    return "stack";
  }

  function shortcutAllowed(kind, key) {
    const control = SHORTCUT_CONTROL[String(key).toLowerCase()];
    if (!control) return true;
    const tools = TOOLS_BY_KIND[kind];
    return !tools || tools.has(control);
  }

  return Object.freeze({ KINDS, TOOLBAR_CONTROLS, TOOLS_BY_KIND, DATA_DEPENDENT, NEVER_USABLE, SHORTCUT_CONTROL, viewportKindOf, shortcutAllowed });
});
