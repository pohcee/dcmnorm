// Hanging Protocol objects (DICOM PS3.3 A.44, SOP class 1.2.840.10008.5.1.4.38.1): a protocol of the viewer as one, and one
// of any maker as a protocol of the viewer.
//
//   buildHangingProtocol(protocol, { rules, now?, equipment? }) -> { kind, dataset, sopInstanceUid }, for encodeObject
//   parseHangingProtocol(dataset, { rules }) -> { protocol, notes }   dataset: DICOM JSON keyed by tags in hex.
//     Throws an Error with a code: "not-a-protocol", "no-panes".
//
// The standard part says what the standard has words for: which modalities, a pane's series by its attributes, planes, 3D,
// slabs, fused series, a palette, the CT windows it names, the linked panes, the nth or the oldest prior. The rest (words of a description, "the second
// such series", a window of any other width, an overlay of another study than the pane's) has none, so the protocol as it is goes along in the
// private block, (0099,2012), and that is what this viewer reads back. A file without it is read as far as it can be, and
// notes says what is left: { code, pane?, what? }, put into words by hanging-dialogs.js.
//
// The object is about no patient: rules only, as a protocol is, and no name of who made it.
// rules: hanging-protocol.js (DV.hangingRules).
import { protocolChecks } from "../../hanging/checks.js";
import { PRIVATE, EQUIPMENT_DEFAULT, el, empty, seq, code, randomUid, lo, sh, cs, dtOf, daOf, tmOf } from "./common.js";

export const HANGING_PROTOCOL = "1.2.840.10008.5.1.4.38.1";
const PROTOCOL_TAG = "00992012";
const PALETTE_CLASS = "1.2.840.10008.5.1.4.39.1";
const PALETTES = {
  "hot-iron": "1.2.840.10008.1.5.1", pet: "1.2.840.10008.1.5.2", "hot-metal-blue": "1.2.840.10008.1.5.3",
};
// VOI Type (0072,0702): the windows of the viewer's own presets.
const VOI = { LUNG: [-600, 1500], MEDIASTINUM: [50, 350], LIVER: [60, 160], SOFT_TISSUE: [40, 400], BONE: [480, 2500], BRAIN: [40, 80] };
const PLANES = { axial: "TRANSVERSE", coronal: "CORONAL", sagittal: "SAGITTAL" };
const CAMERA_PLANES = { anterior: "CORONAL", posterior: "CORONAL", left: "SAGITTAL", right: "SAGITTAL", superior: "TRANSVERSE", inferior: "TRANSVERSE" };
const PROJECTION_PRESETS = { mip: "MIP" };
// What an image set is for when the protocol names no modality: a selector is required, and this one leaves none out.
const ANY_MODALITY = ["CR", "CT", "DX", "ES", "GM", "IO", "IVUS", "MG", "MR", "NM", "OCT", "OP", "OT", "PT", "PX", "RF", "SC", "SM", "US", "XA", "XC"];
const OVERLAID = ["PT", "NM"]; // of a blended display, what goes over the other
const CONTENT = ["name", "auto", "match", "studies", "layout", "link", "panes", "screens", "fold", "emptyPanes", "priors"];
const GROUPS = ["A", "B", "C"];
const SCREEN_PX = { rows: 1920, columns: 1200 };

const T = {
  bodyPart: "00180015", modality: "00080060", laterality: "00200060", imageLaterality: "00200062", viewPosition: "00185101",
  imageType: "00080008", seriesDescription: "0008103E", protocolName: "00181030", studyDescription: "00081030", sopClass: "00080016",
};
const NAMES = {
  [T.bodyPart]: "Body Part Examined", [T.modality]: "Modality", [T.laterality]: "Laterality", [T.imageLaterality]: "Image Laterality",
  [T.viewPosition]: "View Position", [T.imageType]: "Image Type", [T.seriesDescription]: "Series Description",
  [T.protocolName]: "Protocol Name", [T.studyDescription]: "Study Description", [T.sopClass]: "SOP Class UID",
  "00200011": "Series Number", "00200013": "Instance Number", "00080008": "Image Type", "00280010": "Rows", "00280011": "Columns",
  "00180050": "Slice Thickness", "00189004": "Content Qualification", "00080032": "Acquisition Time", "00180081": "Echo Time",
  "00180080": "Repetition Time", "00181210": "Convolution Kernel", "00280051": "Corrected Image", "00201041": "Slice Location",
};
const upper = (value) => String(value == null ? "" : value).trim().toUpperCase();
const unique = (list) => [...new Set(list)];

// ---- Writing ----

