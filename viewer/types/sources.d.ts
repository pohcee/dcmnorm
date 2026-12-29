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

// ---- Sign-in ----------------------------------------------------------------------------------------------------------

/** How a source's requests are signed in: Google's (`googleSignIn`), or the page's own. The headers go to the source's server and to no other. */
export interface SourceAuth {
  /**
   * Before each request. `renew`: the server refused the last ones (401). A rejection with the code "DV_SIGN_IN" says that the reader has to sign in: the
   * requests wait, and the viewer offers a button that calls `signIn`.
   */
  headers(options: { signal?: AbortSignal; renew: boolean }): Promise<Record<string, string>>;
  /** From a press of the reader. */
  signIn?(options: { signal?: AbortSignal }): Promise<void>;
  /** The button's text. */
  readonly label?: string;
}

export interface GoogleSignIn {
  /** For the `auth` of a source of the page's own. */
  auth(scopes: string | string[]): SourceAuth;
  /** Forgets the tokens. */
  signOut(): void;
}

/** Google's sign-in in the browser. `clientId`: of a "Web application" OAuth client with the page's address among its JavaScript origins. */
export const googleSignIn: {
  (options: { clientId: string; hint?: string }): GoogleSignIn;
  /** What the page's policy has to allow, by directive. */
  readonly connect: Readonly<Record<"script-src" | "connect-src" | "frame-src", readonly string[]>>;
};

// ---- DICOMweb ---------------------------------------------------------------------------------------------------------

export interface SourceStudy {
  storage: StudyStorage;
  studyUid: string;
  /** Where the study is from, and what of it isn't loaded: for `session.statusSlot()`. */
  credit: HTMLElement;
}

export interface DicomwebServer {
  /** The server's address, up to "/studies". */
  url: string;
  /** Without it the server is asked with no sign-in. */
  auth?: SourceAuth;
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

/** A DICOMweb server: a search by patient, accession number and date, and its studies. */
export function dicomweb(options: DicomwebServer & SourceLook): StartSource;
/** One study of a DICOMweb server, for `mount` without the start screen. */
export function dicomwebStudy(options: DicomwebServer & { studyUid: string }): SourceStudy;

// ---- Google Cloud -----------------------------------------------------------------------------------------------------

/** A DICOM store of the Cloud Healthcare API: "projects/.../locations/.../datasets/.../dicomStores/...". Without `store` the reader chooses one. */
export const healthcare: {
  (options: { signIn: GoogleSignIn; store?: string; retryMs?: readonly number[] } & SourceLook): StartSource;
  readonly connect: readonly string[];
};
export function healthcareStudy(options: { signIn: GoogleSignIn; store: string; studyUid: string; retryMs?: readonly number[] }): SourceStudy;

/** Cloud Storage: a bucket's folders, and the studies in their files. Without `signIn` only public buckets. `bucket` and `prefix` keep it to one place. */
export const gcs: {
  (options?: { signIn?: GoogleSignIn; bucket?: string; prefix?: string; retryMs?: readonly number[] } & SourceLook): StartSource;
  readonly connect: readonly string[];
};
