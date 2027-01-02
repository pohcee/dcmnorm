// What a host implements or gives, and what it gets back (docs/viewer-host-contract.md, whose section each part names).
// "Not used yet" marks what this version of the viewer doesn't call or accept: it is here to write a host against.

/** An error the host can act on has one of these as `code` (section 11, "Errors"). */
export type ErrorCode =
  /** Different contract major. */
  | "DV_CONTRACT_MISMATCH"
  /** The browser or GPU lacks something required; `detail` names it. */
  | "DV_UNSUPPORTED"
  /** Thrown by the host from `open`; shown as it is. */
  | "DV_STUDY_NOT_FOUND"
  /** Thrown by the host from `open`; shown as it is. */
  | "DV_ACCESS_DENIED"
  /** The host's storage failed; may be retried. */
  | "DV_STORAGE_FAILED"
  /** A read beyond `available`: wait, don't fail. */
  | "DV_DATA_PENDING"
  /** Complete, but can't be read as DICOM. */
  | "DV_DATA_DAMAGED"
  /** Readable, but no decoder for it; `detail` is the transfer syntax. */
  | "DV_CODEC_UNSUPPORTED"
  /** A script or the styles of the viewer could not be loaded: `mount` rejects, may be retried. */
  | "DV_LOAD_FAILED"
  /** No decode worker could be started: not the fault of the study or item, may be retried. */
  | "DV_WORKERS_UNAVAILABLE"
  /** The files are not what their headers said when the item was planned: plan again. */
  | "DV_PLAN_MISMATCH"
  /** A prepared asset is cut short or damaged: drop it. */
  | "DV_ASSET_INVALID"
  /** Of the calls that change segmentations; a refused call has changed nothing. The sizes, frames or images don't fit, or there is no such segment. */
  | "DV_SEG_GRID"
  /** The data isn't what its encoding says, or can't be read. */
  | "DV_SEG_ENCODING"
  /** The label or the source of a segment can't be used. */
  | "DV_SEG_LABEL"
  /** It is read-only, locked or another extension's, or the page holds another user's unsaved segments. */
  | "DV_SEG_LOCKED"
  /** There is no room in memory for more. */
  | "DV_SEG_LIMIT"
  /** Of the calls that make and show parametric maps, likewise. The size, the frames or the images don't fit, or there is no such map. */
  | "DV_PM_GRID"
  /** The values, or what is said of them, can't be used, or can't be read. */
  | "DV_PM_VALUES"
  /** It is an object of the study, or another extension's, or the page holds another user's unsaved maps. */
  | "DV_PM_LOCKED"
  /** There is no room in memory for more. */
  | "DV_PM_LIMIT";

/** Codes of files opened from disk, which the contract doesn't have (docs/viewer.md "Errors"). */
export type LocalErrorCode =
  | "DV_NO_STUDIES"
  | "DV_PROVIDER_FAILED"
  | "LOCAL_FILE_TOO_LARGE"
  | "LOCAL_WORKER_FAILED"
  | "LOCAL_SOURCE_CLOSED";

export interface ViewerError extends Error {
  code: ErrorCode | LocalErrorCode;
  detail?: string;
  /** With DV_DATA_PENDING, where it is known: how many bytes of the file, from its start, are needed. */
  needBytes?: number;
}

/** A dataset as standard DICOM JSON (PS3.18 F.2): tag -> element. */
export type DicomJson = Record<string, DicomJsonElement>;
export interface DicomJsonElement {
  vr?: string;
  Value?: unknown[];
  InlineBinary?: string;
  BulkDataURI?: string;
}

// ---- 3. Storage -----------------------------------------------------------------------------------------------------

/** The host's studies (`mount`'s `storage`). `contract` is the version it was written for, "1.0", "1.1", "1.2", "1.3", "1.4" or "1.5". */
export interface StudyStorage {
  contract: string;
  open(studyUid: string, opts?: { signal?: AbortSignal }): Promise<StudyHandle>;
  /** Other studies of the same patient; the host decides who that is. */
  related(studyUid: string, opts?: { signal?: AbortSignal }): Promise<StudySummary[]>;
}

/**
 * An open study. `preparer.run` (dcmnorm-viewer/prepare) uses `readable`, `headers` and `snapshot` of it, the viewer all
 * of it.
 */
export interface StudyHandle {
  studyUid: string;
  snapshot(): Promise<StudySnapshot>;
  changes(since: number): Promise<StudyChanges>;
  subscribe(listener: (event: StudyEvent) => void): () => void;
  headers(sops: string[]): AsyncIterable<InstanceHeader>;
  readable(sop: string): Promise<WorkerReadable>;
  prepared: PreparedStore;
  /** Replaces what was demanded before. The list is empty when the viewer waits for nothing, and before close(). */
  demand(items: DemandItem[]): void;
  /**
   * 1.2 (3.5): what the host brings when it is asked, of any part of an instance. With `bytes: true` the viewer asks for byte
   * ranges of whole slide images (`ranges` of a DemandItem) and reads them from parts with holes. Read once, after `open`.
   */
  /** `rest: false`: the host brings no more of a slide than is asked for, and the viewer doesn't call one whose header is here incomplete. */
  /** `frames` (1.5), beside `bytes`: the host also brings single frames of a slide (`frames()`), for files whose frames can only be found by reading all that is before them. */
  onDemand?: { bytes?: boolean; rest?: boolean; frames?: boolean };
  /**
   * 1.5 (3.5), of a handle with `onDemand.frames`: these frames of an instance (from 0), in the order they are asked for, each as it is stored but without
   * the fragments' item headers. `transferSyntax` is the one they are in, which has to be the file's. Rejects when `signal` aborts. Any other rejection says that
   * the instance's frames don't come this way: the viewer looks for them in the file.
   */
  frames?(sop: string, indexes: number[], options: { priority: DemandPriority; signal: AbortSignal }): Promise<{ transferSyntax: string; frames: Uint8Array[] }>;
  close(): void;
}

/** An instance's header, without Pixel Data. An element of `{ vr }` alone was left out, not empty (3.3). */
export interface InstanceHeader {
  sop: string;
  dicom: DicomJson;
}

export interface StudySnapshot {
  /** Only ever goes up while the handle is open. */
  revision: number;
  /** "complete": every instance the study has is in `instances`. */
  listing: "partial" | "complete";
  /** For progress; `series`: series UID -> how many instances it has in the end, by which a study is laid out while it is listed (feature "series-counts"). */
  expected?: { instances?: number; bytes?: number; series?: Record<string, number> };
  summary: StudySummary;
  instances: InstanceState[];
}

export interface StudySummary {
  studyInstanceUID: string;
  /** DICOM DA. A study without one is never a prior. */
  studyDate?: string;
  /** DICOM TM. */
  studyTime?: string;
  studyDescription?: string;
  accessionNumber?: string;
  /** Modality, one of each. */
  modalities: string[];
  /** BodyPartExamined, one of each. */
  bodyParts?: string[];
  /** What the Anatomic Region Sequence calls the body parts (its Code Meaning), one of each (feature `relevant-priors`). */
  anatomy?: string[];
  /** Laterality or Image Laterality, one of each: "R", "L". Read for mammograms alone (feature `relevant-priors`). */
  sides?: string[];
  patientName?: string;
  patientId?: string;
  /** DICOM DA. */
  patientBirthDate?: string;
  patientSex?: string;
}

export interface InstanceState {
  sop: string;
  series: string;
  sopClass: string;
  transferSyntax?: string;
  frames?: number;
  /** Of the whole Part 10 file. */
  size?: number;
  header: "none" | "ready";
  bytes: "none" | "partial" | "complete" | "failed" | "removed";
  /** Of a partial one: bytes [0, available) can be read. */
  available?: number;
  /** 1.2 (3.5), of a partial one: the bytes the host holds, holes and all. A change tells the viewer that ranges came. */
  received?: number;
  /** Fingerprint of the file. */
  content?: string;
  /** Fingerprint of the header as given. */
  headerContent?: string;
  error?: { code: string; message: string; retrying: boolean };
  /** Of a document (an Encapsulated PDF, a Secondary Capture): what the documents window calls it, in place of what the object says. A Secondary Capture with a title or an order is a document. */
  title?: string;
  /** Of a document: its place in the documents window, lowest first. Those without one come after, in the study's order. */
  order?: number;
}

/** A hint: the stored state is the truth, and events may be merged, repeated, late or lost (3.2). */
export type StudyEvent =
  | { type: "changed"; revision: number }
  | { type: "revoked"; reason: "signed-out" | "access" | "storage-cleared" };

export interface StudyChanges {
  revision: number;
  /** Instead of a list, when the host can't go back that far. */
  full?: StudySnapshot;
  /** The current state of each one that changed. */
  instances?: InstanceState[];
  listing?: "partial" | "complete";
  summary?: StudySummary;
}

/** How a decode worker reads one file (3.4). It is sent to the worker as it is. */
export type WorkerReadable =
  | { kind: "file"; file: Blob }
  /** Small files only: it is copied into every job. */
  | { kind: "bytes"; bytes: Uint8Array }
  /** Chromium 121 or later, as "parts". */
  | { kind: "opfs"; handle: FileSystemFileHandle }
  | { kind: "parts"; size: number; parts: FilePart[] };

/**
 * Bytes [at, at + length) of the DICOM file are at `offset` in the file of `handle`. In order, without holes; but for 1.2
 * (3.5): of a handle with `onDemand.bytes`, the parts beyond `available` of an instance read by ranges, with holes between.
 */
export interface FilePart {
  at: number;
  handle: FileSystemFileHandle;
  offset: number;
  length: number;
}

// ---- 4. Demand ------------------------------------------------------------------------------------------------------

export type DemandPriority = "interactive" | "thumbnail" | "visible" | "next" | "background";

/** What is wanted: an instance, some frames of it, or the rest of a series. The list is in order of need. */
export interface DemandItem {
  sop?: string;
  series?: string;
  frames?: [first: number, count: number];
  /** 1.2 (3.5), with `sop`, of a handle with `onDemand.bytes`: these bytes of the Part 10 file, sorted and merged. */
  ranges?: [offset: number, length: number][];
  priority: DemandPriority;
}

// ---- 5. Prepared assets ---------------------------------------------------------------------------------------------

/**
 * `uid` is a SOP Instance UID for "frames", a Series Instance UID for the others. `params`: "<first frame>+<count>" of
 * frames, the picture's SOP Instance UID of a thumbnail, the largest side of a volume that was downsampled.
 */
