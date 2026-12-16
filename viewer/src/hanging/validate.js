// validate and describe: a hanging protocol checked, and put into words, without a viewer.
import { hanging } from "./rules.js";

const SCOPES = ["builtin", "org", "personal"];
const FOLDS = ["rows", "columns"];
const STUDIES = ["current", "prior"];
const PLANES = ["axial", "coronal", "sagittal"];
const VIEWS = [...PLANES, "3d"];
const CAMERAS = ["anterior", "posterior", "left", "right", "superior", "inferior"];
const MAX_SCREENS = 4;
const LAYOUTS = Object.keys(hanging.HP_LAYOUT_SHAPES);

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isTextList = (value) => Array.isArray(value) && value.every(isText);
const isIndex = (value) => Number.isInteger(value) && value >= 0;
const isBoolean = (value) => typeof value === "boolean";
const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const oneOf = (list) => [(value) => list.includes(value), `one of ${list.join(", ")}`];

// member -> [is it right, what it should be]. Any other member is an error: a protocol holds rules only, and a rule the
// viewer doesn't know would be dropped without a word.
const MATCH = {
  modalities: [isTextList, "a list of words"],
  bodyParts: [isTextList, "a list of words"],
  descriptions: [isTextList, "a list of words"],
};
const DISPLAY = {
  orient: [
    (value) => !!hanging.hpDirections(value, 2, true),
    "two patient directions (A, P, R, L, H, F) of different axes",
  ],
  align: [
    (value) => !!hanging.hpDirections(value, 2, false),
    "up to two patient directions (A, P, R, L, H, F) of different axes",
  ],
  size: oneOf([...hanging.HP_DISPLAY_SIZES]),
};
const PANE = {
  study: oneOf(STUDIES),
  rank: [isIndex, "0 or more"],
  sameAsPane: [isIndex, "a pane's index"],
  screen: [isIndex, "a screen's index"],
  modality: [isText, "a word"],
  bodyPart: [isText, "a word"],
  laterality: [isText, "a word"],
  viewPosition: [isText, "a word"],
  descriptions: [isTextList, "a list of words"],
  plane: oneOf(PLANES),
  view: oneOf(VIEWS),
  preset: [isText, "a preset's name"],
  camera: oneOf(CAMERAS),
  active: [isBoolean, "true or false"],
  fuse: [(value) => isObject(value) && isText(value.modality) && Object.keys(value).length === 1, "{ modality }"],
  display: [isObject, "an object"],
};

function checkMembers(value, members, where, errors) {
  for (const [key, held] of Object.entries(value)) {
    if (!Object.hasOwn(members, key)) errors.push(`${where}: ${key} is not known`);
    else if (held !== undefined && !members[key][0](held)) errors.push(`${where}: ${key} must be ${members[key][1]}`);
  }
}

/** Whether the viewer can hang by `protocol`. -> { valid, errors }: errors name each thing wrong, for a person. */
export function validate(protocol) {
  if (!isObject(protocol)) return { valid: false, errors: ["a protocol must be an object"] };
  const errors = [];
  const { name, scope, layout, match, panes, screens, fold } = protocol;
  if (!isText(name)) errors.push("name is missing");
  if (scope !== undefined && !SCOPES.includes(scope)) errors.push(`scope must be one of ${SCOPES.join(", ")}`);
  if (!LAYOUTS.includes(layout)) errors.push(`layout must be one of ${LAYOUTS.join(", ")}`);
  if (fold !== undefined && !FOLDS.includes(fold)) errors.push(`fold must be one of ${FOLDS.join(", ")}`);
  for (const key of ["enabled", "auto", "link"])
    if (protocol[key] !== undefined && !isBoolean(protocol[key])) errors.push(`${key} must be true or false`);
  if (match !== undefined && !isObject(match)) errors.push("match must be an object");
  else checkMembers(match || {}, MATCH, "match", errors);
  if (screens !== undefined) {
    if (!Array.isArray(screens) || screens.length < 1 || screens.length > MAX_SCREENS)
      errors.push(`screens must be a list of 1 to ${MAX_SCREENS}`);
    else
      screens.forEach((screen, i) => {
        if (!screen || !LAYOUTS.includes(screen.layout))
          errors.push(`screen ${i + 1}: layout must be one of ${LAYOUTS.join(", ")}`);
      });
  }
  if (!Array.isArray(panes) || panes.length === 0)
    return { valid: false, errors: [...errors, "a protocol needs at least one pane"] };

  const hung = hanging.protocolScreens({ layout, screens });
  const perScreen = hung.map(() => 0);
  panes.forEach((pane, i) => {
    const where = `pane ${i + 1}`;
    if (!isObject(pane)) {
      errors.push(`${where}: must be an object`);
      return;
    }
    if (pane.study === undefined) errors.push(`${where}: study is missing`);
    checkMembers(pane, PANE, where, errors);
    if (isObject(pane.display)) checkMembers(pane.display, DISPLAY, `${where}: display`, errors);
    if (isIndex(pane.sameAsPane) && (pane.sameAsPane >= panes.length || pane.sameAsPane === i))
      errors.push(`${where}: sameAsPane must be another pane's index`);
    const screen = hanging.paneScreen(pane);
    if (screen >= hung.length) errors.push(`${where}: there is no screen ${screen + 1}`);
    else perScreen[screen] += 1;
  });
  hung.forEach((screen, i) => {
    if (LAYOUTS.includes(screen.layout) && perScreen[i] > hanging.hpLayoutCells(screen.layout))
      errors.push(
        `${perScreen[i]} panes don't fit layout ${screen.layout}${hung.length > 1 ? ` of screen ${i + 1}` : ""}`,
      );
  });
  return { valid: errors.length === 0, errors };
}

const listOf = (value) => (Array.isArray(value) ? value : []);
const quoted = (words) => words.map((word) => `"${word}"`).join(" or ");

function describePane(pane) {
  if (!isObject(pane)) return "nothing";
  const prior = pane.study === "prior";
  if (Number.isInteger(pane.sameAsPane))
    return prior ? `the prior's series like pane ${pane.sameAsPane + 1}` : `the stack of pane ${pane.sameAsPane + 1}`;
  const words = [pane.modality, pane.bodyPart, pane.laterality, pane.viewPosition, pane.plane].filter(Boolean);
  if (listOf(pane.descriptions).length) words.push(quoted(pane.descriptions));
  if (pane.view) words.push(pane.view === "3d" ? "3D" : `${pane.view} MPR`);
  if (pane.rank || !words.length) words.push(pane.rank ? `series ${pane.rank + 1}` : "the main series");
  if (pane.fuse) words.push(`fused with ${pane.fuse.modality}`);
  return `${prior ? "prior " : ""}${words.join(" ")}`;
}

/** A protocol in one line: its studies, its layout (one per screen) and what each pane shows. No patient data. */
export function describe(protocol) {
  if (!isObject(protocol)) return "Not a protocol";
  const { match, panes, link } = protocol;
  const [modalities, bodyParts, descriptions] = ["modalities", "bodyParts", "descriptions"].map((key) =>
    listOf((match || {})[key]),
  );
  const studies =
    [...modalities, ...bodyParts, ...(descriptions.length ? [quoted(descriptions)] : [])].join(", ") || "Any study";
  const layout = hanging
    .protocolScreens(protocol)
    .map((screen) => screen.layout)
    .join(" + ");
  return `${studies}: ${layout}${link ? ", linked" : ""}; ${listOf(panes).map(describePane).join(", ")}`;
}
