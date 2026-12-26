// dcmnorm-viewer/model: many images of the open study to a model of the host's, and its answers back (docs/viewer.md "Asking a
// model"). It knows no model: `send` is the host's.
import type { ExtensionSession, Feature, ImagePicture, RenderOptions, SlideRegion, StudyImage } from "./contract.js";

export type { StudyImage } from "./contract.js";
export const FEATURES: readonly Feature[];

/** An image, one frame of it, or of a slide the part to send: without a `region` a slide is skipped. */
export type ModelImage = StudyImage & { /** From 1. */ frame?: number } & Partial<Omit<SlideRegion, "sop">>;

/** What `send` gets. No UID, name or date of the study is in it. */
export interface ModelRequest {
  version: 1;
  id: string;
  /** What it is about: "labels" for labeling; a name of the host's for anything else. */
  kind: string;
  instructions: string;
  /** Data beside the instructions, as the caller gave it. */
  input: unknown;
  /** The form of the answer, a JSON Schema, as the caller gave it. */
  output: unknown;
  images: ModelRequestImage[];
}
export interface ModelRequestImage {
  /** "image-1", "image-2", ...: the answer names its images by it. */
  id: string;
  mime: string;
  blob: Blob;
  width: number;
  height: number;
  modality?: string;
  /** Of a part of a slide, when the pixel spacing is known: the width of a pixel of the picture. */
  micronsPerPixel?: number;
  /** Of an image with several frames. */
  frame?: number;
  frames?: number;
}

/** An image of a request with the picture that was sent of it. */
export interface SentImage {
  id: string;
  image: ModelImage;
  width: number;
  height: number;
  columns: number;
  rows: number;
  /** Of a slide: the part that was sent, as ImagePicture's. */
  region?: [number, number, number, number];
}

/** An error with `retry: false` isn't tried again. */
export type Send = (request: ModelRequest, options: { signal: AbortSignal }) => unknown;

/** "burned-in": its header says that text is in the pixels. "replaced": the image was replaced while the model was asked. */
export type SkipReason = "burned-in" | "slide" | "not-here" | "replaced";
export const SKIPPED: readonly SkipReason[];

export interface ModelProgress {
  total: number;
  done: number;
  failed: number;
  skipped: number;
}

export interface RunOptions<T = unknown> extends Omit<RenderOptions, "signal"> {
  /** An extension's `ctx.session`. Without it, `images` and `render`. */
  session?: Pick<ExtensionSession, "images">;
  /** Which images; or lists of them, each list one request. Left out: every frame of the study. */
  images?: ModelImage[] | ModelImage[][];
  render?(image: { sop: string; frame?: number } | SlideRegion, options?: RenderOptions): Promise<ImagePicture | null>;
  send: Send;
  kind?: string;
  instructions?: string;
  input?: unknown;
  schema?: unknown;
  /** Makes of an answer what is wanted; what it throws makes the request a failed one. Default: readJson. */
  read?(answer: unknown, request: ModelRequest): T | Promise<T>;
  /** Each answer as it comes. */
  onResult?(result: { request: ModelRequest; images: SentImage[]; value: T }): void | Promise<void>;
  onProgress?(progress: ModelProgress): void;
  /** Images in a request, 1. */
  batch?: number;
  /** Requests at a time, 2. */
  parallel?: number;
  /** How often a request that failed is sent again, 2. */
  retries?: number;
  /** ms, 120000. */
  timeout?: number;
  /** ms before the first retry, 1000; twice as long before each next one. */
  pause?: number;
  /** Also send images whose header says that text is burned into them. */
  allowBurnedIn?: boolean;
  /**
   * The answer says for each picture what is of it. When one image of a request is replaced meanwhile, the answer still counts for the
   * others. Default false: it is of all of them together and isn't used, and all of them are `skipped`.
   */
  partial?: boolean;
  signal?: AbortSignal;
}

export interface RunResult<T = unknown> {
  results: { id: string; images: SentImage[]; value: T }[];
  failed: { images: ModelImage[]; error: Error }[];
  skipped: { image: ModelImage; reason: SkipReason }[];
  cancelled: boolean;
}

/** Never rejects for what a model or the network does: see `failed`. */
export function runModel<T = unknown>(options: RunOptions<T>): Promise<RunResult<T>>;

/** A `send` that posts the request as JSON, each image with `data` (base64) in place of `blob`, and reads JSON. */
export function httpModel(options: {
  url: string;
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}): Send;

/** One entry for each frame. */
export function framesOf(images: StudyImage[]): ModelImage[];
/** The object in an answer: itself, or parsed from text, also from a Markdown code block. */
export function readJson(answer: unknown): unknown;
