/**
 * SeriesPanel - builds/owns the "Series" card's accordion of studies for
 * portal/viewer.html: one collapsible panel per related study (exact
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

class SeriesPanel {
  constructor(studyStore, containerEl) {
    this.studyStore = studyStore;
    this.$container = $(containerEl);
    this.currentStudyUid = null;
    this.panels = new Map(); // studyUid -> {$panel, $body, built}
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

    // Set by viewer-main.js.
    this.onThumbnailClick = null; // ({studyUid, seriesIndex}) => void
    // (studyEntry) => why no pane may show that study, or "". Such a study has no pictures here either: the list gives
    // the reason in their place (recheck).
    this.refusalOf = () => "";
  }

  render(currentStudyUid, relatedStudies) {
    this.currentStudyUid = currentStudyUid;
    this.$container.empty();
    this.panels.clear();

    relatedStudies.forEach((summary) => {
      this._buildPanel(summary, summary.studyInstanceUID === currentStudyUid);
    });
    // A rebuild starts every other study collapsed: one already on screen (a prior a hanging
    // protocol placed before the related search re-rendered) is expanded again.
    this._shownStudyUids.forEach((uid) => this._expandPanel(uid));

    $("#study-count").text(String(relatedStudies.length));
    if (DV.viewerExtensions) DV.viewerExtensions.paint();
  }

  // The date format changed: the studies stay as they are, open or not.
  refreshDates() {
    this.panels.forEach(({ $panel, summary }) => {
      $panel.find(".study-panel-date").text(seriesPanelFormatStudyDate(summary.studyDate) || "Unknown date");
    });
  }

  // A study's series list changed (StudyStore.reloadStudyMetadata): rebuilds that study's thumbnails only.
  refreshStudy(studyUid) {
    const record = this.panels.get(studyUid);
    const entry = this.studyStore.getEntry(studyUid);
    if (!record || !record.built || !entry || !entry.loaded) return;
    this._buildThumbGrid(entry, record.$body.find(".thumb-grid"));
    this.setActiveThumbnails(this._lastActiveThumbnailList);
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

  _refused(entry) {
    return this.refusalOf(entry) || "";
  }

  // `refused`: the reason, "" for none. The study's pictures go; without a reason they are built again when expanded.
  _showRefusal(record, refused) {
    record.refused = refused;
    record.built = false;
    record.$panel.find(".study-panel-refused").remove();
    record.$body.find(".thumb-grid").empty();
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
    const dateLabel = seriesPanelFormatStudyDate(summary.studyDate) || "Unknown date";
    const descLabel = summary.studyDescription || "(No description)";
    const modalityLabel = (summary.modalities || []).join(", ") || "N/A";

    const collapsedClass = isCurrent ? "" : "collapsed";
    const $panel = $(`
      <div class="panel panel-default study-panel">
        <div class="panel-heading" role="tab">
          <a role="button" data-dv-toggle="collapse" href="#${bodyId}" class="study-panel-header-link ${collapsedClass}">
            <span class="study-panel-desc" dir="auto" title="${DV.escapeHtml(descLabel)}">${DV.escapeHtml(descLabel)}</span>
            <div class="study-panel-meta-row">
              <span class="study-panel-date">${DV.escapeHtml(dateLabel)}</span>
              <span class="study-panel-modality label label-default">${DV.escapeHtml(modalityLabel)}</span>
            </div>
          </a>
        </div>
        <div id="${bodyId}" class="panel-collapse collapse ${isCurrent ? "in" : ""}" role="tabpanel">
          <div class="panel-body">
            <div class="thumb-grid"></div>
          </div>
        </div>
        <a role="button" data-dv-toggle="collapse" href="#${bodyId}" class="study-panel-toggle-row ${collapsedClass}"
          title="Expand/collapse this study">
          <span class="glyphicon glyphicon-chevron-down"></span>
        </a>
      </div>
    `);

    const $body = $panel.find(".panel-collapse");
    const $triggers = $panel.find(".study-panel-header-link, .study-panel-toggle-row");
    const record = { $panel, $body, built: false, refused: "", summary };
    this.panels.set(summary.studyInstanceUID, record);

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

  async _onExpand(summary, record) {
    // Captured even for the auto-expand-on-render call (isCurrent - see _buildPanel) where it
    // ends up unused: that study's metadata was already requested by viewer.html's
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
      record.$body.find(".panel-body").html(`<div class="text-muted">Failed to load study: ${DV.escapeHtml(error.message || String(error))}</div>`);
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
    this._buildThumbGrid(loadedEntry, record.$body.find(".thumb-grid"));
    // A revealThumbnail() call that arrived before this study's own thumbnails existed yet (its
    // panel was still collapsed/unbuilt) queued the index here instead of scrolling immediately -
    // now that the grid is actually built, try again.
    this._tryRevealPending(record);
    // Same idea for highlighting (setActiveThumbnails): a series in this study may have been
    // marked active/selected by ViewportGrid before this exact moment - a plain DOM class toggle
    // at that time would have found nothing (these .thumb-items didn't exist yet) and never
    // retried. Re-apply the last-known list now that they do.
    this.setActiveThumbnails(this._lastActiveThumbnailList);
  }

  _buildThumbGrid(entry, $grid) {
    $grid.empty();

    entry.seriesList.forEach((seriesInfo, index) => {
      const descLabel = DV.getSeriesDisplayLabel(seriesInfo);
      // Agfa's "meta" PRs (bookkeeping, never shown - see isDisplayablePresentationState) don't count.
      const instanceCount = (seriesInfo.instances || []).filter((inst) => !(inst.prGroup && inst.prGroup.displayable === false)).length;
      const hasMultiframe = DV.getSeriesImageInstances(seriesInfo).some((inst) => DV.getFrameCountForInstance(inst) > 1 || this.studyStore?._isLocalVideo(entry.studyInstanceUID, inst.sopInstanceUID));
      const hasPdf = (seriesInfo.pdfCount || 0) > 0;
      const representativeKind = seriesInfo.representative ? seriesInfo.representative.kind : null;
      const isKos = representativeKind === "kos";
      const isPr = representativeKind === "pr";
      const modality = seriesInfo.modality || "N/A";

      const multiframeIconHtml = hasMultiframe
        ? `<div class='thumb-badge thumb-multiframe-icon' title='Multiframe series'><i class='fas fa-film'></i></div>`
        : "";
      const pdfIconHtml = hasPdf
        ? `<div class='thumb-badge thumb-pdf-icon' title='Contains PDFs'><i class='fas fa-file-pdf'></i></div>`
        : "";
      // KOS/PR previews show a real referenced image (see loadThumbnail), so this badge is what
      // actually tells the radiologist "this is a Key Object Selection / Presentation State, not
      // the underlying series itself" - same spot multiframe/PDF already use for "what kind of
      // thing is this" markers.
      const kosIconHtml = isKos
        ? `<div class='thumb-badge thumb-kos-icon' title='Key Object Selection'><i class='fas fa-star'></i></div>`
        : "";
      // One part of a DICOM series the viewer split up (several clips, or PDFs alongside other
      // content - see splitIntoVirtualSeries).
      const virtual = seriesInfo.virtual;
      const virtualIconHtml = virtual
        ? `<div class='thumb-badge thumb-virtual-icon' title='${DV.escapeHtml(`Part ${virtual.part} of ${virtual.partCount} of series ${seriesInfo.seriesNumber}`)}'><i class='fas fa-object-ungroup'></i></div>`
        : "";
      // A DICOM Spatial Registration: read into the frame graph when Link is on, not an image to view.
      const isReg = (seriesInfo.instances || []).some((inst) => /^1\.2\.840\.10008\.5\.1\.4\.1\.1\.66\.[13]$/.test(String(inst.sopClassUID || inst.SOPClassUID || "")));
      const regIconHtml = isReg
        ? `<div class='thumb-badge thumb-reg-icon' title='Spatial registration: used to line up this study with another when Link is on'><i class='fas fa-link'></i></div>`
        : "";
      const prIconHtml = isPr
        ? `<div class='thumb-badge thumb-pr-icon' title='Presentation State'><i class='fas fa-adjust'></i></div>`
        : "";

      const $item = $(
        `<div class='thumb-item' draggable='true' data-study-uid='${DV.escapeHtml(entry.studyInstanceUID)}' data-index='${index}'>
          <div class='series-thumb-media'>
            <div class='thumb-overlay'>
              <div class='thumb-badge thumb-modality'>${DV.escapeHtml(modality)}</div>
              <div class='thumb-icons-group'>
                ${multiframeIconHtml}
                ${pdfIconHtml}
                ${kosIconHtml}
                ${prIconHtml}
                ${regIconHtml}
                ${virtualIconHtml}
              </div>
            </div>
            <div class='thumb-bottom-info'>
              <div class='thumb-instance-count'>${instanceCount}</div>
            </div>
          </div>
          <strong class='thumb-title' dir='auto'>${DV.escapeHtml(descLabel)}</strong>
        </div>`
      );

      $item.on("click", () => {
        // viewRequestedAt seeds this study's Init timing if the click is what triggers its
        // metadata fetch (see ViewportGrid.activateSeriesInPane -> StudyStore.getOrLoadStudy);
        // ignored if the study's already loaded.
        if (this.onThumbnailClick) {
          this.onThumbnailClick({ studyUid: entry.studyInstanceUID, seriesIndex: index, viewRequestedAt: performance.now() });
        }
      });

      $item.on("dragstart", (event) => {
        const dt = event.originalEvent.dataTransfer;
        dt.setData("application/json", JSON.stringify({ studyUid: entry.studyInstanceUID, seriesIndex: index }));
        dt.effectAllowed = "copy";
        // Readable during dragenter/dragover, which the data above is not: the fusion drop zone says at once
        // whether this series can fuse on a pane (fusion.js PaneFusion.attachDropZone).
        spThumbnailDrag = { studyUid: entry.studyInstanceUID, seriesIndex: index };
      });
      $item.on("dragend", () => { spThumbnailDrag = null; });

      $grid.append($item);

      const mediaElem = $item.find(".series-thumb-media");
      // No representative (a slide of only a LABEL): no thumbnail is requested, the placeholder stays.
      if (seriesInfo.representative && (representativeKind === "image" || isKos || isPr)) {
        this.studyStore.loadThumbnail(entry, seriesInfo)
          .then((result) => {
            if (result && result.imageSrc) {
              mediaElem.find("img").remove();
              $("<img alt='Series thumbnail' />").attr("src", result.imageSrc).prependTo(mediaElem);
            } else {
              this._setThumbIcon(mediaElem, representativeKind);
            }
          })
          .catch(() => this._setThumbIcon(mediaElem, representativeKind));
      } else {
        this._setThumbIcon(mediaElem, representativeKind);
      }
    });
    if (DV.viewerExtensions) DV.viewerExtensions.paint();
  }

  _setThumbIcon(mediaElem, kind) {
    let glyph = "glyphicon-list-alt";
    if (kind === "pdf") glyph = "glyphicon-file";
    else if (kind === "sr") glyph = "glyphicon-list";
    else if (kind === "kos") glyph = "glyphicon-star";
    else if (kind === "pr") glyph = "glyphicon-adjust";
    mediaElem.find("span.series-thumb-icon").remove();
    $(`<span class='glyphicon ${glyph} series-thumb-icon'></span>`).appendTo(mediaElem);
  }

  // Called by viewer.html glue whenever the active-in-viewport study changes, so the accordion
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
    const $item = record.$body.find(`.thumb-item[data-index='${seriesIndex}']`);
    if (!$item.length) return;
    record._pendingRevealSeriesIndex = null;
    DV.reveal($item[0], { behavior: "smooth" });
  }
}

function cssEscapeAttr(value) {
  return String(value).replace(/(["\\])/g, "\\$1");
}

// What other files use.
Object.assign(DV, { currentThumbnailDrag, SeriesPanel });
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