export interface AssetKey {
  kind: "index" | "thumb" | "frames" | "volume" | "video";
  uid: string;
  params?: string;
}

/** What an asset was made from. It stands for an item only when the two lists are the same as a whole. */
export interface AssetSource {
  sop: string;
  content: string;
  /** Of an index: header values are in it. */
  headerContent?: string;
}

export interface PreparedAsset {
  key: AssetKey;
  /** "<kind>/<n>". */
  format: string;
  from: AssetSource[];
  /** Small, and JSON. */
  meta: object;
  bytes: ArrayBuffer;
}

/** An asset as the store gives it. `from` is the one that it was made with; without it the asset isn't used. */
export interface StoredAsset {
  format: string;
  from: AssetSource[];
  meta: object;
  readable: WorkerReadable;
}

/** `null` and "declined" are always legal answers: the viewer shows the same pixels, only later. */
export interface PreparedStore {
  get(key: AssetKey, formats: string[]): Promise<StoredAsset | null>;
  put(asset: PreparedAsset): Promise<"stored" | "declined">;
}

// ---- 7. Windows -----------------------------------------------------------------------------------------------------

/** The host's screens, `mount`'s `station` (docs/viewer.md "More than one screen"). */
export interface HostStation {
  screens(): Promise<StationScreen[]>;
  /** `null`: blocked. The viewer says so and goes on with fewer screens. */
  openSurface(screenId: string): Promise<Window | null>;
  /** Brings the set of windows to the front. */
  focus(): void;
  onScreensChanged(listener: () => void): () => void;
}

export interface StationScreen {
  id: string;
  /** "primary" and "viewer" screens show images. */
  role: "primary" | "viewer" | "report" | (string & {});
  bounds: { left: number; top: number; width: number; height: number };
  mmPerPx?: number;
}

// ---- 9. Config, stores and extensions --------------------------------------------------------------------------------

// The IDs: docs/viewer.md "Configuration" says what each is. The viewer's own lists are src/config/schema.js.
export type MeasureToolId =
  | "measure-length" | "measure-angle" | "measure-cobb" | "measure-ellipse" | "measure-rect" | "measure-freehand"
  | "measure-polygon" | "measure-arrow" | "measure-text" | "measure-count";
/** What draws segments; "segment-shape" shapes on a slide. */
export type SegmentToolId = "segment-brush" | "segment-eraser" | "segment-freehand" | "segment-polygon" | "segment-grow" | "segment-shape";
/** What a drag can do. */
export type DragToolId = "scroll" | "window" | "zoom" | "pan" | "rotate" | "crosshair";
export type ToolId = DragToolId | MeasureToolId | SegmentToolId
  | "segment" | "segment-range" | "segment-interpolate" | "segment-cleanup" | "segment-copy" | "segment-undo"
  | "measure" | "navigate" | "cine" | "time" | "sets" | "transform" | "mpr" | "link" | "fusion" | "cad" | "overlay" | "tiles" | "metadata"
  | "histogram" | "settings" | "save-image" | "save-image-dicom" | "save-movie" | "layout" | "protocol";
export type CommandId = MeasureToolId | SegmentToolId
  | "segment-interpolate" | "segment-islands" | "segment-holes" | "segment-smooth"
  | "segment-copy-previous" | "segment-copy-next" | "segment-undo" | "segment-redo" | `window-preset-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`
  | "previous-series" | "next-series" | "previous-page" | "next-page" | "previous-image" | "next-image"
  | "previous-instance" | "next-instance" | "first-image" | "last-image" | "tool-scroll" | "tool-window"
  | "tool-zoom" | "tool-pan" | "tool-crosshair" | "delete-measurement" | "cancel" | "window-auto"
  | "window-default" | "key-image" | "link-group" | "volume-3d" | "fusion-toggle" | "fusion-less" | "fusion-more"
  | "count-next-class"
  | "previous-slide" | "next-slide"
  | "reading-next-step" | "reading-previous-step";
export type PanelId = "series" | "findings" | "segments" | "report" | "documents";
export type PatientField = "name" | "id" | "sex" | "birthDate" | "accession";
/** The first four are the pane's own values, the others plain text. */
export type OverlayField =
  | "series" | "image" | "window" | "zoom" | "patientName" | "patientId" | "patientBirthDate"
  | "studyDate" | "studyDescription" | "accession";
export type ThemeToken =
  | "primary" | "background" | "backgroundDeep" | "text" | "textMuted" | "border" | "card" | "bar" | "font";
export type DateFormat = "YYYYMMDD" | "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY";
export type AllowId =
  | "save" | "measure" | "segment" | "keyImages" | "registrationStore" | "editOrgProtocols" | "editOverlays" | "editOrgOverlays" | "exportImage" | "exportMovie"
  | "reading" | "recordUse";
export type Corner = "tl" | "tr" | "bl" | "br";
/** A value, or `null` for the viewer's own again. */
type OrOwn<T> = { [K in keyof T]?: T[K] | null };

/**
 * What the viewer shows and how it behaves (docs/viewer.md "Configuration"). `null`, for a key or for a member of one, is
 * the viewer's own again; but `notice: null` is no notice, and `null` for one command is a command without a key.
 */
export interface ViewerConfig {
  tools?: OrOwn<{
    hide: ToolId[];
    mouse: OrOwn<{
      left: DragToolId | MeasureToolId | SegmentToolId | "measure" | "segment";
      middle: DragToolId;
      right: DragToolId;
      wheel: "scroll" | "zoom";
    }>;
  }> | null;
  /** "Shift+Z", "F2", "ArrowUp". */
  shortcuts?: Partial<Record<CommandId, string | null>> | null;
  /** By modality. */
  windowPresets?: Record<string, { name: string; center: number; width: number }[] | null> | null;
  panels?: OrOwn<{ hide: PanelId[]; open: Exclude<PanelId, "documents">[] }> | null;
  /** In this order; the name comes first when it is left out. */
  patientBar?: PatientField[] | null;
  /**
   * The text on the images: rules, the organisation's and the reader's (their `scope`) in one set, instead of the kept ones of
   * that scope; or, as before the rules, what each of the four corners has.
   */
  overlay?: OverlaySet | { corner: Corner; fields: OverlayField[] }[] | null;
  dateFormat?: DateFormat | null;
  /**
   * The language of the viewer's words, a BCP 47 tag ("es-419", "es-MX", "es"): the package's catalog of that tag, else
   * of that language; English without one. Read when the viewer is mounted. Never the browser's own unless the host
   * passes it.
   */
  language?: string | null;
  /**
   * English text -> its translation, before the catalog's (a missing one is English). A text with `{name}` keeps them;
   * a text counted by number takes its English singular as the key and `{ one, other, ... }` (Intl.PluralRules) as the
   * value. Read when the viewer is mounted.
   */
  messages?: Record<string, string | ({ other: string } & Partial<Record<"zero" | "one" | "two" | "few" | "many", string>>)> | null;
  theme?: OrOwn<Record<ThemeToken, string>> | null;
  /** How the reader draws segments. Feature "segmentations". */
  segmentation?: OrOwn<{
    /** The segments that the reader can make; without a list they name them freely. */
    labels: SegmentLabel[];
    /**
     * Whether a pixel can be in two segments. "replace" (the default): what is drawn takes it from the other. Left out, a copy of a file whose segments
     * overlap goes on as with "allow".
     */
    overlap: "replace" | "allow";
    /** Of new segmentations; "binary" is the default. */
    encoding: SegmentationEncoding;
    /**
     * Whether the study's segmentations are over the images from the start. Without it, or `false`, the reader turns each on; what is drawn or made here is
     * on in any case. Feature "study-objects".
     */
    shown: boolean;
  }> | null;
  /**
   * Whether a save of measurements also writes a measurement report (SR, TID 1500) to the sink. Without it: unless the host has its own
   * `reporting`. Feature "measurement-reports".
   */
  measurementReport?: boolean | null;
  /**
   * Whether what CAD reports (Mammography CAD SR) marked is over the images from the start. Without it, or `false`, the reader turns it on.
   * Feature "cad-marks".
   */
  cadMarks?: boolean | null;
  /**
   * `false` leaves the overlay planes of the images (groups 6000 to 601E) off until the reader turns them on. Without it they are on from the
   * start. The reader's own setting wins. Feature "overlay-planes".
   */
  overlayPlanes?: boolean | null;
  /**
   * `false`: the viewer doesn't look for a newer version of itself and shows no notice about one; `session.updates` still works. Without it,
   * it does, unless the reader has switched the notice off. Feature "updates".
   */
  updates?: boolean | null;
  notice?: string | null;
  /**
   * `false` hides the feature. It is no access control: that is the host's, behind its sink and stores. `editOrgOverlays` is off
   * unless it is `true`, and needs `stores.overlays`; so is `recordUse` (feature "use-recording").
   */
  allow?: OrOwn<Record<AllowId, boolean>> | null;
}

