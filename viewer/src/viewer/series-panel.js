/**
 * SeriesPanel - builds/owns the "Series" card's accordion of studies: one collapsible panel per related study (exact
 * PatientID+DOB match), current study expanded by default. A collapsed
 * panel shows only the lightweight search-result metadata (date/description/
 * modality); expanding it (Bootstrap's show.bs.collapse) triggers a full
 * StudyStore.getOrLoadStudy() fetch and builds that study's thumbnail grid,
 * cached on the panel so re-collapsing/re-expanding doesn't rebuild.
 *
 * Thumbnails are click targets (onThumbnailClick callback) and HTML5 drag
 * sources (dragstart payload: JSON {studyUid, seriesIndex} under the
 * "application/json" MIME type) for a ViewportGrid to consume.
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

function seriesPanelFormatStudyDate(yyyymmdd) {
  return DVDateFormat.format(yyyymmdd);
}

function seriesPanelSanitizeId(studyInstanceUID) {
  return String(studyInstanceUID || "").replace(/[^a-zA-Z0-9]/g, "-");
}

// The thumbnail being dragged ({ studyUid, seriesIndex }), or null: currentThumbnailDrag.
let spThumbnailDrag = null;
function currentThumbnailDrag() {
  return spThumbnailDrag;
}

// What a study is of: the kinds of its images. A report, key images or a presentation state say so only where there is nothing else.
const NO_IMAGES = new Set(["KO", "PR", "SR", "DOC", "SEG", "RTSTRUCT", "RTPLAN", "RTRECORD", "RTINTENT", "RTSEGANN", "REG", "FID", "PLAN", "ANN", "RWV", "AU", "SMR", "STAIN", "TEXTUREMAP"]);
function modalitiesOf(modalities) {
  const all = [...new Set((modalities || []).filter(Boolean))];
  const ofImages = all.filter((modality) => !NO_IMAGES.has(String(modality).trim().toUpperCase()));
  return ofImages.length ? ofImages : all;
}

// The mark of a whole slide image in the list: three levels of a pyramid, each in a channel's colour when it has several.
function slideBadge({ slide, slideChannels: channels }) {
  const levels = slide.levels.length;
  const title = channels > 1
    ? t("Whole slide image · levels: {levels} · channels: {channels}", { levels, channels })
    : t("Whole slide image · levels: {levels}", { levels });
  const [top, middle, base] = channels > 1 ? ["#6fb1ff", "#6fe08a", "#ff8a80"] : ["currentColor", "currentColor", "currentColor"];
  return `<div class='thumb-badge thumb-slide-icon' ${channels > 1 ? "data-channels " : ""}title='${DV.escapeHtml(title)}'><svg viewBox='0 0 12 12' width='12' height='12' aria-hidden='true'><path fill='${top}' d='M6 .5 8 3.5H4z'/><path fill='${middle}' d='M3.4 4.5h5.2l1.6 3H1.8z'/><path fill='${base}' d='M1.3 8.5h9.4l1.3 3H0z'/></svg></div>`;
}

const listedAt = ({ studyDate, studyTime }) => `${studyDate || ""}${studyTime || ""}`;

class SeriesPanel {
  constructor(studyStore, containerEl) {
    this.studyStore = studyStore;
    this.$container = $(containerEl);
    this.currentStudyUid = null;
    this.panels = new Map(); // studyUid -> {$panel, $body, built}
    this.studies = []; // the summaries of the studies it lists
    // Last list passed to setActiveThumbnails - re-applied whenever a study's thumbnail grid
    // (re)builds (see _onExpand's own tail), since ViewportGrid can highlight a series before
    // its study's thumbnails exist in the DOM yet (e.g. the very first series loaded on page
    // load, highlighted concurrently with - and possibly before - render()'s own initial build).
    // A plain DOM class toggle at the time of that call would silently find nothing and never
    // retry; this makes the highlight durable across a (re)build instead.
    this._lastActiveThumbnailList = [];
    // Studies with a series in some pane, as of the last setActiveThumbnails. A study that comes
    // on screen is expanded once, so the reader may collapse it again while it stays there.
    this._shownStudyUids = new Set();

    this._openLists = new Map(); // studyUid -> whether its list of what is no image is open, also over a new render()
    this.onListToggled = null; // (open, byReader) => void, of the open study's: set by findings-panel.js

    // Set by viewer-main.js.
    this.onThumbnailClick = null; // ({studyUid, seriesIndex}) => void
    // Set by StudyArrival (study-arrival.js): (studyUid) -> the StudySource's studyState, for a study that is still coming in.
    this.arrivalOf = null;
    // ... (studyUid) -> what its header says of that (DV.loadText's), and tries again what failed of a series.
    this.loadTextOf = null;
    this.tryAgain = null;
    // (studyEntry) => why no pane may show that study, or "". Such a study has no pictures here either: the list gives
    // the reason in their place (recheck).
    this.refusalOf = () => "";
    // ... (a StudyEntry, or {studyInstanceUID, summary}) -> ViewportGrid's patientDetailsOf.
    this.patientDetailsOf = null;
    this.patientBox = new DV.StudyPatientBox();
  }

  render(currentStudyUid, relatedStudies) {
    this.currentStudyUid = currentStudyUid;
    this.studies = relatedStudies;
    this.patientBox.close();
    this._releaseLists();
    this.$container.empty();
    this.panels.clear();

    relatedStudies.forEach((summary) => {
      this._buildPanel(summary, summary.studyInstanceUID === currentStudyUid);
    });
    // A rebuild starts every other study collapsed: one already on screen (a prior a hanging
    // protocol placed before the related search re-rendered) is expanded again.
    this._shownStudyUids.forEach((uid) => this._expandPanel(uid));

    $("#study-count").text(String(relatedStudies.length));
    this.refreshArrival();
    if (DV.viewerExtensions) DV.viewerExtensions.paint();
  }

  // Studies that were found after render(): each gets its panel, in the order of `relatedStudies`; the panels that are there
  // stay as the reader has them.
  addStudies(relatedStudies) {
    this.studies = relatedStudies;
    let next = null;
    for (const summary of [...relatedStudies].reverse()) {
      const uid = summary.studyInstanceUID;
      const isNew = !this.panels.has(uid);
      if (isNew) this._buildPanel(summary, false);
      const { $panel } = this.panels.get(uid);
      if (isNew && next) $panel.insertBefore(next);
      next = $panel;
      if (isNew && this._shownStudyUids.has(uid)) this._expandPanel(uid);
    }
    $("#study-count").text(String(this.panels.size));
    this.refreshArrival();
    if (DV.viewerExtensions) DV.viewerExtensions.paint();
  }

  // ---- a study that is still coming in (study-arrival.js) ----

  // What isn't here, or failed: on each study's header and on each of its series. Nothing is rebuilt.
  refreshArrival() {
    if (!this.arrivalOf) return;
    this.panels.forEach((record, studyUid) => {
      const state = this.arrivalOf(studyUid);
      // A study that isn't open has no state, and shows none of its images.
      const study = state ? this.loadTextOf(studyUid) : null;
      record.$panel.find(".study-panel-arrival").text(study ? study.text : "")
        .attr("title", study ? study.title : "").attr("data-failed", study && study.failed ? "true" : null).prop("hidden", !study);
      const loaded = this.studyStore.getEntry(studyUid);
      this._showPatient(record, loaded && loaded.metadata ? loaded : { studyInstanceUID: studyUid, summary: record.summary });
      const entry = record.built ? loaded : null;
      if (!state || !entry) return;
      record.$body.find(".thumb-item").each((_, el) => {
        const info = entry.seriesList[Number(el.dataset.index)];
        this._showLoad(el, info ? this.seriesTextOf(studyUid, info) : null);
      });
      record.list.refreshArrival();
    });
  }

  // Where a study isn't plainly the open study's patient: a warning that opens what differs (study-patient-box.js), and a
  // line in no warning colour where it only lacks a detail. The panes say it all (ViewportGrid.patientLinesOf).
  _showPatient(record, study) {
    const said = this.patientDetailsOf ? this.patientDetailsOf(study) : null;
    const details = said && said.details;
    const isWarned = !!details && (!!details.differs || details.isNews);
    const lines = details && !isWarned ? DV.detailLines(details) : [];
    const $line = record.$panel.find(".study-panel-patient").prop("hidden", !lines.length);
    DV.ViewportGrid.paintPatient($line[0], lines);
    this.patientBox.show(record.$panel.find(".study-panel-warning")[0], isWarned ? details : null);
  }

  // On a thumbnail: a line while its series arrives; what is missing once nothing does; why something failed, with "Try
  // again" where that can help. The line never goes back while it is there.
  _showLoad(item, text) {
    const load = text ? text.load : null;
    const line = item.querySelector(".thumb-progress");
    item.dvLoad = load ? Math.max(item.dvLoad || 0, load.here / load.total) : 0;
    line.hidden = !load;
    line.firstElementChild.style.width = `${100 * item.dvLoad}%`;
    if (load) {
      line.setAttribute("aria-valuemax", load.total);
      line.setAttribute("aria-valuenow", load.here);
      line.setAttribute("aria-valuetext", t("{here} of {total}", { here: load.here, total: load.total }));
      line.title = text.text;
    }
    const missing = text && (!load || text.failed) ? text.short : "";
    $(item).find(".thumb-arrival").text(missing).attr("title", missing ? text.title : "").attr("data-failed", text && text.failed ? "true" : null).prop("hidden", !missing);
    const failure = item.querySelector(".thumb-failure");
    failure.hidden = !(text && text.failed);
    failure.firstElementChild.textContent = failure.hidden ? "" : text.reason;
    failure.firstElementChild.title = failure.hidden ? "" : text.title;
    failure.querySelector("button").hidden = failure.hidden || !text.again;
  }

  // Objects that were replaced or withdrawn: a picture that may be one's goes now. refreshArrived asks for the new one.
  contentReplaced(studyUid, replaced) {
    const record = this.panels.get(studyUid);
    const entry = record && record.built ? this.studyStore.getEntry(studyUid) : null;
    if (!entry) return;
    record.$body.find(".thumb-item").each((_, el) => {
      const series = entry.seriesList[Number(el.dataset.index)];
      const picture = series && series.representative;
      if (!picture || (picture.kind === "image" && !replaced.has(picture.sopInstanceUID))) return;
      el.dvPicture = (el.dvPicture || 0) + 1;
      $(el).find(".series-thumb-media img").remove();
    });
  }

  // Objects came: the pictures that may be made of them.
  refreshArrived(studyUid, sops) {
    const record = this.panels.get(studyUid);
    const entry = record && record.built ? this.studyStore.getEntry(studyUid) : null;
    if (!entry) return;
    record.$body.find(".thumb-item").each((_, el) => {
      const series = entry.seriesList[Number(el.dataset.index)];
      const picture = series && series.representative;
      if (picture && (picture.kind !== "image" || sops.has(picture.sopInstanceUID))) this._loadPicture(entry, series, el);
    });
  }

  // The date format changed: the studies stay as they are, open or not.
  refreshDates() {
    this.panels.forEach(({ $panel, summary }, uid) => {
      const known = this._isKnown(summary, uid === this.currentStudyUid);
      $panel.find(".study-panel-date").text(seriesPanelFormatStudyDate(summary.studyDate) || (known ? t("Unknown date") : ""));
    });
  }

  // Whether what a study's summary lacks is missing, or only not known yet: the open study's header comes with its first
  // series (a study that is still being listed has none). Another study's summary is what was found of it.
  _isKnown(summary, isCurrent) {
    if (!isCurrent) return true;
    return SeriesPanel._hasHeader(this.studyStore.getEntry(summary.studyInstanceUID));
  }

  static _hasHeader(entry) {
    return !!entry && !!entry.seriesList && entry.seriesList.length > 0;
  }

  // A study's series list changed (StudyStore.reloadStudyMetadata): rebuilds that study's thumbnails only.
  refreshStudy(studyUid) {
    const record = this.panels.get(studyUid);
    const entry = this.studyStore.getEntry(studyUid);
    if (!record || !record.built || !entry || !entry.loaded) return;
    this._buildThumbGrid(entry, record.$body.find(".thumb-grid"));
    this.setActiveThumbnails(this._lastActiveThumbnailList);
    this._showModalities(record, entry);
    if (!this.arrivalOf) return;
    // Its header line may have been corrected, or known only now.
    const { StudyDescription, StudyDate } = entry.metadata;
    const known = SeriesPanel._hasHeader(entry);
    const desc = StudyDescription || (known ? t("(No description)") : "");
    record.$panel.find(".study-panel-desc").text(desc).attr("title", desc);
    record.$panel.find(".study-panel-date").text(seriesPanelFormatStudyDate(StudyDate) || (known ? t("Unknown date") : ""));
    if (known) {
      const { studyDate, studyTime } = DV.studySummary(entry);
      record.summary = { ...record.summary, studyDate, studyTime, studyDescription: StudyDescription || "" };
      this._place(studyUid);
    }
    this.refreshArrival();
  }

  // The studies as a list has them, the newest first. The open study is before others of the same time, and before all of
  // them while its own is not known yet.
  inOrder(studies) {
    const isOpen = (summary) => summary.studyInstanceUID === this.currentStudyUid;
    const at = (summary) => listedAt(summary) || (this._isKnown(summary, isOpen(summary)) ? "" : "\uffff");
    const compare = (a, b) => (a === b ? 0 : a > b ? -1 : 1);
    return [...studies].sort((a, b) => compare(at(a), at(b)) || isOpen(b) - isOpen(a));
  }

  // A study's date is known only now, or was corrected: the others go to their side of it. Its own panel isn't moved, which
  // would take the focus and its pictures' place from the reader.
  _place(studyUid) {
    const { $panel } = this.panels.get(studyUid);
    const order = this.inOrder([...this.panels.values()].map(({ summary }) => summary)).map((summary) => summary.studyInstanceUID);
    const place = order.indexOf(studyUid);
    const panelOf = (uid) => this.panels.get(uid).$panel[0];
    const isAfter = (uid) => !!($panel[0].compareDocumentPosition(panelOf(uid)) & Node.DOCUMENT_POSITION_FOLLOWING);
    for (const uid of order.slice(0, place)) if (isAfter(uid)) $panel[0].before(panelOf(uid));
    for (const uid of order.slice(place + 1).reverse()) if (!isAfter(uid)) $panel[0].after(panelOf(uid));
  }

  // Once its series are known: those of its images. What a summary says may name what its reports and key image notes are too.
  _showModalities(record, entry) {
    const all = entry.seriesList || [];
    const ofImages = all.filter((series) => series.slide || (series.instances || []).some((inst) => inst.kind === "image"));
    const modalities = modalitiesOf((ofImages.length ? ofImages : all).map((series) => series.modality));
    if (modalities.length || SeriesPanel._hasHeader(entry)) record.$panel.find(".study-panel-modality").text(modalities.join(", ") || t("N/A"));
  }

  // Asks again about every study that is loaded: what may be shown changes with the metadata and the windows.
  recheck() {
    for (const [uid, record] of this.panels) {
      const entry = this.studyStore.getEntry(uid);
      if (!entry || !entry.loaded || this._refused(entry) === record.refused) continue;
      this._showRefusal(record, this._refused(entry));
      if (!record.refused && record.$body.hasClass("in")) this._onExpand(record.summary, record);
    }
  }

  // What is on of the presentation states, segmentations and the like may be another: the icons on the thumbnails.
  refreshObjects() {
    for (const [uid, record] of this.panels) {
      const entry = record.built ? this.studyStore.getEntry(uid) : null;
      if (!entry || !entry.seriesList) continue;
      DV.studyObjects.paintThumbs(entry, record.$body.find(".thumb-grid")[0]);
      record.list.render(entry);
    }
  }

  _refused(entry) {
    return this.refusalOf(entry) || "";
  }

  // `refused`: the reason, "" for none. The study's pictures go; without a reason they are built again when expanded.
  _showRefusal(record, refused) {
    record.refused = refused;
    record.built = false;
    record.$panel.find(".study-panel-refused").remove();
    record.$body.find(".thumb-grid").empty();
    record.list.render(null);
    if (!refused) return;
    $("<div class='study-panel-refused'></div>").text(refused).insertBefore(record.$body);
    const entry = this.studyStore.getEntry(record.summary.studyInstanceUID);
    if (entry && entry.visibility === "expanded") {
      this.studyStore.setStudyVisibility(record.summary.studyInstanceUID, "background");
      this.studyStore.recomputeAllPriorities();
    }
  }

  _buildPanel(summary, isCurrent) {
    const domId = seriesPanelSanitizeId(summary.studyInstanceUID);
    const bodyId = `study-panel-body-${domId}`;
    // Placeholders only for what is known to be missing: not for the open study before its header has come.
    const known = this._isKnown(summary, isCurrent);
    const dateLabel = seriesPanelFormatStudyDate(summary.studyDate) || (known ? t("Unknown date") : "");
    const descLabel = summary.studyDescription || (known ? t("(No description)") : "");
    const modalityLabel = modalitiesOf(summary.modalities).join(", ") || (known ? t("N/A") : "");

    const collapsedClass = isCurrent ? "" : "collapsed";
    const $panel = $(`
      <div class="panel panel-default study-panel${isCurrent ? " is-open-study" : ""}">
        <div class="panel-heading" role="tab">
          <a role="button" data-dv-toggle="collapse" href="#${bodyId}" class="study-panel-header-link ${collapsedClass}">
            <span class="study-panel-desc" dir="auto" title="${DV.escapeHtml(descLabel)}">${DV.escapeHtml(descLabel)}</span>
            <div class="study-panel-meta-row">
              <span class="study-panel-date">${DV.escapeHtml(dateLabel)}</span>
              <span class="study-panel-modality label label-default">${DV.escapeHtml(modalityLabel)}</span>
            </div>
            <span class="study-panel-arrival" hidden></span>
            <span class="study-panel-patient" hidden></span>
          </a>
          <button type="button" class="study-panel-warning" aria-expanded="false" aria-controls="${DV.StudyPatientBox.ID}" hidden>
            <span class="glyphicon glyphicon-warning-sign" aria-hidden="true"></span>
            <span class="study-panel-warning-text"></span>
          </button>
        </div>
        <div id="${bodyId}" class="panel-collapse collapse ${isCurrent ? "in" : ""}" role="tabpanel">
          <div class="panel-body">
            <div class="thumb-grid"></div>
            <div class="object-list"></div>
          </div>
        </div>
        <a role="button" data-dv-toggle="collapse" href="#${bodyId}" class="study-panel-toggle-row ${collapsedClass}"
          title="${DV.escapeHtml(t("Expand/collapse this study"))}">
          <span class="glyphicon glyphicon-chevron-down"></span>
        </a>
      </div>
    `);

    this.patientBox.wire($panel.find(".study-panel-warning")[0]);

    const $body = $panel.find(".panel-collapse");
    const $triggers = $panel.find(".study-panel-header-link, .study-panel-toggle-row");
    const record = { $panel, $body, built: false, refused: "", summary };
    this.panels.set(summary.studyInstanceUID, record);
    this._buildList(record, summary.studyInstanceUID, isCurrent);

    // Two separate trigger elements now point at the same collapse target (the header block and
    // the slim toggle row below the body) - Bootstrap's collapse data-api only syncs .collapsed/
    // aria-expanded on whichever one was actually clicked, so keep both in lockstep here instead.
    $body.on("show.bs.collapse", () => {
      $triggers.removeClass("collapsed").attr("aria-expanded", "true");
      this._onExpand(summary, record);
    });
    $body.on("hide.bs.collapse", () => {
      $triggers.addClass("collapsed").attr("aria-expanded", "false");
      const entry = this.studyStore.getEntry(summary.studyInstanceUID);
      if (entry && entry.visibility === "expanded") {
        this.studyStore.setStudyVisibility(summary.studyInstanceUID, "background");
        this.studyStore.recomputeAllPriorities();
      }
    });

    this.$container.append($panel);

    if (isCurrent) {
      this._onExpand(summary, record);
    }
  }

  // What the study has that is no image (object-list.js), below its thumbnails. The open study's has the reader's measurements and key images in it.
  _buildList(record, studyUid, isCurrent) {
    record.list = new DV.ObjectList({
      host: record.$body.find(".object-list")[0],
      studyUid,
      isOpenStudy: isCurrent,
      show: (object) => this._showObject(studyUid, object),
      textOf: (series) => (this.arrivalOf && this.arrivalOf(studyUid) ? this.seriesTextOf(studyUid, series) : null),
      tryAgain: (series) => this.tryAgain(studyUid, series),
      onToggled: (open, byReader) => {
        this._openLists.set(studyUid, open);
        if (isCurrent && this.onListToggled) this.onListToggled(open, byReader);
      },
    });
    if (isCurrent) {
      const [mine, pictures] = SeriesPanel._mine();
      if (mine) record.list.host.querySelector(".ol-mine").append(mine);
      if (pictures) record.list.host.querySelector(".ol-pictures").append(pictures);
    }
    if (this._openLists.get(studyUid)) record.list.setOpen(true);
    $(record.list.host).on("dragstart", ".ol-row", (event) => this._dragged(event, studyUid, Number(event.currentTarget.dataset.index), event.currentTarget.querySelector(".ol-open").getAttribute("data-ol-sop")));
    $(record.list.host).on("dragend", ".ol-row", () => { spThumbnailDrag = null; });
  }

  static _mine() {
    return ["findings-measurements", "key-images-strip"].map((id) => DV.byId(id));
  }

  // The reader's own parts go back to where the markup has them: the lists are built anew.
  _releaseLists() {
    const home = DV.byId("findings-home");
    if (home) home.append(...SeriesPanel._mine().filter(Boolean));
    this.panels.forEach(({ list }) => list.close());
  }

  /** The list of a study, or null. */
  listOf(studyUid) {
    const record = this.panels.get(studyUid);
    return record ? record.list : null;
  }

  /** Opens that list, also one that isn't built yet. */
  openList(studyUid) {
    const list = this.listOf(studyUid);
    if (!list) this._openLists.set(studyUid, true);
    else if (!list.isOpen) list.setOpen(true);
  }

  // A row's name: a presentation state, key images and a document are shown themselves, whichever of their series they are; else the series.
  _showObject(studyUid, object) {
    const grid = DV.viewportGrid;
    const controller = DV.studyObjects.isShownItself(object) && grid ? grid.activeController : null;
    if (!controller) {
      if (this.onThumbnailClick) this.onThumbnailClick({ studyUid, seriesIndex: object.seriesIndex, viewRequestedAt: performance.now() });
      return;
    }
    DV.studyObjects.setShown(object, true, controller).catch((error) => {
      console.error(error);
      if (typeof DV.setStatusText === "function") DV.setStatusText(error.message || t("Failed to load series"));
    });
  }

  // `sop`: the object of a row in the list, which may be one of several in its series.
  _dragged(event, studyUid, seriesIndex, sop) {
    const dt = event.originalEvent.dataTransfer;
    dt.setData("application/json", JSON.stringify({ studyUid, seriesIndex, sop }));
    dt.effectAllowed = "copy";
    // Readable during dragenter/dragover, which the data above is not: the fusion drop zone says at once
    // whether this series can fuse on a pane (fusion.js PaneFusion.attachDropZone).
    spThumbnailDrag = { studyUid, seriesIndex };
  }

  async _onExpand(summary, record) {
    // Captured even for the auto-expand-on-render call (isCurrent - see _buildPanel) where it
    // ends up unused: that study's metadata was already requested by viewer-main.js's
    // loadCurrentStudyAndRelated with its own trigger timestamp, so this getOrLoadStudy call
    // below hits the dedup path and ignores loadTriggeredAt entirely.
    const loadTriggeredAt = performance.now();
    const entry = this.studyStore.getEntry(summary.studyInstanceUID);
    if (!entry || entry.visibility === "background") {
      this.studyStore.setStudyVisibility(summary.studyInstanceUID, entry && entry.visibility === "active" ? "active" : "expanded");
    }

    let loadedEntry;
    try {
      loadedEntry = await this.studyStore.getOrLoadStudy(summary.studyInstanceUID, loadTriggeredAt);
    } catch (error) {
      record.$body.find(".thumb-grid").html(`<div class="text-muted">${DV.escapeHtml(t("Failed to load study: {message}", { message: error.message || String(error) }))}</div>`);
      return;
    }

    const refused = this._refused(loadedEntry);
    if (refused) {
      this._showRefusal(record, refused);
      return;
    }
    if (loadedEntry.visibility !== "active") {
      this.studyStore.setStudyVisibility(summary.studyInstanceUID, "expanded");
    }
    this.studyStore.recomputeAllPriorities();
    this.studyStore.runQueue().catch((error) => console.warn("[series-panel] prefetch queue failed", error && error.message ? error.message : error));
    this.studyStore.runLosslessQueue().catch((error) => console.warn("[series-panel] lossless prefetch queue failed", error && error.message ? error.message : error));

    if (record.built) return;
    record.built = true;
    record.$body.find(".thumb-grid").empty(); // it may say that the study failed to load
    this._buildThumbGrid(loadedEntry, record.$body.find(".thumb-grid"));
    this._showModalities(record, loadedEntry);
    // A revealThumbnail() call that arrived before this study's own thumbnails existed yet (its
    // panel was still collapsed/unbuilt) queued the index here instead of scrolling immediately -
    // now that the grid is actually built, try again.
    this._tryRevealPending(record);
    // Same idea for highlighting (setActiveThumbnails): a series in this study may have been
    // marked active/selected by ViewportGrid before this exact moment - a plain DOM class toggle
    // at that time would have found nothing (these .thumb-items didn't exist yet) and never
    // retried. Re-apply the last-known list now that they do.
    this.setActiveThumbnails(this._lastActiveThumbnailList);
    this.refreshArrival();
  }

  // Into an empty grid, or over what is there: an item that looks the same stays (a study that is still arriving is built
  // again and again, and one may be under the pointer or being dragged).
  _buildThumbGrid(entry, $grid) {
    const listed = entry.seriesList.map((seriesInfo, index) => ({ seriesInfo, index })).filter(({ seriesInfo }) => !DV.ObjectList.isListed(seriesInfo));
    $grid.children().slice(listed.length).remove();

    listed.forEach(({ seriesInfo, index }, place) => {
      const descLabel = DV.getSeriesDisplayLabel(seriesInfo);
      // Agfa's "meta" PRs (bookkeeping, never shown - see isDisplayablePresentationState) don't count.
      const instanceCount = (seriesInfo.instances || []).filter((inst) => !(inst.prGroup && inst.prGroup.displayable === false)).length;
      const hasMultiframe = DV.getSeriesImageInstances(seriesInfo).some((inst) => DV.getFrameCountForInstance(inst) > 1 || this.studyStore?._isLocalVideo(entry.studyInstanceUID, inst.sopInstanceUID));
      const hasPdf = (seriesInfo.pdfCount || 0) > 0;
      const representativeKind = seriesInfo.representative ? seriesInfo.representative.kind : null;
      const isKos = representativeKind === "kos";
      const isPr = representativeKind === "pr";
      const modality = seriesInfo.modality || t("N/A");

      // A slide's frames are its tiles: it has a mark of its own, the levels of its pyramid, in colours where it has several
      // channels (fluorescence).
      const slideIconHtml = seriesInfo.slide ? slideBadge(seriesInfo) : "";
      const multiframeIconHtml = hasMultiframe && !seriesInfo.slide
        ? `<div class='thumb-badge thumb-multiframe-icon' title='${DV.escapeHtml(t("Multiframe series"))}'><i class='fas fa-film'></i></div>`
        : "";
      const pdfIconHtml = hasPdf
        ? `<div class='thumb-badge thumb-pdf-icon' title='${DV.escapeHtml(t("Contains PDFs"))}'><i class='fas fa-file-pdf'></i></div>`
        : "";
      // KOS/PR previews show a real referenced image (see loadThumbnail), so this badge is what
      // actually tells the radiologist "this is a Key Object Selection / Presentation State, not
      // the underlying series itself" - same spot multiframe/PDF already use for "what kind of
      // thing is this" markers.
      const kosIconHtml = isKos
        ? `<div class='thumb-badge thumb-kos-icon' title='${DV.escapeHtml(t("Key Object Selection"))}'><i class='fas fa-star'></i></div>`
        : "";
      // One part of a DICOM series the viewer split up (several clips, or PDFs alongside other
      // content - see splitIntoVirtualSeries).
      const virtual = seriesInfo.virtual;
      const set = virtual && virtual.set;
      const virtualIconHtml = set
        ? `<div class='thumb-badge thumb-set-badge' title='${DV.escapeHtml(t("Set {index} of {count} of series {number}", { index: set.index, count: set.count, number: seriesInfo.seriesNumber }))}'>${set.index}/${set.count}</div>`
        : virtual
        ? `<div class='thumb-badge thumb-virtual-icon' title='${DV.escapeHtml(t("Part {part} of {count} of series {number}", { part: virtual.part, count: virtual.partCount, number: seriesInfo.seriesNumber }))}'><i class='fas fa-object-ungroup'></i></div>`
        : "";
      // A DICOM Spatial Registration: read into the frame graph when Link is on, not an image to view.
      const isReg = (seriesInfo.instances || []).some((inst) => /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.66\.[13]$/.test(String(inst.sopClassUID || inst.SOPClassUID || "")));
      const regIconHtml = isReg
        ? `<div class='thumb-badge thumb-reg-icon' title='${DV.escapeHtml(t("Spatial registration: used to line up this study with another when Link is on"))}'><i class='fas fa-link'></i></div>`
        : "";
      const prIconHtml = isPr
        ? `<div class='thumb-badge thumb-pr-icon' title='${DV.escapeHtml(t("Presentation State"))}'><i class='fas fa-adjust'></i></div>`
        : "";

      const html =
        `<div class='thumb-item${set ? ` thumb-set${set.index === 1 ? " thumb-set-first" : ""}${set.index === set.count ? " thumb-set-last" : ""}` : ""}' draggable='true' data-study-uid='${DV.escapeHtml(entry.studyInstanceUID)}' data-index='${index}'>
          <div class='series-thumb-media'>
            <div class='thumb-overlay'>
              <div class='thumb-badge thumb-modality'>${DV.escapeHtml(modality)}</div>
              <div class='thumb-icons-group'>
                ${slideIconHtml}
                ${multiframeIconHtml}
                ${pdfIconHtml}
                ${kosIconHtml}
                ${prIconHtml}
                ${regIconHtml}
                ${virtualIconHtml}
              </div>
            </div>
            <div class='thumb-bottom-info'>
              <div class='thumb-instance-count'></div>
              <div class='thumb-arrival' hidden></div>
            </div>
            <div class='thumb-progress' role='progressbar' aria-label='${DV.escapeHtml(descLabel)}' aria-valuemin='0' hidden><div></div></div>
          </div>
          <strong class='thumb-title' dir='auto'>${DV.escapeHtml(descLabel)}</strong>
          <div class='thumb-failure' hidden><span dir='auto'></span>
            <button type='button' class='btn btn-xs btn-default try-again' aria-label='${DV.escapeHtml(t("Try again: {series}", { series: descLabel }))}'>${DV.escapeHtml(t("Try again"))}</button></div>
        </div>`;
      const there = $grid.children()[place];
      // More images of a series change its count, and leave the picture alone.
      const sayCount = (item) => {
        const count = item.querySelector(".thumb-instance-count");
        if (count.textContent !== String(instanceCount)) count.textContent = instanceCount;
      };
      if (there && there.dvHtml === html && there.dvSeries === seriesInfo.id) {
        sayCount(there);
        this._loadPicture(entry, seriesInfo, there);
        return;
      }
      const $item = $(html);
      Object.assign($item[0], { dvHtml: html, dvSeries: seriesInfo.id });
      sayCount($item[0]);

      $item.on("click", () => {
        // viewRequestedAt seeds this study's Init timing if the click is what triggers its
        // metadata fetch (see ViewportGrid.activateSeriesInPane -> StudyStore.getOrLoadStudy);
        // ignored if the study's already loaded.
        if (this.onThumbnailClick) {
          this.onThumbnailClick({ studyUid: entry.studyInstanceUID, seriesIndex: index, viewRequestedAt: performance.now() });
        }
      });

      $item.find(".try-again").on("click", (event) => {
        event.stopPropagation(); // not a choice of the series
        this.tryAgain(entry.studyInstanceUID, seriesInfo);
      });

      $item.on("dragstart", (event) => this._dragged(event, entry.studyInstanceUID, index));
      $item.on("dragend", () => { spThumbnailDrag = null; });

      if (there) $(there).replaceWith($item);
      else $grid.append($item);
      this._loadPicture(entry, seriesInfo, $item[0]);
    });
    if (DV.studyObjects) DV.studyObjects.paintThumbs(entry, $grid[0]);
    const record = this.panels.get(entry.studyInstanceUID);
    if (record) record.list.render(entry);
    if (DV.viewerExtensions) DV.viewerExtensions.paint();
  }

  // The item's picture, or the icon of what it is. Of two that were asked for, the later one counts.
  _loadPicture(entry, seriesInfo, item) {
    const kind = seriesInfo.representative ? seriesInfo.representative.kind : null;
    const of = seriesInfo.representative ? seriesInfo.representative.sopInstanceUID : null; // a list that was read again has other objects
    const mediaElem = $(item).find(".series-thumb-media");
    const asked = (item.dvPicture = (item.dvPicture || 0) + 1);
    if (this._sizePictures(mediaElem[0])) queueMicrotask(() => this._loadAgain()); // those of the other studies too
    const show = (src) => {
      if (item.dvPicture !== asked) return;
      const $img = mediaElem.find("img");
      if (!src && $img.length && item.dvPictureOf === of) return; // a larger one failed: the one there is stays
      if (src && $img.attr("src") === src) return;
      $img.remove();
      if (!src) {
        this._setThumbIcon(mediaElem, kind);
        return;
      }
      item.dvPictureOf = of;
      mediaElem.find("span.series-thumb-icon").remove();
      $("<img />").attr("alt", t("Series thumbnail")).attr("src", src).prependTo(mediaElem);
    };
    // No representative (a slide of only a LABEL): no thumbnail is requested, the placeholder stays.
    if (kind === "image" || kind === "kos" || kind === "pr") {
      this.studyStore.loadThumbnail(entry, seriesInfo).then((result) => show(result && result.imageSrc), () => show(null));
    } else show(null);
  }

  // Whether each thumbnail that can be seen has its picture, of those whose image is here.
  showsPictures(isHere) {
    const box = this.$container[0] && this.$container[0].closest(".viewer-card-series");
    if (!box || !box.clientHeight) return true;
    const { top, bottom } = box.getBoundingClientRect();
    return this.$container.find(".thumb-item").toArray().every((item) => {
      const picture = item.querySelector("img");
      if (picture && picture.complete) return true;
      const rect = item.getBoundingClientRect();
      if (!rect.height || rect.bottom <= top || rect.top >= bottom) return true;
      const entry = this.studyStore.getEntry(item.dataset.studyUid);
      const series = entry && entry.seriesList && entry.seriesList[Number(item.dataset.index)];
      const image = series && series.representative;
      return !image || image.kind !== "image" || !isHere({ ...image, studyInstanceUID: entry.studyInstanceUID }, image.frameIndex || 0);
    });
  }

  // The pictures are made as large as they are seen in a wide sidebar; they stay when it is narrow again.
  _sizePictures(media) {
    const { StudyStore } = DV;
    if (!StudyStore || this.studyStore.isThumbnailLarge || media.clientWidth <= StudyStore.THUMBNAIL_SIZE.width * 1.2) return false;
    this.studyStore.isThumbnailLarge = true;
    return true;
  }

  /** The sidebar has another width. */
  resized() {
    const media = this.$container.find(".series-thumb-media").toArray().find((el) => el.clientWidth > 0); // one of a study that is open
    if (media && this._sizePictures(media)) this._loadAgain();
  }

  _loadAgain() {
    this.panels.forEach((record, studyUid) => {
      const entry = record.built ? this.studyStore.getEntry(studyUid) : null;
      if (!entry) return;
      record.$body.find(".thumb-item").each((_, el) => {
        const series = entry.seriesList[Number(el.dataset.index)];
        if (series) this._loadPicture(entry, series, el);
      });
    });
  }

  _setThumbIcon(mediaElem, kind) {
    let glyph = "glyphicon-list-alt";
    if (kind === "pdf") glyph = "glyphicon-file";
    else if (kind === "sr") glyph = "glyphicon-list";
    else if (kind === "kos") glyph = "glyphicon-star";
    else if (kind === "pr") glyph = "glyphicon-adjust";
    else if (kind === "segmentation") glyph = "glyphicon-tint";
    else if (kind === "map") glyph = "glyphicon-fire";
    mediaElem.find("span.series-thumb-icon").remove();
    $(`<span class='glyphicon ${glyph} series-thumb-icon'></span>`).appendTo(mediaElem);
  }

  // Called by viewer-main.js whenever the active-in-viewport study changes, so the accordion
  // highlights the right thumbnail (.thumb-item is scoped by data-study-uid+data-index since
  // several studies' thumbnails can be in the DOM at once).
  isPanelExpanded(studyUid) {
    const record = this.panels.get(studyUid);
    return !!(record && record.$body.hasClass("in"));
  }

  // Highlights every thumbnail currently shown in *some* viewport pane (list = [{studyUid,
  // seriesIndex, selected}]), not just one - a 2x2 layout can show up to four series at once,
  // possibly across several studies. `selected` marks the pane that's the current click/drop
  // target, so its thumbnail gets a stronger highlight than the other visible-but-not-selected
  // panes.
  setActiveThumbnails(list) {
    this._lastActiveThumbnailList = list || [];
    const shown = new Set(this._lastActiveThumbnailList.map((item) => item.studyUid));
    shown.forEach((uid) => {
      if (!this._shownStudyUids.has(uid)) this._expandPanel(uid);
    });
    this._shownStudyUids = shown;
    this.$container.find(".thumb-item").removeClass("active selected");
    this._lastActiveThumbnailList.forEach(({ studyUid, seriesIndex, selected }) => {
      const $item = this.$container.find(`.thumb-item[data-study-uid='${cssEscapeAttr(studyUid)}'][data-index='${seriesIndex}']`);
      $item.addClass("active");
      if (selected) $item.addClass("selected");
    });
    this.panels.forEach(({ list: objects }, uid) => {
      const own = new Map();
      for (const { studyUid, seriesIndex, selected } of this._lastActiveThumbnailList) if (studyUid === uid) own.set(seriesIndex, own.get(seriesIndex) || !!selected);
      objects.setActive(own);
    });
  }

  // Expands studyUid's panel (no scroll) when it is collapsed: a study with a series on screen is
  // open in the navigator, e.g. the prior a hanging protocol put in a pane that is not
  // the active one (revealThumbnail only follows the active pane).
  _expandPanel(studyUid) {
    const record = this.panels.get(studyUid);
    if (record && !record.$body.hasClass("in")) record.$body.collapse("show");
  }

  // Scrolls studyUid's seriesIndex thumbnail into view, expanding its accordion panel first if
  // it's collapsed - called by ViewportGrid whenever the active pane's SERIES changes (a
  // different series, or the active pane itself switching to one already on a different series),
  // so the radiologist can always see, in the navigator, which series they're actually looking
  // at, not just wherever they last happened to leave the accordion scrolled. Safe to call before
  // that study's thumbnails exist yet (its panel was never expanded, or is mid-load) - the index
  // is queued on the panel record and picked up by _onExpand/_tryRevealPending once the grid is
  // actually built.
  revealThumbnail(studyUid, seriesIndex) {
    const record = this.panels.get(studyUid);
    if (!record) return;
    record._pendingRevealSeriesIndex = seriesIndex;
    if (record.$body.hasClass("in")) {
      this._tryRevealPending(record);
    } else {
      // Scrolling while the collapse animation is still running would measure a mid-
      // transition (wrong) position - wait for it to finish. Bootstrap fires this even for a
      // panel that's collapsing FROM already-open, but that's not a state .collapse("show")
      // (called right after) can produce, so this only ever fires for the expand we're causing.
      record.$body.one("shown.bs.collapse", () => this._tryRevealPending(record));
      record.$body.collapse("show");
    }
  }

  // Shared by revealThumbnail (once its panel's expand-collapse animation finishes) and _onExpand
  // (once a not-yet-built panel's thumbnail grid finishes loading) - whichever of those two waits
  // is actually the longer one for a given panel ends up being the call that finds the thumbnail
  // and scrolls to it; the other finds nothing yet and harmlessly no-ops.
  _tryRevealPending(record) {
    const seriesIndex = record._pendingRevealSeriesIndex;
    if (seriesIndex == null || !record.built) return;
    // A closed list stays closed: its head stands for what is in it.
    const { list } = record;
    const item = record.$body.find(`.thumb-item[data-index='${seriesIndex}']`)[0] || (list.isOpen ? list.elementOf(seriesIndex) : list.elementOf(seriesIndex) && list.head);
    if (!item) return;
    record._pendingRevealSeriesIndex = null;
    DV.reveal(item, { behavior: "smooth" });
  }
}

function cssEscapeAttr(value) {
  return String(value).replace(/(["\\])/g, "\\$1");
}

if (DV.studyViews) {
  DV.studyViews.register({
    name: "the series panel",
    shows: [".study-panel > .panel-heading", ".thumb-grid", ".ol-count", ".ol-groups"], // the rest of a list is the measurements' and the key images' own
    replaced: ({ seriesPanel, studyUid, sops }) => seriesPanel.contentReplaced(studyUid, sops),
    reread: ({ seriesPanel, studyUid, sops }) => seriesPanel.refreshArrived(studyUid, sops),
  });
}

// What other files use.
Object.assign(DV, { currentThumbnailDrag, SeriesPanel });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
