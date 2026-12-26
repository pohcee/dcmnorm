// The viewer as a labeler needs it: the options of mount() that hide what labeling doesn't use. The host's own come over them.
import { COMMAND_IDS, MEASURE_TOOLS } from "../config/schema.js";

const HIDE = [
  "measure", ...MEASURE_TOOLS.map((name) => `measure-${name}`),
  "crosshair", "rotate", "mpr", "fusion", "link", "tiles", "protocol", "layout", "histogram", "metadata", "save-image", "save-image-dicom", "save-movie",
];
const ALLOW = { save: false, keyImages: false, registrationStore: false, editOrgProtocols: false, exportMovie: false };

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
  return {
    chrome: "compact",
    sink: null,
    onOpen: null, // no "Open..." button
    ...options,
    config: {
      patientBar: ["name", "id"],
      ...config,
      tools: both({ hide: HIDE }, config.tools),
      panels: both({ hide: ["findings", "report", "documents"] }, config.panels),
      shortcuts: both(freed, config.shortcuts),
      allow: both(ALLOW, config.allow),
    },
    stores: { protocols, ...stores },
    extensions: [extension, ...extensions],
  };
}
