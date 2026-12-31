/**
 * Key images: radiologists and technologists mark images (or
 * single frames of a multi-frame image) of the study; every change hands the list to the save hook,
 * DVHooks.onKeyImagesChanged(list) (src/viewer/hooks.js; a no-op until a host or a later phase wires a sink), which may store
 * them in the study as a DICOM Key Object Selection (KOS).
 *
 *   - Mark: the star on the pane's HUD (top right, on an image; gold when it is marked, filled in white when it is only in a key image
 *     note of the study: what the icon at the top left says, study-objects.js), the K key (active pane, current image/frame), or
 *     right-click a series thumbnail -> "Add to key images" (that series' first image). Marking again unmarks.
 *   - Key images section: #key-images-strip, in the group "Key images" of the open study's list (src/viewer/object-list.js),
 *     above the notes of others, has them as a 2-column grid; click a tile to show it (same view as when it was marked), x to
 *     remove it, the header's ... menu to clear them. A tile in the study carries a tick, one not stored yet a dot. A tile
 *     shows the pane's capture taken when it was marked; restored ones (reload, other workstation) show their series'
 *     thumbnail from the series panel until opened (then captured), else a placeholder. Removing a stored one takes it out
 *     of the study's newest note at the next save (a superseding KOS); the older KOS stays in the archive, hidden.
 *     Every redraw dispatches "dv:findings-changed" on document (the tab's count).
 *   - Note title: one title for the whole note, Of Interest unless the reader picks another CID 7010 title in the
 *     header's chip (shown while there is a key image). It autosaves with the working set; the next save writes a superseding KOS.
 *   - Needs the `study.key_images` permission (hasPerm); independent of built-in reporting.
 *
 * Global `KeyImages` (classic script, needs utils.js hasPerm and view-state.js DVViewState in the browser):
 *   KeyImages.init({config, studyUid, grid, studyStore}) -> boolean (false: no permission, nothing shown)
 *   KeyImages.toggleActive({ cell }?) -> boolean the K hotkey: (un)marks the active pane's image/frame (tile mode: tile
 *                                              `cell`, the one under the pointer, else the first tile)
 *   KeyImages.markState(controller, { cell }?) -> { shown, marked } | null   what toggleActive would (un)mark there
 *   KeyImages.list(studyUid?) -> ref[]           the marked ones, in the reference shape that a report keeps
 *   KeyImages.items / setItems(list) / addItems(list) / setStored({"sop:frame": kosSop})   for a save sink
 *   KeyImages.title / setTitle({value, scheme, meaning} | null)   for a save sink (null until it has answered: no dropdown)
 *   KeyImages.own() -> { studyUid, count, isHeld, name, notes, images } | null   what the list and the icons on the images say of them: notes are the
 *                                              KOS SOPs that this session knows them to be stored in; images as studyObjects has them
 *   KeyImages.on(cb) -> unsubscribe              cb("add" | "remove", ref)
 *   KeyImages.restore(metadata, user) -> boolean   the user's own newest stored KOS (fromMetadata) as the key images, the title and
 *                                                  the stored ticks; false (nothing changed) when the user has none
 *   KeyImages.setHeld({name, discard} | null)   the list is another user's held unsaved work (DVStudySave): a notice says
 *                                                  whose, with Discard held work (confirmed, then discard())
 * Pure helpers (node tests): createItemStore({onChange?}), refKey, slimRef, shortLabel, noteTitle, heldText, KOS_TITLES,
 * fromMetadata(metadata, user, {latestOwn?}) -> {items: ref[], title, kosSop} | null: the user's own newest KOS of the study (not a
 * tombstone, not superseded) as key image references, in the KOS's order, one per (instance, frame), only of instances the
 * study has; `title` is its document title. null: none, or no user.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DV.KeyImages = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DV = (globalThis.DV = globalThis.DV || {});
  const $ = DV.$;
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  const MAX_ITEMS = 200;

  // CID 7010 (a subset): the titles that a Key Object Selection can carry.
  const KOS_TITLES = Object.freeze([
    { value: "113000", meaning: "Of Interest" },
    { value: "113002", meaning: "For Referring Provider" },
    { value: "113003", meaning: "For Surgery" },
    { value: "113004", meaning: "For Teaching" },
    { value: "113005", meaning: "For Conference" },
    { value: "113006", meaning: "For Therapy" },
    { value: "113007", meaning: "For Patient" },
    { value: "113008", meaning: "For Peer Review" },
    { value: "113009", meaning: "For Research" },
    { value: "113010", meaning: "Quality Issue" },
    { value: "113013", meaning: "Best In Set" },
    { value: "113020", meaning: "For Report Attachment" },
  ]);

  // A title code -> the {value, scheme, meaning} the working set keeps, or null when it is not one of KOS_TITLES.
  function noteTitle(value) {
    const found = KOS_TITLES.find((x) => x.value === value);
    return found ? { value: found.value, scheme: "DCM", meaning: found.meaning } : null;
  }

  // A title as the reader sees it (the KOS keeps the code meaning in English).
  function titleText(title) {
    switch (title.value) {
      case "113000": return t("Of Interest");
      case "113002": return t("For Referring Provider");
      case "113003": return t("For Surgery");
      case "113004": return t("For Teaching");
      case "113005": return t("For Conference");
      case "113006": return t("For Therapy");
      case "113007": return t("For Patient");
      case "113008": return t("For Peer Review");
      case "113009": return t("For Research");
      case "113010": return t("Quality Issue");
      case "113013": return t("Best In Set");
      case "113020": return t("For Report Attachment");
      default: return title.meaning;
    }
  }

  // sop + frame (1-based, 0 = the whole single-frame image): one key image.
  function refKey(ref) {
    return ref && ref.sop ? `${ref.sop}:${Number.isInteger(ref.frame) ? ref.frame : 0}` : "";
  }

  const MAX_SLIDE_VIEW_CHARS = 512;

  // What is kept of a reference: what the KOS needs plus what re-opens it (the view) and labels it.
  function slimRef(ref) {
    const out = { id: ref.id, kind: ref.kind, study: ref.study, series: ref.series, sop: ref.sop };
    if (Number.isInteger(ref.frame)) out.frame = ref.frame;
    if (ref.sopClass) out.sopClass = ref.sopClass;
    if (ref.seriesNumber != null) out.seriesNumber = ref.seriesNumber;
    if (ref.instanceNumber != null) out.instanceNumber = ref.instanceNumber;
    if (ref.view) out.view = ref.view;
    // A slide's view (centre, zoom, level, plane, path): draft only, the KOS has no place for it; kept when small.
    if (ref.slideView && typeof ref.slideView === "object" && JSON.stringify(ref.slideView).length <= MAX_SLIDE_VIEW_CHARS) out.slideView = { ...ref.slideView };
    if (ref.label) out.label = ref.label;
    return out;
  }

  /** The marked images of the study, in marking order. Persisted by the working set, not here. */
  function createItemStore() {
    let items = [];
    return {
      items: () => items.slice(),
      count: () => items.length,
      has: (ref) => !!refKey(ref) && items.some((r) => refKey(r) === refKey(ref)),
      /** Adds `ref` (an image reference with sop + series), or removes it when already there. -> true when added. */
      toggle(ref) {
        const k = refKey(ref);
        if (!k || !ref.series) return false;
        const i = items.findIndex((r) => refKey(r) === k);
        if (i >= 0) {
          items.splice(i, 1);
          return false;
        }
        if (items.length >= MAX_ITEMS) throw new Error(`At most ${MAX_ITEMS} key images`);
        items.push(slimRef(ref));
        return true;
      },
      remove(k) {
        items = items.filter((r) => refKey(r) !== k);
      },
      clear() {
        items = [];
      },
      /** The list as the working set has it (a bad entry is dropped). Never cut to MAX_ITEMS: a merged or restored list
       *  over it is kept whole (overText says so, and a save is refused until it is at most MAX_ITEMS); only toggle()
       *  refuses to add past it. */
      set(list) {
        items = (Array.isArray(list) ? list : []).filter((r) => r && typeof r.sop === "string" && typeof r.series === "string").map(slimRef);
      },
    };
  }

  // "S3 #12 f7": series number, instance number, frame - the tile label without a picture.
  function shortLabel(ref) {
    const parts = [];
    if (ref.seriesNumber != null) parts.push(`S${ref.seriesNumber}`);
    if (ref.instanceNumber != null) parts.push(`#${ref.instanceNumber}`);
    if (Number.isInteger(ref.frame)) parts.push(`f${ref.frame}`);
    return parts.join(" ") || t("Image");
  }

  const asInt = (v) => {
    const n = Number(typeof v === "string" ? v.trim() : v);
    return Number.isInteger(n) ? n : null;
  };
  const text = (v) => {
    const x = Array.isArray(v) ? v[0] : v;
    return x === undefined || x === null || typeof x === "object" ? "" : String(x).trim();
  };
  // ReferencedFrameNumber as the metadata has it: a number, an array, or "2\\3".
  const frameNumbers = (raw) =>
    (Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : String(raw).split("\\"))
      .map(asInt)
      .filter((n) => n !== null && n >= 1);

  // The IMAGE items of a KOS's ContentSequence (nested ones too), the way the study store reads them: [{sop, frames}].
  function kosImageItems(nodes, out) {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node || typeof node !== "object") continue;
      if (node.ValueType === "IMAGE") {
        const ref = Array.isArray(node.ReferencedSOPSequence) ? node.ReferencedSOPSequence[0] : null;
        const sop = ref ? text(ref.ReferencedSOPInstanceUID) : "";
        if (sop) out.push({ sop, frames: frameNumbers(ref.ReferencedFrameNumber), sopClass: text(ref.ReferencedSOPClassUID) });
      }
      kosImageItems(node.ContentSequence, out);
    }
    return out;
  }

  function fromMetadata(metadata, user, { latestOwn } = {}) {
    const find = latestOwn || (globalThis.DVObjects && globalThis.DVObjects.latestOwn);
    if (!user || typeof find !== "function" || !metadata) return null;
    const own = find(metadata, user, "kos")[0];
    if (!own) return null;
    const known = new Map(); // sop -> {series, inst}
    for (const series of metadata.series || []) {
      for (const inst of series.instances || []) if (inst && inst.SOPInstanceUID && !known.has(inst.SOPInstanceUID)) known.set(inst.SOPInstanceUID, { series, inst });
    }
    const items = [];
    const seen = new Set();
    for (const { sop, frames, sopClass } of kosImageItems(own.instance.ContentSequence, [])) {
      const at = known.get(sop);
      if (!at) continue; // the instance is not in the study (any more)
      for (const frame of frames.length ? frames : [0]) {
        const ref = { id: `kos-${items.length + 1}`, kind: frame ? "frame" : "instance", series: at.series.SeriesInstanceUID, sop };
        const studyUid = text(metadata.StudyInstanceUID);
        if (studyUid) ref.study = studyUid;
        if (frame) ref.frame = frame;
        const cls = text(at.inst.SOPClassUID) || text(at.series.SOPClassUID) || sopClass;
        if (cls) ref.sopClass = cls;
        const sn = asInt(at.series.SeriesNumber);
        if (sn !== null) ref.seriesNumber = sn;
        const inum = asInt(at.inst.InstanceNumber);
        if (inum !== null) ref.instanceNumber = inum;
        if (seen.has(refKey(ref))) continue;
        seen.add(refKey(ref));
        items.push(ref);
      }
    }
    const concept = Array.isArray(own.instance.ConceptNameCodeSequence) ? own.instance.ConceptNameCodeSequence[0] : null;
    const value = concept ? text(concept.CodeValue) : "";
    const title = !value ? null : noteTitle(value) || { value, scheme: text(concept.CodingSchemeDesignator) || "DCM", meaning: text(concept.CodeMeaning) || value };
    return { items, title, kosSop: own.sop };
  }

  // The notice while the list is another user's held unsaved work.
  const heldText = (name) => t("{name}'s unsaved key images: held, not yours", { name });
  // The notice while the list is over MAX_ITEMS (a merge of two lists can be): nothing is dropped, a save is refused.
  const overText = (n) =>
    n > MAX_ITEMS
      ? t("{n} key images, more than {max}: remove {over} to save them (a save is refused until there are at most {max})", { n, max: MAX_ITEMS, over: n - MAX_ITEMS })
      : "";

  const api = { MAX_ITEMS, KOS_TITLES, refKey, slimRef, createItemStore, shortLabel, noteTitle, fromMetadata, heldText, overText };

  if (typeof window === "undefined" || typeof document === "undefined") return api;

  // ---------------------------------------------------------------- browser UI
  let ctx = null; // { studyUid, grid, studyStore, store, thumbs: Map<key, dataUrl>, stored: {key: kosSop}, title, listeners }

  const status = (text) => {
    if (typeof DV.setStatusText === "function") DV.setStatusText(text); // eslint-disable-line no-undef
  };
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // The Key images section of the sidebar's Findings tab (src/viewer/findings-panel.js), the HUD star and the menus.
  // The key-image reference for what pane `c` shows, or null (nothing, a document, an MPR plane, another study).
  // In tile mode, tile `cell`'s image (the first tile's when none is given, which is what the pane's star shows).
  function paneRef(c, cell = 0) {
    if (!ctx || !c || !c.studyEntry || c.studyEntry.studyInstanceUID !== ctx.studyUid) return null;
    if (typeof c.isImageSelectionActive !== "function" || !c.isImageSelectionActive()) return null;
    if (c.mprController && c.mprController.active) return null;
    const layout = ctx.grid.layout || "1x1";
    const ref = tileModeOn(c) ? c.getTileCellReference(cell >= 0 ? cell : 0, { layout }) : c.getActiveReference({ layout });
    return ref && ref.sop && ref.series ? ref : null;
  }

  const tileModeOn = (c) => !!(c && c.tileMode && c.tileMode.active && typeof c.getTileCellReference === "function");

  // Cheap form of paneRef for the star poll: {sop, frame?} of what the pane shows, without serialising its view.
  function paneKeyRef(c) {
    if (!ctx || !c || !c.studyEntry || c.studyEntry.studyInstanceUID !== ctx.studyUid) return null;
    if (typeof c.isImageSelectionActive !== "function" || !c.isImageSelectionActive()) return null;
    if (c.mprController && c.mprController.active) return null;
    const inst = c.getSelectedImageInstance();
    if (!inst || !inst.sopInstanceUID) return null;
    // A slide is the level it uses as its base (not always the series' own image), with no frame.
    if (c.slideViewport && c.slideViewport.active) {
      const base = typeof c.slideBaseInstance === "function" ? c.slideBaseInstance() : inst;
      return { sop: (base || inst).sopInstanceUID };
    }
    const frames = typeof c.getSelectedImageFrameCount === "function" ? c.getSelectedImageFrameCount() : 1;
    return frames > 1 ? { sop: inst.sopInstanceUID, frame: (c.selectedFrameIndex || 0) + 1 } : { sop: inst.sopInstanceUID };
  }

  function thumbFromPane(c, key) {
    if (typeof c.captureSnapshot !== "function") return;
    const mine = ctx;
    const watched = DV.watchPicture(c);
    Promise.resolve(c.captureSnapshot({ maxDim: 112 }))
      .then(async (shot) => {
        if (!shot || !shot.blob) return;
        const url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(shot.blob);
        });
        if ((await watched.outdated()) || ctx !== mine) return; // or closed meanwhile
        ctx.thumbs.set(key, url);
        renderStrip();
      })
      .catch(() => {})
      .finally(watched.end);
  }

  // The save hook (src/viewer/hooks.js): a no-op until a sink is wired.
  function keyImagesChanged() {
    if (typeof DVHooks !== "undefined" && typeof DVHooks.call === "function") DVHooks.call("onKeyImagesChanged", ctx ? ctx.store.items() : []); // eslint-disable-line no-undef
  }

  function notify(event, ref) {
    for (const cb of Array.from(ctx.listeners)) {
      try {
        cb(event, ref);
      } catch (err) {
        console.error(err);
      }
    }
    keyImagesChanged();
  }

  // While the list is another user's held work it is read-only: nothing changed here could be lost or credited to them.
  function heldRefuses() {
    if (!ctx || !ctx.held) return false;
    status(t("These key images are {name}'s held unsaved work and can't be changed; use Discard held work to drop them", { name: ctx.held.name }));
    return true;
  }

  function removeItems(keys) {
    if (heldRefuses()) return;
    const removed = ctx.store.items().filter((r) => keys.includes(refKey(r)));
    for (const k of keys) {
      ctx.store.remove(k);
      ctx.thumbs.delete(k);
    }
    renderStrip();
    refreshStars();
    for (const r of removed) notify("remove", r);
  }

  // thumbOf: a function giving the picture's URL, called only when the ref is added.
  function toggleRef(ref, { thumbFrom, thumbUrl, thumbOf } = {}) {
    if (heldRefuses()) return false;
    let added;
    try {
      added = ctx.store.toggle(ref);
    } catch (err) {
      status(ctx.store.count() >= MAX_ITEMS ? t("At most {n} key images", { n: MAX_ITEMS }) : err.message);
      return false;
    }
    const key = refKey(ref);
    if (added) {
      const url = thumbUrl || (thumbOf ? thumbOf() : null);
      if (url) ctx.thumbs.set(key, url);
      else if (thumbFrom) thumbFromPane(thumbFrom, key);
      status(t("Key image added ({n})", { n: ctx.store.count() }));
    } else {
      ctx.thumbs.delete(key);
      status(t("Key image removed ({n})", { n: ctx.store.count() }));
    }
    renderStrip();
    refreshStars();
    notify(added ? "add" : "remove", ref);
    return true;
  }

  // { cell }: in tile mode, the tile to mark (K under the pointer); else, and by default, the first tile. A tile's picture is
  // that tile as drawn, not the whole grid.
  function toggleController(c, { cell = 0 } = {}) {
    if (!ctx) return false;
    const ref = paneRef(c, cell);
    if (!ref) {
      status(c && c.mprController && c.mprController.active ? t("Key images mark an image, not an MPR plane") : t("No image of this study to mark in this pane"));
      return false;
    }
    if (tileModeOn(c)) return toggleRef(ref, { thumbOf: () => c.tileMode.cellThumbnail(cell >= 0 ? cell : 0) });
    return toggleRef(ref, { thumbFrom: c });
  }

  // { shown, marked } for what K (or the pane menu's key image item) would mark in pane `c`: tile `cell` in tile mode,
  // else the pane's image. null when key images are off.
  function markState(c, { cell = 0 } = {}) {
    if (!ctx) return null;
    const ref = paneRef(c, cell);
    return { shown: !!ref, marked: !!ref && ctx.store.has(ref) };
  }

  function toggleActive(options) {
    if (!ctx) return false;
    return toggleController(ctx.grid.activeController, options);
  }

  // Whether the host's config has key images (config.allow.keyImages); without it, what is marked already is kept.
  const offered = () => !DV.viewerConfig || DV.viewerConfig.allowed("keyImages");

  // The star on every pane's HUD (top right, above the reset button); filled when what the pane shows is marked.
  function refreshStars() {
    if (!ctx) return;
    DV.eachPane(ctx.grid.controllers, "the key image star", (c) => {
      if (!c.$root || !c.$root.length) return;
      let $star = c.$root.find(".hud-key");
      if (!$star.length) {
        const doc = c.$root[0].ownerDocument;
        $star = $('<button type="button" class="hud-key" aria-pressed="false"><span class="glyphicon glyphicon-star-empty"></span></button>');
        $star.on("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          toggleController(c);
        });
        // Not a pan/zoom/W-L drag start on the image.
        $star.on("mousedown pointerdown", (event) => event.stopPropagation());
        c.$root.find(".viewport-hud-top-right").prepend($star);
      }
      const ref = paneKeyRef(c);
      const marked = !!ref && ctx.store.has(ref);
      const names = !marked && ref && c.objectIcons ? c.objectIcons.namesOf("key-images") : []; // the notes that it is in
      const shown = !!ref && offered();
      const key = DV.viewerConfig ? DV.viewerConfig.keyFor("K") : "K";
      const hint = key ? ` (${key})` : "";
      const isNoted = names.length > 0;
      const state = `${shown}:${marked}${hint}:${names.join("\n")}`;
      if ($star[0].dataset.state !== state) {
        $star[0].dataset.state = state;
        $star.toggle(shown).toggleClass("is-key", marked).toggleClass("is-noted", isNoted).attr("aria-pressed", String(marked));
        $star.attr("title", [`${marked ? t("Remove from key images") : t("Add to key images")}${hint}`, ...names].join("\n"));
        $star.find(".glyphicon").toggleClass("glyphicon-star", marked || isNoted).toggleClass("glyphicon-star-empty", !marked && !isNoted);
      }
    });
  }

  // A picture for a key image: the pane's capture when it was marked here, else the series panel's thumbnail of its series
  // (after a reload or on another workstation; the capture replaces it once the image is opened), else none (a placeholder).
  function seriesThumbUrl(ref) {
    const entry = ctx.studyStore.getEntry(ctx.studyUid);
    const list = (entry && entry.seriesList) || [];
    let index = list.findIndex((s) => (s.instances || []).some((i) => i.sopInstanceUID === ref.sop));
    // Any instance of a slide (another level, OVERVIEW, LABEL) shows the slide's own thumbnail, never that instance.
    if (index < 0 && typeof DV.slideOwnsSop === "function") index = list.findIndex((s) => DV.slideOwnsSop(s, ref.sop)); // eslint-disable-line no-undef
    if (index < 0) index = list.findIndex((s) => s.seriesInstanceUID === ref.series);
    if (index < 0) return null;
    const sel = `#studies-accordion .thumb-item[data-study-uid="${ctx.studyUid.replace(/["\\]/g, "")}"][data-index="${index}"] .series-thumb-media img`;
    const img = DV.root.querySelector(sel);
    const src = img && img.getAttribute("src");
    return src || null;
  }
  function thumbFor(ref) {
    return ctx.thumbs.get(refKey(ref)) || seriesThumbUrl(ref);
  }
  function showPicture(pic, url) {
    pic.style.backgroundImage = `url('${String(url).replace(/['\\]/g, (c) => `\\${c}`)}')`;
  }

  // Tiles drawn before their series' thumbnail had loaded: filled in by the star poll once it has.
  function fillMissingThumbs() {
    if (!ctx || !ctx.missingThumbs) return;
    let missing = 0;
    for (const tile of DV.root.querySelectorAll("#key-images-strip .kis-tile.no-pic")) {
      const ref = ctx.store.items().find((r) => refKey(r) === tile.getAttribute("data-key"));
      const url = ref && thumbFor(ref);
      if (!url) {
        missing += 1;
        continue;
      }
      const pic = tile.querySelector(".kis-pic");
      showPicture(pic, url);
      const ph = pic.querySelector(".kis-placeholder");
      if (ph) ph.remove();
      tile.classList.remove("no-pic");
    }
    ctx.missingThumbs = missing;
  }

  function closeMenu() {
    $(".kis-menu").remove();
  }

  function renderStrip() {
    if (!ctx) return;
    if (DV.viewerExtensions) DV.viewerExtensions.keyImagesMayHaveChanged();
    const items = ctx.store.items();
    // The icons on the images say the same as the star.
    const signature = JSON.stringify([items.map(refKey), [...ctx.notes], ctx.held && ctx.held.name]);
    if (signature !== ctx.signature) {
      ctx.signature = signature;
      if (DV.studyObjects) DV.studyObjects.changed();
    }
    const $strip = $("#key-images-strip");
    if (!$strip.length) return;
    $strip.toggleClass("is-empty", !items.length && !ctx.held);
    $strip.prop("hidden", false);
    // The tiles are redrawn on every change; the header with the title dropdown stays put, so an autosave's answer cannot
    // close it under the reader.
    if (!$strip.children(".kis-head").length) {
      const options = KOS_TITLES.map((title) => `<option value="${esc(title.value)}">${esc(titleText(title))}</option>`).join("");
      const actions = esc(t("Key image actions"));
      $strip.html(`<div class="kis-head">
          <span class="kis-title"><span class="glyphicon glyphicon-star" aria-hidden="true"></span> ${esc(t("Yours"))} (<span class="kis-count">0</span>)</span>
          <button type="button" class="kis-more-btn" aria-haspopup="menu" aria-label="${actions}" title="${actions}">&#8943;</button>
          <span class="kis-note" title="${esc(t("The title of your key image note. A note already in the study changes at the next Save to study or sign."))}">
            <select id="key-images-title" aria-label="${esc(t("Note title"))}">${options}</select>
          </span>
        </div>
        <div class="kis-held" role="status" hidden><span class="kis-held-text"></span><button type="button" class="kis-discard-held">${esc(t("Discard held work"))}</button></div>
        <div class="kis-over" role="status" hidden></div>
        <div class="kis-body"></div>`);
    }
    const $held = $strip.children(".kis-held");
    $held.prop("hidden", !ctx.held);
    if (ctx.held) $held.find(".kis-held-text").text(heldText(ctx.held.name));
    $strip.find(".kis-count").text(String(items.length));
    const over = overText(items.length);
    $strip.children(".kis-over").prop("hidden", !over).text(over);
    const held = ctx.held;
    $strip.find(".kis-more-btn").prop("hidden", !items.length || !!held);
    const $note = $strip.find(".kis-note");
    $note.prop("hidden", !items.length || !ctx.title);
    $note.find("select").prop("disabled", !!held);
    if (ctx.title) $note.find("select").val(ctx.title.value);
    let missing = 0;
    const tiles = items
      .map((r, i) => {
        const k = refKey(r);
        const thumb = thumbFor(r);
        if (!thumb) missing += 1;
        const label = shortLabel(r);
        // Held: another user's unsaved list, neither saved nor this user's (no tick, no dot, no remove).
        const stored = !held && !!ctx.stored[k];
        const what = r.label || label;
        const show = held
          ? t("Show {image} ({name}'s held unsaved work)", { image: what, name: held.name })
          : stored ? t("Show {image} (in the study)", { image: what }) : t("Show {image} (not in the study yet)", { image: what });
        return `<div class="kis-tile${stored ? " is-stored" : ""}${held ? " is-held" : ""}${thumb ? "" : " no-pic"}" role="button" tabindex="0" data-key="${esc(k)}" data-index="${i}"
          title="${esc(show)}">
          <div class="kis-pic">
            ${thumb ? "" : '<span class="glyphicon glyphicon-picture kis-placeholder" aria-hidden="true"></span>'}
            <span class="kis-mark" aria-hidden="true">${stored ? "&#10003;" : ""}</span>
          </div>
          <span class="kis-label" dir="auto">${esc(label)}</span>
          ${held ? "" : `<button type="button" class="kis-remove" data-key="${esc(k)}" aria-label="${esc(t("Remove {image}", { image: label }))}" title="${esc(t("Remove"))}">&times;</button>`}
        </div>`;
      })
      .join("");
    ctx.missingThumbs = missing;
    $strip.children(".kis-body").html(items.length
      ? `<div class="kis-tiles">${tiles}</div>`
      : `<div class="kis-hint">${starHint()}</div>`);
    $strip.find(".kis-tile:not(.no-pic)").each((i, tile) => {
      const ref = items.find((r) => refKey(r) === tile.getAttribute("data-key"));
      if (ref) showPicture(tile.querySelector(".kis-pic"), thumbFor(ref));
    });
    // The count of the list (object-list.js).
    try {
      document.dispatchEvent(new CustomEvent("dv:findings-changed"));
    } catch (err) {
      /* no CustomEvent */
    }
  }

  // "Press K or (star) on an image to mark a key image.": the star is an icon in the sentence.
  function starHint() {
    const star = `<span class="glyphicon glyphicon-star-empty" aria-label="${esc(t("the star"))}"></span>`;
    return esc(t("Press K or {star} on an image to mark a key image.")).replace("{star}", star);
  }

  function showMenu($menu, x, y) {
    $(DV.layerOf()).append($menu);
    DV.placeAt($menu[0], x, y);
    $menu.find("button").trigger("focus");
  }

  // The header's ... menu: Clear.
  function openMoreMenu(button) {
    closeMenu();
    const r = button.getBoundingClientRect();
    const $menu = $(`<div class="kis-menu" role="menu"><button type="button" role="menuitem" class="kis-clear">${esc(t("Clear key images"))}</button></div>`);
    $menu.find(".kis-clear").on("click", () => {
      closeMenu();
      if (ctx) removeItems(ctx.store.items().map(refKey));
    });
    showMenu($menu, r.right - 170, r.bottom + 2);
  }

  function openItem(key) {
    const ref = ctx.store.items().find((r) => refKey(r) === key);
    const c = ctx.grid.activeController;
    if (!ref || !c) return;
    const mine = ctx;
    const show = async () => {
      if (!c.studyEntry || c.studyEntry.studyInstanceUID !== ctx.studyUid) {
        const entry = await ctx.studyStore.getOrLoadStudy(ctx.studyUid);
        if (ctx !== mine) return false;
        const index = (entry.seriesList || []).findIndex((s) => (s.instances || []).some((i) => i.sopInstanceUID === ref.sop) || (typeof DV.slideOwnsSop === "function" && DV.slideOwnsSop(s, ref.sop))); // eslint-disable-line no-undef
        await ctx.grid.activateSeriesInPane(ctx.grid.activeIndex, ctx.studyUid, Math.max(0, index));
        if (ctx !== mine) return false;
      }
      // A key image always opens in 1x1 (a tile grid's zoom and pan are not the image's view). Tile mode goes off without
      // drawing the grid's first image in 1x1: applyViewState draws the key image. Only if it shows nothing is the pane
      // redrawn as tile mode's own way off does.
      const untiled = c._closeTileMode();
      const shown = await c.applyViewState(ref, { byReader: true });
      if (ctx !== mine) return false;
      if (untiled && !shown) c._afterTileModeChange();
      // Restored without its own picture (a reload, another workstation): take it now from the pane.
      if (shown && !ctx.thumbs.has(key)) thumbFromPane(c, key);
      return shown;
    };
    show().catch((err) => {
      if (ctx === mine) status((err && err.message) || t("Could not show the key image"));
    });
  }

  // ---- thumbnail right-click: a two-item menu for that series' first image (frame 1 of a multi-frame image).
  function thumbnailRef(studyUid, seriesIndex) {
    const entry = ctx.studyStore.getEntry(studyUid);
    const series = entry && entry.seriesList && entry.seriesList[seriesIndex];
    const image = series && (series.instances || []).find((i) => i.kind === "image");
    if (!image) return null;
    const frames = Math.floor(Number(Array.isArray(image.numberOfFrames) ? image.numberOfFrames[0] : image.numberOfFrames)) || 1;
    return DVViewState.buildReference({
      studyUid, seriesUid: image.seriesInstanceUID || series.seriesInstanceUID, sopUid: image.sopInstanceUID, sopClass: image.sopClassUID,
      frameIndex: 0, frameCount: frames, seriesNumber: series.seriesNumber, instanceNumber: image.InstanceNumber,
    });
  }
  function onThumbContextMenu(event) {
    if (!ctx || !offered()) return;
    const item = event.currentTarget;
    const studyUid = item.getAttribute("data-study-uid");
    if (studyUid !== ctx.studyUid) return; // key images belong to the opened study; priors keep the browser menu
    const ref = thumbnailRef(studyUid, Number(item.getAttribute("data-index")));
    if (!ref) return;
    event.preventDefault();
    closeMenu();
    const marked = ctx.store.has(ref);
    const $menu = $(`<div class="kis-menu" role="menu"><button type="button" role="menuitem">${esc(marked ? t("Remove from key images") : t("Add to key images"))}</button></div>`);
    $menu.find("button").on("click", () => {
      closeMenu();
      const img = item.querySelector(".series-thumb-media img");
      toggleRef(ref, { thumbUrl: img ? img.src : null });
    });
    showMenu($menu, event.clientX, event.clientY);
  }

  function list(studyUid) {
    if (!ctx || (studyUid && studyUid !== ctx.studyUid)) return [];
    return ctx.store.items().map((r, i) => ({ ...r, label: ctx.stored[refKey(r)] ? `Key image ${i + 1}` : `Key image (not in the study yet) ${i + 1}` }));
  }

  function init({ config, studyUid, grid, studyStore } = {}) {
    if (ctx || !studyUid || !grid || !studyStore) return !!ctx;
    const allowed = typeof DV.hasPerm === "function" && DV.hasPerm("study.key_images", config); // eslint-disable-line no-undef
    if (!allowed) return false;
    ctx = { studyUid, grid, studyStore, store: createItemStore(), thumbs: new Map(), stored: {}, notes: new Set(), notesOf: new Map(), title: null, held: null, listeners: new Set(), missingThumbs: 0 };
    const $strip = $("#key-images-strip");
    $strip.addClass("key-images-strip");
    $strip.on("click", ".kis-discard-held", () => {
      const hold = ctx && ctx.held;
      if (!hold) return;
      const ask = t("Discard {name}'s unsaved key images? They are not kept anywhere else and can't be brought back.", { name: hold.name });
      if (typeof window.confirm === "function" && window.confirm(ask)) hold.discard();
    });
    $strip.on("click", ".kis-more-btn", (event) => {
      event.stopPropagation(); // not the document's close-the-menu click
      if ($(".kis-menu .kis-clear").length) closeMenu();
      else openMoreMenu(event.currentTarget);
    });
    $strip.on("click", ".kis-remove", (event) => {
      event.stopPropagation();
      removeItems([event.currentTarget.getAttribute("data-key")]);
    });
    // The title is a second step, not a mode: picked with the mouse, the focus goes back so that the arrow keys and hotkeys drive
    // the images again and cannot change the title by accident. From the keyboard it stays, to go on through the list.
    let pickedByPointer = false;
    $strip.on("mousedown", ".kis-note select", () => {
      pickedByPointer = true;
    });
    $strip.on("keydown", ".kis-note select", () => {
      pickedByPointer = false;
    });
    $strip.on("change", ".kis-note select", (event) => {
      if (heldRefuses()) {
        if (ctx.title) event.currentTarget.value = ctx.title.value;
        return;
      }
      const title = noteTitle(event.currentTarget.value);
      if (!title) return;
      ctx.title = title;
      status(t("Key image note title: {title}", { title: titleText(title) }));
      keyImagesChanged();
      if (pickedByPointer) event.currentTarget.blur();
    });
    $strip.on("click", ".kis-tile", (event) => openItem(event.currentTarget.getAttribute("data-key")));
    $strip.on("keydown", ".kis-tile", (event) => {
      if (event.target.closest(".kis-remove")) return; // the x button's own Enter
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openItem(event.currentTarget.getAttribute("data-key"));
      }
    });
    $("#studies-accordion").on("contextmenu.dvKeyImages", ".thumb-item", onThumbContextMenu);
    $(document).on("click.dvKeyImages keydown.dvKeyImages", (event) => {
      if (event.type === "keydown" && (event.key !== "Escape" || !DV.eventElement(event))) return;
      if (!$(event.target).closest(".kis-menu").length) closeMenu();
    });
    // Pane changes (layout, series, active pane) re-draw the stars at once; image/frame steps are caught by a light
    // poll (they do not all notify the grid), which only touches the DOM when a star's state changes.
    const previous = grid.onPanesChanged;
    grid.onPanesChanged = function onPanesChangedWithKeyImages() {
      if (previous) previous.apply(this, arguments);
      refreshStars();
    };
    ctx.timer = window.setInterval(() => {
      refreshStars();
      fillMissingThumbs();
    }, 300);
    ctx.unfollow = DV.studyObjects ? DV.studyObjects.on(refreshStars) : () => {};
    renderStrip();
    refreshStars();
    return true;
  }

  // Where the marks are stored: also the notes that a later save took the place of.
  function setStoredIn(map) {
    ctx.stored = map || {};
    for (const sop of Object.values(ctx.stored)) if (sop) ctx.notes.add(sop);
  }

  function own() {
    if (!ctx || !offered()) return null;
    const images = new Map();
    for (const { sop, frame } of ctx.store.items()) {
      if (!Number.isInteger(frame) || images.get(sop) === null) images.set(sop, null);
      else images.set(sop, new Set([...(images.get(sop) || []), frame - 1]));
    }
    return { studyUid: ctx.studyUid, count: ctx.store.count(), isHeld: !!ctx.held, name: ctx.held ? heldText(ctx.held.name) : t("Your key images"), notes: ctx.notes, images };
  }

  // The viewer closes: its elements go with it.
  function close() {
    if (!ctx) return;
    ctx.unfollow();
    window.clearInterval(ctx.timer);
    $(document).off(".dvKeyImages");
    ctx = null;
  }

  return Object.assign(api, {
    init,
    close,
    toggleActive,
    markState,
    list,
    own,
    items: () => (ctx ? ctx.store.items() : []),
    setItems(list) {
      if (!ctx) return;
      ctx.store.set(list);
      renderStrip();
      refreshStars();
    },
    addItems(list) {
      if (!ctx) return;
      ctx.store.set([...ctx.store.items(), ...(list || []).filter((r) => !ctx.store.has(r))]);
      renderStrip();
      refreshStars();
      keyImagesChanged();
    },
    setHeld(hold) {
      if (!ctx) return;
      ctx.held = hold && hold.name && typeof hold.discard === "function" ? hold : null;
      renderStrip();
    },
    title: () => (ctx ? ctx.title : null),
    setTitle(title) {
      if (!ctx) return;
      ctx.title = (title && noteTitle(title.value)) || null;
      renderStrip();
    },
    restore(metadata, user) {
      if (!ctx) return false;
      const found = fromMetadata(metadata, user);
      if (!found) return false;
      // An item already shown keeps what it has besides the reference itself (the view it was marked at, its label).
      const have = new Map(ctx.store.items().map((r) => [refKey(r), r]));
      ctx.store.set(found.items.map((r) => have.get(refKey(r)) || r));
      ctx.title = noteTitle(found.title && found.title.value);
      setStoredIn(Object.fromEntries(found.items.map((r) => [refKey(r), found.kosSop])));
      renderStrip();
      refreshStars();
      return true;
    },
    // reader, previous: another reader's from here on. The notes known until now are the previous one's, who has them again when they come back.
    setStored(map, { reader = null, previous = null } = {}) {
      if (!ctx) return;
      if (previous) {
        ctx.notesOf.set(previous, ctx.notes);
        ctx.notes = ctx.notesOf.get(reader) || new Set();
      }
      setStoredIn(map);
      renderStrip();
    },
    on(cb) {
      if (!ctx) return () => {};
      ctx.listeners.add(cb);
      return () => ctx.listeners.delete(cb);
    },
    refresh() {
      renderStrip();
      refreshStars();
    },
    isActive: () => !!ctx && offered(),
    isOpen: () => !!ctx, // also when the host's config doesn't offer them
    // Objects have other content or were withdrawn (study-views.js): their pictures go, and come anew from the series panel.
    contentReplaced(sops) {
      if (!ctx) return;
      for (const key of [...ctx.thumbs.keys()]) if (sops.has(key.slice(0, key.lastIndexOf(":")))) ctx.thumbs.delete(key);
      renderStrip();
    },
    _resetForTests() {
      if (ctx && ctx.timer) window.clearInterval(ctx.timer);
      ctx = null;
    },
  });
});
