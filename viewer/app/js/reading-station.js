// Reading station (#678, #691, #700, #1017, docs/multi-monitor-viewer.md "Reading station config"): which screen (or
// part of a screen, a "section": halves, 2/3 + 1/3, thirds, #1017) of this workstation gets which window - the worklist (the main window, #700),
// the primary viewer, the secondary viewers - saved per screen arrangement in localStorage, and the window
// opening, placement and closing that follows from it.
//
// This module is the ONLY owner of the storage format (`sb-reading-station`), of the window names
// (`sb-viewer-primary`, `sb-viewer-surface-<n>`, `sb-report`) and of the `sb-station` channel. The worklist
// (portal/index.html), the setup dialog (js/reading-station-setup.js), the viewer (portal/viewer.html) and its
// surface manager (#679) go through it; nothing else reads the key or hard-codes a name (viewer-surface.js, a
// page that loads nothing else, repeats the surface name pattern and the channel name; so does
// js/reporting/report-window.js for the report window, #811).
//
// The report window (#811, docs/multi-monitor-viewer.md "Report window (#492)"): a section with the role
// `report` (at most one) gets the window `sb-report` (portal/report-window.html), opened, re-adopted, blanked
// and closed with the set by the primary viewer like a secondary window, showing the report editor for the
// owner's current study. The per-workstation dictation settings (`sb-dictation`, microphone and push-to-talk)
// the setup dialog edits are read and written here too (readDictation/writeDictation), keeping every other
// field of that value (the dictation client's device maps, js/reporting/dictation-devices.js).
//
// The worklist tab is the main window (#700): it opens the viewer windows, brings all of them to the front with
// each study it opens (#706) and closes them again; it is never moved by script (a page cannot move the tab it
// runs in), the worklist section only says where it sits. Closing it closes every viewer window (#706: the
// primary watches mainWindowClosed).
//
// Browser support: the Window Management API (`getScreenDetails()`, permission "window-management") is
// Chrome/Edge only. Elsewhere isSupported() is false and callers keep today's single-window behaviour.
//
// The pure half (fingerprint, store parsing + v1/v2 migration, sections and their bounds, resolve, features,
// roles, validation, sectionAt, isChromeless) takes plain objects with ScreenDetailed's/Window's fields and is
// exported for node tests (test/reading-station.test.js). window.open must be called synchronously in the
// click that asks for it (an await before it loses the user activation and the popup is blocked), so
// openViewer/openSurface are synchronous and take an already resolved station.
//
// Plain browser global `window.SBReadingStation`, also `module.exports`.