/** Where the host keeps things (docs/viewer.md "Stores"). Each goes before the plugin of the same name. */
export interface ViewerStores {
  protocols?: {
    /**
     * Members of a protocol that came after 1.3 and that this store takes and gives back: "emptyPanes" (feature `filled-panes`) and
     * "priors" (feature `relevant-priors`). The viewer writes such a member only when it is named here.
     */
    accepts?: string[];
    list(): Promise<Protocol[]>;
    /** `create` and `update` without an answer: the list is read again. */
    create(protocol: Protocol): Promise<Protocol | void>;
    /** The whole protocol. Reject with `status: 409` when the stored one is newer than `version`. */
    update(id: string, protocol: Protocol, version?: number): Promise<Protocol | void>;
    remove(id: string): Promise<unknown>;
    reorder(scope: ProtocolScope, ids: string[]): Promise<Protocol[] | void>;
    /**
     * 1.3: the viewer listens from the start of the session. Call `listener` when the protocols were changed by anyone else: the
     * viewer reads `list` again. -> ends it, called when the session closes.
     */
    onChange?(listener: () => void): (() => void) | void;
  };
  /**
   * 1.3: the screens of one patient as a reader left them, under a name. They are of these studies: patient data, unlike a
   * protocol. Without this store they are in the browser's storage (with `persistence: "none"` in the page's memory).
   */
  states?: {
    /** The reader's own that have any of these studies among their `studies`, in the order the menu lists them. */
    list(studyUids: string[]): Promise<SavedState[]>;
    /**
     * A new one, which the host gives its `id`; the list is read again. Reject with the code "name_taken" where one of its
     * studies has a state of that name.
     */
    save(state: NewSavedState): Promise<unknown>;
    remove(id: string): Promise<unknown>;
  };
  /**
   * `false` refuses, as a rejection does. With `{ status: 409, registration }` as the rejection, the stored one is shown:
   * it is newer than `version`, or there is one already where `put` has a new one.
   */
  registrations?: {
    list(studyUids: string[]): Promise<StoredRegistration[]>;
    /** Without a `version` it is a new record. The answer is the stored one, with its version. */
    put(registration: StoredRegistration): Promise<Partial<StoredRegistration> | void | false>;
    /** `version`: that of the record the reader saw, for a host that gives versions. */
    remove(id: string, version?: number): Promise<unknown>;
    storeToStudy?(id: string): Promise<unknown>;
  };
  /**
   * The reader's own settings, to have them on every workstation. Never patient data. Keep the members you don't know, and
   * give all of them back.
   */
  preferences?: {
    load(): Promise<ReaderSettings | object | null | void>;
    /** Only the members that changed. Each replaces the stored one whole, also an object. One call at a time. */
    save(partial: Partial<ReaderSettings>): Promise<unknown>;
    /** The host calls `listener` when they were changed elsewhere: they are loaded again. -> a function that ends it. */
    onChange?(listener: () => void): () => void;
  };
  /**
   * The reader's reading protocols (docs/viewer.md "Reading protocols"). Without this store they are kept in the browser. Feature
   * "reading-protocols".
   */
  readings?: {
    list(): Promise<StoredReadingProtocol[]>;
    /** `create` and `update` without an answer: the list is read again. */
    create(protocol: ReadingProtocol): Promise<StoredReadingProtocol | void>;
    /** Reject with `status: 409` when the stored one is newer than `version`. */
    update(id: string, protocol: ReadingProtocol, version?: number): Promise<StoredReadingProtocol | void>;
    remove(id: string): Promise<unknown>;
    /** Call `listener` when they were changed by anyone else. -> ends it. */
    onChange?(listener: () => void): (() => void) | void;
  };
  /**
   * The rules of the text on the images, the organisation's and the reader's. Without this store the reader's are among
   * their settings (`preferences`, else the browser). Feature "overlay-rules".
   */
  overlays?: {
    /** `set: null`, or nothing for a scope: none are kept. `version` is the host's own, and comes back with `save`. */
    load(): Promise<Partial<Record<OverlayRuleScope, StoredOverlaySet | null>> | null | void>;
    /**
     * The whole set of a scope -> its new version. Reject with `status: 409` when the stored one isn't of `version` any more: the
     * viewer loads it, puts the change into it and saves again. Refuse "org" for whoever may not change it.
     */
    save(scope: OverlayRuleScope, set: OverlaySet, version: StoredOverlaySet["version"]): Promise<StoredOverlaySet["version"] | void>;
    /** The host calls `listener` when they were changed elsewhere: they are loaded again. -> a function that ends it. */
    onChange?(listener: () => void): (() => void) | void;
  };
  identity?: { current(): Identity | null | Promise<Identity | null> };
}

/** What the reader set in the viewer. Later versions have more. */
export interface ReaderSettings {
  sidebarTab?: string;
  /** Only without `stores.identity`. `null`: taken back. */
  readerName?: string | null;
  /** How segments are drawn. */
  /** Whether the overlay planes of the images are on from the start. */
  overlayPlanes?: { shown?: boolean };
  /** Whether the reader is told of a newer version of the viewer. */
  updates?: { shown?: boolean };
  segmentLook?: { mode?: "both" | "outline" | "fill"; width?: number; opacity?: number };
  /** The brush for segments: `size` and `spread` from 0 to 1. */
  brush?: { size?: number; ball?: boolean; spread?: number; through?: boolean };
  /** The reader's rules of the text on the images; not with `stores.overlays`. */
  overlays?: OverlaySet;
  /**
   * What suits the screens it was set on, such as a panel's width; everything else is the reader's on any workstation. A host may
   * keep it for each set of monitors, and give the one for those of now. A SettingsFile has `sidebarHidden` of it alone.
   */
  screen?: { /** Pixels: 140 to 600. */ sidebarWidth?: number; /** The reader hid the sidebar. */ sidebarHidden?: boolean };
}

// The rules of the text on the images (docs/viewer.md "Text on the images").

/** "org": the organisation's. */
export type OverlayRuleScope = "org" | "personal";
export interface OverlaySet {
  version: 1;
  /** `false`: the viewer's own rules are not asked after these. */
  defaults?: boolean;
  /** At most 100. The first that fits and sets a corner gives it. */
  rules: OverlayRule[];
}
export interface OverlayRule {
  /** Unique in its set. */
  id: string;
  name?: string;
  /** Whose it is, in `config.overlay`; "org" without it. In a store its place says so. */
  scope?: OverlayRuleScope;
  /** Of an organisation's rule: it goes before the reader's. */
  locked?: boolean;
  /** Without it, or `{}`: every pane. */
  match?: OverlayMatch;
  /** The corners it sets, others are left to the rules after it. `[]`: empty on purpose. A corner is a list of lines (at most 8), a line of values (at most 6). */
  corners: Partial<Record<Corner, OverlayValue[][]>>;
}
/** All that are given have to fit; of a list any one, but of `imageTypes` and `attributes` all. */
export interface OverlayMatch {
  modalities?: string[];
  sopClassUids?: string[];
  views?: OverlayView[];
  /** What the study is beside the open one. `{ prior: 1 }`: the most recent of the comparable priors. Any other word is the host's (`studyRoles`). */
  study?: (StudyRole | { prior: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | "oldest" } | (string & {}))[];
  /** Part of Body Part Examined. */
  bodyParts?: string[];
  /** Part of Series Description or Protocol Name. */
  descriptions?: string[];
  imageTypes?: string[];
  attributes?: { tag: string; creator?: string; in?: string[]; contains?: string[]; exists?: boolean; min?: number; max?: number }[];
}
export type OverlayView = "stack" | "tiles" | "plane" | "3d" | "slide" | "document";
export type StudyRole = "current" | "prior" | "sameDay" | "later" | "undated";
/** By Study Instance UID. */
export type StudyRoleWords = Record<string, string | string[]>;
/** What the viewer calculates: those a pane has a menu or a warning for first, then plain text. */
export type OverlayValueId =
  | "series" | "image" | "link" | "study" | "notes" | "window" | "zoom" | "lossy" | "magnification" | "slide" | "level" | "focalPlane"
  | "opticalPath" | "count" | "studyDate" | "studyRole" | "studyAge" | "studyDescription" | "accession" | "patientName" | "patientId"
  | "patientBirthDate";
export type OverlayValue =
  | { value: OverlayValueId; before?: string; after?: string }
  /**
   * An attribute: a keyword, "(0018,0050)", a path into a sequence ("RadiopharmaceuticalInformationSequence.Radiopharmaceutical"), or a list, of
   * which the first with a value is taken. A private one needs its `creator`. `max`: characters.
   */
  | { tag: string | string[]; creator?: string; before?: string; after?: string; decimals?: number; max?: number }
  | { text: string };
export interface StoredOverlaySet {
  set: OverlaySet | null;
  version?: string | number | null;
}
/** The session's "overlay-rules-changed" event. */
export interface OverlayRulesChange {
  scope: OverlayRuleScope;
  source: "viewer" | "store";
  /** All of that scope now; `null`: none are kept. */
  set: OverlaySet | null;
}
/** What a study is beside the open one: `place` of `of` comparable priors, the most recent first; `marks`: the host's words. */
export interface StudyPlace {
  role: StudyRole;
  place: number | null;
  of: number | null;
  /** From the open study. */
  age: { n: number; unit: "day" | "month" | "year"; isLater: boolean } | null;
  marks: string[];
}
export interface OverlayExplanation {
  view: OverlayView;
  study: StudyPlace;
  /** `null`: no rule sets it. "builtin": the viewer's own. */
  corners: Record<Corner, { rule: string | null; scope: OverlayRuleScope | "builtin" | null }>;
  /** Every rule that fits the pane, in order. */
  fits: { rule: string; scope: OverlayRuleScope | "builtin" }[];
}

/** The file of "Export my settings": without the reader's name, and never patient data. */
export interface SettingsFile {
  type: "dcmnorm-viewer-settings";
  version: 1;
  settings: Omit<ReaderSettings, "readerName" | "screen"> & {
    /** Always in an exported file. Without it, as in those of earlier versions, importing leaves the sidebar as it is. */
    screen?: { /** `true`: hidden, `false`: shown. */ sidebarHidden?: boolean };
  };
  /** The reader's own hanging protocols, without `id` and `version`. */
  protocols: Partial<Protocol>[];
  /** The reader's own reading protocols. Feature "reading-protocols". */
  readings?: ReadingProtocol[];
}

/** A saved state as the viewer makes it. Opaque but for these. */
export interface NewSavedState {
  version: number;
  name: string;
  /** ISO 8601. */
  savedAt: string;
  /** The Study Instance UIDs of what its panes show. */
  studies: string[];
  [member: string]: unknown;
}

/** Give back what was given, with an `id`. */
export interface SavedState extends NewSavedState {
  id: string;
}

/** The same `id` for the same pair of frames. A host that keeps versions gives each record its `version`. */
export interface StoredRegistration {
  id: string;
  version?: number;
  [member: string]: unknown;
}

/** What a host adds to the viewer (docs/viewer.md "Extensions"). An error of any of its functions switches it off. */
export interface ViewerExtension {
  id: string;
  /** Once the study is open. `signal`: the session ends, or the extension was switched off. */
  activate(ctx: ExtensionContext): void | Promise<void>;
}
export interface ExtensionContext {
  readonly session: ExtensionSession;
  readonly signal: AbortSignal;
}

/**
 * What `add` and `register` take is the extension's until the session ends. They throw on what can't be used. Once the
 * session has ended, or the extension was switched off, nothing here does or gives anything any more.
 * Each time they are asked, every `text` and `when` of the extension together have 50 ms, for all panes and series; three
 * times running over it is an error.
 */