const selectorValue = {
  CS: (values) => ({ "00720062": el("CS", ...values) }),
};
// A rule on one attribute, any of `values`.
const selector = (tag, values) => ({ "00720026": el("AT", tag), "00720050": el("CS", "CS"), ...selectorValue.CS(values), "00720028": el("US", 0) });
const filter = (tag, values) => ({ ...selector(tag, values), "00720406": el("CS", "MEMBER_OF") });

// Whose rules a pane goes by: those of the pane it follows.
function resolved(panes, pane) {
  const followed = Number.isInteger(pane.sameAsPane) ? panes[pane.sameAsPane] : null;
  return followed && followed !== pane ? { ...followed, ...pane, blank: pane.blank } : pane;
}

// Where cell `index` of a layout is on all the screens together: left, top, right, bottom, from the lower left corner.
function boxOf(index, [rows, columns], screen, screens) {
  const row = Math.floor(index / columns);
  const column = index % columns;
  const x = (at) => (screen + at / columns) / screens;
  return [x(column), 1 - row / rows, x(column + 1), 1 - (row + 1) / rows];
}

const shapeOf = (rules, layout) => rules.HP_LAYOUT_SHAPES[layout] || [1, 1];

function shownAs(pane) {
  const out = { "00720500": undefined };
  const look = pane.look || {};
  if (pane.fuse) out["00720500"] = el("CS", "COLOR");
  const thick = (mm) => {
    out["00720512"] = el("FD", mm);
    out["00720514"] = el("FD", mm);
  };
  if (pane.view === "3d") {
    out["00720510"] = el("CS", "3D_RENDERING");
    out["00720516"] = el("CS", CAMERA_PLANES[pane.camera] || "CORONAL");
    const projection = PROJECTION_PRESETS[pane.preset];
    out["00720520"] = projection ? el("CS", projection) : el("CS", "VOLUME", ...(pane.preset ? [cs(pane.preset.replace(/-/g, "_"))] : []));
  } else if (pane.view) {
    const mm = look.slab ? look.slab.mm : 0;
    out["00720510"] = el("CS", mm > 0 ? "SLAB" : "MPR");
    out["00720516"] = el("CS", PLANES[pane.view]);
    thick(mm > 0 ? mm : 1);
  }
  const { window } = look;
  const voi = window && window.unit === "HU" && Object.keys(VOI).find((name) => VOI[name][0] === window.center && VOI[name][1] === window.width);
  if (voi) out["00720702"] = el("CS", voi);
  const colormap = pane.fuse ? (pane.fuse.look || {}).colormap : look.colormap;
  if (PALETTES[colormap]) {
    out["00720704"] = el("CS", upper(colormap).replace(/-/g, "_"));
    out["00720705"] = seq({ "00081150": el("UI", PALETTE_CLASS), "00081155": el("UI", PALETTES[colormap]) });
  }
  if (!!look.invert !== (look.colormap === "inverted")) out["00720706"] = el("CS", "YES");
  const display = pane.display || {};
  if (display.size === "true") out["00720710"] = el("CS", "YES");
  if (display.orient) {
    const [right, down] = display.orient;
    out["00720700"] = el("CS", right, down);
    const opposite = { A: "P", P: "A", R: "L", L: "R", H: "F", F: "H" };
    for (const at of display.align || []) {
      if (at === right || at === opposite[right]) out["00720717"] = el("CS", at === right ? "RIGHT" : "LEFT");
      if (at === down || at === opposite[down]) out["00720718"] = el("CS", at === down ? "BOTTOM" : "TOP");
    }
  }
  for (const tag of Object.keys(out)) if (!out[tag]) delete out[tag];
  return out;
}

function filtersOf(pane) {
  const out = [];
  const modalities = [pane.modality, pane.fuse && pane.fuse.modality].filter(Boolean).map(cs);
  // Without its own modality a fused pane shows whichever comes first with the other over it: that has no rule here.
  if (modalities.length && !(pane.fuse && !pane.modality)) out.push(filter(T.modality, unique(modalities)));
  if (pane.bodyPart) out.push(filter(T.bodyPart, [cs(pane.bodyPart)]));
  if (pane.laterality) out.push(filter(T.laterality, [cs(pane.laterality)]));
  if (pane.viewPosition) out.push(filter(T.viewPosition, [cs(pane.viewPosition)]));
  for (const type of pane.imageTypes || []) out.push(filter(T.imageType, [cs(type)]));
  if (pane.plane) {
    out.push({ "00720402": el("CS", "IMAGE_PLANE"), "00720050": el("CS", "CS"), "00720062": el("CS", PLANES[pane.plane]), "00720406": el("CS", "MEMBER_OF"), "00720028": el("US", 1) });
  }
  return out;
}

