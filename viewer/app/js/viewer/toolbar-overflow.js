/**
 * ToolbarOverflow (#947, docs/workstation-architecture.md "Toolbar") - keeps #patient-info-bar on one row. When the
 * patient details, the reading state, the tools and the reading actions do not fit, controls go into the "More
 * tools" menu at the end of the tools, lowest priority first, and come back when there is room. One instance per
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
class ToolbarOverflow {
  // Lowest priority first. hide: only leaves the row (its value stays in a title) instead of going in the menu.
  // core: the tools a reader uses on every image; the name truncates before these leave.
  // Never listed, so always on the row: name, ID, DOB, reading state, priority, SLA, Mark final / Sign, Next, Claim,
  // Take over, Score.
  static ITEMS = [
    { selector: "#btn-nav-group" },
    { selector: "#btn-overlay-select" },
    { selector: "#btn-save-movie" },
    { selector: "#btn-save-image" },
    { selector: '[data-meta="accession"]', hide: true },
    { selector: "#btn-transform-select" },
    { selector: ".rb-pos", hide: true },
    { selector: '[data-meta="sex"]', hide: true },
    // The muted "Notes" with no notes yet (#1015): its word leaves, the icon stays (title + aria-label say it all).
    { selector: "#study-notes-btn.study-notes-empty .meta-value", hide: true },
    { selector: ".rb-presence-text", hide: true },
    // Another reader's claim: the action cannot be used, and the row says why.
    { selector: '[data-rb="final"][disabled]', hide: true },
    { selector: "#btn-info-select" },
    { selector: "#multiframe-controls" },
    { selector: "#btn-report-toggle" },
    { selector: "#btn-tool-crosshair-group" },
    { selector: "#btn-mpr-select" },
    { selector: "#btn-link-select" },
    { selector: "#btn-save-study" },
    { selector: '[data-rb="hold"]' },
    { selector: '[data-rb="release"]' },
    { selector: '[data-rb="skip"]' },
    { selector: '[data-rb="prelim"]' },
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
  // Below this width of the bar the patient details get their own row, outside reading mode (no session, body.rb-session).
  static WRAP_BELOW = 900;
  // The patient name truncates to this (its title holds the full value), once only the core tools are left to move:
  // enough of a name to recognise it, and a reader keeps the tools.
  static NAME_MIN = 120;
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

    this._ensureSlotStyle();
    this.root.removeAttribute("data-tb-more-open");
    this._onMoreClick = () => this.setOpen(!this.isOpen());
    this._onDocumentClick = (event) => this._closeAfterClick(event);
    this._onKey = (event) => {
      if (event.key === "Escape" && this.isOpen()) this.setOpen(false);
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
    this._mutations.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ["style", "hidden"] });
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

  // One rule per slot, once per document: the mirrored style attribute cannot carry a per-window position.
  _ensureSlotStyle() {
    if (this.doc.getElementById("toolbar-overflow-slots")) return;
    const style = this.doc.createElement("style");
    style.id = "toolbar-overflow-slots";
    let css = "";
    for (let slot = 0; slot < ToolbarOverflow.MAX_SLOTS; slot++) {
      css += `#patient-info-bar[data-tb-more-open] [data-tb-slot="${slot}"]{top:calc(100% + ${8 + slot * ToolbarOverflow.ROW_HEIGHT}px)}\n`;
    }
    style.textContent = css;
    this.doc.head.appendChild(style);
  }

  // What the row needs: with the patient details on their own row (wrap), everything but them.
  _rowWidth(tools, wrap) {
    const items = [wrap ? null : this.root.querySelector("#patient-info-meta"), this.root.querySelector(".rb-info"), tools, this.root.querySelector(".rb-actions")];
    const widths = items.map((el) => (el ? el.offsetWidth : 0)).filter((width) => width > 0);
    const gap = parseFloat(this.win.getComputedStyle(this.root).columnGap) || 0;
    return widths.reduce((sum, width) => sum + width, 0) + gap * Math.max(0, widths.length - 1);
  }

  layout() {
    if (this._destroyed || !this.more) return;
    const root = this.root;
    const style = this.win.getComputedStyle(root);
    const available = root.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    if (available <= 0) return; // not laid out (a minimised or hidden window): the observer comes back
    this._width = root.clientWidth;
    root.querySelectorAll("[data-tb-over], [data-tb-hide], [data-tb-slot]").forEach((el) => {
      el.removeAttribute("data-tb-over");
      el.removeAttribute("data-tb-hide");
      el.removeAttribute("data-tb-slot");
    });
    const reading = this.doc.body.classList.contains("rb-session");
    const wrap = !reading && root.clientWidth < ToolbarOverflow.WRAP_BELOW;
    root.toggleAttribute("data-tb-wrap", wrap);
    root.setAttribute("data-tb-measure", ""); // natural widths: the name does not shrink while this looks for room
    this.more.hidden = true;

    const tools = root.querySelector(".patient-info-toolbar");
    const name = root.querySelector('[data-meta="name"]');
    const nameGives = name ? Math.max(0, name.offsetWidth - ToolbarOverflow.NAME_MIN) : 0;
    const moved = [];
    for (const item of ToolbarOverflow.ITEMS) {
      const excess = this._rowWidth(tools, wrap) - available;
      if (excess <= 0 || (item.core && !wrap && excess <= nameGives)) break;
      if (wrap && item.hide) continue; // the patient details have their own row
      const elements = Array.from(root.querySelectorAll(item.selector)).filter((el) => el.offsetWidth > 0);
      elements.forEach((el) => {
        el.setAttribute(item.hide ? "data-tb-hide" : "data-tb-over", "");
        if (!item.hide) moved.push(el);
      });
      if (moved.length) this.more.hidden = false;
    }

    // What the name cannot give up: wrap. Nothing about a patient or an action is ever clipped away.
    const excess = this._rowWidth(tools, wrap) - available;
    root.removeAttribute("data-tb-measure");
    if (!wrap && excess > nameGives) root.setAttribute("data-tb-wrap", "");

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
      const html = this.doc.documentElement;
      const bar = root.getBoundingClientRect();
      const right = Math.max(0, bar.right - this.more.getBoundingClientRect().right);
      html.style.setProperty("--tb-more-right", `${Math.round(Math.min(right, Math.max(0, bar.width - ToolbarOverflow.PANEL_WIDTH)))}px`);
      html.style.setProperty("--tb-more-rows", String(slots.length));
    }
    if (this._mutations) this._mutations.takeRecords(); // this pass's own writes
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { ToolbarOverflow };
