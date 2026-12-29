/**
 * ViewportKinds (docs/viewer.md "Tools by viewport kind") - which toolbar controls and keyboard shortcuts exist for each
 * kind of viewport: stack, tiles (tile mode), slide (whole slide viewport), mpr, 3d and document (pdf, sr, kos, pr or
 * nothing selected). A pure table (UMD, no DOM); the viewer reads it, the controls are the ids of src/shell/markup.js.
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
 *   SHORTCUT_CONTROL           { key: id } the control a shortcut stands for (lower case; the arrows, Page Up/Down and
 *                              Home/End stand for "image-nav", frame and instance navigation; Shift+Up/Down, series
 *                              navigation, is "shift+arrowup"/"shift+arrowdown" and has no entry)
 *   IMAGE_NAV, IMAGE_NAV_BUTTONS  "image-nav" (in every kind's set but the slide's) and the four steppers that follow it
 *   viewportKindOf(controller) the kind of a ViewportController; no controller (no active pane) is "document", so the
 *                              shortcuts only a viewer pane can use do nothing
 *   PDF_TOOLS                  what a document that is a PDF has more than the others (the option `pdf`): its pages zoom, pan and turn
 *   controlAllowed(kind, id, {monochrome, pdf})  whether a control applies: in the kind's set (or PDF_TOOLS), not NEVER_USABLE,
 *                              and not the W/L group of a colour slide (monochrome false)
 *   shortcutAllowed(kind, key, {monochrome})  false only for a key that stands for a control the kind can't use
 *   applyToolbarKind(doc, kind, {monochrome})  hides (inline display: none, data-kind-hidden="1") the shown controls the
 *                              kind can't use and shows again only what it hid; the measure submenu's
 *                              [data-measure-tool=x] buttons follow "measure:x". ViewportController's toolbar paint calls
 *                              it, so ToolbarMirror (secondary screens) and the context menu (isHiddenInline) follow
 *   kindOptionsOf(controller)  { monochrome, pdf }: false only for a pane showing a colour slide; true only for one with a PDF
 *   isKindControl(el)          whether el is a control applyToolbarKind reads (a TOOLBAR_CONTROLS id or a measure button)
 *   clearToolbarKind(doc)      shows again everything applyToolbarKind hid (before a full repaint of the toolbar)
 *   toolFallback(kind, mode, {monochrome})  the tool mode to switch to when `mode`'s control is hidden in the kind
 *
 * stack, mpr, 3d and document are today's toolbar, recorded by test/ui/toolbar-kinds.spec.js; slide and tiles are the
 * design's (docs/viewer.md): a slide has no scroll, MPR, crosshair, cine or histogram (its link is another slide's view); tiles are a stack's tools
 * without MPR / 3D, crosshair, cine, histogram and the single-image saves. btn-tool-window-group is in the slide set
 * because it applies to a monochrome slide; on a colour slide it is hidden (controlAllowed with monochrome false).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DV.ViewportKinds = api;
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
    "btn-tool-segment-group",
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
    "3d": new Set(["btn-save-movie"]),
    document: new Set(),
  });

  // Every measuring tool of DVMeasurements.TOOLS (measurements.js). An image offers all but Count (points counted on a
  // slide); a slide all but Cobb (it has no use for it).
  const MEASURE_TOOLS = Object.freeze(["length", "angle", "cobb", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count"]);
  const IMAGE_MEASURE_TOOLS = Object.freeze(MEASURE_TOOLS.filter((tool) => tool !== "count"));
  const SLIDE_MEASURE_TOOLS = Object.freeze(["length", "angle", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count"]);
  const measure = (tools) => tools.map((tool) => `measure:${tool}`);

  const GLOBAL = ["btn-nav-group", "btn-info-select", "btn-show-metadata", "btn-layout-select", "btn-protocol-select"];
  // Frame and instance navigation: the four inner steppers of #btn-nav-group and the arrow, Page Up/Down and Home/End
  // keys. Every kind but a slide (its frames are tiles: nothing to step through); the series steppers stay global.
  const IMAGE_NAV = "image-nav";
  const IMAGE_NAV_BUTTONS = Object.freeze(["btn-nav-instance-prev", "btn-nav-frame-prev", "btn-nav-frame-next", "btn-nav-instance-next"]);
  // The previous / next slide keys (, and .) of the slide tray: a slide's only (its steppers show only with 2+ slides).
  const SLIDE_NAV = "slide-nav";

  const TOOLS_BY_KIND = Object.freeze({
    stack: new Set([
      ...GLOBAL, "btn-tool-scroll", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-tool-segment-group",
      "btn-transform-select", "btn-tool-crosshair-group", "btn-link-select", "btn-tool-histogram", "btn-save-image",
      "btn-save-image-dicom", "multiframe-controls", "btn-mpr-select", "btn-overlay-select", "btn-save-movie",
      "btn-zoom-fit", "btn-zoom-native-100", "key-image", IMAGE_NAV, ...measure(IMAGE_MEASURE_TOOLS),
    ]),
    tiles: new Set([
      ...GLOBAL, "btn-tool-scroll", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-tool-segment-group",
      "btn-transform-select", "btn-link-select", "btn-zoom-fit", "btn-zoom-native-100", "key-image", IMAGE_NAV, ...measure(IMAGE_MEASURE_TOOLS),
    ]),
    slide: new Set([
      ...GLOBAL, "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-tool-segment-group", "btn-transform-select",
      "btn-link-select", "btn-zoom-fit", "btn-zoom-native-100", "key-image", SLIDE_NAV, ...measure(SLIDE_MEASURE_TOOLS),
    ]),
    mpr: new Set([
      ...GLOBAL, "btn-tool-mpr-rotate", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-tool-measure-group", "btn-tool-segment-group",
      "btn-mpr-select", "btn-tool-crosshair-group", "btn-link-select", "btn-overlay-select", "btn-save-image", "btn-save-image-dicom",
      "btn-zoom-fit", "btn-zoom-native-100", IMAGE_NAV, ...measure(IMAGE_MEASURE_TOOLS),
    ]),
    "3d": new Set([
      ...GLOBAL, "btn-tool-mpr-rotate", "btn-tool-window-group", "btn-tool-zoom-group", "btn-tool-pan", "btn-mpr-select",
      "btn-link-select", "btn-save-image", "btn-save-image-dicom", "btn-save-movie", IMAGE_NAV,
    ]),
    document: new Set([...GLOBAL, "btn-tool-scroll", "btn-link-select", IMAGE_NAV]),
  });

  const PDF_TOOLS = Object.freeze(["btn-tool-zoom-group", "btn-tool-pan", "btn-transform-select"]);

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
    u: "measure:polygon",
    d: "measure:count",
    b: "btn-tool-segment-group", // brush
    r: "btn-tool-segment-group", // eraser
    a: "btn-tool-window-group", // auto window
    ...Object.fromEntries("0123456789".split("").map((digit) => [digit, "btn-tool-window-group"])), // window presets
    l: "btn-link-select", // cycle the pane's link group
    k: "key-image",
    h: "btn-overlay-select",
    "[": "btn-overlay-select",
    "]": "btn-overlay-select",
    v: "btn-mpr-select",
    ",": SLIDE_NAV,
    ".": SLIDE_NAV,
    // Frame / instance navigation (Shift+Up/Down, series navigation, reaches shortcutAllowed as "shift+arrowup": no entry).
    ...Object.fromEntries(["arrowup", "arrowdown", "arrowleft", "arrowright", "pageup", "pagedown", "home", "end"].map((key) => [key, IMAGE_NAV])),
  });

  function viewportKindOf(controller) {
    if (!controller) return "document";
    if (controller.slideViewport && controller.slideViewport.active) return "slide";
    // A selected slide whose layout is still loading, or could not be read: still a slide's rules, not its base image's.
    const series = controller.selectedSeries;
    if (series && series.slide && series.slide.levels && series.slide.levels.length) return "slide";
    if (controller.tileMode && controller.tileMode.active) return "tiles";
    const mpr = controller.mprController;
    if (mpr && mpr.active) return typeof controller._isVolumeRendering === "function" && controller._isVolumeRendering() ? "3d" : "mpr";
    if (typeof controller.isImageSelectionActive === "function" && !controller.isImageSelectionActive()) return "document";
    return "stack";
  }

  // Whether control `id` can apply to `kind`: in the kind's set, not NEVER_USABLE there, and not the W/L group of a
  // colour slide (spec: "Window/level only for monochrome slides"). An unknown kind allows everything.
  function controlAllowed(kind, id, { monochrome = true, pdf = false } = {}) {
    const tools = TOOLS_BY_KIND[kind];
    if (!tools) return true;
    if (kind === "document" && pdf && PDF_TOOLS.includes(id)) return true;
    if (!tools.has(id)) return false;
    if (NEVER_USABLE[kind] && NEVER_USABLE[kind].has(id)) return false;
    if (kind === "slide" && !monochrome && id === "btn-tool-window-group") return false;
    return true;
  }

  function shortcutAllowed(kind, key, options) {
    const control = SHORTCUT_CONTROL[String(key).toLowerCase()];
    if (!control) return true;
    return controlAllowed(kind, control, options);
  }

  const KIND_HIDDEN = "data-kind-hidden";
  // The inline display an element had when applyToolbarKind hid it ("flex", "block", ...), put back when it shows it again.
  const shownDisplay = new WeakMap();

  // Hides (inline display: none, marked data-kind-hidden="1") the shown controls `kind` can't use, and shows again the
  // ones an earlier call hid that `kind` can use (the page's paint decides the rest). ViewportGrid re-applies it when
  // the paint changes the row's inline styles. An element hidden by the page's own paint is left alone and not marked,
  // so what the paint decided stays. The measure submenu's [data-measure-tool=x] buttons follow "measure:x".
  function applyToolbarKind(doc, kind, options = {}) {
    const apply = (el, allowed) => {
      if (!el || !el.style) return;
      const ours = el.hasAttribute(KIND_HIDDEN);
      if (!allowed) {
        // Shown (also one this call hid before that the page's paint has shown again): hidden and marked.
        if (el.style.display !== "none") {
          shownDisplay.set(el, el.style.display);
          el.style.display = "none";
          if (!ours) el.setAttribute(KIND_HIDDEN, "1");
        }
      } else if (ours) {
        el.style.display = shownDisplay.get(el) || "";
        shownDisplay.delete(el);
        el.removeAttribute(KIND_HIDDEN);
      }
    };
    const find = (id) => (DV.byId ? DV.byId(id, doc) : doc.getElementById(id));
    TOOLBAR_CONTROLS.forEach((id) => apply(find(id), controlAllowed(kind, id, options)));
    IMAGE_NAV_BUTTONS.forEach((id) => apply(find(id), controlAllowed(kind, IMAGE_NAV, options)));
    const tools = (DV.scopeOf ? DV.scopeOf(doc) : doc).querySelectorAll("[data-measure-tool]");
    Array.from(tools || []).forEach((el) => {
      const tool = el.getAttribute("data-measure-tool");
      apply(el, controlAllowed(kind, `measure:${tool}`, options));
    });
  }

  // The options of controlAllowed / applyToolbarKind / toolFallback / shortcutAllowed for a ViewportController:
  // monochrome is false only for a pane showing a colour slide, pdf true only for one with a PDF.
  function kindOptionsOf(controller) {
    const slide = controller && controller.slideViewport;
    const pdf = !!controller && typeof controller.isPdfSelected === "function" && controller.isPdfSelected();
    return { monochrome: !(slide && slide.active && !slide.monochrome), pdf };
  }

  // Whether a style change on `el` can change what applyToolbarKind decides: only a control's own inline display is read.
  const CONTROL_IDS = new Set([...TOOLBAR_CONTROLS, ...IMAGE_NAV_BUTTONS]);
  function isKindControl(el) {
    if (!el || !el.getAttribute) return false;
    return CONTROL_IDS.has(el.getAttribute("id")) || el.getAttribute("data-measure-tool") !== null;
  }

  // Shows again every control applyToolbarKind hid, so the page's own paint starts from its own state.
  function clearToolbarKind(doc) {
    applyToolbarKind(doc, null);
  }

  // The control each tool mode of ViewportController.viewerToolMode stands for; a mode not listed ("browse") is left alone.
  const TOOL_MODE_CONTROL = Object.freeze({
    scroll: "btn-tool-scroll",
    "mpr-rotate": "btn-tool-mpr-rotate",
    window: "btn-tool-window-group",
    zoom: "btn-tool-zoom-group",
    pan: "btn-tool-pan",
    crosshair: "btn-tool-crosshair-group",
  });

  // The tool mode to use in `kind` when `toolMode`'s control is hidden there: pan on a slide, the default tool of the
  // kind otherwise (rotate in MPR / 3D, scroll elsewhere). A mode the kind can use comes back unchanged.
  function toolFallback(kind, toolMode, options) {
    const mode = String(toolMode || "");
    const control = mode.startsWith("measure-") ? `measure:${mode.slice(8)}` : mode.startsWith("segment-") ? "btn-tool-segment-group" : TOOL_MODE_CONTROL[mode];
    if (kind === "slide" && mode === "segment-grow") return "segment-brush"; // a slide's colors are no values to go by
    if (kind !== "slide" && mode === "segment-shape") return toolFallback(kind, "segment-brush", options); // only a slide has shapes
    if (!control || controlAllowed(kind, control, options)) return toolMode;
    if (kind === "slide") return "pan";
    return kind === "mpr" || kind === "3d" ? "mpr-rotate" : "scroll";
  }

  return Object.freeze({
    KINDS, TOOLBAR_CONTROLS, IMAGE_NAV, IMAGE_NAV_BUTTONS, TOOLS_BY_KIND, PDF_TOOLS, DATA_DEPENDENT, NEVER_USABLE, SHORTCUT_CONTROL,
    viewportKindOf, kindOptionsOf, isKindControl, controlAllowed, shortcutAllowed, applyToolbarKind, clearToolbarKind, toolFallback,
  });
});