export function buildHangingProtocol(protocol, { rules, now = new Date(), equipment } = {}) {
  const checked = protocolChecks(rules).validate(protocol);
  if (!checked.valid) throw Object.assign(new Error(checked.errors.join("; ")), { code: "invalid_protocol", errors: checked.errors });
  const kept = Object.fromEntries(CONTENT.filter((key) => protocol[key] !== undefined).map((key) => [key, protocol[key]]));
  const screens = rules.protocolScreens(protocol);
  // A blended display is of one image set: a pane with an overlay of another study is written as the series that is under it.
  const isAcross = (pane) => !!pane.fuse && !!pane.fuse.study && pane.fuse.study !== pane.study;
  const panes = protocol.panes.map((pane) => resolved(protocol.panes, pane)).map((pane) => (isAcross(pane) ? { ...pane, fuse: undefined } : pane));
  const studies = protocol.studies || [protocol.match || {}];
  const modalitiesOf = (rule) => ((rule && rule.modalities) || []).map(cs).filter(Boolean);

  // One set of images for the open study and one for each other. A prior is of the same kind unless a rule of its own says.
  const roles = rules.HP_ROLES.filter((role) => role === "current" || panes.some((pane) => pane.study === role && !pane.blank));
  const setItems = roles.map((role, i) => {
    const rule = studies[rules.HP_ROLES.indexOf(role)] || { prior: 1 };
    const isCurrent = role === "current";
    const wanted = modalitiesOf(isCurrent || rule.prior === undefined ? rule : studies[0]);
    // The nth prior is n\n, the oldest -1\-1. Another kind of study: the latest that its modalities find.
    const place = rule.prior === "oldest" ? -1 : rule.prior || 1;
    return {
      "00720022": seq({ "00720024": el("CS", wanted.length ? "NO_MATCH" : "MATCH"), ...selector(T.modality, wanted.length ? wanted : ANY_MODALITY) }),
      "00720030": seq({
        "00720032": el("US", i + 1),
        "00720034": el("CS", isCurrent ? "RELATIVE_TIME" : "ABSTRACT_PRIOR"),
        ...(isCurrent ? { "00720038": el("US", 0, 0), "0072003A": el("CS", "SECONDS") } : { "0072003C": el("SS", place, place) }),
        "00720040": el("LO", isCurrent ? "Current" : rule.prior === "oldest" ? "Oldest prior" : place > 1 ? `Prior ${place}` : "Prior"),
      }),
    };
  });

  const placed = new Map(screens.map((_, i) => [i, 0]));
  const linked = new Map();
  const sets = [];
  panes.forEach((pane, i) => {
    const screen = rules.paneScreen(protocol.panes[i]);
    const cell = placed.get(screen);
    placed.set(screen, cell + 1);
    if (pane.blank) return;
    const number = sets.length + 1;
    const group = !protocol.link ? null : pane.linked ? pane.linked.group : "A";
    if (group) linked.set(group, [...(linked.get(group) || []), number]);
    const filters = filtersOf(pane);
    sets.push({
      "00720202": el("US", number),
      "00720203": el("LO", `Pane ${i + 1}`),
      "00720204": el("US", 1),
      "00720032": el("US", roles.indexOf(pane.study) + 1),
      "00720300": seq({
        "00720302": el("US", 1),
        "00720108": el("FD", ...boxOf(cell, shapeOf(rules, screens[screen].layout), screen, screens.length)),
        "00720304": el("CS", "STACK"),
      }),
      "00720400": seq(...filters),
      "00720600": seq({ "00720602": el("CS", "ALONG_AXIS"), "00720604": el("CS", "INCREASING") }),
      ...shownAs(pane),
    });
  });

  const wanted = unique(studies.flatMap(modalitiesOf));
  const named = { ...EQUIPMENT_DEFAULT, ...(equipment || {}) };
  const sopInstanceUid = randomUid();
  const groups = [...linked.values()].filter((numbers) => numbers.length > 1);
  const definition = (first) => ({ ...first, "00081032": empty("SQ"), "0040100A": empty("SQ") });
  const dataset = {
    "00020001": { vr: "OB", InlineBinary: "AAE=" },
    "00020002": el("UI", HANGING_PROTOCOL),
    "00020003": el("UI", sopInstanceUid),
    "00080005": el("CS", "ISO_IR 192"),
    "00080012": el("DA", daOf(now)),
    "00080013": el("TM", tmOf(now)),
    "00080016": el("UI", HANGING_PROTOCOL),
    "00080018": el("UI", sopInstanceUid),
    "00080070": el("LO", lo(named.manufacturer)),
    "00081090": el("LO", lo(named.model)),
    "00720002": el("SH", sh(protocol.name)),
    "00720004": el("LO", lo(protocol.name)),
    "00720006": el("CS", protocol.scope === "org" ? "SITE" : "SINGLE_USER"),
    "00720008": el("LO", lo(named.model)),
    "0072000A": el("DT", dtOf(now)),
    "0072000C": wanted.length
      ? seq(...wanted.map((modality) => definition({ [T.modality]: el("CS", modality) })))
      : seq(definition({ "00082218": seq(code("38266002", "SCT", "Entire body")), [T.laterality]: empty("CS") })),
    "0072000E": empty("SQ"),
    "00720014": el("US", roles.length - 1),
    "00720020": seq(...setItems),
    "00720100": el("US", screens.length),
    "00720102": seq(...screens.map((_, i) => ({
      "00720104": el("US", SCREEN_PX.rows), "00720106": el("US", SCREEN_PX.columns),
      "00720108": el("FD", i / screens.length, 1, (i + 1) / screens.length, 0),
      "0072010A": el("US", 8), "0072010C": el("US", 8),
    }))),
    "00720200": seq(...sets),
    // Partial Data Display Handling: what becomes of the places that the study has nothing for.
    "00720208": el("CS", protocol.emptyPanes === "keep" ? "MAINTAIN_LAYOUT" : "ADAPT_LAYOUT"),
    ...(groups.length ? { "00720210": seq(...groups.map((numbers) => ({ "00720212": el("US", ...numbers) }))) } : {}),
    [PRIVATE.creatorTag]: el("LO", PRIVATE.creator),
    [PROTOCOL_TAG]: el("UT", JSON.stringify({ v: 1, protocol: kept })),
  };
  return { kind: "hanging-protocol", dataset, sopInstanceUid };
}

