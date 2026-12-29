// The viewer's open shell (docs/viewer.md): the start screen, the pickers and drop zone, the patient
// chooser and the summary of what was not read. DcmnormViewer.start (src/start.js) opens it and builds the viewer over
// the source it resolves with.
//
//   DVLocalShell.open({ setStatus, provider? | source?, studyUid?, onOpenAgain?, offersOpen?, frameIndexCache?,
//     wholeReadMaxBytes?, disc?, sources?, sourceOf? })
//       -> { opened: Promise<{ source, studyUid, provider, pick }>, close() }   (provider: null for a host's source)
//     source: DVStudySource.wasm over a StudyFileProvider (spec section 5.1, src/core/providers/, a module script the page
//     loads first), with its patient chosen; studyUid: that patient's newest study (the others are its priors).
//     provider: read it at once, without the pick screen (a host's own files); else the pickers below make one. A
//     provider that can't be opened rejects `opened` (code "DV_NO_STUDIES" | "DV_PROVIDER_FAILED" |
//     "DV_WORKERS_UNAVAILABLE", cause); a failed pick
//     only shows its message and the pickers again.
//     source: a host's own StudySource, read at once like a provider (an instance, or { kind, options } made by
//     DVStudySource.create): its optional `ready` is waited for (a rejection: DV_PROVIDER_FAILED); a `ready` with
//     { patients } goes through the patient chooser like the WasmSource's; else the study opened is studyUid (default:
//     the newest of source.studies(); none: DV_NO_STUDIES). src/start.js checks its shape first.
//     onOpenAgain: what the top bar's "Open..." does once a study is open (default: reload the page). offersOpen: false
//     leaves the button out.
//     frameIndexCache: passed to DVStudySource.wasm (a FrameIndexCache, or false: no frame-index cache).
//     wholeReadMaxBytes: passed to DVStudySource.wasm (the largest file read whole; default 1 GiB).
//     sources: what the start screen offers (start-sources.js), default the pickers and the drop field. What a source of the
//     page opens is `pick` ({ storage, studyUid } or { provider }, credit?, done(session), failed(error)); sourceOf(pick)
//     makes the StudySource of its storage. One that can't be opened shows its message over the source's panel.
//     close(): removes every listener the shell added and closes a source it is still reading; `opened` then rejects
//     with an AbortError if it had not resolved. The source it resolved with belongs to the caller.
//   DVLocalShell.start(opts) -> open(opts).opened
//
// Opening: "Open folder or disc..." (showDirectoryPicker where present, else <input webkitdirectory>), "Open files..."
// (showOpenFilePicker where present, else <input type=file multiple>: DICOM files and whole slide files - .svs, .tif,
// .ndpi, ...: src/core/index/slide-file.js -, or one .zip / .tgz / .tar), or a drop of
// files or a folder (DataTransferItem.getAsFileSystemHandle in Chromium, webkitGetAsEntry elsewhere). Each becomes a
// provider (DVProviders.providerFor: DirectoryProvider, ZipProvider or FileListProvider). Nothing is uploaded: the files
// are read in this page's workers, and nothing of them is stored but each file's frame index (byte offsets and pixel
// layout, keyed by a hash: src/core/index/frame-index-cache.js).
//
// The start screen fills the viewer's area while no study is open (there is no image to cover). Once a study is open, the
// top bar's "Open..." starts over (src/start.js: the session is closed, then the page reloads: the opened files and
// everything decoded from them are dropped).
//
// The installed app (docs/viewer.md): files the operating system opens with it (the manifest's
// file_handlers: .dcm, .zip, the slide files) arrive through window.launchQueue and open exactly like "Open files...". The service worker
// (app/sw.js, built by scripts/build-site.mjs) is registered when the page names it in
// <meta name="dv-service-worker" content="sw.js">: only the built app does; app/index.html in git leaves it empty.
//
// The patient disc: a disc with VIEWER/DISC.JS on it, which its builder writes and which sets
// window.DV_DISC_CONTENT = {v: 1, discId, fileSetId, volumeId, studies: [{key, date, description, modalities}]}. With it
// the start screen says what the disc holds and which drive to choose ("Choose drive D: (dcmnorm images)", the drive
// from the page's own file:// address), and a chosen folder that isn't this disc is refused before anything is read:
// its DICOMDIR's File-set ID (or its VIEWER/DISC.JS's discId) must be this disc's. A folder with neither (a sub-folder
// such as DICOM/) is read, then kept only if a study in it is one of this disc's (`key` = SHA-256 of its Study Instance
// UID, first 16 hex). Without DISC.JS (another builder's disc, an older one) nothing is checked, as before. The host of
// such a page says with open()'s `disc` what the drive is called (`label`) and where that script is on the disc
// (`script`, from its top: "VIEWER/DISC.JS").
(function (root) {
  "use strict";
  const { t, tn } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");

  // DICOM, archives of it, and the vendor slide files dcmnorm-wasm opens (src/core/index/slide-file.js SLIDE_EXTENSIONS).
  var ACCEPT = ".dcm,.zip,.tgz,.tar,.gz,application/dicom,.svs,.tif,.tiff,.scn,.bif,.ndpi";
  // n files of a skipped kind (sources.js kindOf): "3 viewer program files".
  function skippedText(kind, n) {
    switch (kind) {
      case "viewer": return tn("{n} viewer program file", "{n} viewer program files", n);
      case "pdf": return tn("{n} PDF", "{n} PDFs", n);
      case "image":
      case "photo": return tn("{n} picture", "{n} pictures", n);
      case "os": return tn("{n} system file", "{n} system files", n);
      case "archive": return tn("{n} archive inside an archive", "{n} archives inside archives", n);
      case "other": return tn("{n} other file", "{n} other files", n);
      default: return n + " " + kind;
    }
  }
  // Why a file could not be read (sources.js), in words.
  function reasonText(reason) {
    switch (reason) {
      case "truncated": return t("cut short");
      case "unparseable": return t("not readable as DICOM");
      case "too_big": return t("too large");
      case "missing_uids": return t("missing its UIDs");
      case "pending": return t("still arriving");
      case "storage": return t("storage failed");
      case "not_a_slide": return t("a TIFF picture, not a slide");
      case "slide_unreadable": return t("a slide file that could not be read");
      case "slide_unsupported": return t("a slide format that can't be read yet");
      default: return reason || t("unreadable");
    }
  }

  function $id(id) {
    return DV.byId(id);
  }

  function formatDate(d) {
    return root.DVDateFormat ? root.DVDateFormat.format(d) : d || "";
  }

  function personName(pn) {
    var s = String(pn || "").split("=")[0];
    var parts = s.split("^").map(function (p) { return p.trim(); });
    if (!parts[0]) return parts.slice(1).filter(Boolean).join(" ") || t("(no name)");
    var rest = parts.slice(1).filter(Boolean).join(" ");
    return rest ? parts[0] + ", " + rest : parts[0];
  }

  // "2 files not readable (cut short); skipped: 3 viewer program files, 1 DICOMDIR." or "".
  function summaryText(ready) {
    var out = [];
    var unreadable = (ready && ready.unreadable) || [];
    if (unreadable.length) {
      var why = {};
      unreadable.forEach(function (u) { why[reasonText(u.reason)] = true; });
      out.push(tn("{n} file could not be read ({reasons})", "{n} files could not be read ({reasons})", unreadable.length, { reasons: Object.keys(why).join(", ") }));
    }
    var by = (ready && ready.skipped && ready.skipped.byKind) || {};
    // The patient disc viewer (window.DV_DISC) is picked with the disc it is on: its own files (INDEX.HTM, VIEWER/,
    // README.TXT) are always there and not worth a word.
    var own = root.DV_DISC ? { viewer: true, other: true } : {};
    var parts = Object.keys(by).filter(function (k) { return by[k] > 0 && k !== "dicomdir" && !own[k]; }).map(function (k) { return skippedText(k, by[k]); });
    if (parts.length) out.push(t("not DICOM, skipped: {list}", { list: parts.join(", ") }));
    var conflict = ((ready && ready.warnings) || []).filter(function (w) { return w.code === "study_patient_conflict"; })[0];
    if (conflict) out.push(tn("{n} file left out: their study ID belongs to another patient in these files", "{n} files left out: their study ID belongs to another patient in these files", conflict.count));
    return out.length ? out.join("; ") + "." : "";
  }

  function summaryTitle(ready) {
    var unreadable = (ready && ready.unreadable) || [];
    var lines = unreadable.slice(0, 50).map(function (u) { return u.path + ": " + reasonText(u.reason); });
    if (unreadable.length > 50) lines.push(t("... and {count} more", { count: unreadable.length - 50 }));
    return lines.join("\n");
  }

  // ---- the patient disc: is the chosen folder this disc? ---------------------------------------------------------------

  // AUTORUN.INF's label (scripts/build-disc-viewer.mjs, local/disc/AUTORUN.INF): what Windows Explorer names the drive.
  var DISC_LABEL = "dcmnorm images";
  var DISC_SCRIPT = "VIEWER/DISC.JS";

  // "VIEWER/DISC.JS" -> ["VIEWER", "DISC.JS"]
  function pathParts(path) {
    return String(path).split(/[\\/]/).filter(Boolean);
  }

  // window.DV_DISC_CONTENT if it is one, else null.
  function discContent(value) {
    if (!value || typeof value !== "object" || value.v !== 1) return null;
    if (typeof value.discId !== "string" || typeof value.fileSetId !== "string" || !Array.isArray(value.studies)) return null;
    return value;
  }

  // Where this page is: {drive: "D:"} on Windows (file:///D:/VIEWER/VIEWER.HTM), else {folder: <the disc's mount folder>}
  // (file:///Volumes/DCMNORM/VIEWER/VIEWER.HTM -> "DCMNORM"); {} when it can't tell. The page is beside the disc's script.
  function discLocation(href, script) {
    var m = /^file:\/\/\/([A-Za-z]):[\/]/.exec(String(href || ""));
    if (m) return { drive: m[1].toUpperCase() + ":" };
    var path = /^file:\/\/[^/]*(\/[^?#]*)/.exec(String(href || ""));
    if (!path) return {};
    var parts = path[1].split("/").filter(Boolean).map(function (p) {
      try { return decodeURIComponent(p); } catch (e) { return p; }
    });
    parts.pop(); // the page
    var dirs = pathParts(script || DISC_SCRIPT).slice(0, -1);
    var top = parts.length - dirs.length;
    var same = dirs.every(function (dir, i) { return (parts[top + i] || "").toLowerCase() === dir.toLowerCase(); });
    return top > 0 && same ? { folder: parts[top - 1] } : {};
  }

  // "Choose drive D: (dcmnorm images)" / "Choose the disc DCMNORM".
  function discPrompt(content, where, label) {
    if (where && where.drive) return t("Choose drive {drive} ({label})", { drive: where.drive, label: label || DISC_LABEL });
    return t("Choose the disc {name}", { name: (where && where.folder) || (content && content.volumeId) || label || DISC_LABEL });
  }

  // "MR BRAIN, 2026-12-01; CT CHEST, 2025-11-03" (the label's words: description and date; modalities when no description).
  function discHolds(content) {
    return (content.studies || []).map(function (s) {
      var what = (s && typeof s.description === "string" && s.description.trim()) || (s && Array.isArray(s.modalities) && s.modalities.join("/")) || t("Study");
      return [what, formatDate(s && s.date)].filter(Boolean).join(", ");
    }).join("; ");
  }

  // The File-set ID (0004,1130) of a DICOMDIR's first bytes (Part 10, Explicit VR LE), or null.
  function readFileSetId(bytes) {
    var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
    if (b.length < 140 || String.fromCharCode(b[128], b[129], b[130], b[131]) !== "DICM") return null;
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var LONG = { OB: 1, OW: 1, OF: 1, OD: 1, OL: 1, OV: 1, SQ: 1, SV: 1, UC: 1, UN: 1, UR: 1, UT: 1, UV: 1 };
    var at = 132;
    while (at + 8 <= b.length) {
      var group = dv.getUint16(at, true);
      var element = dv.getUint16(at + 2, true);
      var vr = String.fromCharCode(b[at + 4], b[at + 5]);
      var head = LONG[vr] ? 12 : 8;
      if (at + head > b.length) return null;
      var length = LONG[vr] ? dv.getUint32(at + 8, true) : dv.getUint16(at + 6, true);
      if (group === 0x0004 && element === 0x1130) {
        var value = "";
        for (var i = at + head; i < Math.min(at + head + length, b.length); i += 1) value += String.fromCharCode(b[i]);
        return value.replace(/[\s\u0000]+$/, "").replace(/^\s+/, "");
      }
      if (group > 0x0004 || (group === 0x0004 && element > 0x1130) || length === 0xffffffff) return null;
      at += head + length;
    }
    return null;
  }

  function discIdOfScript(text) {
    var m = /window\.DV_DISC_CONTENT = (\{[^\r\n]*\});/.exec(String(text || ""));
    if (!m) return null;
    try {
      var c = discContent(JSON.parse(m[1]));
      return c ? c.discId : null;
    } catch (e) {
      return null;
    }
  }

  // What was chosen -> {dicomdir: File|null, discScript: File|null} at its top level.
  function topFiles(input, script) {
    var steps = pathParts(script || DISC_SCRIPT);
    var handle = input && input.files;
    if (handle && typeof handle.getFileHandle === "function") {
      var get = function (dir, name) {
        return dir.getFileHandle(name).then(function (h) { return h.getFile(); }, function () { return null; });
      };
      return Promise.all([
        get(handle, "DICOMDIR"),
        steps.slice(0, -1).reduce(function (dir, name) {
          return dir.then(function (d) { return d.getDirectoryHandle(name); });
        }, Promise.resolve(handle)).then(function (d) { return get(d, steps[steps.length - 1]); }, function () { return null; }),
      ]).then(function (found) { return { dicomdir: found[0], discScript: found[1] }; });
    }
    var files = Array.prototype.slice.call((input && input.files) || []);
    var paths = files.map(function (f, i) { return String((input.paths && input.paths[i]) || f.webkitRelativePath || f.name).replace(/\\/g, "/"); });
    // A folder input's paths start with the chosen folder's name: strip it when every path has it.
    var first = paths.length && paths[0].indexOf("/") > 0 ? paths[0].split("/")[0] + "/" : "";
    if (first && paths.every(function (p) { return p.indexOf(first) === 0; })) paths = paths.map(function (p) { return p.slice(first.length); });
    var out = { dicomdir: null, discScript: null };
    paths.forEach(function (p, i) {
      if (/^DICOMDIR$/i.test(p)) out.dicomdir = files[i];
      else if (p.toLowerCase() === steps.join("/").toLowerCase()) out.discScript = files[i];
    });
    return Promise.resolve(out);
  }

  function fileBytes(file, n) {
    var part = n ? file.slice(0, n) : file;
    if (typeof part.arrayBuffer === "function") return part.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(reader.error); };
      reader.readAsArrayBuffer(part);
    });
  }

  // Before reading anything: "match", "other" (not this disc: refuse) or "unknown" (nothing to compare at the top: read,
  // then checkDiscStudies).
  function checkDiscChoice(input, content, script) {
    return topFiles(input, script).then(function (top) {
      if (top.dicomdir) {
        return fileBytes(top.dicomdir, 16384).then(function (buf) {
          return readFileSetId(new Uint8Array(buf)) === content.fileSetId ? "match" : "other";
        });
      }
      if (top.discScript) {
        return fileBytes(top.discScript, 65536).then(function (buf) {
          var text = "";
          var b = new Uint8Array(buf);
          for (var i = 0; i < b.length; i += 1) text += String.fromCharCode(b[i]);
          return discIdOfScript(text) === content.discId ? "match" : "other";
        });
      }
      return "unknown";
    }).catch(function () {
      return "unknown";
    });
  }

  function studyKey(uid) {
    var subtle = root.crypto && root.crypto.subtle;
    if (!subtle) return Promise.resolve(null);
    var text = String(uid || "");
    var bytes = new Uint8Array(text.length);
    for (var i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
    return subtle.digest("SHA-256", bytes).then(function (digest) {
      return Array.prototype.map.call(new Uint8Array(digest).slice(0, 8), function (x) { return (x < 16 ? "0" : "") + x.toString(16); }).join("");
    });
  }

  // After reading a folder without a DICOMDIR: true when one of its studies is this disc's (or the disc gives no keys, or
  // this browser can't hash: nothing to compare, as before).
  function checkDiscStudies(ready, content) {
    var keys = (content.studies || []).map(function (s) { return s && s.key; }).filter(function (k) { return typeof k === "string"; });
    if (!keys.length) return Promise.resolve(true);
    var uids = [];
    ((ready && ready.patients) || []).forEach(function (p) {
      (p.studies || []).forEach(function (s) { uids.push(typeof s === "string" ? s : s && s.studyUid); });
    });
    return Promise.all(uids.map(studyKey)).then(function (found) {
      if (found.some(function (k) { return k === null; })) return true;
      return found.some(function (k) { return keys.indexOf(k) >= 0; });
    });
  }

  function show(id, on) {
    var el = $id(id);
    if (el) el.hidden = !on;
  }

  function setMessage(text, kind) {
    var el = $id("local-start-message");
    if (!el) return;
    el.textContent = text || "";
    el.className = "local-start-message" + (kind ? " " + kind : "");
    el.hidden = !text;
    show("local-start-again", false); // of the message before
  }

  // What went wrong, for the person; an error that a host gets has `diagnostic`'s words, English in every language.
  function diagnostic(err) {
    return err ? err.message || String(err) : "Something went wrong.";
  }
  function errorText(err) {
    if (!err) return t("Something went wrong.");
    if (err.name === "NotAllowedError") return t("The browser did not allow reading those files.");
    return err.message || String(err);
  }

  // A dropped folder elsewhere than Chromium: its entries walked into files (paths kept separately: a File's
  // webkitRelativePath cannot be set).
  function walkEntries(entries) {
    var files = [];
    var paths = [];
    function walk(entry, prefix) {
      if (entry.isFile) {
        return new Promise(function (resolve, reject) {
          entry.file(function (f) { files.push(f); paths.push(prefix + f.name); resolve(); }, reject);
        });
      }
      var reader = entry.createReader();
      function readAll() {
        return new Promise(function (resolve, reject) { reader.readEntries(resolve, reject); }).then(function (batch) {
          if (!batch.length) return;
          return Promise.all(batch.map(function (b) { return walk(b, prefix + entry.name + "/"); })).then(readAll);
        });
      }
      return readAll();
    }
    return Promise.all(entries.map(function (en) { return walk(en, ""); })).then(function () { return { files: files, paths: paths }; });
  }

  // Files the app was launched with (launchQueue, manifest file_handlers) -> onFiles(File[]). The queue holds a launch
  // until a consumer is set, so setting it once the start screen is up loses nothing. false when there is no queue (a
  // browser tab, Firefox).
  function consumeLaunchQueue(queue, onFiles, onError) {
    if (!queue || typeof queue.setConsumer !== "function") return false;
    queue.setConsumer(function (params) {
      var handles = Array.prototype.slice.call((params && params.files) || []).filter(function (h) {
        return h && h.kind === "file" && typeof h.getFile === "function";
      });
      if (!handles.length) return undefined;
      return Promise.all(handles.map(function (h) { return h.getFile(); })).then(function (files) {
        onFiles(files);
      }, function (err) {
        if (typeof onError === "function") onError(err);
      });
    });
    return true;
  }

  // Registers the built app's service worker (the <meta name="dv-service-worker"> the build fills in), scoped to the
  // page's folder. null when the page names none or the browser has no service workers.
  function registerServiceWorker(doc, nav) {
    var meta = doc && doc.querySelector('meta[name="dv-service-worker"]');
    var src = meta && meta.getAttribute("content");
    if (!src || !nav || !nav.serviceWorker || typeof nav.serviceWorker.register !== "function") return null;
    return nav.serviceWorker.register(new URL(src, doc.baseURI).href, { scope: "./" }).catch(function (err) {
      // Offline use is lost, the viewer still works: not an error of the page.
      if (root.console) root.console.warn("dcmnorm Viewer: the offline copy could not be installed:", err && err.message ? err.message : err);
      return null;
    });
  }

  // The provider for what the pickers opened ({files, paths} or {provider}).
  function providerOf(input) {
    if (input.provider) return input.provider;
    var P = root.DVProviders;
    if (!P || typeof P.providerFor !== "function") throw new Error("the viewer needs src/core/providers/index.js (a module script) loaded first");
    return P.providerFor(input.files, input.paths ? { paths: input.paths } : {});
  }

  function closeSource(source) {
    if (source && typeof source.close === "function") source.close();
  }

  // Debug handle (browser tests), beside window.__dvDecodePool: window.__dvSource over the source this shell made last.
  //   stats                                   that source's stats (WasmSource: decodes, frameIndex, routes), or null
  //   decodeForTest(sopInstanceUid, frameIndex) -> Promise<FrameResult>: that frame through the decode worker's frame op
  //                                           (output "pixels", icc "apply"), as the source's _frame gives it
  //   requestLog                              that source's requests in order, { action, sopInstanceUID, frameIndex }
  //                                           (WasmSource.requestLog, turned on here; its last 10000), or []
  var debugSource = null;
  var debugHook = false;
  if (typeof window !== "undefined" && !Object.prototype.hasOwnProperty.call(window, "__dvSource")) {
    debugHook = true;
    Object.defineProperty(window, "__dvSource", {
      configurable: true,
      value: Object.freeze({
        get stats() {
          return debugSource && debugSource.stats ? debugSource.stats : null;
        },
        get requestLog() {
          return debugSource && Array.isArray(debugSource.requestLog) ? debugSource.requestLog : [];
        },
        decodeForTest: function (sopInstanceUid, frameIndex) {
          if (!debugSource || typeof debugSource._decodeForTest !== "function") return Promise.reject(new Error("no local source is open"));
          return debugSource._decodeForTest(sopInstanceUid, frameIndex);
        },
      }),
    });
  }

  // The WasmSource's options from the host's: frameIndexCache (a FrameIndexCache, or false) and wholeReadMaxBytes, when
  // given.
  function wasmOptions(opts, base) {
    if (opts.frameIndexCache !== undefined) base.frameIndexCache = opts.frameIndexCache;
    if (Number(opts.wholeReadMaxBytes) > 0) base.wholeReadMaxBytes = Number(opts.wholeReadMaxBytes);
    return base;
  }

  // A host's source option: the instance, or the one DVStudySource.create makes of { kind, options }.
  function hostSource(spec) {
    if (spec && typeof spec.wsRequest === "function") return spec;
    return DVStudySource.create(spec.kind, spec.options);
  }

  function abortError() {
    var error = new Error("the open screen was closed");
    error.name = "AbortError";
    return error;
  }

  function open(options) {
    var opts = options || {};
    // The host gave what to open (a provider or a source): no pick screen, and a failure rejects `opened`.
    var hosted = !!(opts.provider || opts.source);
    var busy = false;
    var current = null;
    var tried = null; // what was picked last, for "Try again"
    // After close() nothing here writes to the page any more: what still answers then (a picker, the files) finds
    // another session's screen, or none.
    var closed = false;
    var sources = null; // of the start screen (DVStartSources)
    // The buttons, or the panel of the source that is open.
    function showChoice(on) {
      if (sources) sources.show(on);
      else show("local-start-choose", on);
    }
    function setStatus(text) {
      clearTimeout(readingTimer);
      if (!closed && typeof opts.setStatus === "function") opts.setStatus(text);
    }
    // A host's open says nothing of itself unless it is still going after READING_MS (quiet-open): a text that came and
    // went again would be a flash. setStatus() of anything else, opened() and fail() take the timer back.
    var READING_MS = 1000;
    var readingTimer = 0;
    function sayLater(text) {
      clearTimeout(readingTimer);
      readingTimer = setTimeout(function () {
        if (!closed && typeof opts.setStatus === "function") opts.setStatus(text);
      }, READING_MS);
    }
    var settled = false;
    var rejectOpened = null;
    // Every listener added here, for close(): [target, type, fn].
    var listeners = [];
    function listen(target, type, fn) {
      if (!target) return;
      target.addEventListener(type, fn);
      listeners.push([target, type, fn]);
    }
    // The patient disc this page is on (VIEWER/DISC.JS), and where it is.
    var disc = discContent(root.DV_DISC_CONTENT);
    // The phone's layout (layout-state.js), from the start screen on; it stays for the next study of the session, and
    // goes with the viewer's element.
    if (DV.PhoneLayout && DV.root && !(DV.PhoneLayout.current() && DV.PhoneLayout.current().root === DV.root)) DV.PhoneLayout.start({ root: DV.root, win: root });
    var discOf = opts.disc || {};
    var discWhere = disc ? discLocation(root.location && root.location.href, discOf.script) : null;

    // The StudyFileProvider the study is read from (null for a host's source), for `opened`.
    var openedProvider = null;
    var openedPromise = new Promise(function (resolve, reject) {
      rejectOpened = reject;
      function opened(source, ready, patient, pick) {
        if (closed) return;
        var studyUid = (pick ? pick.studyUid : opts.source && opts.studyUid) || "";
        if (!studyUid && typeof source.studies === "function") {
          var studies = source.studies();
          studyUid = studies.length ? studies[0].studyUid : "";
        }
        if (!studyUid) {
          var none = patient ? t("No study of this patient could be opened.") : t("The source has no study to open.");
          show("local-start", true);
          setStatus(""); // and the reading text that was to come (sayLater)
          setMessage(none, "error");
          hostFailed("DV_NO_STUDIES", null, none);
          return;
        }
        DV.root.classList.add("local-opened");
        show("local-start", false);
        show("local-btn-open", opts.offersOpen !== false);
        var summary = summaryText(ready);
        var label = $id("local-files-status");
        if (label && summary) {
          label.textContent = (ready.unreadable && ready.unreadable.length ? tn("{n} file unreadable", "{n} files unreadable", ready.unreadable.length) : t("Some files skipped"));
          label.title = summary + (summaryTitle(ready) ? "\n\n" + summaryTitle(ready) : "");
          label.hidden = false;
        }
        api.source = source;
        api.patient = patient;
        current = null; // the caller's now
        settled = true;
        if (sources) sources.close();
        setStatus("");
        resolve({ source: source, studyUid: studyUid, provider: openedProvider, pick: pick || null });
      }

      function choosePatient(source, ready, pick) {
        var list = $id("local-patient-list");
        list.textContent = "";
        ready.patients.forEach(function (p) {
          var button = document.createElement("button");
          button.type = "button";
          button.className = "local-patient";
          button.setAttribute("data-patient-key", p.patientKey);
          var name = document.createElement("span");
          name.className = "local-patient-name";
          name.textContent = personName(p.name);
          var id = document.createElement("span");
          id.className = "local-patient-id";
          id.textContent = p.id ? t("ID {id}", { id: p.id }) : t("No patient ID");
          var studies = document.createElement("span");
          studies.className = "local-patient-studies";
          studies.textContent = p.studies.map(function (s) {
            return [formatDate(s.date), s.modalities.join("/"), s.description].filter(Boolean).join(" ");
          }).join(" · ");
          var count = document.createElement("span");
          count.className = "local-patient-count";
          count.textContent = tn("{n} study", "{n} studies", p.studies.length);
          button.appendChild(name);
          button.appendChild(id);
          button.appendChild(count);
          button.appendChild(studies);
          button.addEventListener("click", function () {
            if (closed) return;
            source.selectPatient(p.patientKey);
            opened(source, ready, p, pick);
          });
          list.appendChild(button);
        });
        // The reader's choice: the start screen, a host's open or not (quiet-open is for what needs nobody).
        show("local-start", true);
        showChoice(false);
        show("local-start-progress", false);
        show("local-patient-chooser", true);
        var summary = summaryText(ready);
        setMessage(summary, summary ? "info" : "");
        setStatus(t("Choose a patient"));
      }

      function notThisDisc(source) {
        closeSource(source);
        if (closed) return;
        current = null;
        busy = false;
        show("local-start-progress", false);
        showChoice(true);
        setMessage(t("That's not this disc. {prompt}.", { prompt: discPrompt(disc, discWhere, discOf.label) }), "error");
        setStatus(t("Ready"));
      }

      function begin(input) {
        if (busy || !input || closed) return;
        if (!disc || input.pick) return read(input, false);
        busy = true;
        setMessage("");
        checkDiscChoice(input, disc, discOf.script).then(function (verdict) {
          if (verdict === "other") return notThisDisc(null);
          busy = false;
          read(input, verdict !== "match");
        });
      }

      function read(input, checkStudies) {
        if (busy || !input || closed) return;
        busy = true;
        tried = input;
        setMessage("");
        showChoice(false);
        if (hosted) show("local-start", false); // Try again: the viewer as it was, quiet, while it is opened again
        show("local-start-progress", true);
        var progress = $id("local-start-progress-text");
        var pick = input.pick || null;
        var reading = input.source || pick ? t("Opening the study...") : t("Reading the files...");
        progress.textContent = reading;
        if (hosted) sayLater(reading);
        else setStatus(reading);
        var source;
        try {
          if (input.source || (pick && pick.storage)) {
            source = pick ? opts.sourceOf(pick) : hostSource(input.source);
            openedProvider = null;
          } else {
            openedProvider = providerOf(input);
            source = DVStudySource.wasm(wasmOptions(opts, { provider: openedProvider }));
          }
        } catch (error) {
          fail(error, "", "", "", pick);
          return;
        }
        current = source;
        debugSource = source;
        if (debugHook && source && source.requestLog === null) source.requestLog = [];
        var startedAt = Date.now();
        if (typeof source.on === "function") source.on("progress", function (p) {
          if (!p) return;
          // The viewer's own decoder, on a line where that takes time.
          if (p.phase === "load") {
            if (p.isDone) progress.textContent = reading;
            else if (Date.now() - startedAt > 1000) {
              progress.textContent = t("Loading the viewer... {size} MB", { size: (p.bytes / 1e6).toFixed(1) });
            }
          } else if (p.phase === "index" && p.total) progress.textContent = t("Reading the files... {percent}%", { percent: Math.round((100 * (p.done || 0)) / p.total) });
          else if (p.files) progress.textContent = tn("Looking at the files... {n} file", "Looking at the files... {n} files", p.files);
        });
        var whenReady = source.ready && typeof source.ready.then === "function" ? source.ready : Promise.resolve(null);
        whenReady.then(function (ready) {
          if (closed) return;
          // A host's source with no patient list of its own: its study is the one asked for.
          if ((input.source || (pick && pick.storage)) && !(ready && Array.isArray(ready.patients))) return opened(source, ready, null, pick);
          if (!ready.patients.length) {
            closeSource(source);
            current = null;
            var summary = summaryText(ready);
            fail(null, t("No DICOM studies were found there.") + (summary ? " " + summary.charAt(0).toUpperCase() + summary.slice(1) : ""), "DV_NO_STUDIES", "No DICOM studies were found there.", pick);
            return;
          }
          var go = function () {
            if (closed) return;
            if (ready.patients.length === 1) opened(source, ready, ready.patients[0], pick);
            else choosePatient(source, ready, pick);
          };
          if (!checkStudies) return go();
          return checkDiscStudies(ready, disc).then(function (ours) {
            if (ours) go();
            else notThisDisc(source);
          });
        }, function (error) {
          closeSource(source);
          current = null;
          fail(error, "", "", "", pick);
        });
      }

      // A host's provider (opts.provider) that can't be opened: `opened` rejects with a coded Error (code
      // "DV_NO_STUDIES" or "DV_PROVIDER_FAILED", cause: the error), so the host is told; the page keeps the message.
      function hostFailed(code, error, shown, text) {
        if (!hosted || settled || closed) return;
        settled = true;
        // A storage's errors are the host's own: it gets them as they are.
        if (opts.keepsErrors && error) return reject(error);
        var failure = new Error(DVI18n.translating() ? text || diagnostic(error) : shown, error ? { cause: error } : undefined);
        failure.code = code;
        reject(failure);
      }

      // The pickers' path: the message and the pickers again (`opened` waits for a successful pick). The provider
      // path: the message, and `opened` rejects (hostFailed).
      function fail(error, text, code, english, pick) {
        if (closed) return;
        busy = false;
        // The viewer's own workers didn't start, or two of them failed: not the fault of what was opened, or of its
        // provider. What went wrong there is the error's cause.
        var noWorkers = !!error && error.code === "DV_WORKERS_UNAVAILABLE";
        var workerFailed = !text && !!error && error.code === "LOCAL_WORKER_FAILED";
        var isStorage = !!(pick && pick.storage);
        var message = text || (opts.source || isStorage
          ? t("The study could not be opened: {error}", { error: errorText(error) })
          : t("The files could not be read: {error}", { error: errorText(error) }));
        if (noWorkers) {
          message = t("The viewer's own files could not be loaded. Check the connection, then try again.");
        } else if (workerFailed) {
          message = t("The viewer stopped while it read the files ({error}).", { error: errorText(error) });
        }
        if (noWorkers || workerFailed) console.warn("[viewer] " + diagnostic(error));
        show("local-start-progress", false);
        if (hosted) show("local-start-choose", false);
        else showChoice(true);
        show("local-start", true);
        setMessage(message, "error");
        setStatus(hosted ? "" : t("Ready")); // the pickers are
        var ownFault = noWorkers || workerFailed;
        // Where the same may go well the next time. A storage that refuses the study, or hasn't got it, has said its
        // last word.
        var mayPass = ownFault || ((!!opts.keepsErrors || isStorage) && !!error && (!error.code || error.code === "DV_STORAGE_FAILED"));
        show("local-start-again", mayPass && (hosted ? typeof opts.onTryAgain === "function" : !!tried));
        hostFailed(code || (ownFault ? "DV_WORKERS_UNAVAILABLE" : "DV_PROVIDER_FAILED"), error, message, english);
        if (pick) pick.failed(error || Object.assign(new Error(english || message), { code: code }));
      }

      // ---- pickers ---------------------------------------------------------------------------------------------------

      var folderInput = $id("local-input-folder");
      var filesInput = $id("local-input-files");
      filesInput.setAttribute("accept", ACCEPT);
      function fromInput(event) {
        var files = Array.prototype.slice.call(event.target.files || []);
        event.target.value = "";
        if (files.length) begin({ files: files.length === 1 ? [files[0]] : files });
      }
      listen(folderInput, "change", fromInput);
      listen(filesInput, "change", fromInput);

      // Set once the directory picker refused a folder: from then on the button opens the classic folder picker directly.
      var directoryPickerRefused = false;
      listen($id("local-btn-folder"), "click", function () {
        if (typeof root.showDirectoryPicker === "function" && !directoryPickerRefused) {
          // A disc's own id: the picker reopens where the last disc was chosen (Chromium keeps one place per id).
          root.showDirectoryPicker({ id: disc ? "dv-disc" : "dv-local-viewer", mode: "read" }).then(function (handle) {
            begin({ files: handle });
          }, function (err) {
            if (closed || (err && err.name === "AbortError")) return; // closed the picker
            // Chromium refuses some folders (a drive root it takes for system files): the classic picker may take it.
            // The click that opened the picker may be too long ago for the browser to open another one now, so the
            // next click of the button opens the classic picker, and the page says so.
            directoryPickerRefused = true;
            setMessage(t("The browser would not open that folder this way. Click the button again to choose it with the other folder picker."), "info");
            folderInput.click();
          });
        } else {
          folderInput.click();
        }
      });

      listen($id("local-btn-files"), "click", function () {
        if (typeof root.showOpenFilePicker === "function") {
          root.showOpenFilePicker({
            id: "dv-local-viewer",
            multiple: true,
            excludeAcceptAllOption: false,
            types: [{ description: t("DICOM files, archives and slide files"), accept: { "application/dicom": [".dcm"], "application/zip": [".zip"], "application/gzip": [".tgz", ".gz"], "application/x-tar": [".tar"], "image/tiff": [".svs", ".tif", ".tiff", ".scn", ".bif", ".ndpi"] } }],
          }).then(function (handles) {
            return Promise.all(handles.map(function (h) { return h.getFile(); }));
          }).then(function (files) {
            if (files.length) begin({ files: files });
          }, function (err) {
            if (closed || (err && err.name === "AbortError")) return;
            filesInput.click();
          });
        } else {
          filesInput.click();
        }
      });

      // ---- drop ------------------------------------------------------------------------------------------------------

      var takesDrops = function () { return !!sources && sources.has("drop"); };
      var zone = $id("local-start");
      listen(zone, "dragover", function (event) {
        event.preventDefault();
        if (!busy && takesDrops()) $id("local-drop").classList.add("over");
      });
      listen(zone, "dragleave", function (event) {
        if (event.target === zone || !zone.contains(event.relatedTarget)) $id("local-drop").classList.remove("over");
      });
      listen(zone, "drop", function (event) {
        event.preventDefault();
        $id("local-drop").classList.remove("over");
        if (busy || !takesDrops()) return;
        var dt = event.dataTransfer;
        var items = Array.prototype.slice.call((dt && dt.items) || []).filter(function (i) { return i.kind === "file"; });
        if (items.length && typeof items[0].getAsFileSystemHandle === "function") {
          Promise.all(items.map(function (i) { return i.getAsFileSystemHandle(); })).then(function (handles) {
            handles = handles.filter(Boolean);
            if (handles.length === 1 && handles[0].kind === "directory") return begin({ files: handles[0] });
            return Promise.all(handles.filter(function (h) { return h.kind === "file"; }).map(function (h) { return h.getFile(); })).then(function (files) {
              if (files.length) begin({ files: files });
            });
          }).catch(function (err) { fail(err, t("Could not open what was dropped: {error}", { error: errorText(err) })); });
          return;
        }
        var entries = items.map(function (i) { return typeof i.webkitGetAsEntry === "function" ? i.webkitGetAsEntry() : null; }).filter(Boolean);
        if (entries.length && entries.some(function (en) { return en.isDirectory; })) {
          walkEntries(entries).then(function (found) {
            begin({ files: found.files, paths: found.paths });
          }).catch(function (err) { fail(err, t("Could not open what was dropped: {error}", { error: errorText(err) })); });
          return;
        }
        var files = Array.prototype.slice.call((dt && dt.files) || []);
        if (files.length) begin({ files: files });
      });
      // What is dropped elsewhere on the viewer, and a file dropped where the page has nothing, must not navigate away.
      // The page's own elements keep their drops.
      var keep = function (event) {
        var el = DV.eventElement(event);
        var types = (event.dataTransfer && event.dataTransfer.types) || [];
        if (el && (DV.root.contains(el) || Array.prototype.indexOf.call(types, "Files") >= 0)) event.preventDefault();
      };
      listen(document, "dragover", keep);
      listen(document, "drop", keep);

      listen($id("local-start-again"), "click", function () {
        if (hosted) opts.onTryAgain();
        else begin(tried);
      });

      // ---- the top bar ----------------------------------------------------------------------------------------------

      var onOpenAgain = typeof opts.onOpenAgain === "function" ? opts.onOpenAgain : function () { root.location.reload(); };
      listen($id("local-btn-open"), "click", function () { onOpenAgain(); });
      if (opts.source) $id("local-btn-open").title = t("Open another study");
      listen(root, "pagehide", function () {
        closeSource(current);
      });

      if (hosted) {
        // A host's own files or source: read at once, no pick screen, and no start screen either (quiet-open): the
        // viewer is there at once as it will be, its panes black until their images come together. The start screen
        // comes only to say that the study couldn't be opened.
        show("local-start", false);
        show("local-start-choose", false);
        read(opts.source ? { source: opts.source } : { provider: opts.provider }, false);
        return;
      }
      show("local-start", true);
      sources = root.DVStartSources.open({
        sources: opts.sources,
        onOpen: function (given) {
          if (busy || closed) return Promise.reject(abortError());
          return new Promise(function (done, failed) {
            begin({ provider: given.provider, pick: Object.assign({}, given, { done: done, failed: failed }) });
          });
        },
        onPanel: function () { setMessage(""); },
        onError: function (error) {
          console.error("[viewer] a source of the start screen could not be shown:", error);
          setMessage(errorText(error), "error");
        },
      });
      showChoice(true);
      setStatus(root.DVStartSources.hasOthers(opts.sources) ? t("Ready") : t("Open studies from this computer"));
      if (disc) {
        var choose = $id("local-start-choose");
        var holds = document.createElement("p");
        holds.id = "disc-holds";
        holds.className = "local-disc-holds";
        holds.textContent = t("This disc holds: {list}.", { list: discHolds(disc) || t("medical images") });
        var where = document.createElement("p");
        where.id = "disc-where";
        where.className = "local-disc-where";
        where.textContent = discPrompt(disc, discWhere, discOf.label) + ".";
        if (choose) {
          choose.insertBefore(where, choose.firstChild);
          choose.insertBefore(holds, where);
        }
      }

      // ---- launched with files (the installed app; after the start screen is up, a launch replaces its buttons) -------

      consumeLaunchQueue(root.launchQueue, function (files) {
        if (closed) return;
        // launch_handler navigate-existing reloads the app window onto a new launch, so a fresh page normally gets it;
        // a launch that still lands on a busy page (no navigate support) is refused rather than mixed in.
        if (busy) {
          setStatus(t("Already showing files: use Open... to open others"));
          return;
        }
        begin({ files: files });
      }, function (err) {
        fail(err);
      });
      registerServiceWorker(root.document, root.navigator);

    });

    return {
      opened: openedPromise,
      close: function () {
        if (closed) return;
        closed = true;
        listeners.forEach(function (l) { l[0].removeEventListener(l[1], l[2]); });
        listeners.length = 0;
        if (sources) sources.close();
        closeSource(current);
        current = null;
        api.source = api.patient = debugSource = null;
        if (!settled && rejectOpened) rejectOpened(abortError());
      },
    };
  }

  function start(options) {
    return open(options).opened;
  }

  var api = {
    open: open,
    start: start,
    source: null,
    patient: null,
    summaryText: summaryText,
    personName: personName,
    consumeLaunchQueue: consumeLaunchQueue,
    registerServiceWorker: registerServiceWorker,
    disc: { DISC_LABEL: DISC_LABEL, content: discContent, location: discLocation, prompt: discPrompt, holds: discHolds, readFileSetId: readFileSetId, discIdOfScript: discIdOfScript, checkChoice: checkDiscChoice, checkStudies: checkDiscStudies, studyKey: studyKey },
  };
  root.DVLocalShell = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
