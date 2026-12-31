/**
 * DVDocumentsWindow - the "Documents (N)" button of the patient bar and the window it opens: the encapsulated PDFs and
 * scanned documents of the study the active pane shows, listed with their titles and drawn one after the other.
 *
 * The window is an empty same-origin popup (window.open("", name)) that this page fills and drives: it has no page of its
 * own, so a viewer of local files has it as well. It
 *   - follows the active pane's study: another study in the active pane, another opened study, or a patient other than
 *     the opened study's closes it, in the same turn as the change, before the new study's first image is drawn;
 *   - lists nothing of another study than the opened one that a pane couldn't show beside it either (hanging-protocol.js
 *     studyRefusal: the same PatientID and PatientBirthDate, and no other issuer, or what the source says), and names the
 *     patient of the study whose documents it shows;
 *   - says what isn't there of a study that is still coming in (a source with studyState): the study's state under the
 *     patient, and in an object's place why it isn't shown. It draws again when that changes;
 *   - closes with the viewer (DVDocumentsWindow.close(), the page's pagehide) and releases what it drew;
 *   - when the browser blocks the popup, says so through setStatus and goes on.
 * The button is hidden while the study has no documents. N is their number.
 *
 * A Secondary Capture is a document when something says so: the host (a title or an order), its Conversion Type SD, its
 * Modality DOC, or a name such as "Dose Report". Any other is a picture that somebody saved (3D, a reformat): it is not
 * counted, and is listed after the documents only while the window's "Show captured images" is on. One that holds a
 * structured report (series-parts.js isReportInCapture) is a document, and its text is shown.
 *
 *   listDocuments(entry) -> [{ key, kind: "pdf" | "sc" | "sr", title, studyInstanceUID, seriesInstanceUID, sopInstanceUID, frames, isSlice?, isCapture? }]
 *   windowTitle(metadata) -> "Documents - PATIENT - study description, date"
 *   windowName(studyUid) -> a window name (one window per study, re-used by a second click)
 *   create({ win, grid, studyStore, source, button, setStatus, events }) -> { update, open, close, destroy, isOpen, count, list }
 *       grid: { activeController: { studyEntry } | null, currentStudyUid, onStudyContext } (the ViewportGrid); the controller
 *       sets grid.onStudyContext, which the grid calls whenever the study of a pane or the opened study changes. `events`
 *       (the page's document): its "dv:study-metadata-changed" (a saved object joined a study) updates the count and an open
 *       window with no selection change. destroy() undoes all of it: the window, the click handler, the grid hook, the listener.
 *   init({ grid, studyStore, source, setStatus }) -> the controller of this page: builds the button in the patient bar
 *   close()    closes this page's window, if any
 *   destroy()  undoes init(): window, button, listeners and the grid's hook (the viewer's teardown calls it)
 *
 * Global `DVDocumentsWindow` (classic script; module.exports in node).
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DVDocumentsWindow = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
  // The element of this viewer's own markup (a host page may hold others of the same id); the popup's elements are
  // made with the popup's own document, never found by id.
  const byId = (id, doc) => (DV.byId ? DV.byId(id, doc) : doc.getElementById(id));

  const SC_CLASS_PREFIX = "1.2.840.10008.5.1.4.1.1.7";

  const text = (v) => String(v == null ? "" : v).trim();

  function isScClass(inst) {
    const cls = text(inst.sopClassUID);
    return cls === SC_CLASS_PREFIX || cls.startsWith(`${SC_CLASS_PREFIX}.`);
  }

  function kindOf(inst) {
    if (inst.kind === "pdf") return "pdf";
    if (inst.kind === "sr") return isScClass(inst) ? "sr" : null; // the other reports are in the list beside the images
    return inst.kind === "image" && (isScClass(inst) || text(inst.modality).toUpperCase() === "SC") ? "sc" : null;
  }

  // Names of documents, in the viewer's languages: phrases of whole words, "_" and "-" as spaces. A word such as "report",
  // "form" or "dose" alone is no sign: pictures of a report and low dose scans have it too.
  const DOCUMENT_NAME = new RegExp(`(?<!\\p{L})(${[
    "(dose|radiology|medical|clinical|diagnostic|laboratory|pathology) report", "dose (info|information|summary|sheet|record)",
    "(patient|exam|scan) protocol", "scanned (documents?|forms?|pages?|papers?|reports?|letters?)", "(patient|clinical|medical) history",
    "(order|request|consent|history|screening|registration|patient) forms?", "consent", "requisition", "referral", "questionnaire", "worksheet",
    "informe (de dosis|m[ée]dico|radiol[óo]gico)", "protocolo del paciente", "documentos? escaneados?", "historia cl[íi]nica", "consentimiento", "cuestionario",
    "relat[óo]rio (de dose|m[ée]dico|radiol[óo]gico)", "laudo", "protocolo do paciente", "documentos? digitalizados?", "hist[óo]ria cl[íi]nica", "consentimento", "question[áa]rio",
    "rapport (de dose|m[ée]dical|radiologique)", "compte rendu", "protocole du patient", "documents? num[ée]ris[ée]s?", "consentement",
  ].join("|").replace(/ /g, "[\\s_-]+")})(?!\\p{L})`, "iu");

  // What Image Type calls a rendering or a reformat: such a picture is no document for a word in its series' name.
  const RENDERED = /(^|[^A-Z])(VRT|VOLR|SSD|M(IN)?IP|MPR|3D|VOLUME|PROJECTION)([^A-Z]|$)/i;

  // Whether a Secondary Capture says that it is a document. Many say nothing, or "workstation" for a scanned page too.
  function saysDocument(inst, names) {
    const conversion = text([].concat(inst.conversionType)[0]).toUpperCase();
    return conversion === "SD" || text(inst.modality).toUpperCase() === "DOC"
      || (!RENDERED.test([].concat(inst.imageType || []).join("\\")) && names.some((name) => DOCUMENT_NAME.test(name.normalize("NFC"))));
  }

  // A slice of a stack that a workstation saved as Secondary Capture (a color map, a reformat): it has a place in the patient.
  // Of an object of many frames one position says nothing of the others, so it stays a document.
  const has = (value) => value != null && text(value) !== "";
  const isSlice = (inst) => !!inst && !(Number(inst.NumberOfFrames) > 1) && has(inst.ImagePositionPatient) && has(inst.ImageOrientationPatient);

  // The study's documents and captured images in series order. `isSlice`, `isCapture`: one that is a document only where
  // the host says so (its title or order); a capture can be listed all the same, a slice can't.
  function listDocuments(entry) {
    const out = [];
    if (!entry || !entry.metadata) return out;
    const raw = new Map();
    for (const series of entry.metadata.series || []) {
      for (const inst of series.instances || []) {
        if (inst && inst.SOPInstanceUID) raw.set(inst.SOPInstanceUID, { series, inst });
      }
    }
    const seen = new Set();
    for (const part of entry.seriesList || []) {
      for (const inst of part.instances || []) {
        const kind = kindOf(inst);
        if (!kind || !inst.sopInstanceUID || seen.has(inst.sopInstanceUID)) continue;
        seen.add(inst.sopInstanceUID);
        const found = raw.get(inst.sopInstanceUID) || {};
        const ownTitle = text(found.inst && found.inst.DocumentTitle);
        const title = ownTitle || text(part.seriesDescription)
          || (kind === "pdf" ? "PDF" : t("Image"));
        out.push({
          key: inst.sopInstanceUID,
          kind,
          title,
          studyInstanceUID: inst.studyInstanceUID || entry.studyInstanceUID,
          seriesInstanceUID: inst.seriesInstanceUID,
          sopInstanceUID: inst.sopInstanceUID,
          ...(kind === "sc" && isSlice(found.inst) ? { isSlice: true } : {}),
          ...(kind === "sc" && !saysDocument(inst, [ownTitle, text(part.seriesDescription)]) ? { isCapture: true } : {}),
          frames: kind === "sc" ? Math.max(1, Math.floor(Number(inst.numberOfFrames) || 1)) : 1,
        });
      }
    }
    return out;
  }

  // hanging-protocol.js is loaded after this file.
  const rules = () => (typeof DV.studyRefusal === "function" ? DV : require("./hanging-protocol.js"));

  function windowTitle(metadata) {
    const m = metadata || {};
    const date = root && root.DVDateFormat ? root.DVDateFormat.format(m.StudyDate) : text(m.StudyDate);
    const study = [text(m.StudyDescription), date].filter(Boolean).join(", ");
    return [t("Documents"), text(m.PatientName).replace(/\^/g, " ").trim(), study].filter(Boolean).join(" - ");
  }

  function windowName(studyUid) {
    return `dv-documents-${text(studyUid).replace(/[^A-Za-z0-9]/g, "-")}`;
  }

  // ---- the controller -------------------------------------------------------------------------------------------

  const STYLE = [
    "body { margin: 0; font: 14px/1.4 sans-serif; background: #fff; color: #222; }",
    "header { padding: 10px 16px; border-bottom: 1px solid #ccc; position: sticky; top: 0; background: #f4f4f4;"
      + " z-index: 1; }",
    "header h1 { font-size: 16px; margin: 0; }",
    "header p { margin: 2px 0 0; color: #555; }",
    "nav { padding: 6px 16px; border-bottom: 1px solid #ddd; }",
    "nav a { margin-right: 14px; }",
    "section { padding: 10px 16px; border-bottom: 1px solid #ddd; }",
    "section h2 { font-size: 15px; margin: 0 0 8px; }",
    ".doc-pdf { max-height: 85vh; overflow: auto; background: #eee; padding: 8px; box-sizing: border-box; touch-action: pan-x pan-y; }",
    ".viewer-pdf-page { margin: 0 auto 8px; background: #fff; }",
    ".viewer-pdf-page canvas { display: block; width: 100%; height: 100%; }",
    ".doc-pdf-failed, .doc-failed { color: #a00; padding: 8px; }",
    "img { max-width: 100%; height: auto; display: block; }",
    "header .doc-patient-differs { color: #8a4b00; font-weight: 600; }",
    "header .doc-incomplete { color: #a00; font-weight: 600; white-space: pre-line; }",
    ".doc-frame { min-height: 160px; margin-bottom: 8px; }",
    "nav label { display: block; margin-top: 4px; }",
    ".sr-report-title { font-size: 16px; font-weight: 600; }",
    ".sr-report-meta { color: #555; margin-bottom: 8px; }",
    ".sr-node { padding: 2px 0 2px 12px; border-left: 1px solid #ddd; }",
    ".sr-node-title { font-weight: 600; margin-top: 6px; }",
    ".sr-node-label, .sr-node-empty, .sr-empty { color: #555; }",
    ".sr-node-value { white-space: pre-wrap; }",
  ].join("\n");

  function create({ win, grid, studyStore, source, button, setStatus, events }) {
    let popup = null;
    let shown = null; // { studyUid, current, key } what the open window shows
    let token = 0;
    let cleanups = [];
    let last = [];
    let isWithCaptures = false; // of the open window
    let popupOff = null; // removes the open window's own listener
    let destroyed = false; // after destroy() nothing here acts any more: no window, no read, no status

    const say = (m) => (!destroyed && typeof setStatus === "function" ? setStatus(m) : undefined);

    function effectiveEntry() {
      const c = grid.activeController;
      const entry = c && c.studyEntry && c.studyEntry.metadata ? c.studyEntry : null;
      return entry || (grid.currentStudyUid ? studyStore.getEntry(grid.currentStudyUid) : null) || null;
    }

    // A report's text, as a pane shows it.
    const reportHtml = (entry, item) => DV.vcRenderSrDocument(DV.findInstanceMetadataInStudy(entry.metadata, item.seriesInstanceUID, item.sopInstanceUID) || {});

    // The documents, each with its content's version where it has one (a report: its text, which a corrected header changes), and whose they are: both may change while the window
    // is open.
    const mark = (sop) => (root && root.DV && typeof root.DV.contentMark === "function" ? root.DV.contentMark("", "", sop) : "");
    const keyOf = (entry, list, captures) => {
      const m = entry.metadata || {};
      const here = rowsOf(list, captures).map((d) => `${d.key}${mark(d.key)}${d.title}${missing(d)}${d.kind === "sr" ? reportHtml(entry, d) : ""}`);
      return [...here, captures.length, isWithCaptures, incomplete(entry), windowTitle(m), text(m.PatientID), text(m.PatientBirthDate), ...detailsOf(entry).map((d) => d.text)].join("|");
    };

    const rowsOf = (list, captures) => (isWithCaptures ? [...list, ...captures] : list);

    // What of the patient isn't as in the open study, a line each.
    const detailsOf = (entry) => rules().detailLines(rules().otherDetails(source, currentEntry(), entry));

    // Only a source whose studies change while they are open says these; "" from any other.
    const stateOf = (item) => (typeof source.instanceState === "function"
      ? source.instanceState(item.studyInstanceUID, item.sopInstanceUID) : null);
    function missing(item) {
      const state = stateOf(item);
      if (!state || state.state === "complete") return "";
      return DV.missingText(item.kind !== "sc" ? t("This document") : t("This image"), state);
    }
    function incomplete(entry) {
      const state = typeof source.studyState === "function" ? source.studyState(entry.studyInstanceUID) : undefined;
      const said = state === undefined ? null : DV.arrivalText("Study", state);
      return said ? [said.text, said.title].join(". ") : "";
    }

    function currentEntry() {
      return grid.currentStudyUid ? studyStore.getEntry(grid.currentStudyUid) : null;
    }

    // -> { entry, list: the documents, captures: the captured images }.
    function compute() {
      const entry = effectiveEntry();
      const current = currentEntry();
      if (!entry || !entry.metadata || !current || !current.metadata) return { entry: null, list: [], captures: [] };
      if (rules().studyRefusal(source, current, entry)) return { entry: null, list: [], captures: [] };
      // The host's own titles, and its order: those that have one first (the sort keeps the study's order of equal ones).
      const list = [];
      const captures = [];
      for (const item of listDocuments(entry)) {
        const { state, title, order = Infinity } = stateOf(item) || {};
        const isNamed = !!title || order !== Infinity;
        if (state === "removed" || (item.isSlice && !isNamed)) continue;
        if (item.isCapture && !isNamed) captures.push(item);
        else list.push({ item: title ? { ...item, title } : item, order });
      }
      list.sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
      return { entry, list: list.map(({ item }) => item), captures };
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
        if (popupOff) popupOff();
        popupOff = null;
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
      if (popupOff) popupOff();
      popupOff = null;
      release();
      if (p && !p.closed) {
        // The browser closes it a moment later: it is empty from now on.
        try {
          p.document.title = "";
          p.document.body.textContent = "";
        } catch (error) {
          /* another page is in it */
        }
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
      button.textContent = t("Documents ({count})", { count: list.length });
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
          studyInstanceUID: item.studyInstanceUID,
          seriesInstanceUID: item.seriesInstanceUID,
          sopInstanceUID: item.sopInstanceUID,
        });
        if (my !== token) return;
        const bytes = response && response.dataBytes;
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error(t("no data"));
        view = new root.DVPdfDocument.PdfView({ container: box, doc, win: popup });
        cleanups.push(() => view.close());
        await view.open(bytes);
      } catch (error) {
        if (my !== token) return;
        box.setAttribute("class", "doc-pdf doc-pdf-failed");
        box.textContent = error && error.message ? t("This PDF can't be shown: {reason}", { reason: error.message }) : t("This PDF can't be shown.");
      }
    }

    async function fillFrame(doc, box, item, frameIndex, my) {
      try {
        const response = await source.wsRequest("studies.render", {
          studyInstanceUID: item.studyInstanceUID,
          seriesInstanceUID: item.seriesInstanceUID,
          sopInstanceUID: item.sopInstanceUID,
          frameIndex, viewportWidth: 1600, viewportHeight: 1600, format: "jpeg",
        });
        if (my !== token) return;
        const bytes = response && response.dataBytes;
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error(t("no data"));
        const url = root.URL.createObjectURL(new root.Blob([bytes], { type: response.mimeType || "image/jpeg" }));
        cleanups.push(() => root.URL.revokeObjectURL(url));
        const alt = item.frames > 1 ? t("{title}, frame {frame}", { title: item.title, frame: frameIndex + 1 }) : item.title;
        box.appendChild(el(doc, "img", { src: url, alt }));
      } catch (error) {
        if (my !== token) return;
        box.setAttribute("class", "doc-frame doc-failed");
        box.textContent = error && error.message ? t("This image can't be shown: {reason}", { reason: error.message }) : t("This image can't be shown.");
      }
    }

    // Every frame of the object, one under the other; a frame is read when it comes near the visible part.
    function fillImage(doc, box, item, my) {
      const Observer = popup && popup.IntersectionObserver;
      const boxes = [];
      const index = new Map();
      for (let f = 0; f < item.frames; f += 1) {
        const frame = el(doc, "div", { class: "doc-frame", "data-frame": String(f) });
        box.appendChild(frame);
        boxes.push(frame);
        index.set(frame, f);
      }
      if (!Observer) {
        boxes.forEach((frame, f) => fillFrame(doc, frame, item, f, my));
        return;
      }
      const observer = new Observer((changes) => {
        for (const change of changes) {
          if (!change.isIntersecting || my !== token) continue;
          observer.unobserve(change.target);
          fillFrame(doc, change.target, item, index.get(change.target), my);
        }
      }, { rootMargin: "150% 0px" });
      cleanups.push(() => observer.disconnect());
      boxes.forEach((frame) => observer.observe(frame));
    }

    // The window's styles as a constructed stylesheet of the popup's own: no <style> element, so a host page whose
    // policy forbids inline styles (the popup inherits it) still gets a styled window.
    function applyStyle(doc) {
      const Sheet = popup && popup.CSSStyleSheet;
      if (!Sheet || !("adoptedStyleSheets" in doc)) return;
      const sheet = new Sheet();
      sheet.replaceSync(STYLE);
      doc.adoptedStyleSheets = [sheet];
    }

    // Its links to images would lead nowhere here.
    function fillReport(box, entry, item) {
      box.innerHTML = reportHtml(entry, item);
      box.querySelectorAll("a").forEach((link) => link.replaceWith(link.textContent));
    }

    // Draws the list into the open window (all of it again: it is a handful of objects).
    function render(entry, documents, captures) {
      const list = rowsOf(documents, captures);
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
      }
      applyStyle(doc);
      const body = doc.body;
      body.textContent = "";
      const day = (value) => (root.DVDateFormat ? root.DVDateFormat.format(value) : text(value));
      const born = text(md.PatientBirthDate) && t("born {date}", { date: day(md.PatientBirthDate) });
      const patient = [text(md.PatientName).replace(/\^/g, " ").trim(), text(md.PatientID), born].filter(Boolean).join(", ");
      const study = [text(md.StudyDescription), day(md.StudyDate)].filter(Boolean).join(", ");
      const waits = incomplete(entry);
      body.appendChild(el(doc, "header", null, [
        el(doc, "h1", { text: patient || t("Patient") }),
        ...detailsOf(entry).map((line) => el(doc, "p", { class: `doc-patient-${line.kind}`, text: line.text })),
        el(doc, "p", { text: study || t("Study") }),
        ...(waits ? [el(doc, "p", { class: "doc-incomplete", role: "status", text: waits })] : []),
      ]));
      const nav = el(doc, "nav", { "aria-label": t("Documents") });
      list.forEach((item, i) => nav.appendChild(el(doc, "a", { href: `#doc-${i}`, text: `${i + 1}. ${item.title}` })));
      if (captures.length) {
        const box = el(doc, "input", { type: "checkbox", id: "doc-captures" });
        box.checked = isWithCaptures;
        box.addEventListener("change", () => {
          isWithCaptures = box.checked;
          const now = compute();
          if (!now.entry || !isOpen()) return;
          render(now.entry, now.list, now.captures);
          popup.document.getElementById("doc-captures")?.focus();
        });
        nav.appendChild(el(doc, "label", null, [box, el(doc, "span", { text: ` ${t("Show captured images ({count})", { count: captures.length })}` })]));
      }
      body.appendChild(nav);
      list.forEach((item, i) => {
        const box = el(doc, "div", { class: { pdf: "doc-pdf", sc: "doc-image", sr: "doc-report" }[item.kind] });
        body.appendChild(el(doc, "section", { id: `doc-${i}`, "data-kind": item.kind }, [
          el(doc, "h2", { text: `${i + 1}. ${item.title}` }),
          box,
        ]));
        const why = missing(item);
        if (why) box.appendChild(el(doc, "p", { class: "doc-failed", text: why }));
        else if (item.kind === "sr") fillReport(box, entry, item);
        else (item.kind === "pdf" ? fillPdf : fillImage)(doc, box, item, my);
      });
      shown = { studyUid: entry.studyInstanceUID, current: grid.currentStudyUid, key: keyOf(entry, documents, captures) };
    }

    function open() {
      if (destroyed) return false;
      if (isOpen()) {
        try {
          popup.focus();
        } catch (error) {
          /* no focus */
        }
        return true;
      }
      const { entry, list, captures } = compute();
      if (!entry || list.length === 0) return false;
      let p = null;
      // The button's copy on another screen was clicked (toolbar-mirror.js): that window may open one, this may not.
      const from = (root.DV && root.DV.clickedWindow) || win;
      try {
        p = from.open("", windowName(entry.studyInstanceUID), "popup=yes,width=900,height=800");
      } catch (error) {
        p = null;
      }
      if (!p) {
        say(t("The documents window was blocked by the browser. Allow pop-ups for this page and try again."));
        return false;
      }
      popup = p;
      isWithCaptures = false;
      if (typeof p.addEventListener === "function") {
        const onHide = () => {
          if (popup === p) {
            popup = null;
            shown = null;
            popupOff = null;
            release();
          }
        };
        // The reader going from it to a window of the viewer's is a move among the viewer's windows (a linked set
        // brings nothing up for it: SurfaceManager listens to this on the page's document).
        const onBlur = () => {
          if (events && typeof events.dispatchEvent === "function" && typeof CustomEvent === "function") events.dispatchEvent(new CustomEvent("dv:own-window-blur"));
        };
        p.addEventListener("pagehide", onHide);
        p.addEventListener("blur", onBlur);
        popupOff = () => {
          if (typeof p.removeEventListener === "function") {
            p.removeEventListener("pagehide", onHide);
            p.removeEventListener("blur", onBlur);
          }
        };
      }
      render(entry, list, captures);
      return true;
    }

    // Called whenever the study of a pane or the opened study may have changed.
    function update() {
      if (destroyed) return;
      const { entry, list, captures } = compute();
      last = list;
      paintButton(list);
      if (!isOpen()) return;
      const sameStudy = entry && shown && entry.studyInstanceUID === shown.studyUid
        && grid.currentStudyUid === shown.current;
      if (!sameStudy || list.length === 0) {
        close();
        return;
      }
      if (keyOf(entry, list, captures) !== shown.key) render(entry, list, captures);
    }

    const onClick = () => open();
    const onMetadata = () => update();
    if (button && typeof button.addEventListener === "function") button.addEventListener("click", onClick);
    const METADATA = "dv:study-metadata-changed";
    if (events && typeof events.addEventListener === "function") events.addEventListener(METADATA, onMetadata);
    const previousHook = grid.onStudyContext || null;
    grid.onStudyContext = update;

    function destroy() {
      destroyed = true;
      close();
      if (button && typeof button.removeEventListener === "function") button.removeEventListener("click", onClick);
      if (events && typeof events.removeEventListener === "function") events.removeEventListener(METADATA, onMetadata);
      if (grid.onStudyContext === update) grid.onStudyContext = previousHook;
    }

    function refresh() {
      const config = root.DV && root.DV.viewerConfig;
      if (isOpen() && config && config.panelOff("documents")) {
        close();
        say(t("The documents window was closed: documents were switched off"));
      } else if (isOpen()) {
        const { entry, list, captures } = compute();
        if (entry && list.length) render(entry, list, captures);
      }
    }

    return { update, refresh, open, close, destroy, isOpen, count: () => last.length, list: () => last.slice() };
  }

  let page = null;
  let pageUndo = null;
  if (DV.studyViews) {
    const follow = () => page && page.update();
    DV.studyViews.register({
      name: "the documents window", shows: ["#btn-documents", "popup of documents-window.js"], replaced: follow, reread: follow,
    });
  }

  function destroyPage() {
    if (pageUndo) pageUndo();
    pageUndo = null;
    page = null;
  }

  function init({ grid, studyStore, source, setStatus }) {
    destroyPage();
    const doc = root.document;
    const bar = byId("patient-info-bar", doc);
    let button = byId("btn-documents", doc);
    let built = false;
    if (!button) {
      built = true;
      button = doc.createElement("button");
      button.type = "button";
      button.id = "btn-documents";
      button.className = "btn btn-default btn-sm";
      button.hidden = true;
      button.title = t("The PDFs and scanned images of this study, in a window of their own");
      button.textContent = t("Documents ({count})", { count: 0 });
      const toolbar = bar && bar.querySelector(".patient-info-toolbar");
      if (bar) bar.insertBefore(button, toolbar || null);
      if (root.DV && root.DV.viewerConfig) root.DV.viewerConfig.paint(); // the host's config may hide it
    }
    const mine = create({ win: root, grid, studyStore, source, button, setStatus, events: doc });
    const onHide = () => mine.close();
    root.addEventListener("pagehide", onHide);
    pageUndo = () => {
      mine.destroy();
      root.removeEventListener("pagehide", onHide);
      if (built && button.parentNode) button.parentNode.removeChild(button);
    };
    page = mine;
    mine.update();
    return mine;
  }

  function closePage() {
    if (page) page.close();
  }

  // The date format changed: the open window says its dates in it.
  function refresh() {
    if (page) page.refresh();
  }

  return { refresh, listDocuments, windowTitle, windowName, create, init, close: closePage, destroy: destroyPage };
});
