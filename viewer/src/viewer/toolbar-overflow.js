/**
 * ToolbarOverflow (docs/workstation-architecture.md "Toolbar") - keeps #patient-info-bar on one row. When the
 * patient details, the Documents button and the tools do not fit, the tools go into the "More tools" menu at the end of
 * the row, lowest priority first; then a long name is cut; then the patient details get a row of their own, which the
 * fields other than name and ID leave when it is too short for all. The name (its first NAME_CHARS characters) and the
 * ID stay: they say whose images these are. All come back when there is room. One instance per
 * window: the viewer's bar, and each secondary screen's mirrored copy (ToolbarMirror creates it with that window, so
 * its own ResizeObserver, its own width and its own open menu).
 *
 * A moved control is not moved in the DOM and not proxied. It stays where it is, with its jQuery bindings, its element
 * path (ToolbarMirror pairs the owner's and the clone's elements by path) and its show/hide logic, and only gets an
 * attribute: data-tb-over hides it while the menu is closed; while the menu is open the same element is positioned by
 * its data-tb-slot over the panel (position: absolute against #patient-info-bar, the only positioned ancestor).
 * Dropdowns in it (Transform, Overlay ...) work as they do on the row. Everything this class writes is a data-tb-*
 * attribute or a [data-tb-local] element, which ToolbarMirror leaves alone in both directions, so each window decides
 * for itself; the panel's position lives on that document's <html>, not in a mirrored style attribute.
 *
 * A control that is hidden anyway (style display: none per active pane, a reading action not offered) has no width,
 * is not marked, takes no slot, and an empty menu means no More button. Showing it again is a mutation: another pass.
 */
