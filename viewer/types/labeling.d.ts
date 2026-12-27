// dcmnorm-viewer/labeling: the viewer as a labeler's tool (docs/viewer.md "Labeling").
import type { Code, Feature, MaskPlane, OwnShape, SegmentLabel, SlideRegion, ViewerExtension } from "./contract.js";
import type { MountOptions } from "./index.js";
import type { ModelImage, ModelProgress, RunOptions, RunResult, Send, SentImage } from "./model.js";

export const FEATURES: readonly Feature[];

/** What the labeler is to do. */
export interface LabelingTask {
  id: string;
  version?: string | number;
  title?: string;
  instructions?: string;
  /** What is finished one after the other; default "image". */
  unit?: "image" | "frame" | "series" | "study";
  /** The method, in order. A text alone, or with the labels and questions it is about: it is ticked off when they are done. */
  steps?: (string | { title?: string; text?: string; labels?: string[]; questions?: string[] })[];
  labels?: LabelKind[];
  questions?: LabelQuestion[];
  /** Which images of the study are to be labeled; default all. */
  images?: { modalities?: string[]; filter?(image: ModelImage): boolean };
}
export interface LabelKind {
  id: string;
  name?: string;
  description?: string;
  /** Default "rect". "mask": painted, pixel by pixel; then `min` is 0 or 1 and there is no `max`. */
  shape?: OwnShape | "mask";
  /** What it is, of a mask: as a segment's label has it. */
  type?: Code;
  category?: Code;
  anatomicRegion?: Code;
  laterality?: SegmentLabel["laterality"];
  /** "#rrggbb". */
  color?: string;
  /** Default "1" to "9", in order; null: none. */
  shortcut?: string | null;
  /** How many of it an item needs, 0, and may have, no limit. */
  min?: number;
  max?: number | null;
}
export type AnswerValue = string | number | (string | number)[];
export interface LabelQuestion {
  id: string;
  text: string;
  /** Default "choice". */
  type?: "choice" | "choices" | "text" | "number";
  options?: (string | number | { value: string | number; name?: string })[];
  /** Default true. */
  required?: boolean;
  min?: number | null;
  max?: number | null;
  unit?: string;
  /** Asked only when the answer to an earlier question is this, or one of these. */
  when?: { question: string; is: string | number | (string | number)[] } | null;
}
/** The task with its defaults. */
export interface ReadTask {
  readonly id: string;
  readonly version: string | null;
  readonly title: string;
  readonly instructions: string;
  readonly unit: "image" | "frame" | "series" | "study";
  readonly labels: readonly (Required<Omit<LabelKind, "type" | "category" | "anatomicRegion" | "laterality">> & Pick<LabelKind, "type" | "category" | "anatomicRegion" | "laterality">)[];
  readonly questions: readonly object[];
  readonly steps: readonly object[];
  readonly images: object;
}

/** What the host keeps: plain JSON. */
export interface LabelingResult {
  version: 1;
  task: { id: string; version: string | null };
  study: string;
  unit: "image" | "frame" | "series" | "study";
  progress: LabelingProgress;
  items: LabelingItem[];
}
export interface LabelingProgress {
  total: number;
  done: number;
  skipped: number;
  todo: number;
}
export interface LabelingItem {
  key: string;
  series: string | null;
  sop: string | null;
  frame: number | null;
  status: "todo" | "done" | "skipped";
  labels: Label[];
  answers: Record<string, LabelAnswer>;
  note: string;
  /** A model was asked about it. */
  asked?: boolean;
  /** ISO 8601, UTC. */
  at?: string;
}
export interface Label {
  id: string;
  /** A LabelKind's id. */
  label: string;
  type: OwnShape | "mask";
  sop: string;
  /** From 1. */
  frame: number;
  /** [column, row] in pixels of the image, from the outer corner of its first one. A mask has none. */
  points?: [number, number][];
  /** Of `type: "mask"`: all that is painted of the label on this image. */
  mask?: LabelMask;
  /** The size of the image. */
  columns?: number;
  rows?: number;
  source: "reader" | "model";
  /** "suggested": the reader hasn't said yet. "rejected": the reader refused or deleted what the model said. */
  state: "accepted" | "suggested" | "rejected";
  /** The model's name and version. */
  by?: string;
  confidence?: number;
  note?: string;
  /** The reader moved, or painted on, what the model said. */
  edited?: true;
  at?: string;
}
/** The lengths of the runs by rows, the first of them outside (0 when the first pixel is inside). */
export interface MaskRuns {
  encoding: "rle";
  order: "rows";
  counts: number[];
}
/** At the image's own size; on a slide at that of one of its levels, in tiles. */
export type LabelMask =
  | ({ size: [rows: number, columns: number]; tiles?: undefined } & MaskRuns)
  | { size: [rows: number, columns: number]; tiles: ({ row: number; column: number; rows: number; columns: number } & MaskRuns)[] };
export interface LabelAnswer {
  value: AnswerValue;
  source: "reader" | "model";
  state: "accepted" | "suggested";
  by?: string;
  confidence?: number;
  at?: string;
}

