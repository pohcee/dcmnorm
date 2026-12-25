/**
 * PaneLinkController - cross-pane linking: crosshair/reference lines, and linked
 * scroll/window-level/zoom-pan, across every pane currently in a ViewportGrid's layout. One
 * instance owned by ViewportGrid (this.paneLink) - mirrors MprController's own "separate composed
 * class, not folded into the owner" convention, just composed into the GRID instead of a single
 * pane, since linking is inherently a cross-pane concept.
 *
 * `enabled` is the grid-wide switch and the four `link*` flags the aspects that stay linked. Which panes link
 * with which is each pane's link GROUP: "A", "B" or "C" (PLC_LINK_GROUPS), or null = not linked. Every
 * pane starts in A (one group = Link as it always was) and a new hanging puts them all back there
 * (resetPaneLinks); a reader moves a pane with its HUD link chip / image line / right-click menu, L, or the
 * Link panel's "By plane" (groupByPlane: one group per plane, e.g. the axial current+prior in A and the
 * sagittal pair in B, so scrolling the sagittals never moves the axials). Within a group everything links as
 * before; scroll, W/L, zoom/pan and the crosshair point never cross groups. Reference lines do (they show
 * where another linked pane's slice is, they move nothing); a pane out of the link (null) neither draws nor
 * sends any and has no color tag. A pane may also opt out of W/L or zoom/pan linking on its own
 * (setPaneAspect, its HUD W/L and zoom menus) while it keeps the rest. Registration is not membership: a pane
 * out of the link keeps its registration and uses it again when it rejoins. Session only, in memory. Sync is anatomic-POSITION based (patient/LPS
 * millimeters via pane-link-geometry.js) between panes that share a coordinate system - the same
 * FrameOfReferenceUID, or two frames the frame graph (`registry`, frame-registry.js) has a
 * transform between - and by relative stack position, with nothing drawn, between any others
 * (mammography/tomo views, an unregistered prior): plgPanesComparable decides, per pair of
 * panes, and hands back the source->target matrix every consumer applies at one point (_relation):
 * scroll targets, reference-line bases, crosshair points and the zoom/pan centre.
 *
 * Registration itself (stored, DICOM REG, automatic estimate, capture on link, manual adjust,
 * rigid, "Use scanner coordinates") is PaneRegistration (registration-controller.js), owned here
 * as `registration`; it fills `registry` and asks for a refresh when an edge changes.
 *
 * The crosshair is a point, not a jump: the last clicked/dragged patient point is kept
 * per linked group (`crosshairs`, one entry per set of mutually comparable panes) and drawn as a
 * crosshair marker in every pane of that group; scrolling a pane of the group moves the point's
 * depth onto that pane's new slice and keeps its in-plane position. Cleared when Link or its
 * crosshair aspect turns off, and when the study or the hanging changes (clearCrosshair).
 *
 * Slides (docs/viewer.md "Two slides in step"): a pane showing a whole slide is in a link group like any other, but it
 * links only with other slide panes, and only their view: centre, zoom and rotation, under the zoom/pan aspect (global
 * and per pane). A slide never sends to or takes anything from a pane of other images (no scroll, W/L, crosshair or
 * reference line either way), and the other panes link among themselves exactly as before. The mapping is slide-link.js's
 * (micrometres, or the slide's width without PixelSpacing), with each pair's offset (`slideOffsets`, by the two base
 * SOP Instance UIDs, session only): a slide moved alone (Alt held: detail.alone of the "slide-view" interaction) does not
 * move the others, and the new relative position is that pair's offset; resetSlideAlignment drops a pane's offsets.
 *
 * Every ViewportController fires onInteraction(controller, kind, detail) at its own natural
 * "the user just changed something" points (see viewport-controller.js) - handlePaneInteraction
 * is the single entry point that reacts to those. Applying a computed update to another pane goes
 * through that pane's own `_applyingLinkedUpdate` reentrancy guard (_guardApply below) so applying
 * a linked update never itself re-broadcasts.
 */
