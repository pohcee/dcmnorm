// The viewer as a labeler needs it: the options of mount() that hide what labeling doesn't use. The host's own come over them.
import { COMMAND_IDS, MEASURE_TOOLS } from "../config/schema.js";
import { segmentLabel } from "./masks.js";
import { MASK } from "./task.js";

const HIDE = [
  "measure", ...MEASURE_TOOLS.map((name) => `measure-${name}`),
  "crosshair", "rotate", "mpr", "fusion", "link", "tiles", "protocol", "layout", "histogram", "metadata", "save-image", "save-image-dicom", "save-movie",
];
// Of the tools that paint, those that a mask of a task has no use for: annotations of a slide are shapes.
const HIDE_PAINTING = ["segment-shape", "segment-copy"];
// "Back" and "Next" have B and N, the viewer's brush and eraser get the keys of tools that aren't there.
const PAINT_KEYS = { "measure-count": null, "measure-ellipse": null, "segment-brush": "D", "segment-eraser": "E" };
const ALLOW = { save: false, keyImages: false, registrationStore: false, editOrgProtocols: false, exportMovie: false, reading: false, recordUse: false };

// One image at a time, whatever protocols the reader's browser has.
const PROTOCOL = { id: "labeling", name: "Labeling", scope: "org", version: 1, layout: "1x1", auto: true, enabled: true, match: {}, panes: [{ study: "current", active: true }] };
const refuse = async () => {
  throw new Error("the labeling mode has one layout");
};
const protocols = { list: async () => [structuredClone(PROTOCOL)], create: refuse, update: refuse, remove: refuse, reorder: refuse };

const both = (ours, theirs) => (theirs === null ? null : { ...ours, ...theirs });

export function presetFor(task, extension, { config = {}, extensions = [], stores = {}, ...options } = {}) {
  const keys = new Set(task.labels.map(({ shortcut }) => shortcut));
  // 1 to 9 are the viewer's window presets.
  const freed = Object.fromEntries(COMMAND_IDS.filter((id) => /^window-preset-/.test(id) && keys.has(id.at(-1))).map((id) => [id, null]));
  const painted = task.labels.filter(({ shape }) => shape === MASK);
  const hide = [...HIDE, ...(painted.length ? HIDE_PAINTING : ["segment"])];
  // What is painted is one of the task's labels, and each of them by itself: painting one takes nothing from another.
  const { labels, ...segmentation } = { overlap: "allow", ...config.segmentation, ...(painted.length ? { labels: painted.map(segmentLabel) } : {}) };
  return {
    chrome: "compact",
    sink: null,
    onOpen: null, // no "Open..." button
    ...options,
    config: {
      patientBar: ["name", "id"],
      ...config,
      tools: both({ hide }, config.tools),
      panels: both({ hide: ["findings", "segments", "report", "documents"] }, config.panels),
      shortcuts: both({ ...freed, ...(painted.length ? PAINT_KEYS : {}) }, config.shortcuts),
      segmentation: { ...segmentation, ...(painted.length ? { labels } : {}) },
      allow: both(ALLOW, config.allow),
    },
    stores: { protocols, ...stores },
    extensions: [extension, ...extensions],
  };
}
