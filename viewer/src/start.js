// DcmnormViewer: starts the viewer over the markup and scripts mount() (src/index.js) put on the page; a host calls
// mount(), which passes its options on. DV.DcmnormViewer is the viewer's own name for it. A classic script, loaded
// after viewer-main.js; Node tests load it through the module.exports guard.
//
//   DcmnormViewer.start({ storage? | provider? | source?, studyUid?, station?, sink?, plugins?, branding?,
//                         frameIndexCache?, wholeReadMaxBytes?, disc?, onOpen? })
//       -> Promise<{ close(): Promise<void>, openStudy(studyUid), opened, supported, on, layout, windows }>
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
//     station   the host's HostStation (docs/viewer-host-contract.md section 7): the screens, and a window for each, with
//               the page src/surface/index.html in it. The study is hung over all of them (src/viewer/surface-manager.js).
//               One without screens() and openSurface() rejects start() with a TypeError.
//     sink      the write seam's StudySink (spec section 5.3), DcmnormViewer.sink(): an object is the host's own, null is
//               none. Left out: with an opened provider (the pickers or a host provider) DVSinks.defaultSinkFor(provider) (a
//               DirectorySink over the opened folder when the browser can write files, else a DownloadSink), chosen once
//               the study is open; with a host source, none. DcmnormViewer.identity() is plugins.identity, else the local
//               one (DVIdentity.local).
//     plugins   { protocolStore?, stateStore?, registrationStore?, reporting?, identity? } (spec section 5.4): the viewer's can()
//               gating (viewer-main.js studySourceCan) is true for a plugin the host gave.
//               protocolStore replaces the localStorage protocol store: the methods of DVHangingProtocols.createStore()
//               (hanging-protocol-client.js): load, refresh, list, save, update, remove, reorder, on. stateStore replaces
//               the localStorage store of saved states: list, save, remove (saved-states-client.js).
//               registrationStore replaces the page's memory registration store and offers "Save registration to
//               study": list, save, remove, store, each resolving { status, body } (registration-controller.js).
//               reporting is the host's own: no Report tab.
//               mount() makes protocolStore, stateStore, registrationStore and identity of its option `stores` (src/config/stores.js).
//     startScreen  { sources }: what the start screen offers (src/viewer/start-sources.js), without a storage, a provider
//               and a source. checkStorage(storage) throws for a storage of one of them that can't be used (mount's).
//     branding  a Partial<Branding> (src/viewer/branding.js) applied to the viewer's markup. With a storage, provider, source,
//               sink, stores, plugins or extensions of a host the viewer says nothing of local files and uploads, and shows
//               the project's version and links only for `links: true`.
//     frameIndexCache  passed to DVStudySource.wasm: a FrameIndexCache (src/core/index/frame-index-cache.js), or false
//               (no frame-index cache); default: the IndexedDB one, none with persistence "none".
//     persistence  "browser" (default) or "none": nothing of a study goes to the page's own storage (no frame-index cache
//               unless the host gives one, the default sink's drafts in memory). A host's sink and stores are the host's.
//     onOpen    what "Open..." in the top bar does; null: there is no such button, and so it is without one over a storage.
//     renew     called by openStudy() for mount: the page has nothing of the old study any more, and the markup is to be
//               made anew.
//     wholeReadMaxBytes  passed to DVStudySource.wasm: the largest file read whole (no frame index: no File Meta,
//               deflated, frames that can't be located), default 1 GiB; a host on a small-memory device lowers it.
//   The session: close() closes the open screen (its listeners) and the viewer over the opened source (its decode pool
//   terminated, its listeners removed); `opened` resolves with { studyUid } once a study is open, and rejects with an
//   AbortError if the session is closed first. With a provider or a source, `opened` also rejects when it can't be opened, with an
//   Error whose `code` is "DV_NO_STUDIES" (no study in it could be opened) or "DV_PROVIDER_FAILED" (its list() or
//   readable() threw, or reading failed; `cause` is the error); the page shows the message, the pickers stay hidden, and
//   the session stays current until close(). A third code, "DV_WORKERS_UNAVAILABLE", is not the study's fault: the
//   viewer's decode workers could not be started (their script, its modules or the wasm file didn't load), and opening
//   again may work. Without a provider, a failed pick only shows the message and the pickers
//   again: `opened` waits for a pick that opens.
//   Where opening again may go well (the workers, or a storage's DV_STORAGE_FAILED) the page has "Try again". With a
//   storage or a provider it opens the study anew: session.opened is another promise, the new opening's, and of a
//   storage "study-opening" is told again. onOpened() is called at the end of an opening that went well (mount starts
//   the extensions then).
//   `supported` is false when this browser can't run the viewer (no WebGL 2, module workers or WebAssembly: feature
//   detection, never a UA check), in which case the start screen says so and nothing is started.
//   on(name, fn) -> off: session events (src/viewer/session-events.js): how far the study has come (load-events.js), and
//   "layout-changed" with layout.get().
//   layout: { get(), set(state), applyProtocol(id) } (src/viewer/layout-state.js). set and applyProtocol wait for a study
//   that is being opened, and reject with an AbortError once the session is closed.
//   windows: { list() -> [{ screenId, state: "open" | "blank" | "closed" }], closeAll(), focusAll() }, for the screens of
//   `station` other than this page's. close() leaves the windows open and blank for the next session; closeAll() closes
//   them, also after close(): then those that no later session has. focusAll() brings them up, this page's last. With
//   opts.windows.linked they are one set (surface-manager.js): "windows-closed" tells when it was closed.
//   openStudy(studyUid), with a storage: the session goes on with that study. Everything of the one that is open ends as
//   by close(), at once; the host, its sink, stores, listeners and windows stay. The new one is opened as the first was,
//   but nothing of it is drawn before every window is seen to be blank (a second at most; one that isn't is closed) and
//   the listeners of "study-opening" were called. -> its `opened`; the one before, if it was being opened still, rejects
//   with an AbortError. What the storage says of a study that was left is heard no more.
//   One session at a time: start() while one runs rejects; close() it first.
//   DcmnormViewer.clearFrameIndexCache() -> Promise<boolean>: forgets every stored frame index (the IndexedDB cache,
//   and the running session's own frameIndexCache). false: the storage refused, or did not answer in 5 s.
//   DcmnormViewer.session: the running session, or null. DcmnormViewer.can(name) / plugins() / sink(): the running
//   session's plugins and sink.
//
// "Open..." in the top bar, once a study is open, closes the session and reloads the page (the open screen again), unless
// the host gave `onOpen`. The reader is asked first when work would be lost, or an extension objects
// (src/extensions/page.js).
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});
  // Without DVI18n or require (a bare script context): English.
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : typeof require === "function" ? require("./viewer/i18n.js") : {
    t: (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p && Object.hasOwn(p, k) ? String(p[k]) : all)),
  };

  var PLUGINS = ["protocolStore", "stateStore", "registrationStore", "reporting", "identity"];
  // The codes `opened` rejects with.
  var OPEN_FAILURES = ["DV_NO_STUDIES", "DV_PROVIDER_FAILED", "DV_WORKERS_UNAVAILABLE"];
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
  // The build for a page opened from disk, whose workers are classic ones, doesn't ask about module workers
  // (scripts/build-package.mjs).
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

  // `opened`'s error, for the host: English.
  function unsupportedText(missing) {
    return "This browser can't run the viewer: it needs " + missing.join(", ") + ". Try a current version of Chrome, Edge, Firefox or Safari.";
  }

  function showUnsupported(missing) {
    var el = DV.byId("local-start-unsupported");
    if (el) {
      el.textContent = t("This browser can't run the viewer: it needs {features}. Try a current version of Chrome, Edge, Firefox or Safari.", { features: missing.join(", ") });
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

  // This page's own window has drawn a frame without the study that was left (renew), as a window on another screen is
  // waited for (src/surface/index.js presented()): two frames. Until then it may still show that study on its screen,
  // and nothing of the next one may be drawn in any window. A hidden page shows nothing; one whose frames don't come
  // within BLANK_MS (an element of a page that isn't on a screen, which the browser draws no frames for) isn't on one.
  function ownWindowBlank() {
    var doc = root.document;
    if (!doc || doc.hidden || typeof root.requestAnimationFrame !== "function") return Promise.resolve();
    var limit = (DV.SurfaceManager && DV.SurfaceManager.BLANK_MS) || 1000;
    return new Promise(function (resolve) {
      var timer = null;
      var done = function () {
        root.clearTimeout(timer);
        doc.removeEventListener("visibilitychange", done);
        resolve();
      };
      timer = root.setTimeout(done, limit);
      doc.addEventListener("visibilitychange", done);
      root.requestAnimationFrame(function () {
        root.requestAnimationFrame(done);
      });
    });
  }

  function abortError(text) {
    var error = new Error(text || "the viewer was closed");
    error.name = "AbortError";
    return error;
  }

  // pool: the session's decode workers (DVWasmStudySource.createWorkers), or undefined: the source makes its own.
  function storageSource(opts, storage, studyUid, onRevoked, pool) {
    var source = root.DVStudySource.create("storage", {
      storage: storage,
      studyUid: studyUid,
      wholeReadMaxBytes: opts.wholeReadMaxBytes,
      pool: pool,
    });
    source.on("revoked", function (event) { onRevoked(event.reason); });
    return source;
  }

  function start(options) {
    var opts = options || {};
    if (current) return Promise.reject(new Error("DcmnormViewer is already started: close() the running session first"));
    if (opts.persistence !== undefined && opts.persistence !== "browser" && opts.persistence !== "none") {
      return Promise.reject(new TypeError('DcmnormViewer.start: persistence is "browser" or "none", not ' + JSON.stringify(opts.persistence)));
    }
    // The study that is open or being opened: { uid, source, shell, teardown, unwire, begun, end }. begun: a promise that
    // settles with `teardown` once the viewer runs, and is rejected when it doesn't come to that; end: rejects `opened`.
    var study = null;
    // The decode workers of the studies of a storage: one study after the other has them, so that the next one doesn't
    // wait for workers to start. A set that could not be started is made anew for the next study.
    var workers = null;
    var workersNow = function () {
      var impl = root.DVWasmStudySource;
      if (!impl || typeof impl.createWorkers !== "function") return undefined;
      if (workers && !workers.failed) return workers;
      endWorkers(); // what is left of a set that failed
      var made = (workers = impl.createWorkers());
      made.started.catch(function () { made.failed = true; });
      return made;
    };
    var endWorkers = function () {
      if (workers) workers.terminate();
      workers = null;
    };
    var sourceOf = function (made, studyUid, storage) {
      return storageSource(opts, storage || opts.storage, studyUid, function (reason) {
        if (study !== made) return; // it was left for another one
        // Nothing of the study can be seen any more, in any window, before code of the host runs (an extension's
        // unmount).
        if (typeof opts.onRevoked !== "function") return;
        if (DV.root) DV.root.style.display = "none";
        if (root.DVDocumentsWindow) root.DVDocumentsWindow.close();
        if (made.teardown) made.teardown.surfaces.blank();
        opts.onRevoked(reason);
      }, workersNow());
    };
    var first = { uid: opts.studyUid };
    if (opts.storage) {
      try {
        first.source = sourceOf(first, opts.studyUid);
      } catch (error) {
        endWorkers();
        return Promise.reject(error);
      }
    } else first.source = opts.source;
    // Refused before it began: what was made for it goes.
    var refuse = function (error) {
      if (opts.storage && first.source) first.source.close();
      endWorkers();
      return Promise.reject(error);
    };
    if (opts.provider && first.source) return Promise.reject(new TypeError("DcmnormViewer.start takes a provider or a source, not both"));
    if (first.source) {
      var bad = sourceProblem(first.source);
      if (bad) return refuse(new TypeError("DcmnormViewer.start: " + bad));
    }
    if (opts.station) {
      var wrong = root.DVHostStation.problem(opts.station);
      if (wrong) return refuse(new TypeError("DcmnormViewer.start: " + wrong));
    }
    // Without DVBranding to say it, nothing is claimed of where studies go.
    var hosted = !root.DVBranding || root.DVBranding.hasHost(opts);
    if (root.DVBranding && DV.root) root.DVBranding.applyBranding(DV.root, opts.branding, hosted);

    var events = new DV.SessionEvents();
    var tellOpening = function (studyUid, isStorage) {
      var none = isStorage ? { prepared: 0, source: 0, waited: 0 } : {};
      events.emit("study-opening", Object.assign({ study: studyUid }, none), { keep: true });
    };
    var closed = false;
    var left = null; // the windows on other screens, of the last viewer that was closed here
    var ofViewer = function (use) {
      var made = study;
      if (closed || !made || !made.begun) return Promise.reject(abortError());
      return made.begun.then(function () {
        if (study !== made) throw abortError();
        return use(made.teardown.layout);
      });
    };
    var running = function () { return study && study.teardown; };
    // Everything of the study that is open ends: the viewer first, whose windows are blank before anything else is done.
    // Whatever throws (a host's source, say), the rest is closed too. why: what its `opened` is rejected with.
    // next: another study follows (its viewer may keep what holds nothing of this one).
    var leave = function (why, next) {
      var was = study;
      study = null;
      if (!was) return;
      [
        function () { if (was.teardown) left = was.teardown({ next: !!next }); },
        function () { if (was.end) was.end(why); },
        function () { if (was.shell) was.shell.close(); },
        function () { if (opts.storage && !was.teardown && was.source) was.source.close(); }, // ready, and not used yet
        function () { if (was.unwire) was.unwire(); },
      ].forEach(function (close) {
        try {
          close();
        } catch (error) {
          if (root.console) root.console.warn("[viewer] a part did not close cleanly:", error && error.message);
        }
      });
    };
    var session = {
      supported: true,
      opened: null,
      on: function (name, fn) {
        return events.on(name, fn);
      },
      layout: Object.freeze({
        get: function () {
          return running() ? study.teardown.layout.get() : { screens: [], active: { screenId: "main", pane: 0 } };
        },
        set: function (state) {
          return ofViewer(function (layout) { return layout.set(state); });
        },
        applyProtocol: function (id) {
          return ofViewer(function (layout) { return layout.applyProtocol(id); });
        },
      }),
      windows: Object.freeze({
        list: function () {
          if (running()) return study.teardown.surfaces.list();
          return left && !closed ? left.list() : [];
        },
        closeAll: function () {
          if (running()) study.teardown.surfaces.closeAll();
          if (left) left.close();
        },
        // The other screens' windows first, this page's last: a set behind another application comes back.
        focusAll: function () {
          if (running()) study.teardown.surfaces.focusAll();
          else root.focus();
        },
      }),
      close: function () {
        if (!closed) {
          closed = true;
          leave(abortError());
          endWorkers();
          events.close();
          if (current && current.session === session) current = null;
        }
        return Promise.resolve();
      },
      // The caller has asked whether the study may be left. Nothing of it is there any more when this returns.
      openStudy: function (studyUid) {
        if (closed) return Promise.reject(abortError());
        if (!opts.storage) return Promise.reject(new TypeError("openStudy is for a session with a storage"));
        if (!session.supported) return session.opened;
        leave(abortError("another study was opened instead"), true);
        if (closed) return Promise.reject(abortError()); // by code of the host that ran meanwhile
        if (typeof opts.renew === "function") opts.renew();
        if (root.DVBranding && DV.root) root.DVBranding.applyBranding(DV.root, opts.branding, hosted);
        events.forgetAll();
        var next = { uid: studyUid };
        study = next;
        try {
          next.source = sourceOf(next, studyUid);
        } catch (error) {
          return Promise.reject(error);
        }
        return open(next, root.performance.now(), true);
      },
    };
    var plugins = Object.assign({}, opts.plugins || {});
    // sink: an object is the host's own; null is none; undefined is DVSinks.defaultSinkFor(the provider opened), chosen once
    // the study is open (a host's source has none).
    var hostSink = opts.sink && typeof opts.sink === "object" ? opts.sink : null;
    // localStorage is looked up lazily (and guarded) by the identity: reading it throws where storage is blocked, and the
    // viewer must still open there (the name then lasts for the page; drafts say they are unavailable).
    var identity = plugins.identity || (root.DVIdentity ? root.DVIdentity.local(function () {
      return DV.viewerConfig ? DV.viewerConfig.storage() : root.localStorage;
    }) : null);
    // persistence "none": nothing of a study in the browser's own storage, so no frame indexes there unless the host gives a
    // cache of its own.
    var frameIndexCache = opts.persistence === "none" && opts.frameIndexCache == null ? false : opts.frameIndexCache;
    current = { session: session, plugins: plugins, sink: hostSink, identity: identity, frameIndexCache: frameIndexCache || null };

    var missing = missingFeatures(root);
    if (missing.length) {
      session.supported = false;
      session.opened = Promise.reject(new Error(unsupportedText(missing)));
      session.opened.catch(function () {});
      if (opts.storage && first.source) first.source.close();
      endWorkers();
      showUnsupported(missing);
      setStatus(t("This browser can't run the viewer"));
      return Promise.resolve(session);
    }

    if (!root.DVLocalShell || typeof DV.startViewer !== "function") {
      current = null;
      return refuse(new Error("DcmnormViewer.start needs src/viewer/open-shell.js and src/viewer/viewer-main.js loaded first"));
    }
    study = first;
    first = null; // the session keeps nothing of a study that was left
    session.opened = open(study, typeof opts.askedAt === "number" ? opts.askedAt : root.performance.now(), false);
    return Promise.resolve(session);

    // Opens `made` on a page that has nothing of a study. askedAt: when it was asked for. isNext: one
    // was open before it in this session (kept in `made`, so that Try again waits as its first attempt did). -> its `opened`.
    function open(made, askedAt, isNext) {
      made.isNext = !!isNext;
      if (opts.storage) tellOpening(made.uid, true);
      made.unwire = DV.wirePage({ isLocal: !hosted && !(opts.startScreen && root.DVStartSources.hasOthers(opts.startScreen.sources)) });
      made.shell = root.DVLocalShell.open({
        setStatus: setStatus,
        provider: opts.provider,
        source: made.source,
        keepsErrors: !!opts.storage,
        studyUid: made.uid,
        frameIndexCache: frameIndexCache,
        wholeReadMaxBytes: opts.wholeReadMaxBytes,
        disc: opts.disc,
        sources: opts.startScreen ? opts.startScreen.sources : undefined,
        // What a source of the start screen opens: checked as a storage given to mount is.
        sourceOf: function (pick) {
          if (typeof opts.checkStorage === "function") opts.checkStorage(pick.storage);
          return sourceOf(made, pick.studyUid, pick.storage);
        },
        // A host's source that it made itself has ended with the failure.
        onTryAgain: opts.storage || opts.provider ? function () { tryAgain(made); } : null,
        // Another study of a host's storage is the host's to open, and its page not the viewer's to load again.
        offersOpen: opts.onOpen === undefined ? !opts.storage : typeof opts.onOpen === "function",
        onOpenAgain: function () {
          if (typeof opts.onOpen === "function") return opts.onOpen();
          var leavePage = function () {
            session.close({ ask: false }).then(function () { root.location.reload(); });
          };
          // The same files are opened on the same page, where the draft of this study is found again (unless its drafts go
          // with the page, persistence "none": then the reader is asked, as without drafts).
          var extensions = DV.viewerExtensions;
          if (!extensions) return leavePage();
          // As openStudy(): the windows on other screens take no input until the study is left or the reader stays,
          // and what changes while the question stands is written to the draft, or asked about again.
          var held = extensions.holdWindows();
          return Promise.resolve(extensions.asksOnceDrafted("change-study", true)).then(function (asks) {
            if (!asks) {
              held();
              return leavePage();
            }
            var mark = extensions.edits();
            return extensions.before("change-study", true).then(function (go) {
              return go && extensions.confirmLeave("change-study", mark);
            }).then(function (go) {
              held();
              if (go && !closed) leavePage();
            });
          }).catch(function (error) {
            held();
            throw error;
          });
        },
      });
      // Nothing of the next study is drawn before every window, this page's own too, is seen to show nothing of the one
      // before, and the host's listeners have heard that another one is opened.
      var cleared = isNext ? Promise.all([left ? left.blanked() : null, events.told(), ownWindowBlank()]) : null;
      var opened = made.shell.opened.then(function (got) {
        return cleared ? cleared.then(function () { return got; }) : got;
      }).then(function (got) {
        if (study !== made) {
          if (typeof got.source.close === "function") got.source.close();
          throw abortError();
        }
        var pick = got.pick;
        var isStorage = !!opts.storage || !!(pick && pick.storage);
        if (pick) ofSource(pick);
        if (opts.sink === undefined && (got.provider || pick) && root.DVSinks && current && current.session === session) {
          current.sink = root.DVSinks.defaultSinkFor(got.provider, root, { persistence: opts.persistence });
        }
        if (!opts.storage) {
          // The study is known only now: what `ms` counts from is never before the event.
          askedAt = root.performance.now();
          tellOpening(got.studyUid, isStorage);
        }
        made.teardown = DV.startViewer(got.source, got.studyUid, {
          station: opts.station || null, events: events, askedAt: askedAt, left: left, isLocal: !hosted && !pick,
          persistence: opts.persistence === "none" ? "none" : "browser",
          linkedWindows: !!(opts.windows && opts.windows.linked),
        });
        left = null; // they are the viewer's
        var is = { studyUid: got.studyUid };
        if (!isStorage) return is;
        return made.teardown.laidOut.then(function () { return is; });
      });
      // A study that is left while it is being opened waits for nothing any more.
      made.begun = new Promise(function (resolve, reject) {
        made.end = reject;
        opened.then(resolve, reject);
      });
      var picked = made.shell.opened.then(function (got) { return got.pick; });
      picked.catch(function () {});
      made.begun.then(function () {
        return picked.then(function (pick) { if (pick) pick.done(session); });
      }, function (error) {
        return picked.then(function (pick) { if (pick) pick.failed(error); }, function () {});
      });
      made.begun.catch(function (error) {
        if (error && error.name === "AbortError") return;
        // Of a storage: the error is the host's own, and the page says it.
        if (opts.storage) return;
        // A provider that could not be opened is the host's to handle (opened rejects); the page already says why.
        if (error && OPEN_FAILURES.indexOf(error.code) >= 0) return;
        if (root.console) root.console.error("The viewer failed to start:", error);
        setStatus((error && error.message) || (made.source ? t("Failed to open the study") : t("Failed to open the files")));
      });
      // onOpened once it is open, before its `opened` resolves: what it does (an extension that closes the session) doesn't
      // make that opening fail.
      var told = made.begun.then(function (got) {
        if (study === made && typeof opts.onOpened === "function") opts.onOpened();
        return got;
      });
      told.catch(function () {}); // made.begun's handler has said it
      return told;
    }

    // The study is one of a source of the start screen: nothing is said of this computer's files any more, the project's
    // links stay as they were, and what the source says of the study is in the status bar.
    function ofSource(pick) {
      if (root.DVBranding && DV.root) {
        var given = opts.branding || {};
        root.DVBranding.applyBranding(DV.root, Object.assign({}, given, { links: typeof given.links === "boolean" ? given.links : !hosted }), true);
      }
      var place = DV.byId("dv-study-credit");
      if (!place || !pick.credit) return;
      place.replaceChildren(pick.credit);
      place.hidden = false;
    }

    // The reader's "Try again" after a failure that may pass: `made` is opened anew, and `opened` is that opening's. Of a
    // storage the source is made again (the one before ended with the failure), and "study-opening" is told again. Of a
    // study that followed another, it waits as the first attempt did for the windows of that one to be blank.
    function tryAgain(made) {
      if (closed || study !== made || made.teardown) return;
      made.shell.close();
      if (made.unwire) made.unwire();
      if (opts.storage) {
        try {
          made.source = sourceOf(made, made.uid);
        } catch (error) {
          setStatus((error && error.message) || t("The study can't be opened"));
          return;
        }
      }
      session.opened = open(made, root.performance.now(), made.isNext);
    }
  }

  // Clears the stored frame indexes: the default IndexedDB cache, and the running session's own frameIndexCache if the host
  // gave one (whose clear() may say nothing: then it is cleared). -> whether all are. Never rejects.
  function clearFrameIndexCache() {
    var jobs = [];
    var cache = current && current.frameIndexCache;
    if (cache && typeof cache.clear === "function") jobs.push(cache.clear());
    var fic = root && root.DVFrameIndexCache;
    if (fic) jobs.push(fic.clearDefaultFrameIndexCache());
    return Promise.all(jobs).then(
      function (cleared) {
        return cleared.indexOf(false) < 0;
      },
      function () {
        return false;
      },
    );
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