export interface ExtensionSession {
  readonly commands: { register(command: ExtensionCommand): void };
  /** `command`: the id of one of the extension's own. Buttons of the same `group` are together. */
  readonly toolbar: { add(item: { command: string; group: string; order?: number }): void };
  readonly paneMenu: { add(item: { command: string; order?: number }): void };
  readonly panels: { add(panel: ExtensionPanel): void };
  readonly badges: { add(badge: ExtensionBadge): void };
  /** A line in a corner of every pane with an image or a document. */
  readonly overlay: { add(line: { corner: Corner; text(pane: PanePlace): string | null }): void };
  readonly view: PaneViews;
  readonly annotations: {
    list(): AnnotationSummary[];
    /**
     * Feature "measurement-reports". Measurements as DICOM content, for a report that the host writes itself. Without `ids` the
     * reader's own ones; another reader's and an extension's by their ids only. null: the session has ended.
     */
    toDicom(options?: {
      ids?: string[];
      /** Those in a plane with their points in the patient (SCOORD3D), which only a Comprehensive 3D SR may have. Without it, with their values alone. */
      coordinates3d?: boolean;
    }): AnnotationContent | null;
    /**
     * Puts a shape of the extension's own on an image. The reader can move and delete it, but it isn't part of what the reader
     * saves: the extension keeps it. -> its id, or null: the image isn't in the open study.
     */
    add(annotation: OwnAnnotation): string | null;
    /** Of the extension's own ones. -> whether there is one with that id. */
    update(id: string, change: { points?: [number, number][]; label?: AnnotationLabel | null }): boolean;
    remove(id: string): boolean;
  };
  readonly tools: {
    /**
     * Gives the left button a drawing tool: what the reader draws with it is the extension's, with `label`. It stays until the
     * reader takes another tool; `null` gives it back. -> whether the active pane has it now.
     */
    use(tool: OwnShape | null, options?: { label?: AnnotationLabel | null }): boolean;
    /**
     * A tool that paints segments. With `label` what is painted goes to the extension's segment of that label, a new one if there is none, and
     * the reader can change between these tools with it; without, it is the reader's own. `keep: false`: as of segmentations.create.
     */
    use(tool: SegmentTool, options?: { label?: NewSegment["label"] | null; keep?: boolean }): boolean;
    /** The active pane's tool, and whose it is; null without an image. */
    current(): { tool: string; extension?: string; label?: AnnotationLabel | SegmentLabel } | null;
  };
  readonly images: {
    /** The images of the opened study, in the order of its series. */
    list(): StudyImage[];
    /**
     * A frame as a small picture, drawn after everything a pane waits for, whether a pane shows it or not. Nothing but the pixels is
     * in it, but text that is burned into them is. null: it isn't here (yet), it is a slide and no `region` is given, the image was
     * replaced meanwhile, or allow.exportImage is false.
     */
    render(image: { sop: string; frame?: number } | SlideRegion, options?: RenderOptions): Promise<ImagePicture | null>;
  };
  readonly keyImages: { list(): KeyImageSummary[] };
  /** Feature "segmentations". */
  readonly segmentations: Segmentations;
  /** Feature "parametric-maps". */
  readonly parametricMaps: ParametricMaps;
  /** Feature "study-objects". */
  readonly objects: StudyObjects;
  /**
   * Calls `listener` with what was done to the segmentations since the last time, once for all changes of a turn. Else as below.
   */
  on(event: "segmentations-changed", listener: (told: { changes: SegmentationChange[] }) => void): () => void;
  /**
   * Calls `listener` when the segment that is drawn is another, chosen by the reader or by code; null: none is.
   */
  on(event: "active-segment-changed", listener: (active: Required<SegmentRef> | null) => void): () => void;
  /**
   * Calls `listener`, once for all changes of a turn, when annotations.list(), keyImages.list(), parametricMaps.list(), objects.list(), tools.current() or view.state() of the
   * active pane gives something else than before: they can be read in it. -> ends it. It also ends when the viewer closes
   * and when another study is opened: for the next one, listen again, in the listener of "study-opened".
   */
  on(event: "annotations-changed" | "key-images-changed" | "parametric-maps-changed" | "objects-changed" | "view-changed" | "tool-changed", listener: () => void): () => void;
  /**
   * A study is open, the first one or the next, and what is read is of it. The only subscription that goes on with the next
   * study: subscribe to the others in its listener. Not told to who subscribes after it.
   */
  on(event: "study-opened", listener: (opened: { studyUid: string }) => void): () => void;
  /** The answer `false` or a reason: the reader is asked. One that takes over 5 seconds is an error. */
  before(moment: "close" | "change-study", answer: () => boolean | string | Promise<boolean | string>): void;
}

/** What a study has beside its images: which there are, and whether each is on. Feature "study-objects". */
export interface StudyObjects {
  /** Of the open study, and of the others that a pane shows, in the order of their series. */
  list(): StudyObject[];
  /**
   * Turns one on or off. A presentation state, key images and a document come in the active pane, a presentation state over the series of its images. Turning
   * the first two off affects every pane. The rest is on or off in all panes. -> whether it is so now: a document can't be turned off, something else is shown instead.
   */
  setShown(sop: string, shown: boolean): Promise<boolean>;
}
export interface StudyObject {
  /** SOP Instance UID. Of presentation states that were saved together the first one's: they are one here. */
  readonly sop: string;
  readonly study: string;
  readonly series: string;
  readonly kind: "presentation-state" | "segmentation" | "parametric-map" | "cad" | "key-images" | "document" | "other";
  /** As the reader sees it. */
  readonly name: string;
  /** When it was written, "2026-12-29T13:51" or "2026-12-29", as the file says it; "" when it doesn't. */
  readonly date: string;
  readonly shown: boolean;
  /** false: `reason` says why. */
  readonly canShow: boolean;
  readonly reason: string;
}

/** What the panes show, to read, to show again and as a picture: `view` of an extension's session and of the page's. */
export interface PaneViews {
  /**
   * The active pane, the one with that number, or the place given. null when there is no such pane, when it doesn't show that
   * study, series, image and frame any more, and once the session has ended.
   */
  state(pane?: number | PanePlace | ViewPlace): ViewPlace | null;
  /**
   * Shows it in the active pane. -> whether it is shown: `false` for what isn't in a study that is open here.
   * `onMissing` is told, before the answer, which parts of `reference.view` couldn't be restored, if there are any.
   */
  open(reference: ViewReference, options?: { onMissing?(parts: ViewPart[]): void }): Promise<boolean>;
  /**
   * What a pane shows, as a PNG: the active one, the one with that number, or the place given. null when the pane
   * doesn't show that study, series, image and frame any more, without an image, and without allow.exportImage.
   */
  capture(pane?: number | PanePlace | ViewPlace): Promise<Blob | null>;
}

/**
 * The segmentations of the study and of the priors that are open: DICOM objects of the study that were read, and what was drawn
 * or made by code here. A change by a call is one step of the reader's undo. A call that can't be done rejects with a `code`
 * (DV_SEG_...) and has changed nothing. An extension changes only what it made itself, the page what no
 * extension has, also what the reader drew; neither a locked segment (DV_SEG_LOCKED).
 */
export interface Segmentations {
  list(): SegmentationSummary[];
  /** A segment, or without `segment` the whole segmentation. */
  setVisible(ref: SegmentRef, visible: boolean): void;
  /** Shows the middle of it in the active pane. -> whether it is shown: `false` when the images aren't there. */
  goTo(ref: SegmentRef): Promise<boolean>;
  /**
   * A new one, without segments, on the images of a series, or with `sop` on that instance alone. On a slide it is of one level: `level`, that
   * of `sop`, or the one that the reader would paint at. `readOnly`: the reader can't change it, its maker can. `keep: false`: its maker keeps what is in
   * it: it is in no draft and no save, and a change by code is no step of the undo. -> its id
   */
  create(options: { on: { study?: string; series: string; sop?: string }; level?: SlideLevel; title?: string; readOnly?: boolean; encoding?: SegmentationEncoding; keep?: boolean }): Promise<string>;
  /** A new segment in it. -> its uid, which is saved as its Tracking UID */
  add(id: string, segment: NewSegment, mask?: Mask): Promise<string>;
  /**
   * `mode`: what becomes of the segment's mask with `mask`. "replace" (the default) also empties the frames that aren't named.
   * `dashed`: the images on which its outline is dashed; on all others it isn't.
   */
  update(ref: Required<SegmentRef>, change: Partial<NewSegment> & { mask?: Mask; mode?: "replace" | "add" | "subtract"; dashed?: FrameRef[] }): Promise<void>;
  /** A segment, or without `segment` the whole segmentation. */
  remove(ref: SegmentRef): Promise<void>;
  /** The frames that have some of it, or those of `frames` that do. "bytes" unless asked otherwise; `order` is of "rle". */
  mask(ref: Required<SegmentRef>, options?: { frames?: FrameRef[]; encoding?: "bytes" | "bits" | "rle" | "fraction"; order?: "rows" | "columns" }): Promise<Mask>;
  /** What the reader draws next. */
  setActive(ref: Required<SegmentRef> | null): void;
  /** A DICOM SEG, Label Map Segmentation, Surface Segmentation, RT Structure Set or Microscopy Bulk Simple Annotations as a file, of a model for example. It is read-only; the reader can edit a copy. -> its id */
  importObject(bytes: ArrayBuffer | ArrayBufferView): Promise<string>;
}

export type SegmentationEncoding = "binary" | "labelmap" | "fractional" | "rtstruct"; // "rtstruct": contours, of images with a place in the patient

/** A level of a whole slide, by the size of its total pixel matrix. */
export interface SlideLevel {
  totalRows: number;
  totalColumns: number;
}

/** `frame` counts from 0. */
export interface FrameRef {
  sop: string;
  frame?: number;
}

export interface NewSegment {
  /** With config.segmentation.labels one of the list, by its `id`. */
  label: SegmentLabel | { id: string };
  source: { kind: "manual" } | { kind: "semiautomatic" | "automatic"; name: string; version?: string };
}

