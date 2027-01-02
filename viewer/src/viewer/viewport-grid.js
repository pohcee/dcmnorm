/**
 * ViewportGrid - manages the 1x1/1x2/1x3/1x4/2x2/2x3/2x4/3x2/3x3/3x4/4x4 layout of ViewportController panes,
 * coordinating them against the shared StudyStore/SeriesPanel:
 *  - creates/destroys ViewportControllers as the layout changes, preserving pane 0's
 *    content across a resize (it's never destroyed, only additional panes are added
 *    or removed)
 *  - auto-populates newly-created panes from the CURRENT study's own next series in
 *    order, continuing on from wherever pane 0 is currently showing (pane N gets
 *    seriesList[pane0.seriesIndex + N]) - never from another related study; cross-study
 *    population only happens via an explicit thumbnail click/drag onto a pane
 *  - tracks which pane is "active" (the click target for thumbnails; any pane is a
 *    drop target regardless of selection)
 *  - recomputes StudyStore visibility tiers across every pane + expanded accordion
 *    panel whenever any pane's selection changes, so cache/prefetch priority reflects
 *    everything currently on screen, not just a single "the" active study
 *  - drives panes on more than one container: the page's
 *    own grid ("main") plus one per secondary-screen surface window (addSurface), each with its
 *    own layout. Controllers stay in ONE flat list (main's first, then each surface's in the
 *    order they were added), each tagged with its surfaceId, so the active pane, the toolbar,
 *    keyboard shortcuts, thumbnail clicks/drops, pane linking and prefetch visibility work the
 *    same across windows. setLayout is still the main grid's layout (toolbar Layout menu).
 *  - maximizes one pane per surface: double-click a pane (or its right-click menu,
 *    src/viewer/viewport-context-menu.js) and it fills that surface's grid; the others are only
 *    hidden by CSS, so their series, W/L, zoom and WebGL contexts stay as they were.
 *  - coordinates the panes' display rules across every surface: one
 *    physical scale for all `size: "group"` panes (_refreshDisplay), the tissue-box cache they share, each screen's
 *    true-size calibration (setSurfaceCalibration), and back-to-back panes drawn without the gutter between them
 *    (paneJoins).
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

class ViewportGrid {
  static PANE_COUNT_BY_LAYOUT = { "1x1": 1, "1x2": 2, "1x3": 3, "1x4": 4, "2x2": 4, "2x4": 8, "3x3": 9, "4x4": 16, "2x3": 6, "3x2": 6, "3x4": 12 };
  static MAIN_SURFACE = "main";
  // When the line of a veiled pane comes (src/shell/viewer.css).
  static LINE_MS = 400;

  constructor({ container, template, studyStore, source, seriesPanel, onActiveControllerChanged }) {
    this.container = $(container);
    this.template = template;
    this.studyStore = studyStore;
    this.source = source;
    this.seriesPanel = seriesPanel;
    this.onActiveControllerChanged = onActiveControllerChanged || (() => {});

    this.layout = null;
    this.controllers = [];
    this.activeIndex = 0;
    // Pane containers by surface id, in list order: { id, container ($), layout, controllers, maximized }.
    // maximized is the pane filling that surface's grid, or null; each window has its own.
    // "main" is this page's own grid; others are added/removed by SurfaceManager.
    this.surfaces = new Map();
    this.surfaces.set(ViewportGrid.MAIN_SURFACE, { id: ViewportGrid.MAIN_SURFACE, container: this.container, layout: null, controllers: [], maximized: null });
    // StudyInstanceUID of the study this viewer was opened for; a pane showing any other study
    // (a prior) says so in its HUD (_updatePriorLabels). Set by viewer-main.js via setCurrentStudy.
    this.currentStudyUid = null;
    // (studyEntry) => why that study may not go on screen, as the reader is told, or "". The patient-safety check that
    // SurfaceManager installs when there is more than one window (every window shows the same patient). Without it the
    // main grid takes any study, and another window's panes none.
    this.studyGuard = null;
    // The panes show nothing yet (veil/unveil).
    this.veiled = false;
    // (studyEntry) => { text, title } to say beside the date of a prior, or null (HangingController).
    this.priorNote = null;
    this.relatedStudies = null; // HangingController: () -> { rows, settled }
    // Optional hook called after any pane/selection change (layout, active pane, series switch).
    this.onPanesChanged = null;
    // Something was drawn in a pane, or taken from it: (controller).
    this.onPanePainted = null;
    // The same for session.layout (layout-state.js), which also hears of every picture and message of a pane.
    this.onLayoutChanged = null;
    // The reader chose a layout for the main grid in the Layout menu; it is laid out by now.
    this.onLayoutChosen = null;
    // "studyUid|seriesIndex" of the active pane's series the last time _updateThumbnailHighlights
    // ran - lets it tell "the active pane's SERIES actually changed" (worth scrolling the series
    // panel to reveal) apart from "the active pane just stepped to a different frame/instance
    // within the same series" (every scroll tick would otherwise yank the panel's scroll
    // position). See _revealActiveSeriesIfChanged.
    this._lastRevealedSeriesKey = null;
    // Cross-pane linking - one grid-wide instance, not per-pane (see its own header
    // comment for why).
    this.paneLink = new DV.PaneLinkController(this);
    // Display rules: mm per CSS px by surface id (setSurfaceCalibration), the tissue boxes of group members
    // (`sop:frame` -> box | null, shared so the same image in two panes is measured once), and whether a
    // _refreshDisplay is already scheduled.
    this._surfaceCalibration = new Map();
    this._tissueBoxes = new Map();
    this._displayRefreshPending = false;

    // Document-level handlers (keyboard shortcuts, outside-click closing of the floating tool
    // panels), bound on this page's document here and on every other document panes are shown in
    // via attachDocument (a secondary-screen surface) - all go to the same handlers.
    this._attachedDocuments = new Set();
    this._documentEventNamespace = `.vgrid-${Math.random().toString(36).slice(2)}`;

    this._wireGlobalToolbar();
    this._wireKeyboardShortcuts();
    this._watchToolbarKind();
    this.attachDocument(document);
  }

  // Tools by viewport kind: the active pane's paintToolbar hides what its kind can't use (ViewportController
  // _applyToolbarKind), but the content-driven paint also runs on its own later (a frame drawn, cine, the save menu
  // learning what it can save) and may show such a control again. An inline style change on one of the controls the
  // table covers (ViewportKinds.isKindControl; a pane repaints its toolbar on every image, mostly other elements, which
  // are skipped) re-applies the active pane's kind. It settles at once: applyToolbarKind writes only a control whose
  // visibility must flip, so with nothing to change ToolbarOverflow and ToolbarMirror see no mutation.
  // Task 16: a paint that shows a control its kind hides (tile mode: cine, histogram) on every image costs a show,
  // this hide and a ToolbarOverflow relayout per image; have such a paint ask ViewportKinds.controlAllowed instead.
  _watchToolbarKind() {
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    const roots = ["patient-info-bar", "viewer-tool-settings"].map((id) => DV.byId(id)).filter(Boolean);
    if (!roots.length) return;
    this._kindObserver = new MutationObserver((records) => {
      if (typeof DV.ViewportKinds === "undefined" || !records.some((record) => DV.ViewportKinds.isKindControl(record.target))) return;
      const controller = this.activeController;
      if (controller && !this._destroyed && typeof controller._applyToolbarKind === "function") controller._applyToolbarKind();
    });
    roots.forEach((root) => this._kindObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ["style"] }));
  }

  // Binds the grid's document-level handlers on `doc` (idempotent). For a same-origin window
  // whose panes this grid drives, so a shortcut typed there acts on the active pane like here.
  attachDocument(doc) {
    if (!doc || this._attachedDocuments.has(doc)) return;
    this._attachedDocuments.add(doc);
    const ns = this._documentEventNamespace;
    $(doc)
      .on(`click${ns}`, this._onDocumentClick)
      .on(`keydown${ns}`, this._onReadingHotkeyKeyDown)
      .on(`keydown${ns}`, this._onShortcutKeyDown)
      // Its panes come on the screen, or leave it: a tab in the background, a minimized window.
      .on(`visibilitychange${ns}`, () => this.onPanesChanged && this.onPanesChanged());
  }

  // The documents that have panes or tools of the viewer: the page's, and those of the other screens' windows.
  get documents() {
    return [...this._attachedDocuments];
  }

  detachDocument(doc) {
    if (!doc || !this._attachedDocuments.has(doc)) return;
    this._attachedDocuments.delete(doc);
    $(doc).off(this._documentEventNamespace);
  }

  // The toolbar/tool-settings row above the grid is a single shared instance (not per-pane -
  // see src/shell/markup.js) that always acts on whichever pane is currently active. Wired once here;
  // ViewportController's own methods already no-op unless they're the active pane, so a simple
  // dispatch-to-activeController is safe even if clicked while a pane transition is in flight.
  _wireGlobalToolbar() {
    const dispatch = (fn) => {
      const controller = this.activeController;
      if (controller) fn(controller);
    };
    // What "turn this tool off" should fall back to - see ViewportController.getDefaultToolMode.
    const defaultToolMode = (c) => c.getDefaultToolMode();

    // Both now live as <a> items inside the merged Info dropdown (toolbar redesign, 2026-08)
    // rather than standalone buttons, so a click needs preventDefault() to stop the href="#" from
    // jumping the page.
    $("#btn-show-metadata").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => c.showSelectedInstanceMetadata());
    });
    $("#btn-tool-histogram").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => DV.hgpShowHistogram(c));
    });
    $("#btn-copy-instance-metadata").on("click", () => DV.copyInstanceMetadataJson());

    // Explicit per-level Series/Instance/Frame stepping - see #btn-nav-group in src/shell/markup.js
    // and ViewportController.navigateSeries/navigateInstance/navigateSelectedImageFrames for how
    // each differs from the others and from scroll's own cascading behavior.
    $("#btn-nav-series-prev").on("click", () => dispatch((c) => c.navigateSeries(-1)));
    $("#btn-nav-series-next").on("click", () => dispatch((c) => c.navigateSeries(1)));
    $("#btn-nav-instance-prev").on("click", () => dispatch((c) => c.navigateInstance(-1)));
    $("#btn-nav-instance-next").on("click", () => dispatch((c) => c.navigateInstance(1)));
    $("#btn-nav-frame-prev").on("click", () => dispatch((c) => c.navigateSelectedImageFrames(-1)));
    $("#btn-nav-frame-next").on("click", () => dispatch((c) => c.navigateSelectedImageFrames(1)));
    // A slide's study with 2+ slides: the previous / next slide and the pane's slide tray (ViewportController "Slide tray").
    $("#btn-nav-slide-prev").on("click", () => dispatch((c) => c.stepSlide(-1)));
    $("#btn-nav-slide-next").on("click", () => dispatch((c) => c.stepSlide(1)));
    $("#btn-slide-tray").on("click", () => dispatch((c) => c.toggleSlideTray()));

    $("#btn-tool-scroll").on("click", () => dispatch((c) => {
      if (!c.isScrollToolAvailable()) return;
      c.setViewerToolMode("scroll");
    }));
    $("#btn-tool-zoom").on("click", () => dispatch((c) => {
      if (!c.isImageSelectionActive() && !c.isPdfSelected()) return;
      c.setViewerToolMode(c.viewerToolMode === "zoom" ? defaultToolMode(c) : "zoom");
    }));
    $("#btn-tool-zoom-toggle").on("click", (event) => {
      event.stopPropagation();
      $("#link-tool-panel").hide();
      dispatch((c) => {
        if (!c.isImageSelectionActive() && !c.isPdfSelected()) return;
        if (c.viewerToolMode !== "zoom") c.setViewerToolMode("zoom");
        c.zoomPanelOpen = !c.zoomPanelOpen;
        c.updateToolSettingsVisibility();
      });
    });
    $("#btn-zoom-native-050").on("click", () => dispatch((c) => c.setZoomToNativeMultiple(0.5)));
    $("#btn-zoom-native-100").on("click", () => dispatch((c) => c.setZoomToNativeMultiple(1)));
    $("#btn-zoom-native-200").on("click", () => dispatch((c) => c.setZoomToNativeMultiple(2)));
    $("#btn-zoom-true-size").on("click", () => dispatch((c) => c.setTrueSize()));
    $("#btn-zoom-fit").on("click", () => dispatch((c) => c.isImageSelectionActive() && !c._isVolumeRendering() && c.fitToPane()));
    $("#viewer-zoom-pdf-row").on("click", "[data-pdf-zoom]", (event) => {
      const how = event.currentTarget.getAttribute("data-pdf-zoom");
      dispatch((c) => (how === "auto" ? c.resetView() : c.setPdfZoom(Number(how) || how))); // "auto" is Reset view: a turn goes too
    });
    $("#btn-zoom-reset").on("click", () => dispatch((c) => (c.isImageSelectionActive() || c.mprController.active) && c.resetView()));

    $("#btn-tool-pan").on("click", () => dispatch((c) => {
      if (!c.isImageSelectionActive() && !c.isPdfSelected()) return;
      c.setViewerToolMode("pan");
    }));

    // Measurements (src/viewer/measurements.js): the button toggles the last-used measuring tool, the chevron
    // opens the tool list + this image's measurements, like Zoom's and Window/Level's.
    $("#btn-tool-measure").on("click", () => dispatch((c) => {
      if (!c.isMeasureToolAvailable()) return;
      if (c.isMeasureToolMode()) c.setViewerToolMode(defaultToolMode(c));
      else c.toggleMeasureTool(c.measureOverlay.lastTool || "length");
    }));
    $("#btn-tool-measure-toggle").on("click", (event) => {
      event.stopPropagation();
      $("#link-tool-panel").hide();
      dispatch((c) => {
        if (!c.isMeasureToolAvailable()) return;
        if (!c.isMeasureToolMode()) c.toggleMeasureTool(c.measureOverlay.lastTool || "length");
        c.measurePanelOpen = !c.measurePanelOpen;
        c.updateToolSettingsVisibility();
      });
    });
    $("#measure-tool-panel").on("click", "[data-measure-tool]", (event) => {
      const type = event.currentTarget.getAttribute("data-measure-tool");
      dispatch((c) => {
        if (!c.isMeasureToolAvailable()) return;
        // From the panel a tool is always chosen (not toggled off), and the panel stays open.
        if (c.viewerToolMode !== `measure-${type}`) c.toggleMeasureTool(type);
        c.measurePanelOpen = true;
        c.updateToolSettingsVisibility();
      });
    });
    $("#measure-tool-panel").on("click", "[data-measure-id]", (event) => {
      const id = event.currentTarget.getAttribute("data-measure-id");
      dispatch((c) => c.measureOverlay && c.measureOverlay.select(c.measureOverlay.selectedId === id ? null : id));
    });
    $("#measure-tool-panel").on("click", "[data-measure-delete]", (event) => {
      const id = event.currentTarget.getAttribute("data-measure-delete");
      dispatch((c) => c.measureOverlay && c.measureOverlay.deleteById(id));
    });
    // Marks on all frames of a clip: those drawn from now on, and one of the list.
    $("#measure-tool-panel").on("click", "[data-measure-all-frames]", () => dispatch((c) => c.measureOverlay && c.measureOverlay.setAllFrames(!c.measureOverlay.allFrames)));
    $("#measure-tool-panel").on("click", "[data-measure-frames]", (event) => {
      const id = event.currentTarget.getAttribute("data-measure-frames");
      dispatch((c) => c.measureOverlay && c.measureOverlay.toggleAllFrames(id));
    });
    // The count section (slides): a class button makes it the pane's, Rename... names it, Clear deletes its points.
    $("#measure-tool-panel").on("click", "[data-count-class]", (event) => {
      const cls = Number(event.currentTarget.getAttribute("data-count-class"));
      dispatch((c) => {
        if (!c.measureOverlay) return;
        c.measureOverlay.setCountClass(cls);
        if (c.viewerToolMode !== "measure-count" && c.isMeasureToolAvailable()) c.toggleMeasureTool("count");
      });
    });
    $("#measure-tool-panel").on("click", "[data-count-rename]", () => dispatch((c) => c.measureOverlay && c.measureOverlay.promptRenameCountClass()));
    $("#measure-tool-panel").on("click", "[data-count-clear]", () => dispatch((c) => c.measureOverlay && c.measureOverlay.clearCount(c.measureOverlay.countClass)));
    // Drawing segments: the button, its chevron and the panel (src/viewer/segmentation-tools.js).
    if (DV.segmentTools) DV.segmentTools.wire(dispatch);
    $("#measure-delete-all").on("click", () => dispatch((c) => c.measureOverlay && c.measureOverlay.deleteAllVisible()));

    $("#btn-transform-rotate-cw").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => (c.isImageSelectionActive() || c.isPdfSelected()) && c.rotateViewerImage(90));
    });
    $("#btn-transform-rotate-ccw").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => (c.isImageSelectionActive() || c.isPdfSelected()) && c.rotateViewerImage(-90));
    });
    $("#btn-transform-rotate-180").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => (c.isImageSelectionActive() || c.isPdfSelected()) && c.rotateViewerImage(180));
    });
    $("#btn-transform-flip-h").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => c.isImageSelectionActive() && c.flipViewerImageHorizontal());
    });
    $("#btn-transform-flip-v").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => c.isImageSelectionActive() && c.flipViewerImageVertical());
    });
    $("#btn-transform-reset").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => (c.isImageSelectionActive() || c.isPdfSelected()) && c.resetViewerTransform());
    });

    // MPR follows the exact same toggle-button + settings-chevron convention as Window/Level and
    // Zoom (#btn-tool-window/#btn-tool-window-toggle above): the main button turns MPR on/off on
    // the active viewport (clicking it again while active is how the user exits), the chevron
    // independently opens/closes the settings panel (view/thickness/projection).
    $("#btn-tool-mpr").on("click", () => dispatch((c) => {
      if (c.mprController.active) c.exitMpr();
      else if (c.isMprAvailable()) c.activateMpr("axial");
    }));
    $("#btn-tool-mpr-toggle").on("click", (event) => {
      event.stopPropagation();
      $("#link-tool-panel").hide();
      dispatch((c) => {
        if (!c.mprController.active && c.isMprAvailable()) c.activateMpr("axial");
        c.mprPanelOpen = !c.mprPanelOpen;
        c.updateToolSettingsVisibility();
      });
    });
    $("#btn-tool-mpr-rotate").on("click", () => dispatch((c) => {
      if (!c.mprController.active) return;
      c.setViewerToolMode("mpr-rotate");
    }));

    // The MPR / 3D panel's settings call the pane's MPR / 3D methods, as its menu and its HUD image line do (
    // ViewportController "MPR / 3D settings"). A view button switches the pane to that view, from the stack too; 3D
    // is one of them (V and the menus too).
    $("#btn-mpr-axial, #btn-mpr-coronal, #btn-mpr-sagittal, #btn-mpr-3d").on("click", (event) => {
      event.preventDefault();
      const view = event.currentTarget.getAttribute("data-mpr-view");
      dispatch((c) => Promise.resolve(c.setMprView(view)).catch((error) => console.warn("[viewer] MPR view", error)));
    });
    $("#btn-mpr-reset-plane").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => c.resetMprPlane());
    });
    $("#vr-preset-select").on("change", (event) => dispatch((c) => c.setVolumePreset(event.currentTarget.value)));
    $("#vr-shading-toggle").on("change", (event) => dispatch((c) => c.setVolumeShading(event.currentTarget.checked)));
    $("#btn-vr-reset-camera").on("click", (event) => {
      event.preventDefault();
      dispatch((c) => c._isVolumeRendering() && c.resetView());
    });
    // Standard views, crop box, MPR clip plane: src/viewer/volume-panel.js.
    if (typeof DV.wireVolumePanel === "function") DV.wireVolumePanel(dispatch);

    $("#mpr-thickness-range").on("input", (event) => dispatch((c) => c.setMprSlabThickness(Number(event.currentTarget.value))));
    $("#mpr-projection-select").on("change", (event) => dispatch((c) => c.setMprSlabProjection(event.currentTarget.value)));

    // Crosshair follows the same toggle-button convention as Scroll/Zoom/Pan/Window -
    // clicking it again (or any other tool button) leaves crosshair mode via setViewerToolMode.
    $("#btn-tool-crosshair").on("click", () => dispatch((c) => {
      if (!c.isCrosshairToolAvailable()) return;
      c.setViewerToolMode(c.viewerToolMode === "crosshair" ? c.getDefaultToolMode() : "crosshair");
    }));

    // Link: a single grid-wide toggle (not per-pane - see PaneLinkController's own
    // doc), following the exact toggle+chevron convention as MPR/Zoom/Window above. The chevron
    // panel's four checkboxes are independent of the on/off toggle itself.
    $("#btn-tool-link").on("click", () => this.setLinkEnabled(!this.paneLink.enabled));
    // Link groups: every pane together, or one group per plane. Either turns Link on.
    $("#btn-link-groups-all").on("click", () => this.linkPanesBy("all"));
    $("#btn-link-groups-plane").on("click", () => this.linkPanesBy("plane"));
    // The active pane's own group (also its HUD chip, its menu and L).
    $("#link-pane-groups").on("click", "[data-link-pane-group]", (event) => {
      const value = event.currentTarget.getAttribute("data-link-pane-group");
      if (this.activeController) this.setPaneLinkGroup(this.activeController, value === "none" ? null : value);
    });
    $("#btn-tool-link-toggle").on("click", (event) => {
      event.stopPropagation();
      // Both this and #viewer-tool-settings are independently-floating popovers now (toolbar
      // redesign, 2026-08) - close the other one so they can't end up overlapping on screen.
      this.controllers.forEach((c) => {
        if (!c.zoomPanelOpen && !c.windowLevelPanelOpen && !c.mprPanelOpen) return;
        c.zoomPanelOpen = false;
        c.windowLevelPanelOpen = false;
        c.mprPanelOpen = false;
        c.updateToolSettingsVisibility();
      });
      $("#link-tool-panel").toggle();
      this.paintLinkPanel();
    });
    $("#link-crosshair-checkbox").on("change", (event) => {
      this.paneLink.setAspect("linkCrosshair", event.currentTarget.checked);
    });
    $("#link-scroll-checkbox").on("change", (event) => {
      this.paneLink.setAspect("linkScroll", event.currentTarget.checked);
    });
    $("#link-windowlevel-checkbox").on("change", (event) => {
      this.paneLink.setAspect("linkWindowLevel", event.currentTarget.checked);
    });
    $("#link-zoompan-checkbox").on("change", (event) => {
      this.paneLink.setAspect("linkZoomPan", event.currentTarget.checked);
    });
    $("#link-lines-checkbox").on("change", (event) => {
      this.paneLink.setLinesFromEveryPane(event.currentTarget.checked);
    });
    // Raw scanner coordinates across studies instead of the registration: an explicit, grid-wide choice.
    $("#link-scanner-checkbox").on("change", (event) => {
      if (this.paneLink.registration) this.paneLink.registration.setScannerCoordinates(event.currentTarget.checked);
    });

    $("#viewer-invert-toggle").on("change", () => dispatch((c) => {
      if (!c.isImageSelectionActive()) return;
      c.toggleViewerImageInvert();
    }));

    $("#btn-tool-window").on("click", () => dispatch((c) => {
      if (!c.isWindowLevelToolAvailable()) return;
      c.setViewerToolMode(c.viewerToolMode === "window" ? defaultToolMode(c) : "window");
    }));
    $("#btn-tool-window-toggle").on("click", (event) => {
      event.stopPropagation();
      $("#link-tool-panel").hide();
      dispatch((c) => {
        if (!c.isWindowLevelToolAvailable()) return;
        if (c.viewerToolMode !== "window") c.setViewerToolMode("window");
        c.windowLevelPanelOpen = !c.windowLevelPanelOpen;
        c.updateToolSettingsVisibility();
      });
    });

    // Reset View is no longer part of the shared toolbar - it's a per-pane icon in each
    // viewport's HUD (top-right corner), wired directly on each ViewportController (see
    // resetView()/the .btn-reset-view click handler in viewport-controller.js's _wireEvents),
    // since it acts on a specific viewport rather than "whichever pane is active".

    $("#btn-save-image").on("click", () => dispatch((c) => c.downloadCurrentImage()));
    $("#btn-save-image-dicom").on("click", () => dispatch((c) => DVStudySave.saveImage(c)));
    $("#btn-save-movie").on("click", () => dispatch((c) => c.downloadCurrentMovie()));
    $("#btn-multiframe-play").on("click", () => dispatch((c) => {
      if (!c.isImageSelectionActive()) return;
      c.toggleMultiframePlayback();
    }));
    $("#multiframe-fps").on("input", (event) => dispatch((c) => {
      // The field is left as typed until it is done ("change"): "0" may become "0.5".
      const numeric = Number(event.currentTarget.value);
      if (!(numeric > 0)) return;
      c.playbackFps = Math.max(0.1, Math.min(120, numeric));
      if (c.playbackTimer) c.startMultiframePlayback();
    }));
    $("#multiframe-fps").on("change", (event) => dispatch((c) => {
      event.currentTarget.value = c._playbackFpsText();
    }));

    $("#viewer-zoom-range").on("input", (event) => dispatch((c) => {
      if (c.slideViewport && c.slideViewport.active) return;
      if (c.isPdfSelected()) return void c.setPdfZoom(Number(event.currentTarget.value) / 100 || 1);
      const nativeInfo = c.getNativeZoomInfo();
      const minPercent = c.zoomToNativePercent(c.zoomBounds.min, nativeInfo);
      const maxPercent = c.zoomToNativePercent(c.zoomBounds.max, nativeInfo);
      const percent = Math.max(minPercent, Math.min(maxPercent, Number(event.currentTarget.value) || 100));
      c.noteReaderView();
      c.viewerImageState.zoom = c.nativePercentToZoom(percent, nativeInfo);
      c.applyViewerImageState();
      c._notifyLinkInteraction("zoompan");
    }));
    $("#viewer-window-range").on("input", (event) => dispatch((c) => {
      if (c.currentWindowCenter == null || c.currentWindowWidth == null) return;
      const bounds = c.getWindowLevelBounds();
      const newWindowWidth = Math.max(1, Math.min(bounds.widthMax, Number(event.currentTarget.value) || 400));
      c.updateWindowLevel(c.currentWindowCenter, newWindowWidth);
    }));
    $("#viewer-level-range").on("input", (event) => dispatch((c) => {
      if (c.currentWindowCenter == null || c.currentWindowWidth == null) return;
      const bounds = c.getWindowLevelBounds();
      const newWindowCenter = Math.max(bounds.centerMin, Math.min(bounds.centerMax, Number(event.currentTarget.value) || 0));
      c.updateWindowLevel(newWindowCenter, c.currentWindowWidth);
    }));

    $("#layout-select-menu a").on("click", (event) => {
      event.preventDefault();
      this.setLayout($(event.currentTarget).attr("data-layout"));
      if (this.onLayoutChosen) this.onLayoutChosen();
    });

    // #viewer-tool-settings and #link-tool-panel float over the viewport/card row now (toolbar
    // redesign, 2026-08) instead of pushing it - as with Bootstrap's own dropdowns elsewhere on
    // this same toolbar (Transform/Overlay/Layout), a floating panel should close on an outside
    // click rather than sit open indefinitely covering the image. The toggle buttons themselves
    // call stopPropagation() on click, so this never fires for the click that just opened one.
    this._onDocumentClick = (event) => {
      // A pane menu item ("Crop box..." opens the MPR / 3D panel) is gone by the time its click gets here.
      if (event.target && event.target.nodeType === 1 && (!event.target.isConnected || event.target.closest(".vp-ctx-menu"))) return;
      const $target = $(event.target);
      if (!$target.closest("#viewer-tool-settings, #btn-tool-zoom-toggle, #btn-tool-window-toggle, #btn-tool-mpr-toggle, #btn-tool-measure-toggle, #btn-tool-segment-toggle").length) {
        // Drawing on an image keeps the measurement panel open (its list follows what is drawn).
        const keepMeasure = !!$target.closest(".viewport-area").length;
        this.controllers.forEach((c) => {
          const closeMeasure = c.measurePanelOpen && !keepMeasure;
          const closeSegment = c.segmentPanelOpen && !keepMeasure && !$target.closest("#sidebar-pane-segments").length;
          if (!c.zoomPanelOpen && !c.windowLevelPanelOpen && !c.mprPanelOpen && !closeMeasure && !closeSegment) return;
          c.zoomPanelOpen = false;
          c.windowLevelPanelOpen = false;
          c.mprPanelOpen = false;
          if (closeMeasure) c.measurePanelOpen = false;
          if (closeSegment) c.segmentPanelOpen = false;
          c.updateToolSettingsVisibility();
        });
      }
      if (!$target.closest("#link-tool-panel, #btn-tool-link-toggle").length) {
        $("#link-tool-panel").hide();
      }
    };
  }

  // Link on/off - the toolbar's Link button, and whatever turns Link on for the reader (a link group chosen from a
  // pane's HUD). The hanging protocol goes through the button's click.
  setLinkEnabled(on) {
    this.paneLink.setEnabled(!!on);
    $("#btn-tool-link").toggleClass("active", this.paneLink.enabled);
    this._afterLinkMembershipChanged();
  }

  // What linked panes share, and the Link panel's boxes for it. aspects: { linkCrosshair, linkScroll, linkWindowLevel,
  // linkZoomPan, linesFromEveryPane }; one that is no boolean stays as it is.
  setLinkAspects(aspects) {
    const boxes = { linkCrosshair: "crosshair", linkScroll: "scroll", linkWindowLevel: "windowlevel", linkZoomPan: "zoompan", linesFromEveryPane: "lines" };
    for (const [name, box] of Object.entries(boxes)) {
      const on = aspects[name];
      if (typeof on !== "boolean") continue;
      if (name === "linesFromEveryPane") this.paneLink.setLinesFromEveryPane(on);
      else this.paneLink.setAspect(name, on);
      $(`#link-${box}-checkbox`).prop("checked", on);
    }
  }

  // Crosshair stops being actionable the moment a pane leaves the link (Link off, or its group set to "not linked";
  // see ViewportController._updateCrosshairToolButton) - a pane still sitting in that tool mode falls back to its own
  // default rather than being left selected but disabled.
  _afterLinkMembershipChanged() {
    this.controllers.forEach((c) => {
      if (c.viewerToolMode === "crosshair" && !this.paneLink.isPaneLinked(c)) c.setViewerToolMode(c.getDefaultToolMode());
    });
    if (this.activeController) this.activeController.paintToolbar();
    this.paintLinkPanel();
  }

  // The Link panel's "Active pane" group buttons: the active pane's group lit while Link is on.
  paintLinkPanel() {
    const $row = $("#link-pane-groups");
    if (!$row.length) return;
    const c = this.activeController;
    const group = c && this.paneLink.enabled ? this.paneLink.groupOf(c) : undefined;
    const many = this.controllers.length > 1;
    $row.find("[data-link-pane-group]").each((_, button) => {
      const value = button.getAttribute("data-link-pane-group");
      const on = group !== undefined && (value === "none" ? group == null : group === value);
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
      button.disabled = !many;
    });
  }

  // A pane's link group: "A" | "B" | "C" | null (not linked), or "next" to cycle (L). Choosing a group turns
  // Link on (choosing "not linked" does not). -> the pane's group.
  setPaneLinkGroup(controller, group) {
    if (!controller) return null;
    // L with one pane: nothing to link with.
    if (group === "next" && this.controllers.length < 2) {
      if (typeof DV.setStatusText === "function") DV.setStatusText(t("Link groups need more than one pane"));
      return this.paneLink.groupOf(controller);
    }
    const next = group === "next" ? (this.paneLink.enabled ? this.paneLink.cyclePaneGroup(controller) : this.paneLink.groupOf(controller))
      : (this.paneLink.setPaneGroup(controller, group), this.paneLink.groupOf(controller));
    if (next != null && !this.paneLink.enabled) this.setLinkEnabled(true);
    else this._afterLinkMembershipChanged();
    const where = this.controllers.length > 1 ? t("Pane {index}", { index: this.controllers.indexOf(controller) + 1 }) : t("This pane");
    if (typeof DV.setStatusText === "function") {
      DV.setStatusText(next ? t("{pane}: link group {group}", { pane: where, group: next }) : t("{pane}: not linked", { pane: where }));
    }
    return next;
  }

  // "all": every pane in one link group; "plane": one group per plane (PaneLinkController.groupByPlane). Turns Link on.
  linkPanesBy(how) {
    if (how === "plane") {
      const planes = this.paneLink.groupByPlane();
      const names = Object.keys(planes).map((plane) => `${plane} ${planes[plane]}`);
      if (typeof DV.setStatusText === "function") DV.setStatusText(names.length ? t("Linked by plane: {groups}", { groups: names.join(", ") }) : t("Linked by plane: no pane shows a plane, all in A"));
    } else {
      this.paneLink.linkAllPanes();
      if (typeof DV.setStatusText === "function") DV.setStatusText(t("Every pane linked (group A)"));
    }
    if (!this.paneLink.enabled) this.setLinkEnabled(true);
    else this._afterLinkMembershipChanged();
  }

  // Keyboard shortcuts - always act on whichever pane is currently active, exactly
  // like the toolbar buttons above. Stack scroll (Page Up/Down, arrow up/down) and Window/Level
  // presets (number keys) call the ViewportController methods directly; the single-letter
  // tool-switch keys instead trigger a click on the already-wired toolbar button so they share
  // its exact availability guard/dispatch/repaint logic rather than duplicating it here.
  //
  // Ignored while focus is in a form control (so typing in the FPS input, a range slider, or a
  // dropdown isn't hijacked) and while any modifier key is held (so OS/browser shortcuts like
  // Ctrl+W or Cmd+R keep working).
  _wireKeyboardShortcuts() {
    const dispatch = (fn) => {
      const controller = this.activeController;
      if (controller) fn(controller);
    };

    const TOOL_HOTKEYS = {
      s: "#btn-tool-scroll",
      w: "#btn-tool-window",
      z: "#btn-tool-zoom",
      p: "#btn-tool-pan",
      c: "#btn-tool-crosshair",
    };

    // Save Movie's dialog is modal, in every window of the viewer.
    const movieDialogOpen = () => typeof DVMovieSave !== "undefined" && DVMovieSave.isOpen();

    // A host's report editor hotkeys (its global ViewerReporting): not while typing in a field.
    this._onReadingHotkeyKeyDown = (event) => {
      const target = DV.eventElement(event);
      if (!target || DV.isField(target) || event.defaultPrevented || movieDialogOpen()) return;
      if (typeof ViewerReporting !== "undefined" && ViewerReporting.handleHotkey) ViewerReporting.handleHotkey(event);
    };

    this._onShortcutKeyDown = (pressed) => {
      const modified = pressed.ctrlKey || pressed.metaKey || pressed.altKey;
      if ((modified && !DV.viewerConfig) || movieDialogOpen()) return;
      const target = DV.eventElement(pressed);
      if (!target || DV.isField(target)) return;
      // Adjusting or previewing a registration: Enter/Esc and the arrow keys are its own first, whatever kind the active
      // pane is (the adjustment acts on its own pane, not the active one).
      if (!modified && this.paneLink.registration && this.paneLink.registration.handleKey(pressed)) {
        pressed.preventDefault();
        return;
      }
      // An extension's: none of the viewer's, which its registration was refused (src/extensions/registry.js).
      if (DV.viewerExtensions && DV.viewerExtensions.key(pressed)) return;
      // Enter closes a polygon being drawn (no command's key: it only means something while one is).
      if (!modified && pressed.key === "Enter") {
        const segmentTool = this.activeController && this.activeController.segmentTool;
        if (segmentTool && segmentTool.finishPolygon()) return void pressed.preventDefault();
        const overlay = this.activeController && this.activeController.measureOverlay;
        if (overlay && typeof overlay.finishPolygon === "function" && overlay.finishPolygon()) pressed.preventDefault();
        return;
      }
      // From here on the keys are the commands' own: what the host's config gave a command stands for it.
      const event = DV.viewerConfig ? DV.viewerConfig.command(pressed) : pressed;
      if (event) this._runKey(event);
      else if (DV.reading && DV.reading.isRunning() && DV.reading.command(DV.viewerConfig.readingCommand(pressed))) pressed.preventDefault();
    };

    // A command, named by the key it has by default, in the active pane. It says that it did something by event.preventDefault().
    this._runKey = (event) => {
      if (DV.reading && DV.reading.command(event.key)) return void event.preventDefault();
      // Tools by viewport kind (viewport-kinds.js): a key that stands for a control the active pane's kind can't use
      // does nothing there, before any tool, measuring, key image or navigation dispatch below.
      if (typeof DV.ViewportKinds !== "undefined") {
        const active = this.activeController;
        // Shift+Up/Down (series navigation) is named apart from the plain arrows (frame / instance navigation).
        const key = event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown") ? `shift+${event.key}` : event.key;
        if (!DV.ViewportKinds.shortcutAllowed(DV.ViewportKinds.viewportKindOf(active), key, DV.ViewportKinds.kindOptionsOf(active))) return;
      }

      // Shift+Up/Down changes SERIES (checked before the plain Up/Down handling below, since
      // event.key for an arrow key is the same whether or not Shift is held) - a deliberate,
      // explicit action distinct from stepImageSelection's frame/referenced-image/instance
      // cascade, so it never fires as a side effect of scrolling through a series' own content.
      if (event.shiftKey && event.key === "ArrowUp") {
        dispatch((c) => c.navigateSeries(-1));
        event.preventDefault();
        return;
      }
      if (event.shiftKey && event.key === "ArrowDown") {
        dispatch((c) => c.navigateSeries(1));
        event.preventDefault();
        return;
      }

      // Tile mode: Page Up / Page Down move a page of tiles (the arrows still move a row).
      if ((event.key === "PageUp" || event.key === "PageDown") && this.activeController && this.activeController.tileMode && this.activeController.tileMode.active) {
        dispatch((c) => c.stepTilePage(event.key === "PageDown" ? 1 : -1));
        event.preventDefault();
        return;
      }
      // A PDF: Up and Down scroll its page, as in any document; Page Up and Page Down go through its pages.
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") && this.activeController && this.activeController.isPdfSelected()) {
        dispatch((c) => c.scrollPdf(event.key === "ArrowDown" ? 1 : -1));
        event.preventDefault();
        return;
      }
      if (event.key === "PageUp" || event.key === "ArrowUp") {
        dispatch((c) => c.stepImageSelection(-1));
        event.preventDefault();
        return;
      }
      if (event.key === "PageDown" || event.key === "ArrowDown") {
        dispatch((c) => c.stepImageSelection(1));
        event.preventDefault();
        return;
      }

      // Left/Right jump directly to the previous/next Instance, skipping the rest of the
      // current one's frames/referenced-images - see ViewportController.navigateInstance's own
      // doc for how this differs from (and complements) Up/Down's continuous scroll.
      if (event.key === "ArrowLeft") {
        dispatch((c) => c.navigateInstance(-1));
        event.preventDefault();
        return;
      }
      if (event.key === "ArrowRight") {
        dispatch((c) => c.navigateInstance(1));
        event.preventDefault();
        return;
      }

      // Home/End: the series' first/last image (also in the HUD image menu).
      if (event.key === "Home" || event.key === "End") {
        dispatch((c) => c.goToImageEdge(event.key === "Home" ? "first" : "last"));
        event.preventDefault();
        return;
      }

      // , and .: the previous / next slide of the study's slide tray (a pane showing a slide of a study with 2+).
      if ((event.key === "," || event.key === ".") && !event.shiftKey) {
        dispatch((c) => c.stepSlide(event.key === "." ? 1 : -1));
        event.preventDefault();
        return;
      }

      // L: the active pane's link group, A -> B -> C -> not linked; with Link off it turns Link on first.
      if (event.key.toLowerCase() === "l" && !event.shiftKey) {
        dispatch((c) => this.setPaneLinkGroup(c, "next"));
        event.preventDefault();
        return;
      }

      if (event.key.toLowerCase() === "a") {
        dispatch((c) => c.selectWindowLevelPreset(DV.VC_WINDOW_LEVEL_AUTO_INDEX));
        event.preventDefault();
        return;
      }
      if (event.key >= "0" && event.key <= "9") {
        // "0" is the "Default" entry (index -1), "1"-"9" are windowLevelPresets[0..8] - see the
        // matching (n) hint added to each dropdown item in updateWindowLevelPresetToolbar().
        const presetIndex = event.key === "0" ? DV.VC_WINDOW_LEVEL_DEFAULT_INDEX : Number(event.key) - 1;
        dispatch((c) => c.selectWindowLevelPreset(presetIndex));
        event.preventDefault();
        return;
      }

      // K: mark/unmark the active pane's image as a key image (src/viewer/key-images.js; only with study.key_images).
      // In tile mode K marks the tile under the pointer, else the first tile.
      if (event.key.toLowerCase() === "k" && typeof DV.KeyImages !== "undefined" && DV.KeyImages.isActive()) {
        return void (DV.KeyImages.toggleActive({ cell: ViewportGrid.tileUnderPointer(this.activeController) }), event.preventDefault());
      }
      // Measurements: Delete/Backspace removes the selected one, Esc cancels drawing or deselects, and
      // M G O E X F U Q T D pick a measuring tool (again: back to the default tool). Not A (auto W/L), R (report),
      // K (key image), S/W/Z/P/C (tools).
      if (event.key === "Delete" || event.key === "Backspace" || event.key === "Escape") {
        const c = this.activeController;
        const drawn = c && c.segmentTool && (event.key === "Escape" ? c.segmentTool.cancel() : c.segmentTool.dropCorner());
        if (drawn) return void event.preventDefault();
        const overlay = c && c.measureOverlay;
        const done = overlay && (event.key === "Escape" ? overlay.cancel() : overlay.deleteSelected());
        if (done) event.preventDefault();
        return;
      }
      // Shift+D: the next count class of the active slide pane (new count points get it).
      if (event.shiftKey && event.key.toLowerCase() === "d") {
        const overlay = this.activeController && this.activeController.measureOverlay;
        if (overlay && overlay.countState()) {
          overlay.nextCountClass();
          event.preventDefault();
        }
        return;
      }
      const measureTool = typeof DVMeasurements !== "undefined" && !event.shiftKey ? DVMeasurements.TOOL_KEYS[event.key.toLowerCase()] : null;
      if (measureTool) {
        dispatch((c) => c.toggleMeasureTool(measureTool));
        event.preventDefault();
        return;
      }

      // B, R, Ctrl+Z, Ctrl+Shift+Z: drawing segments.
      if (DV.segmentTools && DV.segmentTools.key(this.activeController, event.shiftKey ? `Shift+${event.key}` : event.key)) {
        event.preventDefault();
        return;
      }

      // H: hide / show the active pane's fused overlay; [ ]: its opacity -/+ 10% (fusion.js). Only with an
      // overlay on the pane; otherwise the keys do nothing.
      if (typeof DV.PaneFusion !== "undefined" && this.activeController && DV.PaneFusion.handleKey(this.activeController, event)) {
        event.preventDefault();
        return;
      }

      // The same keys for a parametric map on the pane.
      const { segmentationLayer } = this.activeController || {};
      if (segmentationLayer && segmentationLayer.maps && segmentationLayer.maps.key(event)) {
        event.preventDefault();
        return;
      }

      // V: 3D on / off for the active pane (no toolbar button of its own, it is a view of MPR / 3D).
      if (event.key.toLowerCase() === "v" && !event.shiftKey) {
        dispatch((c) => { c.toggleVolumeRendering().catch((error) => console.warn("[viewer] 3D", error)); });
        event.preventDefault();
        return;
      }

      const hotkeyTarget = TOOL_HOTKEYS[event.key.toLowerCase()];
      if (hotkeyTarget && !$(hotkeyTarget).is(":disabled, .disabled")) {
        // The toolbar lives on this (the owner) page, also for a key typed in another window.
        $(hotkeyTarget).trigger("click");
        event.preventDefault();
      }
    };
  }

  // A command by its name (src/config/schema.js COMMANDS), as its key does it. -> whether it did something: not one that is switched
  // off, and not one that the active pane's kind has no use for.
  runCommand(id) {
    if (!DV.viewerConfig || (typeof DVMovieSave !== "undefined" && DVMovieSave.isOpen())) return false;
    let done = false;
    const event = DV.viewerConfig.eventOf(id, () => { done = true; });
    if (event) this._runKey(event);
    return done;
  }

  get activeController() {
    return this.controllers[this.activeIndex] || null;
  }

  // The main (this page's) grid layout - the toolbar's Layout menu. { autoFill: false } is for a hanging protocol
  //, which assigns the new panes itself: they start empty instead of loading series it would then replace.
  setLayout(layout, { autoFill = true, drop = [] } = {}) {
    if (!ViewportGrid.PANE_COUNT_BY_LAYOUT[layout]) return;
    this.layout = layout;
    this.setSurfaceLayout(ViewportGrid.MAIN_SURFACE, layout, { autoFill, drop });
  }

  // Adds a pane container in another window with its own layout. Its panes start empty -
  // the caller (SurfaceManager) decides what they show. Replaces a surface already using `id`.
  addSurface(id, containerEl, layout) {
    if (!id || id === ViewportGrid.MAIN_SURFACE) return;
    if (this.surfaces.has(id)) this.removeSurface(id);
    this.surfaces.set(id, { id, container: $(containerEl), layout: null, controllers: [], maximized: null });
    if (this.veiled) $(containerEl).addClass("dv-veiled");
    this.setSurfaceLayout(id, layout || "1x1");
  }

  // An open's panes show their background only, in every window, until they show their first images together
  // (DV.RevealGate, load-events.js): what a pane says and draws is there, hidden, and comes in one frame.
  veil() {
    this.veiled = true;
    this._veiledAt = performance.now();
    // The chrome says nothing of how far the study has come while its panes say nothing either (src/shell/viewer.css).
    this.dvRoot = DV.root || null;
    if (this.dvRoot) this.dvRoot.classList.add("dv-opening");
    for (const surface of this.surfaces.values()) surface.container.removeClass("dv-lingering").addClass("dv-veiled");
  }

  unveil() {
    if (!this.veiled) return;
    this.veiled = false;
    const linger = ViewportGrid._lingers(this._veiledAt);
    for (const surface of this.surfaces.values()) {
      surface.container.removeClass("dv-veiled");
      if (linger) surface.container.addClass("dv-lingering");
    }
    if (linger) {
      clearTimeout(this._lingering);
      this._lingering = setTimeout(() => {
        for (const surface of this.surfaces.values()) surface.container.removeClass("dv-lingering");
      }, ViewportGrid.LINE_MS);
    }
    this.uncover();
    if (this.onPanePainted) this.onPanePainted(null); // what is on the screen now: the panes as they are
  }

  // The whole viewer is its dark background until uncover(); dialogs are above it. Not when its bars were seen already in
  // this opening (src/index.js).
  cover() {
    if (!this.dvRoot || this.dvRoot.classList.contains("dv-uncovered")) return;
    this.covered = true;
    this.dvRoot.classList.add("dv-covered");
  }

  uncover() {
    this.covered = false;
    if (this.dvRoot) this.dvRoot.classList.remove("dv-covered");
  }

  // From now on the chrome says how far the study has come, if there is something to say.
  sayArrival() {
    if (this.dvRoot) this.dvRoot.classList.remove("dv-opening");
  }

  // The panes' line (src/shell/viewer.css) comes at LINE_MS: one that is there stays LINE_MS at least, fading out. Whether
  // a veil that began at `since` is to linger, ending now.
  static _lingers(since) {
    const lined = performance.now() - since - ViewportGrid.LINE_MS;
    return lined > 100 && lined < ViewportGrid.LINE_MS;
  }

  // One pane that still waits once the grid is unveiled (DV.RevealGate): black, with its line, until `on` is false. Its
  // veil goes on where the grid's left off: the line goes on as it was.
  veilPane(controller, on) {
    if (!controller || controller.destroyed || !!controller.isVeiled === !!on) return;
    const $pane = controller.$root;
    if (on) {
      controller.isVeiled = true;
      controller._veiledAt = this.veiled ? this._veiledAt : performance.now();
      $pane.removeClass("dv-lingering").addClass("dv-veiled");
      return;
    }
    controller.isVeiled = false;
    $pane.removeClass("dv-veiled");
    if (ViewportGrid._lingers(controller._veiledAt)) {
      $pane.addClass("dv-lingering");
      setTimeout(() => $pane.removeClass("dv-lingering"), ViewportGrid.LINE_MS);
    }
    if (this.onPanePainted) this.onPanePainted(controller); // it shows what it has now
  }

  // Every pane's own veil goes (the open is over).
  unveilPanes() {
    for (const controller of this.controllers) if (controller.isVeiled) this.veilPane(controller, false);
  }

  // Destroys a surface's panes (releasing their WebGL contexts) and forgets it. The active pane
  // falls back to main pane 0 when it was one of them.
  removeSurface(id) {
    const surface = this.surfaces.get(id);
    if (!surface || id === ViewportGrid.MAIN_SURFACE) return;
    this._setMaximized(surface, null);
    surface.controllers.forEach((controller) => this._destroyController(controller));
    surface.controllers = [];
    if (surface.layout) surface.container.removeClass(`viewport-grid-${surface.layout}`);
    this.surfaces.delete(id);
    this._rebuildControllerList();
    this._afterPanesChanged();
  }

  surfaceControllers(id) {
    const surface = this.surfaces.get(id);
    return surface ? surface.controllers.slice() : [];
  }

  // ---- Maximize a pane ----

  // The pane filling surface `surfaceId`'s grid (main by default), or null.
  maximizedController(surfaceId = ViewportGrid.MAIN_SURFACE) {
    const surface = this.surfaces.get(surfaceId);
    return (surface && surface.maximized) || null;
  }

  // Maximizes `controller` within its own surface, or restores that surface's layout when it is the
  // maximized pane. A surface with one pane has nothing to maximize. Returns whether anything changed.
  toggleMaximize(controller) {
    const surface = controller && this.surfaces.get(controller.surfaceId);
    if (!surface || !surface.controllers.includes(controller)) return false;
    if (surface.maximized === controller) {
      this._setMaximized(surface, null);
      this._afterPanesChanged();
      return true;
    }
    if (surface.controllers.length < 2) return false;
    this._setMaximized(surface, controller);
    // The pane you maximize is the one the toolbar drives.
    const index = this.controllers.indexOf(controller);
    if (index >= 0 && index !== this.activeIndex) this.setActiveIndex(index);
    else this._afterPanesChanged();
    return true;
  }

  // Only classes: the other panes keep their DOM, state and WebGL contexts and are hidden by CSS
  // (app/css/viewer.css .viewport-grid-maximized); their ResizeObserver sees a zero size and skips the
  // render, and showing them again re-renders at their real size. The caller notifies.
  _setMaximized(surface, controller) {
    const previous = surface.maximized || null;
    if (previous === (controller || null)) return;
    if (previous && previous.$root) previous.$root.removeClass("viewport-pane-maximized");
    surface.maximized = controller || null;
    if (controller) controller.$root.addClass("viewport-pane-maximized");
    surface.container.toggleClass("viewport-grid-maximized", !!controller);
  }

  // A double-click that is not the pane's, whatever the pane shows (images, a slide, a volume, a PDF, a report, a message):
  // one that something answered already (a polygon ends), one with a tool that draws here (two quick clicks are two points or
  // dabs; the tool the reader has for the images next to a document draws nothing on the document), or one on a control. A
  // report's text is no exception: a word there is selected by dragging over it, or by a double-click where there is only
  // one pane.
  static isPaneDoubleClickIgnored(controller, event) {
    const original = (event && event.originalEvent) || event || {};
    if ((event && typeof event.isDefaultPrevented === "function" && event.isDefaultPrevented()) || original.defaultPrevented) return true;
    const mode = String(controller.viewerToolMode || "");
    if (/^(measure|segment)-/.test(mode) && controller._canUseMode(mode)) return true;
    const overlay = controller.measureOverlay;
    if (overlay && (overlay.pending || overlay.textInput)) return true;
    const target = event && event.target;
    return !!(target && target.closest && target.closest("button, input, select, textarea, label, a, [contenteditable], [role=button], .viewport-hud-top-right"));
  }

  // Tile mode: the tile under the pointer's last position over the pane (_tilePointer), or -1 (off the pane, a gap, not
  // in tile mode).
  static tileUnderPointer(controller) {
    const tiles = controller && controller.tileMode;
    const at = controller && controller._tilePointer;
    if (!tiles || !tiles.active || !at) return -1;
    return tiles.cellAtClient(at.clientX, at.clientY);
  }

  // Whether a pane container's document has left its window (the window closed, or navigated away). Something
  // without an ownerDocument (no DOM node) is not gone.
  static containerGone(el) {
    try {
      const doc = el && el.ownerDocument;
      if (!doc) return false;
      const view = doc.defaultView;
      return !view || view.closed === true;
    } catch (error) {
      return true;
    }
  }

  // drop: the places of the panes that go; without any (or beyond them) the last ones go.
  setSurfaceLayout(id, layout, { autoFill = true, drop = [] } = {}) {
    const surface = this.surfaces.get(id);
    const targetCount = ViewportGrid.PANE_COUNT_BY_LAYOUT[layout];
    if (!surface || !targetCount) return;
    // A secondary window the user closed has no defaultView any more: a pane made there throws (jQuery's getStyles
    // reads defaultView.opener). Its surface is removed when SurfaceManager's poll sees the close.
    if (ViewportGrid.containerGone(surface.container[0])) return;
    // A new layout (Layout menu, hanging protocol, a screen's own layout) starts from the whole grid.
    this._setMaximized(surface, null);
    if (surface.layout) surface.container.removeClass(`viewport-grid-${surface.layout}`);
    surface.layout = layout;
    surface.container.addClass(`viewport-grid-${layout}`);

    for (const place of [...drop].sort((a, b) => b - a)) for (const gone of surface.controllers.splice(place, 1)) this._destroyController(gone);
    while (surface.controllers.length < targetCount) {
      surface.controllers.push(this._createController(surface, surface.controllers.length, { autoFill }));
    }
    while (surface.controllers.length > targetCount) {
      this._destroyController(surface.controllers.pop());
    }
    this._rebuildControllerList();
    this._afterPanesChanged();
  }

  // Flattens every surface's panes into this.controllers (main first) and renumbers each pane's
  // index (its pane-link colour), keeping the same pane active - or main pane 0 if it is gone.
  _rebuildControllerList() {
    const active = this.controllers[this.activeIndex] || null;
    const list = [];
    for (const surface of this.surfaces.values()) list.push(...surface.controllers);
    list.forEach((controller, i) => { controller.index = i; });
    this.controllers = list;
    const keep = active ? list.indexOf(active) : -1;
    this.activeIndex = keep >= 0 ? keep : 0;
  }

  _destroyController(controller) {
    for (const surface of this.surfaces.values()) {
      if (surface.maximized === controller) this._setMaximized(surface, null);
    }
    try {
      controller.destroy();
    } catch (error) {
      // A pane in a window the user already closed: its document is gone, nothing left to release.
      console.warn("[viewport-grid] pane teardown", error && error.message ? error.message : error);
    }
  }

  // The series of `studyEntry` on these panes (indexes into its seriesList), counting a series a pane was just given
  // whose load has not set the pane's seriesIndex yet (the same layout change assigns several).
  seriesOnPanes(controllers, studyEntry) {
    const occupied = new Set();
    (controllers || []).forEach((controller) => {
      if (!studyEntry || controller.studyEntry !== studyEntry) return;
      if (controller.seriesIndex >= 0) occupied.add(controller.seriesIndex);
      if (Number.isInteger(controller.autoFillSeriesIndex)) occupied.add(controller.autoFillSeriesIndex);
    });
    return occupied;
  }

  // Which series a pane added by a layout change shows: the first in list order after fromIndex (what the
  // surface's first pane shows) that no pane shows yet and that is diagnostic (classifySeries: no scouts, dose reports,
  // KOS/PR/SR/PDF); when those run out, the first unused diagnostic series before it; -1 leaves the pane empty.
  static nextSeriesForNewPane(seriesList, fromIndex, occupied) {
    const list = seriesList || [];
    const diagnostic = (series) => (typeof DV.classifySeries === "function" ? DV.classifySeries(series).diagnostic : true);
    const usable = (index) => index !== fromIndex && !(occupied && occupied.has(index)) && diagnostic(list[index]);
    for (let index = fromIndex + 1; index < list.length; index++) if (usable(index)) return index;
    for (let index = 0; index < fromIndex && index < list.length; index++) if (usable(index)) return index;
    return -1;
  }

  // position = the pane's place within its own surface (0 = that surface's first pane).
  _createController(surface, position, { autoFill = true } = {}) {
    const controller = new DV.ViewportController({
      index: this.controllers.length,
      studyStore: this.studyStore,
      source: this.source,
      template: this.template,
      container: surface.container[0],
      onSelectionChanged: () => this._handleSelectionChanged(),
      // By identity, not a captured index: indexes shift when another surface's panes come or go.
      onActivate: () => this.setActiveIndex(this.controllers.indexOf(controller)),
      onInteraction: (sourceController, kind, detail) => this.paneLink.handlePaneInteraction(sourceController, kind, detail),
      paneLink: this.paneLink,
    });
    controller.surfaceId = surface.id;
    controller.onOverlayChanged = () => {
      this._updatePatientLines();
      if (DV.viewerExtensions) DV.viewerExtensions.viewMayHaveChanged(controller);
    };
    controller.onPainted = () => {
      if (this.onLayoutChanged) this.onLayoutChanged();
      if (this.onPanePainted) this.onPanePainted(controller);
    };
    controller.checkStudy = (entry) => this.checkStudy(controller, entry);
    controller.displayTissueBoxes = this._tissueBoxes;
    controller.getScreenCalibration = () => this.surfaceCalibration(controller.surfaceId);
    controller.onDisplayChanged = () => this._scheduleDisplayRefresh();
    // A pane of another size may change the group's scale: known before that size is painted.
    controller.onResized = () => this._runDisplayRefresh();

    // Any pane is a drop target regardless of selection - dragstart payload format (JSON
    // {studyUid, seriesIndex, sop?} under "application/json") comes from series-panel.js's thumbnails.
    const viewportArea = controller.$root.find(".viewport-area");
    viewportArea.on("dragover", (event) => {
      event.preventDefault();
      event.originalEvent.dataTransfer.dropEffect = "copy";
      controller.$root.addClass("dv-drop-here"); // an empty pane says what a drop does (.dv-drop-hint)
    });
    viewportArea.on("dragleave drop", (event) => {
      if (event.type === "drop" || !viewportArea[0].contains(event.relatedTarget)) controller.$root.removeClass("dv-drop-here");
    });
    viewportArea.on("drop", (event) => {
      event.preventDefault();
      const viewRequestedAt = performance.now();
      let payload = null;
      try {
        payload = JSON.parse(event.originalEvent.dataTransfer.getData("application/json"));
      } catch (error) {
        return;
      }
      if (!payload || !payload.studyUid || !Number.isInteger(payload.seriesIndex)) return;
      const paneIndex = this.controllers.indexOf(controller);
      if (paneIndex < 0) return;
      this.setActiveIndex(paneIndex);
      const study = payload.sop ? this.studyStore.getEntry(payload.studyUid) : null;
      const object = study ? DV.studyObjects.list(study).find(({ sop }) => sop === payload.sop) : null;
      const showing = object && DV.studyObjects.isShownItself(object)
        ? DV.studyObjects.setShown(object, true, controller) // as a click on its row does
        : this.activateSeriesInPane(paneIndex, payload.studyUid, payload.seriesIndex, viewRequestedAt);
      showing.catch((error) => {
        console.error(error);
        controller.setStatusText(error.message || t("Failed to load series"));
      });
    });

    // The lower part of a pane is a fusion drop target while a thumbnail is dragged over it (fusion.js).
    if (typeof DV.PaneFusion !== "undefined") DV.PaneFusion.attachDropZone(this, controller);

    // Where the pointer is over the pane, for K on a tile (tileUnderPointer).
    viewportArea.on("mousemove", (event) => {
      controller._tilePointer = { clientX: event.clientX, clientY: event.clientY };
    });
    viewportArea.on("mouseleave", () => {
      controller._tilePointer = null;
    });

    // Double-click maximizes the pane within its own window, and again restores the layout. In tile mode a double-click on
    // a tile shows that tile's image in 1x1 instead.
    viewportArea.on("dblclick", (event) => {
      if (ViewportGrid.isPaneDoubleClickIgnored(controller, event)) return;
      const tiles = controller.tileMode;
      const cell = tiles && tiles.active ? tiles.cellAtClient(event.clientX, event.clientY) : -1;
      if (cell >= 0 ? !controller.showTileCell(cell) : !this.toggleMaximize(controller)) return;
      event.preventDefault();
      // A double-click also selects the word under it (a HUD label); nothing was meant to be selected.
      try {
        const selection = controller.win && controller.win.getSelection && controller.win.getSelection();
        if (selection) selection.removeAllRanges();
      } catch (error) {
        // a closed window
      }
    });

    // The HUD's clickable values: the registration line and the image line, link chip, W/L and zoom readouts
    // (data-hud-menu), the fusion line and colour bar (data-hud-menu="fusion") each open their own menu for this pane, below the value (above it at the bottom edge).
    // A press on them is not a tool drag on the image.
    const HUD_MENUS = ".hud-registration, [data-hud-menu]";
    viewportArea.on("click", HUD_MENUS, (event) => {
      event.stopPropagation();
      // A line of a tool that the host's config hides is text (src/config/apply.js).
      if (typeof DV.ViewportContextMenu === "undefined" || event.currentTarget.hasAttribute("data-dv-plain")) return;
      const paneIndex = this.controllers.indexOf(controller);
      if (paneIndex < 0) return;
      this.setActiveIndex(paneIndex);
      const opener = event.currentTarget;
      const only = opener.classList.contains("hud-registration") ? "registration" : opener.getAttribute("data-hud-menu");
      const rect = opener.getBoundingClientRect();
      const below = !opener.closest(".viewport-hud-bottom-left, .viewport-hud-bottom-right");
      // The fusion colour bar sits at the right edge: its menu opens to the left of it.
      const right = !!opener.closest(".viewport-hud-bottom-right") || opener.classList.contains("fusion-colorbar");
      DV.ViewportContextMenu.open({
        grid: this, controller, clientX: rect.left, clientY: below ? rect.bottom + 2 : rect.top - 2, only, opener,
        anchor: below ? "below" : "above", alignRight: right, anchorRight: right && opener.classList.contains("fusion-colorbar") ? rect.left - 2 : rect.right,
      });
    });
    viewportArea.on("click", ".try-again", (event) => {
      event.stopPropagation();
      controller.tryAgain();
    });
    viewportArea.on("click", ".data-missing-label", (event) => {
      event.stopPropagation();
      controller._openNote(event.currentTarget, event.currentTarget.getAttribute("aria-expanded") !== "true");
    });
    viewportArea.on("click", ".two-values-go", (event) => {
      event.stopPropagation();
      controller.goToMarked();
    });
    viewportArea.on("mousedown pointerdown", `${HUD_MENUS}, .try-again, .hud-alert, .viewer-data-missing, .viewer-two-values`, (event) => event.stopPropagation());

    // Right-click: the pane's tool menu (src/viewer/viewport-context-menu.js). Shift+right-click,
    // a form field (a text annotation being typed) and selected report text keep the browser's own menu.
    viewportArea.on("contextmenu", (event) => {
      if (typeof DV.ViewportContextMenu === "undefined" || event.shiftKey) return;
      const target = event.target;
      if (target && target.closest && target.closest("input, textarea, select, [contenteditable]")) return;
      if (target && target.closest && target.closest(".viewer-sr")) {
        const selection = controller.win && controller.win.getSelection && controller.win.getSelection();
        if (selection && String(selection).trim()) return;
      }
      event.preventDefault();
      const paneIndex = this.controllers.indexOf(controller);
      if (paneIndex < 0) return;
      this.setActiveIndex(paneIndex);
      const { clientX, clientY } = event;
      // Of a press that may turn into a drag, the menu comes when it is over: it is for what was pressed on.
      const content = controller.shownContent();
      const open = () => DV.ViewportContextMenu.open({ grid: this, controller, clientX, clientY, content });
      if (!controller.deferMenu(open)) open();
    });

    // Auto-populate a newly-created pane from the CURRENT study's (pane 0's) own series, continuing on from
    // whatever series pane 0 is ACTUALLY showing right now - not from the start of seriesList - so switching
    // 1x1 -> 2x2 after navigating pane 0 to series 7 fills panes 1-3 with series 8-10, not series 1-3 - and
    // skipping what a pane already shows (nextSeriesForNewPane): a prior in pane 1 no longer costs series 2
    // its place. Never pulls from another related study. Only applies the first time a pane is created. Main grid
    // only: what a surface shows is SurfaceManager's.
    const primary = surface.controllers[0];
    if (autoFill && surface.id === ViewportGrid.MAIN_SURFACE && position > 0 && primary && primary.studyEntry && primary.seriesIndex >= 0) {
      const targetSeriesIndex = ViewportGrid.nextSeriesForNewPane(primary.studyEntry.seriesList, primary.seriesIndex, this.seriesOnPanes(surface.controllers, primary.studyEntry));
      if (targetSeriesIndex >= 0) {
        controller.autoFillSeriesIndex = targetSeriesIndex;
        controller.loadStudySeries(primary.studyEntry, targetSeriesIndex).catch((error) => {
          console.error(error);
        }).then(() => {
          controller.autoFillSeriesIndex = null;
        });
      }
    }

    return controller;
  }

  setActiveIndex(index) {
    if (index < 0 || index >= this.controllers.length || index === this.activeIndex) return;
    this.activeIndex = index;
    this._afterPanesChanged();
  }

  _afterPanesChanged() {
    // An open pane menu describes the panes as they were.
    if (typeof DV.ViewportContextMenu !== "undefined") DV.ViewportContextMenu.close();
    // Of every pane, also one whose window is gone: what it draws in the toolbar is asked of it until it is taken away.
    DV.eachOne(this.controllers, "which pane is active", (controller, i) => controller.setActive(i === this.activeIndex));
    this._recomputeStudyVisibility();
    this._updateThumbnailHighlights();
    this._updatePriorLabels();
    this.paneLink.refreshOverlays();
    this.paintLinkPanel();
    // Panes came or went (layout, surface): the group and the joins are recomputed.
    this._scheduleDisplayRefresh();
    this.onActiveControllerChanged(this.activeController);
    if (DV.viewerExtensions) DV.viewerExtensions.panesMayHaveChanged();
    if (this.onPanesChanged) this.onPanesChanged();
    if (this.onLayoutChanged) this.onLayoutChanged();
  }

  setCurrentStudy(studyUid) {
    // Another study: its crosshair point does not carry over.
    if ((studyUid || null) !== this.currentStudyUid) this.paneLink.clearCrosshair();
    this.currentStudyUid = studyUid || null;
    this._updatePriorLabels();
  }

  // What the panes say of their studies, again: a study's metadata, the date format or the host's config changed.
  refreshStudyText() {
    this._updatePriorLabels();
  }

  // In the HUD of every pane, the date of the study it shows: a plain one (.hud-study-date) for the study this viewer
  // was opened for, a label that stands out (.hud-prior, priorLabel) for any other. With panes on several screens, each
  // must say which study it shows.
  _updatePriorLabels() {
    const current = this.currentStudyUid ? this.studyStore.getEntry(this.currentStudyUid) : null;
    const currentDate = current && current.metadata ? current.metadata.StudyDate : "";
    DV.eachPane(this.controllers, "which study it shows", (controller) => {
      const entry = controller.studyEntry;
      const isOther = !!(entry && this.currentStudyUid && entry.studyInstanceUID !== this.currentStudyUid);
      const note = (isOther && this.priorNote && this.priorNote(entry)) || { text: "", title: "", isUnsure: false };
      const date = isOther ? ViewportGrid.priorLabel(entry.metadata && entry.metadata.StudyDate, currentDate) : "";
      const label = note.text ? `${date} ${note.text}` : date;
      const $label = controller.$root.find(".hud-prior");
      if ($label.text() !== label || !!$label.data("isUnsure") !== !!note.isUnsure) {
        $label.text(label).data("isUnsure", !!note.isUnsure);
        if (note.isUnsure) $label.append(ViewportGrid.unsureIcon());
      }
      if (($label.attr("title") || "") !== note.title) $label.attr("title", note.title || null);
      $label.toggleClass("hidden", !label);
      const own = entry && !isOther ? ViewportGrid.studyDateText(entry.metadata) : "";
      const $own = controller.$root.find(".hud-study-date");
      if ($own.text() !== own) $own.text(own);
      $own.toggleClass("hidden", !own);
      if (DV.viewerConfig) DV.viewerConfig.paintPane(controller);
    });
    this._updatePatientLines();
    // The documents window and its button follow the study of the active pane (src/viewer/documents-window.js).
    if (this.onStudyContext) this.onStudyContext();
  }

  // Beside the date of a prior that may not be a relevant one (HangingController.priorNote): the label's title says why, on a
  // touch screen the status bar.
  static unsureIcon() {
    return $("<button type='button' class='hud-prior-unsure'><i class='fas fa-exclamation-triangle' aria-hidden='true'></i></button>").attr("aria-label", t("May not be a relevant prior"))
      .on("click", (event) => DV.setStatusText($(event.currentTarget).parent().attr("title")));
  }

  // The open study and the patient's others, for what a pane says of its own (src/overlay-rules/roles.js). settled: the others are all known.
  studiesBeside() {
    const open = this.currentStudyUid ? this.studyStore.getEntry(this.currentStudyUid) : null;
    const { rows = [], settled = false } = this.relatedStudies ? this.relatedStudies() : {};
    return { open: open && DV.studySummary(open), others: rows, settled };
  }

  // Whose study a pane or its overlay shows, in its HUD, when the source says it is the open patient's and its header
  // has other details (hanging-protocol.js otherDetails): the window names the open study's patient only.
  _updatePatientLines() {
    if (!DV.otherDetails) return;
    DV.eachPane(this.controllers, "whose study it shows", (controller) => {
      const overlay = controller._fusion && controller._fusion.overlay;
      const linesOf = (entry) => this.patientLinesOf(entry && entry.metadata ? entry : null);
      const over = overlay && overlay.studyEntry !== controller.studyEntry ? linesOf(overlay.studyEntry) : [];
      const lines = [...linesOf(controller.studyEntry), ...over.map((line, i) => (i ? line : { ...line, text: t("Overlay: {line}", { line: line.text }) }))];
      const $line = controller.$root.find(".hud-patient");
      const text = ViewportGrid.paintPatient($line[0], lines);
      if (($line.attr("title") || "") !== text) $line.attr("title", text || null);
      $line.toggleClass("hidden", !text);
    });
  }

  // Writes patientLinesOf()'s lines, one element a line (a low pane keeps each to one row: viewer.css .pane-low). ->
  // the text
  static paintPatient(el, lines) {
    const text = lines.map((line) => line.text).join("\n");
    if (el.textContent !== text) {
      el.replaceChildren(...lines.map((line, i) => {
        const row = el.ownerDocument.createElement("span");
        row.className = `patient-${line.kind}`;
        row.textContent = i ? `\n${line.text}` : line.text;
        return row;
      }));
    }
    return text;
  }

  // study: a StudyEntry, or {studyInstanceUID, summary} for one that isn't loaded -> {metadata, details}: whose it is,
  // and what of that isn't as in the open study (hanging-protocol.js otherDetails). Null without a study to compare.
  patientDetailsOf(study) {
    const current = this.currentStudyUid ? this.studyStore.getEntry(this.currentStudyUid) : null;
    if (!study || !current) return null;
    let { metadata } = study;
    if (!metadata) {
      const { patientId, patientBirthDate, patientName } = study.summary;
      metadata = { PatientID: patientId, PatientBirthDate: patientBirthDate, PatientName: patientName };
    }
    const details = DV.otherDetails(this.source, current, { studyInstanceUID: study.studyInstanceUID, metadata });
    // A summary may say less than the study does.
    if (!study.metadata) Object.assign(details, { unsaid: "", items: details.items.filter(({ kind }) => kind !== "unsaid") });
    return { metadata, details };
  }

  // study: as patientDetailsOf's -> [{kind, text}]: its own patient ("own") where the open study's details aren't all of
  // them, then what differs ("differs") and what it doesn't say ("unsaid").
  patientLinesOf(study) {
    const said = this.patientDetailsOf(study);
    if (!said) return [];
    const { metadata, details } = said;
    const issuer = details.isOtherIssuer ? `   ${t("Issuer: {issuer}", { issuer: metadata.IssuerOfPatientID })}` : "";
    const own = `${DV.SurfaceManager.patientLine(metadata, (date) => DVDateFormat.format(date))}${issuer}`;
    return [...(details.differs || details.isNews ? [{ kind: "own", text: own }] : []), ...DV.detailLines(details)];
  }

  // The study's date as the viewer writes dates; "" without a usable one.
  static studyDateText(metadata) {
    const d = String((metadata && metadata.StudyDate) || "");
    return /^\d{8}$/.test(d) ? DVDateFormat.format(d) : "";
  }

  // "PRIOR 2024-03-05" for a study dated before the opened one's date; "OTHER STUDY 2024-03-05" for one dated
  // the same day or later (or when the opened study has no usable date): the opened study's panes have a date too, so
  // a date alone doesn't tell them apart. "OTHER STUDY" without a usable date of its own.
  static priorLabel(yyyymmdd, currentYyyymmdd) {
    const d = String(yyyymmdd || "");
    if (!/^\d{8}$/.test(d)) return t("OTHER STUDY");
    const date = DVDateFormat.format(d);
    const cur = String(currentYyyymmdd || "");
    return /^\d{8}$/.test(cur) && d < cur ? t("PRIOR {date}", { date }) : t("OTHER STUDY {date}", { date });
  }

  // Called whenever a pane's series/instance selection changes (not on every playback frame or
  // W/L drag - see ViewportController.onSelectionChanged) - recomputes which studies are "active"
  // (shown in some pane) vs "expanded" (accordion open, not shown) vs "background", reprioritizes
  // the shared prefetch queue, and refreshes thumbnail highlighting + any other glue (toolbar
  // chrome, etc.) that only reflects the active pane.
  _handleSelectionChanged() {
    this._recomputeStudyVisibility();
    this._updateThumbnailHighlights();
    this._updatePriorLabels();
    this.paneLink.refreshOverlays();
    this.studyStore.recomputeAllPriorities();
    this.studyStore.runQueue().catch((error) => {
      console.warn("[viewport-grid] prefetch queue paused", error && error.message ? error.message : error);
    });
    this.studyStore.runLosslessQueue().catch((error) => {
      console.warn("[viewport-grid] lossless prefetch queue paused", error && error.message ? error.message : error);
    });
    this.onActiveControllerChanged(this.activeController);
    if (DV.viewerExtensions) DV.viewerExtensions.panesMayHaveChanged();
    if (this.onPanesChanged) this.onPanesChanged();
    if (this.onLayoutChanged) this.onLayoutChanged();
  }

  // A study in several panes: the active pane's selection leads its queue, else the first pane's; the others'
  // series come right after it (StudyStore._withinStudyPriority).
  _recomputeStudyVisibility() {
    const shown = new Map(); // uid -> { lead: the pane whose selection leads, series: its series in pane order }
    this.controllers.forEach((controller) => {
      if (!controller.studyEntry) return;
      const uid = controller.studyEntry.studyInstanceUID;
      if (!shown.has(uid)) shown.set(uid, { lead: controller, series: [] });
      const study = shown.get(uid);
      if (controller === this.activeController) study.lead = controller;
      if (controller.seriesIndex >= 0 && !study.series.includes(controller.seriesIndex)) study.series.push(controller.seriesIndex);
    });
    for (const [uid, { lead, series }] of shown) {
      this.studyStore.setStudySelection(uid, {
        seriesIndex: lead.seriesIndex,
        imageIndex: lead.selectedSeriesImageIndex,
        frameIndex: lead.selectedFrameIndex,
      });
      this.studyStore.setStudyVisibleSeries(uid, series);
      this.studyStore.setStudyVisibility(uid, "active");
    }
    // The active pane's study leads the background lossless lane (StudyStore.setLeadStudy).
    if (typeof this.studyStore.setLeadStudy === "function") {
      const active = this.activeController;
      this.studyStore.setLeadStudy(active && active.studyEntry ? active.studyEntry.studyInstanceUID : null);
    }
    for (const uid of this.studyStore.entries.keys()) {
      if (shown.has(uid)) continue;
      const isExpanded = this.seriesPanel && this.seriesPanel.isPanelExpanded(uid);
      this.studyStore.setStudyVisibleSeries(uid, []);
      this.studyStore.setStudyVisibility(uid, isExpanded ? "expanded" : "background");
    }
  }

  // A study's series list was rebuilt (StudyStore.reloadStudyMetadata keeps each unchanged series' object): the panes of
  // that study follow their series to its new position, then the store's selection and the thumbnail highlights follow.
  // seriesRemap: the store's old index -> new index (-1: gone). A pane's series and a fused overlay are held as objects
  // (still valid: the store keeps each unchanged series' object); only the active presentation state's series is an index.
  reindexStudySeries(studyUid, seriesRemap = null) {
    // A pane being auto-filled holds its target's index while it loads, from the first pane's study (maybe no entry yet).
    const primary = this.controllers.find((c) => c.studyEntry);
    if (primary && primary.studyEntry.studyInstanceUID === studyUid && Array.isArray(seriesRemap)) {
      this.controllers.forEach((controller) => {
        if (!Number.isInteger(controller.autoFillSeriesIndex)) return;
        const filling = seriesRemap[controller.autoFillSeriesIndex];
        controller.autoFillSeriesIndex = Number.isInteger(filling) && filling >= 0 ? filling : null;
      });
    }
    DV.eachOne(this.controllers, "the series after a change", (controller) => {
      if (!controller.studyEntry || controller.studyEntry.studyInstanceUID !== studyUid) return;
      const isArriving = !!this.source && typeof this.source.studyState === "function";
      // The images of a series that is made of sets are in another entry once it is listed another way: the pane stays at its image.
      const isRelisted = !!(controller.selectedSeries && controller.selectedSeries.setCount) && !controller.studyEntry.seriesList.includes(controller.selectedSeries);
      if (isRelisted && controller.mprController && controller.mprController.active) controller.exitMpr();
      const followed = (isArriving || isRelisted) && controller.followShownImage();
      if (isRelisted && controller.isImageSelectionActive()) controller.renderCurrentSeriesImage();
      if (controller.selectedSeries && !followed) {
        const index = controller.studyEntry.seriesList.indexOf(controller.selectedSeries);
        if (index >= 0) controller.seriesIndex = index;
        else if (Array.isArray(seriesRemap) && seriesRemap[controller.seriesIndex] >= 0) controller.seriesIndex = seriesRemap[controller.seriesIndex]; // what a key object or presentation state refers to
      }
      // A presentation state that is on goes with its object.
      if (!isArriving && typeof controller._followPresentationState === "function" && controller._followPresentationState()) controller.renderCurrentSeriesImage();
    });
    this._recomputeStudyVisibility();
    this._updateThumbnailHighlights();
  }

  _updateThumbnailHighlights() {
    if (!this.seriesPanel) return;
    const list = this.controllers
      .filter((controller) => controller.studyEntry && controller.seriesIndex >= 0)
      .map((controller) => ({
        studyUid: controller.studyEntry.studyInstanceUID,
        seriesIndex: controller.seriesIndex,
        selected: controller === this.activeController,
      }));
    this.seriesPanel.setActiveThumbnails(list);
    this._revealActiveSeriesIfChanged();
  }

  // Scrolls the series panel to bring the active pane's current series into view - but only when
  // that SERIES itself just changed (a different series, or the active pane itself changed to
  // one already showing a different series), never on every frame/instance step within the same
  // series (stepImageSelection/navigateInstance fire this same selection-changed path on every
  // scroll tick, which would otherwise fight the radiologist's own scroll position in the panel).
  _revealActiveSeriesIfChanged() {
    const controller = this.activeController;
    const key = controller && controller.studyEntry && controller.seriesIndex >= 0
      ? `${controller.studyEntry.studyInstanceUID}|${controller.seriesIndex}`
      : null;
    if (key === this._lastRevealedSeriesKey) return;
    this._lastRevealedSeriesKey = key;
    if (key && this.seriesPanel) {
      this.seriesPanel.revealThumbnail(controller.studyEntry.studyInstanceUID, controller.seriesIndex);
    }
  }

  // Entry point for thumbnail clicks and drag/drop: loads a study's series into a specific pane
  // (fetching the study first if it isn't loaded yet - safe/deduped via StudyStore).
  // loadTriggeredAt (performance.now() at the originating click/drop, optional) is only used to
  // seed the study's Init timing (see StudyStore.getOrLoadStudy) - it's ignored when the study is
  // already loaded, since that fetch (and its Init time) already happened, possibly long ago.
  //
  // Without options the series comes from the reader: the pane counts as theirs from this moment, before the
  // load finishes, so a hanging protocol filling reserved panes skips it. A load that fails or is refused gives the
  // pane back as it was. { source: "protocol" } is for a fill the reader did not ask for: it leaves userAssigned
  // alone and stands down if the pane is the reader's by the time its study has loaded (to re-hang such a pane,
  // clear userAssigned first). With { isStale() } it also stands down when that says this fill was replaced, and with
  // { prefetch: "series" } only this series is queued, not the whole study: for a prior nobody asked for.
  // { display } is the pane's display rule ({orient, align, size}, display-geometry.js) for this
  // series; a load without it (a thumbnail click, a drop) shows the series without a rule.
  async activateSeriesInPane(paneIndex, studyUid, seriesIndex, loadTriggeredAt, options) {
    const controller = this.controllers[paneIndex];
    if (!controller) return;
    const byProtocol = !!options && options.source === "protocol";
    const claim = byProtocol ? null : {
      userAssigned: controller.userAssigned,
      reservedMessage: controller.reservedMessage,
      reservedWaits: controller.reservedWaits,
      attempt: controller.claimForReader(),
    };
    if (claim) controller.clearReserved();
    try {
      let entry = this.studyStore.getEntry(studyUid);
      if (!entry || !entry.loaded) {
        entry = await this.studyStore.getOrLoadStudy(studyUid, loadTriggeredAt);
      }
      if (controller.destroyed || (byProtocol && (controller.userAssigned || (options.isStale && options.isStale())))) return;
      this.checkStudy(controller, entry);
      if (options && options.prefetch === "series") this.studyStore.enqueueSingleSeriesPrefetch(entry, seriesIndex);
      else this.studyStore.initializeStudyPrefetchQueue(entry);
      // The pane's display rule is for this series only; without one (the reader's choice) none.
      if (typeof controller.setDisplayRule === "function") controller.setDisplayRule((options && options.display) || null);
      // A segmentation the reader chose is shown on its images.
      if (!byProtocol && DV.segmentations && (await DV.segmentations.openSeries(controller, entry, seriesIndex))) return;
      if (!byProtocol && DV.parametricMaps && (await DV.parametricMaps.openSeries(controller, entry, seriesIndex))) return;
      await controller.loadStudySeries(entry, seriesIndex);
    } catch (error) {
      if (claim && claim.attempt === controller._readerAttempt && !controller.destroyed) {
        if (claim.reservedMessage != null && !controller.studyEntry) controller.showReserved(claim.reservedMessage, { waits: claim.reservedWaits });
        else if (error.refused && !controller.studyEntry) controller.showInstead(error.message, error.studyEntry);
        controller.userAssigned = claim.userAssigned;
      }
      throw error;
    }
  }

  // Patient safety: throws when `entry` may not go in this pane (studyGuard), an error that is `refused` and has the
  // `studyEntry`. Every load of a pane asks (ViewportController.loadStudySeries), and so does an overlay (PaneFusion).
  checkStudy(controller, entry) {
    const main = (controller.surfaceId || ViewportGrid.MAIN_SURFACE) === ViewportGrid.MAIN_SURFACE;
    const lost = !main && (!this.studyGuard || !this.surfaces.has(controller.surfaceId));
    let refusal = this.studyGuard ? this.studyGuard(entry) : "";
    if (lost) refusal = t("Not shown: this window is not the viewer's any more");
    if (refusal) throw Object.assign(new Error(refusal), { refused: true, studyEntry: entry });
  }

  // ---- Display rules across panes ----

  // A screen's true-size calibration: millimetres per CSS pixel of surface `surfaceId` (ViewportGrid.MAIN_SURFACE for
  // this window), from the host's station (mmPerPx); null forgets it (96 dpi is assumed, "uncalibrated").
  setSurfaceCalibration(surfaceId, mmPerPx) {
    const id = surfaceId || ViewportGrid.MAIN_SURFACE;
    const value = Number(mmPerPx) > 0 ? Number(mmPerPx) : null;
    if (!this._surfaceCalibration) this._surfaceCalibration = new Map();
    if ((this._surfaceCalibration.get(id) || null) === value) return;
    if (value) this._surfaceCalibration.set(id, value);
    else this._surfaceCalibration.delete(id);
    DV.eachPane(this.controllers, "the size of the screen", (controller) => {
      if ((controller.surfaceId || ViewportGrid.MAIN_SURFACE) === id && typeof controller.onScreenCalibrationChanged === "function") {
        controller.onScreenCalibrationChanged();
      }
    });
  }

  surfaceCalibration(surfaceId) {
    return (this._surfaceCalibration && this._surfaceCalibration.get(surfaceId || ViewportGrid.MAIN_SURFACE)) || null;
  }

  // One _refreshDisplay per animation frame however many panes report a change (each pane landing an image, a
  // tissue box, a resize). The timeout covers a page whose frames are paused (its window hidden while a secondary
  // screen still shows panes).
  _scheduleDisplayRefresh() {
    if (this._displayRefreshPending) return;
    this._displayRefreshPending = true;
    const run = () => this._runDisplayRefresh();
    const win = typeof window !== "undefined" ? window : null;
    if (win && typeof win.requestAnimationFrame === "function") win.requestAnimationFrame(run);
    if (typeof setTimeout === "function") setTimeout(run, 100);
  }

  // The refresh that is waiting, if any.
  _runDisplayRefresh() {
    if (!this._displayRefreshPending) return;
    this._displayRefreshPending = false;
    this._refreshDisplay();
  }

  // The group scale: the largest CSS px per mm at which every `size: "group"` pane's fit box fits its own pane
  // (DVDisplayGeometry.groupScale; panes on another screen measure in that window's CSS px), given to every member,
  // which re-applies its rule with it. Then the back-to-back joins.
  _refreshDisplay() {
    if (this._destroyed) return;
    const members = this.controllers.filter((c) => !c.destroyed && c.displayRule && c.displayRule.size === "group");
    const inputs = members.map((c) => (typeof c.getDisplayGroupInput === "function" ? c.getDisplayGroupInput() : null)).filter(Boolean);
    const scale = inputs.length && typeof DVDisplayGeometry !== "undefined" ? DVDisplayGeometry.groupScale(inputs) : null;
    DV.eachPane(members, "the group's scale", (c) => {
      if (typeof c.setDisplayGroupScale === "function") c.setDisplayGroupScale(scale);
    });
    this._updatePaneJoins();
  }

  // "RxC" -> {rows, cols}, or null.
  static layoutShape(layout) {
    const match = /^(\d+)x(\d+)$/.exec(String(layout || ""));
    return match ? { rows: Number(match[1]), cols: Number(match[2]) } : null;
  }

  // Back-to-back panes (Clunie 2008: no gap between a pair of facing images): `sides[i]` lists the screen sides pane
  // i's image is aligned to (ViewportController.getDisplayAlignedSides). Two neighbours in a row join where the left
  // one is aligned right and the right one left; two in a column where the upper one is aligned to its bottom and the
  // lower one to its top. -> per pane the sides joined to a neighbour ("left" | "right" | "top" | "bottom").
  static paneJoins(layout, sides) {
    const shape = ViewportGrid.layoutShape(layout);
    const list = Array.isArray(sides) ? sides : [];
    const joins = list.map(() => []);
    if (!shape) return joins;
    const has = (i, side) => Array.isArray(list[i]) && list[i].includes(side);
    for (let i = 0; i < list.length; i++) {
      const row = Math.floor(i / shape.cols);
      const col = i % shape.cols;
      const right = i + 1;
      if (col + 1 < shape.cols && right < list.length && has(i, "right") && has(right, "left")) {
        joins[i].push("right");
        joins[right].push("left");
      }
      const below = i + shape.cols;
      if (row + 1 < shape.rows && below < list.length && has(i, "bottom") && has(below, "top")) {
        joins[i].push("bottom");
        joins[below].push("top");
      }
    }
    return joins;
  }

  // Classes pane-join-<side> (app/css/viewer.css: the pane reaches 1px into the 2px gap on that side, its neighbour the
  // other 1px, so the two images meet), per surface.
  _updatePaneJoins() {
    for (const surface of this.surfaces.values()) {
      const sides = surface.controllers.map((c) => (typeof c.getDisplayAlignedSides === "function" ? c.getDisplayAlignedSides() : []));
      const joins = ViewportGrid.paneJoins(surface.layout, sides);
      DV.eachPane(surface.controllers, "which panes meet", (controller, i) => {
        if (!controller.$root || typeof controller.$root.toggleClass !== "function") return;
        for (const side of ["left", "right", "top", "bottom"]) {
          controller.$root.toggleClass(`pane-join-${side}`, joins[i].includes(side));
        }
      });
    }
  }

  // Used by the global getViewportSize() shim StudyStore's background prefetch tasks call for a
  // representative render resolution - the active pane if there is one, else the first pane.
  getPrimaryViewportSize() {
    const controller = this.activeController || this.controllers[0];
    return controller ? controller.getViewportSize() : { width: 512, height: 512 };
  }

  destroy() {
    this._destroyed = true;
    if (this._kindObserver) this._kindObserver.disconnect();
    if (this.paneLink && typeof this.paneLink.destroy === "function") this.paneLink.destroy();
    this.controllers.forEach((controller) => this._destroyController(controller));
    this.controllers = [];
    for (const surface of this.surfaces.values()) surface.controllers = [];
  }
}

// Node (test/add-objects.test.js); a no-op in the browser, where ViewportGrid is a plain global.
if (typeof module !== "undefined" && module.exports) module.exports = { ViewportGrid };

if (DV.studyViews) {
  DV.studyViews.register({
    name: "which study a pane shows",
    shows: [".hud-study-date", ".hud-prior", ".hud-patient"],
    reread: ({ grid, metadata }) => metadata && grid._updatePriorLabels(),
  });
}

// What other files use.
Object.assign(DV, { ViewportGrid });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
