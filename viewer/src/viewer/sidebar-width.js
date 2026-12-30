/**
 * How wide the sidebar is: dragged at its edge, or with the arrow keys there; a double click, or Enter, gives it its own width again. It is one of the reader's settings, of the
 * screens it was set on: `sidebarWidth` in `screen` (src/config/settings.js).
 *
 *   new DV.SidebarWidth({ shell, handle, storage })   shell: .viewer-shell, whose --dv-sidebar-w it is; handle: .sidebar-edge; storage() -> as a Storage
 *   follow()   the setting may be another    close()
 *   SidebarWidth.MIN, MAX, clamp(width)
 */
(function (DV) {
  "use strict";

  const KEY = "dv-viewer-screen";
  const [MIN, MAX, STEP] = [140, 600, 10];
  const clamp = (width) => Math.round(Math.max(MIN, Math.min(MAX, width)));

  class SidebarWidth {
    constructor({ shell, handle, storage }) {
      Object.assign(this, { shell, handle, storage, width: null, _off: [] });
      const on = (type, fn) => {
        handle.addEventListener(type, fn);
        this._off.push(() => handle.removeEventListener(type, fn));
      };
      on("pointerdown", (event) => this._begin(event));
      on("pointermove", (event) => this._drag && this._set(this._drag.width + (event.clientX - this._drag.x) / this._drag.scale));
      on("pointerup", () => this._end());
      on("pointercancel", () => this._end({ isKept: false }));
      on("dblclick", () => this._reset());
      on("keydown", (event) => this._key(event));
      this.follow();
      // The window or the page's layout makes it another width too.
      this._sizes = new ResizeObserver(() => this._say());
      this._sizes.observe(shell);
      this._sizes.observe(handle);
    }

    _reset() {
      this._set(null);
      this._keep();
    }

    _begin(event) {
      if (event.button) return;
      event.preventDefault();
      this.handle.focus({ preventScroll: true });
      this.handle.setPointerCapture(event.pointerId);
      // From what is seen: a narrow window has less than what was set.
      this._drag = { x: event.clientX, width: this._seen(), was: this.width, scale: this.shell.getBoundingClientRect().width / this.shell.offsetWidth || 1 }; // a host may show the viewer scaled
    }

    _end({ isKept = true } = {}) {
      const drag = this._drag;
      this._drag = null;
      if (!drag) return;
      if (!isKept) this._set(drag.was);
      else if (this.width !== drag.was) this._keep();
    }

    _key(event) {
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        this._reset();
        return;
      }
      const to = { ArrowLeft: this._seen() - STEP, ArrowRight: this._seen() + STEP, Home: MIN, End: MAX }[event.key];
      if (to === undefined || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation(); // not the images' keys
      this._set(to);
      this._keep();
    }

    _seen() {
      return this.handle.offsetLeft + this.handle.offsetWidth / 2 - this.shell.offsetLeft;
    }

    _set(width) {
      this.width = width === null ? null : clamp(width); // null: its own (viewer.css, tablet.css)
      if (this.width === null) this.shell.style.removeProperty("--dv-sidebar-w");
      else this.shell.style.setProperty("--dv-sidebar-w", `${this.width}px`);
      this._say();
    }

    _say() {
      if (this.handle.offsetWidth) this.handle.setAttribute("aria-valuenow", String(Math.round(this._seen())));
    }

    _kept() {
      try {
        const kept = JSON.parse(this.storage().getItem(KEY));
        return kept && typeof kept === "object" && !Array.isArray(kept) ? kept : {};
      } catch {
        return {}; // none, or a browser that keeps nothing
      }
    }

    // The other members of the setting are another part's.
    _keep() {
      const { sidebarWidth: was, ...others } = this._kept();
      if ((was ?? null) === this.width) return;
      try {
        const kept = this.width === null ? others : { ...others, sidebarWidth: this.width };
        if (Object.keys(kept).length) this.storage().setItem(KEY, JSON.stringify(kept));
        else this.storage().removeItem(KEY); // so that a host's other viewers take it back too
      } catch {
        // a private window: it isn't remembered
      }
    }

    follow() {
      if (this._drag) return;
      const { sidebarWidth } = this._kept();
      this._set(Number.isFinite(sidebarWidth) ? sidebarWidth : null);
    }

    close() {
      for (const off of this._off) off();
      this._sizes.disconnect();
      this.shell.style.removeProperty("--dv-sidebar-w");
    }
  }

  Object.assign(SidebarWidth, { MIN, MAX, clamp });
  DV.SidebarWidth = SidebarWidth;
  if (typeof module !== "undefined" && module.exports) module.exports = SidebarWidth;
})((globalThis.DV = globalThis.DV || {}));
