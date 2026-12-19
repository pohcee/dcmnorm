/**
 * studyViews: the one list of what shows pixels, measurements or patient details of a study, and is told, in the event itself,
 * when a study changes while it is open (src/viewer/study-arrival.js; only a source with studyState has such changes). Each
 * part registers itself where it is defined:
 *
 *   studyViews.register({
 *     name,
 *     shows: ["#histogram-modal", ...],   selectors of what it shows them in, and of what is inside
 *     replaced(change),                   objects have other content, or were withdrawn or removed, or failed: nothing made of
 *                                         them (pictures, values, a report's words) is on the screen when this returns
 *     reread(change),                     the study's metadata was read again, or objects came: names, states, new pictures
 *   })
 *
 * At least one of the two. `change`: {studyUid, sops: Set (SOP Instance UIDs), grid, seriesPanel, studyStore, source}; for
 * reread also `entry` (the StudyEntry), `metadata` (whether it was read again) and, in `sops`, what came or failed.
 * test/ui/study-views.spec.js opens every dialog, tab and window, and then: what shows a name, ID, date, description, measured
 * value or picture and isn't in a place of this list fails, and so does a place that shows the old after a change; it counts
 * what scripts make too. It finds what it looks for: a picture made in yet another way has to be added to it.
 *
 *   eachPane(panes, what, fn)   tells them one by one: fn(pane, its place in `panes`). A pane whose window has closed, or went
 *                               to another page, stays in the grid until the windows are looked at again (SurfaceManager.POLL_MS):
 *                               it is left out, and so is a destroyed one.
 *   eachOne(list, what, fn)     the same of anything else, a window or a panel
 *
 * One that throws keeps none of the others from being told: `what` says in the console what it was.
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
    /**
     * (studyUid, sops, asked) -> {done: Promise, isKnown, isUntold} while the study's metadata doesn't have the host's latest word on
     * these instances, else null (StudyArrival sets it; isKnown: there is another word, it isn't only being asked for; isUntold:
     * the host told that there is one, and hasn't said it). asked: {}, the same one for each question about one picture.
     */
    rereading: () => null,
    /** (studyUid, sop) -> which version of the host's header the instance's metadata is of; "" without one (StudyArrival). */
    headerVersion: () => "",
    /** what: "replaced" | "reread". One that throws keeps none of the others from being told. */
    tell(what, change) {
      if (what === "replaced" && DV.picturesReplaced) DV.picturesReplaced(change.sops); // pictures that are on their way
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

  function eachOne(list, what, fn) {
    [...(list || [])].forEach((one, i) => {
      try {
        fn(one, i);
      } catch (error) {
        console.error(`[viewer] ${what}: one of them failed`, error);
      }
    });
  }

  const isGone = (pane) => !pane || pane.destroyed || (typeof pane._paneWindowGone === "function" && pane._paneWindowGone());
  const eachPane = (panes, what, fn) => eachOne(panes, what, (pane, i) => isGone(pane) || fn(pane, i));

  if (typeof module !== "undefined" && module.exports) module.exports = { studyViews, eachOne, eachPane };

  // What other files use.
  Object.assign(DV, { studyViews, eachOne, eachPane });
})((globalThis.DV = globalThis.DV || {}));