/** Masks of one segment, one plane for each frame (docs/viewer.md "Masks from code"). */
export interface Mask {
  /** Of the data: of the picture that was given to a model, for example. */
  size: [rows: number, columns: number];
  /** Of the image itself; needed when it isn't `size`. */
  sourceSize?: [rows: number, columns: number];
  /** Takes a mask with other proportions than the image. */
  anyAspect?: boolean;
  planes: MaskPlane[];
}
export type MaskPlane = {
  /** On a slide the image of the segmentation's level. */
  on: FrameRef;
  /** On a slide: the mask is of a part of the level only, whose first pixel this is, from 0; `size` (or `sourceSize`) is the part's. */
  tile?: { row: number; column: number };
} & (
  /** The lengths of the runs, the first of them outside the mask (0 when the first pixel is inside). "columns" is COCO's order. */
  | { encoding: "rle"; order: "rows" | "columns"; counts: number[] | Uint32Array }
  /** 8 bit grey without transparency; what isn't 0 is inside. */
  | { encoding: "png"; data: Uint8Array | ArrayBuffer | Blob }
  /** In pixels of the picture, from the outer corner of its first pixel; by the even-odd rule. */
  | { encoding: "polygons"; polygons: [x: number, y: number][][] }
  /** By rows. "bits": eight pixels to a byte, the lowest bit first. "fraction": 0 to 255 for 0 to 1. */
  | { encoding: "bytes" | "bits" | "fraction"; data: Uint8Array | ArrayBuffer }
);

/** `segment`: its uid, never its number. */
export interface SegmentRef {
  segmentation: string;
  segment?: string;
}

export interface SegmentationSummary {
  id: string;
  title: string;
  readOnly: boolean;
  /** An object of the study, or saved as it is now. */
  saved: boolean;
  on: { study: string; series: string; sop?: string };
  /** Of masks on a slide: the size that they are of. Annotations of a slide have none. */
  level?: SlideLevel;
  /** The extension whose code made it; null: the reader, the page or a file. */
  extension: string | null;
  visible: boolean;
  segments: {
    uid: string;
    label: SegmentLabel | null;
    name: string;
    /** "#rrggbb" */
    color: string;
    visible: boolean;
    locked: boolean;
    source: { kind: "manual" | "semiautomatic" | "automatic"; name?: string; version?: string };
    edited: boolean;
    /** Of annotations of a slide: the one kind of shape that the segment has (null before the first), and how many. */
    shape?: "POINT" | "POLYLINE" | "POLYGON" | "ELLIPSE" | "RECTANGLE" | null;
    shapes?: number;
    /** Images that have some of it; 0 while the file is still being read. */
    frames: number;
    /** Over slices with an even step; null otherwise and while the file is still being read. */
    volumeMl: number | null;
    /** Of a segment on one image whose pixels have a size. */
    areaMm2: number | null;
  }[];
}

export interface SegmentLabel {
  id: string;
  /** At most 64 characters: DICOM's Segment Label. */
  name: string;
  /** "#rrggbb" */
  color: string;
  /** What it is, Segmented Property Type and Category; "Tissue" without them. */
  type?: Code;
  category?: Code;
  anatomicRegion?: Code;
  /** Right, left, both, unpaired. */
  laterality?: "R" | "L" | "B" | "U";
}

/** { value: "10200004", scheme: "SCT", meaning: "Liver" } */
export interface Code {
  value: string;
  scheme: string;
  meaning: string;
}

export interface SegmentationChange {
  segmentation: string;
  segment?: string;
  what: "added" | "removed" | "mask" | "properties" | "visible";
  by: "reader" | "code";
  frames?: { sop: string; frame?: number }[];
}

export type SegmentTool = "segment-brush" | "segment-eraser" | "segment-freehand" | "segment-polygon" | "segment-grow" | "segment-shape";
/**
 * The parametric maps of the study and of the priors that are open: objects of the study, and those that code made here. Each pixel is a number in a unit. A
 * call that can't be done rejects with a `code` (DV_PM_...) and has changed nothing. How one is shown anybody may change; an extension removes only what it
 * made itself, the page what no extension has.
 */
export interface ParametricMaps {
  /** Those that are read; an object of the study is read when it is first shown. */
  list(): ParametricMapSummary[];
  setVisible(id: string, visible: boolean): Promise<void>;
  /** `map`: which one of the file, from 0; the rest is of that one. What isn't named stays. */
  setStyle(id: string, change: Partial<ParametricMapStyle> & { map?: number }): Promise<void>;
  /** The map's own value at a point of an image, in the image's pixels from the outer corner of its first one. */
  valueAt(id: string, where: { on: FrameRef; at: [x: number, y: number] }): Promise<{ value: number | null; unit: Code | null }>;
  /** Shows the middle of it in the active pane, and no other map. -> whether it is shown: `false` when the images aren't there. */
  goTo(id: string): Promise<boolean>;
  /** A new one, which is shown alone. It is saved with the reader's own work as a Parametric Map. -> its id */
  create(options: NewParametricMap): Promise<string>;
  remove(id: string): Promise<void>;
}

export interface NewParametricMap {
  /** A series, or with `sop` one instance of it. */
  on: { study?: string; series: string; sop?: string };
  title?: string;
  /** What the values are, "ADC" or "Attention", and the code of it. */
  name: string;
  quantity?: Code;
  /** A UCUM code ("mm2/s", "ms"), another code, or null: they have none. */
  unit: string | Code | null;
  /** What made it. */
  source: { kind: "manual" | "semiautomatic" | "automatic"; name: string; version?: string };
  /** What its colors span at first; else what most of its values are in. */
  range?: [lowest: number, highest: number];
  /** Of the data of each plane. It lies over the whole image, also when it has fewer pixels. */
  size: [rows: number, columns: number];
  /** On a slide: how large all of the map is, when `planes` are tiles of it. Any size up to the slide's own. */
  level?: SlideLevel;
  /** Takes data with other proportions than the image. */
  anyAspect?: boolean;
  /** `on`: the image; a slide needs none. `tile`: on a slide, where in the map its first value is, from 0. */
  planes: { on?: FrameRef; tile?: { row: number; column: number }; data: Float32Array | Float64Array | ArrayLike<number> }[]; // by rows; NaN: no value
  /** false: its maker keeps it, and it is in no draft and no save. */
  keep?: boolean;
}

export interface ParametricMapStyle {
  /** An id of the viewer's color maps ("hot-iron", "blue-white-red", "grayscale"), or "file": the file's own colors. */
  colormap: string;
  range: [lowest: number, highest: number];
  opacity: number;
  /** Whether values at the lower end and below it have a color too. */
  below: boolean;
  smooth: boolean;
}

export interface ParametricMapSummary {
  id: string;
  title: string;
  on: { study: string; series: string };
  visible: boolean;
  /** Which of `maps` is shown. */
  shown: number;
  /** The extension whose code made it; null: the page or a file. */
  extension: string | null;
  /** An object of the study, or saved as it is now. */
  saved: boolean;
  /** Of one that code made here. */
  source: NewParametricMap["source"] | null;
  maps: { name: string; quantity: Code | null; unit: Code | null; frames: number }[];
  /** null until its range is known. */
  style: ParametricMapStyle | null;
}

/** A shape of an extension's own. "rect" and "ellipse" are two opposite corners, of an "arrow" the tip comes first. */
export type OwnShape = "length" | "angle" | "cobb" | "ellipse" | "rect" | "freehand" | "polygon" | "arrow";
export interface AnnotationLabel {
  /** The extension's name for it. */
  id?: string;
  /** What is shown at the shape. */
  name: string;
  /** "#rrggbb". */
  color?: string;
  dashed?: boolean;
  /** `false`: only the name is shown, without lengths, areas and statistics. */
  values?: boolean;
}
export interface OwnAnnotation {
  /** Left out: the viewer makes one. */
  id?: string;
  type: OwnShape;
  /** SOP Instance UID; of a slide its largest level. */
  sop: string;
  /** From 1. */
  frame?: number;
  /** [column, row] in pixels of the image, from the outer corner of its first one. */
  points: [number, number][];
  label?: AnnotationLabel | null;
  /** The reader can't move or delete it; the extension still can. With "label-reviews". */
  readOnly?: boolean;
}
export interface StudyImage {
  study: string;
  series: string;
  sop: string;
  frames: number;
  columns: number;
  rows: number;
  modality: string;
  description: string;
  number: number | null;
  /** What the header says about text in the pixels (Burned In Annotation); null: nothing, which doesn't mean there is none. */
  burnedIn: boolean | null;
  /** Its pixels have come. */
  here: boolean;
  slide?: true;
  /** Another one when the host replaced the image. */
  version?: string;
}
/** A part of a whole slide image (`slide` in StudyImage). */
export interface SlideRegion {
  /** The slide's in images.list(): its largest level. */
  sop: string;
  /** [x, y, width, height] in pixels of the largest level. What is beside the slide is cut off. */
  region: [number, number, number, number];
  /** From 0, as in a SavedView; default 0. */
  focalPlane?: number;
  opticalPath?: number;
}
export interface RenderOptions {
  /** The longer side, 64 to 4096; default 1024. It is never made larger than the image. */
  maxSize?: number;
  format?: "jpeg" | "png";
  /** In the image's values. Left out: the image's own. */
  window?: { center: number; width: number } | null;
  signal?: AbortSignal;
}
export interface ImagePicture {
  blob: Blob;
  width: number;
  height: number;
  /** Of the image itself: `columns / width` turns a place on the picture into one on the image. With `region` of the whole slide. */
  columns: number;
  rows: number;
  /** Of a slide: the part that is drawn, in whole pixels. `region[0] + x * region[2] / width` is the column of a place on the picture. */
  region?: [number, number, number, number];
  /** Of a slide whose pixel spacing is known: the width of a pixel of the picture. */
  micronsPerPixel?: number;
  /** As the image's (StudyImage), of the content that was drawn. */
  burnedIn: boolean | null;
  version?: string;
}

export interface ExtensionCommand {
  id: string;
  title: string;
  /** The name of a Glyphicon of Bootstrap 3, "pencil". Without one the toolbar shows the title. */
  icon?: string;
  /**
   * As in ViewerConfig.shortcuts: "N", "Shift+N". One that is another command's, or the browser's copy, cut, paste or
   * select all, is left out.
   */
  shortcut?: string;
  /** Whether it can be used now. Asked often: it has to answer from what is known. */
  when?(): boolean;
  /** What it throws switches the extension off: an error that is expected (a server out of reach) is caught in it. */
  run(asked: {
    /** Where the reader asked for it: the viewer's page or another screen's window. Only its open() isn't blocked. */
    readonly window: Window;
  }): void | Promise<void>;
}

export interface ExtensionPanel {
  id: string;
  title: string;
  side: "left" | "right" | "top";
  /** The reader can change its size. */
  resizable?: boolean;
  /** `el` is empty and in a shadow root: the viewer's and the page's styles don't reach it. It is clipped to the panel. */
  mount(el: HTMLElement): void | Promise<void>;
  unmount(): void | Promise<void>;
}