// ---- Reading ----

const at = (item, tag) => (item ? item[tag] || item[tag.toLowerCase()] : undefined);
const valuesOf = (item, tag) => {
  const element = at(item, tag);
  const value = element && element.Value;
  return (Array.isArray(value) ? value : value === undefined ? [] : [value]).filter((one) => one !== null && one !== undefined);
};
const first = (item, tag) => valuesOf(item, tag)[0];
const items = (item, tag) => valuesOf(item, tag).filter((one) => one && typeof one === "object");
const text = (item, tag) => String(first(item, tag) ?? "").trim();
const numbers = (item, tag) => valuesOf(item, tag).map(Number);
const tagOf = (value) => String(value == null ? "" : value).replace(/[^0-9a-f]/gi, "").toUpperCase().padStart(8, "0");
const nameOf = (tag) => NAMES[tag] || `(${tag.slice(0, 4)},${tag.slice(4)})`;
const SELECTOR_VALUES = ["00720060", "00720062", "00720064", "00720066", "00720068", "0072006A", "0072006C", "0072006E", "00720070",
  "00720072", "00720074", "00720076", "00720078", "0072007A", "0072007C", "0072007E", "0072007F"];

// The protocol that this viewer put into the file, or null: also null when it isn't one that can be hung.
function ownProtocol(dataset, validate) {
  for (let block = 0x10; block <= 0xff; block += 1) {
    const slot = block.toString(16).toUpperCase().padStart(2, "0");
    if (text(dataset, `009900${slot}`) !== PRIVATE.creator) continue;
    try {
      const { protocol } = JSON.parse(text(dataset, `0099${slot}12`));
      if (validate(protocol).valid) return Object.fromEntries(CONTENT.filter((key) => protocol[key] !== undefined).map((key) => [key, protocol[key]]));
    } catch {
      /* not one we wrote, or cut short: the standard part is read */
    }
  }
  return null;
}

const MODALITY_OF_CLASS = [
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.2(\.|$)/, "CT"], [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.4(\.|$)/, "MR"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.(128|130)(\.|$)/, "PT"], [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.20$/, "NM"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.1\.2(\.|$)/, "MG"], [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.1\.1(\.|$)/, "DX"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.1$/, "CR"], [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.(3|6)\.1$/, "US"],
  [/^1\.2\.840\.10008\.5\.1\.4\.1\.1\.77\.1\.6$/, "SM"],
];

