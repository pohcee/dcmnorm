/**
 * The sidebar's Segments tab: the segmentations of the open studies and their segments, and how they are drawn. What it shows and
 * changes is the store's (segmentation-store.js, DV.segmentations); the tab itself is findings-panel.js's, there once the
 * study has a segmentation.
 *
 *   DV.segmentationPanel.init({store, studyUid, studyStore, grid}), close(), render(), refresh() (at once)
 *   DV.segmentSize(measured)  "12.3 mL", "4.5 cm²" or "" (node tests)
 */
(function (DV) {
  "use strict";
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  /** The size of a segment from Segmentation.measure: a volume, or the area of one on one image. */
  function segmentSize(measured) {
    if (!measured) return "";
    const { volumeMl, areaMm2 } = measured;
    const digits = (v) => (v >= 100 ? 0 : v >= 10 ? 1 : 2);
    if (volumeMl != null) return `${volumeMl.toFixed(digits(volumeMl))} mL`;
    if (areaMm2 == null) return "";
    return areaMm2 >= 100 ? `${(areaMm2 / 100).toFixed(digits(areaMm2 / 100))} cm²` : `${areaMm2.toFixed(digits(areaMm2))} mm²`;
  }

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const percent = (v) => `${Math.round(v * 100)}%`;

  let ctx = null; // {store, studyUid, studyStore, grid, off, isHeld, chosen: "segmentation|segment"}

  const host = () => DV.byId("segments-list");
  const isOpen = () => !!(typeof DVFindingsPanel !== "undefined" && DVFindingsPanel.currentTab && DVFindingsPanel.currentTab() === "segments"); // eslint-disable-line no-undef

  // The open study's own first, then those of the others that are open.
  function records() {
    const { store, studyUid } = ctx;
    const own = store.records(studyUid);
    return [...own, ...store.all().filter((r) => r.studyUid !== studyUid)];
  }

  function eye(isOn, key, name) {
    const label = isOn ? t("Hide {name}", { name }) : t("Show {name}", { name });
    return `<button type="button" class="seg-eye" data-seg-act="eye" data-seg-key="${esc(key)}/eye" aria-pressed="${isOn}" title="${esc(label)}" aria-label="${esc(label)}"><span class="glyphicon glyphicon-eye-${isOn ? "open" : "close"}" aria-hidden="true"></span></button>`;
  }

  function styleHtml({ mode, width, opacity }) {
    const modes = [["outline", t("Outline")], ["fill", t("Fill")], ["both", t("Both")]];
    return `<div class="seg-style" role="group" aria-label="${esc(t("How segments are drawn"))}">
      <div class="btn-group btn-group-xs seg-modes">${modes
        .map(([id, label]) => `<button type="button" class="btn btn-default${id === mode ? " active" : ""}" data-seg-mode="${id}" data-seg-key="mode/${id}" aria-pressed="${id === mode}">${esc(label)}</button>`)
        .join("")}</div>
      <label class="seg-range"><span>${esc(t("Line"))}</span><input type="range" min="1" max="6" step="1" value="${width}" data-seg-style="width" data-seg-key="style/width"${mode === "fill" ? " disabled" : ""}><span class="seg-value">${width}</span></label>
      <label class="seg-range"><span>${esc(t("Opacity"))}</span><input type="range" min="0" max="1" step="0.05" value="${opacity}" data-seg-style="opacity" data-seg-key="style/opacity"${mode === "outline" ? " disabled" : ""}><span class="seg-value">${percent(opacity)}</span></label>
    </div>`;
  }

  function segmentHtml(record, segment, isWhole) {
    const key = `${record.id}|${segment.uid}`;
    const measured = isWhole ? record.model.measure(segment.slot) : null;
    const name = segment.name || t("Segment {number}", { number: segment.number });
    const isChosen = ctx.chosen === key;
    const about = [segment.type && segment.type.meaning, segment.anatomicRegion && segment.anatomicRegion.meaning, segment.source.name].filter((x, i, all) => x && x !== name && all.indexOf(x) === i).join(" · ");
    const color = DVSegmentationModel.rgbToHex(segment.color); // eslint-disable-line no-undef
    return `<li class="seg-row${isChosen ? " selected" : ""}${segment.visible ? "" : " seg-off"}" data-seg-segment="${esc(segment.uid)}">
      ${eye(segment.visible, key, name)}
      <input type="color" class="seg-colour" value="${color}" data-seg-key="${esc(key)}/colour" title="${esc(t("Color of {name}", { name }))}" aria-label="${esc(t("Color of {name}", { name }))}">
      <button type="button" class="seg-name" data-seg-act="go" data-seg-key="${esc(key)}/go" title="${esc(t("Go to {name}", { name }))}"><span class="seg-text" dir="auto">${esc(name)}</span>${about ? `<span class="seg-about" dir="auto">${esc(about)}</span>` : ""}</button>
      <span class="seg-size">${measured && !measured.pixels ? esc(t("empty")) : esc(segmentSize(measured))}</span>
      ${isChosen ? `<label class="seg-range"><span>${esc(t("Opacity"))}</span><input type="range" min="0.05" max="1" step="0.05" value="${segment.opacity}" data-seg-opacity data-seg-key="${esc(key)}/opacity"><span class="seg-value">${percent(segment.opacity)}</span></label>` : ""}
    </li>`;
  }

  function recordHtml(record) {
    const { store } = ctx;
    const isWhole = store.isWhole(record);
    const { model } = record;
    const title = record.title || t("Segmentation");
    const about = [model && model.origin && model.origin.creator.split("=")[0].split("^").filter(Boolean).join(" "), DV.segmentationDate(record), record.kind === "fractional" ? t("probabilities") : ""].filter(Boolean).join(" · ");
    let state = "";
    if (record.state === "reading" || record.state === "listed") state = t("Reading...");
    else if (record.problem) state = record.problem;
    else if (record.isPartial) state = t("Too large to show whole");
    else if (!isWhole) state = tn("Reading: {n} image left", "Reading: {n} images left", record.loading.left.size);
    const isPlain = DV.plainSegmentations.has(record.sop);
    const canBePlain = !record.isOwn && record.state !== "unshown";
    return `<section class="seg-group${record.visible ? "" : " seg-off"}" data-seg-record="${esc(record.id)}">
      <div class="seg-head">${model ? eye(record.visible, record.id, title) : ""}<span class="seg-title" dir="auto" title="${esc(title)}">${esc(title)}</span></div>
      ${about ? `<div class="seg-note" dir="auto">${esc(about)}</div>` : ""}
      ${state ? `<div class="seg-note" role="status">${esc(state)}</div>` : ""}
      ${model ? `<ul class="seg-list">${model.segments.map((s) => segmentHtml(record, s, isWhole)).join("")}</ul>` : ""}
      ${canBePlain ? `<button type="button" class="seg-plain" data-seg-act="plain" data-seg-key="${esc(record.id)}/plain">${esc(isPlain ? t("Not as plain frames") : t("Show as plain frames"))}</button>` : ""}
    </section>`;
  }

  function render() {
    if (!ctx) return;
    const list = records();
    const tab = DV.byId("sidebar-tab-segments");
    if (tab && list.length && tab.hidden) {
      tab.hidden = false;
      if (typeof DVFindingsPanel !== "undefined") DVFindingsPanel.enableTab("segments"); // eslint-disable-line no-undef
      if (DV.viewerConfig && DV.viewerConfig.paint) DV.viewerConfig.paint(); // the sidebar has something in it now
    }
    const box = host();
    if (!box || !isOpen() || ctx.isHeld) return;
    for (const record of list) if (record.state === "listed") ctx.store.describe(record);
    // Read whole now, for the sizes.
    for (const record of list) if (record.state === "ready" && !ctx.store.isWhole(record) && !record.isPartial) ctx.store.want(record, record.loading.at);
    const focused = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-seg-key") : null;
    box.innerHTML = list.length ? styleHtml(ctx.store.style) + list.map(recordHtml).join("") : `<div class="fm-hint">${esc(t("No segmentations in this study."))}</div>`;
    if (focused) {
      const again = [...box.querySelectorAll("[data-seg-key]")].find((el) => el.getAttribute("data-seg-key") === focused);
      if (again) again.focus();
    }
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

  const refOf = (el) => {
    const record = el.closest("[data-seg-record]");
    const segment = el.closest("[data-seg-segment]");
    return record && { segmentation: record.getAttribute("data-seg-record"), ...(segment ? { segment: segment.getAttribute("data-seg-segment") } : {}) };
  };

  async function plain(id) {
    const { store, studyStore, grid } = ctx;
    const record = store.record(id);
    const isPlain = DV.plainSegmentations.has(record.sop);
    if (isPlain) DV.plainSegmentations.delete(record.sop);
    else DV.plainSegmentations.add(record.sop);
    const entry = await studyStore.reloadStudyMetadata(record.studyUid);
    if (!ctx) return;
    const index = entry.seriesList.findIndex((s) => (s.instances || []).some((i) => i.sopInstanceUID === record.sop));
    if (index >= 0) await grid.activateSeriesInPane(grid.activeIndex, record.studyUid, index);
  }

  function onClick(event) {
    const button = event.target.closest("button");
    if (!button) return;
    const { store } = ctx;
    const mode = button.getAttribute("data-seg-mode");
    if (mode) return void store.setStyle({ mode });
    const ref = refOf(button);
    if (!ref) return;
    const failed = (error) => ctx && DV.setStatusText((error && error.message) || t("Could not show the segment"));
    switch (button.getAttribute("data-seg-act")) {
      case "eye": {
        const { record, segment } = store.find(ref);
        store.setVisible(ref, !(segment || record).visible, "reader");
        break;
      }
      case "go":
        ctx.chosen = `${ref.segmentation}|${ref.segment}`;
        schedule();
        store.goTo(ref, { by: "reader" }).then((isShown) => !isShown && failed(new Error(t("The images it belongs to are not in this study"))), failed);
        break;
      case "plain":
        plain(ref.segmentation).catch(failed);
        break;
      default: break;
    }
  }

  // While a slider or a colour is being chosen its control stays as it is; the images follow at once.
  function onInput(event) {
    const el = event.target;
    const isDone = event.type === "change";
    ctx.isHeld = !isDone;
    const { store } = ctx;
    const style = el.getAttribute("data-seg-style");
    if (style) store.setStyle({ [style]: Number(el.value) });
    else if (el.type === "color") store.setSegment(refOf(el), { color: DVSegmentationModel.hexToRgb(el.value) }, "reader"); // eslint-disable-line no-undef
    else if (el.hasAttribute("data-seg-opacity")) store.setSegment(refOf(el), { opacity: Number(el.value) }, "reader");
    const value = el.type === "range" && el.parentElement.querySelector(".seg-value");
    if (value) value.textContent = style === "width" ? el.value : percent(Number(el.value));
    if (isDone) schedule();
  }

  function init({ store, studyUid, studyStore, grid } = {}) {
    if (ctx || !store || !studyUid) return !!ctx;
    ctx = { store, studyUid, studyStore, grid, isHeld: false, chosen: "" };
    const box = host();
    if (box) {
      const { signal } = (ctx.end = new AbortController());
      box.addEventListener("click", onClick, { signal });
      box.addEventListener("input", onInput, { signal });
      box.addEventListener("change", onInput, { signal });
      box.addEventListener("keydown", (event) => event.target.matches("input") && event.stopPropagation(), { signal }); // an arrow moves the slider, not the images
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
  }

  Object.assign(DV, { segmentSize, segmentationPanel: { init, close, render: schedule, refresh: render } });
  if (typeof module !== "undefined" && module.exports) module.exports = { segmentSize };
})((globalThis.DV = globalThis.DV || {}));
