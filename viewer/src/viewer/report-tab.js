/**
 * The sidebar's Report tab: a basic report (Findings, Impression and a choice of the study's measurements) saved to the
 * study as a Comprehensive SR through the session's sink (DVStudySave's "report" part, DVObjects.buildReportSr). The
 * user's newest stored report fills it when the study opens and whenever the study's metadata changes, unless the tab
 * holds changes of its own or a draft; unsaved changes are kept in the study's draft like the other parts'.
 *
 * Shown only when saving is on (DVStudySave), the sink can store an SR (capability "sr") and the host gave no `reporting`
 * plugin (DcmnormViewer.can("reporting"): the host's own reporting replaces it).
 *
 * The elements (src/shell/markup.js): #sidebar-tab-report (hidden until init shows it), #sidebar-pane-report with
 * #dv-report-findings, #dv-report-impression (textareas), #dv-report-measurements (a checkbox per measurement of the study
 * drawn on an image; the user's own are ticked until a report or the user chooses), #dv-report-pdf ("Also save a PDF": the same save adds
 * the report as an Encapsulated PDF; its label is hidden when the sink can't store one), #dv-report-save
 * ("Save report": DVStudySave.save({only: ["report"]}), so measurements and key images are not stored unasked),
 * #dv-report-state ("Saved 14:02 by Ana" / "Unsaved changes") and #dv-report-others: the user's other texts of this
 * report, saved or in a draft, that the one in the fields doesn't know (the part's others()), each with Use this text,
 * Keep mine and Join both. No report is saved while there is one.
 * Of a measurement with several versions none is ticked by itself; with two of them ticked the report says that they
 * are versions.
 *
 * Global `DVReportTab` (classic script, after study-save.js; module.exports in node):
 *   init({studyUid, studyStore}) -> boolean   whether the tab is shown
 *   close()
 *   redraw()                                  the list of measurements anew
 * Pure helpers (node tests): stateText({dirty, saved: {savedAt, by} | null}), clockTime(iso), defaultIds(records),
 * versionLabel(record,
 *   records, ids), otherHtml(other, {held}), otherHeading(other)
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVReportTab = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const pad = (n) => String(n).padStart(2, "0");

  // "14:02" in the browser's own time zone; "" for a time that doesn't parse.
  function clockTime(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "" : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // `held`: the display name of another user whose unsaved report the fields hold (DVStudySave state().held.report).
  // `queued`: the report is on its way to the server; `failed`: why it didn't get there.
  function stateText({ dirty, saved, held, queued, failed } = {}) {
    if (held) return t("{name}'s unsaved report: held, not yours", { name: held });
    if (dirty) return failed ? t("Not saved: {why}", { why: failed }) : t("Unsaved changes");
    if (queued) return t("Saving...");
    if (!saved) return "";
    const at = clockTime(saved.savedAt);
    const by = String(saved.by || "").trim();
    if (at && by) return t("Saved {time} by {name}", { time: at, name: by });
    if (at) return t("Saved {time}", { time: at });
    if (by) return t("Saved by {name}", { name: by });
    return t("Saved");
  }

  const esc = (s) =>
    String(s == null ? "" : s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  const Ms = () => root.DVMeasurements || null;
  const versionsOf = (record, records) =>
    Ms() && typeof Ms().versionCount === "function" ? Ms().versionCount(record, records) : 1;
  const rootIdOf = (r) => r.versionOf || r.id;

  // The measurements ticked while the reader has chosen none: the user's own, but for one of which there are several
  // versions.
  const defaultIds = (records) =>
    records.filter((r) => !r.readOnly && versionsOf(r, records) < 2).map((r) => String(r.id));

  // What the report adds to the label of one of several versions when it has more than one of them; else "".
  function versionLabel(record, records, ids) {
    const n = versionsOf(record, records);
    const also = records.some((r) => r !== record && rootIdOf(r) === rootIdOf(record) && ids.includes(String(r.id)));
    return n > 1 && also ? `one of ${n} versions of one measurement` : "";
  }

  function otherHeading(other) {
    if (other.from !== "study") return t("Another unsaved text of your report, from a draft");
    const at = clockTime(other.savedAt);
    return at ? t("Another text of your report, saved {time}", { time: at }) : t("Another text of your report, saved");
  }
  function otherHtml(other) {
    const n = other.measurementIds.length;
    const part = (name, text) =>
      text.trim()
        ? `<div class="report-tab-heading">${name}</div><div class="report-tab-other-text">${esc(text)}</div>`
        : "";
    const button = (how, label, title) =>
      `<button type="button" class="btn btn-default btn-xs" data-report-choose="${how}" ` +
      `data-report-other="${esc(other.key)}" title="${esc(title)}">${esc(label)}</button>`;
    return (
      `<div class="report-tab-other"><strong>${esc(otherHeading(other))}</strong>` +
      part(esc(t("Findings")), other.findings) +
      part(esc(t("Impression")), other.impression) +
      (n ? `<div class="report-tab-hint">${esc(tn("{n} measurement chosen", "{n} measurements chosen", n))}</div>` : "") +
      '<div class="report-tab-other-actions">' +
      button("take", t("Use this text"), t("Put this text in the fields, instead of what they have")) +
      button("keep", t("Keep mine"), t("Keep what the fields have; the next save of the report replaces this one")) +
      button("join", t("Join both"), t("Put this text under what the fields have")) +
      "</div></div>"
    );
  }

  const api = { stateText, clockTime, defaultIds, versionLabel, otherHtml, otherHeading };
  if (!root || !root.document) return Object.assign(api, { init: () => false, close() {} });

  // ---------------------------------------------------------------- browser UI
  const doc = root.document;
  // {studyUid, studyStore, part, checked: Set | null, alone: the ids that the reader ticked while they had one version,
  // offs: [], els}
  let ctx = null;

  // A reason the save controller keeps in English, in the language.
  const shownReason = (SS, why) => (why && typeof SS.shownReason === "function" ? SS.shownReason(why) : why);
  const get = (id) => (DV.byId ? DV.byId(id, doc) : doc.getElementById(id));
  const saveApi = () => root.DVStudySave || null;

  function measurementStore() {
    return ctx && typeof ctx.studyStore.getMeasurementStore === "function" ? ctx.studyStore.getMeasurementStore() : null;
  }

  function currentMetadata() {
    const e = ctx && typeof ctx.studyStore.getEntry === "function" ? ctx.studyStore.getEntry(ctx.studyUid) : null;
    return e && e.metadata ? e.metadata : null;
  }

  // The study's measurements a report can hold: those with a value, drawn on an image.
  function listed() {
    const s = measurementStore();
    const M = Ms();
    if (!s || !M) return [];
    return s.list({ studyUid: ctx.studyUid }).filter((r) => r && r.space !== "patient" && r.space !== "slide" && r.sopUid && typeof M.isMeasurable === "function" && M.isMeasurable(r.type));
  }

  // The ticked ids: the user's (or the stored report's) choice, else every own measurement; listed ones first, in order.
  function tickedIds() {
    if (!ctx.checked) return defaultIds(listed());
    const list = listed();
    // Ticked while it was the only one, and another version came since: for the reader to choose again.
    const open = new Set(
      list.map((r) => String(r.id)).filter((id, i) => ctx.alone.has(id) && versionsOf(list[i], list) > 1),
    );
    const order = list.map((r) => String(r.id)).filter((id) => ctx.checked.has(id) && !open.has(id));
    return [...order, ...[...ctx.checked].filter((id) => !order.includes(id) && !open.has(id))];
  }

  // ---- the part's view ----

  const view = {
    fields() {
      return {
        findings: ctx.els.findings ? ctx.els.findings.value : "",
        impression: ctx.els.impression ? ctx.els.impression.value : "",
        measurementIds: tickedIds(),
        chosen: !!ctx.checked,
      };
    },
    fill(record) {
      const set = (el, v) => {
        if (el && el.value !== v) el.value = v;
      };
      set(ctx.els.findings, record ? String(record.findings || "") : "");
      set(ctx.els.impression, record ? String(record.impression || "") : "");
      ctx.checked = record && Array.isArray(record.measurementIds) ? new Set(record.measurementIds.map(String)) : null;
      ctx.alone = new Set();
      renderList();
    },
    // Request measurements for the builder: the store records' image facts, value and ROI statistics.
    measurements(ids, metadata) {
      const MS = root.DVMeasurementSave;
      const M = Ms();
      const s = measurementStore();
      if (!MS || !s) return [];
      const index = MS.sopIndex(metadata);
      const all = s.list({ studyUid: ctx.studyUid });
      const out = [];
      for (const id of ids || []) {
        const r = s.get(id);
        if (!r || r.studyUid !== ctx.studyUid) continue;
        const q = MS.toRequestMeasurement(r, index.get(r.sopUid) || null);
        if (!q) continue;
        const version = versionLabel(r, all, (ids || []).map(String));
        if (version) q.label = [q.label, `(${version})`].filter(Boolean).join(" ");
        const v = M && typeof M.computeValues === "function" ? M.computeValues(r) : null;
        if (v && Number.isFinite(v.value)) {
          q.value = v.value;
          q.unit = v.unit;
        }
        const st = M && typeof M.statisticsOf === "function" ? M.statisticsOf(r) : null;
        if (st) q.stats = { mean: st.mean, sd: st.sd, min: st.min, max: st.max, unit: st.unit, ucum: st.ucum };
        out.push(q);
      }
      return out;
    },
    // Those of these ids that are one of several versions.
    versioned(ids) {
      const s = measurementStore();
      const all = s ? s.list({ studyUid: ctx.studyUid }) : [];
      return all.filter((r) => ids.includes(String(r.id)) && versionsOf(r, all) > 1).map((r) => String(r.id));
    },
    wantsPdf() {
      return !!(ctx.els.pdf && ctx.els.pdf.checked && !ctx.els.pdfLabel.hidden);
    },
    setPdf(on) {
      if (ctx.els.pdf) ctx.els.pdf.checked = !!on;
    },
    refresh,
  };

  // ---- drawing ----

  function renderList() {
    const host = ctx && ctx.els.list;
    if (!host) return;
    const list = listed();
    if (!list.length) {
      host.innerHTML = `<div class="report-tab-hint">${esc(t("No measurements in this study."))}</div>`;
      return;
    }
    const ticked = new Set(tickedIds());
    const M = Ms();
    const FP = root.DVFindingsPanel;
    // The checkbox with the keyboard focus keeps it through the redraw (a store change while the user is in the list).
    const active = host.ownerDocument && host.ownerDocument.activeElement;
    const focusedId = active && typeof host.contains === "function" && host.contains(active) && active.getAttribute ? active.getAttribute("data-report-measurement") : null;
    host.innerHTML = list
      .map((r) => {
        const id = String(r.id);
        const d = M ? M.describe(r) : {};
        const text = d.shown || d.short || (M && M.TOOLS[r.type] ? M.TOOLS[r.type].label : r.type);
        const where = FP && typeof FP.imageLabel === "function" ? FP.imageLabel(r) : "";
        const note = [r.readOnly && r.owner ? r.owner : "", M && M.versionNote ? M.versionNote(r, list) : ""].filter(Boolean).join(", ");
        const owner = note ? ` (${note})` : "";
        return `<label class="report-tab-measurement"><input type="checkbox" data-report-measurement="${esc(id)}"${ticked.has(id) ? " checked" : ""}${ctx.held ? " disabled" : ""}>`
          + `<span class="report-tab-mtext">${esc(text)}${esc(owner)}</span><span class="report-tab-mwhere">${esc(where)}</span></label>`;
      })
      .join("");
    if (focusedId !== null && typeof host.querySelectorAll === "function") {
      const again = Array.from(host.querySelectorAll("input[data-report-measurement]")).find((el) => el.getAttribute("data-report-measurement") === focusedId);
      if (again && typeof again.focus === "function") again.focus();
    }
  }

  function refresh() {
    const c = ctx;
    const SS = saveApi();
    if (!c || !SS) return;
    const st = SS.state();
    let saved = null;
    try {
      saved = c.part && typeof c.part.stored === "function" ? c.part.stored() : null;
    } catch (error) {
      saved = null;
    }
    const held = st.held && st.held.report ? String(st.held.report) : "";
    if (c.els.state) c.els.state.textContent = stateText({
      dirty: !!st.dirty.report, saved, held, queued: (st.queuedParts || []).includes("report"),
      failed: shownReason(SS, ((st.failures || []).find((f) => f.part === "report") || {}).error),
    });
    showDiscard(c, held);
    showOthers(c, held);
    // Another user's held report is read-only: nothing typed here could be lost or credited to them.
    if (!!c.held !== !!held) {
      c.held = held;
      for (const el of [c.els.findings, c.els.impression]) if (el) el.readOnly = !!held;
      if (c.els.pdf) c.els.pdf.disabled = !!held;
      renderList();
    }
    if (c.els.save) {
      c.els.save.setAttribute("aria-disabled", st.saving ? "true" : "false");
      c.els.save.classList.toggle("disabled", !!st.saving);
    }
  }

  // The user's other texts of this report, to choose from.
  function showOthers(c, held) {
    const box = c.els.others;
    if (!box) return;
    const list = !held && c.part && typeof c.part.others === "function" ? c.part.others() : [];
    const html = list.map(otherHtml).join("");
    if (c.othersHtml === html) return; // a button with the keyboard focus keeps it
    c.othersHtml = html;
    box.innerHTML = html;
    box.hidden = !list.length;
  }

  // The held notice's action: Discard held work (confirmed first), next to the state line while a report is held.
  function showDiscard(c, held) {
    const state = c.els.state;
    if (!state || !state.parentNode) return;
    if (!held) {
      // display too: a .btn's own display wins over [hidden]
      if (c.els.discard) {
        c.els.discard.hidden = true;
        c.els.discard.style.display = "none";
      }
      return;
    }
    if (!c.els.discard) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "btn btn-default btn-xs report-tab-discard-held";
      button.textContent = t("Discard held work");
      const onClick = (event) => {
        event.preventDefault();
        const SS = saveApi();
        const who = button.getAttribute("data-held");
        const ask = who
          ? t("Discard {name}'s unsaved report? It is not kept anywhere else and can't be brought back.", { name: who })
          : t("Discard another user's unsaved report? It is not kept anywhere else and can't be brought back.");
        const ok = typeof root.confirm === "function" ? root.confirm(ask) : false;
        if (ok && SS && typeof SS.discardHeld === "function") SS.discardHeld(["report"]);
        if (ctx === c) refresh();
      };
      button.addEventListener("click", onClick);
      c.offs.push(() => button.removeEventListener("click", onClick));
      state.parentNode.insertBefore(button, state.nextSibling);
      c.els.discard = button;
    }
    c.els.discard.setAttribute("data-held", held);
    c.els.discard.title = t("Drop {name}'s unsaved report and show your own", { name: held });
    c.els.discard.hidden = false;
    c.els.discard.style.display = "";
  }

  // ---- lifecycle ----

  function init({ studyUid, studyStore } = {}) {
    if (ctx) return true;
    const SS = saveApi();
    const viewer = DV.DcmnormViewer;
    if (!studyUid || !studyStore || !SS || typeof SS.isActive !== "function" || !SS.isActive() || !SS.can("sr")) return false;
    if (viewer && typeof viewer.can === "function" && viewer.can("reporting")) return false;
    const tab = get("sidebar-tab-report");
    const pane = get("sidebar-pane-report");
    if (!tab || !pane) return false;
    ctx = {
      studyUid,
      studyStore,
      part: null,
      checked: null,
      alone: new Set(),
      offs: [],
      els: {
        tab,
        pane,
        findings: get("dv-report-findings"),
        impression: get("dv-report-impression"),
        list: get("dv-report-measurements"),
        save: get("dv-report-save"),
        state: get("dv-report-state"),
        others: get("dv-report-others"),
        pdf: get("dv-report-pdf"),
      },
    };
    const c = ctx;
    c.els.pdfLabel = c.els.pdf ? c.els.pdf.closest("label") || c.els.pdf : { hidden: true };
    if (c.els.pdf) c.els.pdfLabel.hidden = !SS.can("pdf");
    const on = (el, type, fn) => {
      if (!el) return;
      el.addEventListener(type, fn);
      c.offs.push(() => el.removeEventListener(type, fn));
    };
    // Typing redraws the saved state once a frame, not once a keystroke.
    const changed = () => {
      SS.changed();
      if (c.refreshPending) return;
      c.refreshPending = true;
      const run = () => {
        c.refreshPending = false;
        if (ctx === c) refresh();
      };
      if (typeof root.requestAnimationFrame === "function") root.requestAnimationFrame(run);
      else setTimeout(run, 0);
    };
    on(c.els.findings, "input", changed);
    on(c.els.impression, "input", changed);
    on(c.els.pdf, "change", changed);
    on(c.els.list, "change", (event) => {
      const box = event.target && event.target.closest ? event.target.closest("[data-report-measurement]") : null;
      if (!box) return;
      if (!c.checked) c.checked = new Set(tickedIds());
      const id = box.getAttribute("data-report-measurement");
      const list = listed();
      const alone = (x) => versionsOf(list.find((r) => String(r.id) === x) || { id: x }, list) < 2;
      if (box.checked) c.checked.add(id);
      else c.checked.delete(id);
      for (const x of c.checked) if (alone(x)) c.alone.add(x);
      if (!alone(id)) c.alone.delete(id);
      changed();
    });
    on(c.els.others, "click", (event) => {
      const button = event.target && event.target.closest ? event.target.closest("[data-report-choose]") : null;
      if (!button || !c.part || SS.state().saving) return;
      c.part.choose(button.getAttribute("data-report-other"), button.getAttribute("data-report-choose"));
      renderList();
      refresh();
      if (c.els.findings) c.els.findings.focus();
    });
    on(c.els.save, "click", (event) => {
      event.preventDefault();
      if (SS.state().saving) return;
      const done = SS.save({ only: ["report"] }).then(refresh, refresh);
      refresh();
      return done;
    });
    on(doc, "dv:study-metadata-changed", (event) => {
      if (ctx !== c || !event || !event.detail || event.detail.studyInstanceUID !== c.studyUid) return;
      renderList();
      refresh();
    });
    const s = measurementStore();
    if (s && typeof s.on === "function") {
      const off = s.on(() => {
        if (ctx !== c) return;
        renderList();
        refresh();
      });
      if (typeof off === "function") c.offs.push(off);
    }

    c.part = SS.register(SS.reportPart(view));
    tab.hidden = false;
    if (root.DVFindingsPanel && typeof root.DVFindingsPanel.enableTab === "function") root.DVFindingsPanel.enableTab("report");
    renderList();
    refresh();
    return true;
  }

  function close() {
    const c = ctx;
    if (!c) return;
    for (const off of c.offs) {
      try {
        off();
      } catch (error) {
        /* already gone */
      }
    }
    c.els.tab.hidden = true;
    c.els.pane.hidden = true;
    ctx = null;
  }

  return Object.assign(api, {
    init,
    close,
    // What the list says of the measurements is no longer what they are.
    redraw() {
      if (ctx) renderList();
    },
    isActive: () => !!ctx,
  });
});
