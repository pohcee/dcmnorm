// dcmnorm-viewer/prepare: what a study needs, made before anyone opens it, in a page that shows nothing (docs/viewer.md
// "Preparing without a viewer"; contract 5.1 and 12). A module for browsers: it loads dcmnorm-wasm as it is imported.
import type {
  AssetKey,
  AssetSource,
  DemandPriority,
  DicomJson,
  Feature,
  InstanceHeader,
  InstanceState,
  PreparedAsset,
  StudyHandle,
} from "./contract.js";

export type {
  AssetKey, AssetSource, DemandPriority, DicomJson, Feature, InstanceHeader, InstanceState, PreparedAsset, StudyHandle,
};

/** The optional parts this viewer has: the same list as the main entry point's, for a worker with no document. */
export const FEATURES: readonly Feature[];

/** The kinds this build makes. */
export type PreparedKind = "index" | "thumb" | "frames" | "volume";

export interface PreparerOptions {
  /** Decode workers (default: the cores less two, at most 8). 0 is a pause. */
  workers?: number;
  /** What the items that run may take together, by estimate (default 512 MiB). */
  maxMemoryBytes?: number;
  /** A larger volume isn't planned (default 1 GiB). */
  maxVolumeBytes?: number;
}

export interface PrepareItem {
  /** Everything `run` returns, in this order. Take entries out to make only the rest. */
  produces: { key: AssetKey; bytes: number }[];
  /** SOP Instance UIDs whose bytes have to be complete. */
  needs: string[];
  /** The work it saves when the study opens. */
  savesMs: number;
  memoryBytes?: number;
  /** A volume's. */
  size?: { width: number; height: number; depth: number };
  /** What its assets will name, as of the plan. */
  from: AssetSource[];
}

export interface Preparer {
  formats(): Record<PreparedKind, string>;
  /**
   * `listing`: the study's. An index and a volume are planned from a "complete" one only. `volumes`: the series that will be
   * opened in MPR or 3D ("mpr": every one; else their Series Instance UIDs, OpenPlan's `volumes`), whose volume is planned
   * also where it is just their frames in order.
   */
  plan(
    instances: InstanceState[],
    headers: Iterable<InstanceHeader> | Map<string, DicomJson> | Record<string, DicomJson>,
    listing?: "partial" | "complete",
    opts?: { volumes?: "mpr" | Iterable<string> },
  ): PrepareItem[];
  /** Rejects with a ViewerError, with the signal's reason, or with what the handle threw. */
  run(
    item: PrepareItem,
    opts: {
      handle: Pick<StudyHandle, "readable" | "headers" | "snapshot">;
      priority?: DemandPriority;
      signal?: AbortSignal;
    },
  ): Promise<PreparedAsset[]>;
  /** At any time. */
  setLimits(limits: { workers?: number; maxMemoryBytes?: number }): void;
  close(): void;
}

/** Throws DV_LOAD_FAILED when the decoder could not be loaded with the module (`load`). */
export function createPreparer(opts?: PreparerOptions): Preparer;

/**
 * Loads the decoder again. The module's import waits for it; when that fails, `createPreparer` and `canDecode` throw
 * DV_LOAD_FAILED until this has worked. Rejects with the same code.
 */
export function load(): Promise<void>;

/** Whether an object can be shown, from its header; `transferSyntax` is its InstanceState's. */
export function canDecode(
  header: DicomJson,
  transferSyntax?: string,
): true | { code: "DV_CODEC_UNSUPPORTED"; detail: string };

/** The code of a run that no decode worker could be started for. */
export const WORKERS_UNAVAILABLE: "DV_WORKERS_UNAVAILABLE";

// ---- keys and sizes -------------------------------------------------------------------------------------------------

export const FORMATS: Readonly<Record<PreparedKind, string>>;
export const THUMB_VIEWPORT: Readonly<{ width: number; height: number }>;
export const FRAMES_SLAB_BYTES: number;
export const MAX_FRAMES: number;
export const VOLUME_MAX_DIM: number;
export function indexKey(series: string): AssetKey;
export function thumbKey(series: string, sop: string): AssetKey;
export function framesKey(sop: string, first: number, count: number): AssetKey;
export function volumeKey(series: string, targetMaxDim?: number | null): AssetKey;
export function thumbBytes(width: number, height: number, colour: boolean): number;
export function slabsOf(frames: number, frameBytes: number): [first: number, count: number][];
export function slabOf(key: AssetKey): [first: number, count: number];

// ---- reading an asset: each throws DV_ASSET_INVALID for one that is cut short or damaged ----------------------------

type Bytes = ArrayBuffer | Uint8Array;

/** A file's per-frame values, as its index has them (`frameIndex.values`). */
export interface FrameValues {
  slope: ArrayLike<number>;
  intercept: ArrayLike<number>;
  windowCenter: ArrayLike<number>;
  windowWidth: ArrayLike<number>;
  invert: boolean;
}

export type IndexedInstance =
  | {
      kind: "dicom";
      /** Its SOP Instance UID, as `path`. */
      id: string;
      path: string;
      size: number;
      /** The header's attributes by keyword, the host's merged into the file's. */
      metadata: Record<string, unknown>;
      frameIndex: ({ values?: FrameValues | null } & Record<string, unknown>) | null;
      facts: object;
    }
  | { kind: "unreadable"; id: string; path: string; reason: string };

export function decodeIndex(
  meta: object,
  bytes: Bytes,
): {
  series: string;
  instances: IndexedInstance[];
  volumePlan: { sops: string[]; plan: object } | null;
  slide: { layout: object; sopByInputIndex: string[] } | null;
};

export function decodeThumb(
  meta: object,
  bytes: Bytes,
): { mimeType: "image/jpeg"; width: number; height: number; dataBytes: Uint8Array };

/** The [offset, length] of one frame in its slab. `size`: the stored asset's length, checked when given. */
export function frameRange(meta: object, frameIndex: number, size?: number): [offset: number, length: number];

/** One frame, from the bytes of its `frameRange`. A grey one needs `values`. */
export function decodeFrame(
  meta: object,
  frameIndex: number,
  bytes: Bytes,
  opts?: { values?: FrameValues | null },
): {
  frameIndex: number;
  route: "prepared" | "legacy";
  width: number;
  height: number;
  sampleFormat: "uint16" | "int16" | "rgba8";
  dataBytes: Uint8Array;
  storedMin?: number;
  storedMax?: number;
  /** What is wrong with the frame, which was decoded nevertheless: "image_data_missing", "completeness_unknown",
   * "color_order_uncertain", "bit_depth_uncertain" or "end_marker_missing". */
  warning?: string;
  texture: object;
};

export function decodeVolume(meta: object, bytes: Bytes): { texture: object; dataBytes: Uint8Array };
