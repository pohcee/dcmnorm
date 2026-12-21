/**
 * ToolbarMirror (docs/viewer.md "More than one screen") - owned by the viewer's page, one per window of another
 * screen (SurfaceManager, the page src/surface/index.js). One viewer drives everything: the owner's
 * toolbar row (#patient-info-bar: the patient details, the tools, the Layout menu, the Link panel) and its
 * floating tool panels (#viewer-tool-settings: zoom, window/level, MPR) are cloned into the surface page,
 * and the clone is a live mirror of them:
 *
 *  - Same ids in the clone. They are unique within the surface document (it holds one copy and none of the
 *    surface page's own ids), so the viewer's id-based CSS and the grid's outside-click rules
 *    (ViewportGrid._onDocumentClick, bound on the surface document by attachDocument) work there unchanged;
 *    the owner's own `$("#...")` lookups only ever search the owner document.
 *  - Input -> owner: a click on a clone control clicks the owner element at the same element path, so the
 *    owner's handlers run exactly as for its own toolbar (and act on the active pane); a range/number/select
 *    copies its value to the owner element and fires the same input/change event there. Keyboard activation
 *    (Enter/Space on a focused button) produces a click too; the viewer's single-key shortcuts are wired on
 *    the surface document already (ViewportGrid.attachDocument).
 *  - Owner -> clone: a MutationObserver on the owner's mirrored roots re-syncs the clone once per animation
 *    frame (attributes, text, and properties that are not attributes: value, checked), patching by element
 *    path and re-cloning only a subtree whose structure changed (a menu rebuilt), so a slider being dragged
 *    in the clone is never replaced under the pointer. A slow timer catches property-only changes (a slider
 *    value set by a W/L drag) that no mutation reports.
 *  - Dropdown menus (Transform, Info, Overlay, Layout, W/L presets) open locally, on the screen where they
 *    were clicked: the owner's menu does not pop open on the primary screen. Their items act through the owner.
 *  - Layout acts on the surface's own panes (onLayout -> ViewportGrid.setSurfaceLayout via SurfaceManager),
 *    never on the main grid.
 *  - Before a control acts, onBeforeAction (SurfaceManager) makes a pane of this surface the active pane when
 *    the active pane is on another window: a toolbar on screen 2 acts on what screen 2 shows. Not before Documents
 *    (OF_ACTIVE_PANE): its button names the active pane's study's number of them, and opens those.
 *  - The status bar (#dv-statusbar) is a third root: every window has the same bottom row, shown while the owner's says
 *    something (data-dv-empty), and a click on a host's control in it clicks the owner's.
 *  - Not mirrored: an element whose id is in EXCLUDE_IDS (the primary's alone; none today): an empty, hidden placeholder
 *    keeps the element paths aligned.
 *  - More tools (src/viewer/toolbar-overflow.js) is per window: this creates a ToolbarOverflow for the clone, in
 *    the surface window, which decides from that window's width. It moves nothing in the DOM, so element paths hold.
 *    What it writes (data-tb-* attributes, [data-tb-local] elements) is not synced in either direction.
 *
 * Pure helpers are static (pathOf, atPath, actionTarget, mergeClass, isExcluded, isLocal, isLocalAttribute) for node tests
 * (test/toolbar-mirror.test.js); they only use children/parentElement/tagName/getAttribute.
 */
