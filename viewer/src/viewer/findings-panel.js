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
 *   DVFindingsPanel.showTab("series" | "findings" | "report") / currentTab / showMeasurements
 *   DVFindingsPanel.enableTab("report"): the Report tab (src/viewer/report-tab.js) is there; until then "report" is not a tab
 *     (a remembered one reads as Series, the arrow keys skip it)
 * Pure helpers (node tests): imageLabel(record), seriesHeading(info), groupMeasurements(records, seriesInfo), findingsCount,
 *   normalizeTab, tabs(), enableTab, TAB_KEY.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DVFindingsPanel = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const TAB_KEY = "dv-viewer-sidebar-tab";
  // The tabs there are, in order: Series and Findings always, the others only once enabled (enableTab: the Report tab,
  // src/viewer/report-tab.js, when the session can save a report). A remembered tab that isn't there reads as Series.
  const OPTIONAL_TABS = ["report"];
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
      return plane ? `${cap(plane)} MPR` : "MPR";
    }
    const parts = [];
    const inst = num(record.instanceNumber);
    if (inst != null) parts.push(`#${inst}`);
    const frame = Number.isInteger(record.frameIndex) ? record.frameIndex : null;
    if (frame != null && (Number(record.frameCount) > 1 || frame > 0)) parts.push(`f${frame + 1}`);
    return parts.join(" ") || "Image";
  }

  // "Series 3 · CT Chest 1.25mm": series number, then modality and description when the study store has them.
  function seriesHeading({ seriesNumber, description, modality } = {}) {
    const n = num(seriesNumber);
    const head = n != null ? `Series ${n}` : "Series";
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
  const KI = () => (typeof KeyImages !== "undefined" && KeyImages.isActive && KeyImages.isActive() ? KeyImages : null); // eslint-disable-line no-undef
  const VR = () => (typeof ViewerReporting !== "undefined" ? ViewerReporting : null); // eslint-disable-line no-undef
  const status = (text) => {
    if (typeof setStatusText === "function") setStatusText(text); // eslint-disable-line no-undef
  };
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const STYLE = `
    .findings-section + .findings-section { border-top: 1px solid var(--border-color, #333); }
    #findings-measurements { padding: 6px 8px 8px; font-size: 12px; }
    .fm-head { font-weight: 600; display: flex; align-items: center; gap: 6px; }
    .fm-head .measure-icon { color: #ffb547; }
    .fm-hint { color: var(--text-muted, #999); margin-top: 6px; line-height: 1.4; }
    .fm-series { margin-top: 8px; font-size: 11px; color: var(--text-muted, #999); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      text-transform: none; border-bottom: 1px solid rgba(255,255,255,.06); padding-bottom: 2px; }
    .fm-list { list-style: none; margin: 2px 0 0; padding: 0; }
    .fm-row { display: flex; align-items: center; gap: 2px; border-radius: 3px; }
    .fm-row.selected { background: rgba(255, 224, 102, 0.15); }
    .fm-open { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 5px; padding: 3px 2px; background: none; border: 0; color: inherit;
      text-align: left; border-radius: 3px; }
    .fm-open:hover, .fm-open:focus { background: rgba(255,255,255,.06); outline: none; }
    .fm-open .measure-icon { flex: 0 0 auto; color: #ffb547; }
    .fm-text { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .fm-where { flex: 0 0 auto; color: var(--text-muted, #999); font-size: 11px; font-variant-numeric: tabular-nums; }
    .fm-owner { color: var(--text-muted, #999); font-size: 11px; }
    .fm-act { flex: 0 0 auto; background: none; border: 0; color: var(--text-muted, #999); padding: 0 4px; line-height: 1; border-radius: 3px; }
    .fm-act:hover, .fm-act:focus { color: #fff; background: rgba(255,255,255,.08); outline: none; }
    .fm-del { font-size: 15px; }
    .fm-del:hover, .fm-del:focus { color: #ff6b6b; }
    .fm-insert { font-size: 11px; }
  `;
  function ensureStyle() {
    if (document.getElementById("findings-panel-style")) return;
    const el = document.createElement("style");
    el.id = "findings-panel-style";
    el.textContent = STYLE;
    (document.head || document.documentElement).appendChild(el);
  }

  function rememberedTab() {
    try {
      return window.localStorage.getItem(TAB_KEY);
    } catch (err) {
      return null;
    }
  }
  const readTab = () => normalizeTab(rememberedTab());
  function writeTab(value) {
    try {
      window.localStorage.setItem(TAB_KEY, value);
    } catch (err) {
      /* private window, blocked storage: the tab is just not remembered */
    }
  }

  function showTab(name, { remember = true } = {}) {
    tab = normalizeTab(name);
    for (const t of ["series", "findings", ...OPTIONAL_TABS]) {
      const btn = document.getElementById(`sidebar-tab-${t}`);
      const pane = document.getElementById(`sidebar-pane-${t}`);
      const on = t === tab;
      if (btn) {
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-selected", on ? "true" : "false");
        btn.tabIndex = on ? 0 : -1;
      }
      if (pane) pane.hidden = !on;
    }
    if (remember) writeTab(tab);
    if (tab === "findings") render();
  }

  function store() {
    return ctx && typeof ctx.studyStore.getMeasurementStore === "function" ? ctx.studyStore.getMeasurementStore() : null;
  }
  function records() {
    const s = store();
    // A slide's measurements (space "slide") are the pane's own: never listed here, never offered to a report.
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
    const el = document.querySelector("#sidebar-tab-findings .sidebar-tab-count");
    if (el && el.textContent !== `(${n})`) el.textContent = `(${n})`;
  }

  function signature(list) {
    const c = ctx.grid.activeController;
    const sel = c && c.measureOverlay ? c.measureOverlay.selectedId : "";
    return `${tab}|${canInsert()}|${sel}|${list.map((r) => `${r.id}:${r.geom || 0}:${r.statsState || ""}:${r.text || ""}:${r.readOnly ? 1 : 0}`).join(",")}`;
  }

  function render() {
    if (!ctx) return;
    const list = records();
    updateCount(list);
    const host = document.getElementById("findings-measurements");
    if (!host || tab !== "findings") return;
    ctx.sig = signature(list);
    const Ms = M();
    const icon = (type) => (Ms && typeof Ms.iconSvg === "function" ? Ms.iconSvg(type) : "");
    const label = (type) => (Ms && Ms.TOOLS && Ms.TOOLS[type] ? Ms.TOOLS[type].label : type);
    const insert = canInsert();
    const c = ctx.grid.activeController;
    const selected = c && c.measureOverlay ? c.measureOverlay.selectedId : null;
    const head = `<div class="fm-head">${icon("length")}<span>Measurements (${list.length})</span></div>`;
    if (!list.length) {
      host.innerHTML = `${head}<div class="fm-hint">No measurements yet. Use the Measure tool (M).</div>`;
      return;
    }
    const groups = groupMeasurements(list, seriesInfo);
    host.innerHTML = head + groups
      .map((g) => {
        const rows = g.records
          .map((r) => {
            const d = Ms ? Ms.describe(r) : { short: "" };
            const text = d.short || label(r.type);
            const where = imageLabel(r);
            const owner = r.readOnly && r.owner ? ` <span class="fm-owner">(${esc(r.owner)})</span>` : "";
            const del = r.readOnly ? "" : `<button type="button" class="fm-act fm-del" data-fm-delete="${esc(r.id)}" aria-label="Delete ${esc(label(r.type))} ${esc(text)}" title="Delete">&times;</button>`;
            const ins = insert && Ms && Ms.isMeasurable(r.type)
              ? `<button type="button" class="fm-act fm-insert" data-fm-insert="${esc(r.id)}" aria-label="Insert ${esc(text)} into the report" title="Insert into report"><span class="glyphicon glyphicon-share-alt" aria-hidden="true"></span></button>`
              : "";
            return `<li class="fm-row${r.id === selected ? " selected" : ""}">
              <button type="button" class="fm-open" data-fm-open="${esc(r.id)}" title="${esc(`Show ${label(r.type)} ${text} (${g.heading}, ${where})`)}">
                ${icon(r.type)}<span class="fm-text">${esc(text)}${owner}</span><span class="fm-where">${esc(where)}</span>
              </button>${ins}${del}</li>`;
          })
          .join("");
        return `<div class="fm-group"><div class="fm-series" title="${esc(g.heading)}">${esc(g.heading)}</div><ul class="fm-list">${rows}</ul></div>`;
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

  // Shows the measurement's image (the view it was drawn in) in the active pane, then selects it there.
  async function openMeasurement(id) {
    const s = store();
    const r = s && s.get(id);
    const c = ctx.grid.activeController;
    if (!r || !c) return;
    if (!c.studyEntry || c.studyEntry.studyInstanceUID !== r.studyUid) {
      const entry = await ctx.studyStore.getOrLoadStudy(r.studyUid);
      const list = (entry && entry.seriesList) || [];
      let index = r.sopUid ? list.findIndex((x) => (x.instances || []).some((i) => i.sopInstanceUID === r.sopUid)) : -1;
      if (index < 0) index = list.findIndex((x) => x.seriesInstanceUID === r.seriesUid);
      await ctx.grid.activateSeriesInPane(ctx.grid.activeIndex, r.studyUid, Math.max(0, index));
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
    const shown = await c.applyViewState(ref);
    if (shown && c.measureOverlay) c.measureOverlay.select(id);
    scheduleRender();
  }

  function deleteMeasurement(id) {
    const s = store();
    const r = s && s.get(id);
    if (!r || r.readOnly) return;
    const c = ctx.grid.activeController;
    if (!(c && c.measureOverlay && c.measureOverlay.deleteById(id))) s.remove(id);
    status(`${(M() && M().TOOLS[r.type] && M().TOOLS[r.type].label) || "Measurement"} deleted`);
  }

  function insertMeasurement(id) {
    const vr = VR();
    if (!vr || typeof vr.insertMeasurement !== "function") return;
    Promise.resolve(vr.insertMeasurement(id))
      .then((ok) => {
        if (!ok) status("Not inserted: start the report first");
      })
      .catch(() => status("Not inserted into the report"));
  }

  function showMeasurements() {
    showTab("findings");
    const el = document.getElementById("findings-measurements");
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "start" });
  }

  function init({ studyUid, grid, studyStore } = {}) {
    if (ctx || !studyUid || !grid || !studyStore) return !!ctx;
    ctx = { studyUid, grid, studyStore, sig: "", timer: null };
    ensureStyle();

    const tabBar = document.getElementById("sidebar-tabs");
    if (tabBar) {
      tabBar.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-sidebar-tab]");
        if (btn) showTab(btn.getAttribute("data-sidebar-tab"));
      });
      tabBar.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        event.stopPropagation(); // not the viewer's image navigation
        const list = tabs();
        const next = list[(list.indexOf(tab) + (event.key === "ArrowRight" ? 1 : list.length - 1)) % list.length];
        showTab(next);
        const btn = document.getElementById(`sidebar-tab-${next}`);
        if (btn) btn.focus();
      });
    }

    const host = document.getElementById("findings-measurements");
    if (host) {
      host.addEventListener("click", (event) => {
        const del = event.target.closest("[data-fm-delete]");
        if (del) return deleteMeasurement(del.getAttribute("data-fm-delete"));
        const ins = event.target.closest("[data-fm-insert]");
        if (ins) return insertMeasurement(ins.getAttribute("data-fm-insert"));
        const open = event.target.closest("[data-fm-open]");
        if (open) openMeasurement(open.getAttribute("data-fm-open")).catch((err) => status((err && err.message) || "Could not show the measurement"));
        return undefined;
      });
    }
    const showAll = document.getElementById("measure-show-all");
    if (showAll) showAll.addEventListener("click", showMeasurements);

    const s = store();
    if (s && typeof s.on === "function") s.on(scheduleRender);
    document.addEventListener("sb:findings-changed", scheduleRender);
    // What no event announces (the working set's silent replace, the report editor opening or closing, the pane's selection):
    // a cheap signature check, redrawing only when it changed.
    ctx.timer = window.setInterval(() => {
      const list = records();
      updateCount(list);
      if (tab === "findings" && signature(list) !== ctx.sig) render();
    }, 1000);

    showTab(readTab(), { remember: false });
    onEnable = (name) => {
      if (ctx && rememberedTab() === name) showTab(name, { remember: false });
    };
    render();
    return true;
  }

  return Object.assign(api, {
    init,
    showTab,
    currentTab: () => tab,
    showMeasurements,
    isActive: () => !!ctx,
  });
});
