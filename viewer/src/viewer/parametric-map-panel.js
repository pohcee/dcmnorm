/**
 * The parametric maps of the open studies in the sidebar's Segments tab, over the segmentations (#maps-list): which there are, which one is shown, its colours,
 * its range in the map's unit and its opacity.
 *
 *   DV.parametricMapPanel.init({store, studyUid, studyStore, grid}), close(), refresh()
 *   show(id)   opens the tab at a map
 */
(function (DV) {
  "use strict";
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let ctx = null; // {store, studyUid, studyStore, grid, off, end, isHeld}
  const host = () => DV.byId("maps-list");

  function records() {
    const { store, studyUid } = ctx;
    return [...store.records(studyUid), ...store.all().filter((r) => r.studyUid !== studyUid)];
  }

  const button = (act, id, label) => `<button type="button" class="btn btn-default btn-xs" data-map-act="${act}" data-map-key="${esc(id)}/${act}">${esc(label)}</button>`;

  // What a number field shows of a value: as many digits as the range can tell, not those of a 32 bit float.
  const fieldText = (value, span) => String(Number(DV.mapValueText(value, span)));

  function styleHtml(record, map, style) {
    const { store } = ctx;
    const key = (name) => `data-map-style="${name}" data-map-key="${esc(record.id)}/${name}"`;
    const maps = [...(record.palette ? [record.palette] : []), ...DV.CM_COLORMAPS];
    const span = style.high - style.low;
    const unit = DV.mapUnitText(map);
    const colors = store.colormapOf(record, style);
    const check = (name, label) => `<label class="seg-check"><input type="checkbox" ${key(name)}${style[name] ? " checked" : ""}><span>${esc(label)}</span></label>`;
    const field = (name, label) => `<input type="number" class="form-control" step="any" value="${esc(fieldText(style[name], span))}" ${key(name)} aria-label="${esc(label)}">`;
    return `<div class="map-ramp" aria-hidden="true"></div>
      <div class="map-range">${field("low", t("Lowest value of the colors"))}<span>${esc(unit)}</span>${field("high", t("Highest value of the colors"))}</div>
      <label class="seg-saved-as"><span>${esc(t("Colors"))}</span><select class="form-control" ${key("colormap")}>${maps.map((m) => `<option value="${esc(m.id)}"${m.id === colors.id ? " selected" : ""}>${esc(m.label)}</option>`).join("")}</select></label>
      <label class="seg-range"><span>${esc(t("Opacity"))}</span><input type="range" min="0" max="1" step="0.05" value="${style.opacity}" ${key("opacity")}><span class="seg-value">${Math.round(style.opacity * 100)}%</span></label>
      ${check("below", t("Color values below the range too"))}
      ${check("smooth", t("Smooth between pixels"))}
      <div class="seg-actions">${button("go", record.id, t("Go to"))}${button("reset", record.id, t("Reset range"))}</div>`;
  }

  const canSave = () => typeof DVStudySave !== "undefined" && DVStudySave.can("pm"); // eslint-disable-line no-undef

  function noteOf(record) {
    if (record.state === "listed" || record.state === "reading") return t("Reading...");
    if (record.problem) return record.problem;
    if (record.state !== "ready") return "";
    const isUnsaved = record.isOwn && ctx.store.needsSave(record) ? (canSave() ? t("Not saved") : t("Not saved: this storage takes no parametric maps")) : "";
    if (!record.visible) return isUnsaved;
    const { isShort } = ctx.store.progressOf(record);
    if (isShort) return t("Not all of it can be shown at once: zoom in");
    if (ctx.store.isNowhere(record)) return t("None of the images that are here is one that it lies on");
    const { isTooLarge, isOutside, isReading } = record.model.grid.kind === "planes" ? ctx.store.inVolumes(record) : {};
    if (isTooLarge) return t("Too large for MPR and 3D: it is shown on its images only");
    if (isOutside) return t("MPR and 3D have the first image at each place, and it is of another: it is shown on its images only");
    return ctx.store.styleOf(record) && !isReading ? isUnsaved : t("Reading...");
  }

  const madeBy = ({ model: { made: { source } } }) => [source.name, source.version].filter(Boolean).join(" ");

  function recordHtml(record) {
    const { store } = ctx;
    const map = store.mapOf(record);
    const name = map ? DV.mapName(record, map) : record.title || t("Parametric map");
    const about = [record.title !== name && record.title, map && DV.mapUnitText(map), DV.segmentationDate(record), record.isOwn && t("Made by {name}", { name: madeBy(record) })].filter(Boolean).join(" · ");
    const label = record.visible ? t("Hide {name}", { name }) : t("Show {name}", { name });
    const style = record.state === "ready" && record.visible ? store.styleOf(record) : null;
    const other = record.model && store.otherPatientOf(record);
    const pick = record.maps.length > 1
      ? `<select class="form-control map-pick" data-map-pick data-map-key="${esc(record.id)}/pick" aria-label="${esc(t("Which map of the file"))}">${record.maps.map((m, i) => `<option value="${i}"${i === record.at ? " selected" : ""}>${esc(`${DV.mapName(record, m)} [${DV.mapUnitText(m)}]`)}</option>`).join("")}</select>` : "";
    const note = noteOf(record);
    return `<section class="seg-group${record.visible ? "" : " seg-off"}" data-map-record="${esc(record.id)}">
      <div class="seg-head">${record.state === "unshown" ? "" : `<button type="button" class="seg-eye" data-map-act="eye" data-map-key="${esc(record.id)}/eye" aria-pressed="${record.visible}" title="${esc(label)}" aria-label="${esc(label)}"><span class="glyphicon glyphicon-eye-${record.visible ? "open" : "close"}" aria-hidden="true"></span></button>`}<span class="seg-title" dir="auto" title="${esc(name)}">${esc(name)}</span></div>
      ${about ? `<div class="seg-note" dir="auto">${esc(about)}</div>` : ""}
      ${note ? `<div class="seg-note" role="status">${esc(note)}</div>` : ""}
      ${other ? `<div class="seg-note seg-warning" dir="auto" role="alert">${esc(t("It says patient ID {patient}, the study {study}: check whose it is", other))}</div>` : ""}
      ${pick}
      ${style ? styleHtml(record, map, style) : ""}
      ${record.isOwn && !record.model.extension && !store.isHeld(record) ? `<div class="seg-actions">${button("delete", record.id, t("Delete"))}</div>` : ""}
      ${record.visible && record.warnings.length ? `<details class="seg-note"><summary>${esc(t("Notes on the file"))}</summary>${record.warnings.map((w) => `<div>${esc(w)}</div>`).join("")}</details>` : ""}
    </section>`;
  }

  // Another user's unsaved maps, which no draft could take, stay on the page for them.
  function heldHtml() {
    const name = ctx.store.heldFor;
    if (!name) return "";
    return `<div class="seg-held" role="status">${esc(t("These parametric maps are {name}'s unsaved work, held on this page: they can't be changed", { name }))}<button type="button" class="btn btn-default btn-xs" data-map-act="discard" data-map-key="discard">${esc(t("Discard held work"))}</button></div>`;
  }

  function discard() {
    const name = ctx.store.heldFor;
    if (window.confirm(t("Discard {name}'s unsaved parametric maps? They are not kept anywhere else and can't be brought back.", { name }))) DVStudySave.discardHeld(["parametricMaps"]); // eslint-disable-line no-undef
  }

  function render() {
    if (!ctx) return;
    const list = records();
    if (list.length) DV.segmentationPanel.showTab({ maps: true });
    const box = host();
    if (!box || ctx.isHeld || !DV.segmentationPanel.isOpen()) return;
    for (const record of list) if (record.state === "listed") ctx.store.describe(record);
    const focused = box.contains(document.activeElement) && document.activeElement.getAttribute("data-map-key");
    DV.segmentationPanel.redraw(box, heldHtml() + list.map(recordHtml).join(""));
    // By script: the page's policy may allow no style in the HTML.
    for (const el of box.querySelectorAll(".map-ramp")) {
      const record = ctx.store.record(idOf(el));
      const colors = ctx.store.colormapOf(record, ctx.store.styleOf(record));
      el.style.background = DV.cmCssGradient(colors, colors.id === "file" ? 64 : 16).replace("to top", "to right");
    }
    const again = focused && [...box.querySelectorAll("[data-map-key]")].find((el) => el.getAttribute("data-map-key") === focused);
    if (again) again.focus();
  }

  let queued = false;
  function schedule() {
    if (queued) return;
    queued = true;
    window.requestAnimationFrame(() => {
      queued = false;
      render();
    });
  }

  const idOf = (el) => {
    const of = el.closest("[data-map-record]");
    return of && of.getAttribute("data-map-record");
  };

  function onClick(event) {
    const el = event.target.closest("[data-map-act]");
    if (el && el.getAttribute("data-map-act") === "discard") return void discard();
    const id = el && idOf(el);
    if (!id) return;
    const { store } = ctx;
    const act = el.getAttribute("data-map-act");
    if (act === "eye") store.setVisible(id, !store.record(id).visible, "reader");
    else if (act === "reset") store.resetRange(id, "reader");
    else if (act === "delete") store.remove(store.record(id), "reader");
    else {
      const failed = (error) => ctx && ctx.store === store && DV.setStatusText((error && error.message) || t("The images it belongs to are not in this study"));
      store.goTo({ parametricMap: id }, { by: "reader" }).then((isShown) => isShown || failed(), failed);
    }
  }

  function onInput(event) {
    const el = event.target;
    const id = idOf(el);
    const isDone = event.type === "change";
    if (!id) return;
    ctx.isHeld = !isDone;
    const { store } = ctx;
    if (el.hasAttribute("data-map-pick")) {
      if (isDone) store.setMap(id, Number(el.value), "reader");
      return;
    }
    const name = el.getAttribute("data-map-style");
    // A number while it is being typed isn't one yet.
    if (!name || (el.type === "number" && (!isDone || el.value === ""))) {
      if (isDone) schedule();
      return;
    }
    store.setStyle(id, { [name]: el.type === "checkbox" ? el.checked : name === "colormap" ? el.value : Number(el.value) }, "reader");
    if (el.type === "range") el.parentElement.querySelector(".seg-value").textContent = `${Math.round(el.value * 100)}%`;
    if (isDone) schedule(); // also when it was refused: the field has what holds
  }

  function init({ store, studyUid, studyStore, grid } = {}) {
    if (ctx || !store || !studyUid) return !!ctx;
    ctx = { store, studyUid, studyStore, grid, isHeld: false };
    const box = host();
    if (box) {
      const { signal } = (ctx.end = new AbortController());
      box.addEventListener("click", onClick, { signal });
      box.addEventListener("input", onInput, { signal });
      box.addEventListener("change", onInput, { signal });
      box.addEventListener("focusout", () => {
        if (ctx) ctx.isHeld = false;
      }, { signal });
      box.addEventListener("keydown", (event) => {
        if (event.target.matches("input, select")) event.stopPropagation(); // an arrow moves the slider, not the images
        if (event.key === "Enter" && event.target.type === "number") event.target.blur();
      }, { signal });
    }
    ctx.off = store.on(schedule);
    render();
    return true;
  }

  function close() {
    if (!ctx) return;
    ctx.off();
    if (ctx.end) ctx.end.abort();
    ctx = null;
    if (host()) host().innerHTML = "";
  }

  function show(id) {
    if (!ctx || typeof DVFindingsPanel === "undefined") return; // eslint-disable-line no-undef
    DVFindingsPanel.showTab("segments"); // eslint-disable-line no-undef
    render();
    const at = [...host().querySelectorAll("[data-map-record]")].find((el) => el.getAttribute("data-map-record") === id);
    if (at) at.scrollIntoView({ block: "nearest" });
  }

  DV.parametricMapPanel = { init, close, show, refresh: render, viewChanged: schedule };
})((globalThis.DV = globalThis.DV || {}));
