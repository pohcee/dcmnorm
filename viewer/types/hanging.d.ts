// dcmnorm-viewer/hanging: the viewer's hanging protocols and priors without a viewer, for a page, a worker or Node
// (docs/viewer.md "What to fetch first, without a viewer"; contract 6). Its test vectors are in
// dcmnorm-viewer/hanging/vectors.json.
//
// In a page or a worker (not in Node) it leaves five names on globalThis, which its own parts find each other by:
// DVPrivateTags, DVStudyStoreApi, DVBodyParts, DVHangingRules and DVSeriesParts. A host neither uses nor changes them. A viewer on
// the same page isn't affected.
import type { DemandItem, DicomJson, Feature, Protocol, ProtocolPriors, StudySummary } from "./contract.js";

export type { DemandItem, DicomJson, Feature, Protocol, ProtocolPane, ProtocolPriors, StudySummary } from "./contract.js";

/** The optional parts this viewer has: the same list as the main entry point's, for a worker with no document. */
export const FEATURES: readonly Feature[];

export interface StationSummary {
  /** "primary" and "viewer" screens show images; others aren't counted. */
  screens: { role: string }[];
}

export interface PlanOpenInput {
  /** `headers`: one per series is enough. Once there are any they decide, not the summary. */
  current: { summary: StudySummary; headers?: DicomJson[] };
  /** All of the patient's other studies: which of them are hung depends on the protocol, so don't choose among them before. */
  candidates?: StudySummary[];
  /** By Study Instance UID. */
  priorHeaders?: Record<string, DicomJson[]>;
  /** The organisation's and the reader's; the built-in ones are always there. */
  protocols?: Protocol[];
  station?: StationSummary;
  /** Studies whose every instance is among the headers given. */
  complete?: string[];
  /**
   * Whether the patient's other studies are still looked up, so that `candidates` may not be all of them: the panes for a prior are
   * kept for it. Absent: these are all.
   */
  searching?: boolean;
  /**
   * Studies of which not every series is among the headers given yet: a pane that names its series waits for it. Absent: of a
   * study with headers all series are known.
   */
  incomplete?: string[];
}

export interface OpenPlan {
  /** The studies that will be hung beside the current one, up to three, in the order the protocol names them: what to download. */
  priors: string[];
  /** The current study's images. The list is the order to fetch them in, whatever their `priority`. */
  order: DemandItem[];
  /** By Study Instance UID; empty until there are headers of it. */
  priorOrder: Record<string, DemandItem[]>;
  /** By Study Instance UID: the series a pane shows in MPR or 3D, whose volume is worth preparing (Preparer.plan's `volumes`). */
  volumes: Record<string, string[]>;
}

/** What the viewer will show and in which order it needs it. The same input always gives the same answer. */
export function planOpen(input?: PlanOpenInput): OpenPlan;

/**
 * The protocol that fits such a study best by its rules alone: there always is one. The viewer takes another one of the same
 * scope when the study's series fill more of its panes: `planOpen` knows the series. One that says which other studies it needs is
 * taken only when `related`, the patient's other studies, has them all, and `study` its `studyInstanceUID` and `studyDate`.
 */
export function selectProtocol(
  study: { modalities?: string[]; bodyParts?: string[]; description?: string; studyInstanceUID?: string; studyDate?: string },
  protocols?: Protocol[],
  related?: StudySummary[] | null,
): Protocol;

/**
 * The latest of the most relevant priors, or `null` when none is relevant. `priors`: a protocol's own; without it the defaults. What
 * a protocol hangs may be others: `planOpen` says which.
 */
export function selectPrior<T extends StudySummary>(current: StudySummary, related: T[], priors?: ProtocolPriors): T | null;

/**
 * How relevant a study is as a prior of `current` (feature `relevant-priors`). "same": the same body part, not of the other side.
 * "near": one next to it, or one that holds it. "unknown": what one of the two is of can't be told. "other": it is never hung by
 * itself, also for what `priors` leaves out. Which of the two is the earlier isn't looked at.
 */
export function priorRelevance(current: StudySummary, prior: StudySummary, priors?: ProtocolPriors): "same" | "near" | "unknown" | "other";

/** `errors` name each thing that is wrong, for a person. */
export function validate(protocol: unknown): { valid: boolean; errors: string[] };

/** A protocol in one line. */
export function describe(protocol: unknown): string;
