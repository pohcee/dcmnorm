// Who the user is, for what the viewer writes (spec section 5.4 "identity"): a plugin { current() } returning
// { name, id? } | null, or a Promise of that. Without a host's plugin the viewer keeps a name in localStorage.
//   DVIdentity.local(storage)              -> { current(), set(name), clear() }, key "dv-identity-name"; storage: a Storage or
//                                             a function giving one (looked up on each use, guarded: blocked storage is none)
//   DVIdentity.ensure(identity, { doc, prefill? }) -> Promise<{ name, id?, key }>: the current identity, else #dv-identity-modal asks
//                                             for a name (trimmed, at most 64 characters; Save and Cancel); Cancel rejects
//                                             with an AbortError. key = (id || name).toLowerCase(): the `by` / marker `user`.
//                                             identity.note(), if it has one: what the dialog says besides ("" for nothing)
//   DVIdentity.dismiss()                   -> ends the dialog that is open as Cancel does
//   DVIdentity.forSession()                -> the host's identity plugin when DcmnormViewer.can("identity"), else the local one
// Plain global (classic script, after hooks.js); module.exports under node for tests.
(function (root) {
  "use strict";
  var DV = (globalThis.DV = globalThis.DV || {});

  var STORAGE_KEY = "dv-identity-name";
  var MAX_NAME = 64;

  function clean(name) {
    return String(name == null ? "" : name).trim().slice(0, MAX_NAME).trim();
  }

  // `storage`: a Storage, or a function giving one. A function is called on each use and guarded: reading
  // window.localStorage itself throws where storage is blocked (cookies off, a sandboxed iframe), and then the name lasts
  // only for the page.
  function local(storage) {
    function store() {
      if (typeof storage !== "function") return storage;
      try {
        return storage() || null;
      } catch (e) {
        return null;
      }
    }
    function read() {
      try {
        var s = store();
        return s ? s.getItem(STORAGE_KEY) : null;
      } catch (e) {
        return null;
      }
    }
    return {
      current: function () {
        var name = clean(read());
        return name ? { name: name } : null;
      },
      set: function (name) {
        var value = clean(name);
        if (!value) return;
        try {
          var s = store();
          if (s) s.setItem(STORAGE_KEY, value);
        } catch (e) {
          /* storage full or blocked: the name lasts for this call only */
        }
      },
      clear: function () {
        try {
          var s = store();
          if (s) s.removeItem(STORAGE_KEY);
        } catch (e) {
          /* nothing to clear */
        }
      },
    };
  }

  function withKey(who) {
    var out = { name: String(who.name), key: String(who.id || who.name).toLowerCase() };
    if (who.id) out.id = who.id;
    return out;
  }

  function abortError() {
    var error = new Error("no name was given");
    error.name = "AbortError";
    return error;
  }

  // The modal is Bootstrap's when jQuery has it, else shown by style.
  function setShown(modal, shown) {
    var $ = DV.$;
    if ($ && $.fn && typeof $.fn.modal === "function") {
      $(modal).modal(shown ? "show" : "hide");
      return;
    }
    modal.style.display = shown ? "block" : "none";
  }

  // Bootstrap's hidden.bs.modal (Esc, a backdrop click) on the shown modal; without jQuery, Escape on the modal itself.
  function onDismissed(modal, fn) {
    var $ = DV.$;
    if ($ && $.fn && typeof $.fn.modal === "function") {
      $(modal).on("hidden.bs.modal", fn);
      return function () { $(modal).off("hidden.bs.modal", fn); };
    }
    var key = function (event) { if (event && event.key === "Escape") fn(); };
    modal.addEventListener("keydown", key);
    return function () { modal.removeEventListener("keydown", key); };
  }

  // A Bootstrap modal still fading out from an earlier hide (a .fade modal: its hidden.bs.modal comes ~300 ms later):
  // resolves once it is hidden, so that late event is never taken for a dismissal of the next prompt (nor hides it).
  // Bootstrap hides the element first and then fades the backdrop: a backdrop still there is a hide still going on.
  function whenHidden(modal) {
    var $ = DV.$;
    if (!$ || !$.fn || typeof $.fn.modal !== "function") return Promise.resolve();
    var data = $(modal).data("bs.modal");
    if (!data || data.isShown || (!$(modal).is(":visible") && !data.$backdrop)) return Promise.resolve();
    return new Promise(function (resolve) {
      var timer = null;
      function go() {
        $(modal).off("hidden.bs.modal", go);
        if (timer !== null) root.clearTimeout(timer);
        resolve();
      }
      $(modal).on("hidden.bs.modal", go);
      timer = root.setTimeout(go, 1000); // a transition that never ends
    });
  }

  function ask(doc, prefill, note) {
    var find = function (id) { return doc && (DV.byId ? DV.byId(id, doc) : doc.getElementById(id)); };
    var modal = find("dv-identity-modal");
    var input = find("dv-identity-name");
    var save = find("dv-identity-save");
    var cancel = find("dv-identity-cancel");
    if (!modal || !input || !save || !cancel) return Promise.reject(new Error("the page has no #dv-identity-modal"));
    var line = find("dv-identity-note");
    return whenHidden(modal).then(function () {
      if (line) {
        line.textContent = note || "";
        line.hidden = !note;
      }
      return prompt(modal, input, save, cancel, prefill);
    });
  }

  var dismissOpen = null;
  function dismiss() {
    if (dismissOpen) dismissOpen();
  }

  function prompt(modal, input, save, cancel, prefill) {
    return new Promise(function (resolve, reject) {
      var stopWatching = null;
      function done() {
        if (stopWatching) stopWatching();
        if (dismissOpen === onCancel) dismissOpen = null;
        save.removeEventListener("click", onSave);
        cancel.removeEventListener("click", onCancel);
        input.removeEventListener("keydown", onKey);
        setShown(modal, false);
      }
      function onSave() {
        var name = clean(input.value);
        if (!name) return;
        done();
        resolve({ name: name });
      }
      function onCancel() {
        done();
        reject(abortError());
      }
      function onKey(event) {
        if (event && event.key === "Enter" && !event.isComposing) onSave();
      }
      save.addEventListener("click", onSave);
      cancel.addEventListener("click", onCancel);
      input.addEventListener("keydown", onKey);
      input.value = clean(prefill);
      stopWatching = onDismissed(modal, onCancel);
      dismissOpen = onCancel;
      setShown(modal, true);
      if (typeof input.focus === "function") input.focus();
    });
  }

  function ensure(identity, options) {
    var doc = (options && options.doc) || (root && root.document);
    var grid = DV.viewportGrid; // of one study of one session
    return Promise.resolve()
      .then(function () {
        return identity && typeof identity.current === "function" ? identity.current() : null;
      })
      .then(function (who) {
        if (who && who.name) return withKey(who);
        // The study it was asked for is closed: the prompt of the next one is not its.
        if (DV.viewportGrid !== grid) throw abortError();
        var note = identity && typeof identity.note === "function" ? identity.note() : "";
        return ask(doc, options && options.prefill, note).then(function (given) {
          if (identity && typeof identity.set === "function") identity.set(given.name);
          return withKey(given);
        });
      });
  }

  var shared = null;
  function forSession() {
    var viewer = root && DV.DcmnormViewer;
    if (viewer && typeof viewer.identity === "function") {
      var plugged = viewer.identity();
      if (plugged) return plugged;
    }
    if (!shared) shared = local(function () { return root ? root.localStorage : null; });
    return shared;
  }

  var api = { STORAGE_KEY: STORAGE_KEY, local: local, ensure: ensure, dismiss: dismiss, forSession: forSession };
  if (root) root.DVIdentity = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : null);
