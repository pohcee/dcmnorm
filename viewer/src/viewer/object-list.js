/**
 * What a study has beside its images, in one list below its thumbnails, closed at first (SeriesPanel has one for each study). Its title names what is in
 * it: "Documents, Key images (5)"; "Findings, documents" while there is nothing.
 *
 * Grouped by type, newest first in a group. A row is one line: the icon turns it on and off (filled: on), the name shows it. The whole name, with the
 * modality, the date and why something can't be shown, is in a tip: under the pointer, by keyboard focus, and where a finger is held.
 * The open study's has its measurements (findings-panel.js) and the reader's own key images (key-images.js) too: their elements are moved into it. The
 * note that those are stored in is no row of its own: its images are there already.
 *
 * DV.ObjectList
 *   new ObjectList({ host, studyUid, isOpenStudy, show, textOf, tryAgain, onToggled })   host: the element it fills
 *     show(object)         shows its series in the active pane    textOf(series) -> what is said of one still arriving, or that failed
 *   render(entry), refresh(entry) (when something changed), setOpen(open, { byReader }), isOpen, elementOf(seriesIndex), setActive(indices), fill(el, html), close()
 *   ObjectList.isListed(series)   whether a series is in the list and has no thumbnail: none of its objects is an image
 *   ObjectList.groupsOf(objects), ObjectList.titleOf(groups, isMeasured), ObjectList.split(names), ObjectList.rowHtml(object, ...)
 */