export type ExtensionBadge =
  | { target: "series"; text(series: { study: string; series: string; set?: SeriesSet }): string | null }
  | { target: "study"; text(study: { study: string }): string | null }
  | { target: "pane"; text(pane: PanePlace): string | null };

/**
 * Feature `series-sets`: a series that holds the same slices several times (b-values, echoes) is listed as its sets, each like a
 * series of its own. The UIDs stay the series' own; this says which set is meant.
 */
export interface SeriesSet {
  /** From 1, in the order of the series list. */
  index: number;
  count: number;
  /** In the viewer's language: "b 1000". */
  label: string;
  /** Its first image. view.open({ study, series, sop }) with it opens this set. */
  sop: string;
}

/** What a pane shows. */
export interface PanePlace {
  /** Its number, from 0. */
  pane: number;
  study: string;
  series: string;
  /** null where there is no one image: a plane, a volume, a grid of tiles. */
  sop: string | null;
  /** From 1; null for an image with one frame, and where `sop` is null. */
  frame: number | null;
  /** Where the series is listed as its sets: the one that is shown. */
  set?: SeriesSet;
}
/** A level of a slide. Its header says what is on the screen; places and measurements are of the largest one all the same. */
export interface SlideLevel {
  /** Its instance; of a channel in files of its own the file of the one that is shown. */
  sop: string;
  /** From 0, the largest level. */
  index: number;
  /** How many levels the slide has. */
  count: number;
  /** Of the whole level, in its own pixels. */
  columns: number;
  rows: number;
}
export interface ViewPlace extends Omit<PanePlace, "study" | "series"> {
  study: string | null;
  /** null for an empty pane. */
  series: string | null;
  window: { center: number; width: number } | null;
  layout: string;
  /** Of a slide: the part of it that is in the pane, [x, y, width, height] in pixels of its largest level (`sop`). */
  region?: [number, number, number, number];
  /** Of a slide: the level that is drawn at this zoom (feature `slide-levels`). Absent until the slide is open. */
  level?: SlideLevel;
  /** How the pane shows it, to be kept and given to view.open(). null for an empty pane. */
  view: SavedView | null;
}

/**
 * How a pane showed an image, a plane, a volume or a slide, with which one it is. Plain JSON: keep it as it is and give it back
 * whole; it may be read. This is version 1. A member that goes or gets another meaning makes version 2, so ask for `version`
 * first; members may be added to version 1. `study`, `series`, `sop` and `frame` mean the same in every version.
 * Places in the patient are in mm, in DICOM's patient coordinates (x to the left, y to the back, z to the head).
 */
export interface SavedView {
  readonly version: number;
  readonly study: string;
  readonly series: string;
  /**
   * The image. Of a plane or a volume the one that was under it, of a grid of tiles the first one, of a slide its largest level.
   * null where that isn't known (the view of an annotation in a plane).
   */
  readonly sop: string | null;
  /** From 1; null for an image with one frame. */
  readonly frame: number | null;
  /** The Frame of Reference UID that `view.mpr` is in; null when the images have none. */
  readonly frameOfReference: string | null;
  /** null for a slide, which has `slide`. Of a document nothing in it means anything. */
  readonly view: SavedLook | null;
  readonly slide: SavedSlide | null;
  /** The grid of tiles, "2x2" (rows x columns), or null. It isn't restored. */
  readonly tiles: string | null;
  /** The colours; null without any, and in 3D. Absent where they aren't known: then view.open() leaves the pane's. */
  readonly fusion?: {
    /** The colour map of the series itself, or null for grey. */
    readonly base: string | null;
    readonly overlay: {
      readonly study: string;
      readonly series: string;
      /** Its first image, or null. */
      readonly sop: string | null;
      readonly colormap: string;
      /** 0 to 1. */
      readonly opacity: number;
      /** From `low` to `low + width`, in the series' own unit (of a PET the stored one, not SUV); null: not known yet. */
      readonly window: { readonly low: number; readonly width: number } | null;
      readonly hidden: boolean;
    } | null;
  } | null;
  /**
   * The segmentations of the study that were shown, by SOP Instance UID: view.open() turns these on and the study's others off. Absent where the study has none,
   * and in a view from before: then they are left as they are.
   */
  readonly segmentations?: readonly string[];
}
export interface SavedLook {
  /** In the image's values (HU for a CT). null: none was given, and the image has its own. */
  readonly window: { readonly center: number; readonly width: number } | null;
  /** 1: as large as the pane allows. In 3D `mpr.vr.spacingMm` is the zoom. */
  readonly zoom: number;
  /**
   * How far the picture is moved, right and down, from the middle of the pane: in image pixels at zoom 1, whatever the pane's size.
   * Of a plane in the pixel spacing of the images it is made of.
   */
  readonly pan: readonly [number, number];
  /** Degrees, clockwise, after the flips. */
  readonly rotation: 0 | 90 | 180 | 270;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly invert: boolean;
  /** The SOP Instance UID of the presentation state that was shown, or null. */
  readonly presentationState: string | null;
  /** null for an image as it is. */
  readonly mpr: SavedPlane | null;
}
/** A plane through the volume, or a 3D view with its camera. */
export interface SavedPlane {
  /** "oblique": turned by the reader. */
  readonly plane: "axial" | "coronal" | "sagittal" | "oblique" | "3d";
  /** Unit vectors: to the right on the screen, down, and away from the reader (the first x the second), before rotation and flips. */
  readonly basis: readonly [Vector, Vector, Vector];
  /** The point in the middle of the picture, mm. */
  readonly origin: Vector;
  /** The thickness of the slab, mm; 0: none. */
  readonly slabMm: number;
  /** What is shown of the slab. */
  readonly projection: "mip" | "minip" | "average";
  /** The series it is made of. Absent when it isn't known. */
  readonly seriesUid?: string;
  /** Of a series with several time points: an image of the one that is shown. `frame` (from 1) of an object of several frames. Feature "time-points". */
  readonly timePoint?: { readonly sop: string; readonly frame?: number };
  /** Of "3d" only. */
  readonly vr?: {
    /** The viewer's name of it. */
    readonly preset: string;
    readonly shading: boolean;
    /** The zoom: mm in the patient for one pixel of the pane. */
    readonly spacingMm?: number;
    /** [x0, y0, z0, x1, y1, z1], 0 to 1 along the volume's columns, rows and slices. Absent: all of it. */
    readonly crop?: readonly [number, number, number, number, number, number];
    /** It is cut at the plane of the same series in another pane; `flip`: the other side is shown. Absent: it isn't. */
    readonly clip?: { readonly flip: boolean };
    /** Its segments are shown without the tissue, or not at all. Absent: over the tissue. */
    readonly segments?: "only" | "off";
  };
}
export type Vector = readonly [number, number, number];
export interface SavedSlide {
  /** The middle of the pane, in pixels of the largest level from the outer corner of its first one. */
  readonly centerX: number;
  readonly centerY: number;
  /** Pixels of the pane for one of the largest level. */
  readonly scale: number;
  /** Which level is shown, from 0, the largest; "auto": the one that fits `scale`. */
  readonly level: "auto" | number;
  /** From 0. */
  readonly focalPlane: number;
  readonly opticalPath: number;
  /** Degrees, clockwise, any angle. */
  readonly rotation: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
}
/**
 * "study", "series" and "image": it isn't here, or the reference names another; then nothing was opened. "image" of a view that
 * is shown: the pane waits for it. "plane" and "camera" when nothing was opened: the volume isn't there any more.
 */
export type ViewPart =
  | "version" | "study" | "series" | "image" | "window" | "zoom" | "pan" | "rotation" | "invert" | "plane" | "slab"
  | "camera" | "preset" | "crop" | "presentation" | "fusion" | "tiles" | "slide" | "time" | "segmentations";

/** Any part of it: ViewPlace is one. Without `study` the one that was opened. `measurement` is an AnnotationSummary's id. */
export interface ViewReference {
  study?: string | null;
  series?: string | null;
  sop?: string | null;
  /** Of a place that names no image: which of the series' sets, as `view.state()` gave it. */
  set?: { sop: string } | null;
  frame?: number | null;
  window?: { center: number; width: number } | null;
  measurement?: string | null;
  /** A ViewPlace's. It names its image itself; one that is named beside it has to be the same. `window` goes before its own. */
  view?: SavedView | null;
}

