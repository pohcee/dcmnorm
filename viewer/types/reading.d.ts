// dcmnorm-viewer/reading: reading protocols without a viewer, for a page, a worker or Node: to check them, to keep them, and to give them to an
// agent (docs/viewer.md "Reading protocols").
import type { Feature, ReadingProtocol } from "./contract.js";

export type { Feature, ReadingMark, ReadingProtocol, ReadingState, ReadingStep, StoredReadingProtocol } from "./contract.js";

/** The optional parts this viewer has: the same list as the main entry point's. */
export const FEATURES: readonly Feature[];

export const TYPE: "dcmnorm-reading-protocol";
export const VERSION: 1;
export const LIMITS: Readonly<Record<"steps" | "marks" | "text" | "bytes", number>>;
export const TOOLS: readonly string[];
export const MEASURES: readonly string[];
export const NEEDS: readonly string[];

/** Those that come with the viewer: drafts that no radiologist has reviewed yet. */
export const BUILTIN: readonly ReadingProtocol[];

/** The check that the viewer does. `errors` has a line for each thing that is wrong, in English; a UID or a date is one. */
export function validate(protocol: unknown): { valid: boolean; errors: string[] };
/** A file's content, the object or its text -> a copy, checked. Throws an Error with the code "not-a-reading-protocol" and `errors`. */
export function read(given: unknown): ReadingProtocol;
/** The steps as instructions for an agent: the text of a SKILL.md file. */
export function toSkill(protocol: ReadingProtocol): string;