(function (DV) {
  "use strict";

  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // In the order of the list. `after`: below the reader's own key images.
  const GROUPS = [
    { kind: "document", icon: "file-alt", heading: () => t("Documents") },
    { kind: "key-images", icon: "star", heading: () => t("Key images"), modality: "KO", after: true },
    { kind: "presentation-state", icon: "adjust", heading: () => t("Presentation states"), modality: "PR", after: true },
    { kind: "segmentation", icon: "clone", heading: () => t("Segmentations"), after: true },
    { kind: "parametric-map", icon: "fire", heading: () => t("Parametric maps"), after: true },
    { kind: "cad", icon: "bullseye", heading: () => t("CAD results"), after: true },
    { kind: "other", icon: "file", heading: () => t("Others"), after: true },
  ];
  const HOLD_MS = 500;
  const SAME_START = 12; // two names that start with as many equal letters are cut in the middle
  const LONGEST_END = 12;

  const iconOf = (object) => (object.isPdf ? "file-pdf" : (GROUPS.find(({ kind }) => kind === object.kind) || GROUPS[GROUPS.length - 1]).icon);
  const isListed = (series) => {
    const all = (series && series.instances) || [];
    return !!series && !series.slide && all.length > 0 && !all.some((inst) => inst.kind === "image");
  };

  /** [{ kind, heading, modality, after, objects }]: those that have any, each newest first; without a date last, in the order they came. */
  function groupsOf(objects) {
    return GROUPS.map(({ kind, heading, modality = "", after = false }) => {
      const of = objects.map((object, i) => ({ object, i })).filter(({ object }) => object.kind === kind)
        .sort((a, b) => (a.object.date === b.object.date ? a.i - b.i : a.object.date < b.object.date ? 1 : -1)).map(({ object }) => object);
      return { kind, heading: heading(), modality, after, objects: of };
    }).filter((group) => group.objects.length);
  }

  /** What the list is called: the kinds of what is in it, in its order. */
  function titleOf(groups, isMeasured = false) {
    const kinds = [isMeasured && t("Measurements"), ...groups.map(({ heading }) => heading)].filter(Boolean);
    return kinds.join(", ") || t("Findings, documents");
  }

  /** Each name as [start, end]: only the start is cut where there is no room. An end where another name starts the same. */
  function split(names) {
    return names.map((name, i) => {
      const isTwin = name.length > SAME_START && names.some((other, k) => k !== i && other !== name && other.slice(0, SAME_START) === name.slice(0, SAME_START));
      if (!isTwin) return [name, ""];
      const tail = name.slice(-LONGEST_END);
      const space = name.length > LONGEST_END + SAME_START ? tail.indexOf(" ") : -1;
      const end = space >= 0 && space < LONGEST_END - 1 ? tail.slice(space) : tail.slice(-Math.min(LONGEST_END, name.length - SAME_START));
      return [name.slice(0, name.length - end.length), end];
    });
  }

  function tipOf(object, modality) {
    return { name: object.name, about: [modality, object.date.replace("T", " ")].filter(Boolean).join(" · "), reason: object.reason || "" };
  }

  // The name is no <button>: browsers don't drag a row by one. `can`: whether the icon turns it on and off. A document's doesn't: there is something else in the pane instead.
  function rowHtml(object, { modality = "", isOn = false, name = [object.name, ""] } = {}) {
    const can = object.canShow && !["document", "other"].includes(object.kind);
    const { about, reason } = tipOf(object, modality);
    const icon = `<i class="fas fa-${iconOf(object)}" aria-hidden="true"></i>`;
    const at = `data-ol-sop="${esc(object.sop)}"`;
    const toggle = can
      ? `<button type="button" class="ol-icon${isOn ? " is-on" : ""}" ${at} data-ol-toggle aria-pressed="${isOn}" aria-label="${esc(object.name)}">${icon}</button>`
      : `<span class="ol-icon${isOn ? " is-on" : ""}">${icon}</span>`;
    return `<li class="ol-row${object.canShow ? "" : " is-unshown"}" draggable="true" data-study-uid="${esc(object.study)}" data-index="${object.seriesIndex}" data-object-kind="${esc(object.kind)}">
      ${toggle}<span role="button" tabindex="0" class="ol-open" ${at} data-ol-name="${esc(object.name)}" data-ol-about="${esc(about)}" data-ol-reason="${esc(reason)}" aria-label="${esc([object.name, about, reason].filter(Boolean).join(", "))}"><span class="ol-start" dir="auto">${esc(name[0])}</span>${name[1] ? `<span class="ol-end" dir="auto">${esc(name[1])}</span>` : ""}</span>
      <span class="ol-badges"></span><span class="ol-failed" hidden><i class="fas fa-exclamation-triangle" aria-hidden="true"></i></span><button type="button" class="ol-again btn btn-xs btn-default" hidden>${esc(t("Try again"))}</button></li>`;
  }

  // Turns all of a group on and off. `on`: whether each of them is.
  function allHtml({ kind, heading }, on) {
    if (on.length < 2) return "";
    const isAll = on.every(Boolean);
    const label = isAll ? t("Turn all off") : t("Turn all on");
    return `<button type="button" class="ol-icon ol-all${isAll ? " is-on" : ""}" data-ol-sop="all ${kind}" data-ol-all="${kind}" aria-pressed="${isAll ? "true" : on.some(Boolean) ? "mixed" : "false"}" aria-label="${esc(`${heading}: ${label}`)}" title="${esc(label)}"><i class="fas fa-${iconOf({ kind })}" aria-hidden="true"></i></button>`;
  }

  class ObjectList {
    constructor({ host, studyUid, isOpenStudy = false, show, textOf = () => null, tryAgain = () => {}, onToggled = () => {} }) {
      Object.assign(this, { host, studyUid, isOpenStudy, show, textOf, tryAgain, onToggled });
      this.isOpen = false;
      this.entry = null;
      this.active = new Map();
      this._html = new Map();
      const id = `object-list-${String(studyUid).replace(/[^a-zA-Z0-9]/g, "-")}`;
      host.innerHTML = `<button type="button" class="ol-head" aria-expanded="false" aria-controls="${id}">
          <span class="glyphicon glyphicon-chevron-right" aria-hidden="true"></span><span class="ol-title">${esc(t("Findings, documents"))}</span><span class="ol-count"></span></button>
        <div class="ol-body" id="${id}" hidden><div class="ol-mine"></div><div class="ol-groups"></div><div class="ol-groups"></div><div class="ol-pictures"></div><div class="ol-groups"></div></div>`;
      this.head = host.querySelector(".ol-head");
      this.body = host.querySelector(".ol-body");
      [this.before, this.keyHead, this.after] = host.querySelectorAll(".ol-groups");
      this.head.addEventListener("click", () => this.setOpen(!this.isOpen, { byReader: true }));
      host.addEventListener("click", (event) => this._clicked(event));
      for (const type of ["pointerover", "focusin"]) host.addEventListener(type, (event) => this._over(event));
      for (const type of ["pointerout", "focusout", "pointercancel"]) host.addEventListener(type, () => this._closeTip());
      host.addEventListener("pointerdown", (event) => this._held(event));
      host.addEventListener("pointerup", () => clearTimeout(this._holding));
      host.addEventListener("keydown", (event) => {
        if ((event.key === "Enter" || event.key === " ") && event.target.matches(".ol-open")) {
          event.preventDefault();
          event.stopPropagation(); // not the images' keys
          event.target.click();
          return;
        }
        if (event.key === "Escape" && this.tip) {
          event.stopPropagation();
          this._closeTip();
        }
      });
      host.hidden = !isOpenStudy;
    }

    setOpen(open, { byReader = false } = {}) {
      this.isOpen = !!open;
      this.head.setAttribute("aria-expanded", String(this.isOpen));
      this.body.hidden = !this.isOpen;
      this._closeTip();
      this.onToggled(this.isOpen, byReader);
    }

    objects() {
      return this.entry && DV.studyObjects ? DV.studyObjects.list(this.entry) : [];
    }

    /** The files that the reader's measurements are in: they are rows among the measurements. */
    _measured() {
      return (this.isOpenStudy && typeof DVFindingsPanel !== "undefined" && DVFindingsPanel.files && DVFindingsPanel.files()) || { sops: new Set(), unsaved: 0 }; // eslint-disable-line no-undef
    }

    /** The reader's own key images, which are pictures and no rows: { count, notes, isHeld }, or null where there are none to show. */
    _marked() {
      return (this.isOpenStudy && DV.KeyImages && DV.KeyImages.own && DV.KeyImages.own()) || null;
    }

    rowOf(object, names = null) {
      const series = this.entry && this.entry.seriesList[object.seriesIndex];
      const isPdf = object.kind === "document" && !!series && (series.instances || []).some((inst) => inst.sopInstanceUID === object.sop && inst.kind === "pdf");
      const { isOn, canShow, reason } = DV.studyObjects.statusOf(object); // as it is now: one may have failed since
      return rowHtml({ ...object, isPdf, canShow, reason }, { modality: (series && series.modality) || "", isOn, name: names || undefined });
    }

    render(entry = this.entry) {
      this.entry = entry;
      const isPanel = !DV.viewerConfig || !DV.viewerConfig.panelOff("findings");
      const marked = isPanel ? this._marked() : null;
      const isMarked = !!marked && (marked.count > 0 || marked.isHeld);
      const objects = this.objects().filter((object) => !(isMarked && !marked.isHeld && object.kind === "key-images" && marked.notes.has(object.sop)));
      const { sops, unsaved } = this._measured();
      const isOfMeasurements = (object) => isPanel && object.sops.some((sop) => sops.has(sop));
      const count = objects.length + (isPanel && unsaved ? 1 : 0) + (isMarked ? 1 : 0);
      const groups = groupsOf(objects.filter((object) => !isOfMeasurements(object)));
      const at = GROUPS.findIndex(({ kind }) => kind === "key-images");
      if ((isMarked || (marked && !count)) && !groups.some(({ kind }) => kind === "key-images")) {
        const next = groups.findIndex(({ kind }) => GROUPS.findIndex((group) => group.kind === kind) > at);
        groups.splice(next < 0 ? groups.length : next, 0, { kind: "key-images", heading: GROUPS[at].heading(), modality: "", after: true, objects: [] });
      }
      const title = count ? titleOf(groups, isPanel && (unsaved > 0 || objects.some(isOfMeasurements))) : titleOf([]);
      this._write(".ol-count", String(count));
      this._write(".ol-title", title);
      this.head.title = title;
      this.host.hidden = !count && !(this.isOpenStudy && isPanel);
      // The reader's own key images are between the heading of their group and its notes.
      const headingOf = (group) => `<div class="ol-heading">${allHtml(group, group.objects.filter(DV.studyObjects.isTogether).map((object) => DV.studyObjects.isShown(object)))}<span class="ol-heading-name"><span>${esc(group.heading)}</span>${group.modality ? `<span> · ${esc(group.modality)}</span>` : ""}</span>${group.objects.length ? `<span>${group.objects.length}</span>` : ""}</div>`;
      const rowsOf = (group) => {
        const names = split(group.objects.map((object) => object.name));
        return group.objects.length ? `<ul class="ol-rows">${group.objects.map((object, i) => this.rowOf(object, names[i])).join("")}</ul>` : "";
      };
      const htmlOf = (group) => `<div class="ol-group">${group.kind === "key-images" ? "" : headingOf(group)}${rowsOf(group)}</div>`;
      for (const [el, html] of [
        [this.before, groups.filter((group) => !group.after).map(htmlOf).join("")],
        [this.keyHead, groups.filter((group) => group.kind === "key-images").map(headingOf).join("")],
        [this.after, groups.filter((group) => group.after).map(htmlOf).join("")],
      ]) {
        if (this._html.get(el) === html) continue;
        this._html.set(el, html);
        this._fill(el, html);
      }
      this._decorate();
    }

    _write(selector, text) {
      const el = this.host.querySelector(selector);
      if (el.textContent !== text) el.textContent = text;
    }

    // The keyboard stays on the row where it was.
    _fill(el, html) {
      const focused = el.contains(el.ownerDocument.activeElement) ? el.ownerDocument.activeElement : null;
      const was = focused && [focused.getAttribute("data-ol-sop"), focused.className.split(" ")[0]];
      this._closeTip();
      el.innerHTML = html;
      if (!was || !was[0]) return;
      const again = [...el.querySelectorAll(`.${was[1]}`)].find((one) => one.getAttribute("data-ol-sop") === was[0]);
      if (again) again.focus({ preventScroll: true });
    }

    // What the rows' own html doesn't have.
    _decorate() {
      this.refreshArrival();
      this.setActive(this.active);
      if (DV.viewerExtensions) DV.viewerExtensions.paint();
    }

    /** `html` with rows of rowOf() in `el`, an element in the list that another part draws. */
    fill(el, html) {
      this._fill(el, html);
      this._decorate();
    }

    rows() {
      return [...this.host.querySelectorAll(".ol-row")];
    }

    elementOf(seriesIndex) {
      return this.rows().find((row) => Number(row.dataset.index) === seriesIndex) || null;
    }

    /** `active`: series index -> whether it is in the active pane. */
    setActive(active) {
      this.active = active;
      let any = false;
      for (const row of this.rows()) {
        const index = Number(row.dataset.index);
        any = any || active.has(index);
        row.classList.toggle("active", active.has(index));
        row.classList.toggle("selected", !!active.get(index));
      }
      this.head.classList.toggle("has-active", any);
    }

    // Of one still on its way nothing is said but in the tip; one that failed says so, with "Try again" where that can help.
    refreshArrival() {
      if (!this.entry) return;
      for (const row of this.rows()) {
        const series = this.entry.seriesList[Number(row.dataset.index)];
        const text = series ? this.textOf(series) : null;
        const sign = row.querySelector(".ol-failed");
        const failed = !!(text && text.failed);
        row.classList.toggle("is-arriving", !!(text && text.load));
        sign.hidden = !failed;
        sign.title = failed ? [text.reason, text.title].filter(Boolean).join("\n") : "";
        row.querySelector(".ol-again").hidden = !(failed && text.again);
        const name = row.querySelector(".ol-open");
        name.dataset.olArrival = sign.title;
        name.setAttribute("aria-label", [name.dataset.olName, name.dataset.olAbout, name.dataset.olReason, sign.title].filter(Boolean).join(", "));
      }
    }

    _objectOf(el) {
      const sop = el && el.getAttribute("data-ol-sop");
      return sop ? this.objects().find((object) => object.sops.includes(sop)) || null : null;
    }

    _clicked(event) {
      if (this._wasHeld) {
        this._wasHeld = false;
        event.preventDefault();
        return;
      }
      const again = event.target.closest(".ol-again");
      if (again) {
        this.tryAgain(this.entry.seriesList[Number(again.closest(".ol-row").dataset.index)]);
        return;
      }
      const all = event.target.closest("[data-ol-all]");
      if (all) {
        this._toggleAll(all.getAttribute("data-ol-all"));
        return;
      }
      const button = event.target.closest(".ol-icon[data-ol-toggle], .ol-open");
      const object = this._objectOf(button);
      if (!object) return;
      if (button.matches(".ol-open")) this.show(object);
      else this._toggle(object);
    }

    _toggleAll(kind) {
      const all = this.objects().filter((object) => object.kind === kind && DV.studyObjects.isTogether(object));
      this._turn((controller) => DV.studyObjects.setAllShown(all, !all.every(DV.studyObjects.isShown), controller));
    }

    _toggle(object) {
      return this._turn((controller) => DV.studyObjects.setShown(object, !DV.studyObjects.isShown(object), controller));
    }

    async _turn(how) {
      const grid = DV.viewportGrid;
      const controller = grid && grid.activeController;
      if (!controller) return;
      try {
        await how(controller);
      } catch (error) {
        console.error(error);
        if (typeof DV.setStatusText === "function") DV.setStatusText(error.message || t("Failed to load series"));
      }
    }

    // ---- the whole name ----

    _over(event) {
      if (event.pointerType === "touch") return;
      const open = event.target.closest && event.target.closest(".ol-row");
      const name = open && open.querySelector(".ol-open");
      if (!name || (event.type === "focusin" && !event.target.matches(":focus-visible"))) return;
      this._showTip(name);
    }

    _held(event) {
      clearTimeout(this._holding);
      this._wasHeld = false;
      if (event.pointerType !== "touch") this._closeTip(); // the row may be dragged from here
      const row = event.pointerType === "touch" && event.target.closest(".ol-row");
      if (!row) return;
      this._holding = setTimeout(() => {
        this._wasHeld = true;
        this._showTip(row.querySelector(".ol-open"));
      }, HOLD_MS);
    }

    _showTip(button) {
      if (this.tip && this.tip.dvOf === button) return;
      this._closeTip();
      const doc = button.ownerDocument;
      const tip = doc.createElement("div");
      tip.className = "ol-tip";
      tip.setAttribute("aria-hidden", "true"); // the button's own name says it all
      tip.dvOf = button;
      for (const [key, name] of [["olName", "ol-tip-name"], ["olAbout", "ol-tip-about"], ["olReason", "ol-tip-reason"], ["olArrival", "ol-tip-reason"]]) {
        if (!button.dataset[key]) continue;
        const line = doc.createElement("div");
        line.className = name;
        line.dir = "auto";
        line.textContent = button.dataset[key];
        tip.appendChild(line);
      }
      const row = button.closest(".ol-row");
      row.appendChild(tip);
      // Below the row; above it where the list ends.
      const card = row.closest(".viewer-card-series") || row.parentElement;
      tip.classList.toggle("is-above", tip.getBoundingClientRect().bottom > card.getBoundingClientRect().bottom);
      this.tip = tip;
    }

    _closeTip() {
      clearTimeout(this._holding);
      if (this.tip) this.tip.remove();
      this.tip = null;
    }

    close() {
      this._closeTip();
      this.host.replaceChildren();
    }
  }

  ObjectList.isListed = isListed;
  ObjectList.groupsOf = groupsOf;
  ObjectList.titleOf = titleOf;
  ObjectList.split = split;
  ObjectList.rowHtml = rowHtml;
  DV.ObjectList = ObjectList;
  if (typeof module !== "undefined" && module.exports) module.exports = ObjectList;
})((globalThis.DV = globalThis.DV || {}));
