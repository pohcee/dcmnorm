// One-time localStorage migration: this viewer's keys are "dv-*"; the product it descends from kept the same data under
// "sb-*" (compat: SafeBridge). Each old key is copied to its new name when the new one is absent (the old keys stay, so a browser also used with
// the older page loses nothing), then "dv-migrated-v1" is set. Runs before anything reads storage (the first script after
// local-mode.js). Classic script (global DVStorageMigrate); module.exports under node for tests.
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else {
    root.DVStorageMigrate = api;
    try {
      api.migrateLocalStorage(root.localStorage);
    } catch (err) {
      /* storage blocked: nothing to migrate */
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var OLD_PREFIX = "sb-"; // compat: SafeBridge
  var NEW_PREFIX = "dv-";
  var DONE_KEY = "dv-migrated-v1";

  // -> the "dv-*" keys it created. Never throws: unavailable storage migrates nothing.
  function migrateLocalStorage(storage) {
    var migrated = [];
    try {
      if (!storage) return migrated;
      var keys = [];
      for (var i = 0; i < storage.length; i += 1) keys.push(storage.key(i));
      keys.forEach(function (key) {
        if (typeof key !== "string" || key.indexOf(OLD_PREFIX) !== 0) return;
        var next = NEW_PREFIX + key.slice(OLD_PREFIX.length);
        if (storage.getItem(next) !== null) return;
        var value = storage.getItem(key);
        if (value === null) return;
        storage.setItem(next, value);
        migrated.push(next);
      });
      storage.setItem(DONE_KEY, "1");
    } catch (err) {
      /* a full or blocked store: what was copied stays */
    }
    return migrated;
  }

  return { migrateLocalStorage: migrateLocalStorage };
});
