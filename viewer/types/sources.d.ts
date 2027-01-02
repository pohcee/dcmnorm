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
  /** Another address of IDC's DICOMweb service, up to "/studies": single tiles of slides come from there. null: slides are read from the buckets only, slowly. */
  dicomweb?: string | null;
  /** A study of the panel is open: for a page that gives it an address. `series`: the one it was asked for by, if any. */
  onOpened?(study: { studyUid: string; series: string | null; /** The reading protocol that plays on it. */ read: string | null }): void;
  /** Over the search: studies on which a reading protocol plays by itself. */
  reads?: boolean;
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
export function idcStudy(options: { studyUid: string; series?: string | null; api?: string; dicomweb?: string | null; retryMs?: readonly number[] }): IdcStudy;

/**
 * Plays a reading protocol on the study that the session has open, once the phases and outlines it needs are there -> whether it runs. Never rejects.
 */
export function playRead(session: ViewerSession, protocol: string): Promise<boolean>;

/** The study that an address asks for by `?idc=<StudyInstanceUID>[&series=<SeriesInstanceUID>]`; null: none. */
export function askedOf(query: URLSearchParams): { study: string; series: string | null } | null;

// ---- DICOMweb ---------------------------------------------------------------------------------------------------------

export interface SourceStudy {
  storage: StudyStorage;
  studyUid: string;
  /** Where the study is from, and what of it isn't loaded: for `session.statusSlot()`. */
  credit: HTMLElement;
}

export interface DicomwebServer {
  /** The server's address, up to "/studies". It has to ask for no sign-in, and to answer pages of other sites (CORS). */
  url: string;
  /** What the server is called; default: its host. */
  name?: string;
  retryMs?: readonly number[];
}

/** What each source here may be given of its button and panel. */
export interface SourceLook {
  id?: string;
  label?: string;
  title?: string;
  icon?: string;
}

/** An open DICOMweb server: a search by patient, accession number and date, and its studies. Without `url` the reader types the server's address. */
export function dicomweb(options?: Partial<DicomwebServer> & SourceLook): StartSource;
/** One study of a DICOMweb server, for `mount` without the start screen. */
export function dicomwebStudy(options: DicomwebServer & { studyUid: string }): SourceStudy;

// ---- Cloud Storage ----------------------------------------------------------------------------------------------------

/** Google Cloud Storage: a public bucket's folders, and the studies in their files. `bucket` and `prefix` keep it to one place. */
export const gcs: {
  (options?: { bucket?: string; prefix?: string; retryMs?: readonly number[] } & SourceLook): StartSource;
  /** The server for `connect-src` of the page's policy. */
  readonly connect: readonly string[];
};
