/**
 * ToolbarOverflow - keeps #patient-info-bar on one row. When the
 * patient details, the Documents button and the tools do not fit, the tools go into the "More tools" menu at the end of
 * the row, lowest priority first; then a long name is cut; then the patient details get a row of their own, which the
 * fields other than name and ID leave when it is too short for all; then the ID gets a line of its own. The name (its
 * first NAME_CHARS characters) and the ID stay: they say whose images these are. All come back when there is room.
 * One instance per window: the viewer's bar, and each secondary screen's mirrored copy (ToolbarMirror creates it with
 * that window, so its own ResizeObserver, its own width and its own open menu).
 *
 * A moved control is not moved in the DOM and not proxied. It stays where it is, with its jQuery bindings, its element
 * path (ToolbarMirror pairs the owner's and the clone's elements by path) and its show/hide logic, and only gets an
 * attribute: data-tb-over hides it while the menu is closed; while the menu is open the same element is positioned by
 * its data-tb-slot over the panel (position: absolute against #patient-info-bar, the only positioned ancestor). The
 * panel is as high as the viewer has room for and scrolls; the entries, which are not in it, follow its scroll position
 * (_follow), and hand it the wheel, a finger's drag and the focus.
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
    // Has a key (B) and its own panel; the readers who don't draw segments keep the row they had.
    { selector: "#btn-tool-segment-group" },
    { selector: "#btn-nav-group" },
    { selector: "#btn-overlay-select" },
    { selector: "#btn-save-movie" },
    { selector: "#btn-save-image-dicom" },
    { selector: "#btn-save-image" },
    { selector: "#btn-transform-select" },
    { selector: "#btn-info-select" },
    { selector: "#extension-tools" },
    { selector: "#btn-tool-crosshair-group" },
    { selector: "#btn-link-select" },
    // Only there for an image that plays, which is what its reader does with it.
    { selector: "#multiframe-controls" },
    { selector: "#btn-documents" },
    { selector: "#btn-mpr-select" },
    { selector: "#btn-tool-measure-group" },
    { selector: "#btn-tool-pan" },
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
  static PANEL_WIDTH = 290;
  // On a phone (DV.PhoneLayout) the row is the tools a finger uses on every image, at the bottom: these stay on it, as
  // long as they fit, the last first; everything else is in More tools, which opens upwards over the images.
  static PHONE_ROW = ["#btn-tool-mode-group", "#btn-layout-select", "#btn-tool-zoom-group", "#btn-tool-pan", "#btn-tool-measure-group"];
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

    // The mirrored copy of the bar comes with a copy of the panel's content.
    if (!this.panel.firstElementChild) this.panel.append(this.doc.createElement("div"));
    this._onScroll = () => this._follow();
    this._onWheel = (event) => this._wheel(event);
    this._onTouch = (event) => this._touch(event);
    // A focus that a press gives scrolls nothing: the entry would go from under the pointer, and the release be on another.
    this._onPress = (event) => {
      this._pressing = event.type === "mousedown";
    };
    this._onFocus = (event) => {
      if (this.isOpen() && !this._pressing && event.target.closest("[data-tb-slot]")) this._show(event.target);
    };
    for (const type of ["mousedown", "mouseup", "keydown"]) win.addEventListener(type, this._onPress, true);
    this.panel.addEventListener("scroll", this._onScroll);
    root.addEventListener("wheel", this._onWheel, { passive: false });
    root.addEventListener("pointerdown", this._onTouch);
    root.addEventListener("pointermove", this._onTouch);
    root.addEventListener("focusin", this._onFocus);

    this.layout();
    this._resize = new win.ResizeObserver(() => this._onResize());
    this._resize.observe(root);
    this._resize.observe(this._host()); // its height: the open menu's room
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
      if (this._onScroll) {
        this.panel.removeEventListener("scroll", this._onScroll);
        this.root.removeEventListener("wheel", this._onWheel);
        this.root.removeEventListener("pointerdown", this._onTouch);
        this.root.removeEventListener("pointermove", this._onTouch);
        this.root.removeEventListener("focusin", this._onFocus);
        for (const type of ["mousedown", "mouseup", "keydown"]) this.win.removeEventListener(type, this._onPress, true);
      }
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
    if (!open) this._closeDropdowns();
    this.panel.scrollTop = 0;
    this._placeMenu();
  }

  _closeDropdowns() {
    this.root.querySelectorAll("[data-tb-over].open, [data-tb-over] .open").forEach((el) => el.classList.remove("open"));
  }

  // ---- the open menu ----

  _entries() {
    return Array.from(this.root.querySelectorAll("[data-tb-slot]"));
  }

  // Where an entry is in the menu, in px of all of it.
  _placeOf(entry) {
    const top = parseFloat(this.win.getComputedStyle(entry).getPropertyValue("--tb-at")) || 0;
    return { top, height: entry.offsetHeight };
  }

  // How far down the viewer the bar ends. Not from the window's px: the page may show the viewer turned.
  _barBottom() {
    const host = this._host();
    let bottom = this.root.offsetHeight;
    for (let el = this.root; el && el !== host; el = el.offsetParent) {
      bottom += el.offsetTop;
      if (el !== this.root) bottom -= el.scrollTop;
    }
    return bottom;
  }

  // What a menu has to stay in: the viewer without the navbar and the status bar, which lie over its edges.
  _room() {
    const host = this._host();
    const shell = this.root.closest(".viewer-shell");
    const status = host.querySelector(".viewer-statusbar");
    return { top: shell ? shell.offsetTop : 0, bottom: host.offsetHeight - (status ? status.offsetHeight : 0) - 4 };
  }

  // The entries one under the other, and the panel as high as they are or as the viewer has room for.
  _placeMenu() {
    if (!this.isOpen()) return;
    const { style } = this._host();
    const entries = this._entries();
    const place = () => {
      let at = 8;
      const heights = entries.map((entry) => entry.offsetHeight);
      entries.forEach((entry, i) => {
        style.setProperty(`--tb-at-${entry.dataset.tbSlot}`, `${at}px`);
        at += heights[i] + 8;
      });
      style.setProperty("--tb-more-full", `${at}px`);
      // On a phone it opens upwards, from the row's top to the top of the viewer's images.
      const room = this._phone() ? this._phoneRoom() : Math.max(0, this._room().bottom - this._barBottom());
      style.setProperty("--tb-more-height", `${Math.min(at + 2, room)}px`);
      const scrolls = this.panel.scrollHeight > this.panel.clientHeight;
      this.root.toggleAttribute("data-tb-more-scrolls", scrolls);
      style.setProperty("--tb-more-bar", `${scrolls ? this.panel.offsetWidth - this.panel.clientWidth - 2 : 0}px`);
    };
    place();
    place(); // an entry beside the scrollbar is narrower, and may be higher
    this._follow();
    this._placeDropdown();
  }

  // The entries go with the panel's scroll position.
  _follow() {
    if (!this.isOpen()) return;
    this._host().style.setProperty("--tb-more-scroll", `${this.panel.scrollTop}px`);
    this._placeDropdown();
  }

  _scrollBy(px) {
    this.panel.scrollTop += px;
    this._follow();
  }

  _wheel(event) {
    // The panel, and an open dropdown, scroll by themselves.
    if (!this._overScrolling(event) || event.ctrlKey) return;
    event.preventDefault();
    const unit = [1, 16, this.panel.clientHeight][event.deltaMode] || 1;
    this._scrollBy(event.deltaY * unit);
  }

  _touch(event) {
    if (event.pointerType !== "touch" || !event.isPrimary || !this._overScrolling(event)) return;
    if (event.type === "pointermove") this._scrollBy(this._touchedAt - event.clientY);
    this._touchedAt = event.clientY;
  }

  // Whether an event is on an entry of a menu that scrolls.
  _overScrolling(event) {
    return this.isOpen() && this.root.hasAttribute("data-tb-more-scrolls")
      && !!event.target.closest("[data-tb-over]") && !event.target.closest(".dropdown-menu");
  }

  // Scrolls the menu to an entry, or to a control in one: a host's buttons are one entry, which may be higher than the
  // menu.
  _show(el) {
    const entry = el.closest("[data-tb-slot]");
    if (el.closest(".dropdown-menu")) return;
    let { top } = this._placeOf(entry);
    for (let at = el; at && at !== entry; at = at.offsetParent) top += at.offsetTop;
    const height = el.offsetHeight;
    const { scrollTop, clientHeight } = this.panel;
    const above = top - 8;
    const below = top + height + 8 - clientHeight;
    if (above < scrollTop) this._scrollBy(above - scrollTop);
    else if (below > scrollTop) this._scrollBy(Math.min(below, above) - scrollTop);
  }

  // A dropdown that is open in the menu: under its entry or over it, where there is more room, and no higher than that.
  // It goes when its entry is scrolled away.
  _placeDropdown() {
    // A phone's dropdowns are sheets of their own (app/css/viewer.css), wherever they are opened.
    if (this._phone()) return;
    const entry = this._entries().find((el) => el.classList.contains("open"));
    const menu = entry && entry.querySelector(":scope > .dropdown-menu");
    if (!menu) return;
    const { top, height } = this._placeOf(entry);
    const { scrollTop, clientHeight } = this.panel;
    if (top + height < scrollTop || top > scrollTop + clientHeight) return this._closeDropdowns();
    const room = this._room();
    const at = this._barBottom() + top - scrollTop;
    const over = at - room.top;
    const under = room.bottom - at - height;
    const up = over > under && menu.scrollHeight + 8 > under;
    entry.toggleAttribute("data-tb-up", up);
    this._host().style.setProperty("--tb-sub-height", `${Math.max(0, (up ? over : under) - 8)}px`);
  }

  _relevant(record) {
    const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
    if (!target || !target.closest) return false;
    if (target.closest("[data-tb-local], .dropdown-menu, #multiframe-frame-label, #link-tool-panel")) return false;
    // A pane repaints its toolbar on every image; only a real change counts.
    if (record.type === "attributes" && record.oldValue === target.getAttribute(record.attributeName)) return false;
    return true;
  }

  // The bar is as wide as when it was laid out, and a phone's column as high.
  _isFitted() {
    return this.root.clientWidth === this._width && (!this._phoneColumn() || this.root.clientHeight === this._height);
  }

  _onResize() {
    if ((this._isFitted() && !this.isOpen()) || this._frame) return;
    // Not inside the observer's callback: this changes the bar's height, which would be "ResizeObserver loop" noise.
    this._frame = this.win.requestAnimationFrame(() => {
      this._frame = null;
      if (this._isFitted()) this._placeMenu();
      else this.layout();
    });
  }

  _closeAfterClick(event) {
    if (!this.isOpen()) return;
    const target = event.target;
    if (this.moreButton.contains(target)) return;
    if (this.panel.contains(target)) return; // its scrollbar, or between two entries
    const entry = target.closest && target.closest("[data-tb-over]");
    if (!entry || !ToolbarOverflow.keepsMenuOpen(target)) return this.setOpen(false);
    // A dropdown opens after this.
    this.win.requestAnimationFrame(() => {
      if (!this.isOpen() || !entry.classList.contains("open")) return;
      this._show(entry);
      this._placeDropdown();
    });
  }

  // The width of an element of the row, with its fraction of a px (offsetWidth has none, and a name that lacks half a
  // px ends in "..."), in the viewer's own px. 0: not shown.
  _widthOf(el) {
    return el.offsetWidth ? parseFloat(this.win.getComputedStyle(el).width) || 0 : 0;
  }

  // What the row needs: everything on it, also what another file put there; with the patient details on their own row
  // (wrap), everything but them.
  _rowWidth(wrap) {
    const onRow = Array.from(this.root.children).filter(
      (el) => el.offsetWidth > 0 && !(wrap && el.id === "patient-info-meta") && !["absolute", "fixed"].includes(this.win.getComputedStyle(el).position),
    );
    const gap = parseFloat(this.win.getComputedStyle(this.root).columnGap) || 0;
    return onRow.reduce((sum, el) => sum + this._widthOf(el), 0) + gap * Math.max(0, onRow.length - 1);
  }

  // The width below which the name does not go: that of its first NAME_CHARS characters, or of all of a shorter one.
  _nameMin(name) {
    const value = name.querySelector(".meta-value") || name;
    const whole = this._widthOf(name);
    const chars = Array.from(value.textContent);
    if (chars.length <= ToolbarOverflow.NAME_CHARS) return whole;
    const pen = this.doc.createElement("canvas").getContext("2d");
    pen.font = this.win.getComputedStyle(value).font;
    const start = pen.measureText(`${chars.slice(0, ToolbarOverflow.NAME_CHARS).join("")}\u2026`).width;
    return Math.min(whole, Math.ceil(start) + 1);
  }

  // Moves and hides what it takes to fit `available` px, with the patient details on the tools' row or (wrap) on their
  // own. -> the moved controls, or null when one row is too short for the patient and the core tools.
  _fit(available, wrap) {
    const root = this.root;
    for (const mark of ["data-tb-over", "data-tb-hide", "data-tb-slot"]) {
      root.querySelectorAll(`[${mark}]`).forEach((el) => el.removeAttribute(mark));
    }
    root.toggleAttribute("data-tb-wrap", wrap);
    root.removeAttribute("data-tb-id-line");
    root.setAttribute("data-tb-measure", ""); // natural widths: the name does not shrink while this looks for room
    this.more.hidden = true;

    const name = root.querySelector('[data-meta="name"]');
    const nameMin = name ? this._nameMin(name) : 0;
    const nameGives = name ? this._widthOf(name) - nameMin : 0;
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

    const meta = root.querySelector("#patient-info-meta");
    const fits = () => (wrap ? this._widthOf(meta) : this._rowWidth(false)) - nameGives <= available;
    const hideFields = () => {
      for (const field of ToolbarOverflow.FIELDS) {
        const el = meta.querySelector(`[data-meta="${field}"]`);
        if (el) el.toggleAttribute("data-tb-hide", !fits());
      }
    };
    if (wrap) hideFields();
    const fit = fits();
    if (wrap && !fit) {
      // The other fields have the ID's place beside the name then.
      root.setAttribute("data-tb-id-line", "");
      meta.querySelectorAll("[data-tb-hide]").forEach((el) => el.removeAttribute("data-tb-hide"));
      hideFields();
    }
    root.removeAttribute("data-tb-measure");
    this._host().style.setProperty("--tb-name-min", `${nameMin}px`);
    return fit || wrap ? moved : null;
  }

  // On a phone: from the top of the row, which is fixed at the viewer's bottom, to the top of the images; on its side
  // the column's height.
  _phoneRoom() {
    if (this._phoneColumn()) return this.root.clientHeight;
    const shell = this.root.closest(".viewer-shell");
    return Math.max(0, DV.ownRect(this.root).top - (shell ? DV.ownRect(shell).top : 0));
  }

  // A phone on its side: the tools are a column at the right (app/css/phone.css).
  _phoneColumn() {
    return !!this.root.closest(".dv-phone-land");
  }

  _columnRoom() {
    const style = this.win.getComputedStyle(this.root);
    return this.root.clientHeight - (parseFloat(style.paddingTop) || 0) - (parseFloat(style.paddingBottom) || 0) + 0.01;
  }

  // The column's tools one under the other, as high as they are.
  _columnHeight() {
    const toolbar = this.root.querySelector(".patient-info-toolbar");
    if (!toolbar) return 0;
    const shown = (el) => el.offsetHeight > 0 && !["absolute", "fixed"].includes(this.win.getComputedStyle(el).position);
    const leaves = [];
    const walk = (el) => {
      for (const child of el.children) {
        if (!shown(child)) continue;
        if (this.win.getComputedStyle(child).display.includes("flex") && !child.classList.contains("btn")) walk(child);
        else leaves.push(child);
      }
    };
    walk(toolbar);
    const gap = parseFloat(this.win.getComputedStyle(toolbar).rowGap) || 0;
    return leaves.reduce((sum, el) => sum + el.offsetHeight + gap, 0);
  }

  // Whether this window's row is a phone's tool row (the bottom one).
  _phone() {
    return !!this.root.closest(".dv-phone");
  }

  // The phone's row: what is not of PHONE_ROW goes to the menu; then of those what does not fit, the last of the list
  // first.
  _fitPhone(available) {
    const root = this.root;
    // Not by its width: a group of the tools' has none while the row is far too full.
    const isShown = (el) => el.getClientRects().length > 0;
    for (const mark of ["data-tb-over", "data-tb-hide", "data-tb-slot", "data-tb-wrap", "data-tb-id-line", "data-tb-measure"]) {
      root.querySelectorAll(`[${mark}]`).forEach((el) => el.removeAttribute(mark));
      root.removeAttribute(mark);
    }
    this.more.hidden = true;
    root.setAttribute("data-tb-measure", ""); // natural widths: the row's buttons do not stretch while this looks for room
    const kept = ToolbarOverflow.PHONE_ROW;
    const moved = [];
    const move = (el) => {
      el.setAttribute("data-tb-over", "");
      moved.push(el);
      this.more.hidden = false;
    };
    for (const item of ToolbarOverflow.ITEMS) {
      if (kept.includes(item.selector)) continue;
      Array.from(root.querySelectorAll(item.selector)).filter(isShown).forEach(move);
    }
    // On its side the row is a column at the right: its height is what has to fit.
    const column = this._phoneColumn();
    const room = column ? this._columnRoom() : available;
    const length = () => (column ? this._columnHeight() : this._rowWidth(true));
    for (const selector of kept.slice().reverse()) {
      if (length() <= room) break;
      Array.from(root.querySelectorAll(selector)).filter(isShown).forEach(move);
    }
    root.removeAttribute("data-tb-measure");
    return moved;
  }

  // Where this window's own values are: not in a style attribute that ToolbarMirror copies.
  _host() {
    return this.root.closest(".dv-viewer") || this.doc.documentElement;
  }

  layout() {
    if (this._destroyed || !this.more) return;
    const root = this.root;
    const style = this.win.getComputedStyle(root);
    const sides = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"];
    const available = this._widthOf(root) - sides.reduce((sum, side) => sum + (parseFloat(style[side]) || 0), 0);
    // Not laid out (a minimised or hidden window): the observer comes back, also when the width is the same then.
    this._width = available > 0 ? root.clientWidth : -1;
    this._height = root.clientHeight;
    if (available <= 0) return;
    const room = available + 0.01; // what adding up fractions may be off by; the browser's own are 1/64
    const moved = this._phone()
      ? this._fitPhone(room)
      : (root.clientWidth >= ToolbarOverflow.WRAP_BELOW && this._fit(room, false)) || this._fit(room, true);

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
      this._placeMenu();
    }
    if (this._mutations) this._mutations.takeRecords(); // this pass's own writes
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = { ToolbarOverflow };

// What other files use.
Object.assign(DV, { ToolbarOverflow });
})((globalThis.DV = globalThis.DV || {}));