// A rule on an attribute as { modalities?, bodyPart?, ... }, or null when the viewer has none like it.
function readSelector(item) {
  const tag = tagOf(first(item, "00720026"));
  const operator = text(item, "00720406");
  const values = SELECTOR_VALUES.flatMap((held) => valuesOf(item, held)).map((value) => String(value).trim()).filter(Boolean);
  if ((operator && operator !== "MEMBER_OF") || at(item, "00720404") || at(item, "00720052") || at(item, "00209167") || !values.length) return { tag, rule: null };
  const one = values.length === 1 ? values[0] : null;
  const rule = {
    [T.modality]: () => ({ modalities: unique(values.map(upper)) }),
    [T.sopClass]: () => {
      const found = values.map((uid) => (MODALITY_OF_CLASS.find(([like]) => like.test(uid)) || [])[1]);
      return found.every(Boolean) ? { modalities: unique(found) } : null;
    },
    [T.bodyPart]: () => one && { bodyPart: upper(one) },
    [T.laterality]: () => one && { laterality: upper(one) },
    [T.imageLaterality]: () => one && { laterality: upper(one) },
    [T.viewPosition]: () => one && { viewPosition: upper(one) },
    [T.imageType]: () => one && { imageTypes: [upper(one)] },
    [T.seriesDescription]: () => ({ descriptions: values }),
    [T.protocolName]: () => ({ descriptions: values }),
    [T.studyDescription]: () => ({ studyDescriptions: values }),
  }[tag];
  return { tag, rule: (rule && rule()) || null };
}

// Every rule of a file has to hold. Of descriptions a pane takes any one of its own, so that a second list of them can't be
// said here: the first stays, and `clash(key)` is called. The same for a second value of what a pane has one of.
function merge(into, rule, clash) {
  for (const [key, value] of Object.entries(rule)) {
    const isSame = JSON.stringify(into[key]) === JSON.stringify(value);
    if (into[key] !== undefined && !isSame && !["modalities", "imageTypes"].includes(key)) {
      clash();
      continue;
    }
    if (key === "modalities" && into.modalities) into.modalities = into.modalities.filter((one) => value.includes(one));
    else if (Array.isArray(value) && key !== "modalities") into[key] = unique([...(into[key] || []), ...value]);
    else into[key] = value;
  }
}

// The sets of images: number -> { role, prior?, rule }: role is null for more studies than a protocol can have, prior the place
// among the priors, as a rule of `studies` has it.
function readSets(dataset, { HP_ROLES, HP_MAX_PRIOR }, note) {
  const out = new Map();
  const priors = [];
  for (const item of items(dataset, "00720020")) {
    const rule = {};
    for (const one of items(item, "00720022")) {
      const { tag, rule: read } = readSelector(one);
      if (!read) note("rule", { what: nameOf(tag) });
      else if (!(read.modalities && ANY_MODALITY.every((modality) => read.modalities.includes(modality)))) merge(rule, read, () => note("rule", { what: nameOf(tag) }));
    }
    for (const one of items(item, "00720030")) {
      const number = Number(first(one, "00720032"));
      const time = numbers(one, "00720038");
      const abstract = numbers(one, "0072003C");
      const isCurrent = text(one, "00720034") !== "ABSTRACT_PRIOR" && !time[0] && !time[1];
      const set = { role: isCurrent ? "current" : null, rule };
      out.set(number, set);
      if (!isCurrent) {
        // How far back: the nth prior, else the time in its unit.
        const unit = { SECONDS: 1 / 86400, MINUTES: 1 / 1440, HOURS: 1 / 24, DAYS: 1, WEEKS: 7, MONTHS: 30, YEARS: 365 }[text(one, "0072003A")] || 1;
        const isNth = abstract.length > 0;
        const back = isNth ? (abstract[0] < 0 ? Infinity : abstract[0]) : Math.min(...(time.length ? time : [0])) * unit;
        priors.push({ set, back, isNth, isOne: isNth && (abstract.length === 1 || abstract[0] === abstract[1]) });
      }
    }
  }
  priors.sort((a, b) => a.back - b.back);
  // Sets of one study (its CT, its PET) are one prior; the next further back is another study.
  const steps = unique(priors.map((prior) => prior.back));
  for (const { set, back, isNth, isOne } of priors) {
    const step = steps.indexOf(back);
    set.role = HP_ROLES[step + 1] || null;
    if (!set.role) continue;
    set.prior = back === Infinity ? "oldest" : Math.min(isNth ? Math.max(1, back) : step + 1, HP_MAX_PRIOR);
    // A time, or several priors at once: the nearest that the viewer has.
    if (!isOne || (isNth && set.prior !== "oldest" && set.prior !== back)) note("prior");
  }
  return out;
}