(function (DV) {
class ToolbarOverflow {
  // Lowest priority first. hide: only leaves the row (its value stays in a title) instead of going in the menu.
  // core: the tools a reader uses on every image; they leave only a row of their own that is too short for them.
  static ITEMS = [
    { selector: "#btn-nav-group" },
    { selector: "#btn-overlay-select" },
    { selector: "#btn-save-movie" },
    { selector: "#btn-save-image-dicom" },
    { selector: "#btn-save-image" },
    { selector: "#btn-transform-select" },
    // The muted "Notes" with no notes yet: its word leaves, the icon stays (title + aria-label say it all).
    { selector: "#study-notes-btn.study-notes-empty .meta-value", hide: true },
    { selector: "#btn-info-select" },
    { selector: "#extension-tools" },
    { selector: "#btn-tool-crosshair-group" },
    { selector: "#btn-mpr-select" },
    { selector: "#btn-link-select" },
    // Only there for an image that plays, which is what its reader does with it.
    { selector: "#multiframe-controls" },
    { selector: "#btn-documents" },
    { selector: "#btn-tool-measure-group" },
    { selector: "#btn-tool-pan" },
    // Before a reader loses the core tools, the empty notes entry leaves the row too (it comes back with the room, and
    // as "Notes (N)" it is never listed here).
    { selector: "#study-notes:has(> .study-notes-empty)", hide: true },
    { selector: "#btn-tool-zoom-group", core: true },
    { selector: "#btn-protocol-select", core: true },
    { selector: "#btn-layout-select", core: true },
    { selector: "#btn-tool-mode-group", core: true },
  ];
  // The patient's fields that leave their own row when it is too short, first to last; the name's title has them.
  static FIELDS = ["accession", "sex", "dob"];
  // Below this width of the bar the patient details get their own row.
  static WRAP_BELOW = 900;
  // The patient name truncates to this many characters (its title holds the full value), once only the core tools are
  // left on the row: enough of a name to recognise it, and a reader keeps the tools.
  static NAME_CHARS = 20;
  // Widths are measured in whole px: the row keeps this much free, or the name would end in "..." for a fraction of one.
  static SLACK = 2;
  static ROW_HEIGHT = 44;
  static PANEL_WIDTH = 290;
  static MAX_SLOTS = ToolbarOverflow.ITEMS.length;

  // Does this click in the open menu leave it open? A dropdown opens inside it and the steppers are pressed repeatedly;
  // anything else has done what the reader wanted. Pure, for node tests: uses tagName/parentElement/classList/id only.
  static keepsMenuOpen(target) {
    let inDropdownMenu = false;
    for (let node = target; node; node = node.parentElement) {
      if (node.classList && node.classList.contains("dropdown-menu")) inDropdownMenu = true;
      if (node.id === "btn-nav-group" || node.id === "multiframe-controls") return true;
      if (node.classList && node.classList.contains("dropdown-toggle")) return !inDropdownMenu;
    }
    return false;
  }

  constructor({ root, win }) {
    this.root = root;
    this.win = win;
    this.doc = root.ownerDocument;
    this.more = root.querySelector("#toolbar-more");
    this.moreButton = root.querySelector("#btn-toolbar-more");
    this.panel = root.querySelector("#toolbar-more-panel");
    this._width = -1;
    this._frame = null;
    this._destroyed = false;
    if (!this.more || !this.moreButton || !this.panel) return;

    this.root.removeAttribute("data-tb-more-open");
    this._onMoreClick = () => this.setOpen(!this.isOpen());
    this._onDocumentClick = (event) => this._closeAfterClick(event);
    this._onKey = (event) => {
      if (event.key === "Escape" && this.isOpen() && DV.eventElement(event)) this.setOpen(false);
    };
    this.moreButton.addEventListener("click", this._onMoreClick);
    this.doc.addEventListener("click", this._onDocumentClick, true);
    this.doc.addEventListener("keydown", this._onKey);

    this.layout();
    this._resize = new win.ResizeObserver(() => this._onResize());
    this._resize.observe(root);
    // A control shown or hidden (per active pane), a reading bar rendered, new patient details. Not the insides of a
    // menu (rebuilt on every pane change) nor the cine frame counter.
    this._mutations = new win.MutationObserver((records) => {
      if (records.some((record) => this._relevant(record))) this.layout();
    });
    this._mutations.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ["style", "hidden", "data-dv-off"] });
    if (this.doc.fonts && this.doc.fonts.ready) this.doc.fonts.ready.then(() => this.layout());
    win.addEventListener("load", (this._onLoad = () => this.layout()));
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    try {
      if (this._resize) this._resize.disconnect();
      if (this._mutations) this._mutations.disconnect();
      if (this._frame) this.win.cancelAnimationFrame(this._frame);
      if (this._onMoreClick) this.moreButton.removeEventListener("click", this._onMoreClick);
      if (this._onDocumentClick) this.doc.removeEventListener("click", this._onDocumentClick, true);
      if (this._onKey) this.doc.removeEventListener("keydown", this._onKey);
      if (this._onLoad) this.win.removeEventListener("load", this._onLoad);
    } catch (error) {
      /* the window is already gone */
    }
  }

  isOpen() {
    return this.root.hasAttribute("data-tb-more-open");
  }

  setOpen(open) {
    this.root.toggleAttribute("data-tb-more-open", !!open);
    this.moreButton.setAttribute("aria-expanded", open ? "true" : "false");
    this.panel.hidden = !open;
    // A dropdown left open in the menu must not come back open with it.
    if (!open) this.root.querySelectorAll("[data-tb-over].open, [data-tb-over] .open").forEach((el) => el.classList.remove("open"));
  }

  _relevant(record) {
    const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
    if (!target || !target.closest) return false;
    if (target.closest("[data-tb-local], .dropdown-menu, #multiframe-frame-label, #link-tool-panel")) return false;
    // A pane repaints its toolbar on every image; only a real change counts.
    if (record.type === "attributes" && record.oldValue === target.getAttribute(record.attributeName)) return false;
    return true;
  }

  _onResize() {
    if (this.root.clientWidth === this._width || this._frame) return;
    // Not inside the observer's callback: this changes the bar's height, which would be "ResizeObserver loop" noise.
    this._frame = this.win.requestAnimationFrame(() => {
      this._frame = null;
      this.layout();
    });
  }

  _closeAfterClick(event) {
    if (!this.isOpen()) return;
    const target = event.target;
    if (this.moreButton.contains(target)) return;
    const inMenu = target.closest && target.closest("[data-tb-over]");
    if (!inMenu || !ToolbarOverflow.keepsMenuOpen(target)) this.setOpen(false);
  }

  // What the row needs: everything on it, also what another file put there; with the patient details on their own row
  // (wrap), everything but them.
  _rowWidth(wrap) {
    const onRow = Array.from(this.root.children).filter(
      (el) => el.offsetWidth > 0 && !(wrap && el.id === "patient-info-meta") && this.win.getComputedStyle(el).position !== "absolute",
    );
    const gap = parseFloat(this.win.getComputedStyle(this.root).columnGap) || 0;
    return onRow.reduce((sum, el) => sum + el.offsetWidth, 0) + gap * Math.max(0, onRow.length - 1);
  }

  // The width below which the name does not go: that of its first NAME_CHARS characters, or of all of a shorter one.
  _nameMin(name) {
    const value = name.querySelector(".meta-value") || name;
    const chars = Array.from(value.textContent);
    if (chars.length <= ToolbarOverflow.NAME_CHARS) return name.offsetWidth;
    const pen = this.doc.createElement("canvas").getContext("2d");
    pen.font = this.win.getComputedStyle(value).font;
    const start = pen.measureText(`${chars.slice(0, ToolbarOverflow.NAME_CHARS).join("")}\u2026`).width;
    return Math.min(name.offsetWidth, Math.ceil(start) + 1);
  }

  // Moves and hides what it takes to fit `available` px, with the patient details on the tools' row or (wrap) on their
  // own. -> the moved controls, or null when one row is too short for the patient and the core tools.
  _fit(available, wrap) {
    const root = this.root;
    for (const mark of ["data-tb-over", "data-tb-hide", "data-tb-slot"]) {
      root.querySelectorAll(`[${mark}]`).forEach((el) => el.removeAttribute(mark));
    }
    root.toggleAttribute("data-tb-wrap", wrap);
    root.removeAttribute("data-tb-id-gives");
    root.setAttribute("data-tb-measure", ""); // natural widths: the name does not shrink while this looks for room
    this.more.hidden = true;

    const name = root.querySelector('[data-meta="name"]');
    const nameMin = name ? this._nameMin(name) : 0;
    const nameGives = name ? name.offsetWidth - nameMin : 0;
    const moved = [];
    for (const item of ToolbarOverflow.ITEMS) {
      if ((item.core && !wrap) || this._rowWidth(wrap) <= available) break;
      const elements = Array.from(root.querySelectorAll(item.selector)).filter((el) => el.offsetWidth > 0);
      elements.forEach((el) => {
        el.setAttribute(item.hide ? "data-tb-hide" : "data-tb-over", "");
        if (!item.hide) moved.push(el);
      });
      if (moved.length) this.more.hidden = false;
    }

    const fits = () => (wrap ? meta.offsetWidth : this._rowWidth(false)) - nameGives <= available;
    const meta = root.querySelector("#patient-info-meta");
    for (const field of wrap ? ToolbarOverflow.FIELDS : []) {
      const el = fits() ? null : meta.querySelector(`[data-meta="${field}"]`);
      if (el) el.setAttribute("data-tb-hide", "");
    }
    const fit = fits();
    // Only an ID that is longer than a whole row beside the name is cut too (its title has all of it).
    root.toggleAttribute("data-tb-id-gives", wrap && !fit);
    root.removeAttribute("data-tb-measure");
    this._host().style.setProperty("--tb-name-min", `${nameMin}px`);
    return fit || wrap ? moved : null;
  }

  // Where this window's own values are: not in a style attribute that ToolbarMirror copies.
  _host() {
    return this.root.closest(".dv-viewer") || this.doc.documentElement;
  }

  layout() {
    if (this._destroyed || !this.more) return;
    const root = this.root;
    const style = this.win.getComputedStyle(root);
    const available = root.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    if (available <= 0) return; // not laid out (a minimised or hidden window): the observer comes back
    this._width = root.clientWidth;
    const room = available - ToolbarOverflow.SLACK;
    const moved = (root.clientWidth >= ToolbarOverflow.WRAP_BELOW && this._fit(room, false)) || this._fit(room, true);

    // A control inside a moved group goes with the group (the tool mode group, last of all).
    const inMenu = moved.filter((el) => el.isConnected);
    inMenu.forEach((el) => {
      if (inMenu.some((other) => other !== el && other.contains(el))) el.removeAttribute("data-tb-over");
    });
    const slots = inMenu
      .filter((el) => el.hasAttribute("data-tb-over"))
      .sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
    slots.forEach((el, slot) => el.setAttribute("data-tb-slot", String(slot)));

    if (!slots.length) {
      if (this.isOpen()) this.setOpen(false);
    } else {
      const html = this._host();
      const bar = DV.ownRect(root);
      const right = Math.max(0, bar.right - DV.ownRect(this.more).right);
      html.style.setProperty("--tb-more-right", `${Math.round(Math.min(right, Math.max(0, bar.width - ToolbarOverflow.PANEL_WIDTH)))}px`);
      html.style.setProperty("--tb-more-rows", String(slots.length));
    }
    if (this._mutations) this._mutations.takeRecords(); // this pass's own writes
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { ToolbarOverflow };

// What other files use.
Object.assign(DV, { ToolbarOverflow });
})((globalThis.DV = globalThis.DV || {}));
