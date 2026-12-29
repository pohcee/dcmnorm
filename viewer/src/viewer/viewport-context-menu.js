/**
 * ViewportContextMenu - the right-click
 * menu of a viewport pane: the tools, Measure and Transform submenus, Auto W/L, Reset view, Tiles (tile mode's grid),
 * key image, MPR, Maximize / Restore layout, Metadata and Save image.
 *
 * The menu does not own any tool logic. A tool item acts through the owner page's toolbar control (a click on the
 * same element, like the S/W/Z/P/C hotkeys in ViewportGrid._wireKeyboardShortcuts), so the availability guard, the
 * dispatch to the active pane and the toolbar repaint are the toolbar's. What an item shows comes from that control
 * too: hidden or disabled there -> disabled here (a few that only exist in one mode are left out instead), `.active`
 * there -> checked here. The right-clicked pane is made the active pane before the menu opens, so "the active pane"
 * the toolbar acts on is the one under the cursor.
 *
 * buildItems(state) is pure (the item model from a plain state object; test/viewport-context-menu.test.js). open
 * reads that state from the toolbar and renders the menu in the pane's own document (a secondary screen's window
 * too): one menu at a time, closed by Escape, an outside press, a wheel, a scroll of what the pane is in, a resize, the
 * window losing focus or the grid's panes changing (ViewportGrid._afterPanesChanged). Also by something else in its pane,
 * however it came there (a load that ends, a protocol, another window, a study that is withdrawn): it is compared in every
 * frame (ViewportController.shownContent), and once more when an entry is chosen (perform). The same series at another image
 * leaves the menu open; its entries for one image (ofImage) then do nothing, and the status line says so.
 *
 * The pane's HUD values open parts of it on their own (open({ only })): the registration line its Registration
 * menu, the image line its navigation menu (scroll tool, first/last, cine, Tiles, link group), the link chip the link menu,
 * the W/L readout the W/L menu (W/L tool, Default/Auto and the presets the toolbar's Preset list has, invert, linked
 * W/L for this pane) and the zoom readout the zoom menu (zoom/pan tools, fit, native multiples, true size, reset,
 * linked zoom/pan for this pane), the fusion line and colour bar the layer's menu (colour map, opacity, W/L layer,
 * reset window, hide/show, remove), a slide's count line its count classes (slideCountItems: the class in use, rename,
 * clear; also the Measure submenu's Count class on a slide). Each is a pure builder too (windowLevelItems, zoomItems, navigationItems,
 * linkItems) over the same state, and acts through the same controller methods and toolbar controls.
 *
 * Three surfaces: every per-pane setting is reachable from
 * the toolbar, this menu and the pane's HUD. The MPR / 3D settings are mprItems: the image line of an MPR or 3D pane
 * opens them (open({ only: "mpr" }), with the rotate tool and the link group), this menu has them as its
 * "MPR / 3D" submenu, the toolbar's MPR / 3D panel has the same controls; all three call the same ViewportController
 * methods (setMprView, setMprSlabThickness, ..., ViewportController "MPR / 3D settings"). mprHudLine is that image
 * line's text. Submenus nest (a submenu's row can open another). test/viewport-parity.test.js holds the matrix.
 *
 * UMD: `ViewportContextMenu` in the browser (load after viewport-grid.js), CommonJS under node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(root);
  else root.DV.ViewportContextMenu = factory(root);
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // Toolbar controls the menu reads (and, for click actions, acts through), by state key. `presence` is the element
  // whose visibility decides whether the item exists at all / is usable (a button's group when the group is what the
  // toolbar hides).
  const CONTROLS = Object.freeze({
    scroll: { selector: "#btn-tool-scroll" },
    rotate: { selector: "#btn-tool-mpr-rotate" },
    window: { selector: "#btn-tool-window" },
    zoom: { selector: "#btn-tool-zoom" },
    pan: { selector: "#btn-tool-pan" },
    crosshair: { selector: "#btn-tool-crosshair", presence: "#btn-tool-crosshair-group" },
    measure: { selector: "#btn-tool-measure", presence: "#btn-tool-measure-group" },
    segment: { selector: "#btn-tool-segment", presence: "#btn-tool-segment-group" },
    transform: { selector: "#btn-transform-select" },
    mpr: { selector: "#btn-tool-mpr", presence: "#btn-mpr-select" },
    metadata: { selector: "#btn-show-metadata" },
    saveImage: { selector: "#btn-save-image" },
    saveImageDicom: { selector: "#btn-save-image-dicom" },
  });

  // The labels are functions: a text is in the language of when the menu is built. `tool`: its HUD menus' "... tool".
  const TOOL_ITEMS = Object.freeze([
    { id: "scroll", label: () => t("Scroll"), tool: () => t("Scroll tool"), key: "S", icon: "resize-vertical" },
    { id: "rotate", label: () => t("Rotate"), tool: () => t("Rotate tool"), key: "", icon: "refresh", omitWhenHidden: true },
    { id: "window", label: () => t("Window/Level"), tool: () => t("Window/Level tool"), key: "W", icon: "adjust" },
    { id: "zoom", label: () => t("Zoom"), tool: () => t("Zoom tool"), key: "Z", icon: "zoom-in" },
    { id: "pan", label: () => t("Pan"), tool: () => t("Pan tool"), key: "P", icon: "move" },
    { id: "crosshair", label: () => t("Crosshair"), tool: () => t("Crosshair tool"), key: "C", icon: "screenshot", omitWhenHidden: true },
  ]);

  const TRANSFORM_ITEMS = Object.freeze([
    { id: "rotate-cw", label: () => t("Rotate 90° clockwise"), selector: "#btn-transform-rotate-cw" },
    { id: "rotate-ccw", label: () => t("Rotate 90° counterclockwise"), selector: "#btn-transform-rotate-ccw" },
    { id: "rotate-180", label: () => t("Rotate 180°"), selector: "#btn-transform-rotate-180" },
    { separator: true },
    { id: "flip-h", label: () => t("Flip horizontal"), selector: "#btn-transform-flip-h" },
    { id: "flip-v", label: () => t("Flip vertical"), selector: "#btn-transform-flip-v" },
    { separator: true },
    { id: "reset-transform", label: () => t("Reset transform"), selector: "#btn-transform-reset" },
  ]);

  // The tools of the pane's menu that a PDF has.
  const PDF_ITEMS = new Set(["zoom", "pan"]);

  const usable = (control) => !!(control && control.shown && !control.disabled);

  // Joins non-empty groups with separators.
  function joinGroups(groups) {
    const out = [];
    groups.filter((g) => g.length).forEach((g, i) => {
      if (i > 0) out.push({ type: "separator" });
      out.push(...g);
    });
    return out;
  }

  /**
   * state: {
   *   controls: { [CONTROLS key]: { shown, disabled, active } },
   *   measureTools: [{ name, label, key }], measureMode: tool name or null, measureAvailable,
   *   segmentTools: [{ name, label, key }], segmentMode: tool name or null,
   *   imageActive, mprActive, vrAvailable, vrActive (3D), keyImage: null (key images off) | { shown, marked }, paneCount, maximized,
   *   registration: null | { items: [{ id, label, disabled, checkable?, checked? } | { separator: true }] },
   *   fusion: null | { items: [same shape] } (fusion.js PaneFusion.menuState)
   *   pdf: null | { how, page, pages }: a PDF is shown, zoomed as PdfView.how says, at that page (from 0)
   *   fusionLayer: null | { items: [same shape, `items` = a submenu] } (PaneFusion.layerMenuState: the fusion line's menu)
   *   cad: null | { items: [same shape] } (cad-marks.js menuState)
   * }
   * -> [{ type: "item", id, label, key, icon, checkable, checked, disabled, action } | { type: "separator" }
   *     | { type: "submenu", id, label, icon, disabled, items }]
   * action: { click: selector } | { measure: tool } | { segment: tool } | { run: "autoWindowLevel" | "resetView" | "keyImage" | "maximize" | "toggleVolumeRendering" }
   */
  function buildItems(state) {
    const s = state || {};
    const controls = s.controls || {};
    const control = (id) => controls[id] || { shown: false, disabled: true, active: false };

    const tools = [];
    TOOL_ITEMS.forEach((tool) => {
      const c = control(tool.id);
      if (s.pdf && !PDF_ITEMS.has(tool.id)) return;
      if (tool.omitWhenHidden && !c.shown) return;
      tools.push({
        type: "item", id: tool.id, label: tool.label(), key: tool.key, icon: tool.icon, checkable: true, checked: !!c.active,
        disabled: !usable(c), action: { click: CONTROLS[tool.id].selector },
      });
    });
    if (control("measure").shown) {
      const measureDisabled = !usable(control("measure")) || s.measureAvailable === false;
      tools.push({
        type: "submenu", id: "measure", label: t("Measure"), icon: null, disabled: measureDisabled,
        items: [
          ...(s.measureTools || []).map((tool) => ({
            type: "item", id: `measure-${tool.name}`, label: tool.label, key: tool.key, checkable: true,
            checked: s.measureMode === tool.name, disabled: measureDisabled, action: { measure: tool.name },
          })),
          // A slide's count: the class new points get, rename and clear (also the HUD count line's menu).
          ...(s.count ? [{ type: "separator" }, { type: "submenu", id: "count-class", label: t("Count class"), icon: null, disabled: measureDisabled, items: slideCountItems(s) }] : []),
        ],
      });
    }

    if (control("segment").shown) {
      const segmentDisabled = !usable(control("segment"));
      tools.push({
        type: "submenu", id: "segment", label: t("Draw segments"), icon: null, disabled: segmentDisabled,
        items: (s.segmentTools || []).map((tool) => ({
          type: "item", id: `segment-${tool.name}`, label: tool.label, key: tool.key, checkable: true,
          checked: s.segmentMode === tool.name, disabled: segmentDisabled, action: { segment: tool.name },
        })),
      });
    }

    const transformDisabled = !usable(control("transform"));
    const resetItem = { type: "item", id: "reset-view", label: t("Reset view"), key: "", icon: "fullscreen", checkable: false, checked: false, disabled: !(s.imageActive || s.mprActive || s.pdf), action: { run: "resetView" } };
    const view = s.pdf ? [
      { type: "submenu", id: "transform", label: t("Transform"), icon: "repeat", disabled: transformDisabled, items: transformItems(transformDisabled).filter((x) => !/^flip-/.test(x.id)) },
      resetItem,
    ] : [
      {
        type: "submenu", id: "transform", label: t("Transform"), icon: "repeat", disabled: transformDisabled,
        items: transformItems(transformDisabled),
      },
      { type: "item", id: "auto-wl", label: t("Auto window/level"), key: "A", icon: "flash", checkable: false, checked: false, disabled: !s.imageActive, action: { run: "autoWindowLevel" } },
      resetItem,
    ];
    // The HUD values' own menus as submenus here too: W/L presets + invert, zoom, image navigation.
    // Their tool items are the tools above, linked W/L / zoom are in Link group, Auto is the item above.
    const wl = windowLevelItems(s, { tool: false, linked: false }).filter((x) => x.id !== "wl-auto");
    if (s.windowLevel && s.windowLevel.hasWindow) view.push({ type: "submenu", id: "window-level", label: t("Window/level"), icon: "adjust", disabled: !s.imageActive, items: trimSeparators(wl) });
    // A colour slide has no window, so no Window/level submenu (nor the toolbar's W/L panel): Invert, which works on it, is
    // offered on its own.
    else if (s.slide && s.windowLevel) view.push(item("wl-invert", t("Invert"), { icon: "adjust", checkable: true, checked: !!s.windowLevel.invert, disabled: !s.imageActive, action: { run: "invert" } }));
    if (s.pdf || (s.imageActive && !s.vrActive && s.zoom)) {
      view.push({ type: "submenu", id: "zoom-options", label: t("Zoom"), icon: "zoom-in", disabled: false, items: trimSeparators(zoomItems(s, { tools: false, reset: false, linked: false, transform: false })) });
    }
    const nav = imageNavigationItems(s);
    if (nav.length) view.push({ type: "submenu", id: "navigation", label: s.pdf ? t("Page") : t("Image"), icon: "film", disabled: false, items: nav });
    view.push(...tilesSubmenu(s));
    const slides = slideTrayItems(s);
    if (slides.length) view.push({ type: "submenu", id: "slides", label: t("Slides"), icon: "th-list", disabled: false, items: slides });

    const extra = [];
    if (s.keyImage && !s.pdf) {
      extra.push({
        type: "item", id: "key-image", label: s.keyImage.marked ? t("Unmark key image") : t("Mark key image"), key: "K", icon: "star",
        checkable: false, checked: false, disabled: !s.keyImage.shown, action: { run: "keyImage" },
      });
    }
    if (s.registration && s.registration.items && s.registration.items.length) {
      extra.push({ type: "submenu", id: "registration", label: t("Registration"), icon: "link", disabled: false, items: registrationItems(s.registration) });
    }
    if (!s.pdf && s.fusion && s.fusion.items && s.fusion.items.length) {
      extra.push({ type: "submenu", id: "fusion", label: t("Fusion & colour"), icon: "tint", disabled: false, items: fusionItems(s.fusion) });
    }
    if (s.objects) extra.push({ type: "submenu", id: "objects", label: t("On this image"), icon: "tags", disabled: false, items: objectItems({ ...s.objects, items: s.objects.items.slice(1) }, s.cad) });
    else if (s.cad && s.cad.items.length) extra.push({ type: "submenu", id: "cad", label: t("CAD results"), icon: "screenshot", disabled: false, items: cadItems(s.cad) });
    const link = linkItems(s, { aspects: true });
    if (link.length) extra.push({ type: "submenu", id: "link", label: t("Link group"), icon: "link", disabled: false, items: link });
    // MPR / 3D: the views (3D included, V), and on an MPR or 3D pane its settings - the same items as its HUD
    // image line and the toolbar's MPR / 3D panel.
    if (control("mpr").shown) {
      const m = mprState(s);
      const items = mprItems(s, { hud: false });
      extra.push({ type: "submenu", id: "mpr", label: m.active ? (m.vr ? "3D" : "MPR") : "MPR / 3D", icon: "globe", disabled: !items.length || (!m.active && !usable(control("mpr"))), items });
    }

    const layout = [];
    if ((s.paneCount || 0) > 1) {
      layout.push({
        type: "item", id: "maximize", label: s.maximized ? t("Restore layout") : t("Maximize pane"), key: "Double-click",
        icon: s.maximized ? "resize-small" : "resize-full", checkable: false, checked: false, disabled: false, action: { run: "maximize" },
      });
    }

    // Listed only when the session's sink can store a Secondary Capture (state.canSaveDicom); disabled while the button is hidden.
    const info = [
      { type: "item", id: "metadata", label: t("Metadata"), key: "", icon: "info-sign", checkable: false, checked: false, disabled: !usable(control("metadata")), action: { click: CONTROLS.metadata.selector } },
    ];
    if (!s.pdf) info.push({ type: "item", id: "save-image", label: t("Save image"), key: "", icon: "download-alt", checkable: false, checked: false, disabled: !usable(control("saveImage")), action: { click: CONTROLS.saveImage.selector } });
    if (s.canSaveDicom && !s.pdf) {
      info.push({ type: "item", id: "save-image-dicom", label: t("Save as DICOM"), key: "", icon: "floppy-disk", checkable: false, checked: false, disabled: !usable(control("saveImageDicom")), action: { click: CONTROLS.saveImageDicom.selector } });
    }

    return joinGroups([tools, view, extra, layout, info]);
  }

  // The pane's Registration menu (PaneRegistration.menuState): action { registration: id }.
  function registrationItems(registration) {
    return registration.items.map((r) => (r.separator ? { type: "separator" } : {
      type: "item", id: `registration-${r.id}`, label: r.label, key: "", icon: null, checkable: !!r.checkable, checked: !!r.checked,
      disabled: !!r.disabled, action: { registration: r.id },
    }));
  }

  // The pane's Fusion & colour menu (PaneFusion.menuState) and the fusion line's own menu (
  // PaneFusion.layerMenuState): action { fusion: id }; an entry with `items` is a submenu.
  function fusionItems(fusion) {
    return fusion.items.map((r) => (r.separator ? { type: "separator" } : r.items ? {
      type: "submenu", id: `fusion-${r.id}`, label: r.label, icon: null, disabled: !!r.disabled, items: fusionItems({ items: r.items }),
    } : {
      type: "item", id: `fusion-${r.id}`, label: r.label, key: r.key || "", icon: null, checkable: !!r.checkable, checked: !!r.checked,
      disabled: !!r.disabled, action: { fusion: r.id },
    }));
  }

  // The pane's CAD menu (DV.cadMarks.menuState): action { cad: id }.
  function cadItems(cad) {
    return cad.items.map((r) => (r.separator ? { type: "separator" } : item(`cad-${r.id}`, r.label, { checkable: r.checkable, checked: r.checked, disabled: r.disabled, action: { cad: r.id } })));
  }

  // What the study has about the pane's image (DV.studyObjects.menuState): action { object: id }. The CAD marks have more to choose while they are on.
  function objectItems(objects, cad) {
    const items = objects.items.map((r) => ({ ...item(r.id, r.label, { checkable: r.checkable, checked: r.checked, disabled: r.disabled, action: { object: r.id } }), look: r.icon || null, isNote: !!r.isNote || r.id === "title" }));
    const more = objects.cad && cad ? cadItems({ items: cad.items.filter((r) => r.id !== "marks") }) : [];
    return more.length ? joinGroups([items, [{ type: "submenu", id: "cad", label: t("CAD results"), icon: "screenshot", disabled: false, items: trimSeparators(more) }]]) : items;
  }

  // ---- HUD value menus ----

  const item = (id, label, { key = "", icon = null, checkable = false, checked = false, disabled = false, action }) => ({
    type: "item", id, label, key, icon, checkable, checked: checkable && !!checked, disabled: !!disabled, action,
  });

  // A toolbar tool as a menu item, exactly as buildItems makes it (null when the tool is left out in this mode).
  function toolItem(s, id) {
    const tool = TOOL_ITEMS.find((x) => x.id === id);
    const c = (s.controls || {})[id] || { shown: false, disabled: true, active: false };
    if (!tool || (tool.omitWhenHidden && !c.shown)) return null;
    return item(id, tool.tool(), { key: tool.key, icon: tool.icon, checkable: true, checked: c.active, disabled: !usable(c), action: { click: CONTROLS[id].selector } });
  }

  // "This pane follows linked W/L / zoom": only meaningful with Link on, the aspect on for every pane, and the pane in
  // a link group.
  function paneAspectItem(s, name, id, label) {
    const link = s.link;
    if (!link || (link.paneCount || 0) < 2) return [];
    if (link.slide && name !== "linkZoomPan") return []; // slides link their view only
    const aspect = (link.aspects || {})[name] || { all: false, pane: false };
    const usableHere = link.enabled && aspect.all && link.group != null;
    const text = !link.enabled ? t("{label} (Link is off)", { label }) : !aspect.all ? t("{label} (off for all panes)", { label })
      : link.group == null ? t("{label} (pane not linked)", { label }) : label;
    return [item(id, text, { icon: "link", checkable: true, checked: usableHere && aspect.pane, disabled: !usableHere, action: { paneAspect: name } })];
  }

  // A slide pane: Reset slide alignment (two slides in step), usable while the slide is offset against one it links with.
  function slideAlignmentItems(link) {
    if (!link || !link.slide) return [];
    return [item("link-slide-reset", t("Reset slide alignment"), { icon: "refresh", disabled: !link.slide.offset, action: { run: "slideResetAlignment" } })];
  }

  // The pane's link group: A/B/C/not linked, then every pane together or one group per plane. Nothing for a
  // single pane. Choosing a group turns Link on. aspects (the link chip and the pane menu): this pane's linked
  // W/L and zoom/pan too, and on a slide Reset slide alignment.
  function linkItems(state, { aspects = false } = {}) {
    const link = state && state.link;
    if (!link || (link.paneCount || 0) < 2) return [];
    const groups = (link.groups || []).map((g) => item(`link-group-${g}`, t("Link group {group}", { group: g }), {
      checkable: true, checked: link.enabled && link.group === g, action: { linkGroup: g },
    }));
    groups.push(item("link-group-none", t("Not linked"), { checkable: true, checked: link.enabled && link.group == null, action: { linkGroup: null } }));
    return joinGroups([groups, [
      item("link-all", t("Link all panes"), { icon: "link", action: { linkPanes: "all" } }),
      item("link-by-plane", t("Link by plane"), { icon: "th-large", action: { linkPanes: "plane" } }),
    ], aspects ? [
      ...paneAspectItem(state, "linkWindowLevel", "wl-linked", t("Linked W/L for this pane")),
      ...paneAspectItem(state, "linkZoomPan", "zoom-linked", t("Linked zoom/pan for this pane")),
    ] : [], aspects ? slideAlignmentItems(link) : []]);
  }

  // A list without leading, trailing or doubled separators (a builder's group filtered away).
  function trimSeparators(items) {
    const out = [];
    items.forEach((x) => {
      if (x.type === "separator" && (!out.length || out[out.length - 1].type === "separator")) return;
      out.push(x);
    });
    while (out.length && out[out.length - 1].type === "separator") out.pop();
    return out;
  }

  // The W/L readout: the tool, the toolbar Preset list's entries (Default = reset, Auto, the image's presets with
  // their 1-9 keys, the modality's standard ones), invert, linked W/L for this pane.
  // tool / linked false: without the W/L tool item / the linked-W/L item (the pane menu has those elsewhere).
  function windowLevelItems(state, { tool = true, linked = true } = {}) {
    const s = state || {};
    const wl = s.windowLevel || {};
    // A colour image has no window (no readout, so no menu either); a pane without an image neither.
    const can = !!s.imageActive && !!wl.hasWindow;
    const presets = [
      item("wl-default", t("Reset to default"), { key: "0", checkable: true, checked: wl.activeIndex === -1, disabled: !can, action: { wlPreset: -1 } }),
      item("wl-auto", t("Auto"), { key: "A", checkable: true, checked: wl.activeIndex === -3, disabled: !can, action: { wlPreset: -3 } }),
    ];
    const own = [];
    const standard = [];
    (wl.presets || []).forEach((p) => {
      (p.standard ? standard : own).push(item(`wl-preset-${p.index}`, p.label, {
        key: p.index <= 8 ? String(p.index + 1) : "", checkable: true, checked: wl.activeIndex === p.index, disabled: !can, action: { wlPreset: p.index },
      }));
    });
    return joinGroups([
      tool ? [toolItem(s, "window")].filter(Boolean) : [],
      presets, own, standard,
      [item("wl-invert", t("Invert"), { icon: "adjust", checkable: true, checked: wl.invert, disabled: !s.imageActive || s.mprActive, action: { run: "invert" } })],
      linked ? paneAspectItem(s, "linkWindowLevel", "wl-linked", t("Linked W/L for this pane")) : [],
    ]);
  }

  // The Transform submenu's items (rotate / flip / reset, through the toolbar's Transform list).
  function transformItems(disabled) {
    return TRANSFORM_ITEMS.map((entry) => (entry.separator ? { type: "separator" } : {
      type: "item", id: entry.id, label: entry.label(), key: "", icon: null, checkable: false, checked: false, disabled: !!disabled,
      action: { click: entry.selector },
    }));
  }

  // The zoom readout: zoom and pan tools, fit, the native-resolution multiples and true size of the toolbar's zoom
  // panel, reset view, the Transform submenu, linked zoom/pan for this pane. 3D has only its own zoom: tool,
  // reset. The pane menu leaves out the parts it has elsewhere (tools, reset, transform, linked).
  function zoomItems(state, { tools = true, reset = true, linked = true, transform = true } = {}) {
    const s = state || {};
    if (s.pdf) {
      const size = (id, how, label) => item(id, label, { checkable: true, checked: s.pdf.how === how, action: { pdfZoom: how } });
      return joinGroups([
        tools ? [toolItem(s, "zoom"), toolItem(s, "pan")].filter(Boolean) : [],
        [size("zoom-fit-page", "page", t("Fit page")), size("zoom-fit-width", "width", t("Fit width"))],
        [size("zoom-pdf-050", 0.5, t("50% of real size")), size("zoom-pdf-100", 1, t("Real size (100%)")), size("zoom-pdf-200", 2, t("200% of real size"))],
        reset ? [item("zoom-reset", t("Reset view"), { icon: "refresh", action: { run: "resetView" } })] : [],
      ]);
    }
    const z = s.zoom || {};
    const flat = !!s.imageActive && !s.vrActive;
    const native = flat && !!z.native;
    const multiple = (id, m, label) => item(id, label, { checkable: true, checked: z.nativeMultiple === m, disabled: !native, action: { nativeZoom: m } });
    const transformControl = (s.controls || {}).transform;
    return joinGroups([
      tools ? [toolItem(s, "zoom"), toolItem(s, "pan")].filter(Boolean) : [],
      [
        item("zoom-fit", t("Fit to pane"), { checkable: true, checked: z.fit, disabled: !flat, action: { run: "fit" } }),
        multiple("zoom-native-050", 0.5, t("50% of native")),
        multiple("zoom-native-100", 1, t("1:1 native pixels")),
        multiple("zoom-native-200", 2, t("200% of native")),
        item("zoom-true-size", t("True size"), { icon: "resize-horizontal", disabled: !flat || !z.trueSize, action: { run: "trueSize" } }),
      ],
      [
        ...(reset ? [item("zoom-reset", s.vrActive ? t("Reset camera") : t("Reset view"), { icon: "refresh", disabled: !(s.imageActive || s.mprActive), action: { run: "resetView" } })] : []),
        ...(transform && transformControl && transformControl.shown && !s.mprActive
          ? [{ type: "submenu", id: "zoom-transform", label: t("Transform"), icon: "repeat", disabled: !usable(transformControl), items: transformItems(!usable(transformControl)) }]
          : []),
      ],
      linked ? paneAspectItem(s, "linkZoomPan", "zoom-linked", t("Linked zoom/pan for this pane")) : [],
    ]);
  }

  // First / last image and cine of a stack (the image line's moves; the pane menu's Image submenu). Nothing on an
  // MPR / 3D pane (its plane has a depth, not an image index) or a single image.
  function imageNavigationItems(state, { always = false } = {}) {
    const s = state || {};
    if (s.pdf) {
      return s.pdf.pages > 1 ? [
        item("nav-first", t("First page"), { key: "Home", icon: "step-backward", disabled: s.pdf.page === 0, action: { imageEdge: "first" } }),
        item("nav-last", t("Last page"), { key: "End", icon: "step-forward", disabled: s.pdf.page === s.pdf.pages - 1, action: { imageEdge: "last" } }),
      ] : [];
    }
    const n = s.navigation || {};
    const stack = !!n.stack && !s.mprActive;
    if (!stack && !always) return [];
    const moves = [
      item("nav-first", t("First image"), { key: "Home", icon: "step-backward", disabled: !stack || n.atFirst, action: { imageEdge: "first" } }),
      item("nav-last", t("Last image"), { key: "End", icon: "step-forward", disabled: !stack || n.atLast, action: { imageEdge: "last" } }),
    ];
    if (n.multiframe && !s.mprActive) {
      moves.push(item("nav-cine", n.playing ? t("Stop cine") : t("Play cine"), { icon: n.playing ? "stop" : "play", action: { run: "cine" } }));
    }
    return moves;
  }

  // The image line of a stack ("Series 3 · Image 20/117"): scroll tool, first/last image, cine for a multi-frame image,
  // MPR / 3D (open the series in a view), the pane's link group. An MPR / 3D pane's image line opens mprItems.
  function navigationItems(state) {
    const s = state || {};
    if (s.mprActive) return mprItems(s, { hud: true });
    const tools = [toolItem(s, "scroll")].filter(Boolean);
    const views = mprViewItems(mprState(s));
    return joinGroups([
      tools,
      imageNavigationItems(s, { always: true }),
      views.length ? [{ type: "submenu", id: "nav-mpr", label: "MPR / 3D", icon: "globe", disabled: false, items: views }] : [],
      tilesSubmenu(s),
      setItems(s),
      linkItems(s),
    ]);
  }

  // A series that is made of sets of the same slices (series-sets.js): state.sets { count, isWhole }.
  function setItems({ sets }) {
    if (!sets) return [];
    const label = sets.isWhole ? t("Show as {n} sets", { n: sets.count }) : t("Show as one series");
    return [item("series-sets", label, { icon: "object-ungroup", action: { run: "seriesSets", isWhole: !sets.isWhole } })];
  }

  // ---- Tile mode (tile-mode.js): the grid of the pane, in the pane menu and the image line's menu ----
  // state.tiles: { offered (a 2D image pane: not a slide, MPR, 3D or fusion), grid ("1x1" when off) }. Each grid is a
  // checkbox item, ticked on the current one.
  const TILE_GRIDS = Object.freeze([
    { id: "1x1", label: () => t("1×1 (off)") },
    { id: "1x2", label: () => "1×2" },
    { id: "2x2", label: () => "2×2" },
    { id: "3x3", label: () => "3×3" },
    { id: "4x4", label: () => "4×4" },
  ]);

  function tileItems(state) {
    const tiles = (state && state.tiles) || null;
    if (!tiles || !tiles.offered) return [];
    const current = tiles.grid || "1x1";
    return TILE_GRIDS.map((g) => item(`tiles-${g.id}`, g.label(), { checkable: true, checked: current === g.id, action: { tileGrid: g.id } }));
  }

  // The "Tiles" submenu, or nothing where tile mode is not offered.
  function tilesSubmenu(state) {
    const items = tileItems(state);
    return items.length ? [{ type: "submenu", id: "tiles", label: t("Tiles"), icon: "th", disabled: false, items }] : [];
  }

  // ---- MPR / 3D ----

  // A view's name ("" for an unknown one).
  function mprViewLabel(view) {
    switch (view) {
      case "axial": return t("Axial");
      case "coronal": return t("Coronal");
      case "sagittal": return t("Sagittal");
      case "oblique": return t("Oblique");
      case "3d": return "3D";
      default: return "";
    }
  }
  // Slab thickness presets (mm; the toolbar's slider goes 0..50 in 1 mm steps).
  const MPR_SLAB_PRESETS = Object.freeze([0, 2, 5, 10, 20, 40]);
  const MPR_PROJECTIONS = Object.freeze([
    Object.freeze({ id: "mip", label: () => t("Maximum intensity (MIP)"), short: "MIP" }),
    Object.freeze({ id: "minip", label: () => t("Minimum intensity (MinIP)"), short: "MinIP" }),
    Object.freeze({ id: "average", label: () => t("Average (AvgIP)"), short: "AvgIP" }),
  ]);
  // The 3D camera's standard views (volume-view.js VR_CAMERA_SIDES; the toolbar's A/P/L/R/S/I buttons).
  const VR_SIDES = Object.freeze([
    Object.freeze({ id: "anterior", label: () => t("Anterior (front)"), short: "A" }),
    Object.freeze({ id: "posterior", label: () => t("Posterior (back)"), short: "P" }),
    Object.freeze({ id: "left", label: () => t("Patient left"), short: "L" }),
    Object.freeze({ id: "right", label: () => t("Patient right"), short: "R" }),
    Object.freeze({ id: "superior", label: () => t("Superior (head)"), short: "S" }),
    Object.freeze({ id: "inferior", label: () => t("Inferior (feet)"), short: "I" }),
  ]);

  // The MPR / 3D part of a state: state.mpr (readMpr), else what the older state keys say (mprActive, vrActive, ...).
  function mprState(s) {
    if (s && s.mpr) return s.mpr;
    const c = ((s && s.controls) || {}).mpr;
    return { available: usable(c), vrAvailable: !!(s && s.vrAvailable), active: !!(s && s.mprActive), vr: !!(s && s.vrActive) };
  }

  // The views: Axial / Coronal / Sagittal (a plane, or into MPR from the stack), 3D (V), back to the stack.
  function mprViewItems(m) {
    if (!m || (!m.available && !m.active)) return [];
    const views = ["axial", "coronal", "sagittal"].map((v) => item(`mpr-view-${v}`, mprViewLabel(v), {
      checkable: true, checked: m.active && !m.vr && m.view === v, action: { mprView: v },
    }));
    if (m.vrAvailable || m.vr) views.push(item("mpr-view-3d", "3D", { key: "V", checkable: true, checked: m.active && m.vr, action: { mprView: "3d" } }));
    if (m.active) views.push(item("mpr-exit", t("Back to the stack"), { icon: "th-list", action: { run: "exitMpr" } }));
    return views;
  }

  // An MPR plane: slab thickness and projection, reset plane.
  function mprPlaneItems(m) {
    const busy = !!m.building;
    const slab = Math.round(Number(m.slabMm) || 0);
    const projection = MPR_PROJECTIONS.find((p) => p.id === m.projection) || MPR_PROJECTIONS[0];
    return [
      {
        type: "submenu", id: "mpr-slab", label: slab > 0 ? t("Slab: {mm} mm", { mm: slab }) : t("Slab: thin"), icon: "align-justify", disabled: busy,
        items: MPR_SLAB_PRESETS.map((mm) => item(`mpr-slab-${mm}`, mm ? `${mm} mm` : t("Thin plane (0 mm)"), {
          checkable: true, checked: slab === mm, disabled: busy, action: { mprSlab: mm },
        })),
      },
      {
        type: "submenu", id: "mpr-projection", label: slab > 0 ? t("Projection: {projection}", { projection: projection.short }) : t("Projection (needs a slab)"), icon: "filter",
        disabled: busy || slab <= 0,
        items: MPR_PROJECTIONS.map((p) => item(`mpr-projection-${p.id}`, p.label(), {
          checkable: true, checked: p.id === projection.id, disabled: busy || slab <= 0, action: { mprProjection: p.id },
        })),
      },
      item("mpr-reset-plane", t("Reset plane"), { icon: "refresh", disabled: busy, action: { run: "mprResetPlane" } }),
    ];
  }

  // A 3D pane: preset (transfer functions, then the projections), shading, view from, crop, clip, reset camera.
  function mprVolumeItems(m) {
    const busy = !!m.building;
    const presets = m.presets || [];
    const preset = presets.find((p) => p.id === m.presetId);
    const presetItem = (p) => item(`vr-preset-${p.id}`, p.label, { checkable: true, checked: p.id === m.presetId, disabled: busy, action: { vrPreset: p.id } });
    const composite = presets.filter((p) => p.mode === "composite").map(presetItem);
    const projections = presets.filter((p) => p.mode !== "composite").map(presetItem);
    const side = VR_SIDES.find((x) => x.id === m.side);
    const clip = m.clip || {};
    return [
      { type: "submenu", id: "vr-preset", label: preset ? t("Preset: {preset}", { preset: preset.label }) : t("Preset: none"), icon: "tint", disabled: busy || !presets.length, items: joinGroups([composite, projections]) },
      item("vr-shading", t("Shading"), { icon: "certificate", checkable: true, checked: !!m.composite && !!m.shading, disabled: busy || !m.composite, action: { run: "vrShading" } }),
      {
        type: "submenu", id: "vr-camera", label: side ? t("View from: {side}", { side: side.short }) : t("View from: rotated"), icon: "eye-open", disabled: busy,
        items: VR_SIDES.map((x) => item(`vr-camera-${x.id}`, x.label(), { checkable: true, checked: x.id === m.side, disabled: busy, action: { vrCamera: x.id } })),
      },
      { type: "separator" },
      item("vr-crop-edit", t("Crop box…"), { icon: "scissors", disabled: busy, action: { run: "openMprPanel" } }),
      item("vr-crop-reset", t("Reset crop"), { disabled: busy || !m.cropped, action: { run: "vrCropReset" } }),
      item("vr-clip", clip.follow && !clip.source ? t("Clip at the MPR plane (no MPR pane)") : t("Clip at the MPR plane"), {
        checkable: true, checked: !!clip.follow, disabled: busy, action: { run: "vrClip" },
      }),
      item("vr-clip-flip", t("Flip clip side"), { checkable: true, checked: !!clip.follow && !!clip.flip, disabled: busy || !clip.follow, action: { run: "vrClipFlip" } }),
      { type: "separator" },
      item("vr-reset-camera", t("Reset camera"), { icon: "refresh", disabled: busy, action: { run: "resetView" } }),
    ];
  }

  // The MPR / 3D menu. hud (the image line of an MPR / 3D pane): with the rotate tool and the link group, as
  // that line's menu had them; the pane menu has those elsewhere.
  function mprItems(state, { hud = false } = {}) {
    const s = state || {};
    const m = mprState(s);
    const views = mprViewItems(m);
    if (!m.active) return views;
    // MPR's own tool is Rotate (its wheel moves the plane); the toolbar's Scroll is disabled on an MPR / 3D pane.
    const tools = hud ? [toolItem(s, "rotate")].filter(Boolean) : [];
    const settings = m.vr ? mprVolumeItems(m) : mprPlaneItems(m);
    return joinGroups([views, tools, trimSeparators(settings), hud ? linkItems(s) : []]);
  }

  const MPR_DEPTH = (d) => `${d.offsetMm >= 0 ? "+" : ""}${d.offsetMm.toFixed(1)}mm · ${Math.round(d.percent)}%`;

  // The image line of an MPR / 3D pane (readMpr's state): "Axial · Slab 5 mm MIP · +12.0mm · 45%" or
  // "3D · CT Bone · Shaded · Crop · Clip". What sets the view comes first, so a narrow pane's ellipsis cuts the depth.
  // -> { text, title } (null when the pane is not in MPR).
  function mprHudLine(m) {
    if (!m || !m.active) return null;
    const view = mprViewLabel(m.view);
    const parts = [view];
    if (m.vr) {
      if (m.presetLabel) parts.push(m.presetLabel);
      if (m.composite && m.shading) parts.push(t("Shaded"));
      if (m.cropped) parts.push(t("Crop"));
      if (m.clip && m.clip.follow) parts.push(t("Clip"));
    } else {
      const slab = Math.round(Number(m.slabMm) || 0);
      if (slab > 0) {
        const projection = MPR_PROJECTIONS.find((p) => p.id === m.projection) || MPR_PROJECTIONS[0];
        parts.push(t("Slab {mm} mm {projection}", { mm: slab, projection: projection.short }));
      }
      if (m.depth) parts.push(MPR_DEPTH(m.depth));
    }
    const text = parts.filter(Boolean).join(" · ");
    const what = m.vr
      ? t("3D: view, preset, shading, view from, crop, clip, reset camera (click)")
      : t("MPR: view, slab thickness and projection, reset plane (click)");
    return { text, title: `${text}\n${what}` };
  }

  // ---- Slide HUD menus (slide-hud.js): the level in use, the focal plane and the optical path of a whole slide ----
  // state.slide: { levels: [{ scaleX }], pinnedLevel (index or null), focalPlanes, focalPlane, opticalPaths: [{ identifier,
  // description }], opticalPath }. A choice is a checkbox item (aria-checked) like every other ticked list here.
  const choice = (id, label, checked, action) => item(id, label, { checkable: true, checked, action });

  // slide-model.js (the browser's global, or the module under node): the HUD line and this menu share its labels.
  const slideModel = () => root.DVSlideModel || (typeof require === "function" ? require("./slide-model.js") : null);

  function slideLevelItems(state) {
    const slide = (state && state.slide) || null;
    if (!slide || !Array.isArray(slide.levels) || !slide.levels.length) return [];
    const pinned = slide.pinnedLevel == null ? null : Number(slide.pinnedLevel);
    return [
      choice("slide-level-auto", t("Auto"), pinned === null, { run: "slidePinLevel", level: null }),
      ...slide.levels.map((level, i) => choice(`slide-level-${i}`, t("Level {level} ({ratio})", { level: i + 1, ratio: slideModel().levelRatioLabel(level) }), pinned === i, { run: "slidePinLevel", level: i })),
    ];
  }

  function slideFocalItems(state) {
    const slide = (state && state.slide) || null;
    const n = slide ? Number(slide.focalPlanes) || 1 : 1;
    if (n <= 1) return [];
    const current = Number(slide.focalPlane) || 0;
    return Array.from({ length: n }, (_, i) => choice(`slide-focal-${i}`, t("Focal plane {index}/{count}", { index: i + 1, count: n }), current === i, { run: "slideFocalPlane", index: i }));
  }

  function slidePathItems(state) {
    const slide = (state && state.slide) || null;
    const paths = slide && Array.isArray(slide.opticalPaths) ? slide.opticalPaths : [];
    if (paths.length <= 1) return [];
    const current = Number(slide.opticalPath) || 0;
    return paths.map((path, i) => {
      const id = path && path.identifier != null ? path.identifier : String(i + 1);
      const label = path && path.description ? t("Optical path {id}: {description}", { id, description: path.description }) : t("Optical path {id}", { id });
      return choice(`slide-path-${i}`, label, current === i, { run: "slideOpticalPath", index: i });
    });
  }

  // The count of a slide (MeasurementOverlay.countState(): state.count { classes: [{ index, name, n, own, current }],
  // current }): the class new points get, Rename... and Clear for the class in use, Clear all.
  function slideCountItems(state) {
    const count = (state && state.count) || null;
    if (!count || !Array.isArray(count.classes) || !count.classes.length) return [];
    const current = count.classes[count.current] || count.classes[0];
    const own = count.classes.reduce((sum, c) => sum + (Number(c.own) || 0), 0);
    return [
      ...count.classes.map((c) => choice(`count-class-${c.index}`, t("{name} ({n})", { name: c.name, n: c.n }), !!c.current, { run: "countClass", cls: c.index })),
      { type: "separator" },
      item("count-rename", t("Rename {name}…", { name: current.name }), { action: { run: "countRename", cls: current.index } }),
      item("count-clear", t("Clear {name}", { name: current.name }), { disabled: !current.own, action: { run: "countClear", cls: current.index } }),
      item("count-clear-all", t("Clear every class"), { disabled: !own, action: { run: "countClear", cls: null } }),
    ];
  }

  // The slide tray (slide-tray.js): state.slide.tray = { slides: [{ seriesIndex, text, current }], shown }, the slides of the
  // study when the pane shows one and there are 2+. The slide line of the HUD opens these, the pane menu has them as its
  // "Slides" submenu and the toolbar has previous / next and the tray's button: the same controller methods.
  function slideTrayItems(state) {
    const tray = (state && state.slide && state.slide.tray) || null;
    const slides = tray && Array.isArray(tray.slides) ? tray.slides : [];
    if (slides.length < 2) return [];
    const at = slides.findIndex((x) => x.current);
    return joinGroups([
      [
        item("slide-prev", t("Previous slide"), { key: ",", icon: "step-backward", disabled: at <= 0, action: { run: "slideStep", delta: -1 } }),
        item("slide-next", t("Next slide"), { key: ".", icon: "step-forward", disabled: at < 0 || at >= slides.length - 1, action: { run: "slideStep", delta: 1 } }),
      ],
      slides.map((x, i) => choice(`slide-open-${i}`, x.text, !!x.current, { run: "slideOpen", seriesIndex: x.seriesIndex })),
      [choice("slide-tray", t("Show the slide tray"), !!tray.shown, { run: "slideTray" })],
    ]);
  }

  const ONLY = Object.freeze({
    registration: (state) => (state.registration ? registrationItems(state.registration) : []),
    windowLevel: windowLevelItems,
    zoom: zoomItems,
    navigation: navigationItems,
    mpr: (state) => mprItems(state, { hud: true }),
    link: (state) => linkItems(state, { aspects: true }),
    fusion: (state) => (state.fusionLayer ? fusionItems(state.fusionLayer) : []),
    cad: (state) => (state.cad ? cadItems(state.cad) : []),
    objects: (state) => (state.objects ? objectItems(state.objects, state.cad) : []),
    slideLevel: slideLevelItems,
    slideFocal: slideFocalItems,
    slidePath: slidePathItems,
    slideCount: slideCountItems,
    slideTray: slideTrayItems,
    tiles: tileItems,
  });

  // ---- DOM ----------------------------------------------------------------------------------------------------------

  // The toolbar shows/hides controls with jQuery (inline display) and toolbar-overflow.js may tuck one into More tools
  // (data-tb-over, not inline), so `:visible` says nothing about availability: hidden = an inline display:none on the
  // element or an ancestor up to the toolbar row.
  function isHiddenInline(el) {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      if (node.style && node.style.display === "none") return true;
      if (node.id === "patient-info-bar") break;
    }
    return false;
  }

  // The viewer's toolbar is looked up in its own part of the page.
  const toolbarOf = (doc) => (DV.scopeOf ? DV.scopeOf(doc) : doc);

  function readControl(doc, spec) {
    const el = toolbarOf(doc).querySelector(spec.selector);
    const presence = spec.presence ? toolbarOf(doc).querySelector(spec.presence) : el;
    if (!el || !presence) return { shown: false, disabled: true, active: false };
    const li = el.parentElement && el.parentElement.tagName === "LI" ? el.parentElement : null;
    return {
      shown: !isHiddenInline(el) && !isHiddenInline(presence),
      disabled: !!el.disabled || el.classList.contains("disabled") || !!(li && li.classList.contains("disabled")),
      active: el.classList.contains("active"),
    };
  }

  // What the HUD value menus need from the pane itself; every read guarded, a fake pane in a test has little.
  const call = (obj, name, ...args) => (obj && typeof obj[name] === "function" ? obj[name](...args) : undefined);

  // A slide keeps its own invert (ViewportController.isViewInverted); a fake pane in a test has only viewerImageState.
  const inverted = (controller) => (typeof controller.isViewInverted === "function"
    ? !!controller.isViewInverted()
    : !!(controller.viewerImageState && controller.viewerImageState.invert));

  function readWindowLevel(controller) {
    const presets = Array.isArray(controller.windowLevelPresets) ? controller.windowLevelPresets : [];
    return {
      presets: presets.map((p, index) => ({ index, label: p.label, standard: !!p.standard })),
      activeIndex: controller.windowLevelPresetActiveIndex,
      invert: inverted(controller),
      hasWindow: controller.currentWindowCenter != null && controller.currentWindowWidth != null,
    };
  }

  function readZoom(controller) {
    const info = call(controller, "getNativeZoomInfo");
    const state = controller.viewerImageState || {};
    // A slide's zoom is its camera's, not the pane's 2D state.
    const slide = controller.slideViewport && controller.slideViewport.active ? controller.slideViewport : null;
    const near = slide
      ? (m) => Math.abs(slide.nativeMultiple - m) < 0.005 * m
      : (m) => !!info && Math.abs(state.zoom - m / info.fitScale) < 0.005;
    const nativeMultiple = [0.5, 1, 2].find(near);
    return {
      native: !!slide || !!info,
      nativeMultiple: nativeMultiple == null ? null : nativeMultiple,
      fit: slide ? slide.isFitted : state.zoom === 1 && !state.panX && !state.panY,
      trueSize: !!call(controller, "canShowTrueSize"),
    };
  }

  function readSets(controller) {
    const series = controller.selectedSeries;
    return series && series.setCount && controller.studyStore ? { count: series.setCount, isWhole: !series.volumeSlices } : null;
  }

  function readNavigation(controller) {
    if (!call(controller, "isImageSelectionActive")) return { stack: false };
    const images = typeof DV.getSeriesImageInstances === "function" ? DV.getSeriesImageInstances(controller.selectedSeries) : [];
    const frames = Number(call(controller, "getSelectedImageFrameCount")) || 1;
    const time = controller.time && controller.time.steps ? controller.time : null;
    const at = time ? time.place() : null;
    const lastImage = images.length - 1;
    const lastFrame = typeof DV.getFrameCountForInstance === "function" && images[lastImage] ? DV.getFrameCountForInstance(images[lastImage]) - 1 : 0;
    return {
      stack: images.length > 1 || frames > 1,
      atFirst: at ? at.k === 0 : controller.selectedSeriesImageIndex === 0 && !(controller.selectedFrameIndex > 0),
      atLast: at ? at.k === time.scan.slices - 1 : controller.selectedSeriesImageIndex === lastImage && (controller.selectedFrameIndex || 0) >= lastFrame,
      multiframe: frames > 1 || !!(time && time.plays),
      playing: !!controller.playbackTimer,
    };
  }

  // The pane's MPR / 3D state: what mprItems and mprHudLine show.
  function readMpr(controller) {
    const m = controller && controller.mprController;
    const out = {
      available: !!call(controller, "isMprAvailable"),
      vrAvailable: !!call(controller, "isVolumeRenderingAvailable"),
      active: !!(m && m.active),
    };
    if (!out.active) return out;
    out.vr = !!call(m, "isVolumeRendering");
    out.view = out.vr ? "3d" : (typeof m.labelView === "function" ? m.labelView() : m.currentView);
    out.building = !!m.buildingVolume || (typeof m.planesLocked === "function" && m.planesLocked());
    if (!out.vr) {
      out.slabMm = Number(m.slabThicknessMm) || 0;
      out.projection = m.slabProjection || "mip";
      const depth = call(m, "getDepthPosition", { shown: true });
      if (depth) out.depth = { offsetMm: depth.offsetMm, percent: depth.percent };
      return out;
    }
    out.presets = (call(m, "getVolumePresets") || []).map((p) => ({ id: p.id, label: p.label, mode: p.mode }));
    out.presetId = m.vrPreset ? m.vrPreset.id : null;
    out.presetLabel = m.vrPreset ? m.vrPreset.label : null;
    out.composite = !!(m.vrPreset && m.vrPreset.mode === "composite");
    out.shading = !!m.vrShading;
    out.side = typeof DV.vrStandardViewOf === "function" ? DV.vrStandardViewOf(m.rowDir, m.colDir) : null;
    out.cropped = typeof DV.vrIsFullCrop === "function" ? !DV.vrIsFullCrop(m.vrCrop) : false;
    const follow = !!(m.vrClip && m.vrClip.follow);
    out.clip = { follow, flip: !!(m.vrClip && m.vrClip.flip), source: follow && !!call(m, "getVolumeClipSource") };
    return out;
  }

  // The pane's slide viewport state (slideLevelItems, slideFocalItems, slidePathItems), or null when no slide is open.
  function readSlide(controller) {
    const v = controller && controller.slideViewport;
    if (!v || !v.active || !v.slide) return null;
    const slide = v.slide;
    const opticalPaths = slideModel().opticalPathsOf(slide);
    const tray = typeof controller.slideTrayState === "function" ? controller.slideTrayState() : null;
    return {
      tray: tray ? { slides: tray.slides.map((x) => ({ seriesIndex: x.seriesIndex, text: x.text, current: x.current })), shown: !!controller.slideTrayShown } : null,
      levels: slide.levels.map((l) => ({ scaleX: l.scaleX })),
      pinnedLevel: v.pinnedLevel,
      focalPlanes: slideModel().focalPlanesOf(slide, v.opticalPath),
      focalPlane: v.focalPlane,
      opticalPaths,
      opticalPath: v.opticalPath,
    };
  }

  // The pane's tile mode: offered where a grid can be shown (or one is on), and the grid in use.
  function readTiles(controller) {
    const tiles = controller && controller.tileMode;
    const on = !!(tiles && tiles.active);
    return { offered: on || !!call(controller, "tileGridAvailable"), grid: on ? tiles.grid : "1x1" };
  }

  // tileCell: in tile mode, the tile the menu was opened on (-1: none, the first tile). tileMiss: opened in tile mode on no
  // tile (an empty cell or a gap): there is no image to mark, so no key image item (the HUD star still marks the first tile).
  function readState({ grid, controller, ownerDoc, tileCell = -1, tileMiss = false }) {
    const doc = ownerDoc || root.document;
    const controls = {};
    Object.keys(CONTROLS).forEach((id) => { controls[id] = readControl(doc, CONTROLS[id]); });
    const M = root.DVMeasurements;
    const mode = typeof controller.viewerToolMode === "string" && controller.viewerToolMode.startsWith("measure-") ? controller.viewerToolMode.slice(8) : null;
    let keyImage = null;
    if (typeof DV.KeyImages !== "undefined" && DV.KeyImages.isActive() && !tileMiss) {
      if (tileCell >= 0 && typeof DV.KeyImages.markState === "function") {
        // A tile right-clicked: that tile's image (the HUD star is the first tile's).
        keyImage = DV.KeyImages.markState(controller, { cell: tileCell });
      } else {
        // The pane's HUD star (key-images.js refreshStars) already says whether this image can be marked and is.
        const star = controller.$root && controller.$root.find(".hud-key")[0];
        keyImage = { shown: !!star && star.style.display !== "none", marked: !!star && star.classList.contains("is-key") };
      }
    }
    const surface = grid.surfaces && grid.surfaces.get(controller.surfaceId);
    const registration = grid.paneLink && grid.paneLink.registration ? grid.paneLink.registration.menuState(controller) : null;
    const fusion = typeof DV.PaneFusion !== "undefined" && controller.selectedSeries ? DV.PaneFusion.menuState(grid, controller) : null;
    const fusionLayer = typeof DV.PaneFusion !== "undefined" && typeof DV.PaneFusion.layerMenuState === "function" ? DV.PaneFusion.layerMenuState(controller) : null;
    const slidePane = typeof controller._slideOwnsPane === "function" ? controller._slideOwnsPane() : !!(controller.slideViewport && controller.slideViewport.active);
    // A slide pane has its link group too (it links with other slides: docs/viewer.md "Two slides in step").
    const link = grid.paneLink && typeof grid.paneLink.linkState === "function" ? grid.paneLink.linkState(controller) : null;
    return {
      registration,
      fusion,
      fusionLayer,
      cad: DV.cadMarks ? DV.cadMarks.menuState(controller) : null,
      objects: DV.studyObjects && controller.$root ? DV.studyObjects.menuState(controller) : null,
      link,
      mpr: readMpr(controller),
      windowLevel: readWindowLevel(controller),
      zoom: readZoom(controller),
      pdf: call(controller, "_isPdfShown") ? { how: controller._pdfView.how, page: controller._pdfView.pageIndex, pages: controller._pdfView.pageCount() } : null,
      navigation: readNavigation(controller),
      sets: readSets(controller),
      slide: readSlide(controller),
      count: slidePane && controller.measureOverlay && typeof controller.measureOverlay.countState === "function" ? controller.measureOverlay.countState() : null,
      tiles: readTiles(controller),
      controls,
      // A tool the measure panel hides for the pane's kind (ViewportKinds.applyToolbarKind) is not offered here either.
      measureTools: M ? M.TOOL_NAMES.filter((name) => {
        const button = toolbarOf(doc).querySelector(`[data-measure-tool="${name}"]`);
        return !button || button.style.display !== "none"; // its own style: the panel itself is closed most of the time
      }).map((name) => ({ name, label: M.TOOLS[name].label, key: M.TOOLS[name].key })) : [],
      measureMode: mode,
      segmentTools: DV.segmentTools ? DV.segmentTools.items(controller) : [],
      segmentMode: DV.segmentTools ? DV.segmentTools.nameOf(controller.viewerToolMode) : null,
      measureAvailable: typeof controller.isMeasureToolAvailable === "function" ? controller.isMeasureToolAvailable() : false,
      imageActive: typeof controller.isImageSelectionActive === "function" && controller.isImageSelectionActive(),
      mprActive: !!(controller.mprController && controller.mprController.active),
      vrAvailable: typeof controller.isVolumeRenderingAvailable === "function" && controller.isVolumeRenderingAvailable(),
      vrActive: !!(controller.mprController && typeof controller.mprController.isVolumeRendering === "function" && controller.mprController.isVolumeRendering()),
      keyImage,
      canSaveDicom: typeof root.DVStudySave !== "undefined" && root.DVStudySave.isActive() && root.DVStudySave.can("sc"),
      paneCount: surface ? surface.controllers.length : 1,
      maximized: !!(surface && surface.maximized === controller),
    };
  }

  // The cell of `tiles` that shows `image` ({ imageIndex, frameIndex }) now: `hint` (the right-clicked cell) when it still
  // does, else another cell after the grid scrolled under the menu, else -1 (the image left the grid).
  function cellShowing(tiles, image, hint) {
    const shows = (cell) => {
      const position = tiles.cellPosition(cell);
      return !!(position && position.imageIndex === image.imageIndex && position.frameIndex === image.frameIndex);
    };
    if (hint >= 0 && shows(hint)) return hint;
    const count = typeof tiles.cellRects === "function" ? tiles.cellRects().length : 0;
    for (let cell = 0; cell < count; cell++) if (shows(cell)) return cell;
    return -1;
  }

  const contentOf = (controller) => (call(controller, "shownContent") || null);

  // The entries for how the pane shows its series, whatever image it is at. Any other is for the image that was clicked
  // on, or for where the pane is (a registration).
  const FOR_PANE = Object.freeze([
    "measure", "segment", "tileGrid", "fusion", "wlPreset", "nativeZoom", "pdfZoom", "imageEdge", "linkGroup", "linkPanes", "paneAspect",
    "mprView", "mprSlab", "mprProjection", "vrPreset", "vrCamera",
  ]);
  const RUNS_FOR_PANE = new Set([
    "autoWindowLevel", "resetView", "maximize", "invert", "fit", "trueSize", "cine", "toggleVolumeRendering", "exitMpr",
    "mprResetPlane", "openMprPanel", "vrShading", "vrCropReset", "vrClip", "vrClipFlip", "slidePinLevel", "slideFocalPlane",
    "slideOpticalPath", "slideResetAlignment", "countClass", "countRename", "countClear", "slideStep", "slideOpen", "slideTray",
  ]);
  const CLICKS_FOR_IMAGE = new Set([CONTROLS.metadata, CONTROLS.saveImage, CONTROLS.saveImageDicom].map((c) => c.selector));

  function ofImage(action) {
    if (action.click) return CLICKS_FOR_IMAGE.has(action.click);
    if (action.run) return !RUNS_FOR_PANE.has(action.run);
    return !FOR_PANE.some((key) => Object.prototype.hasOwnProperty.call(action, key));
  }

  const imageSopAt = (controller, position) => {
    const image = position && DV.getSeriesImageInstances(controller.selectedSeries)[position.imageIndex];
    return image ? image.sopInstanceUID : null;
  };
  const presetAt = (controller, index) => JSON.stringify((controller.windowLevelPresets || [])[index] || null);
  const registrationOf = (grid) => (grid.paneLink && grid.paneLink.registration) || null;

  // What open() keeps of the pane for perform().
  function holdTarget({ grid, controller, content, tileImage }) {
    return {
      content,
      presets: (controller.windowLevelPresets || []).map((_, i) => presetAt(controller, i)),
      tileSop: tileImage ? imageSopAt(controller, tileImage) : null,
      pair: call(registrationOf(grid), "shownPair", controller),
    };
  }

  // Why an entry of a menu that was opened on `held` may not act on what the pane has now, or "".
  function staleReason(action, { grid, controller, tileImage, held }) {
    if (!held || !held.content) return "";
    const now = contentOf(controller);
    if (now.series !== held.content.series) return t("The pane shows something else than when its menu was opened: nothing was done");
    const image = t("The image changed while the menu was open: nothing was done");
    // A tile's image is looked for in the grid (below), where it still is when the grid has scrolled.
    if (action.run === "keyImage" && tileImage) return imageSopAt(controller, tileImage) === held.tileSop ? "" : image;
    if (ofImage(action) && now.image !== held.content.image) return image;
    if (action.wlPreset >= 0 && presetAt(controller, action.wlPreset) !== held.presets[action.wlPreset]) return image;
    if (action.registration && call(registrationOf(grid), "shownPair", controller) !== held.pair) {
      return t("The panes of this registration changed while the menu was open: nothing was done");
    }
    return "";
  }

  // held: holdTarget's, from when the menu was opened.
  function perform(action, { grid, controller, tileCell = -1, tileImage = null, held = null }) {
    // The menu closed first; if the panes changed meanwhile, the right-clicked pane is no longer the one to act on.
    if (!controller || controller.destroyed || grid.activeController !== controller) return;
    const stale = staleReason(action, { grid, controller, tileImage, held });
    if (stale) {
      DV.setStatusText(stale);
      return;
    }
    if (action.click) {
      // The toolbar lives on the owner page, also for a menu opened on another screen.
      DV.$(action.click).trigger("click");
    } else if (action.extension) {
      DV.viewerExtensions.run(action.extension, controller.win || undefined);
    } else if (action.segment) {
      DV.segmentTools.choose(controller, action.segment, { keep: true });
    } else if (action.measure) {
      // Like the measure panel's tool list: choose, never toggle off.
      if (controller.viewerToolMode !== `measure-${action.measure}`) controller.toggleMeasureTool(action.measure);
    } else if (action.run === "toggleVolumeRendering") {
      if (typeof controller.toggleVolumeRendering === "function") controller.toggleVolumeRendering().catch(() => {});
    } else if (action.run === "autoWindowLevel") {
      if (controller.isImageSelectionActive()) controller.selectWindowLevelPreset(DV.VC_WINDOW_LEVEL_AUTO_INDEX); // eslint-disable-line no-undef
    } else if (action.tileGrid) {
      controller.setTileGrid(action.tileGrid);
    } else if (action.run === "seriesSets") {
      controller.showSets(!action.isWhole);
    } else if (action.run === "slidePinLevel") {
      if (controller.slideViewport) controller.slideViewport.showLevel(action.level);
    } else if (action.run === "slideFocalPlane") {
      if (controller.slideViewport) controller.slideViewport.setFocalPlane(action.index);
    } else if (action.run === "slideOpticalPath") {
      if (controller.slideViewport) controller.slideViewport.setOpticalPath(action.index);
    } else if (action.run === "slideResetAlignment") {
      if (grid.paneLink && typeof grid.paneLink.resetSlideAlignment === "function") grid.paneLink.resetSlideAlignment(controller);
    } else if (action.run === "countClass" || action.run === "countRename" || action.run === "countClear") {
      const overlay = controller.measureOverlay;
      if (!overlay) return;
      if (action.run === "countClass") {
        overlay.setCountClass(action.cls);
        if (controller.viewerToolMode !== "measure-count" && controller.isMeasureToolAvailable()) controller.toggleMeasureTool("count");
      } else if (action.run === "countRename") overlay.promptRenameCountClass(action.cls);
      else overlay.clearCount(action.cls);
    } else if (action.run === "slideStep") {
      controller.stepSlide(action.delta);
    } else if (action.run === "slideOpen") {
      controller.openSlideSeries(action.seriesIndex);
    } else if (action.run === "slideTray") {
      controller.toggleSlideTray();
    } else if (action.run === "resetView") {
      controller.resetView();
    } else if (action.run === "keyImage") {
      // A tile's image, not its cell: the grid may have scrolled while the menu was open.
      let cell = tileCell;
      const tiles = controller.tileMode;
      if (cell >= 0 && tileImage && tiles && tiles.active) {
        cell = cellShowing(tiles, tileImage, tileCell);
        if (cell < 0) {
          if (typeof DV.setStatusText === "function") DV.setStatusText(t("The tile's image is no longer on screen: nothing was marked"));
          return;
        }
      }
      if (typeof DV.KeyImages !== "undefined") DV.KeyImages.toggleActive({ cell });
    } else if (action.run === "maximize") {
      grid.toggleMaximize(controller);
    } else if (action.fusion) {
      if (typeof DV.PaneFusion !== "undefined") {
        Promise.resolve(DV.PaneFusion.perform(action.fusion, grid, controller)).catch((error) => console.error(error));
      }
    } else if (action.cad) {
      Promise.resolve(DV.cadMarks.perform(action.cad, controller)).catch((error) => console.error(error));
    } else if (action.object) {
      Promise.resolve(DV.studyObjects.perform(action.object, controller)).catch((error) => {
        console.error(error);
        DV.setStatusText(t("It can't be shown: {reason}", { reason: (error && error.message) || String(error) }));
      });
    } else if (action.wlPreset != null) {
      controller.selectWindowLevelPreset(action.wlPreset);
    } else if (action.run === "invert") {
      // Through the toolbar's Invert checkbox, so it and the pane stay in step.
      const box = DV.$ ? DV.$("#viewer-invert-toggle") : null;
      if (box && box.length) box.prop("checked", !inverted(controller)).trigger("change");
      else controller.toggleViewerImageInvert();
    } else if (action.run === "fit") {
      controller.fitToPane();
    } else if (action.pdfZoom) {
      controller.setPdfZoom(action.pdfZoom);
    } else if (action.nativeZoom) {
      controller.setZoomToNativeMultiple(action.nativeZoom);
    } else if (action.run === "trueSize") {
      controller.setTrueSize();
    } else if (action.imageEdge) {
      controller.goToImageEdge(action.imageEdge);
    } else if (action.run === "cine") {
      controller.toggleMultiframePlayback();
    } else if (Object.prototype.hasOwnProperty.call(action, "linkGroup")) {
      grid.setPaneLinkGroup(controller, action.linkGroup);
    } else if (action.linkPanes) {
      grid.linkPanesBy(action.linkPanes);
    } else if (action.paneAspect) {
      const link = grid.paneLink;
      if (link) link.setPaneAspect(controller, action.paneAspect, !link.paneAspect(controller, action.paneAspect));
    } else if (action.mprView) {
      Promise.resolve(controller.setMprView(action.mprView)).catch((error) => console.error(error));
    } else if (action.run === "exitMpr") {
      controller.exitMpr();
    } else if (action.mprSlab != null) {
      controller.setMprSlabThickness(action.mprSlab);
    } else if (action.mprProjection) {
      controller.setMprSlabProjection(action.mprProjection);
    } else if (action.run === "mprResetPlane") {
      controller.resetMprPlane();
    } else if (action.vrPreset) {
      controller.setVolumePreset(action.vrPreset);
    } else if (action.run === "vrShading") {
      controller.setVolumeShading(!controller.mprController.vrShading);
    } else if (action.vrCamera) {
      controller.setVolumeCameraSide(action.vrCamera);
    } else if (action.run === "vrCropReset") {
      controller.resetVolumeCrop();
    } else if (action.run === "openMprPanel") {
      controller.openMprPanel();
    } else if (action.run === "vrClip") {
      controller.setVolumeClip({ follow: !controller.mprController.vrClip.follow });
    } else if (action.run === "vrClipFlip") {
      controller.setVolumeClip({ flip: !controller.mprController.vrClip.flip });
    } else if (action.registration) {
      if (grid.paneLink && grid.paneLink.registration) {
        Promise.resolve(grid.paneLink.registration.perform(action.registration, controller)).catch((error) => console.error(error));
      }
    }
  }

  // subs: the open submenus, outermost first ({ menu, parent row }); a submenu's row can open the next level.
  let current = null; // { doc, win, menu, subs, ctx, cleanup, opener }

  function isOpen() {
    return !!current;
  }

  function close() {
    if (!current) return;
    const c = current;
    current = null;
    c.cleanup.forEach((fn) => { try { fn(); } catch (_) { /* a closed window */ } });
    if (c.menu && c.menu.parentNode) c.menu.parentNode.removeChild(c.menu);
    c.subs.forEach((sub) => { if (sub.menu.parentNode) sub.menu.parentNode.removeChild(sub.menu); });
  }

  function enabledItems(menu) {
    return Array.from(menu.querySelectorAll(":scope > .vp-ctx-item:not([aria-disabled='true'])"));
  }

  // The viewer is laid out for a phone (layout-state.js PhoneLayout): only in its own document.
  function onPhone(doc) {
    return doc === root.document && typeof DV.isPhone === "function" && DV.isPhone();
  }

  function el(doc, tag, className, text) {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function renderMenu(doc, items, { submenu = false } = {}) {
    const menu = el(doc, "div", submenu ? "vp-ctx-menu vp-ctx-submenu" : "vp-ctx-menu");
    menu.setAttribute("role", "menu");
    items.forEach((item) => {
      if (item.type === "separator") {
        const sep = el(doc, "div", "vp-ctx-sep");
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
        return;
      }
      const row = el(doc, "div", item.isNote ? "vp-ctx-item vp-ctx-note" : "vp-ctx-item");
      row.tabIndex = -1;
      row.setAttribute("role", item.checkable ? "menuitemcheckbox" : "menuitem");
      if (item.checkable) row.setAttribute("aria-checked", String(!!item.checked));
      if (item.disabled) row.setAttribute("aria-disabled", "true");
      const mark = el(doc, "span", "vp-ctx-mark");
      if (item.checked) mark.appendChild(el(doc, "span", "glyphicon glyphicon-ok"));
      else if (item.icon) mark.appendChild(el(doc, "span", `glyphicon glyphicon-${item.icon}`));
      mark.setAttribute("aria-hidden", "true");
      row.appendChild(mark);
      if (item.look) row.appendChild(el(doc, "i", `fas fa-${item.look} vp-ctx-look`)).setAttribute("aria-hidden", "true");
      const label = row.appendChild(el(doc, "span", "vp-ctx-label", item.label));
      if (item.look || item.isNote) Object.assign(label, { dir: "auto", title: item.label }); // a file's own words, of any length
      if (item.type === "submenu") {
        row.setAttribute("aria-haspopup", "menu");
        row.setAttribute("aria-expanded", "false");
        const caret = el(doc, "span", "vp-ctx-key glyphicon glyphicon-triangle-right");
        caret.setAttribute("aria-hidden", "true");
        row.appendChild(caret);
      } else if (item.key) {
        row.appendChild(el(doc, "span", "vp-ctx-key", item.key));
      }
      row._vpItem = item;
      menu.appendChild(row);
    });
    return menu;
  }

  // The focus on a row scrolls the menu to it, and nothing else: the browser would scroll the host's page too, with the
  // pane in it, and that closes the menu.
  function focusRow(row) {
    row.focus({ preventScroll: true });
    DV.reveal(row);
  }

  // How deep `menu` is: 0 the menu itself, n the n-th open submenu, -1 not open.
  function menuLevel(menu) {
    if (!current) return -1;
    if (menu === current.menu) return 0;
    const at = current.subs.findIndex((sub) => sub.menu === menu);
    return at < 0 ? -1 : at + 1;
  }

  // Closes the submenus deeper than `level` (0 = every submenu); focusParent: the row that opened the outermost one
  // closed gets the focus back.
  function closeSubmenusBelow(level, { focusParent = false } = {}) {
    if (!current) return;
    let parent = null;
    while (current.subs.length > level) {
      const sub = current.subs.pop();
      if (sub.menu.parentNode) sub.menu.parentNode.removeChild(sub.menu);
      sub.parent.setAttribute("aria-expanded", "false");
      sub.parent.classList.remove("vp-ctx-open");
      parent = sub.parent;
    }
    if (focusParent && parent) focusRow(parent);
  }

  function openSubmenu(row, { focusFirst = false } = {}) {
    if (!current) return;
    const item = row._vpItem;
    if (!item || item.type !== "submenu" || item.disabled) return;
    const level = menuLevel(row.parentNode);
    if (level < 0) return;
    const open = current.subs[level];
    if (open && open.parent === row) {
      if (focusFirst) focusStart(open.menu);
      return;
    }
    closeSubmenusBelow(level);
    const sub = renderMenu(current.doc, item.items, { submenu: true });
    // On a phone the submenu is a sheet in the menu's place (app/css/phone.css): its first row goes back.
    if (onPhone(current.doc)) {
      const back = el(current.doc, "div", "vp-ctx-item vp-ctx-back");
      back.tabIndex = -1;
      back.setAttribute("role", "menuitem");
      const mark = back.appendChild(el(current.doc, "span", "vp-ctx-mark"));
      mark.appendChild(el(current.doc, "span", "glyphicon glyphicon-chevron-left"));
      mark.setAttribute("aria-hidden", "true");
      back.appendChild(el(current.doc, "span", "vp-ctx-label", item.label));
      back.setAttribute("aria-label", t("Back from {menu}", { menu: item.label }));
      back._vpItem = { type: "back" };
      sub.prepend(back);
    }
    wireMenu(sub);
    DV.layerOf(current.doc).appendChild(sub);
    current.subs.push({ menu: sub, parent: row });
    row.setAttribute("aria-expanded", "true");
    row.classList.add("vp-ctx-open");
    // To the right of the parent row, or to its left when there is no room on the right.
    const r = row.getBoundingClientRect();
    const w = sub.getBoundingClientRect().width;
    const x = r.right + w + 4 > DV.seenBox(current.doc).right ? r.left - w : r.right;
    DV.placeAt(sub, x, r.top - 3);
    if (focusFirst) focusStart(sub);
  }

  function activate(row) {
    if (!current || !row || !row._vpItem) return;
    const item = row._vpItem;
    if (item.disabled) return;
    if (item.type === "back") return closeSubmenusBelow(menuLevel(row.parentNode) - 1, { focusParent: true });
    if (item.type === "submenu") return openSubmenu(row, { focusFirst: true });
    const ctx = current.ctx;
    close();
    perform(item.action, ctx);
  }

  function moveFocus(menu, delta) {
    const list = enabledItems(menu);
    if (!list.length) return;
    const at = list.indexOf(menu.getRootNode().activeElement);
    const next = at < 0 ? (delta > 0 ? 0 : list.length - 1) : (at + delta + list.length) % list.length;
    focusRow(list[next]);
  }

  function wireMenu(menu) {
    const isSub = menu.classList.contains("vp-ctx-submenu");
    menu.addEventListener("mousedown", (event) => {
      // Keeps focus in the menu and stops the press reaching the pane (a tool drag) or the outside-press close.
      event.preventDefault();
      event.stopPropagation();
    });
    menu.addEventListener("contextmenu", (event) => event.preventDefault());
    menu.addEventListener("click", (event) => {
      const row = event.target.closest(".vp-ctx-item");
      if (row) activate(row);
    });
    // mousemove, not mouseover: the browser sends that one for a mouse at rest too, as soon as something else is under
    // it. On a touch screen it would close the submenu that a tap has just opened.
    menu.addEventListener("mousemove", (event) => {
      // A phone's menu has no hover: a tap opens a submenu (in the menu's place).
      if (onPhone(menu.ownerDocument)) return;
      const row = event.target.closest(".vp-ctx-item");
      if (!current || current.hovered === row) return;
      current.hovered = row;
      if (!row) return;
      if (row.getAttribute("aria-disabled") !== "true") focusRow(row);
      // A submenu row opens its submenu; any other row closes what this menu's rows opened.
      if (row._vpItem && row._vpItem.type === "submenu") openSubmenu(row);
      else closeSubmenusBelow(Math.max(0, menuLevel(menu)));
    });
    menu.addEventListener("keydown", (event) => {
      // Handled here and stopped: the viewer's document-level shortcuts (arrows step images, Esc cancels a drawing)
      // must not also act while the menu has the keyboard.
      const row = event.target.closest(".vp-ctx-item");
      let handled = true;
      if (event.key === "ArrowDown") moveFocus(menu, 1);
      else if (event.key === "ArrowUp") moveFocus(menu, -1);
      else if (event.key === "Home" || event.key === "End") {
        const list = enabledItems(menu);
        if (list.length) focusRow(list[event.key === "Home" ? 0 : list.length - 1]);
      }
      else if (event.key === "ArrowRight") { if (row && row._vpItem && row._vpItem.type === "submenu") openSubmenu(row, { focusFirst: true }); }
      else if (event.key === "ArrowLeft") { if (isSub) closeSubmenusBelow(menuLevel(menu) - 1, { focusParent: true }); }
      else if (event.key === "Escape") {
        if (isSub) closeSubmenusBelow(menuLevel(menu) - 1, { focusParent: true });
        else {
          // A menu opened from a HUD value gives the keyboard back to it.
          const opener = current && current.opener;
          close();
          if (opener && opener.isConnected && typeof opener.focus === "function") opener.focus({ preventScroll: true });
        }
      }
      else if (event.key === "Enter" || event.key === " ") { if (row) activate(row); }
      else if (event.key === "Tab") close();
      else handled = false;
      if (handled) {
        event.preventDefault();
        event.stopPropagation();
      } else {
        // Any other key (a tool hotkey) goes on to the viewer; the menu would be stale after it.
        close();
      }
    });
  }

  /**
   * Opens the menu for `controller` (already the grid's active pane) at the cursor, in the pane's own document.
   * Returns false when there is nothing to show.
   */
  // only: "registration" opens just the pane's Registration menu (a click on its HUD line); "windowLevel",
  // "zoom", "navigation" and "link" the menu of that HUD value. opener: the HUD button (Escape focuses it
  // again); anchor "above": the menu's bottom edge at clientY (a value at the pane's bottom edge); alignRight: its right
  // edge at anchorRight. content: the pane's shownContent() when it was asked for, if that was earlier.
  function open({ grid, controller, clientX, clientY, only, opener = null, anchor = "below", alignRight = false, anchorRight = null, content = null }) {
    close();
    if (!grid || !controller) return false;
    const now = contentOf(controller);
    if (content && content.series !== now.series) return false;
    const doc = controller.doc || root.document;
    const win = controller.win || doc.defaultView || root;
    // The thumbnails' key-image menu (key-images.js) is the other custom menu: only one shows.
    if (DV.$) DV.$(".kis-menu").remove();
    // The pane menu on a tile (a right-click in tile mode) acts on that tile: its key image item marks the tile's image.
    const tiles = controller.tileMode;
    const tileCell = !only && tiles && tiles.active && typeof tiles.cellAtClient === "function" ? tiles.cellAtClient(clientX, clientY) : -1;
    const tileMiss = !only && !!(tiles && tiles.active) && tileCell < 0;
    const state = readState({ grid, controller, ownerDoc: root.document, tileCell, tileMiss });
    const all = only ? (ONLY[only] ? ONLY[only](state) : []) : buildItems(state);
    const items = DV.viewerConfig ? DV.viewerConfig.menuItems(all) : all;
    const added = !only && DV.viewerExtensions ? DV.viewerExtensions.menuItems() : [];
    if (added.length && items.length) items.push({ type: "separator" });
    items.push(...added);
    if (!items.length) return false;

    const menu = renderMenu(doc, items);
    // The image of that tile, kept with the cell: the item acts on the image even if the grid scrolls under the menu.
    const tileImage = tileCell >= 0 ? tiles.cellPosition(tileCell) : null;
    const held = holdTarget({ grid, controller, content: content || now, tileImage });
    current = { doc, win, menu, subs: [], ctx: { grid, controller, tileCell, tileImage, held }, cleanup: [], opener };
    wireMenu(menu);
    DV.layerOf(doc).appendChild(menu);
    const size = menu.getBoundingClientRect();
    const x = alignRight && Number.isFinite(anchorRight) ? anchorRight - size.width : clientX;
    const y = anchor === "above" ? clientY - size.height : clientY;
    DV.placeAt(menu, x, y);

    const listen = (target, type, fn, opts) => {
      target.addEventListener(type, fn, opts);
      current.cleanup.push(() => target.removeEventListener(type, fn, opts));
    };
    const inside = (target) => !!(target && target.closest && target.closest(".vp-ctx-menu"));
    listen(doc, "mousedown", (event) => { if (!inside(event.target)) close(); }, true);
    listen(doc, "wheel", (event) => { if (!inside(event.target)) close(); }, { capture: true, passive: true });
    // Only what the pane is in: that takes the pane from under the pointer. Not the sidebar, which glides to the series of
    // a pane that the right click has just made active. Nor a scroll from just before the click, whose event comes a frame
    // later: the pane is where it was when the menu opened. The way up goes out of a web component the viewer is in.
    const pane = controller.$root && controller.$root[0];
    const place = () => {
      const { left, top } = pane.getBoundingClientRect();
      return `${left} ${top}`;
    };
    const opened = pane && place();
    const isIn = (el) => {
      let node = pane;
      while (node && node !== el) node = node.parentNode || node.host;
      return !!node;
    };
    listen(doc, "scroll", (event) => { if (!pane || (isIn(event.target) && place() !== opened)) close(); }, true);
    listen(win, "resize", () => close());
    listen(win, "blur", () => close());
    let frame = null;
    const watch = () => {
      if (controller.destroyed || contentOf(controller).series !== held.content.series) return close();
      frame = win.requestAnimationFrame(watch);
    };
    if (held.content) watch();
    current.cleanup.push(() => win.cancelAnimationFrame(frame));

    focusStart(menu);
    return true;
  }

  // The keyboard's place in a menu that opens: its first row; on a phone or a tablet the menu itself, as no row is
  // chosen by a finger yet (a focused row is drawn chosen).
  function focusStart(menu) {
    const doc = menu.ownerDocument;
    if (onPhone(doc) || (doc === root.document && typeof DV.isTouchLayout === "function" && DV.isTouchLayout())) {
      menu.tabIndex = -1;
      menu.focus({ preventScroll: true });
      return;
    }
    const first = enabledItems(menu)[0];
    if (first) focusRow(first);
  }

  return {
    CONTROLS, buildItems, registrationItems, windowLevelItems, zoomItems, navigationItems, linkItems, fusionItems, readState, perform, isHiddenInline,
    mprItems, mprHudLine, readMpr, imageNavigationItems, MPR_SLAB_PRESETS,
    slideLevelItems, slideFocalItems, slidePathItems, slideCountItems, slideTrayItems,
    open, close, isOpen,
    // What open({ only }) shows for a HUD value, from a state (tests).
    onlyItems: (only, state) => (ONLY[only] ? ONLY[only](state || {}) : []),
  };
});
