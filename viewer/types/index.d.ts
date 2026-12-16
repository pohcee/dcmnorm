// dcmnorm-viewer: the viewer in an element of a page (docs/viewer.md "Embedding: the host API").
import type {
  Identity,
  Protocol,
  ProtocolScope,
  StoredObject,
  StudySink,
  StudyStorage,
  WorkerReadable,
} from "./contract.js";

export type * from "./contract.js";
// The same names as the global of the build without ES modules (classic/dcmnorm-viewer.js).
export as namespace DcmnormViewer;

/** The contract version this viewer implements (major.minor). */
export const CONTRACT: string;

/**
 * Builds the viewer in `element`, which needs a height, and starts it. One viewer at a time on a page. An error the
 * host can act on is a `ViewerError`.
 */
export function mount(element: Element, options?: MountOptions): Promise<ViewerSession>;

/**
 * Loads the viewer's scripts and draws nothing, for a host that uses one of the DV* globals below before `mount`.
 * `element` is where the script elements are while they load.
 */
export function load(element: Element): Promise<void>;

/** One of `provider`, `source` and `storage`, or none: then the open screen is shown. */
export interface MountOptions {
  /** The host's files. */
  provider?: StudyFileProvider;
  /** The host's own source, or one of a kind registered with DVStudySource.register. */
  source?: StudySource | { kind: string; options?: unknown };
  /** The host's studies, also while they are still arriving. Another contract major: DV_CONTRACT_MISMATCH. */
  storage?: StudyStorage;
  /** The study to open. With a storage it is needed; a source's default is the newest of its `studies()`. */
  studyUid?: string;
  /** `null`: none. Left out: a provider gets a folder or download sink, a source none. */
  sink?: StudySink | null;
  plugins?: ViewerPlugins;
  branding?: Branding;
  /** `false`: none. Default: one in IndexedDB. */
  frameIndexCache?: FrameIndexCache | false;
  /** The largest file that is read whole, where a file has to be (default 1 GiB). */
  wholeReadMaxBytes?: number;
}

export interface ViewerSession {
  /** "1.0". */
  readonly contract: string;
  /** `false`: this browser can't run the viewer; the page says so. */
  readonly supported: boolean;
  /** Once a study is open (of a storage: laid out, images may still be missing). Rejects when it can't be opened, or with an AbortError when the session is closed first. */
  readonly opened: Promise<{ studyUid: string }>;
  /** Closes the viewer and leaves the element empty. */
  close(): Promise<void>;
  /** The session has ended and the element is empty. Returns what takes the listener off. */
  on(event: "closed", listener: (event: { reason: ClosedReason }) => void): () => void;
  /** How far a study has come (docs/viewer.md "Events"). A listener that comes late first hears what still holds. */
  on<Name extends keyof LoadEventMap>(event: Name, listener: (event: LoadEventMap[Name]) => void): () => void;
}

/** With a storage: the frames made ready to show since the study was opened. Left out with other sources. */
export interface LoadCounts {
  /** From prepared assets. */
  prepared?: number;
  /** Decoded from their files. */
  source?: number;
  /** Those of either that were wanted before their bytes were there. */
  waited?: number;
}

/** UIDs, counts and times only. */
export interface LoadEvent extends LoadCounts {
  /** Study Instance UID. */
  study: string;
}

export interface LoadEventMap {
  "study-opening": LoadEvent;
  /** `priors`: the studies that have a pane by then. */
  "study-laid-out": LoadEvent & { priors: string[] };
  /** Presented on the screen. `ms`: since the study was asked for. */
  "first-image": LoadEvent & { ms: number };
  /** Every visible pane, in all windows. */
  "layout-ready": LoadEvent & { ms: number };
  "study-complete": LoadEvent & { instances: number };
  /** `failed`: SOP Instance UIDs. */
  "study-incomplete": LoadEvent & { failed: string[] };
  "study-changed": LoadEvent & { added: number; replaced: number };
}

/** "closed": by `close()`. Else why the storage took the study back (StudyEvent "revoked"). */
export type ClosedReason = "closed" | "signed-out" | "access" | "storage-cleared";

export interface Branding {
  name?: string;
  logoUrl?: string;
  helpUrl?: string;
  homeUrl?: string;
  notice?: string;
}

// ---- files ----------------------------------------------------------------------------------------------------------

export interface FileEntry {
  id: string;
  path: string;
  size: number;
  lastModified: number;
}

export interface StudyFileProvider {
  kind: string;
  list(signal?: AbortSignal): AsyncIterable<FileEntry>;
  readable(id: string): WorkerReadable | Promise<WorkerReadable>;
  directoryHandle?: FileSystemDirectoryHandle;
}