(function (DV) {
class ToolbarMirror {
  // Owner element id -> the surface slot it is cloned into (dvSurface.toolbar / dvSurface.tools).
  static ROOTS = [
    { id: "patient-info-bar", slot: "toolbar" },
    { id: "viewer-tool-settings", slot: "tools" },
    // The status bar, with the host's slot (session.statusSlot()): the same bottom row in every window.
    { id: "dv-statusbar", slot: "status" },
  ];
  static EXCLUDE_IDS = [];
  static OF_ACTIVE_PANE = ["btn-documents"];
  static VALUE_SYNC_MS = 400;

  // ---- pure ----

  // Child-index path from `root` down to `el` ([] for root itself), or null when `el` is not inside `root`.
  static pathOf(el, root) {
    const path = [];
    let node = el;
    while (node && node !== root) {
      const parent = node.parentElement;
      if (!parent) return null;
      const index = Array.prototype.indexOf.call(parent.children, node);
      if (index < 0) return null;
      path.unshift(index);
      node = parent;
    }
    return node === root ? path : null;
  }

  // The element at `path` under `root`, or null when the trees no longer line up.
  static atPath(root, path) {
    let node = root;
    for (const index of path || []) {
      node = node && node.children ? node.children[index] : null;
      if (!node) return null;
    }
    return node || null;
  }

  // The control a click on `target` activates, walking up to `root`: a button, a link, a checkbox or radio.
  // null for text, labels (the browser clicks their checkbox itself, which comes here on its own) and
  // sliders/number fields/selects (they act through input/change).
  static actionTarget(target, root) {
    let node = target;
    while (node && node !== root) {
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "LABEL") return null;
      if (tag === "BUTTON" || tag === "A") return node;
      if (tag === "INPUT") {
        const type = String((node.getAttribute && node.getAttribute("type")) || "text").toLowerCase();
        return type === "checkbox" || type === "radio" || type === "button" ? node : null;
      }
      if (tag === "SELECT" || tag === "TEXTAREA") return null;
      node = node.parentElement;
    }
    return null;
  }

  // The owner's class list for the clone, with the clone's own dropdown state ("open") kept.
  static mergeClass(ownerClass, localOpen) {
    const classes = String(ownerClass || "").split(/\s+/).filter((c) => c && c !== "open");
    if (localOpen) classes.push("open");
    return classes.join(" ");
  }

  // More tools' own attributes and elements: each window's, never copied (see the header).
  static isLocalAttribute(name) {
    return String(name).startsWith("data-tb-");
  }

  static isLocal(el) {
    return !!el && !!el.getAttribute && el.getAttribute("data-tb-local") !== null;
  }

  static isExcluded(el) {
    const id = el && el.getAttribute ? el.getAttribute("id") : null;
    return !!id && ToolbarMirror.EXCLUDE_IDS.includes(id);
  }

  // ---- browser ----

  // ownerDoc: the viewer's document; surfaceWin: the surface window; slots: { toolbar, tools } elements of
  // the surface page; onLayout(layout): the Layout menu on this surface; onBeforeAction(): see the header.
  constructor({ ownerDoc, surfaceWin, slots, onLayout, onBeforeAction }) {
    this.ownerDoc = ownerDoc;
    this.ownerWin = ownerDoc.defaultView;
    this.win = surfaceWin;
    this.doc = surfaceWin.document;
    this.onLayout = onLayout || (() => {});
    this.onBeforeAction = onBeforeAction || (() => {});
    this.pairs = [];
    this._frame = null;
    this._timer = null;
    this._observer = null;
    this._destroyed = false;
    this._onClick = (event) => this._handleClick(event);
    this._onInput = (event) => this._handleValue(event, "input");
    this._onChange = (event) => this._handleValue(event, "change");
    this._onDocumentClick = (event) => this._closeMenusOutside(event);
    this._onDocumentKey = (event) => {
      if (event.key === "Escape" && DV.eventElement(event)) this._closeMenus();
    };

    ToolbarMirror.ROOTS.forEach(({ id, slot }) => {
      const owner = DV.byId(id, ownerDoc);
      const host = slots && slots[slot];
      if (!owner || !host) return;
      host.innerHTML = "";
      const clone = this.doc.importNode(owner, true);
      this._stripExcluded(clone);
      clone.setAttribute("data-dv-mirror", "");
      host.appendChild(clone);
      clone.addEventListener("click", this._onClick);
      clone.addEventListener("input", this._onInput);
      clone.addEventListener("change", this._onChange);
      this.pairs.push({ owner, clone, host });
    });
    if (!this.pairs.length) return;
    this.doc.addEventListener("click", this._onDocumentClick, true);
    this.doc.addEventListener("keydown", this._onDocumentKey);
    this.sync();
    this.overflow = null;
    const bar = this.pairs.find(({ owner }) => owner.id === "patient-info-bar");
    if (bar && typeof DV.ToolbarOverflow !== "undefined") this.overflow = new DV.ToolbarOverflow({ root: bar.clone, win: surfaceWin });
    this._observer = new this.ownerWin.MutationObserver(() => this.schedule());
    this.pairs.forEach(({ owner }) => this._observer.observe(owner, { subtree: true, childList: true, attributes: true, characterData: true }));
    this._timer = this.ownerWin.setInterval(() => this.schedule(), ToolbarMirror.VALUE_SYNC_MS);
  }

  get active() {
    return this.pairs.length > 0 && !this._destroyed;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    if (this.overflow) this.overflow.destroy();
    if (this._observer) this._observer.disconnect();
    if (this._timer) this.ownerWin.clearInterval(this._timer);
    if (this._frame) {
      try {
        this.win.cancelAnimationFrame(this._frame);
      } catch (error) {
        /* window gone */
      }
    }
    try {
      this.doc.removeEventListener("click", this._onDocumentClick, true);
      this.doc.removeEventListener("keydown", this._onDocumentKey);
      this.pairs.forEach(({ clone, host }) => {
        clone.removeEventListener("click", this._onClick);
        clone.removeEventListener("input", this._onInput);
        clone.removeEventListener("change", this._onChange);
        host.innerHTML = "";
      });
    } catch (error) {
      /* the surface window is already gone */
    }
    this.pairs = [];
  }

  // One sync per animation frame of the surface window (a hidden/minimised one catches up when shown; the
  // value timer schedules again meanwhile).
  schedule() {
    if (this._destroyed || this._frame) return;
    const run = () => {
      this._frame = null;
      this.sync();
    };
    try {
      this._frame = this.win.requestAnimationFrame(run);
    } catch (error) {
      this._frame = null; // window closed: SurfaceManager releases this mirror
    }
  }

  sync() {
    if (this._destroyed) return;
    try {
      this.pairs.forEach(({ owner, clone }) => this._syncNode(owner, clone, true));
    } catch (error) {
      console.warn("[mirror] sync failed", error && error.message ? error.message : error);
    }
  }

  _stripExcluded(root) {
    const list = [root, ...root.querySelectorAll("[id]")].filter((el) => ToolbarMirror.isExcluded(el));
    list.forEach((el) => {
      el.innerHTML = "";
      el.setAttribute("hidden", "");
    });
  }

  _syncNode(owner, clone, isRoot) {
    if (ToolbarMirror.isExcluded(owner) || ToolbarMirror.isLocal(owner)) return;
    this._syncAttributes(owner, clone, isRoot);
    this._syncProperties(owner, clone);
    const ownerKids = owner.childNodes;
    const cloneKids = clone.childNodes;
    let same = ownerKids.length === cloneKids.length;
    for (let i = 0; same && i < ownerKids.length; i++) {
      const a = ownerKids[i];
      const b = cloneKids[i];
      same = a.nodeType === b.nodeType && (a.nodeType !== 1 || a.tagName === b.tagName);
    }
    if (!same) {
      // A rebuilt subtree (a menu refilled, a control added): take a fresh copy of the children.
      while (clone.firstChild) clone.removeChild(clone.firstChild);
      Array.prototype.forEach.call(ownerKids, (child) => {
        const copy = this.doc.importNode(child, true);
        if (copy.nodeType === 1) this._stripExcluded(copy);
        clone.appendChild(copy);
      });
      Array.prototype.forEach.call(ownerKids, (child, i) => {
        if (child.nodeType === 1) this._syncProperties(child, clone.childNodes[i]);
      });
      return;
    }
    for (let i = 0; i < ownerKids.length; i++) {
      const a = ownerKids[i];
      const b = cloneKids[i];
      if (a.nodeType === 1) this._syncNode(a, b, false);
      else if ((a.nodeType === 3 || a.nodeType === 8) && b.nodeValue !== a.nodeValue) b.nodeValue = a.nodeValue;
    }
  }

  _syncAttributes(owner, clone, isRoot) {
    const seen = new Set();
    for (const attr of Array.from(owner.attributes)) {
      if (ToolbarMirror.isLocalAttribute(attr.name)) continue;
      seen.add(attr.name);
      let value = attr.value;
      if (attr.name === "class") value = ToolbarMirror.mergeClass(value, clone.classList.contains("open"));
      // Through the style object: a policy without 'unsafe-inline' refuses a style attribute set as text.
      if (attr.name === "style") clone.style.cssText = value;
      else if (clone.getAttribute(attr.name) !== value) clone.setAttribute(attr.name, value);
    }
    for (const attr of Array.from(clone.attributes)) {
      if (seen.has(attr.name) || ToolbarMirror.isLocalAttribute(attr.name)) continue;
      if (attr.name === "data-dv-mirror" && isRoot) continue;
      if (attr.name === "class") {
        // The owner has no class attribute at all: keep only a local "open".
        const merged = ToolbarMirror.mergeClass("", clone.classList.contains("open"));
        if (merged) clone.setAttribute("class", merged);
        else clone.removeAttribute("class");
        continue;
      }
      clone.removeAttribute(attr.name);
    }
  }

  // Properties that are not (or no longer) reflected in attributes. A text/number field the user is typing in
  // keeps its own value until it loses the focus.
  _syncProperties(owner, clone) {
    const tag = owner.tagName;
    if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") return;
    const type = String(owner.type || "").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      if (clone.checked !== owner.checked) clone.checked = owner.checked;
      return;
    }
    const typing = this.doc.activeElement === clone && (type === "text" || type === "number" || tag === "TEXTAREA");
    if (!typing && clone.value !== owner.value) clone.value = owner.value;
    if (clone.disabled !== owner.disabled) clone.disabled = owner.disabled;
  }

  _ownerFor(cloneEl) {
    for (const { owner, clone } of this.pairs) {
      const path = ToolbarMirror.pathOf(cloneEl, clone);
      if (path) return ToolbarMirror.atPath(owner, path);
    }
    return null;
  }

  _handleClick(event) {
    const root = event.currentTarget;
    const el = ToolbarMirror.actionTarget(event.target, root);
    if (!el) return;
    // More tools is this window's own (ToolbarOverflow): nothing to do on the owner.
    if (el.closest("[data-tb-local]")) return;
    if (el.tagName === "A") event.preventDefault();
    // Dropdowns open here, on this screen; the owner's stays closed.
    if (el.getAttribute("data-dv-toggle") === "dropdown") {
      const group = el.parentElement;
      const open = !group.classList.contains("open");
      this._closeMenus();
      if (open) {
        group.classList.add("open");
        el.setAttribute("aria-expanded", "true");
      }
      return;
    }
    const inMenu = !!el.closest(".dropdown-menu");
    const layout = el.getAttribute("data-layout");
    if (layout && el.closest("#layout-select-menu")) {
      this._closeMenus();
      this.onLayout(layout);
      return;
    }
    const target = this._ownerFor(el);
    if (!target) return;
    try {
      if (!ToolbarMirror.OF_ACTIVE_PANE.includes(target.id)) this.onBeforeAction();
    } catch (error) {
      console.warn("[mirror] activating a pane on this screen failed", error);
    }
    // A browser lets only the window that was clicked open another one (documents-window.js).
    DV.clickedWindow = this.win;
    try {
      target.click();
    } finally {
      DV.clickedWindow = null;
    }
    if (inMenu) this._closeMenus();
    this.schedule();
  }

  _handleValue(event, type) {
    const el = event.target;
    const tag = el && el.tagName;
    if (tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") return;
    const inputType = String(el.type || "").toLowerCase();
    if (inputType === "checkbox" || inputType === "radio") return; // the click already went to the owner
    const target = this._ownerFor(el);
    if (!target) return;
    try {
      this.onBeforeAction();
    } catch (error) {
      console.warn("[mirror] activating a pane on this screen failed", error);
    }
    target.value = el.value;
    target.dispatchEvent(new this.ownerWin.Event(type, { bubbles: true }));
    this.schedule();
  }

  _closeMenus() {
    this.pairs.forEach(({ clone }) => {
      clone.querySelectorAll(".open").forEach((group) => {
        group.classList.remove("open");
        const toggle = group.querySelector('[data-dv-toggle="dropdown"]');
        if (toggle) toggle.setAttribute("aria-expanded", "false");
      });
    });
  }

  // Any click outside a dropdown toggle closes the open menus (Bootstrap's own rule, which is not loaded here).
  _closeMenusOutside(event) {
    const t = event.target;
    if (t && t.closest && t.closest('[data-dv-mirror] [data-dv-toggle="dropdown"]')) return;
    if (t && t.closest && t.closest("[data-dv-mirror] .dropdown-menu")) return; // the item's own click closes it
    this._closeMenus();
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { ToolbarMirror };

// What other files use.
Object.assign(DV, { ToolbarMirror, clickedWindow: null });
})((globalThis.DV = globalThis.DV || {}));