/** Which model suggests labels, and what it is sent; the rest as runModel's. */
export interface LabelingModel
  extends Pick<RunOptions, "maxSize" | "format" | "window" | "batch" | "parallel" | "retries" | "timeout" | "pause" | "allowBurnedIn"> {
  send: Send;
  /** Shown to the reader, and kept with each label. */
  name?: string;
  version?: string;
  /** Beside the task's own, for the model alone. */
  instructions?: string;
  /** How many pictures at most of one item: a series, a study, or an image with several frames. Default 12, evenly spaced. */
  perItem?: number;
  /** "suggest" (default): the reader accepts or rejects each. "accept": they count at once. */
  apply?: "suggest" | "accept";
  /** Ask about everything when the study is opened, without the reader. */
  auto?: boolean;
}

export interface LabelingOptions {
  task: LabelingTask;
  load?(asked: { studyUid: string }): Promise<LabelingResult | null | undefined>;
  /** A moment after each change. A rejection is shown, and tried again. */
  save?(result: LabelingResult): Promise<unknown>;
  submit?(result: LabelingResult): Promise<unknown>;
  model?: LabelingModel | null;
}

/**
 * Labels of one image, its places in pixels of the image. Of an area `box` is [left, top, right, bottom]. A mask is `polygons`, the outlines of its
 * parts, or `mask`, whose `size` may be smaller than the image; not "png", which only a model's answer may have, in base64.
 */
export interface GivenLabels {
  sop: string;
  frame?: number;
  labels?: { label: string; points?: [number, number][]; box?: [number, number, number, number]; polygons?: [number, number][][]; mask?: GivenMask | LabelMask; confidence?: number; note?: string }[];
  answers?: Record<string, AnswerValue | { value: AnswerValue; confidence?: number }>;
}
type PlaneData<P> = P extends { on: unknown } ? Omit<P, "on" | "tile"> : never;
export type GivenMask = { size?: [rows: number, columns: number] } & PlaneData<MaskPlane>;
export interface Applied {
  labels: number;
  answers: number;
  /** What didn't fit the task or the image. */
  refused: number;
}

export interface Labeling {
  readonly task: ReadTask;
  readonly extension: ViewerExtension;
  /** Options of mount(): the simplified viewer with the extension, and `more` over it. */
  options(more?: MountOptions): MountOptions;
  /** null: no study is open, or its labels are being loaded. */
  result(): LabelingResult | null;
  progress(): LabelingProgress | null;
  /**
   * Asks the model about "all" that is to do and wasn't asked about yet, the "current" item, or those with these keys. Of a whole slide
   * a part is asked about, for labels alone: the "view" in the active pane, or a region of its largest level (`sop`: the active pane's).
   */
  suggest(which?: "all" | "current" | "view" | string[] | (Omit<SlideRegion, "sop"> & { sop?: string })): Promise<(Applied & Pick<RunResult, "failed" | "skipped" | "cancelled">) | null>;
  stop(): void;
  /** Suggestions from elsewhere. `accept: true`: they count at once. */
  apply(labels: GivenLabels[], options?: { by?: string; accept?: boolean }): Applied | null;
  /** Shows the item with that key. */
  goTo(key: string): Promise<boolean>;
  on(event: "changed" | "submitted", listener: (result: LabelingResult) => void): () => void;
}

export function labeling(options: LabelingOptions): Labeling;
/** What several labelers did, for a reviewer who changes nothing. */
export interface ReviewingOptions {
  /** The labelers' task. */
  task: LabelingTask;
  load(asked: { studyUid: string }): ReaderResult[] | Promise<ReaderResult[]>;
  /** From which part of what two areas cover together they are one finding: above 0, at most 1. Default 0.5. */
  overlap?: number;
}
export interface ReaderResult {
  /** Shown, and different for each. */
  reader: string;
  result: LabelingResult;
}
export interface Reviewing {
  readonly task: ReadTask;
  readonly extension: ViewerExtension;
  options(more?: MountOptions): MountOptions;
  /** null: no study is open, or its results are being loaded. */
  comparison(): Comparison | null;
  goTo(key: string): Promise<boolean>;
}
export function reviewing(options: ReviewingOptions): Reviewing;

/** Lists of one for each reader are in the order of `readers`. Only items that two readers or more have done are compared. */
export interface Comparison {
  readers: string[];
  items: ComparedItem[];
  /** How many items were compared, and how many of them differ. */
  compared: number;
  differing: number;
}
export interface ComparedItem {
  key: string;
  series: string | null;
  sop: string | null;
  frame: number | null;
  statuses: ("todo" | "done" | "skipped")[];
  /** null: not compared. */
  differs: boolean | null;
  /** Findings: the marks that are of the same thing, of each reader at most one; null where a reader has none. */
  labels: { label: string; agreed: boolean | null; marks: (Label | null)[] }[];
  answers: { question: string; agreed: boolean | null; values: (AnswerValue | null)[] }[];
}
/** The same without a viewer. Throws when the results aren't of the task, or of different studies. */
export function compareResults(task: ReadTask, results: ReaderResult[], options?: { overlap?: number }): Comparison;
/** Checks a task: throws a TypeError that says what is wrong with it. */
export function readTask(task: LabelingTask): ReadTask;
/** What a model is asked for a task, and what is made of its answer: for a run of the host's own, runModel(...). */
export function askFor(task: ReadTask, options?: { instructions?: string }): { kind: "labels"; instructions: string; input: object; schema: object };
export function readLabels(
  answer: unknown,
  images: SentImage[],
  task: ReadTask,
): { sop: string; frame: number; labels: Pick<Label, "label" | "type" | "points" | "mask" | "confidence" | "note">[]; answers: Record<string, { value: AnswerValue; confidence?: number }>; refused: number }[];
export type { ModelProgress };