/** A measurement or an annotation of the opened study. */
export interface AnnotationSummary {
  id: string;
  /** "length", "angle", "cobb", "ellipse", "rect", "freehand", "polygon", "arrow", "text", "count" (a point counted on a slide). */
  type: string;
  study: string;
  series: string;
  sop?: string;
  /** From 1, of an image with several; absent of one that is on all of them (`allFrames`). */
  frame?: number;
  /** A mark of a whole clip, on every frame of its image (feature `all-frame-marks`): an arrow, a text or a region without statistics. */
  allFrames?: true;
  text?: string;
  /** The viewer's text for it, "3.2 cm", whatever `state` is. For numbers see `values`. */
  value: string;
  /** "measurement": a length or an angle. "region": with an area and statistics. "mark": an arrow or a text. */
  kind: "measurement" | "region" | "mark";
  /**
   * "ready": the numbers are of the image that is here. Otherwise there are none. "waiting": the image, or a correction of
   * it, hasn't come, or the reader hasn't seen the measurement on the one that came instead. "replaced": another image is to
   * come instead, or has another pixel spacing than the measurement. "withdrawn": it was taken away. "failed": it can't be loaded.
   */
  state: "ready" | "waiting" | "withdrawn" | "replaced" | "failed";
  values: AnnotationValue[];
  /**
   * true: lengths and areas are known to be those on the detector, larger than in the patient. Absent: they are by the spacing
   * that the image states, which of a projection image isn't always one in the patient.
   */
  atDetector?: boolean;
  /** Of a region: of its pixel values. */
  statistics?: RegionStatistics;
  /**
   * Where it is on the image: [column, row] in pixels from the outer corner of the first one, on a slide of its largest level. The
   * points of `patient`, in the same order. Absent in a plane, and where `state` isn't "ready".
   */
  points?: [number, number][];
  /** Where it is, in mm: a region's outline, or the points it was made of. Absent without a frame of reference. */
  patient?: { frameOfReference: string; points: [number, number, number][] };
  /**
   * Of one in a plane: the view it was drawn in, or last moved in, for view.open({ view }). Absent on an image, which has `sop`
   * and `frame`, and where `state` isn't "ready". `view.sop` is null, and `view.fusion` absent.
   */
  view?: SavedView;
  /** The extension it belongs to; absent for the reader's own. */
  extension?: string;
  label?: AnnotationLabel;
  /** Of an extension's, on an image: the points as they were given to annotations.add. */
  made?: [number, number][];
  /**
   * The SOP Instance UID of the presentation state it is saved in, as it is now (on a slide: of the slide measurement SR).
   * Absent while it is unsaved: before the first save, after a change until the next one, and always in a plane. A sink that answered "queued" has it already;
   * it goes again if that fails.
   */
  presentationState?: string;
  /**
   * Feature "measurement-reports". The Tracking Unique Identifier that this measurement has in every report: the viewer's, and those made
   * with annotations.toDicom. It stays when the measurement is changed and saved again. Absent of a count point.
   */
  trackingUid?: string;
}
/** One element of the DICOM JSON Model (PS3.18 F.2), by its tag: `{ "0040A040": { vr: "CS", Value: ["NUM"] } }`. */
export type DicomJsonItem = Record<string, { vr: string; Value?: unknown[]; InlineBinary?: string; BulkDataURI?: string }>;
export interface AnnotationContent {
  /** Measurement Group containers (DCM 125007, TID 1501), one for each measurement: for the Content Sequence of the container that has them. */
  groups: DicomJsonItem[];
  /** The images that the groups refer to: they belong in the report's Current Requested Procedure Evidence Sequence. */
  images: { study: string; series: string; sop: string; sopClass: string }[];
  /** For the report's Coding Scheme Identification Sequence; empty when the groups have standard codes only. */
  codingSchemes: DicomJsonItem[];
  /** The ids of those that the groups have. */
  included: string[];
  /** "no-value": an arrow or a text. "not-here": there is none with that id. "image-type-unknown": its image has no SOP Class UID. Else the annotation's `state`. */
  skipped: { id: string; reason: "no-value" | "not-here" | "image-type-unknown" | "waiting" | "withdrawn" | "replaced" | "failed" }[];
}
export interface AnnotationValue {
  name: "length" | "angle" | "area";
  value: number;
  /** UCUM. Without a pixel spacing lengths and areas are in pixels. */
  unit: "mm" | "mm2" | "um" | "um2" | "deg" | "{pixels}" | "{square pixels}";
  /** As the label on the image has it: rounded, and in the label's unit (UCUM). `text`: "3.2 cm". */
  shown: {
    text: string;
    value: number;
    unit: "mm" | "cm" | "mm2" | "cm2" | "um" | "um2" | "deg" | "{pixels}" | "{square pixels}";
  };
}
export type RegionStatistics =
  | {
      state: "ready";
      mean: number;
      sd: number;
      min: number;
      max: number;
      /** How many pixels. */
      count: number;
      /** UCUM: HU, SUV by body weight, or a PET's stored unit ("Bq/ml", ...); null: the values' unit isn't known. */
      unit: "[hnsf'U]" | "g/ml{SUVbw}" | "Bq/ml" | (string & {}) | null;
      /** As the label on the image has them: "42.0", and its unit's text: "HU", "SUVbw", "" when it isn't known. */
      shown: { mean: string; sd: string; min: string; max: string; unit: string };
      /** true: of a reduced or lossy image, or not of every pixel of the region. */
      approximate?: boolean;
      /** true: part of the region is outside the image and has no pixels. `values` has the area of all of it. */
      clipped?: boolean;
    }
  /** "waiting" also while they are worked out, which is when the image is shown; "unavailable": there will be none. */
  | { state: "waiting" | "withdrawn" | "replaced" | "failed" | "unavailable" };
export interface KeyImageSummary {
  study: string;
  series: string;
  sop: string;
  frame?: number;
}

export interface Identity {
  name: string;
  id?: string;
}

// ---- hanging protocols (docs/viewer.md "What to fetch first, without a viewer") -------------------------------------

export type ProtocolScope = "builtin" | "org" | "personal";
/** Rows x columns. */
export type ProtocolLayout = "1x1" | "1x2" | "1x3" | "2x2" | "1x4" | "2x4" | "3x3" | "4x4" | "2x3" | "3x2" | "3x4"; // the last three: 1.3
/**
 * Which rule of `studies` a pane goes by, in their order; "prior" without a second rule is the latest prior. "third" and
 * "fourth": 1.3.
 */
export type ProtocolStudy = "current" | "prior" | "third" | "fourth";
export type Plane = "axial" | "coronal" | "sagittal";

/** Rules only: never UIDs, dates or patient data. `validate` (dcmnorm-viewer/hanging) checks one. */
export interface Protocol {
  id?: string;
  name: string;
  scope?: ProtocolScope;
  version?: number;
  layout: ProtocolLayout;
  enabled?: boolean;
  auto?: boolean;
  link?: boolean;
  fold?: "rows" | "columns";
  /** Any one of the modalities will do. Not read where there are `studies`. */
  match?: StudyRule;
  /**
   * 1.3: the studies of a patient it is for, one to four; a study has to have all the modalities of its rule. The panes name
   * them in this order (`ProtocolStudy`). A rule after the first may be a place among the priors of the first's study. Which
   * of the others is open, and whether it is older, makes no difference.
   */
  studies?: [StudyRule, ...(StudyRule | PriorRule)[]];
  screens?: { layout: ProtocolLayout }[];
  /**
   * What becomes of the panes of the main window that a study has nothing for (feature `filled-panes`). "drop", as when it is
   * absent: they go, and the layout is the one that is left. "keep": they stay, empty.
   */
  emptyPanes?: "drop" | "keep";
  /** Which earlier studies count as priors for its `{ prior }` rules and "prior" panes (feature `relevant-priors`). */
  priors?: ProtocolPriors;
  panes: ProtocolPane[];
}

/**
 * Of the priors that count, those of the most relevant kind alone are taken, by date: the same body part before one next to it,
 * and that before one that can't be told. Absent, and each member that is: the first value.
 */
export interface ProtocolPriors {
  /** "near": also a part next to the study's, or one that holds it. "any": neither the body part nor the side counts. */
  bodyPart?: "near" | "same" | "any";
  /** "same": not one of the other side only. */
  laterality?: "same" | "any";
  modality?: "same" | "any";
  /** Whether a prior is hung when what it or the study is of can't be told and there is no other; its pane has a warning. */
  unknown?: "show" | "hide";
  /** No older than this. */
  maxYears?: number;
}

export interface StudyRule {
  modalities?: string[];
  bodyParts?: string[];
  descriptions?: string[];
}

/** 1.3: an earlier study like the first rule's: the nth most recent (1 to 9), or the oldest that no other rule has taken. */
export interface PriorRule {
  prior: number | "oldest";
}

/** Which series: every member that is there has to fit. */
export interface SeriesSelector {
  /** Of those that fit, the first (0) or a later one. */
  rank?: number;
  modality?: string;
  bodyPart?: string;
  laterality?: string;
  viewPosition?: string;
  /** Anywhere in the series' description or protocol name; any of them. */
  descriptions?: string[];
  /** 1.3: whole words of them, or of the View Position; any of them. */
  words?: string[];
  /** 1.3: values of Image Type, all of them. */
  imageTypes?: string[];
  plane?: Plane;
}

export interface ProtocolPane extends SeriesSelector {
  study: ProtocolStudy;
  /** 1.3: nothing is hung here. */
  blank?: boolean;
  /** Another pane's index. */
  sameAsPane?: number;
  /** 1.3: the index of an earlier pane, whose series is shown here too, in its own way. */
  sameSeriesAs?: number;
  /** A screen's index. */
  screen?: number;
  view?: Plane | "3d";
  preset?: string;
  camera?: "anterior" | "posterior" | "left" | "right" | "superior" | "inferior";
  active?: boolean;
  /** The series fused over it. 1.3: any selector of it, its look, and `study` where it isn't of the pane's own. */
  fuse?: SeriesSelector & { modality: string; study?: ProtocolStudy; look?: { window?: ProtocolWindow; colormap?: string; opacity?: number } };
  /** 1.3: how it is shown, only where that means the same for another patient. */
  look?: {
    window?: ProtocolWindow;
    colormap?: string;
    invert?: boolean;
    slab?: { mm: number; projection: "mip" | "minip" | "average" };
  };
  /** 1.3: of a protocol with `link`: the pane's group (`null`: none), and what it doesn't take part in (`false`). */
  linked?: { group?: "A" | "B" | "C" | null; window?: boolean; zoomPan?: boolean };
  display?: {
    orient?: string | string[];
    align?: string | string[];
    size?: string;
  };
}

export interface ProtocolWindow {
  center: number;
  width: number;
  unit: "HU" | "SUVbw";
}

// ---- 10. Saving -----------------------------------------------------------------------------------------------------

export type StoredObjectKind = "gsps" | "kos" | "reg" | "sr" | "sc" | "pdf" | "seg" | "rtstruct" | "ann" | "surface" | "pm"; // 1.4: "seg", a Segmentation or a Label Map Segmentation; "rtstruct", an RT Structure Set; "ann", Microscopy Bulk Simple Annotations; "surface", a Surface Segmentation; "pm", a Parametric Map

export interface StoredObject {
  kind: StoredObjectKind;
  sopInstanceUid: string;
  studyUid: string;
  seriesUid: string;
  /** A DICOM Part 10 file. */
  bytes: Uint8Array;
  /** "" for a UID that can't make a path. */
  suggestedPath: string;
}

export interface StoreResult {
  stored: string[];
  failed: { sopInstanceUid: string; error: string }[];
  /**
   * Safe on this computer, not at the server yet: it counts as saved, the viewer shows "Saving...", and it settles by
   * `onStatus`, or without that when storage lists the object. After "failed" the viewer gives the same object again, if the
   * reader doesn't discard it; storage listing it doesn't settle it then.
   */
  queued?: string[];
}