(function (DV) {
// The viewer's i18n.js; a test that runs this file by itself has none: English.
const plcFill = (s, p) => s.replace(/\{(\w+)\}/g, (a, k) => (p && k in p ? String(p[k]) : a));
const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n
  : typeof require === "function" ? require("./i18n.js")
    : { t: plcFill, tn: (one, other, n, p) => plcFill(n === 1 ? one : other, { ...p, n }) };
const PLC_LINK_GROUPS = Object.freeze(["A", "B", "C"]);
const PLC_PANE_ASPECTS = Object.freeze(["linkWindowLevel", "linkZoomPan"]);

class PaneLinkController {
  constructor(grid) {
    this.grid = grid;
    this.enabled = false;
    this.linkCrosshair = true;
    this.linkScroll = true;
    this.linkWindowLevel = true;
    this.linkZoomPan = true;
    // [{ point, source, descriptor }]: the crosshair point, the pane it was placed or last moved
    // in, and that pane's plgPaneLinkDescriptor at the time (what decides who shares it).
    this.crosshairs = [];
    // Reference lines: only those of `lineSource`, the pane last scrolled or last clicked with the crosshair (null
    // until there is one, and again when it leaves the link: the active pane's), unless `linesFromEveryPane` (the Link
    // panel's choice). Panes of parallel planes draw nothing of each other.
    this.lineSource = null;
    this.linesFromEveryPane = false;
    // The frame graph and what fills it. PaneRegistration is absent in tests that load only
    // the geometry: the registry then holds whatever a test puts in it.
    // Per pane: its link group (absent = "A"; null = not linked) and the aspects it opted out of.
    this.paneGroups = new WeakMap();
    this.paneAspectsOff = new WeakMap();
    // Two slides in step: pair key (DVSlideLink.pairKey) -> the offset of the pair's second slide against its first.
    this.slideOffsets = new Map();
    this.registry = new DV.FrameRegistry();
    this.registration = typeof DV.PaneRegistration !== "undefined" ? new DV.PaneRegistration(this) : null;
    this.registry.onChange(() => {
      if (!this._refreshing) this.refreshOverlays();
    });
  }

  // The grid is going away (ViewportGrid.destroy).
  destroy() {
    if (this.registration && typeof this.registration.close === "function") this.registration.close();
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    if (!this.enabled) {
      this.crosshairs = [];
      this.lineSource = null;
    }
    if (this.registration) this.registration.linkChanged(this.enabled);
    this.refreshOverlays();
  }

  setAspect(name, value) {
    if (!["linkCrosshair", "linkScroll", "linkWindowLevel", "linkZoomPan"].includes(name)) return;
    this[name] = !!value;
    if (name === "linkCrosshair" && !this[name]) this.crosshairs = [];
    this.refreshOverlays();
  }

  // Every pane's reference line in every other pane (true), or only the line of the pane last scrolled or clicked.
  setLinesFromEveryPane(on) {
    this.linesFromEveryPane = !!on;
    this.refreshOverlays();
  }

  // ---- Link groups ----

  // A slide pane (it shows a slide, or its selected series is one whose slide is still loading or could not open) links
  // only with other slide panes, and only their view (docs/viewer.md "Two slides in step").
  _slidePane(controller) {
    return !!(controller && ((controller.slideViewport && controller.slideViewport.active) || (typeof controller._slideOwnsPane === "function" && controller._slideOwnsPane())));
  }

  groupOf(controller) {
    return this.paneGroups.has(controller) ? this.paneGroups.get(controller) : PLC_LINK_GROUPS[0];
  }

  // A pane that takes part in position linking (scroll, crosshair, reference lines): linked, and not a slide.
  _positionPane(controller) {
    return this.isPaneLinked(controller) && !this._slidePane(controller);
  }

  // Whether the pane takes part in linking at all right now.
  isPaneLinked(controller) {
    return this.enabled && this.groupOf(controller) != null;
  }

  // group: "A" | "B" | "C" | null (not linked). A crosshair point placed in the pane stays with its old group's panes.
  setPaneGroup(controller, group) {
    const next = group == null ? null : PLC_LINK_GROUPS.includes(group) ? group : null;
    if (group != null && next == null) return;
    if (this.groupOf(controller) === next) return;
    this.paneGroups.set(controller, next);
    this.crosshairs = this.crosshairs.filter((entry) => entry.source !== controller);
    this.refreshOverlays();
  }

  // A -> B -> C -> not linked -> A (the L key). -> the new group.
  cyclePaneGroup(controller) {
    const order = [...PLC_LINK_GROUPS, null];
    const next = order[(order.indexOf(this.groupOf(controller)) + 1) % order.length];
    this.setPaneGroup(controller, next);
    return next;
  }

  // Every pane in one group (A); per-pane aspects stay as they are.
  linkAllPanes() {
    this.paneGroups = new WeakMap();
    this.crosshairs = [];
    this.refreshOverlays();
  }

  // Every pane in A, every per-pane aspect back on: Link as it was before . A new hanging starts here.
  resetPaneLinks() {
    this.paneGroups = new WeakMap();
    this.paneAspectsOff = new WeakMap();
    this.crosshairs = [];
    this.refreshOverlays();
  }

  // One group per plane, in pane order: the first plane seen (axial, coronal or sagittal by the plane's dominant
  // normal axis, so a slightly oblique stack counts as its plane) takes A, the next B, then C. A pane with no plane
  // (a radiograph, mammogram, PDF, 3D, an empty pane) goes to A. -> { [plane]: group }.
  groupByPlane() {
    const planes = {};
    this.paneGroups = new WeakMap();
    this.grid.controllers.forEach((controller) => {
      const plane = plcPlaneOf(DV.plgResolvePaneBasis(controller));
      if (!plane) return this.paneGroups.set(controller, PLC_LINK_GROUPS[0]);
      if (!planes[plane]) planes[plane] = PLC_LINK_GROUPS[Math.min(Object.keys(planes).length, PLC_LINK_GROUPS.length - 1)];
      this.paneGroups.set(controller, planes[plane]);
    });
    this.crosshairs = [];
    this.refreshOverlays();
    return planes;
  }

  // A per-pane aspect (linkWindowLevel, linkZoomPan): on unless the pane opted out. The grid-wide aspect still has to
  // be on for it to link.
  paneAspect(controller, name) {
    const off = this.paneAspectsOff.get(controller);
    return !(off && off.has(name));
  }

  setPaneAspect(controller, name, on) {
    if (!PLC_PANE_ASPECTS.includes(name)) return;
    const off = new Set(this.paneAspectsOff.get(controller) || []);
    if (on) off.delete(name);
    else off.add(name);
    this.paneAspectsOff.set(controller, off);
  }

  // The other panes `source` links with for `aspect` (a link* name, or null for position/crosshair, which group
  // membership alone decides): same group, and for a per-pane aspect both panes have it on. A slide pane's peers are
  // slide panes, any other pane's are not.
  _peers(source, aspect = null) {
    const group = this.groupOf(source);
    if (group == null) return [];
    const perPane = aspect && PLC_PANE_ASPECTS.includes(aspect);
    if (perPane && !this.paneAspect(source, aspect)) return [];
    const slide = this._slidePane(source);
    return this.grid.controllers.filter((c) => c !== source && this.groupOf(c) === group && this._slidePane(c) === slide
      && (!perPane || this.paneAspect(c, aspect)));
  }

  // What the pane's HUD link chip and menus show (null: Link off or a single pane, no chip).
  // -> { enabled, group, groups, paneCount, aspects: { linkWindowLevel: { all, pane }, linkZoomPan: { all, pane } },
  //      slide: null, or on a slide pane { peers (slide panes it links with now), offset (one of them is offset) } }
  linkState(controller) {
    const aspects = {};
    PLC_PANE_ASPECTS.forEach((name) => { aspects[name] = { all: !!this[name], pane: this.paneAspect(controller, name) }; });
    const slide = this._slidePane(controller) ? { peers: this._slidePeers(controller).length, offset: this.hasSlideOffset(controller) } : null;
    return {
      enabled: this.enabled,
      group: this.groupOf(controller),
      groups: PLC_LINK_GROUPS.slice(),
      paneCount: this.grid.controllers.length,
      aspects,
      slide,
    };
  }

  // The chip's text and tooltip, or null to hide it.
  hudLinkFor(controller) {
    if (!this.enabled || this.grid.controllers.length < 2) return null;
    const group = this.groupOf(controller);
    const plain = !!(DV.viewerConfig && DV.viewerConfig.toolOff("link"));
    if (group == null) {
      return { text: t("Not linked"), group: null, title: plain ? t("This pane is not linked: it scrolls, windows and zooms on its own")
        : t("This pane is not linked: it scrolls, windows and zooms on its own (click to link it, L cycles)") };
    }
    const peers = this._peers(controller).length;
    const linked = peers ? tn("linked with {n} other pane", "linked with {n} other panes", peers) : t("no other pane in this group");
    const title = plain ? t("Link group {group}: {linked}", { group, linked }) : t("Link group {group}: {linked} (click to choose, L cycles)", { group, linked });
    // A slide placed by hand against another: said on the chip, and how to undo it.
    if (this._slidePane(controller) && this.hasSlideOffset(controller)) {
      return {
        text: t("{group} · offset", { group }),
        group,
        title: `${title}\n${t("This slide was moved by hand against the slides it is linked with (Alt+drag or Alt+wheel); Reset slide alignment in this menu matches them again")}`,
      };
    }
    return { text: group, group, title };
  }

  // ---- Two slides in step ----

  // The slide panes `controller` moves with now: Link on, its group, zoom/pan linked for both, both slides open.
  _slidePeers(controller) {
    if (!this.enabled || !this.linkZoomPan || !this._slidePane(controller) || !this._slideInfo(controller)) return [];
    return this._peers(controller, "linkZoomPan").filter((c) => this._slideInfo(c));
  }

  _slideInfo(controller) {
    const sv = controller && controller.slideViewport;
    return sv && sv.active && sv.camera ? sv.linkInfo : null;
  }

  // The offset of `to`'s slide against `from`'s (DVSlideLink: zero when none was set).
  _slideOffset(from, to) {
    const L = DV.slideLink();
    const { key, forward } = L.pairKey(from.sop, to.sop);
    const stored = this.slideOffsets.get(key);
    if (!stored) return L.ZERO_OFFSET;
    return forward ? stored : L.invertOffset(stored);
  }

  _setSlideOffset(from, to, offset) {
    const L = DV.slideLink();
    const { key, forward } = L.pairKey(from.sop, to.sop);
    const stored = forward ? offset : L.invertOffset(offset);
    if (L.isZeroOffset(stored, L.pairMode(from, to))) this.slideOffsets.delete(key);
    else this.slideOffsets.set(key, stored);
  }

  // Whether the slide of the pane is offset against one it links with now.
  hasSlideOffset(controller) {
    const info = this._slideInfo(controller);
    if (!info || !DV.slideLink) return false;
    const L = DV.slideLink();
    return this._slidePeers(controller).some((peer) => {
      const other = this._slideInfo(peer);
      return other && other.sop !== info.sop && this.slideOffsets.has(L.pairKey(info.sop, other.sop).key);
    });
  }

  // The source slide's view moved ("slide-view"): its peers follow it, or, moved alone, the pairs keep the new offset.
  _slideViewChanged(source, detail) {
    const peers = this._slidePeers(source);
    if (!peers.length) return;
    if (detail && detail.alone) {
      const L = DV.slideLink();
      const from = this._slideInfo(source);
      const camera = source.slideViewport.camera;
      peers.forEach((peer) => {
        const to = this._slideInfo(peer);
        if (to.sop === from.sop) return; // the same slide twice: nothing to offset
        this._setSlideOffset(from, to, L.offsetBetween(from, camera, to, peer.slideViewport.camera, this._slideOffset(from, to)));
      });
      [source, ...peers].forEach((c) => {
        if (typeof c.setLinkGroupHud === "function") c.setLinkGroupHud(this.hudLinkFor(c));
      });
      return;
    }
    this._followSlide(source, peers);
  }

  // Moves each target slide to where the source's view maps (its tiles are requested as for any view change).
  _followSlide(source, targets) {
    const L = DV.slideLink();
    const from = this._slideInfo(source);
    const camera = source.slideViewport.camera;
    if (!from || !camera) return;
    targets.forEach((target) => {
      const to = this._slideInfo(target);
      if (!to) return;
      const next = L.followCamera(from, camera, to, target.slideViewport.camera, this._slideOffset(from, to));
      this._guardApply(target, () => target.slideViewport.applyLinkedCamera(next));
    });
  }

  // Reset slide alignment: the pane's slide matched again (centres in micrometres, same scale and turn) with the slides
  // it links with now; it moves to the first of them. -> whether there was anything to reset.
  resetSlideAlignment(controller) {
    const info = this._slideInfo(controller);
    if (!info) return false;
    const L = DV.slideLink();
    const peers = this._slidePeers(controller);
    let had = false;
    peers.forEach((peer) => {
      const key = L.pairKey(info.sop, this._slideInfo(peer).sop).key;
      if (this.slideOffsets.delete(key)) had = true;
    });
    if (peers.length) this._followSlide(peers[0], [controller]);
    [controller, ...peers].forEach((c) => {
      if (typeof c.setLinkGroupHud === "function") c.setLinkGroupHud(this.hudLinkFor(c));
    });
    return had;
  }

  // A new study or hanging: the point no longer refers to what is shown.
  clearCrosshair() {
    if (this.crosshairs.length === 0) return;
    this.crosshairs = [];
    this.refreshOverlays();
  }

  _comparable(a, b) {
    return DV.plgPanesComparable(a, b, this.registry).mode;
  }

  // plgPanesComparable with the frame graph: { mode, reason, matrix (a's frame -> b's) }.
  _relation(a, b) {
    return DV.plgPanesComparable(a, b, this.registry);
  }

  _guardApply(controller, fn) {
    if (controller._applyingLinkedUpdate) return;
    controller._applyingLinkedUpdate = true;
    try {
      fn();
    } finally {
      controller._applyingLinkedUpdate = false;
    }
  }

  // "crosshair-click" covers the press and every (rAF-throttled) move of a crosshair drag.
  handlePaneInteraction(sourceController, kind, detail) {
    // A slide's view: other slides only, and nothing else to redraw (it comes with every pan and zoom of a slide).
    if (kind === "slide-view") {
      if (this.isPaneLinked(sourceController) && this._slidePane(sourceController)) this._slideViewChanged(sourceController, detail);
      return;
    }
    // Adjusting a registration: this pane's scroll moves only the offset, nothing follows.
    if (this.registration && this.registration.interceptInteraction(sourceController, kind, detail)) {
      this.refreshOverlays();
      return;
    }
    // Only the pane's own link group takes part; a pane out of the link sends nothing, and a slide only its view (above).
    if (this._positionPane(sourceController)) {
      const others = this._peers(sourceController);
      if (kind === "scroll" || kind === "mpr-scroll" || kind === "crosshair-click") this.lineSource = sourceController;
      if (kind === "scroll" || kind === "mpr-scroll") {
        const crosshair = this._followScroll(sourceController);
        if (this.linkScroll) this._broadcastPosition(sourceController, others, crosshair ? crosshair.point : null, { scroll: true });
      } else if (kind === "window" && this.linkWindowLevel) {
        this._broadcastWindowLevel(sourceController, this._peers(sourceController, "linkWindowLevel"));
      } else if (kind === "zoompan" && this.linkZoomPan) {
        this._broadcastZoomPan(sourceController, this._peers(sourceController, "linkZoomPan"));
      } else if (kind === "crosshair-click" && this.linkCrosshair && detail && detail.point) {
        this._placeCrosshair(sourceController, detail.point);
        this._broadcastPosition(sourceController, others, detail.point);
      }
    }
    this.refreshOverlays();
  }

  // The group's entry is replaced: any point of the same link group whose pane is comparable with this one
  // (or was this one) belongs to the same linked group.
  _placeCrosshair(sourceController, point) {
    const descriptor = DV.plgPaneLinkDescriptor(sourceController);
    if (!descriptor) return;
    const group = this.groupOf(sourceController);
    this.crosshairs = this.crosshairs.filter((entry) => entry.source !== sourceController
      && (entry.group !== group || this._comparable(entry.descriptor, descriptor) !== "position"));
    this.crosshairs.push({ point, source: sourceController, descriptor, group });
  }

  // Scrolling a pane of a crosshair's group keeps the point's in-plane position and moves its
  // depth onto the pane's new slice/plane. -> that entry (or null when the pane has none).
  _followScroll(sourceController) {
    if (!this.linkCrosshair || this.crosshairs.length === 0) return null;
    const descriptor = DV.plgPaneLinkDescriptor(sourceController);
    const basis = DV.plgResolvePaneBasis(sourceController);
    if (!descriptor || !basis) return null;
    const group = this.groupOf(sourceController);
    const entry = this.crosshairs.find((e) => e.source === sourceController)
      || this.crosshairs.find((e) => e.group === group && this._comparable(e.descriptor, descriptor) === "position");
    if (!entry) return null;
    // The point lives in the frame of the pane it was placed in: into this pane's frame, onto its
    // plane, and back. The marker keeps the color of the pane it was placed in.
    const toHere = entry.source === sourceController ? null : this._relation(entry.descriptor, descriptor);
    const here = toHere && toHere.matrix ? DV.frApplyPoint(toHere.matrix, entry.point) : entry.point;
    const projected = DV.plgProjectPointOntoPlane(basis, here);
    const back = toHere && toHere.matrix ? DV.frInvert(toHere.matrix) : null;
    entry.point = back ? DV.frApplyPoint(back, projected) : projected;
    // The point to sync the others to, in THIS pane's frame (what _broadcastPosition takes).
    return { ...entry, point: projected };
  }

  // Per target, plgPanesComparable picks how: "position" moves it to the anatomic point,
  // "fraction" (no shared frame of reference, e.g. another mammography view) to the same
  // relative stack position - never for an explicit crosshair point, which only means something
  // where the geometry is shared - and "none" (an empty pane) leaves it alone.
  //
  // The anatomic point to sync targets to: an explicit point (a crosshair click, or the
  // crosshair point a scroll just moved) if given, else the SOURCE pane's own current slice/plane center (its geometric middle, independent of
  // any manual pan) - "linked scroll" tracks stack/depth position, not whatever a manual pan
  // happens to have centered on screen (see _broadcastZoomPan for the contrasting case, which
  // DOES want the visually-centered point).
  //
  // Plain projection radiography (CR/DX/secondary-capture, ...) commonly carries neither
  // ImageOrientationPatient nor ImagePositionPatient - there's no patient-space geometry to
  // resolve a pane basis from at all (plgResolvePaneBasis returns null), which used to mean
  // Link did nothing whatsoever for those series. Falls back to syncing by fractional position
  // through the stack instead (getStackPositionFraction/applyLinkedScrollFraction) so Link still
  // does something sensible for any open viewport, not just tomographic CT/MR/PT.
  // `scroll` (a scroll, not a crosshair click): a crosshair point only refines where position
  // targets go, fraction targets still follow.
  // A scout/localizer is never the source of a scroll position: it is a projection, its
  // "slice" has no depth. A crosshair click on it still places the point.
  // Each position target gets the point in ITS frame: the relation's matrix.
  _broadcastPosition(sourceController, others, explicitPoint, { scroll = false } = {}) {
    const sourceBasis = DV.plgResolvePaneBasis(sourceController);
    const sourceDescriptor = DV.plgPaneLinkDescriptor(sourceController);
    if (scroll && sourceDescriptor && sourceDescriptor.isScout) return;
    const point = sourceBasis
      ? explicitPoint
        || (sourceBasis.mode === "mpr"
          ? sourceBasis.origin
          : DV.plgPatientPointFromPixel(sourceBasis, sourceBasis.width / 2, sourceBasis.height / 2))
      : null;
    let fraction;
    others.forEach((target) => {
      const relation = this._relation(sourceDescriptor, DV.plgPaneLinkDescriptor(target));
      const mode = relation.mode;
      if (mode === "position" && point) {
        const targetPoint = relation.matrix ? DV.frApplyPoint(relation.matrix, point) : point;
        this._guardApply(target, () => target.applyLinkedScrollPosition(targetPoint));
        return;
      }
      // an explicit crosshair click needs real, shared geometry to have projected from
      if (mode === "none" || (explicitPoint && !scroll)) return;
      if (fraction === undefined) fraction = sourceController.getStackPositionFraction();
      if (fraction == null) return;
      this._guardApply(target, () => target.applyLinkedScrollFraction(fraction));
    });
  }

  _broadcastWindowLevel(sourceController, others) {
    const center = sourceController.currentWindowCenter;
    const width = sourceController.currentWindowWidth;
    if (center == null || width == null) return;
    others.forEach((target) => this._guardApply(target, () => target.updateWindowLevel(center, width)));
  }

  // Unlike position-linking, zoom/pan syncs to whatever anatomic point is CURRENTLY at the
  // source's own viewport center on screen (i.e. after its own manual pan) - that's the point the
  // user is actually looking at, which is what should stay centered in every linked pane. The
  // zoom VALUE itself needs no geometry at all though, so it still syncs even when the source has
  // none (same CR/DX/secondary-capture case as _broadcastPosition above) - only the pan-recenter
  // half is skipped (applyLinkedZoomPan treats a null point as "zoom only, don't touch pan"),
  // as it is for a target that does not share the source's frame of reference (plgPanesComparable).
  //
  // Physical scale: a source pane sized by its display rule (`size` group/true) also sends its CSS px per mm;
  // a target sized that way too takes the same physical scale instead of the fit multiple (a current and a prior from
  // different detectors stay the same size), and keeps its alignment. Any other pair links the fit multiple as before.
  _broadcastZoomPan(sourceController, others) {
    const areaRect = sourceController.$root.find(".viewport-area")[0].getBoundingClientRect();
    const centerX = areaRect.left + areaRect.width / 2;
    const centerY = areaRect.top + areaRect.height / 2;
    const point = DV.plgScreenPointToPatient(sourceController, centerX, centerY);
    const zoom = sourceController.viewerImageState.zoom;
    const pxPerMm = typeof sourceController.displayPhysicalScale === "function" ? sourceController.displayPhysicalScale() : null;
    const sourceDescriptor = DV.plgPaneLinkDescriptor(sourceController);
    others.forEach((target) => {
      const relation = point ? this._relation(sourceDescriptor, DV.plgPaneLinkDescriptor(target)) : null;
      const shared = relation && relation.mode === "position";
      const targetPoint = shared && relation.matrix ? DV.frApplyPoint(relation.matrix, point) : point;
      this._guardApply(target, () => target.applyLinkedZoomPan(zoom, shared ? targetPoint : null, { pxPerMm }));
    });
  }

  // Recomputes every pane's live crosshair/reference-line overlay from every OTHER comparable
  // pane's current plane/position (plgPanesComparable "position" only: nothing is drawn between
  // panes without a shared frame) plus the crosshair point of its group - called after every
  // linked interaction (handlePaneInteraction) and also from ViewportGrid whenever panes/
  // selections change (layout change, series switch, a pane becoming active) so overlays never
  // show a stale plane. Panes of parallel planes draw nothing of each other (no ring); the lines of crossing
  // planes and the crosshair's marker stay, the lines only from the pane last scrolled or clicked unless
  // linesFromEveryPane (before the first scroll or click, those of the active pane). Each pane's color tag
  // (setPaneLinkColor) says which pane a line or marker in that color belongs to.
  refreshOverlays() {
    this._refreshing = true;
    try {
      this._refreshOverlays();
    } finally {
      this._refreshing = false;
    }
  }

  _refreshOverlays() {
    const controllers = this.grid.controllers;
    // A point whose pane left the grid or its group goes.
    this.crosshairs = this.crosshairs.filter((entry) => controllers.includes(entry.source) && entry.group === this.groupOf(entry.source));
    // Registration first: stored/REG edges, the automatic estimate for an unregistered pair
    // (asynchronous: its result changes the registry, which refreshes again), the panes' HUD state.
    if (this.registration) this.registration.update();
    if (this.lineSource && (!controllers.includes(this.lineSource) || !this._positionPane(this.lineSource))) this.lineSource = null;
    // The pane whose lines show: the one last scrolled or clicked, else the active pane (also once the source left the
    // link); with neither linked, every pane's. A slide has no plane: never the source.
    const active = this.grid.activeController;
    const lineSource = this.lineSource || (active && this._positionPane(active) ? active : null);
    const showing = this.enabled && this.linkCrosshair;
    // A pane out of the link draws no lines and is drawn in no other pane; nor is a slide.
    const panes = controllers.map((controller) => {
      const linked = showing && this.groupOf(controller) != null && !this._slidePane(controller);
      return {
        controller,
        group: this.groupOf(controller),
        basis: linked ? DV.plgResolvePaneBasis(controller) : null,
        descriptor: linked ? DV.plgPaneLinkDescriptor(controller) : null,
      };
    });
    const each = (what, fn) => DV.eachPane(controllers, what, (controller, i) => fn(panes[i]));
    each("its link group", (target) => {
      if (typeof target.controller.setLinkGroupHud === "function") target.controller.setLinkGroupHud(this.hudLinkFor(target.controller));
    });
    each("the lines of the other panes", (target) => {
      if (typeof target.controller.setPaneLinkColor === "function") {
        target.controller.setPaneLinkColor(target.basis && target.descriptor ? target.controller.index : null);
      }
      if (!target.basis) {
        target.controller.setCrosshairOverlay([], null);
        return;
      }
      const crosshairs = [];
      this.crosshairs.forEach((entry) => {
        if (entry.source === target.controller) {
          crosshairs.push({ entry, point: entry.point });
          return;
        }
        // The crosshair point is its group's; reference lines below are drawn across groups.
        if (entry.group !== target.group) return;
        const relation = this._relation(entry.descriptor, target.descriptor);
        if (relation.mode === "position") crosshairs.push({ entry, point: relation.matrix ? DV.frApplyPoint(relation.matrix, entry.point) : entry.point });
      });
      const items = [];
      panes.forEach((source) => {
        if (source === target || !source.basis) return;
        if (!this.linesFromEveryPane && lineSource && source.controller !== lineSource) return;
        const relation = this._relation(source.descriptor, target.descriptor);
        if (relation.mode !== "position") return;
        // The source's plane in the target's frame, then the usual intersection.
        const geometry = DV.plgComputeReferenceGeometryForTarget(DV.plgTransformBasis(source.basis, relation.matrix), target.basis);
        // Parallel planes: no ring of one in the other (the crosshair's marker below is what they share).
        if (!geometry || geometry.type === "point") return;
        items.push({ ...geometry, colorIndex: source.controller.index });
      });
      crosshairs.forEach(({ entry, point }) => {
        const marker = DV.plgCrosshairMarkerForTarget(point, target.basis);
        if (marker) items.push({ ...marker, colorIndex: entry.source.index });
      });
      target.controller.setCrosshairOverlay(items, target.basis);
    });
  }
}

// The anatomical plane a pane basis shows, by the dominant axis of its normal (LPS: x = sagittal, y = coronal,
// z = axial), or null without a basis (groupByPlane).
function plcPlaneOf(basis) {
  if (!basis || !basis.normal) return null;
  const n = basis.normal.map((v) => Math.abs(Number(v) || 0));
  if (!(n[0] + n[1] + n[2] > 0)) return null;
  const axis = n.indexOf(Math.max(...n));
  return ["sagittal", "coronal", "axial"][axis];
}

// slide-link.js: the browser's global, or the module under node.
DV.slideLink = DV.slideLink || (() => globalThis.DVSlideLink || (typeof require === "function" ? require("./slide-link.js") : null));

// What other files use.
Object.assign(DV, { PaneLinkController });
})((globalThis.DV = globalThis.DV || {}));
