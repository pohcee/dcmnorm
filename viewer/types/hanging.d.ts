// dcmnorm-viewer/hanging: the viewer's hanging protocols and priors without a viewer, for a page, a worker or Node
// (docs/viewer.md "What to fetch first, without a viewer"; contract 6). Its test vectors are in
// dcmnorm-viewer/hanging/vectors.json.
//
// In a page or a worker (not in Node) it leaves four names on globalThis, which its own parts find each other by:
// DVPrivateTags, DVStudyStoreApi, DVHangingRules and DVSeriesParts. A host neither uses nor changes them. A viewer on
// the same page isn't affected.
import type { DemandItem, DicomJson, Feature, Protocol, StudySummary } from "./contract.js";

export type { DemandItem, DicomJson, Feature, Protocol, ProtocolPane, StudySummary } from "./contract.js";

/** The optional parts this viewer has: the same list as the main entry point's, for a worker with no document. */
export const FEATURES: readonly Feature[];

export interface StationSummary {
  /** "primary" and "viewer" screens show images; others aren't counted. */
  screens: { role: string }[];
}

export interface PlanOpenInput {
  /** `headers`: one per series is enough. Once there are any they decide, not the summary. */
  current: { summary: StudySummary; headers?: DicomJson[] };
  /** The patient's other studies. */
  candidates?: StudySummary[];
  /** By Study Instance UID. */
  priorHeaders?: Record<string, DicomJson[]>;
  /** The organisation's and the reader's; the built-in ones are always there. */
  protocols?: Protocol[];
  station?: StationSummary;
  /** Studies whose every instance is among the headers given. */
  complete?: string[];
}

export interface OpenPlan {
  /** The studies that will be hung, best first. */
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
 * The protocol the viewer hangs such a study by: there always is one. One for a pair of studies is taken only when `related`,
 * the patient's other studies, has the other of the two, and `study` its `studyInstanceUID`.
 */
export function selectProtocol(
  study: { modalities?: string[]; bodyParts?: string[]; description?: string; studyInstanceUID?: string; studyDate?: string },
  protocols?: Protocol[],
  related?: StudySummary[] | null,
): Protocol;

/** The prior that is hung beside `current`, or `null`. */
export function selectPrior<T extends StudySummary>(current: StudySummary, related: T[]): T | null;

/** `errors` name each thing that is wrong, for a person. */
export function validate(protocol: unknown): { valid: boolean; errors: string[] };

/** A protocol in one line. */
export function describe(protocol: unknown): string;
