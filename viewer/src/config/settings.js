// The reader's own settings: what they are called for the host (stores.preferences) and in the file of "Export my settings",
// where the viewer's parts keep them (a key of Storage), and what of a value can be used. Never patient data.
import { VERSION, readSet } from "../overlay-rules/check.js";
import { mergeSets } from "../overlay-rules/merge.js";

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isBetween = (value, low, high) => typeof value === "number" && value >= low && value <= high;
const text = (value) => (typeof value === "string" ? value : null);
// The members that are right, or null when none is.
const members = (checks) => (value) => {
  if (!isObject(value)) return null;
  // Read once: what is checked is what is kept.
  const right = Object.keys(checks).filter((name) => Object.hasOwn(value, name)).map((name) => [name, value[name]]).filter(([name, held]) => checks[name](held));
  return right.length ? Object.fromEntries(right) : null;
};
const isFlag = (value) => typeof value === "boolean";

/** name -> { key, read(value) -> what of it can be used, or null; isObject; merge(kept, given): instead of member by member; isForeign(value): of a version that this viewer doesn't know, not to be written over; travels: it is in the file of the reader's settings; inFile: { take, read, put }, where the file has another form of it than Storage }. */
export const SETTINGS = Object.freeze({
  sidebarTab: { key: "dv-viewer-sidebar-tab", read: text, travels: true },
  // Whose work is saved: a file that a colleague takes over must not sign theirs with another's name.
  readerName: { key: "dv-identity-name", read: text, travels: false },
  segmentLook: {
    key: "dv-viewer-segments",
    isObject: true,
    travels: true,
    read: members({
      mode: (value) => ["both", "outline", "fill"].includes(value),
      width: (value) => isBetween(value, 1, 6),
      opacity: (value) => isBetween(value, 0, 1),
    }),
  },
  brush: {
    key: "dv-viewer-segment-tool",
    isObject: true,
    travels: true,
    read: members({
      size: (value) => isBetween(value, 0.0005, 1),
      ball: isFlag,
      spread: (value) => isBetween(value, 0, 1),
      through: isFlag,
    }),
  },
  // Whether the overlay planes of an image are on from the start (src/viewer/overlay-planes.js). Not `overlays`, which is the text on the images.
  overlayPlanes: { key: "dv-viewer-overlay-planes", isObject: true, travels: true, read: members({ shown: isFlag }) },
  // Whether the reader is told of a newer version of the viewer (src/updates.js).
  updates: { key: "dv-viewer-updates", isObject: true, travels: true, read: members({ shown: isFlag }) },
  // The reader's rules of the text on the images, where the host has no store for them (overlay-store.js). A file's go beside those there are.
  overlays: {
    key: "dv-viewer-overlays",
    isObject: true,
    travels: true,
    read: (value) => (isObject(value) ? readSet(value).set : null),
    isForeign: (value) => isObject(value) && value.version !== undefined && value.version !== VERSION,
    merge: (kept, given) => mergeSets(null, given, kept).set,
  },
  // What suits the screens it was set on, and not the reader wherever they are (a panel's width, say): a member of this
  // one, so that a host can keep it for each set of monitors. Whoever sets a member writes the others back.
  screen: {
    key: "dv-viewer-screen",
    isObject: true,
    travels: true,
    read: members({ sidebarWidth: (value) => isBetween(value, 140, 600), sidebarHidden: isFlag }),
    // Of these only whether the sidebar is hidden. The file always says it: Storage has nothing for a sidebar that is there (sidebar-width.js),
    // but in a file nothing is one of an earlier version, which changes nothing.
    inFile: {
      take: (kept) => ({ sidebarHidden: !!kept && kept.sidebarHidden === true }),
      read: members({ sidebarHidden: isFlag }),
      put(kept, { sidebarHidden }) {
        const { sidebarHidden: _, ...others } = kept || {};
        const next = sidebarHidden ? { ...others, sidebarHidden } : others;
        return Object.keys(next).length ? next : null;
      },
    },
  },
});

/** The setting that Storage's `key` is -> [name, setting], or null. */
export function settingOf(key) {
  return Object.entries(SETTINGS).find(([, setting]) => setting.key === key) || null;
}

// As Storage has it: a text.
const parse = (setting, kept) => {
  if (kept === null || kept === undefined) return null;
  if (!setting.isObject) return setting.read(kept);
  try {
    return setting.read(JSON.parse(kept));
  } catch {
    return null;
  }
};
export const written = (setting, value) => (setting.isObject ? JSON.stringify(value) : value);

/** What of the reader's settings travels, of those that `storage` has. */
export function takeSettings(storage) {
  const taken = {};
  for (const [name, setting] of Object.entries(SETTINGS)) {
    if (!setting.travels) continue;
    const kept = parse(setting, storage.getItem(setting.key));
    const value = setting.inFile ? setting.inFile.take(kept) : kept;
    if (value !== null) taken[name] = value;
  }
  return taken;
}

/** Puts `given` in `storage` -> { used, unused }: names; of a member that can't be used "brush.size". An object's members that `given` lacks stay as they are. */
export function putSettings(storage, given) {
  const used = [];
  const unused = [];
  for (const [name, value] of Object.entries(isObject(given) ? given : {})) {
    const setting = Object.hasOwn(SETTINGS, name) && SETTINGS[name].travels ? SETTINGS[name] : null;
    const right = setting ? (setting.inFile || setting).read(value) : null;
    if (right === null) {
      unused.push(name);
      continue;
    }
    const kept = setting.isObject ? parse(setting, storage.getItem(setting.key)) : null;
    const next = setting.inFile ? setting.inFile.put(kept, right) : setting.merge ? setting.merge(kept, right) : setting.isObject ? { ...kept, ...right } : right;
    if (next !== null) storage.setItem(setting.key, written(setting, next));
    else if (kept !== null) storage.removeItem(setting.key);
    if (setting.isObject) unused.push(...Object.keys(value).filter((member) => !Object.hasOwn(right, member)).map((member) => `${name}.${member}`));
    used.push(name);
  }
  return { used, unused };
}
