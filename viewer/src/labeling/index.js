// dcmnorm-viewer/labeling (docs/viewer.md "Labeling"): the viewer as a labeler's tool. A task says what to do; the reader works
// through the study image by image, a model of the host's may suggest labels first, and the host gets the result as JSON.
//
//   const work = labeling({ task, load, save, submit, model });
//   await mount(element, work.options({ provider, studyUid }));
//
// It is an extension like any other (docs/viewer.md "Extensions"): work.extension alone can go into a viewer that is
// configured in another way.
import { createReviewer, REVIEW_ID } from "./reviewer.js";
import { createLabeler, EXTENSION_ID } from "./labeler.js";
import { presetFor } from "./preset.js";
import { readTask } from "./task.js";

export { FEATURES } from "../features.js";
export { readTask } from "./task.js";
export { compareResults } from "./compare.js";
export { askFor, readLabels } from "./suggest.js";

/**
 * task                     what to do (task.js)
 * load({ studyUid })       -> the result that was kept, or null
 * save(result)             keeps it, called a moment after each change; a rejection is shown and tried again
 * submit(result)           the reader is finished with the study
 * model                    { send, name, version, instructions, maxSize, format, window, batch, parallel, retries, timeout, perItem,
 *                          allowBurnedIn, apply: "suggest" | "accept", auto }
 */
export function labeling(given) {
  const { task: written, load = null, save = null, submit = null, model = null } = given || {};
  const task = readTask(written);
  for (const [name, fn] of Object.entries({ load, save, submit })) {
    if (fn !== null && typeof fn !== "function") throw new TypeError(`labeling: ${name} must be a function`);
  }
  if (model && typeof model.send !== "function") throw new TypeError("labeling: model.send must be a function");
  if (model && model.apply !== undefined && !["suggest", "accept"].includes(model.apply)) throw new TypeError('labeling: model.apply must be "suggest" or "accept"');
  const labeler = createLabeler({ task, load, save, submit, model });
  const extension = Object.freeze({ id: EXTENSION_ID, activate: labeler.activate });
  return Object.freeze({
    task,
    extension,
    /** The options of mount(): the viewer with what labeling needs, and the host's own over it. */
    options: (more) => presetFor(task, extension, more),
    /** The result of the open study as it is now, or null. */
    result: labeler.result,
    progress: labeler.progress,
    /** Asks the model: "all" that is still to do, "current", a list of items' keys, or of a slide the "view" or { region }. -> { labels, answers, refused, failed, skipped, cancelled } or null */
    suggest: labeler.suggest,
    stop: labeler.stop,
    /** Suggestions from elsewhere: [{ sop, frame?, labels: [{ label, points, confidence?, note? }], answers? }], points in pixels of the image. */
    apply: labeler.apply,
    goTo: labeler.goTo,
    /** "changed", "submitted": listener(result). -> ends it */
    on: labeler.on,
  });
}

/**
 * What several labelers did on the same study, for a reviewer, who looks and changes nothing.
 *
 * task                     the labelers' task
 * load({ studyUid })       -> [{ reader: "a name", result }]
 * overlap                  from which part of what two areas cover together they are one finding: 0.5
 */
export function reviewing(given) {
  const { task: written, load, overlap = 0.5 } = given || {};
  const task = readTask(written);
  if (typeof load !== "function") throw new TypeError("reviewing: load must be a function");
  if (!(overlap > 0 && overlap <= 1)) throw new TypeError("reviewing: overlap must be above 0 and at most 1");
  const reviewer = createReviewer({ task, load, overlap });
  const extension = Object.freeze({ id: REVIEW_ID, activate: reviewer.activate });
  return Object.freeze({
    task,
    extension,
    options: (more) => presetFor({ ...task, labels: [] }, extension, more),
    /** What compareResults gives for the open study, or null. */
    comparison: reviewer.comparison,
    goTo: reviewer.goTo,
  });
}
