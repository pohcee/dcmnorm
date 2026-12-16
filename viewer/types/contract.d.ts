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
  /** No decode worker could be started: not the item's fault, may be retried. */
  | "DV_WORKERS_UNAVAILABLE"
  /** The files are not what their headers said when the item was planned: plan again. */
  | "DV_PLAN_MISMATCH"
  /** A prepared asset is cut short or damaged: drop it. */
  | "DV_ASSET_INVALID";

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

/** The host's studies (`mount`'s `storage`). `contract` is the version it was written for, "1.0". */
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
  expected?: { instances?: number; bytes?: number };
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
  /** Fingerprint of the file. */
  content?: string;
  /** Fingerprint of the header as given. */
  headerContent?: string;
  error?: { code: string; message: string; retrying: boolean };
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

/** Bytes [at, at + length) of the DICOM file are at `offset` in the file of `handle`. In order, without holes. */
export interface FilePart {
  at: number;
  handle: FileSystemFileHandle;
  offset: number;
  length: number;
}

// ---- 4. Demand ------------------------------------------------------------------------------------------------------

export type DemandPriority = "interactive" | "visible" | "thumbnail" | "next" | "background";

/** What is wanted: an instance, some frames of it, or the rest of a series. The list is in order of need. */
export interface DemandItem {
  sop?: string;
  series?: string;
  frames?: [first: number, count: number];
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

/** Not used yet: `mount` has no `station` option. */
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

// ---- 9. Stores and extensions ---------------------------------------------------------------------------------------

/**
 * Not used yet: `mount` has no `stores` option. Today's stores are `plugins` (index.d.ts), whose methods and answers
 * are others.
 */
export interface ViewerStores {
  protocols?: {
    list(): Promise<Protocol[]>;
    create(protocol: Protocol): Promise<Protocol>;
    update(id: string, protocol: Protocol, version: number): Promise<Protocol>;
    remove(id: string): Promise<void>;
    reorder(scope: ProtocolScope, ids: string[]): Promise<void>;
  };
  registrations?: {
    list(studyUids: string[]): Promise<object[]>;
    put(registration: object): Promise<object>;
    remove(id: string): Promise<void>;
    storeToStudy?(id: string): Promise<void>;
  };
  /** The reader's own settings. Never patient data. */
  preferences?: { load(): Promise<object>; save(partial: object): Promise<void> };
  identity?: { current(): Identity | null };
}

/** Not used yet: `mount` has no `extensions` option. What `session` will give an extension isn't described here. */
export interface ViewerExtension {
  id: string;
  /** `signal`: the session ends. */
  activate(ctx: { session: object; signal: AbortSignal }): void;
}

export interface Identity {
  name: string;
  id?: string;
}

// ---- hanging protocols (docs/viewer.md "What to fetch first, without a viewer") -------------------------------------

export type ProtocolScope = "builtin" | "org" | "personal";
/** Rows x columns. */
export type ProtocolLayout = "1x1" | "1x2" | "1x3" | "2x2" | "1x4" | "2x4" | "3x3";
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
  match?: { modalities?: string[]; bodyParts?: string[]; descriptions?: string[] };
  screens?: { layout: ProtocolLayout }[];
  panes: ProtocolPane[];
}

export interface ProtocolPane {
  study: "current" | "prior";
  rank?: number;
  /** Another pane's index. */
  sameAsPane?: number;
  /** A screen's index. */
  screen?: number;
  modality?: string;
  bodyPart?: string;
  laterality?: string;
  viewPosition?: string;
  descriptions?: string[];
  plane?: Plane;
  view?: Plane | "3d";
  preset?: string;
  camera?: "anterior" | "posterior" | "left" | "right" | "superior" | "inferior";
  active?: boolean;
  fuse?: { modality: string };
  display?: {
    orient?: string | string[];
    align?: string | string[];
    size?: string;
  };
}

// ---- 10. Saving -----------------------------------------------------------------------------------------------------

export type StoredObjectKind = "gsps" | "kos" | "reg" | "sr" | "sc" | "pdf";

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
  /** Safe on this computer, not at the server yet. Not used yet: name those in `stored`. */
  queued?: string[];
}

/** Where what the reader makes goes (docs/viewer.md "Sinks"). A kind that isn't in `capabilities` hides its UI. */
export interface StudySink {
  kind: string;
  capabilities: ReadonlySet<StoredObjectKind | "draft">;
  /** Never rejects. */
  store(
    objects: StoredObject[],
    opts?: { supersedes?: string[]; signal?: AbortSignal; sameSave?: boolean },
  ): Promise<StoreResult>;
  /** `null` removes it. */
  saveDraft?(studyUid: string, draft: unknown | null): Promise<void>;
  loadDraft?(studyUid: string): Promise<unknown | null>;
  /** Not used yet. */
  onStatus?(
    listener: (status: { sopInstanceUid: string; state: "stored" | "failed"; error?: string }) => void,
  ): () => void;
}
