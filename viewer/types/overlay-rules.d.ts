// dcmnorm-viewer/overlay-rules: the rules of the text on the images without a viewer, for a page, a worker or Node: to keep them, to check
// them, and to show what they give (docs/viewer.md "Text on the images").
import type { Corner, DicomJson, Feature, OverlayRule, OverlayRuleScope, OverlaySet, OverlayValue, OverlayValueId, OverlayView, StudyPlace, StudyRole, StudyRoleWords, StudySummary } from "./contract.js";

export type * from "./contract.js";

/** The optional parts this viewer has: the same list as the main entry point's. */
export const FEATURES: readonly Feature[];

/** The attributes that the editor offers. A rule may name others. */
export const ATTRIBUTES: readonly { readonly group: string; readonly tag: string; readonly hex: string }[];

/**
 * What the viewer calculates. `own`: a part of the pane, in one place only; `stays`: it can be moved, not left out; `slide`: only on slides;
 * `alone`: on a line of its own.
 */
export const VALUES: Readonly<Record<OverlayValueId, { readonly own?: boolean; readonly stays?: boolean; readonly slide?: boolean; readonly alone?: boolean }>>;

/** The viewer's own rules, asked last: what the panes say without any others. */
export const DEFAULT_RULES: Readonly<OverlaySet>;
/** Rules to start from, one for a modality or for priors. None is in use by itself. */
export const EXAMPLES: readonly OverlayRule[];

export const LIMITS: Readonly<Record<"rules" | "lines" | "values" | "text" | "list" | "role", number>>;
export const VIEWS: readonly OverlayView[];
export const STUDY_ROLES: readonly StudyRole[];

/** The check that the viewer does. `errors` has a line for each thing that it wouldn't use, in English. */
export function validate(set: unknown): { valid: boolean; errors: string[] };

export interface OverlayImage {
  /** Flat metadata by keyword, of the image, or of all images that a plane or tiles are made of. */
  headers?: DicomJson[] | object[];
  /** From 0; a list has the frame of each of `headers`. */
  frame?: number | number[];
  /** "stack" without it. */
  view?: OverlayView;
  /** Of `studyRole`; the current study without it. */
  study?: StudyPlace;
  /** The texts of calculated values, for a host that has them. */
  values?: Partial<Record<OverlayValueId, string>>;
}

export type ResolvedValue = OverlayValue & { own?: boolean; shown: string };
export interface ResolvedCorner {
  rule: string | null;
  scope: OverlayRuleScope | "builtin" | null;
  lines: ResolvedValue[][];
}

/** What the corners of a pane say by these rules and the viewer's own. What is wrong in a set isn't used (`validate` names it). Write `shown` as text, never as markup. */
export function resolve(
  sets: { org?: OverlaySet | null; personal?: OverlaySet | null },
  image?: OverlayImage,
  options?: { t?: (text: string, params?: Record<string, unknown>) => string; date?: (yyyymmdd: string) => string },
): Record<Corner, ResolvedCorner>;

/**
 * What `study` is beside `open`, among the patient's `others`. `settled: false`: not all of them are known yet, and no prior has a number.
 * `marks`: the host's words.
 */
export function studyRole(open: StudySummary, study: StudySummary, others?: StudySummary[], options?: { settled?: boolean; marks?: StudyRoleWords }): StudyPlace;
