// The viewer's save hooks (Task 3 of the dcmnorm Viewer port): where the viewer hands what the user made to whoever keeps it.
// Each is a no-op until a host or a later phase (Phase 5: the object sinks) replaces it:
//   DVHooks.onMeasurementsChanged(records)   src/viewer/measurement-save.js: the user's own measurements of the open study,
//                                            as working-set records (DVMeasurementSave.workspaceRecords()), on every change
//   DVHooks.onKeyImagesChanged(list)         src/viewer/key-images.js: the marked key images (KeyImages.items()), on every change
// A host assigns its own functions (DVHooks.onMeasurementsChanged = fn) any time; a hook it set before this script ran is kept.
// Plain global (classic script, loaded before measurement-save.js and key-images.js); module.exports under node for tests.
(function (root) {
  const hooks = root.DVHooks && typeof root.DVHooks === "object" ? root.DVHooks : {};
  for (const name of ["onMeasurementsChanged", "onKeyImagesChanged"]) {
    if (typeof hooks[name] !== "function") hooks[name] = function () {};
  }
  root.DVHooks = hooks;
  if (typeof module !== "undefined" && module.exports) module.exports = hooks;
})(typeof globalThis !== "undefined" ? globalThis : this);
