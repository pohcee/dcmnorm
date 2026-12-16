/**
 * A picture of what a pane shows, which is made or kept for something that comes later: the name of who saves it, the encoder, a
 * host's answer. Meanwhile the host may replace or withdraw an image that is in it, or correct its header, and then it is given
 * to nobody (docs/viewer-host-contract.md section 3).
 *
 *   const picture = DV.watchPicture(controller);   before the picture is drawn
 *   const why = await picture.outdated();          right before it is given away: "" or why it can't be, in plain words
 *   picture.end();                                 in any case, once
 *
 * outdated() waits while the study's metadata is being read again, until then a corrected header is not known here; but for no
 * longer than WAIT_MS.
 *
 *   DV.picturesReplaced(sops)                      from study-views.js, before what shows them is told
 *   DV.shownInstances(controller)                  -> [{entry, instance}] that the pane draws its picture of
 */
(function (DV) {
  const WAIT_MS = 5000;
  const watched = new Set(); // {sops: Set, isReplaced}

  function shownInstances(controller) {
    const { studyEntry: entry, selectedSeries: series, mprController: mpr, tileMode: tiles, _fusion: fusion } = controller;
    if (!series) return [];
    const images = DV.getSeriesImageInstances(series);
    const own = () => {
      if (tiles && tiles.active) return tiles.shownPositions().map(({ image }) => images[image]);
      const isWhole = (mpr && mpr.active) || series.slide || !controller.isImageSelectionActive();
      return isWhole ? [...images, ...(series.instances || [])] : [controller.getSelectedImageInstance()];
    };
    const state = controller.activePresentationStatePlan ? controller.activePresentationStateSops || [] : [];
    const overlay = fusion && fusion.overlay;
    return [
      ...own().map((instance) => ({ entry, instance })),
      ...state.map((sopInstanceUID) => ({ entry, instance: { sopInstanceUID } })),
      ...(overlay ? DV.getSeriesImageInstances(overlay.seriesInfo) : []).map((instance) => ({ entry: overlay.studyEntry, instance })),
    ].filter(({ instance }) => instance);
  }

  // Of whom the pictures are, and all that their headers say.
  const headersOf = (shown) =>
    JSON.stringify(shown.map(({ entry, instance }) => {
      const { PatientName, PatientID, PatientBirthDate } = (entry && entry.metadata) || {};
      const header = entry && DV.findInstanceMetadataInStudy(entry.metadata, instance.seriesInstanceUID, instance.sopInstanceUID);
      return [PatientName, PatientID, PatientBirthDate, header];
    }));

  function watchPicture(controller) {
    const shown = shownInstances(controller);
    const before = headersOf(shown);
    const one = { sops: new Set(shown.map(({ instance }) => instance.sopInstanceUID)), isReplaced: false };
    const studies = new Set(shown.map(({ entry }) => entry && entry.studyInstanceUID));
    const rereading = () => [...studies].map((uid) => DV.studyViews.rereading(uid, one.sops)).find(Boolean);
    watched.add(one);
    return {
      async outdated() {
        let timer = null;
        const late = new Promise((resolve) => (timer = setTimeout(resolve, WAIT_MS, true)));
        let reading = rereading();
        for (let isLate = false; reading && !one.isReplaced && !isLate; reading = rereading()) {
          isLate = !!(await Promise.race([reading.done.then(() => false), late]));
        }
        clearTimeout(timer);
        if (one.isReplaced) return "the image was replaced or withdrawn meanwhile";
        if (reading && reading.isKnown) return "the image's details are being read again";
        return headersOf(shown) === before ? "" : "the image's details were corrected meanwhile";
      },
      end: () => watched.delete(one),
    };
  }

  function picturesReplaced(sops) {
    for (const one of watched) if ([...sops].some((sop) => one.sops.has(sop))) one.isReplaced = true;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { watchPicture, picturesReplaced, shownInstances };

  // What other files use.
  Object.assign(DV, { watchPicture, picturesReplaced, shownInstances });
})((globalThis.DV = globalThis.DV || {}));