// How a display set shows its images -> members of a pane.
function readShown(item, note) {
  const out = {};
  const look = {};
  const display = {};
  const direction = text(item, "00720516");
  const plane = Object.keys(PLANES).find((name) => PLANES[name] === direction);
  const type = text(item, "00720510");
  const thickness = Number(first(item, "00720512")) || 0;
  if (type === "3D_RENDERING") {
    out.view = "3d";
    const kind = valuesOf(item, "00720520").map(upper);
    if (kind[0] === "MIP") out.preset = "mip";
    const own = String(kind[1] || "").toLowerCase().replace(/_/g, "-");
    if (["ct-bone", "ct-soft-tissue", "ct-lung", "ct-angio", "minip", "average"].includes(own)) out.preset = own;
    if (kind[0] === "SURFACE") note("shown", { what: "SURFACE" });
    if (direction && direction !== "OBLIQUE") out.camera = { SAGITTAL: "left", CORONAL: "anterior", TRANSVERSE: "inferior" }[direction];
  } else if (type === "MPR" || type === "SLAB") {
    if (plane) {
      out.view = plane;
      if (type === "SLAB" && thickness > 0) look.slab = { mm: thickness, projection: "average" };
    } else note("shown", { what: `${type} ${direction}`.trim() });
  } else if (type) note("shown", { what: type });

  const voi = text(item, "00720702");
  if (VOI[voi]) look.window = { center: VOI[voi][0], width: VOI[voi][1], unit: "HU" };
  else if (voi) note("shown", { what: voi });
  const palette = text(first(item, "00720705"), "00081155");
  const colour = upper(text(item, "00720704")).toLowerCase().replace(/_/g, "-");
  const colormap = Object.keys(PALETTES).find((name) => PALETTES[name] === palette) || (PALETTES[colour] ? colour : null);
  if (colormap) look.colormap = colormap;
  else if (colour && colour !== "black-body") note("shown", { what: upper(colour).replace(/-/g, "_") });
  else if (colour) look.colormap = "hot-iron";
  if (text(item, "00720706") === "YES") look.invert = true;
  if (text(item, "00720710") === "YES") display.size = "true";

  const orient = valuesOf(item, "00720700").map(upper);
  if (orient.length === 2 && orient.every((letters) => /^[APRLHF]+$/.test(letters))) {
    const [right, down] = (display.orient = orient.map((letters) => letters[0]));
    const opposite = { A: "P", P: "A", R: "L", L: "R", H: "F", F: "H" };
    const across = { LEFT: opposite[right], RIGHT: right }[text(item, "00720717")];
    const along = { TOP: opposite[down], BOTTOM: down }[text(item, "00720718")];
    if (across || along) display.align = [across, along].filter(Boolean);
  }
  if (Object.keys(look).length) out.look = look;
  if (Object.keys(display).length) out.display = display;
  return out;
}

function readPane(item, set, note) {
  const role = set && set.role;
  if (!role) {
    note("study");
    return { study: "current", blank: true };
  }
  const rule = {};
  const { studyDescriptions, ...own } = set.rule; // of the study, not of one of its series
  if (own.modalities || own.bodyPart || own.laterality || own.viewPosition || own.imageTypes || own.descriptions) merge(rule, own, () => {});
  for (const one of items(item, "00720400")) {
    const category = text(one, "00720402");
    if (category) {
      const values = valuesOf(one, "00720062").map(upper);
      const plane = Object.keys(PLANES).find((name) => PLANES[name] === values[0]);
      if (category === "IMAGE_PLANE" && values.length === 1 && plane && ["", "MEMBER_OF"].includes(text(one, "00720406"))) rule.plane = plane;
      else note("rule", { what: category });
      continue;
    }
    const { tag, rule: read } = readSelector(one);
    if (!read || read.studyDescriptions) note("rule", { what: nameOf(tag) });
    else merge(rule, read, () => note("rule", { what: nameOf(tag) }));
  }
  const { modalities = [], ...pane } = rule;
  const isBlended = !!text(item, "00720500");
  const over = isBlended ? modalities.find((modality) => OVERLAID.includes(modality)) : null;
  const base = over && modalities.find((modality) => !OVERLAID.includes(modality));
  if (isBlended && !base) note("shown", { what: "blending" });
  if (modalities.length === 1) pane.modality = modalities[0];
  else if (base) pane.modality = base;
  else if (modalities.length > 1) note("rule", { what: `${nameOf(T.modality)} ${modalities.join(", ")}` }); // a pane is for one

  for (const one of items(item, "00720600")) {
    const tag = tagOf(first(one, "00720026"));
    const by = text(one, "00720602");
    if (by !== "ALONG_AXIS" && !(at(one, "00720026") && ["00200013", "00201041", "00200032"].includes(tag))) note("sort", { what: by || nameOf(tag) });
    else if (text(one, "00720604") === "DECREASING") note("sort", { what: "DECREASING" });
  }
  const boxes = items(item, "00720300");
  const kind = text(boxes[0], "00720304");
  if (boxes.length > 1 || kind === "TILED" || kind === "CINE") note("box", { what: kind || "TILED" });

  const { look, ...shown } = readShown(item, note);
  Object.assign(pane, { study: role }, shown);
  if (base) {
    pane.fuse = { modality: over };
    if (look && look.colormap) {
      pane.fuse.look = { colormap: look.colormap };
      delete look.colormap;
    }
  }
  if (look && Object.keys(look).length) pane.look = look;
  if (pane.view && pane.plane) delete pane.plane; // made of any stack
  return pane;
}

