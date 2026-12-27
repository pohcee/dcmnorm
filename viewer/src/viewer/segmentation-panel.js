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
    if (areaMm2 < 0.01) return `${(areaMm2 * 1e6).toFixed(digits(areaMm2 * 1e6))} µm²`; // on a slide
    return areaMm2 >= 100 ? `${(areaMm2 / 100).toFixed(digits(areaMm2 / 100))} cm²` : `${areaMm2.toFixed(digits(areaMm2))} mm²`;
  }

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const percent = (v) => `${Math.round(v * 100)}%`;

  let ctx = null; // {store, studyUid, studyStore, grid, off, isHeld, chosen: "segmentation|segment"}

  const host = () => DV.byId("segments-list");
  const editor = () => DV.segmentationEditor || null;
  // Whether the reader can change it: made here, and not for reading only.
  const canChange = (record) => !!(editor() && editor().canDraw && record.isOwn && record.model && !record.model.readOnly);
  // The save controller, while the study can be saved.
  const saving = () => (typeof DVStudySave !== "undefined" && DVStudySave.isActive() ? DVStudySave : null); // eslint-disable-line no-undef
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
    const { isShapes, isSurfaces } = record.model;
    const kind = isShapes && DV.shapeNames().find((n) => n.type && n.type === segment.shape);
    const size = !measured ? "" : !measured.pixels ? (ctx.store.linePlanes(record, segment).length ? t("lines or points") : t("empty")) : isShapes ? tn("{n} shape", "{n} shapes", measured.shapes) : segmentSize(measured) || (isSurfaces ? t("open") : "");
    const about = [kind && kind.label, segment.type && segment.type.meaning, segment.anatomicRegion && segment.anatomicRegion.meaning, segment.source.name].filter((x, i, all) => x && x !== name && all.indexOf(x) === i).join(" · ");
    const color = DVSegmentationModel.rgbToHex(segment.color); // eslint-disable-line no-undef
    const canEdit = canChange(record);
    const isActive = canEdit && !!editor().active && editor().active.segment === segment.uid && editor().active.segmentation === record.id;
    const isListed = !!(canEdit && editor().labels && segment.label);
    return `<li class="seg-row${isChosen ? " selected" : ""}${isActive ? " active" : ""}${segment.visible ? "" : " seg-off"}" data-seg-segment="${esc(segment.uid)}">
      ${eye(segment.visible, key, name)}
      <input type="color" class="seg-colour" value="${color}" data-seg-key="${esc(key)}/colour" title="${esc(t("Color of {name}", { name }))}" aria-label="${esc(t("Color of {name}", { name }))}"${isListed ? " disabled" : ""}>
      <button type="button" class="seg-name" data-seg-act="${canEdit ? "choose" : "go"}" data-seg-key="${esc(key)}/go"${canEdit ? ` aria-pressed="${isActive}"` : ""} title="${esc(canEdit ? t("Draw {name}", { name }) : t("Go to {name}", { name }))}">${segment.locked ? '<span class="glyphicon glyphicon-lock" aria-hidden="true"></span> ' : ""}<span class="seg-text" dir="auto">${esc(name)}</span>${about ? `<span class="seg-about" dir="auto">${esc(about)}</span>` : ""}</button>
      <span class="seg-size">${esc(size)}</span>
      ${isChosen ? `<label class="seg-range"><span>${esc(t("Opacity"))}</span><input type="range" min="0.05" max="1" step="0.05" value="${segment.opacity}" data-seg-opacity data-seg-key="${esc(key)}/opacity"><span class="seg-value">${percent(segment.opacity)}</span></label>` : ""}
      ${isChosen && isShapes ? measuredHtml(record, segment) : ""}
      ${isChosen && canEdit ? editHtml(segment, key, name, isListed) : ""}
    </li>`;
  }

  // What the file measured of the shapes of a group.
  function measuredHtml(record, segment) {
    const lines = record.model.measuredOf(segment.slot).map(({ type, unit, least, most, mean }) => t("{name}: {from} to {to}, mean {mean}", {
      name: (type && type.meaning) || t("Value"), from: DV.shapeValue({ value: least }), to: DV.shapeValue({ value: most }), mean: DV.shapeValue({ value: mean, unit }),
    }));
    return lines.length ? `<div class="seg-measured">${lines.map((text) => `<div dir="auto">${esc(text)}</div>`).join("")}</div>` : "";
  }

  const button = (act, key, text, more = "") => `<button type="button" class="btn btn-default btn-xs" data-seg-act="${act}" data-seg-key="${esc(key)}/${act}"${more}>${esc(text)}</button>`;

  // The chosen segment, where it can be changed: its name (or the label of the host's list) and what can be done with it.
  function editHtml(segment, key, name, isListed) {
    const { labels } = editor();
    let field = "";
    if (isListed) {
      const options = labels.map((l) => `<option value="${esc(l.id)}"${l.id === segment.label.id ? " selected" : ""}>${esc(l.name)}</option>`);
      if (!labels.some((l) => l.id === segment.label.id)) options.unshift(`<option value="" selected>${esc(t("{name} (no longer in the list)", { name }))}</option>`);
      field = `<select class="form-control" data-seg-label data-seg-key="${esc(key)}/label" aria-label="${esc(t("Label"))}">${options.join("")}</select>`;
    } else {
      field = `<input type="text" class="form-control" maxlength="64" list="seg-names" value="${esc(name)}" data-seg-name data-seg-key="${esc(key)}/name" aria-label="${esc(t("Name of the segment"))}" title="${esc(t("A name of the list brings its coded meaning with it"))}">`;
    }
    return `<div class="seg-edit">${field}</div>
      <div class="seg-actions">${button("go", key, t("Go to"))}${button("lock", key, segment.locked ? t("Unlock") : t("Lock"), ` aria-pressed="${segment.locked}"`)}${button("remove", key, t("Delete"))}</div>`;
  }

  // What it is saved as; one that it can't be is there, and says why.
  function encodingHtml(record) {
    if (record.model.isShapes) return `<div class="seg-note">${esc(t("Saved as slide annotations"))}</div>`;
    if (record.model.isSurfaces) return `<div class="seg-note">${esc(t("Saved as a surface segmentation"))}</div>`;
    const names = { binary: t("Yes or no for each pixel"), labelmap: t("Label map"), fractional: t("Probabilities"), rtstruct: t("Contours (RT Structure Set)") };
    const options = Object.entries(names).map(([id, name]) => {
      const why = editor().whyNotAs(record, id);
      return `<option value="${id}"${id === record.model.encoding ? " selected" : ""}${why ? ` disabled title="${esc(why)}"` : ""}>${esc(name)}</option>`;
    });
    const why = ["labelmap", "rtstruct"].map((id) => editor().whyNotAs(record, id)).filter(Boolean).join(". ");
    return `<label class="seg-saved-as"><span>${esc(t("Saved as"))}</span><select class="form-control" data-seg-encoding data-seg-key="${esc(record.id)}/encoding"${why ? ` title="${esc(why)}"` : ""}>${options.join("")}</select></label>`;
  }

  function groupActions(record) {
    const e = editor();
    if (!e || !e.canDraw || !record.model) return "";
    if (canChange(record)) {
      const canDownload = saving() && !saving().can(DV.segmentationKindOf(record)) && ctx.store.needsSave(record);
      return `${encodingHtml(record)}<div class="seg-actions">${record.model.isSurfaces ? "" : button("new", record.id, t("New segment"))}${surfacesButton(record)}${button("remove", record.id, t("Delete all"))}${canDownload ? button("download", record.id, t("Download")) : ""}</div>`;
    }
    if (record.isPartial) return "";
    return `<div class="seg-actions">${button("copy", record.id, ctx.store.mine.has(record.sop) ? t("Edit") : t("Edit a copy"))}${surfacesButton(record)}</div>`;
  }

  const surfacesButton = (record) => (editor().canMakeSurfaces(record) ? button("surfaces", record.id, t("Make surfaces")) : "");

  // Whether the study has it as it is here.
  function savedText(record) {
    const { store } = ctx;
    if (!record.isOwn || !record.model || record.model.readOnly || !saving()) return "";
    if (!store.needsSave(record)) return record.savedAs ? t("Saved") : "";
    return saving().can(DV.segmentationKindOf(record)) ? t("Not saved") : t("Not saved: this storage takes no segmentations");
  }

  // What a reader should know before they save segments on a slide that isn't DICOM, or doesn't say how large it is.
  function slideNote(record) {
    if (!record.slide || !canChange(record)) return "";
    const { grid } = record.model;
    if (!grid.planes[0].spacing && !record.model.isShapes) return t("The slide doesn't say how large its pixels are: these segments can't be saved");
    return grid.frameOfReference ? "" : t("The slide is no DICOM file: these segments belong to this file at this place. Convert the slide to DICOM first to keep them together.");
  }

  // The study's by its UID, and by its Patient ID another's: after a correction, or by mistake.
  function patientNote(record) {
    const other = record.model && ctx.store.otherPatientOf(record);
    return other ? t("It says patient ID {patient}, the study {study}: check whose it is", other) : "";
  }

  // Two saves that didn't know of each other: both are in the list.
  function isOneOfTwo(record) {
    const { mine } = ctx.store;
    const id = record.isOwn ? record.id : mine.get(record.sop);
    if (!id) return false;
    return ctx.store.all().some((r) => r !== record && (r.isOwn ? r.id : mine.get(r.sop)) === id);
  }

  // Another user's unsaved segments, which no draft could take, stay on the page for them.
  function heldHtml() {
    const name = editor() ? editor().heldFor : "";
    if (!name) return "";
    return `<div class="seg-held" role="status">${esc(t("These segments are {name}'s unsaved work, held on this page: they can't be changed", { name }))}<button type="button" class="btn btn-default btn-xs" data-seg-act="discard" data-seg-key="discard">${esc(t("Discard held work"))}</button></div>`;
  }

  function recordHtml(record) {
    const { store } = ctx;
    const isWhole = store.isWhole(record);
    const { model } = record;
    const title = record.title || t("Segmentation");
    const about = [model && model.origin && model.origin.creator.split("=")[0].split("^").filter(Boolean).join(" "), DV.segmentationDate(record), record.kind === "fractional" ? (model && model.fractionalType === "OCCUPANCY" ? t("parts of pixels") : t("probabilities")) : record.kind === "rtstruct" ? t("contours") : record.kind === "ann" ? t("shapes") : record.kind === "surface" ? t("surfaces") : "", savedText(record), isOneOfTwo(record) ? t("one of two versions") : ""].filter(Boolean).join(" · ");
    let state = "";
    if (record.state === "reading" || record.state === "listed") state = t("Reading...");
    else if (record.problem) state = record.problem;
    else if (record.isPartial) state = t("Too large to show whole");
    else if (!isWhole && record.contours) state = t("Reading...");
    else if (record.slide) {
      const { left, isShort } = store.progressOf(record);
      if (left) state = tn("Reading: {n} tile left", "Reading: {n} tiles left", left);
      else if (isShort) state = t("Not all of it can be shown at once: zoom in");
    } else if (!isWhole) state = tn("Reading: {n} image left", "Reading: {n} images left", record.loading.left.size);
    const notes = record.state === "ready" ? store.notesOf(record) : [];
    const isPlain = DV.plainSegmentations.has(record.sop);
    const canBePlain = !record.isOwn && !record.isStructures && !record.isAnnotations && !record.isSurfaces && record.state !== "unshown";
    return `<section class="seg-group${record.visible ? "" : " seg-off"}" data-seg-record="${esc(record.id)}">
      <div class="seg-head">${model ? eye(record.visible, record.id, title) : ""}<span class="seg-title" dir="auto" title="${esc(title)}">${esc(title)}</span></div>
      ${about ? `<div class="seg-note" dir="auto">${esc(about)}</div>` : ""}
      ${state ? `<div class="seg-note" role="status">${esc(state)}</div>` : ""}
      ${notes.length ? `<details class="seg-note"><summary>${esc(t("Notes on the file"))}</summary>${notes.map((n) => `<div dir="auto">${esc(n)}</div>`).join("")}</details>` : ""}
      ${patientNote(record) ? `<div class="seg-note seg-warning" dir="auto" role="alert">${esc(patientNote(record))}</div>` : ""}
      ${slideNote(record) ? `<div class="seg-note">${esc(slideNote(record))}</div>` : ""}
      ${model ? `<ul class="seg-list">${model.segments.map((s) => segmentHtml(record, s, isWhole)).join("")}</ul>` : ""}
      ${groupActions(record)}
      ${canBePlain ? `<button type="button" class="seg-plain" data-seg-act="plain" data-seg-key="${esc(record.id)}/plain">${esc(isPlain ? t("Not as plain frames") : t("Show as plain frames"))}</button>` : ""}
    </section>`;
  }

  // The tab is there once a study has something for it: segmentations, or parametric maps (parametric-map-panel.js).
  const has = { segments: false, maps: false };
  function showTab(what) {
    const tab = DV.byId("sidebar-tab-segments");
    Object.assign(has, what);
    if (!tab) return;
    const name = has.segments || !has.maps ? t("Segments") : t("Maps");
    if (tab.textContent.trim() !== name) tab.textContent = name;
    if (!tab.hidden) return;
    tab.hidden = false;
    if (typeof DVFindingsPanel !== "undefined") DVFindingsPanel.enableTab("segments"); // eslint-disable-line no-undef
    if (DV.viewerConfig && DV.viewerConfig.paint) DV.viewerConfig.paint(); // the sidebar has something in it now
  }

  // What an element is of: two that are of the same thing are one, drawn again.
  const OF = ["data-seg-key", "data-seg-record", "data-seg-segment", "data-map-key", "data-map-record", "type"];
  const isSame = (a, b) => a.nodeName === b.nodeName && (a.nodeType !== 1 || OF.every((name) => a.getAttribute(name) === b.getAttribute(name)));
  function take(old, fresh) {
    const { value, checked } = fresh; // before its children go to `old`
    if (old.nodeType !== 1) {
      if (old.nodeValue !== fresh.nodeValue) old.nodeValue = fresh.nodeValue;
      return;
    }
    for (const { name } of [...old.attributes]) if (!fresh.hasAttribute(name) && !(name === "open" && old.nodeName === "DETAILS")) old.removeAttribute(name);
    for (const { name, value } of fresh.attributes) if (old.getAttribute(name) !== value) old.setAttribute(name, value);
    takeChildren(old, fresh);
    // What a field shows is no attribute once somebody has changed it.
    if (old.nodeName === "INPUT" && old.checked !== checked) old.checked = checked;
    if ((old.nodeName === "INPUT" || old.nodeName === "SELECT") && old.value !== value) old.value = value;
  }
  function takeChildren(old, fresh) {
    const nodes = [...fresh.childNodes]; // those that are put into `old` leave `fresh`
    nodes.forEach((node, i) => {
      const there = old.childNodes[i];
      if (!there) old.append(node);
      else if (isSame(there, node)) take(there, node);
      else there.replaceWith(node);
    });
    while (old.childNodes.length > nodes.length) old.lastChild.remove();
  }

  /** Draws `html` in `box`, and keeps the elements that are the same: a press on a button, or a place in a text, outlives it. */
  function redraw(box, html) {
    const fresh = document.createElement("template");
    fresh.innerHTML = html;
    takeChildren(box, fresh.content);
  }

  function render() {
    if (!ctx) return;
    const list = records();
    if (list.length) showTab({ segments: true });
    const box = host();
    if (!box || !isOpen() || ctx.isHeld) return;
    for (const record of list) if (record.state === "listed") ctx.store.describe(record);
    // Read whole now, for the sizes.
    for (const record of list) if (record.state === "ready" && !ctx.store.isWhole(record) && !record.isPartial) ctx.store.wantSizes(record);
    const before = box.contains(document.activeElement) ? document.activeElement : null;
    const focused = before && before.getAttribute("data-seg-key");
    // Where the reader is in a name they are about to type over: without it their letters would go before the old name.
    const at = before && before.hasAttribute("data-seg-name") ? [before.selectionStart, before.selectionEnd, before.selectionDirection] : null;
    const isAll = at && at[0] === 0 && at[1] === before.value.length;
    const names = `<datalist id="seg-names">${DV.segmentCodes.names().map((name) => `<option value="${esc(name)}"></option>`).join("")}</datalist>`;
    redraw(box, list.length ? styleHtml(ctx.store.style) + heldHtml() + list.map(recordHtml).join("") + names : has.maps ? "" : `<div class="fm-hint">${esc(t("No segmentations in this study."))}</div>`);
    if (focused) {
      const again = [...box.querySelectorAll("[data-seg-key]")].find((el) => el.getAttribute("data-seg-key") === focused);
      if (again) again.focus();
      if (again && at) again.setSelectionRange(at[0], isAll ? again.value.length : at[1], at[2]);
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

  // While something is being painted the sizes follow a little behind the pixels.
  let later = 0;
  function scheduleQuiet() {
    if (!later) {
      later = setTimeout(() => {
        later = 0;
        schedule();
      }, 250);
    }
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
    if (button.getAttribute("data-seg-act") === "discard") {
      const name = editor().heldFor;
      if (window.confirm(t("Discard {name}'s unsaved segments? They are not kept anywhere else and can't be brought back.", { name }))) saving().discardHeld(["segmentations"]);
      return;
    }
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
        store.goTo(ref, { by: "reader" }).then((isShown) => {
          if (isShown) return;
          const { record, segment } = store.find(ref) || {};
          const isEmpty = segment && store.isWhole(record) && !record.model.measure(segment.slot).pixels && !store.linePlanes(record, segment).length;
          failed(new Error(isEmpty ? t("There is nothing in {name} yet", { name: segment.name }) : t("The images it belongs to are not in this study")));
        }, failed);
        break;
      case "choose": {
        const key = `${ref.segmentation}|${ref.segment}`;
        ctx.chosen = ctx.chosen === key && editor().active && editor().active.segment === ref.segment ? "" : key;
        change(() => editor().setActive(ref, "reader"));
        if (DV.segmentTools) DV.segmentTools.suit(ctx.grid && ctx.grid.activeController);
        schedule();
        break;
      }
      case "new":
        change(() => {
          editor().addForReader({ into: ref.segmentation });
          ctx.chosen = `${editor().active.segmentation}|${editor().active.segment}`;
        });
        schedule();
        break;
      case "lock":
        change(() => editor().setProperties(ref, { locked: !store.find(ref).segment.locked }));
        break;
      case "remove":
        change(() => editor().remove(ref));
        break;
      case "copy":
        editor().copyOf(ref.segmentation).then((copy) => {
          if (ctx && copy.model.segments[0]) ctx.chosen = `${copy.id}|${copy.model.segments[0].uid}`;
          schedule();
        }, failed);
        break;
      case "surfaces":
        editor().makeSurfaces(ref.segmentation).then(schedule, failed);
        break;
      case "download":
        saving().downloadPart("segmentations").then(schedule, failed);
        break;
      case "plain":
        plain(ref.segmentation).catch(failed);
        break;
      default: break;
    }
  }

  function change(fn) {
    try {
      fn();
    } catch (error) {
      if (!error.code) throw error;
      DV.setStatusText(error.message);
    }
  }

  // A name of the list brings its codes; another one keeps those that there are.
  function rename(ref, text) {
    const name = text.trim();
    const { segment } = ctx.store.find(ref) || {};
    if (name && segment && name !== segment.name) change(() => editor().setProperties(ref, { name, ...(DV.segmentCodes.find(name) || {}) }));
    schedule();
  }

  // While a slider or a colour is being chosen its control stays as it is; the images follow at once.
  function onInput(event) {
    const el = event.target;
    const isDone = event.type === "change";
    ctx.isHeld = !isDone;
    const { store } = ctx;
    const style = el.getAttribute("data-seg-style");
    if (el.hasAttribute("data-seg-name")) {
      if (isDone) rename(refOf(el), el.value);
      return;
    }
    if (el.hasAttribute("data-seg-encoding")) {
      if (isDone) change(() => editor().setEncoding(refOf(el).segmentation, el.value));
      schedule();
      return;
    }
    if (el.hasAttribute("data-seg-label")) {
      const label = editor().labels.find((l) => l.id === el.value);
      if (isDone && label) {
        const { name, color, type, category, anatomicRegion, laterality } = editor().segmentProps({ label });
        change(() => editor().setProperties(refOf(el), { name, color, type, category, anatomicRegion, laterality, label }));
      }
      return;
    }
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
      box.addEventListener("focusout", () => {
        if (ctx) ctx.isHeld = false;
      }, { signal });
      box.addEventListener("keydown", (event) => {
        if (!event.target.matches("input, select")) return;
        event.stopPropagation(); // an arrow moves the slider, not the images
        if (event.key === "Enter" && event.target.hasAttribute("data-seg-name")) event.target.blur();
      }, { signal });
    }
    const offs = [store.on(({ draw }) => (draw ? scheduleQuiet() : schedule()))];
    if (editor()) offs.push(editor().on((what) => what !== "tool" && schedule()));
    ctx.off = () => offs.forEach((off) => off());
    render();
    return true;
  }

  function close() {
    if (!ctx) return;
    ctx.off();
    if (ctx.end) ctx.end.abort();
    ctx = null;
    Object.assign(has, { segments: false, maps: false });
  }

  Object.assign(DV, { segmentSize, segmentationPanel: { init, close, render: schedule, refresh: render, showTab, isOpen, redraw } });
  if (typeof module !== "undefined" && module.exports) module.exports = { segmentSize };
})((globalThis.DV = globalThis.DV || {}));
