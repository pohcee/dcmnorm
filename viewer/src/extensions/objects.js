// What a study has beside its images, as an extension and the host's page read it and turn it on and off
// (docs/viewer-host-contract.md section 9.3, session.objects), over src/viewer/study-objects.js. Plain values only.
//
//   createObjects({ DV, live }) -> { objects, showObject }
//     objects()                those of the open study, and of the others that a pane shows
//     showObject(sop, shown)   -> Promise: whether it is so now. What belongs to a pane (a presentation state, key images, a document) is turned on in the
//                              active one; the first two go off in all, a document can't be turned off.

export function createObjects({ DV, live }) {
  const there = () => (live() && DV.studyObjects && DV.viewportGrid ? DV.viewportGrid : null);
  const panes = (grid) => grid.controllers.filter((c) => c && !c.destroyed && c.studyEntry);

  function all() {
    const grid = there();
    if (!grid) return [];
    const studies = new Set([DV.getStudyUid(), ...panes(grid).map((c) => c.studyEntry.studyInstanceUID)]);
    return [...studies].filter(Boolean).flatMap((uid) => DV.studyObjects.list(DV.studyStore.getEntry(uid)));
  }

  const objects = () =>
    all().map((object) => {
      const { isOn, canShow, reason } = DV.studyObjects.statusOf(object);
      return { sop: object.sop, study: object.study, series: object.seriesUid, kind: object.kind, name: object.name, date: object.date, shown: isOn, canShow, reason };
    });

  async function showObject(sop, shown) {
    const grid = there();
    const object = all().find((one) => one.sops.includes(sop));
    if (!object || typeof shown !== "boolean") return false;
    if (shown || !["presentation-state", "key-images"].includes(object.kind)) return (await DV.studyObjects.setShown(object, shown, grid.activeController, "code")) === true;
    for (const controller of panes(grid)) if (!controller.destroyed && DV.studyObjects.isShownIn(controller, object)) await DV.studyObjects.setShown(object, false, controller, "code");
    return live() && !DV.studyObjects.isShown(object);
  }

  return { objects, showObject };
}