/** What a draft is written on top of. A sink may leave it alone; then the later write replaces the earlier one. */
export interface DraftHint {
  /**
   * The draft that this one was made from, replaces and has all of: the very value that `loadDraft` gave or an earlier `saveDraft`
   * was given. `null`: there was none. `undefined`: the viewer doesn't know what is stored. Where something else is stored by
   * now, the sink rejects with the code `DV_DRAFT_CHANGED`, and the viewer reads, merges and writes again; a `last` one it
   * keeps beside the stored one instead, for `loadDraft`.
   */
  base: unknown | null | undefined;
  /**
   * The page is going: nobody reads the answer, and only what the sink sends before `saveDraft` first waits gets out. Given only with
   * `lastDraftMaxBytes`.
   */
  last?: true;
}

/** Where what the reader makes goes (docs/viewer.md "Sinks"). A kind that isn't in `capabilities` hides its UI. */
export interface StudySink {
  kind: string;
  capabilities: ReadonlySet<StoredObjectKind | "draft">;
  /**
   * `true`: `store()` takes objects of the patient's other studies too (`StoredObject.studyUid`), so that a saved image can go to
   * the study it belongs with. The draft of the study that was open has it until it is settled: `onStatus` tells a new listener of
   * these too when that study is open. Left out: every object is of the open study.
   */
  readonly otherStudies?: boolean;
  /** Never rejects. The objects are in the draft before it is called; `bytes` are copies, the sink's to keep or transfer. */
  store(
    objects: StoredObject[],
    opts?: { supersedes?: string[]; signal?: AbortSignal; sameSave?: boolean },
  ): Promise<StoreResult>;
  /** `null` removes it. A draft is opaque: one that is there isn't a sign of unsaved work (it may only remember deletions). */
  saveDraft?(studyUid: string, draft: unknown | null, hint?: DraftHint): Promise<void>;
  /**
   * The stored draft. Where `last` ones were kept beside it, an array: the stored one first (`null`: none), then those. The viewer
   * merges them, and its next write replaces them all.
   */
  loadDraft?(studyUid: string): Promise<unknown | null>;
  /**
   * 1.4: what a draft names and doesn't fit in it (the pixels of drawn segments, the values of parametric maps), by a key of up to 100 characters: digits, letters, dots and a
   * slash. A key is never given other bytes. `null` removes them, which the viewer asks for once no draft of its own names the key. Both or
   * neither: without them segments are in no draft, and leaving the study asks first.
   */
  saveDraftData?(studyUid: string, key: string, bytes: Uint8Array | null): Promise<void>;
  /** The bytes, or `null` where there are none. */
  loadDraftData?(studyUid: string, key: string): Promise<Uint8Array | null>;
  /**
   * The sink takes a `last` draft (DraftHint) of up to so many bytes, as JSON in UTF-8: what it can still send as the page goes
   * (a `keepalive` request: less than 64 KiB, all that are under way together). Left out: it is never given one, and a change
   * of the last moment is lost with the page.
   */
  readonly lastDraftMaxBytes?: number;
  /**
   * `false`: the drafts go with the page (as with mount's `persistence: "none"`), so work only in them counts as unsaved for
   * `session.unsaved()` and leaving asks. Left out: they outlive it.
   */
  readonly draftsOutlivePage?: boolean;
  /**
   * What became of queued objects. May come before store() has answered, more than once, or for an object of an earlier
   * session; "stored" is the last word. Each new listener is told at once the current state of every object the host still knows for
   * the open study, "stored" included. With it, storage listing a queued object settles nothing: opened again, the study shows
   * it as stored, and "failed" may still come. -> a function that ends it.
   */
  onStatus?(
    listener: (status: { sopInstanceUid: string; state: "stored" | "failed"; error?: string }) => void,
  ): () => void;
}

// ---- reading protocols (docs/viewer.md "Reading protocols"). Feature "reading-protocols" ------------------------------

/**
 * The steps of reading one kind of exam. It is for any patient: no UID, no date, no position; places are said by `marks`. Every name that
 * is an id has small letters, digits and hyphens.
 */
export interface ReadingProtocol {
  type: "dcmnorm-reading-protocol";
  version: 1;
  id: string;
  name: string;
  /** The studies it is offered for: of each member any of the words. */
  match?: { modalities?: string[]; bodyParts?: string[]; descriptions?: string[]; /** Only for a scan over time. */ overTime?: boolean };
  /** "draft": shown as such. */
  review?: { status: "draft" | "reviewed"; by?: string; note?: string };
  marks?: Record<string, ReadingMark>;
  steps: ReadingStep[];
}

/** A place that steps are about: a structure outlined in the study, by its name (a regular expression, any case), else what `else` says. */
export interface ReadingMark {
  /** In words, as in "Click on ...". */
  label?: string;
  structure?: string;
  /** Every structure that fits is one place (both lungs), not the first alone. */
  all?: boolean;
  /** "ask" the reader (the default), the "middle" of the scan, or "skip" the steps that are about it. */
  else?: "ask" | "middle" | "skip";
}

export interface ReadingStep {
  id: string;
  title: string;
  /** What the study must have, or the step is left out: a mark, or one of these. */
  needs?: ("time" | "prior" | "outlines" | (string & {}))[];
  /** How the panes are laid out: as in a hanging protocol. */
  hang: Partial<Pick<Protocol, "link" | "studies" | "priors">> & Pick<Protocol, "layout" | "panes">;
  /** By pane of `hang`. `time`: percent of the cycle or the scan, or the time point at which the mark is farthest from where it is at the first. */
  panes?: ({ at?: { mark: string; /** To the head, the front or the left. */ offsetMm?: number; centered?: boolean }; zoom?: number; time?: number | "farthest" } | null)[];
  outlines?: "none" | "mark" | "all-times";
  play?: { pane: number; fps?: number }[];
  /** What the reader scrolls through, in mm from the mark. */
  scroll?: { pane: number; mark?: string; mm: [number, number] };
  tool?: "scroll" | "window" | "zoom" | "pan" | "crosshair";
  /** What the reader does: a measurement, or showing where a mark is. */
  ask?: { measure?: MeasureToolId extends `measure-${infer Type}` ? Type : never; mark?: string; pane?: number };
  keyImage?: boolean;
  /** Text that the reader may take over into the report. What is in brackets is theirs to fill in. */
  report?: { findings?: string; impression?: string; /** The mark that [range] is of, where the step is about more than one or another. */ mark?: string };
  guide?: { say: string; why?: string; sources?: { title: string; url?: string }[] };
}

export interface StoredReadingProtocol {
  id: string;
  version?: number;
  protocol: ReadingProtocol;
}

/** Where a reader is in a reading protocol: session.reading.state() and the event "reading-changed". */
export interface ReadingState {
  protocol: { id: string; name: string; status: "draft" | "reviewed" | null };
  mode: "reading" | "learning";
  /** "pointing": the reader is to show where `mark` is. "paused": they laid the panes out otherwise; `resume()` goes back. */
  status: "preparing" | "pointing" | "reading" | "paused";
  /** `index` and `count` are of the steps that aren't left out. `facts.range`: how far the mark moves by the outlines ("7.5 mm"). */
  step: (Pick<ReadingStep, "id" | "title"> & { index: number; count: number; guide: ReadingStep["guide"] | null; ask: ReadingStep["ask"] | null; tool: ReadingStep["tool"] | null; scroll: ReadingStep["scroll"] | null; keyImage: boolean; report: ReadingStep["report"] | null; facts: { range?: string } }) | null;
  /** `skipped`: what the study lacks for it. */
  steps: { id: string; title: string; skipped: null | "time" | "prior" | "outlines" | (string & {}) }[];
  mark: { id: string; label: string } | null;
  /** The steps go on by themselves; "paused" once the reader did something, or the last step is shown. `null`: that wasn't asked for. */
  autoplay: "playing" | "paused" | null;
}

// ---- how a reader uses the viewer (docs/viewer.md "How a reader uses the viewer"). Feature "use-recording" ------------

/** Which controls and keys were used and when. Nothing of the patient and no text. */
export interface UseRecording {
  type: "dcmnorm-use-recording";
  version: 1;
  /** The viewer's version. */
  viewer: string | null;
  /** `ms` since the start. Later versions may have other kinds and members. */
  events: ({ ms: number } & (
    | { kind: "key"; command: string }
    | { kind: "control"; control: string }
    | { kind: "tool"; tool: string }
    | { kind: "layout"; layout: string }
    | { kind: "pane"; pane: number }
    | { kind: "scroll"; pane: number; steps: number; lasted: number }
    | { kind: "drag"; pane: number; tool: string; px: number; lasted: number }
    | { kind: "travel"; px: number; outsidePx: number; lasted: number }
    | { kind: "step"; step: number | null }
    | { kind: "away" | "back" }
  ))[];
  summary: {
    ms: number;
    /** Without breaks of more than 30 seconds. */
    activeMs: number;
    keys: Record<string, number>;
    controls: Record<string, number>;
    /** How long each tool was the active pane's. */
    tools: Record<string, number>;
    layouts: Record<string, number>;
    panes: number;
    /** `turns`: how often the direction changed. */
    scroll: { steps: number; turns: number };
    drags: Record<string, number>;
    travelPx: number;
    /** That part of it off the images. */
    outsidePx: number;
    /** The same key or control three times or more in a row. */
    repeats: { of: string; most: number; times: number }[];
    /** By step of a reading protocol. */
    steps: { step: number; ms: number; keys: number; controls: number; scroll: number; travelPx: number }[];
  };
}

/** What an optional part of the contract is called in `FEATURES` (docs/viewer-host-contract.md "Versions"). */
export type Feature =
  | "draft-base" | "kept-fusion" | "shown-values" | "pane-state" | "annotation-links" | "work-events" | "start-screen" | "disc"
  | "save" | "document-titles" | "layout-4x4" | "persistence" | "playback" | "mpr-volumes"
  | "compact-chrome" | "status-slot" | "linked-windows" | "quiet-open" | "touch-input" | "phone-layout" | "tablet-layout"
  | "languages" | "ranged-reads" | "paired-protocols" | "saved-states" | "protocol-files" | "protocol-changes"
  | "own-annotations" | "image-renders" | "labeling" | "model-runs" | "label-reviews" | "segmentations" | "slide-regions" | "parametric-maps" | "page-view" | "slide-levels" | "all-frame-marks" | "colour-marks" | "start-sources" | "time-points" | "series-sets" | "measurement-reports" | "colour-states" | "cad-marks" | "settings-file" | "study-objects" | "findings-documents" | "overlay-rules" | "series-counts" | "frame-reads" | "filled-panes" | "overlay-planes" | "relevant-priors" | "updates" | "pane-control" | "reading-protocols" | "use-recording" | "reading-autoplay";
