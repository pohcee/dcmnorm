/**
 * DVDocumentsWindow - the "Documents (N)" button of the patient bar and the window it opens: the encapsulated PDFs and
 * Secondary Capture images of the study the active pane shows, listed with their titles and drawn one after the other.
 *
 * The window is an empty same-origin popup (window.open("", name)) that this page fills and drives: it has no page of its
 * own, so a viewer of local files has it as well. It
 *   - follows the active pane's study: another study in the active pane, another opened study, or a patient other than
 *     the opened study's closes it, in the same turn as the change, before the new study's first image is drawn;
 *   - lists nothing of another patient (same PatientID and PatientBirthDate as the opened study; names only when both
 *     have no ID);
 *   - closes with the viewer (DVDocumentsWindow.close(), the page's pagehide) and releases what it drew;
 *   - when the browser blocks the popup, says so through setStatus and goes on.
 * The button is hidden while the study has no documents. N is the number of rows the window lists.
 *
 *   listDocuments(entry) -> [{ key, kind: "pdf" | "sc", title, studyInstanceUID, seriesInstanceUID, sopInstanceUID }]
 *   samePatient(metadataA, metadataB) -> boolean
 *   windowTitle(metadata) -> "Documents - PATIENT - study description, date"
 *   windowName(studyUid) -> a window name (one window per study, re-used by a second click)
 *   create({ win, grid, studyStore, source, button, setStatus }) -> { update, open, close, isOpen, count, list }
 *       grid: { activeController: { studyEntry } | null, currentStudyUid, onStudyContext } (the ViewportGrid); the controller
 *       sets grid.onStudyContext, which the grid calls whenever the study of a pane or the opened study changes
 *   init({ grid, studyStore, source, setStatus }) -> the controller of this page: builds the button in the patient bar
 *   close()  closes this page's window, if any
 *
 * Global `DVDocumentsWindow` (classic script; module.exports in node).
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVDocumentsWindow = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  const SC_CLASS_PREFIX = "1.2.840.10008.5.1.4.1.1.7";
  const BLOCKED = "The documents window was blocked by the browser. Allow pop-ups for this page and try again.";

  const text = (v) => String(v == null ? "" : v).trim();

  function isScImage(inst) {
    if (!inst || inst.kind !== "image") return false;
    if (text(inst.modality).toUpperCase() === "SC") return true;
    const cls = text(inst.sopClassUID);
    return cls === SC_CLASS_PREFIX || cls.startsWith(`${SC_CLASS_PREFIX}.`);
  }

  // The study's documents in series order: what the window lists and the button counts.
  function listDocuments(entry) {
    const out = [];
    if (!entry || !entry.metadata) return out;
    const raw = new Map();
    for (const series of entry.metadata.series || []) {
      for (const inst of series.instances || []) if (inst && inst.SOPInstanceUID) raw.set(inst.SOPInstanceUID, { series, inst });
    }
    const seen = new Set();
    for (const part of entry.seriesList || []) {
      for (const inst of part.instances || []) {
        const kind = inst.kind === "pdf" ? "pdf" : isScImage(inst) ? "sc" : null;
        if (!kind || !inst.sopInstanceUID || seen.has(inst.sopInstanceUID)) continue;
        seen.add(inst.sopInstanceUID);
        const found = raw.get(inst.sopInstanceUID) || {};
        const title = text(found.inst && found.inst.DocumentTitle) || text(part.seriesDescription) || (kind === "pdf" ? "PDF" : "Image");
        out.push({
          key: inst.sopInstanceUID,
          kind,
          title,
          studyInstanceUID: inst.studyInstanceUID || entry.studyInstanceUID,
          seriesInstanceUID: inst.seriesInstanceUID,
          sopInstanceUID: inst.sopInstanceUID,
        });
      }
    }
    return out;
  }

  function samePatient(a, b) {
    if (!a || !b) return false;
    const id = (m) => text(m.PatientID);
    if (id(a) !== id(b) || text(a.PatientBirthDate) !== text(b.PatientBirthDate)) return false;
    return id(a) !== "" || text(a.PatientName) === text(b.PatientName);
  }

  function windowTitle(metadata) {
    const m = metadata || {};
    const date = root && root.DVDateFormat ? root.DVDateFormat.format(m.StudyDate) : text(m.StudyDate);
    const study = [text(m.StudyDescription), date].filter(Boolean).join(", ");
    return ["Documents", text(m.PatientName).replace(/\^/g, " ").trim(), study].filter(Boolean).join(" - ");
  }

  function windowName(studyUid) {
    return `dv-documents-${text(studyUid).replace(/[^A-Za-z0-9]/g, "-")}`;
  }

  // ---- the controller -------------------------------------------------------------------------------------------

  const STYLE = [
    "body { margin: 0; font: 14px/1.4 sans-serif; background: #fff; color: #222; }",
    "header { padding: 10px 16px; border-bottom: 1px solid #ccc; position: sticky; top: 0; background: #f4f4f4; z-index: 1; }",
    "header h1 { font-size: 16px; margin: 0; }",
    "header p { margin: 2px 0 0; color: #555; }",
    "nav { padding: 6px 16px; border-bottom: 1px solid #ddd; }",
    "nav a { margin-right: 14px; }",
    "section { padding: 10px 16px; border-bottom: 1px solid #ddd; }",
    "section h2 { font-size: 15px; margin: 0 0 8px; }",
    ".doc-pdf { max-height: 85vh; overflow: auto; background: #eee; }",
    ".doc-pdf-failed, .doc-failed { color: #a00; padding: 8px; }",
    "img { max-width: 100%; height: auto; display: block; }",
  ].join("\n");

  function create({ win, grid, studyStore, source, button, setStatus }) {
    let popup = null;
    let shown = null; // { studyUid, current, key } what the open window shows
    let token = 0;
    let cleanups = [];
    let last = [];

    const say = (m) => (typeof setStatus === "function" ? setStatus(m) : undefined);

    function effectiveEntry() {
      const c = grid.activeController;
      const entry = c && c.studyEntry && c.studyEntry.metadata ? c.studyEntry : null;
      return entry || (grid.currentStudyUid ? studyStore.getEntry(grid.currentStudyUid) : null) || null;
    }

    function currentEntry() {
      return grid.currentStudyUid ? studyStore.getEntry(grid.currentStudyUid) : null;
    }

    function compute() {
      const entry = effectiveEntry();
      const current = currentEntry();
      if (!entry || !entry.metadata || !current || !current.metadata) return { entry: null, list: [] };
      if (!samePatient(entry.metadata, current.metadata)) return { entry: null, list: [] };
      return { entry, list: listDocuments(entry) };
    }

    function release() {
      token += 1;
      const run = cleanups;
      cleanups = [];
      run.forEach((fn) => {
        try {
          fn();
        } catch (error) {
          /* a window that is already gone */
        }
      });
    }

    function isOpen() {
      if (popup && popup.closed) {
        release();
        popup = null;
        shown = null;
      }
      return !!popup;
    }

    function close() {
      const p = popup;
      popup = null;
      shown = null;
      release();
      if (p && !p.closed) {
        try {
          p.close();
        } catch (error) {
          /* already gone */
        }
      }
    }

    function paintButton(list) {
      if (!button) return;
      button.hidden = list.length === 0;
      if (button.style) button.style.display = list.length === 0 ? "none" : ""; // .btn's display wins over [hidden]
      button.textContent = `Documents (${list.length})`;
    }

    function el(doc, tag, props, children) {
      const node = doc.createElement(tag);
      if (props) for (const k of Object.keys(props)) {
        if (k === "text") node.textContent = props[k];
        else node.setAttribute(k, props[k]);
      }
      (children || []).forEach((c) => node.appendChild(c));
      return node;
    }

    async function fillPdf(doc, box, item, my) {
      let view = null;
      try {
        const response = await source.wsRequest("studies.pdf", {
          studyInstanceUID: item.studyInstanceUID, seriesInstanceUID: item.seriesInstanceUID, sopInstanceUID: item.sopInstanceUID,
        });
        if (my !== token) return;
        const bytes = response && response.dataBytes;
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error("no data");
        view = new root.DVPdfDocument.PdfView({ container: box, doc, win: popup });
        cleanups.push(() => view.close());
        await view.open(bytes);
      } catch (error) {
        if (my !== token) return;
        box.setAttribute("class", "doc-pdf doc-pdf-failed");
        box.textContent = `This PDF can't be shown${error && error.message ? `: ${error.message}` : "."}`;
      }
    }

    async function fillImage(doc, box, item, my) {
      try {
        const response = await source.wsRequest("studies.render", {
          studyInstanceUID: item.studyInstanceUID, seriesInstanceUID: item.seriesInstanceUID, sopInstanceUID: item.sopInstanceUID,
          frameIndex: 0, viewportWidth: 1600, viewportHeight: 1600, format: "jpeg",
        });
        if (my !== token) return;
        const bytes = response && response.dataBytes;
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error("no data");
        const url = root.URL.createObjectURL(new root.Blob([bytes], { type: response.mimeType || "image/jpeg" }));
        cleanups.push(() => root.URL.revokeObjectURL(url));
        box.appendChild(el(doc, "img", { src: url, alt: item.title }));
      } catch (error) {
        if (my !== token) return;
        box.setAttribute("class", "doc-failed");
        box.textContent = `This image can't be shown${error && error.message ? `: ${error.message}` : "."}`;
      }
    }

    // Draws the list into the open window (all of it again: it is a handful of objects).
    function render(entry, list) {
      release();
      const my = token;
      const doc = popup.document;
      const md = entry.metadata;
      const title = windowTitle(md);
      doc.title = title;
      if (doc.head) {
        doc.head.textContent = "";
        doc.head.appendChild(el(doc, "meta", { charset: "utf-8" }));
        doc.head.appendChild(el(doc, "title", { text: title }));
        doc.head.appendChild(el(doc, "style", { text: STYLE }));
      }
      const body = doc.body;
      body.textContent = "";
      const patient = [text(md.PatientName).replace(/\^/g, " ").trim(), text(md.PatientID)].filter(Boolean).join(", ");
      const study = [text(md.StudyDescription), root.DVDateFormat ? root.DVDateFormat.format(md.StudyDate) : text(md.StudyDate)].filter(Boolean).join(", ");
      body.appendChild(el(doc, "header", null, [
        el(doc, "h1", { text: patient || "Patient" }),
        el(doc, "p", { text: study || "Study" }),
      ]));
      const nav = el(doc, "nav", { "aria-label": "Documents" });
      list.forEach((item, i) => nav.appendChild(el(doc, "a", { href: `#doc-${i}`, text: `${i + 1}. ${item.title}` })));
      body.appendChild(nav);
      list.forEach((item, i) => {
        const box = item.kind === "pdf" ? el(doc, "div", { class: "doc-pdf" }) : el(doc, "div", { class: "doc-image" });
        body.appendChild(el(doc, "section", { id: `doc-${i}`, "data-kind": item.kind }, [
          el(doc, "h2", { text: `${i + 1}. ${item.title}` }),
          box,
        ]));
        (item.kind === "pdf" ? fillPdf : fillImage)(doc, box, item, my);
      });
      shown = { studyUid: entry.studyInstanceUID, current: grid.currentStudyUid, key: list.map((d) => d.key).join("|") };
    }

    function open() {
      if (isOpen()) {
        try {
          popup.focus();
        } catch (error) {
          /* no focus */
        }
        return true;
      }
      const { entry, list } = compute();
      if (!entry || list.length === 0) return false;
      let p = null;
      try {
        p = win.open("", windowName(entry.studyInstanceUID), "popup=yes,width=900,height=800");
      } catch (error) {
        p = null;
      }
      if (!p) {
        say(BLOCKED);
        return false;
      }
      popup = p;
      if (typeof p.addEventListener === "function") {
        p.addEventListener("pagehide", () => {
          if (popup === p) {
            popup = null;
            shown = null;
            release();
          }
        });
      }
      render(entry, list);
      return true;
    }

    // Called whenever the study of a pane or the opened study may have changed.
    function update() {
      const { entry, list } = compute();
      last = list;
      paintButton(list);
      if (!isOpen()) return;
      const sameStudy = entry && shown && entry.studyInstanceUID === shown.studyUid && grid.currentStudyUid === shown.current;
      if (!sameStudy || list.length === 0) {
        close();
        return;
      }
      if (list.map((d) => d.key).join("|") !== shown.key) render(entry, list);
    }

    if (button && typeof button.addEventListener === "function") button.addEventListener("click", () => open());
    grid.onStudyContext = update;

    return { update, open, close, isOpen, count: () => last.length, list: () => last.slice() };
  }

  let page = null;

  function init({ grid, studyStore, source, setStatus }) {
    if (page) page.close();
    const doc = root.document;
    const bar = doc.getElementById("patient-info-bar");
    let button = doc.getElementById("btn-documents");
    if (!button) {
      button = doc.createElement("button");
      button.type = "button";
      button.id = "btn-documents";
      button.className = "btn btn-default btn-sm";
      button.hidden = true;
      button.title = "The PDFs and scanned images of this study, in a window of their own";
      button.textContent = "Documents (0)";
      const toolbar = bar && bar.querySelector(".patient-info-toolbar");
      if (bar) bar.insertBefore(button, toolbar || null);
    }
    page = create({ win: root, grid, studyStore, source, button, setStatus });
    root.addEventListener("pagehide", () => page && page.close());
    page.update();
    return page;
  }

  function closePage() {
    if (page) page.close();
  }

  return { listDocuments, samePatient, windowTitle, windowName, create, init, close: closePage };
});
