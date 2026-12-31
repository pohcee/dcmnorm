// What hanging protocols are held to and how they are put into words, for whoever has the rules (hanging-protocol.js): the
// headless module (validate.js) and the viewer, which checks the protocol of a file (src/core/objects/hanging-protocol.js).
//
//   protocolChecks(hanging) -> { validate(protocol) -> { valid, errors }, describe(protocol) -> string }
export function protocolChecks(hanging) {
  const SCOPES = ["builtin", "org", "personal"];
  const FOLDS = ["rows", "columns"];
  const EMPTY_PANES = ["drop", "keep"];
  const STUDIES = [...hanging.HP_ROLES];
  const { HP_PRIORS } = hanging;
  const PLANES = ["axial", "coronal", "sagittal"];
  const VIEWS = [...PLANES, "3d"];
  const CAMERAS = ["anterior", "posterior", "left", "right", "superior", "inferior"];
  const MAX_SCREENS = 4;
  const MAX_STUDIES = hanging.HP_MAX_STUDIES;
  const WINDOW_UNITS = ["HU", "SUVbw"];
  const PROJECTIONS = ["mip", "minip", "average"];
  const LINK_GROUPS = ["A", "B", "C"];
  const LAYOUTS = Object.keys(hanging.HP_LAYOUT_SHAPES);

  const listOf = (value) => (Array.isArray(value) ? value : []);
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
  const isPriorPlace = (value) => value === "oldest" || (Number.isInteger(value) && value >= 1 && value <= hanging.HP_MAX_PRIOR);
  const PRIOR = { prior: [isPriorPlace, `1 to ${hanging.HP_MAX_PRIOR}, or "oldest"`] };
  const PRIORS = {
    ...Object.fromEntries(Object.entries(HP_PRIORS).map(([key, values]) => [key, oneOf(values)])),
    maxYears: [(value) => typeof value === "number" && Number.isFinite(value) && value > 0, "a number of years above 0"],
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
  const SELECTOR = {
    modality: [isText, "a word"],
    bodyPart: [isText, "a word"],
    laterality: [isText, "a word"],
    viewPosition: [isText, "a word"],
    descriptions: [isTextList, "a list of words"],
    words: [isTextList, "a list of words"],
    imageTypes: [isTextList, "a list of words"],
    plane: oneOf(PLANES),
    rank: [isIndex, "0 or more"],
  };
  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const LOOK = {
    window: [
      (value) => isObject(value) && isNumber(value.center) && isNumber(value.width) && value.width > 0 && WINDOW_UNITS.includes(value.unit),
      `{ center, width, unit }, the unit one of ${WINDOW_UNITS.join(", ")}`,
    ],
    colormap: [isText, "a colour map's name"],
    invert: [isBoolean, "true or false"],
    slab: [
      (value) => isObject(value) && isNumber(value.mm) && value.mm >= 0 && PROJECTIONS.includes(value.projection),
      `{ mm, projection }, the projection one of ${PROJECTIONS.join(", ")}`,
    ],
  };
  const FUSE_LOOK = {
    window: LOOK.window,
    colormap: LOOK.colormap,
    opacity: [(value) => isNumber(value) && value >= 0 && value <= 1, "a number from 0 to 1"],
  };
  const LINKED = {
    group: [(value) => value === null || LINK_GROUPS.includes(value), `one of ${LINK_GROUPS.join(", ")}, or null`],
    window: [isBoolean, "true or false"],
    zoomPan: [isBoolean, "true or false"],
  };
  const PANE = {
    ...SELECTOR,
    study: oneOf(STUDIES),
    blank: [isBoolean, "true or false"],
    sameAsPane: [isIndex, "a pane's index"],
    sameSeriesAs: [isIndex, "a pane's index"],
    screen: [isIndex, "a screen's index"],
    view: oneOf(VIEWS),
    preset: [isText, "a preset's name"],
    camera: oneOf(CAMERAS),
    active: [isBoolean, "true or false"],
    fuse: [(value) => isObject(value) && isText(value.modality), "an object with a modality"],
    look: [isObject, "an object"],
    linked: [isObject, "an object"],
    display: [isObject, "an object"],
  };

  function checkMembers(value, members, where, errors) {
    for (const [key, held] of Object.entries(value)) {
      if (!Object.hasOwn(members, key)) errors.push(`${where}: ${key} is not known`);
      else if (held !== undefined && !members[key][0](held)) errors.push(`${where}: ${key} must be ${members[key][1]}`);
    }
  }

  // One rule for each study that the protocol needs: an earlier study like the first one's, or another kind, which has to say
  // something, or any study would do.
  function checkStudies(studies, errors) {
    if (!Array.isArray(studies) || studies.length < 1 || studies.length > MAX_STUDIES) {
      errors.push(`studies must be a list of 1 to ${MAX_STUDIES}`);
      return;
    }
    const kinds = studies.filter((rule, i) => i === 0 || !isObject(rule) || rule.prior === undefined).length;
    studies.forEach((rule, i) => {
      const where = `study ${i + 1}`;
      if (!isObject(rule)) return void errors.push(`${where}: must be an object`);
      if (i > 0 && rule.prior !== undefined) return void checkMembers(rule, PRIOR, where, errors);
      checkMembers(rule, MATCH, where, errors);
      if (kinds > 1 && !Object.values(rule).some((list) => listOf(list).length)) errors.push(`${where}: needs a rule that tells it from the other`);
    });
  }

  /** Whether the viewer can hang by `protocol`. -> { valid, errors }: errors name each thing wrong, for a person. */
  function validate(protocol) {
    if (!isObject(protocol)) return { valid: false, errors: ["a protocol must be an object"] };
    const errors = [];
    const { name, scope, layout, match, studies, panes, screens, fold } = protocol;
    if (!isText(name)) errors.push("name is missing");
    if (scope !== undefined && !SCOPES.includes(scope)) errors.push(`scope must be one of ${SCOPES.join(", ")}`);
    if (!LAYOUTS.includes(layout)) errors.push(`layout must be one of ${LAYOUTS.join(", ")}`);
    if (fold !== undefined && !FOLDS.includes(fold)) errors.push(`fold must be one of ${FOLDS.join(", ")}`);
    const { emptyPanes } = protocol;
    if (emptyPanes !== undefined && !EMPTY_PANES.includes(emptyPanes)) errors.push(`emptyPanes must be one of ${EMPTY_PANES.join(", ")}`);
    const { priors } = protocol;
    if (priors !== undefined && !isObject(priors)) errors.push("priors must be an object");
    else checkMembers(priors || {}, PRIORS, "priors", errors);
    for (const key of ["enabled", "auto", "link"])
      if (protocol[key] !== undefined && !isBoolean(protocol[key])) errors.push(`${key} must be true or false`);
    if (match !== undefined && !isObject(match)) errors.push("match must be an object");
    else checkMembers(match || {}, MATCH, "match", errors);
    if (studies !== undefined) checkStudies(studies, errors);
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
    // Without rules for them a protocol has the open study and its latest prior.
    const known = STUDIES.slice(0, Math.max(2, listOf(studies).length));
    panes.forEach((pane, i) => {
      const where = `pane ${i + 1}`;
      if (!isObject(pane)) {
        errors.push(`${where}: must be an object`);
        return;
      }
      if (pane.study === undefined) errors.push(`${where}: study is missing`);
      checkMembers(pane, PANE, where, errors);
      const isUnknown = (study) => STUDIES.includes(study) && !known.includes(study);
      if (isUnknown(pane.study)) errors.push(`${where}: studies has no rule for "${pane.study}"`);
      if (isObject(pane.display)) checkMembers(pane.display, DISPLAY, `${where}: display`, errors);
      if (isObject(pane.look)) checkMembers(pane.look, LOOK, `${where}: look`, errors);
      if (isObject(pane.linked)) checkMembers(pane.linked, LINKED, `${where}: linked`, errors);
      if (isObject(pane.fuse)) {
        const { look, study, ...selector } = pane.fuse;
        if (study !== undefined && !STUDIES.includes(study)) errors.push(`${where}: fuse: study must be ${PANE.study[1]}`);
        else if (isUnknown(study)) errors.push(`${where}: fuse: studies has no rule for "${study}"`);
        checkMembers(selector, SELECTOR, `${where}: fuse`, errors);
        if (look !== undefined && !isObject(look)) errors.push(`${where}: fuse: look must be an object`);
        else checkMembers(look || {}, FUSE_LOOK, `${where}: fuse: look`, errors);
      }
      if (isIndex(pane.sameSeriesAs) && pane.sameSeriesAs >= i) errors.push(`${where}: sameSeriesAs must be an earlier pane's index`);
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

  const quoted = (words) => words.map((word) => `"${word}"`).join(" or ");

  // which(role): what a study is called.
  function describePane(pane, which) {
    if (!isObject(pane)) return "nothing";
    if (pane.blank) return "empty";
    const study = which(pane.study);
    if (Number.isInteger(pane.sameAsPane))
      return study ? `the ${study}'s series like pane ${pane.sameAsPane + 1}` : `the stack of pane ${pane.sameAsPane + 1}`;
    const words = [pane.modality, pane.bodyPart, pane.laterality, pane.viewPosition, pane.plane].filter(Boolean);
    words.push(...listOf(pane.imageTypes));
    for (const key of ["descriptions", "words"]) if (listOf(pane[key]).length) words.push(quoted(pane[key]));
    if (pane.view) words.push(pane.view === "3d" ? "3D" : `${pane.view} MPR`);
    if (pane.rank || !words.length) words.push(pane.rank ? `series ${pane.rank + 1}` : "the main series");
    if (pane.fuse) words.push(`fused with ${pane.fuse.study ? `the ${which(pane.fuse.study) || "current study"}'s ` : ""}${pane.fuse.modality}`);
    return `${study ? `${study} ` : ""}${words.join(" ")}`;
  }

  function describeRule(rule, between) {
    if (isObject(rule) && rule.prior !== undefined) return { 1: "the prior", oldest: "the oldest prior" }[rule.prior] || `prior ${rule.prior}`;
    const [modalities, bodyParts, descriptions] = ["modalities", "bodyParts", "descriptions"].map((key) =>
      listOf((rule || {})[key]),
    );
    const all = [modalities.join(between), ...bodyParts, descriptions.length ? quoted(descriptions) : ""];
    return all.filter(Boolean).join(", ") || "Any study";
  }

  // Which priors count, where that isn't the default.
  function describePriors(priors) {
    const { bodyPart, laterality, modality, unknown, maxYears } = hanging.hpPriorsRule(priors);
    return [
      bodyPart === "same" && "of the same body part only",
      bodyPart === "any" && "of any body part",
      laterality === "any" && bodyPart !== "any" && "of either side",
      modality === "any" && "of any modality",
      unknown === "hide" && bodyPart !== "any" && "none of an unknown body part",
      Number.isFinite(maxYears) && `up to ${maxYears} ${maxYears === 1 ? "year" : "years"} old`,
    ].filter(Boolean).join(", ");
  }

  /** A protocol in one line: its studies, its layout (one per screen) and what each pane shows. No patient data. */
  function describe(protocol) {
    if (!isObject(protocol)) return "Not a protocol";
    const { match, panes, link } = protocol;
    const rules = Array.isArray(protocol.studies) && protocol.studies.length ? protocol.studies : null;
    // Of `match` any of the modalities will do, of a rule of `studies` all of them are needed.
    const studies = rules ? rules.map((rule) => describeRule(rule, "/")).join(" and ") : describeRule(match, ", ");
    const which = (role) => {
      const at = STUDIES.indexOf(role);
      if (at < 1) return "";
      const rule = listOf(rules)[at];
      if (at === 1 && (!rules || rules.length < 3)) return "prior";
      return isObject(rule) && rule.prior !== undefined ? describeRule(rule).replace(/^the /, "") : `study ${at + 1}`;
    };
    const layout = hanging
      .protocolScreens(protocol)
      .map((screen) => screen.layout)
      .join(" + ");
    const said = describePriors(protocol.priors);
    return `${studies}: ${layout}${said ? `, priors ${said}` : ""}${link ? ", linked" : ""}${protocol.emptyPanes === "keep" ? ", empty panes kept" : ""}; ${listOf(panes).map((pane) => describePane(pane, which)).join(", ")}`;
  }

  return { validate, describe };
}