/** Where the frames of a file are, kept between visits (docs/viewer.md "Frame indexes and large files"). */
export interface FrameIndexCache {
  salt(): Promise<Uint8Array | null>;
  getMany(keys: (string | null)[]): Promise<(object | null)[]>;
  putMany(entries: [key: string, value: object][]): Promise<void> | void;
  delete(key: string): Promise<void> | void;
  clear(): Promise<void>;
}

// ---- a source of the host's own -------------------------------------------------------------------------------------

/**
 * What the viewer reads a study through. A host's own has at least these; the actions, the events and what each
 * capability asks for are in src/viewer/study-source.js.
 */
export interface StudySource {
  readonly kind: string;
  wsRequest(action: string, payload: object, opts?: object): Promise<unknown> & { requestId?: string };
  on(event: "status" | "ready" | "ping" | "session-ended", listener: (event: unknown) => void): unknown;
  onRequestComplete(listener: (request: object) => void): unknown;
  cancel(requestIds: string[]): void;
  connect(opts?: object): unknown;
  can(capability: string): boolean;
  readonly capabilities?: readonly string[];
  /** Awaited before the study opens. */
  ready?: Promise<unknown>;
  studies?(): { studyInstanceUID: string }[];
  addObjects?(objects: StoredObject[]): Promise<{
    added: string[];
    skipped: { sopInstanceUid: string; reason: string }[];
    failed: { sopInstanceUid: string; reason: string }[];
  }>;
  close?(): void;
  [member: string]: unknown;
}

// ---- plugins --------------------------------------------------------------------------------------------------------

/** A feature whose plugin is missing hides its UI, or uses the viewer's own. */
export interface ViewerPlugins {
  protocolStore?: ProtocolStore;
  registrationStore?: RegistrationStore;
  /** The host has its own reporting: the Report tab isn't shown. */
  reporting?: unknown;
  identity?: IdentityPlugin;
}

export interface IdentityPlugin {
  current(): Identity | null | Promise<Identity | null>;
  /** With it, the Save menu offers "Change...". */
  set?(name: string): void;
}

/** `save`, `update` and `remove` reject with an Error that has `status` and `code` ("name_taken", "stale", ...). */
export interface ProtocolStore {
  /** Never reject. */
  load(): Promise<Protocol[]>;
  refresh(): Promise<Protocol[]>;
  /** What is known now. */
  list(): Protocol[];
  save(protocol: Protocol): Promise<Protocol>;
  update(id: string, changes: Partial<Protocol>): Promise<Protocol>;
  remove(id: string): Promise<void>;
  reorder(scope: ProtocolScope, ids: string[]): Promise<Protocol[]>;
  on(listener: (protocols: Protocol[]) => void): () => void;
}

/** Each resolves, also when it fails: `status` is an HTTP status. */
export interface RegistrationStore {
  list(studyUids: string[]): Promise<RegistrationAnswer>;
  save(registration: object): Promise<RegistrationAnswer>;
  remove(id: string): Promise<RegistrationAnswer>;
  /** Writes it into the study as a REG object. */
  store(
    id: string,
    opts: { version: number; fixedInstances: object[]; movingInstances: object[] },
  ): Promise<RegistrationAnswer>;
}
export interface RegistrationAnswer {
  status: number;
  body: unknown;
}

// ---- globals --------------------------------------------------------------------------------------------------------

declare global {
  // There once the viewer's scripts are loaded (`load`, `mount`). Any other DV* name is the viewer's own.

  /** Providers over files, a folder and an archive. */
  var DVProviders: {
    FileListProvider: new (files: Iterable<File>, opts?: { paths?: string[] }) => StudyFileProvider;
    DirectoryProvider: new (folder: FileSystemDirectoryHandle) => StudyFileProvider;
    ZipProvider: new (archive: File) => StudyFileProvider;
    providerFor(
      input: StudyFileProvider | FileSystemDirectoryHandle | File | Iterable<File>,
      opts?: { paths?: string[] },
    ): StudyFileProvider;
    isProvider(value: unknown): value is StudyFileProvider;
  };
  var DVStudySource: {
    register(kind: string, factory: (options: unknown) => StudySource): void;
    create(kind: string, options?: unknown): StudySource;
    kinds(): string[];
  };
  var DVSinks: {
    DirectorySink: new (folder: FileSystemDirectoryHandle) => StudySink;
    DownloadSink: new (opts?: { doc?: Document }) => StudySink;
    defaultSinkFor(provider: StudyFileProvider): StudySink;
  };
  var DVHooks: {
    add(
      name: "onMeasurementsChanged" | "onKeyImagesChanged",
      listener: (records: object[]) => void,
    ): () => void;
    onMeasurementsChanged?: (records: object[]) => void;
    onKeyImagesChanged?: (list: object[]) => void;
  };
}
