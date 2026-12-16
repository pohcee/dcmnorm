/**
 * studyViews: the one list of what shows pixels, measurements or patient details of a study, and is told, in the event itself,
 * when a study changes while it is open (src/viewer/study-arrival.js; only a source with studyState has such changes). Each
 * part registers itself where it is defined:
 *
 *   studyViews.register({
 *     name,
 *     shows: ["#histogram-modal", ...],   selectors of what it shows them in, and of what is inside
 *     replaced(change),                   objects have other content, or were withdrawn or removed: nothing made of the old ones
 *                                         is on the screen when this returns
 *     reread(change),                     the study's metadata was read again, or objects came: names, states, new pictures
 *   })
 *
 * At least one of the two. `change`: {studyUid, sops: Set (SOP Instance UIDs), grid, seriesPanel, studyStore, source}; for
 * reread also `entry` (the StudyEntry), `metadata` (whether it was read again) and, in `sops`, what came or failed.
 * test/ui/storage-reader.spec.js compares the list with the page and the scripts, so that a new one can't be forgotten.
 */
(function (DV) {
  const views = new Map();

  const studyViews = {
    register(view) {
      if (!view.name || !Array.isArray(view.shows) || !view.shows.length || !(view.replaced || view.reread)) {
        throw new Error(`a view of a study needs a name, what it shows it in, and to be told: ${view.name}`);
      }
      views.set(view.name, view);
    },
    list: () => [...views.values()],
    /** what: "replaced" | "reread". One that throws keeps none of the others from being told. */
    tell(what, change) {
      for (const view of views.values()) {
        if (!view[what]) continue;
        try {
          view[what](change);
        } catch (error) {
          console.error(`[viewer] ${view.name} could not follow a change of the study`, error);
        }
      }
    },
  };

  // What other files use.
  Object.assign(DV, { studyViews });
})((globalThis.DV = globalThis.DV || {}));
