// dcmnorm-viewer/sources: what a page can add to the viewer's start screen (docs/viewer.md "The start screen's sources").
import type { Feature, StudyStorage } from "./contract.js";
import type { StartSource, ViewerSession } from "./index.js";

export const FEATURES: readonly Feature[];

export interface IdcOptions {
  /** Only studies of these collections, by IDC's ids ("nlst"). */
  collections?: string[];
  /** Only studies with a series of these modalities ("CT"). */
  modalities?: string[];
  /** The button's text. */
  label?: string;
  /** Another address of IDC's API: a proxy of the page's own. */
  api?: string;
  /** The pauses, in ms, before a request that failed is sent again. */
  retryMs?: readonly number[];
}

/** The Imaging Data Commons, a public archive of cancer images: a search, and its studies from the archive's public buckets. No account is needed. */
export const idc: {
  (options?: IdcOptions): StartSource;
  /** The servers that the browser asks: for `connect-src` of the page's policy. */
  readonly connect: readonly string[];
};

export interface IdcStudy {
  storage: StudyStorage;
  studyUid: string;
  /** Where the study is from, its license, and what of it isn't loaded: for `session.statusSlot()`. */
  credit: HTMLElement;
  /** Shows the series that was asked for on the whole screen, once the study is open. */
  showSeries(session: ViewerSession): Promise<void>;
}

/** One study of the Imaging Data Commons, for `mount` without the start screen. */
export function idcStudy(options: { studyUid: string; series?: string | null; api?: string; retryMs?: readonly number[] }): IdcStudy;

/** The study that an address asks for by `?idc=<StudyInstanceUID>[&series=<SeriesInstanceUID>]`; null: none. */
export function askedOf(query: URLSearchParams): { study: string; series: string | null } | null;