(function (root) {
  "use strict";

  var STORAGE_KEY = "sb-reading-station";
  var VERSION = 3; // #1017: per-screen `sizes`; v1 and v2 stores are migrated on read
  var PRIMARY_WINDOW = "sb-viewer-primary";
  var SURFACE_PREFIX = "sb-viewer-surface-";
  var SURFACE_PAGE = "viewer-surface.html";
  var REPORT_WINDOW = "sb-report";
  var REPORT_PAGE = "report-window.html";
  var DICTATION_KEY = "sb-dictation";
  var ROLES = ["worklist", "primary", "secondary", "report", "unused"];
  var VIEWER_ROLES = ["primary", "secondary"];
  // #1030 (docs/hanging-screens.md section 5): the hanging protocol decides every screen's layout; the station describes
  // hardware only. A viewer section is still stored with `layout: "1x1"` because a page from before #1030 (a cached
  // worklist or viewer) rejects a viewer section without a known layout in its validate() and would drop the whole
  // station. New code must not read `layout`; a missing or unknown one is filled with "1x1" (normalizeSection).
  var LAYOUTS = ["1x1", "1x2", "1x3", "1x4", "2x2", "3x3"];
  var COMPAT_LAYOUT = "1x1";
  // The most panes the viewer shows across the station's windows: every screen (at most 4) at its largest layout (3x3).
  // It was 14 while each pane held a WebGL context (16 per browser process: 9 + 9 lost the 2 oldest); since #434 a
  // window's panes share one, and only one context per pane again (?gpuShared=0) brings back 14 (hanging-protocol.js
  // hpStationPaneLimit). Since #1030 the viewer enforces it when it fits a protocol to the station (fitToStation);
  // saving a station no longer checks it (the setup has no layouts).
  var MAX_STATION_PANES = 36;
  // True-size calibration (#1030, docs/hanging-screens.md 7.4): a screen entry may carry `mmPerPx`, millimetres per CSS
  // pixel on that screen, measured in the setup against a bank card (ISO/IEC 7810 ID-1, 85.60 mm wide). A value outside
  // MM_PER_PX_MIN..MM_PER_PX_MAX (0.1 = 254 px per inch, 0.6 = 42 px per inch) is not a real screen and is dropped.
  var CARD_WIDTH_MM = 85.6;
  var MM_PER_PX_MIN = 0.1;
  var MM_PER_PX_MAX = 0.6;
  // none = the whole screen is one section; columns = side by side; rows = stacked (portrait monitors). A split screen
  // has 2 or 3 sections, their relative sizes in the screen's `sizes` (#1017: [1, 1] halves, [2, 1] two thirds + a
  // third, [1, 1, 1] thirds; positive integers, one per section).
  var SPLITS = ["none", "columns", "rows"];
  var POSITIONS = { columns: [["left", "right"], ["left", "centre", "right"]], rows: [["top", "bottom"], ["top", "middle", "bottom"]] };
  // The splits the setup offers (#1017), in its order. A stored screen may hold other sizes (validated, drawn as they are).
  var SPLIT_PRESETS = [
    { split: "none", sizes: [1] },
    { split: "columns", sizes: [1, 1] },
    { split: "columns", sizes: [2, 1] },
    { split: "columns", sizes: [1, 2] },
    { split: "columns", sizes: [1, 1, 1] },
    { split: "rows", sizes: [1, 1] },
    { split: "rows", sizes: [2, 1] },
    { split: "rows", sizes: [1, 2] },
    { split: "rows", sizes: [1, 1, 1] },
  ];
  var MAX_SIZE = 100; // a section size above this is a hand-edited value, not one the setup wrote
  // sessionStorage keys the viewer needs from the worklist tab (reading-group tokens, reading session id).
  var SESSION_KEYS = ["sb-reading-group", "sb-reading-session"];

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  function isViewerRole(role) {
    return VIEWER_ROLES.indexOf(role) >= 0;
  }

  // ---------------------------------------------------------------------------------------------
  // Screens and fingerprint
  // ---------------------------------------------------------------------------------------------

  // Screens in a stable order: by left, then top (the same order as the fingerprint and the keys).
  function sortScreens(screens) {
    return Array.prototype.slice.call(screens || []).sort(function (a, b) {
      return num(a.left) - num(b.left) || num(a.top) - num(b.top);
    });
  }

  function screenLabel(s) {
    return String((s && s.label) || "").trim();
  }

  // "<index in sorted order>|<label>", the join key between a saved entry and a live screen.
  function screenKey(s, index) {
    return index + "|" + screenLabel(s);
  }

  function canonical(screens) {
    return sortScreens(screens)
      .map(function (s) {
        return screenLabel(s) + "|" + num(s.width) + "x" + num(s.height) + "@" + num(s.left) + "," + num(s.top) + "|" + num(s.devicePixelRatio || 1);
      })
      .join(";");
  }

  // 32-bit FNV-1a over the UTF-16 code units of the canonical string, as 8 hex digits. Not a security
  // hash, just a short stable id for the screen set.
  function fnv1a(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ("0000000" + h.toString(16)).slice(-8);
  }

  function fingerprint(screens) {
    return fnv1a(canonical(screens));
  }

  // ---------------------------------------------------------------------------------------------
  // Station entries: one per screen, { key, label, left, top, width, height, split, sizes, mmPerPx?, sections }
  // ---------------------------------------------------------------------------------------------

  // Whether `sizes` fits `split`: [1] (or nothing else) for none, 2 or 3 positive integers for a split.
  function validSizes(sizes, split) {
    if (!Array.isArray(sizes)) return false;
    if (split === "none") return sizes.length === 1 && sizes[0] === 1;
    if (sizes.length < 2 || sizes.length > 3) return false;
    return sizes.every(function (n) { return typeof n === "number" && n % 1 === 0 && n > 0 && n <= MAX_SIZE; });
  }

  // The relative section sizes of a screen entry: its `sizes`, or (an entry from before #1017, or one being edited
  // without them) equal parts: [1] for none, one per section (2 or 3) for a split. Not validated: see validSizes.
  function sizesOf(e) {
    if (e && e.sizes !== undefined) return e.sizes; // as it is, even when broken: validSizes rejects it
    if (!e || e.split === "none" || SPLITS.indexOf(e.split) < 0) return [1];
    var n = Array.isArray(e.sections) && e.sections.length === 3 ? 3 : 2;
    return n === 3 ? [1, 1, 1] : [1, 1];
  }

  // "columns:2,1" - the key of a split + sizes (the setup's Split choices).
  function splitKey(split, sizes) {
    return split === "none" ? "none" : split + ":" + (sizes || [1, 1]).join(",");
  }

  // Whether v is a plausible calibration (mm per CSS pixel).
  function validMmPerPx(v) {
    return typeof v === "number" && isFinite(v) && v >= MM_PER_PX_MIN && v <= MM_PER_PX_MAX;
  }

  // The calibration from a bar the user matched to a bank card: CARD_WIDTH_MM / its width in CSS pixels, or null when
  // that is no plausible screen (validMmPerPx).
  function mmPerPxFromCard(widthCssPx) {
    var w = Number(widthCssPx);
    if (!isFinite(w) || w <= 0) return null;
    var v = CARD_WIDTH_MM / w;
    return validMmPerPx(v) ? v : null;
  }

  // A section as stored: { role, layout? } (layout only for viewer roles, always COMPAT_LAYOUT since #1030).
  function cleanSection(sec) {
    var out = { role: sec && sec.role };
    if (isViewerRole(out.role)) out.layout = COMPAT_LAYOUT;
    return out;
  }

  // A section as read: a copy; a viewer section with a missing or unknown layout gets COMPAT_LAYOUT (#1030). Anything
  // that is not an object is passed through (validateStructure reports it).
  function normalizeSection(sec) {
    if (!sec || typeof sec !== "object") return sec;
    var out = Object.assign({}, sec);
    if (isViewerRole(out.role) && LAYOUTS.indexOf(out.layout) < 0) out.layout = COMPAT_LAYOUT;
    return out;
  }

  // One screen entry in the v3 shape, a new object. A v1 entry ({ ..., role, layout? }) becomes one whole-screen
  // section with that role and layout; a v2 entry (no sizes) gets equal sizes ([1, 1] for a split, #1017); a v3 entry
  // is copied (extra fields such as `.screen` are kept). Viewer sections get a layout (normalizeSection); an
  // implausible `mmPerPx` is dropped.
  function normalizeScreen(e) {
    if (!e || typeof e !== "object") return e;
    var out;
    if (Array.isArray(e.sections)) {
      out = Object.assign({}, e, { sections: e.sections.map(normalizeSection) });
      if (e.sizes === undefined) out.sizes = sizesOf(e).slice();
    } else {
      out = Object.assign({}, e, { split: "none", sizes: [1], sections: [normalizeSection({ role: e.role, layout: e.layout })] });
      if (!isViewerRole(e.role)) out.sections = [{ role: e.role }];
      delete out.role;
      delete out.layout;
    }
    if (out.mmPerPx !== undefined && !validMmPerPx(out.mmPerPx)) delete out.mmPerPx;
    return out;
  }

  // A station (saved or being edited) with every screen in the v3 shape. Returns a new object.
  function migrateStation(st) {
    if (!st || typeof st !== "object" || !Array.isArray(st.screens)) return st;
    return Object.assign({}, st, { screens: st.screens.map(normalizeScreen) });
  }

  function gcd(a, b) {
    return b ? gcd(b, a % b) : a;
  }

  // How much of the screen a part of size n out of `total` is, in words: "third", "two thirds", "quarter",
  // "three quarters", "half"; "" for anything else.
  var FRACTION_WORDS = { "1/2": "half", "1/3": "third", "2/3": "two thirds", "1/4": "quarter", "3/4": "three quarters" };
  function fractionWord(n, total) {
    var g = gcd(n, total) || 1;
    return FRACTION_WORDS[n / g + "/" + total / g] || "";
  }

  // Where section `index` of a split screen is, in words (#1017): "left", "right" for halves (as before); with
  // unequal or three sections also how big it is: "left two thirds", "right third", "centre third", "top half".
  // "" for a whole screen.
  function sectionPosition(split, index, sizes) {
    if (!POSITIONS[split]) return "";
    var sz = Array.isArray(sizes) && sizes.length >= 2 ? sizes : [1, 1];
    var pos = POSITIONS[split][sz.length === 3 ? 1 : 0][index] || "";
    var equalHalves = sz.length === 2 && sz[0] === sz[1];
    if (!pos || equalHalves) return pos;
    var total = sz.reduce(function (a, b) { return a + num(b); }, 0);
    var word = num(sz[index]) > 0 && total > 0 ? fractionWord(num(sz[index]), total) : "";
    return word ? pos + " " + word : pos;
  }

  // "Screen 2", "Screen 2 (right)", "Screen 1 (left two thirds)", "Screen 2 (right third)": the name a section has in
  // the setup, the Identify windows and notices. screenNumber is 1-based in screen order; sizes default to halves.
  function sectionName(screenNumber, split, index, sizes) {
    var pos = sectionPosition(split, index, sizes);
    return "Screen " + screenNumber + (pos ? " (" + pos + ")" : "");
  }

  // The part of `screen` (a ScreenDetailed, or any {availLeft.., left..}) that section `index` of `split`
  // covers: the available area (taskbar excluded), divided in proportion to `sizes` (default halves, #1017), in
  // integer pixels. Each section starts at floor(total x the sizes before it / the sum) and the last one takes
  // the rest, so the sections always add up to the whole (with an odd size the first half gets the smaller part).
  function sectionBounds(screen, split, index, sizes) {
    var s = screen || {};
    var left = Math.round(num(s.availLeft !== undefined ? s.availLeft : s.left));
    var top = Math.round(num(s.availTop !== undefined ? s.availTop : s.top));
    var width = Math.round(num(s.availWidth !== undefined ? s.availWidth : s.width));
    var height = Math.round(num(s.availHeight !== undefined ? s.availHeight : s.height));
    if (split !== "columns" && split !== "rows") return { left: left, top: top, width: width, height: height };
    var sz = Array.isArray(sizes) && sizes.length >= 2 ? sizes : [1, 1];
    var sum = sz.reduce(function (a, b) { return a + Math.max(0, num(b)); }, 0) || 1;
    var total = split === "columns" ? width : height;
    var before = 0;
    for (var k = 0; k < index && k < sz.length; k++) before += Math.max(0, num(sz[k]));
    var start = Math.floor((total * before) / sum);
    var end = index >= sz.length - 1 ? total : Math.floor((total * (before + Math.max(0, num(sz[index])))) / sum);
    if (split === "columns") return { left: left + start, top: top, width: end - start, height: height };
    return { left: left, top: top + start, width: width, height: end - start };
  }

  // Every section of `entries` (v3 entries, each with its live ScreenDetailed as `.screen`; without one the
  // entry's own geometry is used), in screen order then section index:
  //   { screenKey, screenNumber, index, split, sizes, position, name, role, layout, mmPerPx, bounds, screen }
  // layout: kept for compatibility only (#1030: the hanging protocol decides). mmPerPx: the calibration of the screen
  // the section is on (#1030), or null.
  function sections(entries) {
    var out = [];
    (entries || []).forEach(function (raw, i) {
      var e = normalizeScreen(raw);
      if (!e) return;
      var split = SPLITS.indexOf(e.split) >= 0 ? e.split : "none";
      var sizes = sizesOf(e);
      (e.sections || []).forEach(function (sec, j) {
        out.push({
          screenKey: e.key,
          screenNumber: i + 1,
          index: j,
          split: split,
          sizes: sizes,
          position: sectionPosition(split, j, sizes),
          name: sectionName(i + 1, split, j, sizes),
          role: sec && sec.role,
          layout: sec && isViewerRole(sec.role) ? sec.layout : undefined,
          mmPerPx: validMmPerPx(e.mmPerPx) ? e.mmPerPx : null,
          bounds: sectionBounds(e.screen || e, split, j, sizes),
          screen: e.screen || null,
        });
      });
    });
    return out;
  }

  // Changes a screen entry's split and section sizes (in place; sizes default to halves, and are [1] for none). The
  // sections that stay keep their roles, in order (halves -> 2/3 + 1/3, columns -> rows: nothing but the geometry
  // changes). More sections (#1017: 1 -> 2, 1 -> 3, 2 -> 3): the new ones are added after the current ones, each the
  // worklist when no section of `entries` has it yet and this screen already has a viewer section, else a
  // secondary viewer 1x1 (the report is never added: the station may not use reporting). Fewer sections: the most
  // important ones stay (primary, worklist, report, secondary, unused; ties by position), in their order, so the
  // station never loses its primary.
  var RANK = { primary: 0, worklist: 1, report: 2, secondary: 3, unused: 4 };
  function setSplit(entries, screenIndex, split, sizes) {
    var e = entries[screenIndex];
    if (!e || SPLITS.indexOf(split) < 0) return entries;
    var want = split === "none" ? [1] : validSizes(sizes, split) ? sizes.slice() : [1, 1];
    var n = want.length;
    var secs = (e.sections || []).slice();
    if (secs.length > n) {
      var rankOf = function (i) { return RANK[secs[i] && secs[i].role] !== undefined ? RANK[secs[i].role] : 9; };
      var keep = secs.map(function (x, i) { return i; });
      keep.sort(function (a, b) { return rankOf(a) - rankOf(b) || a - b; });
      secs = keep.slice(0, n).sort(function (a, b) { return a - b; }).map(function (i) { return secs[i]; });
    }
    if (!secs.length) secs.push({ role: "unused" });
    while (secs.length < n) {
      var hasWorklist = entries.some(function (o) { return (o === e ? secs : o.sections || []).some(function (s) { return s && s.role === "worklist"; }); });
      var hasViewer = secs.some(function (s) { return s && isViewerRole(s.role); });
      secs.push(!hasWorklist && hasViewer ? { role: "worklist" } : { role: "secondary", layout: "1x1" });
    }
    e.sections = secs;
    e.split = split;
    e.sizes = want;
    return entries;
  }

  // Gives section `sectionIndex` of screen `screenIndex` a role (in place), keeping the rules: choosing the
  // primary elsewhere turns the old primary into a secondary viewer; choosing the worklist (or the report)
  // elsewhere turns the old worklist (report) section into "not used"; a viewer section always has a layout
  // (COMPAT_LAYOUT, only for older pages, #1030).
  function setSectionRole(entries, screenIndex, sectionIndex, role) {
    var target = entries[screenIndex] && entries[screenIndex].sections && entries[screenIndex].sections[sectionIndex];
    if (!target || ROLES.indexOf(role) < 0) return entries;
    entries.forEach(function (e) {
      (e.sections || []).forEach(function (s) {
        if (s === target) return;
        if (role === "primary" && s.role === "primary") {
          s.role = "secondary";
          if (!s.layout) s.layout = COMPAT_LAYOUT;
        }
        if ((role === "worklist" || role === "report") && s.role === role) s.role = "unused";
      });
    });
    target.role = role;
    if (isViewerRole(role) && LAYOUTS.indexOf(target.layout) < 0) target.layout = COMPAT_LAYOUT;
    return entries;
  }

  // ---------------------------------------------------------------------------------------------
  // Store (localStorage, per workstation)
  // ---------------------------------------------------------------------------------------------

  function storage() {
    try {
      return root.localStorage || null;
    } catch (e) {
      return null; // storage blocked
    }
  }

  function emptyStore() {
    return { v: VERSION, stations: {} };
  }

  // Parses a stored value: v3, or v2 (a split screen gets sizes [1, 1], #1017) or v1 (every screen one whole section
  // with its role and layout) migrated. Anything broken or from an unknown version is an empty store. A page from
  // before #1017 reads a v3 store as empty in the same way (that workstation opens the viewer in one window until
  // the page is current again).
  function parseStore(raw) {
    var v;
    try {
      v = JSON.parse(raw || "null");
    } catch (e) {
      return emptyStore();
    }
    if (!v || typeof v !== "object" || (v.v !== 1 && v.v !== 2 && v.v !== VERSION) || !v.stations || typeof v.stations !== "object" || Array.isArray(v.stations)) return emptyStore();
    var out = emptyStore();
    Object.keys(v.stations).forEach(function (fp) {
      var st = v.stations[fp];
      if (st && typeof st === "object" && Array.isArray(st.screens)) out.stations[fp] = migrateStation(st);
    });
    return out;
  }

  // The whole store: { v: 3, stations: { <fingerprint>: { savedAt, screens: [...] } } }. Never throws.
  function load() {
    var s = storage();
    if (!s) return emptyStore();
    try {
      return parseStore(s.getItem(STORAGE_KEY));
    } catch (e) {
      return emptyStore();
    }
  }

  function write(store) {
    var s = storage();
    if (!s) return false;
    try {
      s.setItem(STORAGE_KEY, JSON.stringify(store));
      return true;
    } catch (e) {
      return false;
    }
  }

  // The saved station for one fingerprint, or null.
  function get(fp) {
    return load().stations[fp] || null;
  }

  // Validation: every screen has a known split, valid sizes (validSizes; none when absent: equal parts) and one
  // section per size, every section a known role; exactly one primary, at most one worklist, at most one report.
  // Accepts v1 and v2 entries, and viewer sections with or without a layout (#1030: a missing or unknown one is no
  // longer a problem; normalizeScreen fills it).
  // Returns a list of problems (empty = valid).
  function validateStructure(station) {
    var problems = [];
    var screens = station && Array.isArray(station.screens) ? station.screens.map(normalizeScreen) : null;
    if (!screens || !screens.length) return ["No screens."];
    var primaries = 0;
    var worklists = 0;
    var reports = 0;
    screens.forEach(function (e, i) {
      if (!e || SPLITS.indexOf(e.split) < 0) {
        problems.push("Screen " + (i + 1) + " has no split.");
        return;
      }
      if (!validSizes(e.sizes, e.split)) {
        problems.push("Screen " + (i + 1) + " has an unknown section size.");
        return;
      }
      var want = e.sizes.length;
      if (!Array.isArray(e.sections) || e.sections.length !== want) {
        problems.push("Screen " + (i + 1) + " needs " + want + (want === 1 ? " section." : " sections."));
        return;
      }
      e.sections.forEach(function (sec, j) {
        var name = sectionName(i + 1, e.split, j, e.sizes);
        if (ROLES.indexOf(sec && sec.role) < 0) {
          problems.push(name + " has no role.");
          return;
        }
        if (sec.role === "primary") primaries++;
        if (sec.role === "worklist") worklists++;
        if (sec.role === "report") reports++;
      });
    });
    if (primaries !== 1) problems.push(primaries ? "Only one section can be the primary viewer." : "Choose a primary viewer.");
    if (worklists > 1) problems.push("Only one section can be the worklist.");
    if (reports > 1) problems.push("Only one section can be the report.");
    return problems;
  }

  // What a station must meet to be saved: validateStructure. Since #1030 there is no pane cap here (the station has no
  // layouts; the viewer applies MAX_STATION_PANES when it fits a protocol to the station).
  function validate(station) {
    return validateStructure(station);
  }

  // Saves station = { fingerprint, screens: [{ key, label, left, top, width, height, split, sizes?, mmPerPx?, sections }] }
  // (v1/v2 entries are accepted and converted, sizes always written, viewer sections with layout COMPAT_LAYOUT, mmPerPx
  // only when plausible; savedAt is set here). Throws when invalid; returns false when storage is blocked.
  function save(station) {
    var problems = validate(station);
    if (!station || !station.fingerprint) problems.push("No screen arrangement.");
    if (problems.length) throw new Error(problems.join(" "));
    var store = load();
    store.stations[station.fingerprint] = {
      savedAt: new Date().toISOString(),
      screens: station.screens.map(normalizeScreen).map(function (s) {
        var out = {
          key: s.key,
          label: s.label,
          left: num(s.left),
          top: num(s.top),
          width: num(s.width),
          height: num(s.height),
          split: s.split,
          sizes: s.sizes.slice(),
          sections: s.sections.map(cleanSection),
        };
        if (validMmPerPx(s.mmPerPx)) out.mmPerPx = s.mmPerPx;
        return out;
      }),
    };
    return write(store);
  }

  function clear(fp) {
    var store = load();
    if (!store.stations[fp]) return true;
    delete store.stations[fp];
    return write(store);
  }

  // ---------------------------------------------------------------------------------------------
  // Roles and resolution
  // ---------------------------------------------------------------------------------------------

  // Station entries for live screens when none is saved: every screen one section; the screen marked
  // isPrimary (or the first) is the primary viewer, every other screen a secondary viewer, layout 1x1.
  function defaultRoles(screens) {
    var sorted = sortScreens(screens);
    var p = 0;
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i].isPrimary) {
        p = i;
        break;
      }
    }
    return sorted.map(function (s, i) {
      return {
        key: screenKey(s, i),
        label: screenLabel(s),
        left: num(s.left),
        top: num(s.top),
        width: num(s.width),
        height: num(s.height),
        split: "none", // no sizes: equal parts (sizesOf); setSplit and save write them
        sections: [{ role: i === p ? "primary" : "secondary", layout: "1x1" }],
      };
    });
  }

  // The saved station for the live screen set (a ScreenDetails, or an array of screens), or null when this
  // arrangement is not set up:
  //   { fingerprint, savedAt, screens: [entry + {screen}], sections, primary, secondaries, worklist, report }
  // sections: see sections(); primary/worklist/report: one section or null (worklist, report); secondaries in
  // screen order then section index - secondaries[n - 1] goes to surfaceWindowName(n), report to REPORT_WINDOW.
  // A section's `layout` is kept only for compatibility (#1030: the hanging protocol lays out every screen; do not read
  // it); its `mmPerPx` is its screen's true-size calibration or null (screenMmPerPx).
  function resolve(screenDetails, store) {
    var live = screenDetails && (Array.isArray(screenDetails) ? screenDetails : screenDetails.screens);
    if (!live || !live.length) return null;
    var fp = fingerprint(live);
    var saved = (store || load()).stations[fp];
    if (!saved || validateStructure(saved).length) return null;
    saved = migrateStation(saved); // normalized: layouts filled, implausible mmPerPx dropped
    var byKey = {};
    sortScreens(live).forEach(function (s, i) {
      byKey[screenKey(s, i)] = s;
    });
    var screens = [];
    for (var i = 0; i < saved.screens.length; i++) {
      var e = saved.screens[i];
      var s = byKey[e.key];
      if (!s) return null; // same fingerprint but an unknown key: a hand-edited or stale entry
      screens.push(Object.assign({}, e, { screen: s }));
    }
    var secs = sections(screens);
    function byRole(role) {
      return secs.filter(function (x) { return x.role === role; });
    }
    return {
      fingerprint: fp,
      savedAt: saved.savedAt || null,
      screens: screens,
      sections: secs,
      primary: byRole("primary")[0],
      secondaries: byRole("secondary"),
      worklist: byRole("worklist")[0] || null,
      report: byRole("report")[0] || null,
    };
  }

  // The true-size calibration (mm per CSS pixel) of the screen `target` is on, or null (#1030): target is a section
  // of resolved.sections (or of sections()), a screen entry, or a screen key ("<index>|<label>"). resolved: a
  // resolve() result (or any { screens: [entry] }).
  function screenMmPerPx(resolved, target) {
    if (!target) return null;
    var key = typeof target === "string" ? target : target.screenKey !== undefined ? target.screenKey : target.key;
    var screens = (resolved && Array.isArray(resolved.screens) && resolved.screens) || [];
    for (var i = 0; i < screens.length; i++) {
      if (screens[i] && screens[i].key === key) return validMmPerPx(screens[i].mmPerPx) ? screens[i].mmPerPx : null;
    }
    return typeof target === "object" && validMmPerPx(target.mmPerPx) ? target.mmPerPx : null;
  }

  // "2 screens, 3 sections: worklist, primary, secondary" for a resolved or saved station (no layouts since #1030).
  function summary(station) {
    if (!station || !Array.isArray(station.screens)) return "Not set up for these screens";
    var n = station.screens.length;
    var secs = sections(station.screens);
    var parts = secs.map(function (x) {
      return x.role === "unused" ? "not used" : x.role;
    });
    return n + (n === 1 ? " screen" : " screens") + (secs.length !== n ? ", " + secs.length + " sections" : "") + ": " + parts.join(", ");
  }

  // ---------------------------------------------------------------------------------------------
  // Browser: support, permission, screens
  // ---------------------------------------------------------------------------------------------

  function isSupported() {
    if (!root || typeof root.getScreenDetails !== "function") return false;
    return true;
  }

  // "granted" | "prompt" | "denied" | "unsupported".
  function permissionState() {
    if (!isSupported()) return Promise.resolve("unsupported");
    var p = root.navigator && root.navigator.permissions;
    if (!p || typeof p.query !== "function") return Promise.resolve("prompt");
    return p.query({ name: "window-management" }).then(
      function (r) { return r.state; },
      function () { return "prompt"; }
    );
  }

  var details = null; // one ScreenDetails per page; it updates itself and fires "screenschange"

  // The live ScreenDetails, or null (unsupported, denied, or not yet granted with prompt:false).
  // prompt:false never shows the permission prompt; use it on page load and in open paths.
  function getScreens(opts) {
    var prompt = !!(opts && opts.prompt);
    if (!isSupported()) return Promise.resolve(null);
    if (details) return Promise.resolve(details);
    var gate = prompt ? Promise.resolve("granted") : permissionState();
    return gate.then(function (state) {
      if (state !== "granted") return null;
      return Promise.resolve(root.getScreenDetails()).then(
        function (d) {
          details = d || null;
          return details;
        },
        function () { return null; }
      );
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Pop-ups
  // ---------------------------------------------------------------------------------------------

  // The result of "Test pop-ups": two window.open calls in one click. The first one only needs the click
  // (one popup per user activation); the second one opens only when the site may open pop-ups.
  //   "allowed" | "one" (a click opens one window, pop-ups are blocked) | "blocked" (not even one)
  function popupTestVerdict(first, second) {
    if (first && second) return "allowed";
    return first ? "one" : "blocked";
  }

  // How to allow pop-ups, for the setup dialog and the viewer's notice.
  function popupHelp(origin) {
    return (
      "To allow pop-ups in Chrome or Edge: when a pop-up is blocked, click the blocked pop-up icon at the right end of the address bar " +
      "and choose to always allow pop-ups from this site. Or open Settings > Privacy and security (Edge: Cookies and site permissions) > " +
      "Site settings > Pop-ups and redirects, and add " + (origin || "this site") + " to the allowed list. " +
      "Pop-ups and window management are two separate permissions: allowing window management does not allow pop-ups."
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Windows
  // ---------------------------------------------------------------------------------------------

  function surfaceWindowName(n) {
    return SURFACE_PREFIX + n;
  }

  // The rectangle to place a window in: a section's bounds, a resolved screen entry's live screen, a
  // ScreenDetailed's available area (taskbar excluded), or plain { left, top, width, height }.
  function rectOf(target) {
    if (!target) return null;
    if (target.bounds) return target.bounds;
    if (target.screen && target.screen !== target) return rectOf(target.screen); // a resolved screen entry
    return {
      left: Math.round(num(target.availLeft !== undefined ? target.availLeft : target.left)),
      top: Math.round(num(target.availTop !== undefined ? target.availTop : target.top)),
      width: Math.round(num(target.availWidth !== undefined ? target.availWidth : target.width)),
      height: Math.round(num(target.availHeight !== undefined ? target.availHeight : target.height)),
    };
  }

  // Window features that put a new popup at `target`: a section (its bounds), a bounds rectangle, or a
  // screen (filling its available area).
  function windowFeatures(target) {
    var r = rectOf(target);
    if (!r) return "popup";
    return "popup,left=" + Math.round(num(r.left)) + ",top=" + Math.round(num(r.top)) + ",width=" + Math.round(num(r.width)) + ",height=" + Math.round(num(r.height));
  }

  // Moves an existing window back into its section (or screen). Features only apply to a NEW window, so a
  // window reused by name needs this; the browser allows it for windows this origin opened by script (and
  // for the page itself when it is one). Best effort: returns whether it was asked to.
  function placeWindow(w, target) {
    var r = rectOf(target);
    if (!w || !r) return false;
    try {
      w.moveTo(r.left, r.top);
      w.resizeTo(r.width, r.height);
      return true;
    } catch (e) {
      return false;
    }
  }

  function absoluteUrl(url) {
    try {
      return new URL(url, root.location.href).href;
    } catch (e) {
      return url;
    }
  }

  // Location of a window we may not be allowed to read: its href, or null.
  function hrefOf(w) {
    try {
      return String(w.location.href);
    } catch (e) {
      return null;
    }
  }

  // Mirrors this tab's reading sessionStorage keys into a same-origin window (a reused window keeps
  // whatever it had from an earlier study; a new one got a copy at creation, possibly older).
  function copySession(w) {
    var from;
    var to;
    try {
      from = root.sessionStorage;
      to = w.sessionStorage;
    } catch (e) {
      return;
    }
    if (!from || !to) return;
    SESSION_KEYS.forEach(function (k) {
      try {
        var v = from.getItem(k);
        if (v === null || v === undefined) to.removeItem(k);
        else to.setItem(k, v);
      } catch (e) {
        /* storage blocked in one of them: the viewer falls back to its own state */
      }
    });
  }

  // window.open by name; a window that already existed (anything but a fresh about:blank) is moved back
  // into `target`. Returns the window or null when blocked.
  function openPlaced(name, target) {
    var w = null;
    try {
      w = root.open("", name, windowFeatures(target)) || null;
    } catch (e) {
      w = null;
    }
    if (w && hrefOf(w) !== "about:blank") placeWindow(w, target);
    return w;
  }

  // The resolved station from the last call that had one (openViewer without a station argument uses it).
  var lastStation = null;

  // Gets (or creates, in the primary section) the primary viewer window without navigating it: an existing
  // window is moved back into the primary section and otherwise untouched, a new one is about:blank. Call
  // it synchronously in the click/key handler when the URL is only known after an await (Read next claims
  // first), then pass the window to openViewer. Returns null when the popup was blocked.
  function reserveViewer(station) {
    if (station) lastStation = station;
    var st = station || lastStation;
    var w = openPlaced(PRIMARY_WINDOW, st && st.primary ? st.primary : null);
    // The viewer set comes to the front now, within the click (#706): an existing primary names its
    // secondary windows (its page is still there), a new one is just focused.
    if (w) focusStationWindows(w);
    return w;
  }

  // Closes a reserved window that was never used (nothing to read, the claim failed), but only when it is
  // still the fresh about:blank one reserveViewer created: an existing viewer window is never closed.
  function releaseViewer(w) {
    if (!w) return false;
    try {
      if (w.closed || hrefOf(w) !== "about:blank") return false;
      w.close();
      return true;
    } catch (e) {
      return false;
    }
  }

  // The parameters that say which study a viewer window shows and in which reading context (#998). `t0` (the
  // click's timestamp), `src` and anything else don't make it a different view.
  var SAME_VIEW_PARAMS = ["studyinstanceuid", "rs", "rg", "ro", "pr"];

  // True when `href` (a window's current location) is viewer.html on the same study and reading context as `url`.
  // A `url` with `ref` (a report's smart reference, `?ref=<reportId>:<refId>`) asks the viewer to go to that reference,
  // which only its load does (ViewerReporting.openDeepLink), so it is never the same view.
  function isSameViewerView(href, url) {
    if (!href || href === "about:blank") return false;
    try {
      var a = new URL(href);
      var b = new URL(absoluteUrl(url));
      if (b.searchParams.has("ref")) return false;
      if (a.origin !== b.origin || a.pathname !== b.pathname || a.pathname.split("/").pop() !== "viewer.html") return false;
      return SAME_VIEW_PARAMS.every(function (k) {
        return (a.searchParams.get(k) || "") === (b.searchParams.get(k) || "");
      });
    } catch (e) {
      return false;
    }
  }

  // Worklist: opens (or reuses, by name) the primary viewer window and navigates it to `url`. A new window
  // is placed in the primary section; an existing one is moved back into it.
  // station: a resolve() result (default: the last one passed here). reserved: a window from
  // reserveViewer() to use instead of opening one now. Returns the window, or null when the popup was
  // blocked (the caller then navigates its own tab and says how to allow pop-ups). A window already showing
  // that study in the same reading context is only brought to the front, not reloaded (#998).
  function openViewer(url, station, reserved) {
    var w;
    if (reserved && !reserved.closed) {
      w = reserved;
      if (hrefOf(w) !== "about:blank") placeWindow(w, (station || lastStation || {}).primary);
      // Again after the await that followed the reservation (best effort; the reservation's click did it
      // with the user activation). Before navigating: the page still there names its secondary windows.
      focusStationWindows(w);
    } else {
      w = reserveViewer(station); // focuses the set (#706)
    }
    if (!w) return null;
    copySession(w);
    // Already there (the set was focused above): a reload would only throw away its state. Its other windows go back
    // into their sections, as the reload's re-adoption would have put them (the primary already was, by reserveViewer).
    if (isSameViewerView(hrefOf(w), url)) {
      replaceSurfaceWindows(w, station || lastStation);
      return w;
    }
    try {
      w.location.href = absoluteUrl(url);
    } catch (e) {
      return null;
    }
    return w;
  }

  // Each open secondary / report window of the viewer page in `primary` back in its section (#998): surface n in
  // secondaries[n - 1], the report window in the report section. Only windows that are open; none is created.
  function replaceSurfaceWindows(primary, st) {
    if (!st) return;
    surfaceWindowsOf(primary).forEach(function (sw) {
      var name;
      try {
        name = sw.name;
      } catch (e) {
        return;
      }
      var target = null;
      if (name === REPORT_WINDOW) target = st.report;
      else if (typeof name === "string" && name.indexOf(SURFACE_PREFIX) === 0) target = (st.secondaries || [])[Number(name.slice(SURFACE_PREFIX.length)) - 1];
      if (target) placeWindow(sw, target);
    });
  }

  // The secondary windows (and the report window, #811) of the viewer page in `primary` (its
  // sbViewerOwner.surfaceWindows(), #706), the open
  // ones only; [] while that page is loading, closed or unreadable. Never window.open("", name): that would
  // create a blank window for a name that is not open.
  function surfaceWindowsOf(primary) {
    try {
      var owner = primary && !primary.closed ? primary.sbViewerOwner : null;
      var list = owner && typeof owner.surfaceWindows === "function" ? owner.surfaceWindows() : [];
      return (list || []).filter(function (w) {
        try {
          return !!w && !w.closed;
        } catch (e) {
          return false;
        }
      });
    } catch (e) {
      return [];
    }
  }

  // Brings every viewer window to the front (#706: a set behind other apps comes back with the next study):
  // the secondary windows first, the primary last, so it ends on top with the focus. Call it in the click
  // (focus() of another window needs the user activation). Returns the windows in the order focused.
  function focusStationWindows(primary) {
    var order = surfaceWindowsOf(primary);
    if (primary) order.push(primary);
    var done = [];
    order.forEach(function (w) {
      try {
        if (w.closed) return;
        w.focus();
        done.push(w);
      } catch (e) {
        /* closed or mid-navigation: best effort */
      }
    });
    return done;
  }

  // Owner viewer (#679): opens (or reuses) secondary window n at `target` (a resolved section, a
  // ScreenDetailed, or a resolved screen entry). A reused window is moved back into it. A window that is
  // not already on viewer-surface.html (a new about:blank, or one the user navigated away) is sent there.
  // Returns the window, or null when blocked.
  function openSurface(n, target) {
    return openPage(surfaceWindowName(n), target, SURFACE_PAGE);
  }

  // Owner viewer (#811): opens (or reuses) the report window `sb-report` at `target` (the resolved report
  // section), exactly as openSurface: a reused window is moved back into it, one not on report-window.html is
  // sent there. Returns the window, or null when blocked.
  function openReportWindow(target) {
    return openPage(REPORT_WINDOW, target, REPORT_PAGE);
  }

  // window.open by name at `target`, then on `page` (a window already on it is left alone: re-adoption).
  function openPage(name, target, page) {
    var w = openPlaced(name, target);
    if (!w) return null;
    var href = hrefOf(w);
    var onPage = false;
    if (href) {
      try {
        onPage = new URL(href).pathname.split("/").pop() === page;
      } catch (e) {
        onPage = false;
      }
    }
    if (!onPage) {
      try {
        w.location.href = absoluteUrl(page);
      } catch (e) {
        return null;
      }
    }
    return w;
  }

  // The main window (#700): the worklist tab that opened this viewer window and orchestrates it, or null
  // when there is none, it was closed, or it cannot be read (another origin). A primary viewer is always
  // opened by the main window (openViewer), so it is the opener.
  function mainWindowFor(win) {
    var w = win && win.opener;
    if (!w) return null;
    try {
      if (w.closed) return null;
      void w.location.href; // throws for another origin
      return w;
    } catch (e) {
      return null;
    }
  }

  // Whether the main window was closed (#706: closing the worklist closes every viewer window). `main` is the
  // viewer's `window.opener` as read when its page loaded: Chrome sets `opener` to null once the opener is
  // closed, but a reference kept from before reports `closed === true`. Only that counts: an opener that
  // navigates (the worklist reloaded, or gone to another page) keeps `closed` false, and no opener is not a close.
  function mainWindowClosed(main) {
    if (!main) return false;
    try {
      return main.closed === true;
    } catch (e) {
      return false;
    }
  }

  // Whether a page in `win` is a viewer window the main window opened (#700): no SafeBridge navbar (the toolbar
  // row with the patient details at the top, #706), closed again with the main window's session. Pure apart from reading
  // `win`: the primary viewer window by name. A viewer in any other window (no station, or the same-tab fallback)
  // keeps its full navbar.
  function isChromeless(win) {
    return !!win && win.name === PRIMARY_WINDOW;
  }

  // The centre of a window in screen coordinates (the space ScreenDetailed's left/top use).
  function windowCentre(win) {
    var w = win || {};
    var x = w.screenX !== undefined ? w.screenX : w.screenLeft;
    var y = w.screenY !== undefined ? w.screenY : w.screenTop;
    return { x: num(x) + num(w.outerWidth) / 2, y: num(y) + num(w.outerHeight) / 2 };
  }

  // The section (of sections()) that contains point {x, y} - for the setup's "this window" marker: the
  // section the main window's centre is in. A point outside every section's available area (on a taskbar,
  // between screens) gets the nearest section; null without sections or a point.
  function sectionAt(secs, point) {
    if (!secs || !secs.length || !point) return null;
    var best = null;
    var bestDist = Infinity;
    for (var i = 0; i < secs.length; i++) {
      var b = secs[i] && secs[i].bounds;
      if (!b) continue;
      var dx = Math.max(b.left - point.x, 0, point.x - (b.left + b.width));
      var dy = Math.max(b.top - point.y, 0, point.y - (b.top + b.height));
      // Inside: dx = dy = 0. Half-open on the right/bottom edge so a point on a split line is in one half.
      var inside = point.x >= b.left && point.x < b.left + b.width && point.y >= b.top && point.y < b.top + b.height;
      var dist = inside ? -1 : dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        best = secs[i];
      }
    }
    return best;
  }

  // ---------------------------------------------------------------------------------------------
  // Closing the station's windows (#700)
  // ---------------------------------------------------------------------------------------------
  // Logout, switching org or an ended session in the main window closes every viewer window it opened.
  // Two ways, because a main window that was reloaded since opening them has no references left (and
  // window.open("", name) would create blank windows instead of finding closed ones): the references it
  // still holds, and a message on the BroadcastChannel CHANNEL that the primary viewer and the surface
  // pages listen to and then close themselves (window.close() works for windows opened by script).
  // The primary viewer uses the same call when a window of the set was closed (#706: the user closed a
  // secondary window, or the main window is gone).

  var CHANNEL = "sb-station";

  // Closes the windows in `windows` that are still open (a viewer page's sbStationClose first, which also
  // closes its secondary windows) and broadcasts { type: "close" }. win: the window to broadcast from
  // (default this one). Returns how many windows it closed directly.
  function closeStationWindows(windows, win) {
    var closed = 0;
    (windows || []).forEach(function (w) {
      try {
        if (!w || w.closed) return;
        if (typeof w.sbStationClose === "function") w.sbStationClose();
        else w.close();
        closed++;
      } catch (e) {
        /* already gone or another origin */
      }
    });
    var from = win || root;
    try {
      if (from && typeof from.BroadcastChannel === "function") {
        var ch = new from.BroadcastChannel(CHANNEL);
        ch.postMessage({ type: "close" });
        ch.close();
      }
    } catch (e) {
      /* no channel: the references above are all we have */
    }
    return closed;
  }

  // Viewer side: calls onClose() when the main window broadcasts { type: "close" }. Returns the channel
  // (or null without BroadcastChannel).
  function listenForClose(win, onClose) {
    if (!win || typeof win.BroadcastChannel !== "function") return null;
    try {
      var ch = new win.BroadcastChannel(CHANNEL);
      ch.onmessage = function (ev) {
        if (ev && ev.data && ev.data.type === "close") onClose();
      };
      return ch;
    } catch (e) {
      return null;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Dictation settings (#811, docs/diagnostic-reporting.md 7.2): per workstation, localStorage `sb-dictation`
  //   { v: 1, micDeviceId, micLabel, pushToTalk, devices: { "<vid:pid>": { buttonMap } } }
  // The setup dialog edits the microphone and push-to-talk; the device maps belong to the dictation client
  // (js/reporting/dictation-devices.js). A write keeps every field it does not set.
  // ---------------------------------------------------------------------------------------------

  var DICTATION_VERSION = 1;

  function emptyDictation() {
    return { v: DICTATION_VERSION, micDeviceId: "", micLabel: "", pushToTalk: false, devices: {} };
  }

  // Parses a stored value; anything broken or of another version is the defaults. Unknown fields are kept.
  function parseDictation(raw) {
    var v;
    try {
      v = JSON.parse(raw || "null");
    } catch (e) {
      return emptyDictation();
    }
    if (!v || typeof v !== "object" || Array.isArray(v) || v.v !== DICTATION_VERSION) return emptyDictation();
    var out = Object.assign(emptyDictation(), v);
    out.micDeviceId = typeof v.micDeviceId === "string" ? v.micDeviceId : "";
    out.micLabel = typeof v.micLabel === "string" ? v.micLabel : "";
    out.pushToTalk = v.pushToTalk === true;
    out.devices = v.devices && typeof v.devices === "object" && !Array.isArray(v.devices) ? v.devices : {};
    return out;
  }

  // This workstation's dictation settings. Never throws.
  function readDictation() {
    var s = storage();
    if (!s) return emptyDictation();
    try {
      return parseDictation(s.getItem(DICTATION_KEY));
    } catch (e) {
      return emptyDictation();
    }
  }

  // Merges `changes` ({ micDeviceId?, micLabel?, pushToTalk? }) into the stored value (read again first, so a
  // device map the dictation client saved in the meantime is kept). Returns the new value, or null when
  // storage is blocked.
  function writeDictation(changes) {
    var s = storage();
    if (!s) return null;
    var next = readDictation();
    var c = changes || {};
    if (c.micDeviceId !== undefined) next.micDeviceId = String(c.micDeviceId || "");
    if (c.micLabel !== undefined) next.micLabel = String(c.micLabel || "");
    if (c.pushToTalk !== undefined) next.pushToTalk = c.pushToTalk === true;
    try {
      s.setItem(DICTATION_KEY, JSON.stringify(next));
      return next;
    } catch (e) {
      return null;
    }
  }

  var api = {
    STORAGE_KEY: STORAGE_KEY,
    VERSION: VERSION,
    PRIMARY_WINDOW: PRIMARY_WINDOW,
    REPORT_WINDOW: REPORT_WINDOW,
    REPORT_PAGE: REPORT_PAGE,
    DICTATION_KEY: DICTATION_KEY,
    ROLES: ROLES,
    LAYOUTS: LAYOUTS,
    MAX_STATION_PANES: MAX_STATION_PANES,
    CARD_WIDTH_MM: CARD_WIDTH_MM,
    MM_PER_PX_MIN: MM_PER_PX_MIN,
    MM_PER_PX_MAX: MM_PER_PX_MAX,
    SPLITS: SPLITS,
    SPLIT_PRESETS: SPLIT_PRESETS,
    CHANNEL: CHANNEL,
    // pure
    sortScreens: sortScreens,
    screenKey: screenKey,
    fingerprint: fingerprint,
    parseStore: parseStore,
    migrateStation: migrateStation,
    validate: validate,
    validateStructure: validateStructure,
    defaultRoles: defaultRoles,
    sectionBounds: sectionBounds,
    sectionName: sectionName,
    sectionPosition: sectionPosition,
    sizesOf: sizesOf,
    splitKey: splitKey,
    sections: sections,
    setSplit: setSplit,
    setSectionRole: setSectionRole,
    resolve: resolve,
    summary: summary,
    screenMmPerPx: screenMmPerPx,
    validMmPerPx: validMmPerPx,
    mmPerPxFromCard: mmPerPxFromCard,
    windowFeatures: windowFeatures,
    surfaceWindowName: surfaceWindowName,
    popupTestVerdict: popupTestVerdict,
    popupHelp: popupHelp,
    isChromeless: isChromeless,
    windowCentre: windowCentre,
    sectionAt: sectionAt,
    parseDictation: parseDictation,
    // storage
    load: load,
    get: get,
    save: save,
    clear: clear,
    readDictation: readDictation,
    writeDictation: writeDictation,
    // browser
    isSupported: isSupported,
    permissionState: permissionState,
    getScreens: getScreens,
    placeWindow: placeWindow,
    reserveViewer: reserveViewer,
    releaseViewer: releaseViewer,
    openViewer: openViewer,
    isSameViewerView: isSameViewerView,
    openSurface: openSurface,
    openReportWindow: openReportWindow,
    mainWindowFor: mainWindowFor,
    mainWindowClosed: mainWindowClosed,
    surfaceWindowsOf: surfaceWindowsOf,
    focusStationWindows: focusStationWindows,
    closeStationWindows: closeStationWindows,
    listenForClose: listenForClose,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.SBReadingStation = api;
})(typeof window !== "undefined" ? window : globalThis);