const middle = ([left, top, right, bottom]) => [(left + right) / 2, (top + bottom) / 2];
const isNear = (a, b) => Math.abs(a - b) < 0.02;

// The layout of one screen for `boxes` (left, top, right, bottom in the screen) -> { layout, cells: a cell for each }.
function layoutOf(boxes, rules, note) {
  const names = Object.keys(rules.HP_LAYOUT_SHAPES).sort((a, b) => rules.hpLayoutCells(a) - rules.hpLayoutCells(b));
  // One over several cells goes to the first of them.
  const cellOf = (box, [rows, columns]) => {
    const [x, y] = middle(box);
    const within = (value, count) => Math.min(count - 1, Math.max(0, Math.floor(value * count - 1e-6)));
    return within(1 - y, rows) * columns + within(x, columns);
  };
  const fits = names.map((layout) => {
    const shape = rules.HP_LAYOUT_SHAPES[layout];
    const cells = boxes.map((box) => cellOf(box, shape));
    const isExact = boxes.every((box, i) => boxOf(cells[i], shape, 0, 1).every((value, k) => isNear(value, box[k])));
    return { layout, cells, isExact, isDistinct: new Set(cells).size === boxes.length };
  }).filter((one) => one.isDistinct);
  const exact = fits.find((one) => one.isExact);
  if (exact) return exact;
  note("layout");
  const near = fits.find((one) => rules.hpLayoutCells(one.layout) <= boxes.length + 1);
  if (near) return near;
  // No layout has the places: side by side in the order they are read.
  const layout = names.find((name) => rules.hpLayoutCells(name) >= boxes.length) || names[names.length - 1];
  const order = boxes.map((box, i) => ({ i, at: middle(box) })).sort((a, b) => (isNear(a.at[1], b.at[1]) ? a.at[0] - b.at[0] : b.at[1] - a.at[1]));
  const cells = [];
  order.forEach(({ i }, cell) => (cells[i] = cell));
  return { layout, cells };
}

