/**
 * A picture of what a pane shows, which is made or kept for something that comes later: the name of who saves it, the encoder, a
 * host's answer. Meanwhile the host may replace or withdraw an image that is in it, or correct its header, and then it is given
 * to nobody (docs/viewer-host-contract.md section 3).
 *
 *   const picture = DV.watchPicture(controller);   before the picture is drawn
 *   const why = await picture.outdated();          right before it is given away: "" or why it can't be, in plain words
 *   picture.end();                                 in any case, once
 *
 * outdated() waits while the study's metadata is being read again, until then a corrected header is not known here, and while
 * the host told of a change and hasn't said what it is; but for no longer than WAIT_MS. Then the picture isn't given.
 *
 *   DV.picturesReplaced(sops)                      from study-views.js, before what shows them is told
 *   DV.shownInstances(controller)                  -> [{entry, instance}] that the pane draws its picture of
 */
(function (DV) {
  const { t } = typeof DVI18n !== "undefined" ? DVI18n : require("./i18n.js");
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

  // Of whom the pictures are, and all that their headers say. `version`: of the host's header, where there is one.
  const headersOf = (shown) =>
    shown.map(({ entry, instance }) => {
      const { PatientName, PatientID, PatientBirthDate } = (entry && entry.metadata) || {};
      const header = (entry && DV.findInstanceMetadataInStudy(entry.metadata, instance.seriesInstanceUID, instance.sopInstanceUID)) || null;
      const version = entry ? DV.studyViews.headerVersion(entry.studyInstanceUID, instance.sopInstanceUID) : "";
      return { patient: JSON.stringify([PatientName, PatientID, PatientBirthDate]), header, version };
    });

  // Of the file, not of what is in it: they come when it is read after the host's header.
  const isOfFile = (name) => /^(FileMeta|MediaStorage|Implementation|PrivateInformation)|ApplicationEntityTitle$|^PixelData$/.test(name);
  // Nothing is said: an element that the header has as left out is like one that isn't there.
  const isEmpty = (value) => value === undefined || value === null || value === "" || (typeof value === "object" && Object.keys(value).every((key) => key === "vr" || key === "BulkDataURI"));
  const isSame = (a, b) => {
    if (isEmpty(a) || isEmpty(b)) return isEmpty(a) && isEmpty(b);
    if (typeof a !== "object" || typeof b !== "object") return a === b;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => isOfFile(key) || isSame(a[key], b[key]));
  };
  // Whether `now` says all that `before` said. What it says besides was only in the file.
  const stillSays = (before, now) => {
    if (isEmpty(before)) return true;
    if (isEmpty(now) || typeof before !== "object" || typeof now !== "object") return before === now;
    return Object.keys(before).every((key) => isOfFile(key) || stillSays(before[key], now[key]));
  };
  const isCorrected = (before, now) =>
    before.patient !== now.patient || !(before.version === now.version ? stillSays(before.header, now.header) : isSame(before.header, now.header));

  const watchPicture = (controller) => watchInstances(shownInstances(controller));

  // shown: [{ entry, instance }]
  function watchInstances(shown) {
    const before = headersOf(shown);
    const one = { sops: new Set(shown.map(({ instance }) => instance.sopInstanceUID)), isReplaced: false };
    const studies = new Set(shown.map(({ entry }) => entry && entry.studyInstanceUID));
    const rereadingOf = (asked) => [...studies].map((uid) => DV.studyViews.rereading(uid, one.sops, asked)).find(Boolean);
    watched.add(one);
    return {
      async outdated() {
        let timer = null;
        const late = new Promise((resolve) => (timer = setTimeout(resolve, WAIT_MS, true)));
        const asked = {};
        const rereading = () => rereadingOf(asked);
        let reading = rereading();
        for (let isLate = false; reading && !one.isReplaced && !isLate; reading = rereading()) {
          isLate = !!(await Promise.race([reading.done.then(() => false), late]));
        }
        clearTimeout(timer);
        if (one.isReplaced) return t("the image was replaced or withdrawn meanwhile");
        if (reading && reading.isUntold) return t("the storage told of a change in this study and hasn't said yet what changed. Try again in a moment");
        if (reading && reading.isKnown) return t("the image's details are being read again");
        return headersOf(shown).some((now, i) => isCorrected(before[i], now)) ? t("the image's details were corrected meanwhile") : "";
      },
      end: () => watched.delete(one),
    };
  }

  function picturesReplaced(sops) {
    for (const one of watched) if ([...sops].some((sop) => one.sops.has(sop))) one.isReplaced = true;
  }

  if (typeof module !== "undefined" && module.exports) module.exports = { watchPicture, picturesReplaced, shownInstances };

  // What other files use.
  Object.assign(DV, { watchPicture, watchInstances, picturesReplaced, shownInstances });
})((globalThis.DV = globalThis.DV || {}));
