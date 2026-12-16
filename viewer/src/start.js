// DcmnormViewer: starts the viewer over the markup and scripts mount() (src/index.js) put on the page; a host calls
// mount(), which passes its options on. DV.DcmnormViewer is the viewer's own name for it. A classic script, loaded
// after viewer-main.js; Node tests load it through the module.exports guard.
//
//   DcmnormViewer.start({ storage? | provider? | source?, studyUid?, sink?, plugins?, branding?, frameIndexCache?, wholeReadMaxBytes? })
//       -> Promise<{ close(): Promise<void>, opened, supported, on }>
//     storage   a host's StudyStorage (docs/viewer-host-contract.md section 3; mount has checked it) with the studyUid to
//               open: a source of the kind "storage" over it. `opened` resolves once the study is laid out, and rejects
//               with what the storage's open() rejected with. onRevoked(reason) is called when the storage takes the
//               study back, for the caller to close the session at once.
//     provider  a StudyFileProvider (spec section 5.1, src/core/providers/): opened at once, without the pick screen.
//               Without a provider or a source the open screen is shown (pickers, drop, launch queue).
//     source    a host's own StudySource (src/viewer/study-source.js), opened at once like a provider: an instance (it has
//               wsRequest), or { kind, options } made by DVStudySource.create(kind, options) for a kind the host
//               registered (DVStudySource.register). Its optional `ready` promise is waited for (a rejection is
//               DV_PROVIDER_FAILED); a `ready` that resolves to { patients } (the WasmSource's) goes through the patient
//               chooser, else the study opened is `studyUid`. provider and source together, a source that is neither
//               shape, or an unregistered kind reject start() with a TypeError.
//     studyUid  with a source: the study to open (default: the newest of source.studies(), if it has that method).
//     sink      the write seam's StudySink (spec section 5.3), DcmnormViewer.sink(): an object is the host's own, null is
//               none. Left out: with an opened provider (the pickers or a host provider) DVSinks.defaultSinkFor(provider) (a
//               DirectorySink over the opened folder when the browser can write files, else a DownloadSink), chosen once
//               the study is open; with a host source, none. DcmnormViewer.identity() is plugins.identity, else the local
//               one (DVIdentity.local).
//     plugins   { protocolStore?, registrationStore?, reporting?, identity? } (spec section 5.4): the viewer's can()
//               gating (viewer-main.js studySourceCan) is true for a plugin the host gave.
//               protocolStore replaces the localStorage protocol store: the methods of DVHangingProtocols.createStore()
//               (hanging-protocol-client.js): load, refresh, list, save, update, remove, reorder, on.
//               registrationStore replaces the page's memory registration store and offers "Save registration to
//               study": list, save, remove, store, each resolving { status, body } (registration-controller.js).
//     branding  a Partial<Branding> (src/viewer/branding.js) applied to the viewer's markup.
//     frameIndexCache  passed to DVStudySource.wasm: a FrameIndexCache (src/core/index/frame-index-cache.js), or false
//               (no frame-index cache); default: the IndexedDB one.
//     wholeReadMaxBytes  passed to DVStudySource.wasm: the largest file read whole (no frame index: no File Meta,
//               deflated, frames that can't be located), default 1 GiB; a host on a small-memory device lowers it.
//   The session: close() closes the open screen (its listeners) and the viewer over the opened source (its decode pool
//   terminated, its listeners removed); `opened` resolves with { studyUid } once a study is open, and rejects with an
//   AbortError if the session is closed first. With a provider or a source, `opened` also rejects when it can't be opened, with an
//   Error whose `code` is "DV_NO_STUDIES" (no study in it could be opened) or "DV_PROVIDER_FAILED" (its list() or
//   readable() threw, or reading failed; `cause` is the error); the page shows the message, the pickers stay hidden, and
//   the session stays current until close(). Without a provider, a failed pick only shows the message and the pickers
//   again: `opened` waits for a pick that opens.
//   `supported` is false when this browser can't run the viewer (no WebGL 2, module workers or WebAssembly: feature
//   detection, never a UA check), in which case the start screen says so and nothing is started.
//   One session at a time: start() while one runs rejects; close() it first.
//   DcmnormViewer.clearFrameIndexCache() -> Promise<void>: forgets every stored frame index (the IndexedDB cache, and
//   the running session's own frameIndexCache).
//   DcmnormViewer.session: the running session, or null. DcmnormViewer.can(name) / plugins() / sink(): the running
//   session's plugins and sink.
//
// "Open..." in the top bar, once a study is open, closes the session and reloads the page (the open screen again).
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});

  var PLUGINS = ["protocolStore", "registrationStore", "reporting", "identity"];
  var current = null; // { session, plugins, sink }

  // Whether this browser's Worker takes { type: "module" } (the decode workers are module workers). The standard probe:
  // a browser that knows the option reads `type` from the options while constructing; one without module workers never
  // does (it would start a classic worker that fails at its first import). The probe worker is an empty blob: (the CSP's
  // worker-src allows blob:), terminated at once.
  function moduleWorkers(win) {
    var supported = false;
    var url = null;
    try {
      url = win.URL.createObjectURL(new win.Blob([""], { type: "text/javascript" }));
      var probe = new win.Worker(url, {
        get type() {
          supported = true;
          return "module";
        },
      });
      probe.terminate();
    } catch (error) {
      /* a Worker that can't be made here at all: `supported` says whether it read the option */
    }
    if (url) win.URL.revokeObjectURL(url);
    return supported;
  }

  // What this browser lacks of what the viewer needs: [] when it has everything.
  function missingFeatures(win) {
    var missing = [];
    if (!win || typeof win.WebGL2RenderingContext === "undefined") missing.push("WebGL 2");
    if (!win || typeof win.Worker === "undefined") missing.push("Web Workers");
    else if (!moduleWorkers(win)) missing.push("module workers");
    if (!win || typeof win.WebAssembly === "undefined") missing.push("WebAssembly");
    return missing;
  }

  // Why `source` (start's option) is not a StudySource or a { kind, options } of a registered kind; "" when it is fine.
  function sourceProblem(source) {
    if (source && typeof source === "object" && typeof source.wsRequest === "function") return "";
    if (!source || typeof source !== "object" || typeof source.kind !== "string") {
      return "source must be a StudySource (with wsRequest) or { kind, options }";
    }
    var registry = root && root.DVStudySource;
    if (!registry || registry.kinds().indexOf(source.kind) < 0) return 'no StudySource kind "' + source.kind + '" is registered (DVStudySource.register)';
    return "";
  }

  function unsupportedText(missing) {
    return "This browser can't run the viewer: it needs " + missing.join(", ") + ". Try a current version of Chrome, Edge, Firefox or Safari.";
  }

  function showUnsupported(missing) {
    var el = DV.byId("local-start-unsupported");
    if (el) {
      el.textContent = unsupportedText(missing);
      el.hidden = false;
    }
    ["local-start-choose", "local-start-progress", "local-patient-chooser"].forEach(function (id) {
      var node = DV.byId(id);
      if (node) node.hidden = true;
    });
    var start = DV.byId("local-start");
    if (start) start.hidden = false;
  }

  function setStatus(text) {
    if (typeof DV.setStatusText === "function") DV.setStatusText(text);
  }

  function abortError() {
    var error = new Error("the viewer was closed");
    error.name = "AbortError";
    return error;
  }

  function storageSource(opts) {
    var source = root.DVStudySource.create("storage", {
      storage: opts.storage,
      studyUid: opts.studyUid,
      wholeReadMaxBytes: opts.wholeReadMaxBytes,
    });
    source.on("revoked", function (event) {
      if (typeof opts.onRevoked === "function") opts.onRevoked(event.reason);
    });
    return source;
  }

  function start(options) {
    var opts = options || {};
    if (current) return Promise.reject(new Error("DcmnormViewer is already started: close() the running session first"));
    if (opts.storage) {
      try {
        opts = Object.assign({}, opts, { source: storageSource(opts) });
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (opts.provider && opts.source) return Promise.reject(new TypeError("DcmnormViewer.start takes a provider or a source, not both"));
    if (opts.source) {
      var bad = sourceProblem(opts.source);
      if (bad) return Promise.reject(new TypeError("DcmnormViewer.start: " + bad));
    }
    if (root.DVBranding && DV.root) root.DVBranding.applyBranding(DV.root, opts.branding);

    var events = new DV.SessionEvents();
    var askedAt = typeof opts.askedAt === "number" ? opts.askedAt : root.performance.now();
    var tellOpening = function (studyUid) {
      // Without a storage the study is known only now: what `ms` counts from is never before the event.
      if (!opts.storage) askedAt = root.performance.now();
      var none = opts.storage ? { prepared: 0, source: 0, waited: 0 } : {};
      events.emit("study-opening", Object.assign({ study: studyUid }, none), { keep: true });
    };
    var endOpening = null; // rejects `opened` of a storage that is still being laid out
    var shell = null;
    var teardown = null;
    var unwire = null;
    var closed = false;
    var session = {
      supported: true,
      opened: null,
      on: function (name, fn) {
        return events.on(name, fn);
      },
      close: function () {
        if (!closed) {
          closed = true;
          if (endOpening) endOpening(abortError());
          if (shell) shell.close();
          if (teardown) teardown();
          if (unwire) unwire();
          events.close();
          shell = teardown = unwire = null;
          if (current && current.session === session) current = null;
        }
        return Promise.resolve();
      },
    };
    var plugins = Object.assign({}, opts.plugins || {});
    // sink: an object is the host's own; null is none; undefined is DVSinks.defaultSinkFor(the provider opened), chosen once
    // the study is open (a host's source has none).
    var hostSink = opts.sink && typeof opts.sink === "object" ? opts.sink : null;
    // localStorage is looked up lazily (and guarded) by the identity: reading it throws where storage is blocked, and the
    // viewer must still open there (the name then lasts for the page; drafts say they are unavailable).
    var identity = plugins.identity || (root.DVIdentity ? root.DVIdentity.local(function () { return root.localStorage; }) : null);
    current = { session: session, plugins: plugins, sink: hostSink, identity: identity, frameIndexCache: opts.frameIndexCache || null };

    var missing = missingFeatures(root);
    if (missing.length) {
      session.supported = false;
      session.opened = Promise.reject(new Error(unsupportedText(missing)));
      session.opened.catch(function () {});
      showUnsupported(missing);
      setStatus("This browser can't run the viewer");
      return Promise.resolve(session);
    }

    if (!root.DVLocalShell || typeof DV.startViewer !== "function") {
      current = null;
      return Promise.reject(new Error("DcmnormViewer.start needs src/viewer/open-shell.js and src/viewer/viewer-main.js loaded first"));
    }
    if (opts.storage) tellOpening(opts.studyUid);
    unwire = DV.wirePage();
    shell = root.DVLocalShell.open({
      setStatus: setStatus,
      provider: opts.provider,
      source: opts.source,
      keepsErrors: !!opts.storage,
      studyUid: opts.studyUid,
      frameIndexCache: opts.frameIndexCache,
      wholeReadMaxBytes: opts.wholeReadMaxBytes,
      onOpenAgain: function () {
        session.close().then(function () { root.location.reload(); });
      },
    });
    session.opened = shell.opened.then(function (got) {
      if (closed) {
        if (typeof got.source.close === "function") got.source.close();
        throw abortError();
      }
      if (opts.sink === undefined && got.provider && root.DVSinks && current && current.session === session) {
        current.sink = root.DVSinks.defaultSinkFor(got.provider, root);
      }
      if (!opts.storage) tellOpening(got.studyUid);
      teardown = DV.startViewer(got.source, got.studyUid, { events: events, askedAt: askedAt });
      if (!opts.storage) return { studyUid: got.studyUid };
      return new Promise(function (resolve, reject) {
        endOpening = reject;
        teardown.laidOut.then(function () { resolve({ studyUid: got.studyUid }); }, reject);
      });
    });
    session.opened.catch(function (error) {
      if (error && error.name === "AbortError") return;
      // Of a storage: the error is the host's own, and the page says it.
      if (opts.storage) return;
      // A provider that could not be opened is the host's to handle (opened rejects); the page already says why.
      if (error && (error.code === "DV_NO_STUDIES" || error.code === "DV_PROVIDER_FAILED")) return;
      if (root.console) root.console.error("The viewer failed to start:", error);
      setStatus((error && error.message) || "Failed to open the files");
    });
    return Promise.resolve(session);
  }

  // Clears the stored frame indexes: the default IndexedDB cache, and the running session's own frameIndexCache if the host
  // gave one. Never rejects.
  function clearFrameIndexCache() {
    var jobs = [];
    var cache = current && current.frameIndexCache;
    if (cache && typeof cache.clear === "function") jobs.push(cache.clear());
    var fic = root && root.DVFrameIndexCache;
    if (fic) jobs.push(fic.clearDefaultFrameIndexCache());
    return Promise.all(jobs).then(function () {}, function () {});
  }

  var api = {
    PLUGINS: PLUGINS,
    start: start,
    get session() {
      return current ? current.session : null;
    },
    can: function (name) {
      return !!(current && current.plugins[name]);
    },
    plugins: function () {
      return current ? Object.assign({}, current.plugins) : {};
    },
    sink: function () {
      return current ? current.sink : null;
    },
    identity: function () {
      return current ? current.identity : null;
    },
    missingFeatures: missingFeatures,
    clearFrameIndexCache: clearFrameIndexCache,
  };

  if (root) DV.DcmnormViewer = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