export function parseHangingProtocol(dataset, { rules }) {
  const fail = (code, message) => {
    throw Object.assign(new Error(message), { code });
  };
  if (text(dataset, T.sopClass) !== HANGING_PROTOCOL) fail("not-a-protocol", "the file is not a DICOM Hanging Protocol");
  const { validate } = protocolChecks(rules);
  const own = ownProtocol(dataset, validate);
  if (own) return { protocol: own, notes: [] };

  const notes = [];
  const note = (code, more = {}) => {
    const one = { code, ...more };
    if (!notes.some((held) => held.code === code && held.pane === one.pane && held.what === one.what)) notes.push(one);
  };

  let shown = items(dataset, "00720200");
  // Presentation groups are steps through the images: the first is the protocol.
  const groups = unique(shown.map((item) => Number(first(item, "00720204")) || 1)).sort((a, b) => a - b);
  if (groups.length > 1) note("steps", { what: String(groups.length) });
  shown = shown.filter((item) => (Number(first(item, "00720204")) || 1) === groups[0]);
  const placed = shown.map((item) => {
    const boxes = items(item, "00720300").map((box) => numbers(box, "00720108")).filter((box) => box.length === 4 && box.every(Number.isFinite));
    if (!boxes.length) return null;
    const [lefts, tops, rights, bottoms] = [0, 1, 2, 3].map((k) => boxes.map((box) => box[k]));
    return { item, box: [Math.min(...lefts), Math.max(...tops), Math.max(...rights), Math.min(...bottoms)] };
  }).filter(Boolean);
  if (!placed.length) fail("no-panes", "the file's protocol has no place on the screen for any images");

  const sets = readSets(dataset, rules, note);
  const rolesOf = (role) => [...sets.values()].filter((set) => set.role === role).map((set) => set.rule);

  // Which screen each is on: the one its middle is in.
  let screens = items(dataset, "00720102").map((item) => numbers(item, "00720108")).filter((box) => box.length === 4 && box[2] > box[0] && box[1] > box[3]);
  if (!screens.length) screens = [[0, 1, 1, 0]];
  const isOn = ([left, top, right, bottom], [x, y]) => x >= left && x <= right && y <= top && y >= bottom;
  let used = screens.map((box) => ({ box, held: placed.filter((one) => screens.find((other) => isOn(other, middle(one.box))) === box) })).filter((one) => one.held.length);
  if (used.length > 4 || !used.length || used.reduce((sum, one) => sum + one.held.length, 0) < placed.length) {
    note("layout");
    used = [{ box: [0, 1, 1, 0], held: placed }];
  }

  const panes = [];
  const paneOf = new Map(); // display set number -> index of its pane
  const layouts = used.map(({ box: [left, top, right, bottom], held }, screen) => {
    const boxes = held.map(({ box }) => [(box[0] - left) / (right - left), (box[1] - bottom) / (top - bottom), (box[2] - left) / (right - left), (box[3] - bottom) / (top - bottom)]);
    const { layout, cells } = layoutOf(boxes, rules, note);
    const count = Math.min(rules.hpLayoutCells(layout), Math.max(...cells) + 1);
    if (count < held.length) note("panes", { what: String(held.length - count) });
    for (let cell = 0; cell < count; cell += 1) {
      const at_ = cells.indexOf(cell);
      const index = panes.length;
      const pane = at_ < 0 ? { study: "current", blank: true }
        : readPane(held[at_].item, sets.get(Number(first(held[at_].item, "00720032"))), (code, more) => note(code, { pane: index + 1, ...more }));
      if (screen) pane.screen = screen;
      if (at_ >= 0) paneOf.set(Number(first(held[at_].item, "00720202")), index);
      panes.push(pane);
    }
    return layout;
  });

  // Which studies it is for.
  const definitions = items(dataset, "0072000C");
  const defined = unique(definitions.map((item) => upper(text(item, T.modality))).filter(Boolean));
  const regions = unique(definitions.flatMap((item) => items(item, "00082218")).filter((item) => text(item, "00080100") !== "38266002")
    .map((item) => upper(text(item, "00080104"))).filter(Boolean));
  for (const item of definitions) {
    if (text(item, T.laterality)) note("rule", { what: nameOf(T.laterality) });
    if (items(item, "00081032").length) note("rule", { what: "Procedure Code" });
    if (items(item, "0040100A").length) note("rule", { what: "Reason for Requested Procedure" });
  }
  const ruleOf = (role) => {
    const held = rolesOf(role);
    return {
      modalities: unique(held.flatMap((rule) => rule.modalities || [])),
      descriptions: unique(held.flatMap((rule) => rule.studyDescriptions || [])),
    };
  };
  const current = ruleOf("current");
  const lastRole = Math.max(...panes.map((pane) => rules.HP_ROLES.indexOf(pane.study)));
  // The other studies: of another kind, where they have no modality of the open one's, else priors.
  const others = rules.HP_ROLES.slice(1, lastRole + 1).map((role) => {
    const rule = ruleOf(role);
    const isKind = current.modalities.length > 0 && rule.modalities.length > 0 && !current.modalities.some((modality) => rule.modalities.includes(modality));
    return isKind ? rule : { prior: ([...sets.values()].find((set) => set.role === role) || {}).prior || 1 };
  });
  const isPair = others.some((rule) => rule.prior === undefined);
  const isMany = others.length > 1 || others.some((rule) => rule.prior !== 1);
  const match = { modalities: defined.length ? defined : current.modalities, bodyParts: regions, descriptions: current.descriptions };
  const compact = (rule) => (rule.prior === undefined ? Object.fromEntries(Object.entries(rule).filter(([, list]) => list.length)) : rule);
  const opened = isPair ? current : { ...match, modalities: current.modalities.length ? current.modalities : defined };

  const protocol = {
    name: text(dataset, "00720004") || text(dataset, "00720002") || "DICOM",
    layout: layouts[0],
    link: false,
    ...(layouts.length > 1 ? { screens: layouts.map((layout) => ({ layout })) } : {}),
    ...(text(dataset, "00720208") === "MAINTAIN_LAYOUT" ? { emptyPanes: "keep" } : {}),
    ...(isMany ? { match: compact(opened), studies: [opened, ...others].map(compact) } : { match }),
    // One that names no study would be hung on every one: the reader picks it, or says so.
    ...(!isPair && !Object.keys(compact(match)).length ? { auto: false } : {}),
    panes,
  };
  const scrolled = items(dataset, "00720210").map((item) => unique(numbers(item, "00720212").map((number) => paneOf.get(number)).filter((index) => index !== undefined))).filter((group) => group.length > 1);
  if (scrolled.length) {
    protocol.link = true;
    panes.forEach((pane, i) => {
      const group = scrolled.findIndex((indexes) => indexes.includes(i));
      if (!pane.blank) pane.linked = { group: GROUPS[group] || null };
    });
    if (scrolled.length > GROUPS.length) note("links");
  }
  const checked = validate(protocol);
  if (!checked.valid) fail("not-a-protocol", checked.errors.join("; "));
  return { protocol, notes };
}
