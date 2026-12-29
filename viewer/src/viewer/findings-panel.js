/**
 * The viewer sidebar's Series | Findings tabs. Series is the Studies accordion as before; Findings is what the reader
 * has found in the opened study:
 *
 *   - Key images: the #key-images-strip section, drawn and owned by src/viewer/key-images.js (study.key_images only).
 *   - Measurements: every measurement and annotation of the study (StudyStore.getMeasurementStore, the reader's own and
 *     other users' read-only ones from stored GSPS), grouped by series. A row shows the tool's icon, describe.short and the
 *     image ("#42", "#3 f2", "Axial MPR"); click shows that image (the view it was drawn in) in the active pane and selects
 *     it, x deletes it (not another user's), "Insert" puts it in the report at the caret while the report editor is on screen
 *     and the user may write it (ViewerReporting.canInsertMeasurement / insertMeasurement).
 *
 * The tab's label counts both: "Findings (n)". The chosen tab is remembered per browser (localStorage, best effort). The
 * Measure panel's "Show all in study" (#measure-show-all) opens the tab at the measurements.
 *
 * Global `DVFindingsPanel` (classic script, after measurements.js, view-state.js and key-images.js):
 *   DVFindingsPanel.init({config, studyUid, grid, studyStore}) -> boolean
 *   DVFindingsPanel.showTab("series" | "findings" | "segments" | "report") / currentTab / showMeasurements
 *   DVFindingsPanel.open(id) -> Promise<boolean>: shows a measurement in the active pane
 *   DVFindingsPanel.enableTab("report" | "segments"): the Report tab (src/viewer/report-tab.js), or the Segments tab
 *     (src/viewer/segmentation-panel.js), is there; until then it is not a tab
 *     (a remembered one reads as Series, the arrow keys skip it)
 * Pure helpers (node tests): imageLabel(record), seriesHeading(info), groupMeasurements(records, seriesInfo), findingsCount,
 *   normalizeTab, tabs(), enableTab, TAB_KEY.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVFindingsPanel = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const TAB_KEY = "dv-viewer-sidebar-tab";
  // The tabs there are, in order: Series and Findings always, the others only once enabled (enableTab: the Report tab,
  // src/viewer/report-tab.js, when the session can save a report). A remembered tab that isn't there reads as Series.
  const OPTIONAL_TABS = ["segments", "report"];
  const enabled = new Set();
  const tabs = () => ["series", "findings", ...OPTIONAL_TABS.filter((t) => enabled.has(t))];
  const normalizeTab = (v) => (tabs().includes(v) ? v : "series");

  const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
  const num = (v) => {
    const n = Number(Array.isArray(v) ? v[0] : v);
    return v != null && v !== "" && Number.isFinite(n) ? n : null;
  };

  // Where a measurement is: "#42", "#42 f3" (frame of a multi-frame image), "f3" without an instance number, or the MPR plane.
  function imageLabel(record) {
    if (!record) return "";
    if (record.space === "patient") {
      const plane = record.view && record.view.mpr && record.view.mpr.plane;
      return plane ? planeMpr(plane) : "MPR";
    }
    const parts = [];
    const inst = num(record.instanceNumber);
    if (inst != null) parts.push(`#${inst}`);
    const frame = Number.isInteger(record.frameIndex) ? record.frameIndex : null;
    if (record.allFrames) parts.push(t("all frames"));
    else if (frame != null && (Number(record.frameCount) > 1 || frame > 0)) parts.push(`f${frame + 1}`);
    return parts.join(" ") || t("Image");
  }

  // "Axial MPR"
  function planeMpr(plane) {
    switch (plane) {
      case "axial": return t("Axial MPR");
      case "sagittal": return t("Sagittal MPR");
      case "coronal": return t("Coronal MPR");
      case "oblique": return t("Oblique MPR");
      default: return `${cap(plane)} MPR`;
    }
  }

  // "Series 3 · CT Chest 1.25mm": series number, then modality and description when the study store has them.
  function seriesHeading({ seriesNumber, description, modality } = {}) {
    const n = num(seriesNumber);
    const head = n != null ? t("Series {number}", { number: n }) : t("Series");
    const rest = [modality, description].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
    return rest ? `${head} · ${rest}` : head;
  }

  // records -> [{seriesUid, seriesNumber, heading, records}] in series-number order (unknown last), within a series by image
  // (instance, frame), MPR planes after the images, then in creation order. seriesInfo(uid) -> {seriesNumber, description,
  // modality} | null fills in what the records do not carry.
  function groupMeasurements(records, seriesInfo) {
    const groups = new Map();
    for (const r of records || []) {
      if (!r) continue;
      const uid = r.seriesUid || "";
      if (!groups.has(uid)) {
        const info = (typeof seriesInfo === "function" && seriesInfo(uid)) || {};
        const seriesNumber = num(info.seriesNumber) != null ? num(info.seriesNumber) : num(r.seriesNumber);
        groups.set(uid, {
          seriesUid: uid,
          seriesNumber,
          heading: seriesHeading({ seriesNumber, description: info.description, modality: info.modality || r.modality }),
          order: groups.size,
          records: [],
        });
      }
      groups.get(uid).records.push(r);
    }
    const rank = (r) => [r.space === "patient" ? 1 : 0, num(r.instanceNumber) != null ? num(r.instanceNumber) : Infinity, r.frameIndex || 0, r.createdAt || 0];
    const cmp = (a, b) => {
      const x = rank(a);
      const y = rank(b);
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
      return 0;
    };
    return Array.from(groups.values())
      .sort((a, b) => {
        const x = a.seriesNumber != null ? a.seriesNumber : Infinity;
        const y = b.seriesNumber != null ? b.seriesNumber : Infinity;
        return x !== y ? (x < y ? -1 : 1) : a.order - b.order;
      })
      .map(({ order, ...g }) => ({ ...g, records: g.records.slice().sort(cmp) }));
  }

  const findingsCount = ({ keyImages = 0, measurements = 0 } = {}) => (Number(keyImages) || 0) + (Number(measurements) || 0);

  // Makes an optional tab available (its button is the caller's to show). In the page, a tab remembered from an earlier
  // session that is this one is shown again.
  let onEnable = null;
  function enableTab(name) {
    if (!OPTIONAL_TABS.includes(name) || enabled.has(name)) return;
    enabled.add(name);
    if (onEnable) onEnable(name);
  }

  const api = { TAB_KEY, normalizeTab, tabs, enableTab, imageLabel, seriesHeading, groupMeasurements, findingsCount };

  if (typeof window === "undefined" || typeof document === "undefined") return api;

  // ---------------------------------------------------------------- browser UI
  let ctx = null; // { studyUid, grid, studyStore, sig, timer }
  let tab = "series";

  const M = () => (typeof DVMeasurements !== "undefined" ? DVMeasurements : null); // eslint-disable-line no-undef
  const KI = () => (typeof DV.KeyImages !== "undefined" && DV.KeyImages.isActive && DV.KeyImages.isActive() ? DV.KeyImages : null); // eslint-disable-line no-undef
  const VR = () => (typeof ViewerReporting !== "undefined" ? ViewerReporting : null); // eslint-disable-line no-undef
  const status = (text) => {
    if (typeof DV.setStatusText === "function") DV.setStatusText(text); // eslint-disable-line no-undef
  };
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // The reader's tab is kept where the host says (stores.preferences), else in this browser.
  const settings = () => (DV.viewerConfig ? DV.viewerConfig.storage() : window.localStorage);
  let chosen = false; // the reader picked a tab in this session: neither the host nor a late answer takes it away
  let opened = null; // the tab the host's config last opened

  function rememberedTab() {
    try {
      return settings().getItem(TAB_KEY);
    } catch (err) {
      return null;
    }
  }
  // The tabs the host's config leaves; the one to show first: the host's (config.panels.open), else the reader's last.
  const offeredTabs = () => tabs().filter((t) => !DV.viewerConfig || !DV.viewerConfig.panelOff(t));
  function firstTab() {
    const there = offeredTabs();
    const asked = DV.viewerConfig ? DV.viewerConfig.openPanel(there) : null;
    if (asked) return asked;
    const remembered = normalizeTab(rememberedTab());
    return there.includes(remembered) || !there.length ? remembered : there[0];
  }
  function writeTab(value) {
    try {
      settings().setItem(TAB_KEY, value);
    } catch (err) {
      /* private window, blocked storage: the tab is just not remembered */
    }
  }

  function showTab(name, { remember = true } = {}) {
    tab = normalizeTab(name);
    for (const t of ["series", "findings", ...OPTIONAL_TABS]) {
      const btn = DV.byId(`sidebar-tab-${t}`);
      const pane = DV.byId(`sidebar-pane-${t}`);
      const on = t === tab;
      if (btn) {
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-selected", on ? "true" : "false");
        btn.tabIndex = on ? 0 : -1;
      }
      if (pane) pane.hidden = !on;
    }
    if (remember) {
      chosen = true;
      writeTab(tab);
    }
    if (tab === "findings") render();
    if (tab === "segments") for (const panel of [DV.segmentationPanel, DV.parametricMapPanel]) if (panel) panel.refresh();
  }

  function store() {
    return ctx && typeof ctx.studyStore.getMeasurementStore === "function" ? ctx.studyStore.getMeasurementStore() : null;
  }
  function records() {
    const s = store();
    // A slide's measurements (space "slide") are saved with the slide (a slide SR) but not listed here nor offered to a report.
    return s ? s.list({ studyUid: ctx.studyUid }).filter((r) => r.space !== "slide") : [];
  }

  function seriesInfo(uid) {
    const entry = ctx.studyStore.getEntry(ctx.studyUid);
    const s = entry && (entry.seriesList || []).find((x) => x.seriesInstanceUID === uid);
    return s ? { seriesNumber: s.seriesNumber, description: s.seriesDescription, modality: s.modality } : null;
  }

  function canInsert() {
    const vr = VR();
    try {
      return !!(vr && typeof vr.canInsertMeasurement === "function" && vr.canInsertMeasurement());
    } catch (err) {
      return false;
    }
  }

  function updateCount(list) {
    const ki = KI();
    const n = findingsCount({ keyImages: ki ? ki.items().length : 0, measurements: (list || records()).length });
    const el = DV.root.querySelector("#sidebar-tab-findings .sidebar-tab-count");
    if (el && el.textContent !== `(${n})`) el.textContent = `(${n})`;
  }

  function signature(list) {
    const c = ctx.grid.activeController;
    const sel = c && c.measureOverlay ? c.measureOverlay.selectedId : "";
    return `${tab}|${canInsert()}|${sel}|${list.map((r) => `${r.id}:${r.geom || 0}:${r.statsState || ""}:${r.text || ""}:${r.readOnly ? 1 : 0}:${r.allFrames ? 1 : 0}`).join(",")}`;
  }

  const canMeasure = () => !DV.viewerConfig || !DV.viewerConfig.toolOff("measure");
  function measureHint() {
    if (!canMeasure()) return esc(t("No measurements."));
    const key = DV.viewerConfig ? DV.viewerConfig.keyFor("M") : "M";
    return key ? esc(t("No measurements yet. Use the Measure tool ({key}).", { key })) : esc(t("No measurements yet. Use the Measure tool."));
  }

  // The host's config changed, or its preferences came.
  function configChanged() {
    if (!ctx) return;
    const asked = DV.viewerConfig.openPanel(offeredTabs());
    if (asked && asked !== opened) showTab(asked, { remember: false });
    else if (!offeredTabs().includes(tab) || !chosen) showTab(firstTab(), { remember: false });
    opened = asked;
    ctx.sig = "";
    render();
  }

  /** The reader's settings were taken from a file: its tab is shown, whatever was picked before. */
  function settingsTaken() {
    const wanted = normalizeTab(rememberedTab());
    if (!ctx || !offeredTabs().includes(wanted)) return;
    showTab(wanted, { remember: false });
    chosen = true;
  }

  // evenHidden: what was said there must not be found when the tab is opened either.
  function render(evenHidden = false) {
    if (!ctx) return;
    const list = records();
    updateCount(list);
    const host = DV.byId("findings-measurements");
    if (!host || (tab !== "findings" && evenHidden !== true)) return;
    ctx.sig = signature(list);
    const Ms = M();
    const icon = (type) => (Ms && typeof Ms.iconSvg === "function" ? Ms.iconSvg(type) : "");
    const label = (type) => (Ms && Ms.TOOLS && Ms.TOOLS[type] ? Ms.TOOLS[type].label : type);
    const insert = canInsert();
    const c = ctx.grid.activeController;
    const selected = c && c.measureOverlay ? c.measureOverlay.selectedId : null;
    const head = `<div class="fm-head">${icon("length")}<span>${esc(t("Measurements ({n})", { n: list.length }))}</span></div>`;
    if (!list.length) {
      host.innerHTML = `${head}<div class="fm-hint">${measureHint()}</div>`;
      return;
    }
    const groups = groupMeasurements(list, seriesInfo);
    host.innerHTML = head + groups
      .map((g) => {
        const rows = g.records
          .map((r) => {
            const d = Ms ? Ms.describe(r) : { short: "" };
            const text = d.shown || d.short || label(r.type);
            const where = imageLabel(r);
            const note = [r.readOnly && r.owner ? r.owner : "", Ms && Ms.versionNote ? Ms.versionNote(r, list) : ""].filter(Boolean).join(", ");
            const owner = note ? ` <span class="fm-owner">(${esc(note)})</span>` : "";
            const del = r.readOnly || !canMeasure() ? "" : `<button type="button" class="fm-act fm-del" data-fm-delete="${esc(r.id)}" aria-label="${esc(t("Delete {tool} {value}", { tool: label(r.type), value: text }))}" title="${esc(t("Delete"))}">&times;</button>`;
            const ins = insert && Ms && Ms.isMeasurable(r.type)
              ? `<button type="button" class="fm-act fm-insert" data-fm-insert="${esc(r.id)}" aria-label="${esc(t("Insert {value} into the report", { value: text }))}" title="${esc(t("Insert into report"))}"><span class="glyphicon glyphicon-share-alt" aria-hidden="true"></span></button>`
              : "";
            return `<li class="fm-row${r.id === selected ? " selected" : ""}">
              <button type="button" class="fm-open" data-fm-open="${esc(r.id)}" title="${esc(t("Show {tool} {value} ({series}, {image})", { tool: label(r.type), value: text, series: g.heading, image: where }))}">
                ${icon(r.type)}<span class="fm-text">${esc(text)}${owner}</span><span class="fm-where">${esc(where)}</span>
              </button>${ins}${del}</li>`;
          })
          .join("");
        return `<div class="fm-group"><div class="fm-series" dir="auto" title="${esc(g.heading)}">${esc(g.heading)}</div><ul class="fm-list">${rows}</ul></div>`;
      })
      .join("");
  }

  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    window.requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  // Shows the measurement's image (the view it was drawn in) in the active pane, then selects it there. -> whether it
  // is shown. `wanted`: asked while it loads, whether it is still to be.
  async function openMeasurement(id, wanted = () => true) {
    const s = store();
    const r = s && s.get(id);
    const c = ctx.grid.activeController;
    if (!r || !c) return false;
    const mine = ctx;
    if (!c.studyEntry || c.studyEntry.studyInstanceUID !== r.studyUid) {
      const entry = await ctx.studyStore.getOrLoadStudy(r.studyUid);
      if (ctx !== mine || !wanted()) return false; // closed meanwhile
      const list = (entry && entry.seriesList) || [];
      let index = r.sopUid ? list.findIndex((x) => (x.instances || []).some((i) => i.sopInstanceUID === r.sopUid)) : -1;
      if (index < 0) index = list.findIndex((x) => x.seriesInstanceUID === r.seriesUid);
      await ctx.grid.activateSeriesInPane(ctx.grid.activeIndex, r.studyUid, Math.max(0, index));
      if (ctx !== mine || !wanted()) return false;
    }
    const ref = DVViewState.buildReference({ // eslint-disable-line no-undef
      studyUid: r.studyUid,
      seriesUid: r.seriesUid,
      sopUid: r.space === "patient" ? undefined : r.sopUid,
      sopClass: r.sopClass,
      frameIndex: r.frameIndex,
      frameCount: r.frameCount,
      seriesNumber: r.seriesNumber,
      instanceNumber: r.space === "patient" ? undefined : r.instanceNumber,
      view: r.view || undefined,
    });
    const shown = await c.applyViewState(ref, { byReader: true });
    if (ctx !== mine) return false;
    if (shown && c.measureOverlay) c.measureOverlay.select(id);
    scheduleRender();
    return !!shown;
  }

  function deleteMeasurement(id) {
    const s = store();
    const r = s && s.get(id);
    if (!r || r.readOnly) return;
    const c = ctx.grid.activeController;
    if (!(c && c.measureOverlay && c.measureOverlay.deleteById(id))) s.remove(id);
    const tool = M() && M().TOOLS[r.type] && M().TOOLS[r.type].label;
    status(tool ? t("{tool} deleted", { tool }) : t("Measurement deleted"));
  }

  function insertMeasurement(id) {
    const vr = VR();
    if (!vr || typeof vr.insertMeasurement !== "function") return;
    const mine = ctx;
    const say = (text) => { if (ctx === mine) status(text); };
    Promise.resolve(vr.insertMeasurement(id))
      .then((ok) => {
        if (!ok) say(t("Not inserted: start the report first"));
      })
      .catch(() => say(t("Not inserted into the report")));
  }

  function showMeasurements() {
    showTab("findings");
    const el = DV.byId("findings-measurements");
    if (el) DV.reveal(el, { block: "start" });
  }

  function init({ studyUid, grid, studyStore } = {}) {
    if (ctx || !studyUid || !grid || !studyStore) return !!ctx;
    ctx = { studyUid, grid, studyStore, sig: "", timer: null };

    const tabBar = DV.byId("sidebar-tabs");
    if (tabBar) {
      tabBar.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-sidebar-tab]");
        if (btn) showTab(btn.getAttribute("data-sidebar-tab"));
      });
      tabBar.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation(); // not the viewer's image navigation
        const list = offeredTabs();
        const next = list[(list.indexOf(tab) + (event.key === "ArrowRight" ? 1 : list.length - 1)) % list.length];
        showTab(next);
        const btn = DV.byId(`sidebar-tab-${next}`);
        if (btn) btn.focus();
      });
    }

    const host = DV.byId("findings-measurements");
    if (host) {
      host.addEventListener("click", (event) => {
        const del = event.target.closest("[data-fm-delete]");
        if (del) return deleteMeasurement(del.getAttribute("data-fm-delete"));
        const ins = event.target.closest("[data-fm-insert]");
        if (ins) return insertMeasurement(ins.getAttribute("data-fm-insert"));
        const open = event.target.closest("[data-fm-open]");
        if (open) {
          const mine = ctx;
          openMeasurement(open.getAttribute("data-fm-open")).catch((err) => {
            if (ctx === mine) status((err && err.message) || t("Could not show the measurement"));
          });
        }
        return undefined;
      });
    }
    const showAll = DV.byId("measure-show-all");
    if (showAll) showAll.addEventListener("click", showMeasurements);

    const s = store();
    const off = s && typeof s.on === "function" ? s.on(scheduleRender) : null;
    document.addEventListener("dv:findings-changed", scheduleRender);
    // What no event announces (the working set's silent replace, the report editor opening or closing, the pane's selection):
    // a cheap signature check, redrawing only when it changed.
    ctx.timer = window.setInterval(() => {
      const list = records();
      updateCount(list);
      if (tab === "findings" && signature(list) !== ctx.sig) render();
    }, 1000);

    chosen = false;
    showTab(firstTab(), { remember: false });
    opened = DV.viewerConfig ? DV.viewerConfig.openPanel(offeredTabs()) : null;
    onEnable = (name) => {
      if (ctx && !chosen && firstTab() === name) showTab(name, { remember: false });
    };
    ctx.off = () => {
      if (typeof off === "function") off();
      document.removeEventListener("dv:findings-changed", scheduleRender);
    };
    render();
    return true;
  }

  // The viewer closes: its elements go with it.
  function close() {
    if (!ctx) return;
    window.clearInterval(ctx.timer);
    ctx.off();
    ctx = null;
    onEnable = null;
    enabled.clear(); // the next session's sink says which optional tabs it has
  }

  return Object.assign(api, {
    init,
    close,
    showTab,
    currentTab: () => tab,
    showMeasurements,
    refresh: () => render(true), // at once: the values shown are no longer the records'
    open: openMeasurement,
    configChanged,
    settingsTaken,
    isActive: () => !!ctx,
  });
});
