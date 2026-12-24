/**
 * Diagnostics: how long opening a study took and how much of it is ready to show, for whoever looks into a slow study.
 * Off until the reader turns it on (Info > Diagnostics), for as long as the viewer is open; nothing of it is kept. It
 * has a row of its own above the status bar, so it covers nothing of an image.
 *
 * Everything in it was measured for other reasons: the times by StudyStore and the panes, the counts by the StudyStore
 * and by a source that counts frames (loadCounts). The last column is the viewer's version and where its licences are.
 */
(function (DV, $) {
const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

const PAINT_MS = 250;

// The measured parts of a study's opening, in their order: [{label, part, ms, title}]. They are measured one by one, so
// they needn't follow each other without a gap.
function timingsOf(entry) {
  const parts = [];
  const add = (label, part, ms, title) => parts.push({ label, part, ms, title });
  if (entry.initMs > 0) add(t("Start"), "start", entry.initMs, t("Until the study was asked for"));
  if (entry.metadataMs != null) {
    const isSplit = entry.retrieveMs != null && entry.decompressMs != null;
    if (isSplit) {
      add(t("Retrieval"), "retrieve", entry.retrieveMs, t("The source fetched the study; it unpacks it meanwhile"));
      add(t("Unpacking"), "unpack", entry.decompressMs, t("What unpacking took longer than fetching"));
    }
    const ms = isSplit ? Math.max(0, entry.metadataMs - entry.retrieveMs - entry.decompressMs) : entry.metadataMs;
    add(t("Headers"), "headers", ms, t("The study's headers were read and laid out"));
  }
  if (entry.lastImageMs != null) add(t("Last image"), "image", entry.lastImageMs, t("The image shown last: asked for, decoded and drawn"));
  return parts;
}

// Of a series in StudyStore's bookkeeping: {ready, total} frames that can be shown at once.
function readyOf(seriesEntry) {
  const isWhole = [seriesEntry.mprVolumeState, seriesEntry.stackState].some((state) => state && state.built);
  let ready = 0;
  let total = 0;
  for (const { totalFrames, cachedFrames, losslessCached, notRead } of seriesEntry.instances) {
    if (!(totalFrames > 0) || notRead) continue;
    total += totalFrames;
    ready += isWhole || losslessCached ? totalFrames : Math.min(totalFrames, cachedFrames.size);
  }
  return { ready, total };
}

// The viewer's version and licences, which the top bar of a host's viewer doesn't have. version: "v1.2.3".
function aboutHtml(version) {
  const notice = `https://github.com/pohcee/dcmnorm/blob/${encodeURIComponent(version)}/viewer/NOTICE`;
  return `<p class='diagnostics-about'>dcmnorm Viewer ${version}, Apache-2.0<br><a href='${notice}' target='_blank' rel='noopener noreferrer'>${(DV.escapeHtml || require("./lib/html-escape.js").escapeHtml)(t("Licences"))}</a></p>`;
}

class Diagnostics {
  constructor({ studyStore, source }) {
    Object.assign(this, { studyStore, source });
    this.isOpen = false;
    this._timer = null;
    this._onToggle = (event) => {
      event.preventDefault();
      this.toggle(event.currentTarget.id === "btn-diagnostics" ? !this.isOpen : false);
    };
    $("#btn-diagnostics, #diagnostics-close").on("click", this._onToggle);
  }

  toggle(isOpen) {
    this.isOpen = isOpen;
    $("#btn-diagnostics").attr("aria-checked", String(isOpen));
    $(".viewer-shell").toggleClass("diagnostics-open", isOpen);
    $("#diagnostics-panel").prop("hidden", !isOpen);
    if (isOpen) this.paint();
    else $("#diagnostics-table").empty();
  }

  // StudyStore: something that it counts has changed. That is often, so it is drawn a little later.
  changed() {
    if (!this.isOpen || this._timer !== null) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.paint();
    }, PAINT_MS);
  }

  paint() {
    if (!this.isOpen) return;
    const studies = [...this.studyStore.studyCacheGroups.values()].map((group) => this._studyHtml(group)).join("");
    const $table = $("#diagnostics-table").html((studies || `<div>${DV.escapeHtml(t("No study is loaded yet."))}</div>`) + aboutHtml($(".dv-brand-version").first().text()));
    $table.find("[data-width]").each((_, el) => { el.style.width = el.getAttribute("data-width"); }); // no inline style in a page with a CSP
  }

  _studyHtml({ entry, seriesOrder }) {
    const parts = timingsOf(entry);
    const total = parts.reduce((sum, { ms }) => sum + ms, 0);
    const bar = parts.map(({ part, ms, title }) => `<div class='diagnostics-part-${part}' data-width='${total ? (100 * ms) / total : 0}%' title='${DV.escapeHtml(title)}: ${ms} ms'></div>`).join("");
    const key = parts.map(({ part, label, ms, title }) => `<span class='diagnostics-part-${part}' title='${DV.escapeHtml(title)}'>${DV.escapeHtml(label)} ${ms} ms</span>`).join("");
    const counts = typeof this.source.loadCounts === "function" ? this.source.loadCounts(entry.studyInstanceUID) : null;
    const counted = counts ? `<div>${DV.escapeHtml(t("Frames made ready: {prepared} out of prepared assets, {source} out of files; {waited} were waited for", counts))}</div>` : "";
    const series = seriesOrder.map((one) => {
      const { ready, total: of } = readyOf(one);
      return of ? `<li>${DV.escapeHtml(one.seriesModality)} | ${DV.escapeHtml(one.label)}: ${DV.escapeHtml(t("{ready} of {total} ready", { ready, total: of }))}</li>` : "";
    }).join("");
    const label = (entry.metadata && entry.metadata.StudyDescription) || entry.studyInstanceUID;
    return `<section class='diagnostics-study'><strong dir='auto'>${DV.escapeHtml(label)}</strong>
      ${parts.length ? `<div class='diagnostics-bar'>${bar}</div><div class='diagnostics-key'>${key}</div>` : ""}${counted}<ul>${series}</ul></section>`;
  }

  close() {
    clearTimeout(this._timer);
    $("#btn-diagnostics, #diagnostics-close").off("click", this._onToggle);
    this.toggle(false);
  }
}

// What other files use.
Object.assign(DV, { Diagnostics });
if (typeof module !== "undefined" && module.exports) module.exports = { Diagnostics, timingsOf, readyOf, aboutHtml };
})((globalThis.DV = globalThis.DV || {}), globalThis.DV.$);
