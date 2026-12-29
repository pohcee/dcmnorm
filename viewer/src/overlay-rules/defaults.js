// What a line can have that isn't read from the header as it is, and the viewer's own rules: the text that a pane has
// when nobody says otherwise.

/**
 * The calculated values. `own`: a part of the pane, which has a menu or says more than text; it is in one place only.
 * `stays`: it can be moved but not taken away, since it says which study is shown or warns of something. `slide`: only a slide has it.
 * The others are plain text.
 */
export const VALUES = Object.freeze(
  Object.fromEntries(
    Object.entries({
      series: { own: true },
      image: { own: true },
      link: { own: true, stays: true },
      study: { own: true, stays: true },
      notes: { own: true, stays: true, alone: true },
      window: { own: true },
      zoom: { own: true },
      lossy: { own: true, stays: true },
      magnification: { own: true, slide: true },
      slide: { own: true, slide: true },
      level: { own: true, slide: true },
      focalPlane: { own: true, slide: true },
      opticalPath: { own: true, slide: true },
      count: { own: true, slide: true },
      studyDate: {},
      studyRole: {},
      studyAge: {},
      studyDescription: {},
      accession: {},
      patientName: {},
      patientId: {},
      patientBirthDate: {},
    }).map(([id, value]) => [id, Object.freeze(value)]),
  ),
);

const line = (...values) => values.map((value) => (typeof value === "string" ? { value } : value));
const freeze = (value) => {
  if (value && typeof value === "object") Object.values(value).forEach(freeze);
  return Object.freeze(value);
};

/** The viewer's own rules, the last ones asked. */
export const DEFAULT_RULES = freeze({
  version: 1,
  rules: [
    {
      id: "default:slide",
      name: "Slides",
      match: { views: ["slide"] },
      corners: {
        tl: [line("series"), line("image", "link"), line("study"), line("notes")],
        tr: [line("magnification"), line("slide"), line("level"), line("focalPlane"), line("opticalPath"), line("count")],
        bl: [line("window")],
        br: [line("zoom"), line("lossy")],
      },
    },
    {
      id: "default:all",
      name: "Everything else",
      match: {},
      corners: {
        tl: [line("series"), line("image", "link"), line("study"), line("notes")],
        tr: [],
        bl: [line("window")],
        br: [line("zoom"), line("lossy")],
      },
    },
  ],
});

const tag = (name, more) => ({ tag: name, ...more });
/** Rules to start from, for the editor: none is on by itself. Each adds to a corner that has room, in few and short lines. */
export const EXAMPLES = freeze([
  {
    id: "example:ct",
    name: "CT: slice and dose",
    match: { modalities: ["CT"] },
    corners: {
      bl: [line(tag("KVP", { after: " kV" }), tag("XRayTubeCurrent", { after: " mA", decimals: 0 })), line(tag("SliceThickness", { after: " mm", decimals: 2 })), line("window")],
    },
  },
  {
    id: "example:mr",
    name: "MR: TR and TE",
    match: { modalities: ["MR"] },
    corners: {
      bl: [
        line(tag("RepetitionTime", { before: "TR ", decimals: 0 }), tag("EchoTime", { before: "TE ", decimals: 1 }), tag("InversionTime", { before: "TI ", decimals: 0 })),
        line(tag("SliceThickness", { after: " mm", decimals: 2 })),
        line("window"),
      ],
    },
  },
  {
    id: "example:mg",
    name: "Mammography: view and dose",
    match: { modalities: ["MG"] },
    corners: {
      bl: [line(tag(["ImageLaterality", "Laterality"]), tag("ViewPosition")), line(tag("KVP", { after: " kV" }), tag("CompressionForce", { after: " N", decimals: 0 })), line("window")],
    },
  },
  {
    id: "example:pt",
    name: "PET: tracer",
    match: { modalities: ["PT"] },
    corners: {
      bl: [line(tag("RadiopharmaceuticalInformationSequence.Radiopharmaceutical", { max: 24 })), line("window")],
    },
  },
  {
    id: "example:us",
    name: "Ultrasound: output",
    match: { modalities: ["US"] },
    corners: {
      bl: [line(tag("MechanicalIndex", { before: "MI ", decimals: 1 }), tag("SoftTissueThermalIndex", { before: "TIs ", decimals: 1 })), line("window")],
    },
  },
  {
    id: "example:prior",
    name: "Priors: which one and how old",
    match: { study: ["prior"] },
    corners: {
      tl: [line("series"), line("image", "link"), line("study"), line("studyRole", "studyAge"), line("notes")],
    },
  },
]);
