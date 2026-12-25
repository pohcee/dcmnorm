/**
 * DVSlideTray - the slide tray of a pane (docs/viewer.md "Whole slide images"): a strip docked at the pane's foot, below
 * its viewport area (so never over the tissue), with a thumbnail of every slide of the study the pane shows, each named
 * by its specimen and stain (slide-tray-model.js slideLabel); the slide shown is marked. A click opens that slide in the
 * pane. The pane decides when it shows (ViewportController._updateSlideTray: a slide on screen, 2+ slides in the study,
 * the pane's tray setting on); the strip's own button hides it.
 *
 *   new SlideTray({ root, onPick(seriesIndex), onHide() })
 *       root        the pane element (its `.slide-tray` markup, src/shell/markup.js)
 *   show(slides, { picture })   slides: [{ seriesIndex, text, title, current }]; picture(seriesIndex) -> Promise<src|null>
 *                               (the series' thumbnail as the series panel shows it: never the LABEL or OVERVIEW)
 *   hide()                      the strip goes (the viewport area takes its room back)
 *   shown                       whether it is shown
 *   destroy()
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVSlideTray = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  class SlideTray {
    constructor({ root, onPick = () => {}, onHide = () => {} }) {
      this.root = root;
      this.doc = root.ownerDocument;
      this.el = root.querySelector(".slide-tray");
      if (!this.el) throw new Error("SlideTray: the pane has no .slide-tray markup");
      this.list = this.el.querySelector(".slide-tray-list");
      this.closeEl = this.el.querySelector(".slide-tray-hide");
      this.onPick = onPick;
      this.onHide = onHide;
      this._key = null;
      this._pictures = new Map(); // seriesIndex -> src (what was shown, so a repaint does not ask again)
      this._asked = 0;
      this._onClick = (event) => {
        const item = event.target.closest(".slide-tray-item");
        if (item && this.list.contains(item)) {
          event.preventDefault();
          if (item.getAttribute("aria-current") !== "true") this.onPick(Number(item.getAttribute("data-series-index")));
        }
      };
      this._onHide = (event) => {
        event.preventDefault();
        this.onHide();
      };
      // A press on the tray is not a drag of a series onto the pane, nor of the slide.
      this._onDown = (event) => event.stopPropagation();
      this.list.addEventListener("click", this._onClick);
      this.closeEl.addEventListener("click", this._onHide);
      this.el.addEventListener("dragstart", this._onDown);
    }

    get shown() {
      return !this.el.hidden;
    }

    show(slides, { picture = () => Promise.resolve(null) } = {}) {
      const key = JSON.stringify(slides.map((s) => [s.seriesIndex, s.text, s.title, !!s.current]));
      this.el.hidden = false;
      if (key === this._key) {
        this._fillPictures(slides, picture);
        return;
      }
      this._key = key;
      const items = slides.map((slide) => {
        const item = this.doc.createElement("button");
        item.type = "button";
        item.className = "slide-tray-item";
        item.setAttribute("data-series-index", String(slide.seriesIndex));
        item.title = slide.title || slide.text;
        if (slide.current) item.setAttribute("aria-current", "true");
        const media = this.doc.createElement("span");
        media.className = "slide-tray-thumb";
        const label = this.doc.createElement("span");
        label.className = "slide-tray-label";
        label.dir = "auto";
        label.textContent = slide.text;
        item.append(media, label);
        return item;
      });
      this.list.replaceChildren(...items);
      this.list.setAttribute("aria-label", t("Slides of this study"));
      const current = this.list.querySelector('[aria-current="true"]');
      if (current && typeof current.scrollIntoView === "function") current.scrollIntoView({ block: "nearest", inline: "nearest" });
      this._fillPictures(slides, picture);
    }

    // Each item's picture: the one shown before at once, else asked for (a later show's answer wins).
    _fillPictures(slides, picture) {
      const asked = ++this._asked;
      for (const slide of slides) {
        const media = this.list.querySelector(`.slide-tray-item[data-series-index="${slide.seriesIndex}"] .slide-tray-thumb`);
        if (!media || media.querySelector("img")) continue;
        const put = (src) => {
          if (!src || this._asked !== asked || media.querySelector("img")) return;
          this._pictures.set(slide.seriesIndex, src);
          const img = this.doc.createElement("img");
          img.alt = "";
          img.src = src;
          media.appendChild(img);
        };
        const known = this._pictures.get(slide.seriesIndex);
        if (known) put(known);
        else Promise.resolve(picture(slide.seriesIndex)).then(put, () => {});
      }
    }

    hide() {
      this.el.hidden = true;
    }

    // Another study in the pane: its pictures are not this one's.
    reset() {
      this._key = null;
      this._pictures.clear();
      this.list.replaceChildren();
      this.hide();
    }

    destroy() {
      this.reset();
      this.list.removeEventListener("click", this._onClick);
      this.closeEl.removeEventListener("click", this._onHide);
      this.el.removeEventListener("dragstart", this._onDown);
    }
  }

  return Object.freeze({ SlideTray });
});
