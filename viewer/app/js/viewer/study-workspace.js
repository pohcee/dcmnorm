/**
 * The reader's working set in the viewer (#881, docs/diagnostic-reporting.md section 22): measurements and key images are
 * autosaved per user and study (PUT /reporting/studies/:uid/workspace, debounced) and restored on any workstation, so there is
 * nothing to save while working. Save to study (POST .../workspace/store; the report header's split button, or the toolbar
 * button when no editor is on screen) writes what is new as GSPS/KOS through an edge; a sign does the same on the server.
 * One status line for both: "All changes saved" and "Stored in study: pending | stored | failed".
 *
 * Needs `study.key_images` or `report.draft` (hasPerm); independent of built-in reporting. Everyone else keeps measurements in
 * the page, as before, and sees stored objects. An older API without the routes (404) leaves the viewer working in the page: the
 * line says so, nothing is sent again until the page is reloaded.
 *
 * Global `SBStudyWorkspace` (classic script, after key-images.js and measurement-save.js):
 *   init({config, studyUid, fetchFn?}) | changed() | flush() -> Promise | saveToStudy() -> Promise | afterSign() | refresh()
 *   status() -> {save, storedText, storedKind, unstored, canStore, available} | on(cb) -> unsubscribe | setEditorShown(bool)
 * Pure helpers (node tests, test/study-workspace.test.js): mergeLists, mergeTitle, saveText, storedLine.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SBStudyWorkspace = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SAVE_DELAY_MS = 1200;
  const RETRY_MS = 10000;
  const POLL_MS = 8000;
  const LEGACY_DRAFT_PREFIX = "sb-key-images:"; // the localStorage draft before #881: taken in once

  const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /**
   * Three-way merge of one list after a 409: `theirs` plus what this page changed since `base`. An item this page changed
   * wins over theirs; one it deleted stays deleted; everything else is theirs. keyFn(item) -> identity.
   */
  function mergeLists(base, mine, theirs, keyFn) {
    const baseBy = new Map((base || []).map((x) => [keyFn(x), x]));
    const mineBy = new Map((mine || []).map((x) => [keyFn(x), x]));
    const out = [];
    const seen = new Set();
    for (const t of theirs || []) {
      const k = keyFn(t);
      seen.add(k);
      if (baseBy.has(k) && !mineBy.has(k)) continue; // deleted here
      const m = mineBy.get(k);
      out.push(m && baseBy.has(k) && !same(m, baseBy.get(k)) ? m : m && !baseBy.has(k) ? m : t);
    }
    for (const m of mine || []) {
      const k = keyFn(m);
      if (seen.has(k)) continue;
      if (!baseBy.has(k) || !same(m, baseBy.get(k))) out.push(m); // new here (or changed here and gone there)
    }
    return out;
  }

  /** The key image note's title after a 409 (#886): this page's when it changed it since `base`, else theirs. */
  function mergeTitle(base, mine, theirs) {
    return mine && mine.value !== (base && base.value) ? mine : theirs;
  }

  // ---- the line -----------------------------------------------------------------------------------------------------

  const SAVE_TEXT = {
    saved: "All changes saved",
    dirty: "Saving…",
    saving: "Saving…",
    error: "Not saved: retrying",
    invalid: "Not saved: the server refused these results",
    unavailable: "Autosave is not available yet: results stay in this page",
  };
  function saveText(state) {
    return SAVE_TEXT[state] || "";
  }

  // What failed, in words: working-set objects by what they hold, the report's by name.
  function failedLabel(o) {
    const own = String(o.id || "").startsWith("ws:");
    if (o.kind === "gsps") return own ? "measurements" : "figure views";
    if (o.kind === "kos") return own ? "key images" : "report key images";
    return { sr: "report (SR)", pdf: "PDF", sc: "figures", queue: "not queued" }[o.kind] || String(o.kind || "objects");
  }

  /** The stored half of the line. view: the server's working-set view. -> {text, kind: ""|"info"|"ok"|"warn"|"error"} */
  function storedLine(view) {
    const store = (view && view.store) || { state: "none" };
    const n = view && view.unstored ? view.unstored.total : 0;
    const not = n ? `${n} change${n === 1 ? "" : "s"} not stored yet` : "";
    if (store.state === "pending") return { text: `Stored in study: pending${not ? ` (${not})` : ""}`, kind: "info" };
    if (store.state === "failed") {
      const labels = [...new Set((store.objects || []).filter((o) => o.state === "failed").map(failedLabel))];
      return { text: `Stored in study: failed${labels.length ? ` (${labels.join(", ")})` : ""}`, kind: "error" };
    }
    if (store.state === "stored") return not ? { text: `Stored in study: stored; ${not}`, kind: "warn" } : { text: "Stored in study: stored", kind: "ok" };
    return not ? { text: `Not stored in study yet (${n})`, kind: "warn" } : { text: "", kind: "" };
  }

  const api = { mergeLists, mergeTitle, saveText, storedLine };
  if (typeof window === "undefined" || typeof document === "undefined") return api;

  // ---------------------------------------------------------------- browser
  let ctx = null;
  const keyOfImage = (r) => `${r.sop}:${Number.isInteger(r.frame) ? r.frame : 0}`;
  const measurementSave = () => (typeof SBMeasurementSave !== "undefined" ? SBMeasurementSave : null); // eslint-disable-line no-undef
  const keyImages = () => (typeof KeyImages !== "undefined" && KeyImages.isActive() ? KeyImages : null); // eslint-disable-line no-undef

  function path(suffix) {
    return `/reporting/studies/${encodeURIComponent(ctx.studyUid)}/workspace${suffix || ""}`;
  }

  function call(method, suffix, data, extra) {
    const token = typeof getStoredBearerToken === "function" ? getStoredBearerToken() : null; // eslint-disable-line no-undef
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const opts = { method, headers, cache: "no-store", ...(extra || {}) };
    if (data !== undefined) {
      headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(data);
    }
    return fetch(getApiHost() + path(suffix), opts) // eslint-disable-line no-undef
      .then((res) => res.text().then((text) => {
        let body = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch (err) {
          body = null;
        }
        return { status: res.status, body };
      }))
      .catch(() => ({ status: 0, body: null }));
  }

  function currentLists() {
    const m = measurementSave();
    const k = keyImages();
    const title = k ? k.title() : null;
    return { measurements: m && m.isActive() ? m.workspaceRecords() : [], keyImages: k ? k.items() : [], ...(title ? { keyImagesTitle: title } : {}) };
  }

  function notify() {
    render();
    for (const cb of Array.from(ctx.listeners)) {
      try {
        cb(status());
      } catch (err) {
        console.error(err);
      }
    }
  }

  function status() {
    if (!ctx) return { save: "", storedText: "", storedKind: "", unstored: 0, canStore: false, available: false };
    const line = ctx.view ? storedLine(ctx.view) : { text: "", kind: "" };
    const hasContent = ctx.view && (ctx.view.rev > 0 || ctx.lists.measurements.length || ctx.lists.keyImages.length);
    const save = ctx.saveState === "saved" && !hasContent ? "" : saveText(ctx.saveState);
    return {
      save,
      saveState: ctx.saveState,
      storedText: line.text,
      storedKind: line.kind,
      unstored: ctx.view && ctx.view.unstored ? ctx.view.unstored.total : 0,
      canStore: ctx.canStore && ctx.available,
      storing: ctx.storing,
      available: ctx.available,
      storeMeasurements: !ctx.view || ctx.view.storeMeasurements !== false,
      note: notStorableNote(ctx.view),
    };
  }

  function notStorableNote(view) {
    const c = (view && view.notStorable) || {};
    const parts = [];
    if (c.colour_image) parts.push(`${c.colour_image} on colour images (a presentation state is grayscale)`);
    if (c.mpr) parts.push(`${c.mpr} on MPR planes`);
    const other = Object.keys(c).filter((k) => k !== "colour_image" && k !== "mpr").reduce((sum, k) => sum + c[k], 0);
    if (other) parts.push(`${other} without the image facts a presentation state needs`);
    let text = parts.length ? `Stays in the viewer only: ${parts.join(", ")}.` : "";
    if (view && view.storeMeasurements === false && (view.measurements || []).length) text = "This site does not store measurements in the study.";
    return text;
  }

  // The toolbar button and the status line under the key images: only while no report editor shows the same thing.
  function render() {
    const $btn = $("#btn-save-study");
    const s = status();
    const shown = !!ctx && ctx.canStore && !ctx.editorShown;
    $btn.toggle(shown).prop("disabled", !s.canStore || s.storing || !s.unstored);
    $btn.find(".badge").text(s.unstored || "");
    $btn.attr("title", s.unstored ? `Save to study: ${s.unstored} change${s.unstored === 1 ? "" : "s"}` : "Save to study: nothing new");
    const $line = $("#study-save-status");
    const text = [s.save, s.storedText].filter(Boolean).join(" · ");
    $line.prop("hidden", !ctx || ctx.editorShown || !(text || s.note));
    $line.find(".sss-text").text(text).attr("data-kind", s.storedKind || "");
    $line.find(".sss-note").text(s.note || "");
  }

  function applyView(view, { lists = false } = {}) {
    ctx.view = view;
    ctx.rev = view.rev;
    const m = measurementSave();
    const k = keyImages();
    ctx.applying = true;
    try {
      if (lists) {
        if (m && m.isActive()) m.applyRecords(view.measurements);
        if (k) {
          k.setItems(view.keyImages);
          k.setTitle(view.keyImagesTitle);
        }
        ctx.lists = currentLists();
        ctx.base = { measurements: view.measurements, keyImages: view.keyImages, keyImagesTitle: view.keyImagesTitle };
      }
      if (m && m.isActive()) m.applyStored(view.stored.measurements);
      if (k) k.setStored(view.stored.keyImages);
    } finally {
      ctx.applying = false;
    }
    schedulePoll();
    notify();
  }

  function changed() {
    if (!ctx || !ctx.access || ctx.applying) return;
    ctx.lists = currentLists();
    if (!ctx.available) return notify();
    ctx.dirty = true;
    ctx.saveState = "dirty";
    if (ctx.timer) window.clearTimeout(ctx.timer);
    ctx.timer = window.setTimeout(() => {
      ctx.timer = null;
      send();
    }, SAVE_DELAY_MS);
    notify();
  }

  function retryLater() {
    if (ctx.timer) window.clearTimeout(ctx.timer);
    ctx.timer = window.setTimeout(() => {
      ctx.timer = null;
      send();
    }, RETRY_MS);
  }

  // One PUT at a time; what changed meanwhile goes right after. -> Promise (settles when this send is done)
  function send() {
    if (!ctx || !ctx.available) return Promise.resolve();
    if (ctx.inFlight) return ctx.inFlight.then(() => (ctx.dirty ? send() : undefined));
    if (ctx.timer) {
      window.clearTimeout(ctx.timer);
      ctx.timer = null;
    }
    ctx.dirty = false;
    const body = { rev: ctx.rev, ...currentLists() };
    const adopt = ctx.adopt;
    if (adopt.length) body.adopt = adopt;
    ctx.saveState = "saving";
    notify();
    ctx.inFlight = call("PUT", "", body).then((res) => {
      ctx.inFlight = null;
      if (res.status === 200) {
        if (adopt.length) ctx.adopt = ctx.adopt.filter((a) => !adopt.includes(a));
        ctx.base = { measurements: body.measurements, keyImages: body.keyImages, keyImagesTitle: res.body.keyImagesTitle };
        ctx.saveState = ctx.dirty ? "dirty" : "saved";
        applyView(res.body);
        return ctx.dirty ? send() : undefined;
      }
      if (res.status === 409 && res.body && res.body.workspace) {
        // Saved elsewhere meanwhile (another workstation or tab): their changes plus ours, then again.
        const theirs = res.body.workspace;
        const merged = {
          ...theirs,
          measurements: mergeLists(ctx.base.measurements, body.measurements, theirs.measurements, (m) => m.id),
          keyImages: mergeLists(ctx.base.keyImages, body.keyImages, theirs.keyImages, keyOfImage),
          keyImagesTitle: mergeTitle(ctx.base.keyImagesTitle, body.keyImagesTitle, theirs.keyImagesTitle),
        };
        applyView(merged, { lists: true });
        ctx.base = { measurements: theirs.measurements, keyImages: theirs.keyImages, keyImagesTitle: theirs.keyImagesTitle };
        ctx.dirty = false;
        return send();
      }
      if (res.status === 404 || res.status === 403) {
        ctx.available = false;
        ctx.saveState = "unavailable";
        return notify();
      }
      if (res.status === 400 || res.status === 413) {
        ctx.saveState = "invalid";
        return notify();
      }
      ctx.dirty = true;
      ctx.saveState = "error";
      retryLater();
      return notify();
    });
    return ctx.inFlight;
  }

  function flush() {
    if (!ctx || !ctx.access || !ctx.available) return Promise.resolve();
    return ctx.loaded.then(() => (ctx.dirty || ctx.timer || ctx.inFlight ? send() : undefined));
  }

  function saveToStudy() {
    if (!ctx || !ctx.canStore || ctx.storing) return Promise.resolve(null);
    ctx.storing = true;
    notify();
    return flush()
      .then(() => call("POST", "/store", {}))
      .then((res) => {
        ctx.storing = false;
        if (res.status === 200 || res.status === 201) {
          applyView(res.body);
          const left = (res.body.skipped || []).length;
          if (typeof setStatusText === "function") setStatusText(`${res.body.queued ? "Saving to the study: written when an edge picks it up" : "Nothing new to save to the study"}${left ? `; ${left} no longer in the study left out` : ""}`); // eslint-disable-line no-undef
          return res.body;
        }
        if (typeof setStatusText === "function") setStatusText(res.status === 403 ? "You may not save to this study" : "Saving to the study failed: try again"); // eslint-disable-line no-undef
        notify();
        return null;
      });
  }

  function refresh() {
    if (!ctx || !ctx.access || !ctx.available) return Promise.resolve();
    return call("GET", "").then((res) => {
      if (res.status !== 200 || !res.body) return;
      // Changed elsewhere (a discard after a final sign, another workstation) and nothing unsent here: take it.
      const newer = res.body.rev !== ctx.rev && !ctx.dirty && !ctx.timer && !ctx.inFlight;
      if (ctx.inFlight || ctx.timer || ctx.dirty) res.body.rev = ctx.rev;
      applyView(res.body, { lists: newer });
    });
  }

  // While something is on its way into the study, look again now and then (no push reaches a viewer).
  function schedulePoll() {
    if (ctx.pollTimer) {
      window.clearTimeout(ctx.pollTimer);
      ctx.pollTimer = null;
    }
    if (!ctx.view || !ctx.view.store || ctx.view.store.state !== "pending") return;
    ctx.pollTimer = window.setTimeout(() => {
      ctx.pollTimer = null;
      refresh();
    }, POLL_MS);
  }

  /** A sign went through: the server stores in a detached hook, and the status says so from now on. */
  function afterSign() {
    if (!ctx || !ctx.access) return;
    refresh();
    window.setTimeout(refresh, 1500);
  }

  // A key image draft from before #881 joins the working set once.
  function takeLegacyDraft() {
    const k = keyImages();
    if (!k) return false;
    try {
      const key = LEGACY_DRAFT_PREFIX + ctx.studyUid;
      const raw = window.localStorage.getItem(key);
      if (!raw) return false;
      window.localStorage.removeItem(key);
      const items = JSON.parse(raw).items;
      if (!Array.isArray(items) || !items.length) return false;
      ctx.applying = true;
      k.addItems(items);
      ctx.applying = false;
      return true;
    } catch (err) {
      // Blocked storage or a corrupt entry: nothing to take.
    }
    return false;
  }

  function afterLoad(view) {
    const m = measurementSave();
    if (m && m.isActive()) {
      m.hydrate({
        me: (view && view.user) || (typeof getLoggedInPortalUsername === "function" ? getLoggedInPortalUsername() : ""), // eslint-disable-line no-undef
        knownSops: (view && view.knownSops) || [],
        keepOwn: ctx.access,
        onAdopt(adopt) {
          ctx.adopt.push(...adopt);
          ctx.lists = currentLists();
          ctx.dirty = true;
          send();
        },
      });
    }
  }

  function init({ config, studyUid } = {}) {
    if (ctx || !studyUid) return !!(ctx && ctx.access);
    const perm = (p) => typeof hasPerm === "function" && hasPerm(p, config); // eslint-disable-line no-undef
    const access = perm("study.key_images") || perm("report.draft");
    ctx = {
      studyUid,
      access,
      canStore: perm("study.key_images"),
      available: access,
      view: null,
      rev: 0,
      lists: { measurements: [], keyImages: [] },
      base: { measurements: [], keyImages: [], keyImagesTitle: null },
      saveState: "saved",
      dirty: false,
      adopt: [],
      storing: false,
      applying: false,
      timer: null,
      pollTimer: null,
      inFlight: null,
      editorShown: false,
      listeners: new Set(),
      loaded: Promise.resolve(),
    };
    $("#btn-save-study").on("click", () => {
      saveToStudy();
    });
    if (!access) {
      afterLoad(null);
      return false;
    }
    ctx.loaded = call("GET", "").then((res) => {
      if (res.status === 200 && res.body) {
        // Marked before the answer came: kept, the merge makes them new.
        const local = currentLists();
        const hadLocal = local.measurements.length > 0 || local.keyImages.length > 0;
        const measurements = mergeLists([], local.measurements, res.body.measurements, (m) => m.id);
        const items = mergeLists([], local.keyImages, res.body.keyImages, keyOfImage);
        applyView({ ...res.body, measurements, keyImages: items }, { lists: true });
        ctx.base = { measurements: res.body.measurements, keyImages: res.body.keyImages, keyImagesTitle: res.body.keyImagesTitle };
        const took = takeLegacyDraft();
        ctx.lists = currentLists();
        if (hadLocal || took) changed();
      } else {
        ctx.available = false;
        ctx.saveState = "unavailable";
        takeLegacyDraft();
        notify();
      }
      afterLoad(res.status === 200 ? res.body : null);
    });
    window.addEventListener("pagehide", () => {
      if (!ctx.available || !(ctx.dirty || ctx.timer)) return;
      call("PUT", "", { rev: ctx.rev, ...currentLists() }, { keepalive: true });
    });
    window.addEventListener("online", () => {
      if (ctx.dirty) send();
    });
    render();
    return true;
  }

  return Object.assign(api, {
    init,
    changed,
    flush,
    saveToStudy,
    afterSign,
    refresh,
    status,
    on(cb) {
      if (!ctx) return () => {};
      ctx.listeners.add(cb);
      return () => ctx.listeners.delete(cb);
    },
    setEditorShown(shown) {
      if (!ctx) return;
      ctx.editorShown = !!shown;
      render();
    },
    isActive: () => !!(ctx && ctx.access),
  });
});
