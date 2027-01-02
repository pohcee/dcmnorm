// Types of the package entry point (dcmnorm.js): the native addon's API (index.d.ts), the
// generated DICOM constants (dicom-constants.d.ts) and the typed dataset API of #6.

export * from "./index";
export * from "./dicom-constants";

import type { VR, TransferSyntaxInfo } from "./dicom-constants";
import type { FrameIndex, IndexFramesOptions } from "./index";

/** A path, a Buffer/Uint8Array, or a readable stream / async iterable of chunks (collected first). */
export type DicomSource = string | URL | Uint8Array | AsyncIterable<Uint8Array | string>;

export type DicomErrorKind =
  | "InvalidDicom"
  | "UnsupportedTransferSyntax"
  | "Decode"
  | "Encode"
  | "Render"
  | "Dimse"
  | "Io"
  | "InvalidArgument"
  | "Internal"
  | "Other";

/** Every dataset API failure; `code` is `ERR_DCMNORM_<KIND>`. */
export declare class DcmnormError extends Error {
  readonly kind: DicomErrorKind;
  readonly code: string;
  readonly sourceTransferSyntaxUid: string | null;
  readonly targetTransferSyntaxUid: string | null;
  readonly frameIndex: number | null;
}
export declare class InvalidDicomError extends DcmnormError {}
export declare class UnsupportedTransferSyntaxError extends DcmnormError {}
export declare class DecodeError extends DcmnormError {}
export declare class EncodeError extends DcmnormError {}
export declare class RenderError extends DcmnormError {}
export declare class DimseError extends DcmnormError {}

/** A value left in its source: absolute byte offset and length (-1: undefined). */
export interface BulkDataRef {
  readonly tag: number;
  readonly vr: VR;
  readonly offset: number;
  readonly length: number;
}

export type DicomElement =
  | { readonly tag: number; readonly vr: VR; readonly type: "empty"; readonly value: null }
  | { readonly tag: number; readonly vr: VR; readonly type: "strings"; readonly value: readonly string[] }
  | { readonly tag: number; readonly vr: VR; readonly type: "ints" | "doubles" | "tags"; readonly value: readonly number[] }
  | { readonly tag: number; readonly vr: VR; readonly type: "bytes"; readonly value: Buffer }
  | { readonly tag: number; readonly vr: VR; readonly type: "bulkData"; readonly value: BulkDataRef }
  | { readonly tag: number; readonly vr: VR; readonly type: "fragments"; readonly value: { offsetTable: number[]; fragments: Buffer[] } }
  | { readonly tag: number; readonly vr: "SQ"; readonly type: "sequence"; readonly value: readonly DicomDataset[] };

export interface PersonNameGroup {
  readonly familyName: string;
  readonly givenName: string;
  readonly middleName: string;
  readonly namePrefix: string;
  readonly nameSuffix: string;
}

export declare class PersonName {
  constructor(value: string);
  readonly value: string;
  readonly alphabetic: PersonNameGroup;
  readonly ideographic: PersonNameGroup;
  readonly phonetic: PersonNameGroup;
  readonly familyName: string;
  readonly givenName: string;
}

/** A read-only data set as plain JS values. */
export declare class DicomDataset implements Iterable<DicomElement> {
  static empty(): DicomDataset;
  readonly size: number;
  readonly transferSyntaxUid: string | null;
  readonly transferSyntax: TransferSyntaxInfo | null;
  /**
   * Where the top-level PixelData element (its tag) starts in the source the data set was read
   * from, when PixelData was left there; null when the source can't be spliced (deflated, no
   * File Meta Information, no PixelData, or PixelData loaded). See writeHeader.
   */
  readonly pixelDataElementOffset: number | null;
  readonly fileMeta: DicomDataset;
  readonly numberOfFrames: number;
  /** FrameTime (ms), or null. */
  readonly frameTimeMillis: number | null;
  readonly frameTimeVector: number[] | null;
  /** Vertical / horizontal pixel size. */
  readonly pixelAspectRatio: number;
  [Symbol.iterator](): Iterator<DicomElement>;
  tags(): number[];
  has(tag: number): boolean;
  get(tag: number): DicomElement | undefined;
  vr(tag: number): VR | null;
  getString(tag: number, defaultValue?: string | null, index?: number): string | null;
  getStrings(tag: number): string[] | null;
  getNumber(tag: number, defaultValue?: number | null, index?: number): number | null;
  getInt(tag: number, defaultValue?: number | null, index?: number): number | null;
  getFloat(tag: number, defaultValue?: number | null, index?: number): number | null;
  getNumbers(tag: number): number[] | null;
  getInts(tag: number): number[] | null;
  getFloats(tag: number): number[] | null;
  getBytes(tag: number): Buffer | null;
  getBulkDataRef(tag: number): BulkDataRef | null;
  getSequence(tag: number): DicomDataset[] | null;
  getNestedDataset(tag: number, index?: number): DicomDataset | null;
  getPersonName(tag: number, index?: number): PersonName | null;
  toBuilder(): DicomDatasetBuilder;
}

export declare class DicomDatasetBuilder {
  set(tag: number, vr: VR, ...values: Array<string | number>): this;
  set(tag: number, values: Array<string | number>): this;
  /** Cuts the fraction off each value (1.9 is written as 1); `setDouble` and `set` refuse one. */
  setInt(tag: number, vr: VR, ...values: number[]): this;
  setDouble(tag: number, vr: VR, ...values: number[]): this;
  setTags(tag: number, ...tags: number[]): this;
  setBytes(tag: number, vr: VR, bytes: Uint8Array): this;
  setNull(tag: number, vr: VR): this;
  setSequence(tag: number, items: DicomDataset[]): this;
  addSequenceItem(tag: number, item: DicomDataset): this;
  editSequenceItem(tag: number, index: number, edit: (item: DicomDatasetBuilder) => void): this;
  removeSequenceItem(tag: number, index: number): this;
  remove(tag: number): this;
  removePrivateTags(): this;
  build(): DicomDataset;
}

export interface ReadOptions {
  /** Stop at the PixelData header (PixelData is then a BulkDataRef). */
  untilPixelData?: boolean;
  /** Read bulk values instead of leaving them in the source as references. */
  loadBulkData?: boolean;
}

export interface DicomJsonOptions {
  includeTags?: number[];
  excludeTags?: number[];
  bulkData?: "uri" | "inline";
  bulkDataUriBase?: string;
  bulkDataUriBuilder?: (ref: BulkDataRef) => string;
  includeFileMeta?: boolean;
  keywordAndVM?: boolean;
}

export interface WriteDatasetOptions {
  /** Transcode to this transfer syntax UID. */
  transferSyntax?: string;
  /** Where the data set's bulk data references are read from, instead of its own source. */
  bulkDataSource?: string | Uint8Array;
}

export interface WriteHeaderOptions {
  /** Start with the 128-byte zero preamble (default true); false: start at "DICM". */
  zeroPreamble?: boolean;
  /** Where bulk data references before PixelData are read from, instead of its own source. */
  bulkDataSource?: string | Uint8Array;
}

export interface RenderParams {
  windowCenter?: number;
  windowWidth?: number;
  voiLut?: boolean;
  modalityLut?: boolean;
  iccProfile?: boolean;
  outputWidth?: number;
  outputHeight?: number;
  showOverlays?: boolean;
  overlayIndex?: number;
  overlayColor?: string;
  /** Render only this rectangle of the frame (source pixels), before outputWidth/outputHeight. */
  region?: { x: number; y: number; width: number; height: number };
}

export interface RenderedPixels {
  width: number;
  height: number;
  /** 1 (gray) or 3 (RGB interleaved). */
  channels: number;
  /** width * height * channels bytes, rows top to bottom. */
  pixels: Buffer;
  overlays: Array<{ index: number; group: number; rows: number; columns: number; overlayType?: string; label?: string }>;
  selectedOverlayIndex?: number;
  /** As `FrameDecoder.warning`: what was wrong with the frame, which was decoded nevertheless. Absent if nothing was. */
  warning?: "end_marker_missing" | "bit_depth_uncertain" | "color_order_uncertain" | "completeness_unknown" | "image_data_missing";
}

/** A frame whose stored bytes have something wrong with them. */
export interface FrameWarning {
  /** From 0. */
  frameIndex: number;
  /** As `FrameDecoder.warning`. */
  warning: "end_marker_missing" | "bit_depth_uncertain" | "color_order_uncertain" | "completeness_unknown" | "image_data_missing";
}

export declare function read(source: DicomSource, options?: ReadOptions): Promise<DicomDataset>;
export declare function toDicomJson(source: DicomSource | DicomDataset, options?: DicomJsonOptions): Promise<string>;
export declare function write(dataset: DicomDataset, outputPath: string, options?: WriteDatasetOptions): Promise<void>;
export declare function write(dataset: DicomDataset, outputPath: null, options?: WriteDatasetOptions): Promise<Buffer>;
export declare function toBuffer(dataset: DicomDataset, options?: WriteDatasetOptions): Promise<Buffer>;
/**
 * Preamble + DICM + File Meta Information + every element before PixelData. Contract:
 * `writeHeader(dataset)` followed by `source[dataset.pixelDataElementOffset..]` is a valid file:
 * the edited header with the source's PixelData (and anything after it) unchanged.
 */
export declare function writeHeader(dataset: DicomDataset, options?: WriteHeaderOptions): Promise<Buffer>;
export declare function renderPixels(source: DicomSource, frameIndex?: number, params?: RenderParams): Promise<RenderedPixels>;
export declare function transcodeTo(source: DicomSource, transferSyntaxUid: string, outputPath: string): Promise<void>;
export declare function transcodeTo(source: DicomSource, transferSyntaxUid: string, outputPath?: null): Promise<Buffer>;
/**
 * The frames that have a warning, in order. Ask this of the source of a transcode: its frames look whole. A JPEG 2000
 * frame that isn't listed has everything. Of JPEG and JPEG-LS frames only the bit depth is checked, and others
 * aren't. A frame is decoded only if its codestream is deeper than BitsStored.
 */
export declare function frameWarnings(source: DicomSource): Promise<FrameWarning[]>;
export declare function sopClassName(uid: string): string | null;

/**
 * Thrown by the frame APIs (indexFrames, decodeFrame, FrameDecoder, frameDecoderSupport,
 * singleFrameObject): a plain `Error` with one of these codes, as the wasm package throws them.
 */
export type FrameErrorCode =
  | "DV_FRAMES_IMPOSSIBLE"
  | "DV_FRAMES_IO"
  | "DV_FRAMES_INVALID"
  | "DV_FRAME_ARGUMENT"
  | `unsupported:${string}`
  | "bad_span"
  | "output_size"
  | "codec";

/**
 * Where every frame of a Part 10 source is, from its header and bounded windowed reads of the
 * fragment item headers: a path is never read past them. A stream is collected first.
 */
export declare function indexFrames(source: DicomSource, options?: IndexFramesOptions): Promise<FrameIndex>;

export interface DecodedFrame {
  width: number;
  height: number;
  /** uint16 / int16: little-endian stored grey samples; rgba8: R, G, B, 255 per pixel. */
  sampleFormat: "uint16" | "int16" | "rgba8";
  /** width * height * (2 | 4) bytes. */
  data: Buffer;
  /** As `FrameDecoder.warning`: what was wrong with the frame, which was decoded nevertheless; null if nothing. */
  warning: "end_marker_missing" | "bit_depth_uncertain" | "color_order_uncertain" | "completeness_unknown" | "image_data_missing" | null;
}

/**
 * Frame `frame` (0-based, default 0) decoded to stored samples or RGBA8, reading only that
 * frame's span of a file. `options.index` reuses an `indexFrames` result for the same source.
 * A layout the decoder doesn't handle throws code `unsupported:<reason>`: render it instead.
 */
export declare function decodeFrame(source: DicomSource, frame?: number, options?: { index?: FrameIndex }): Promise<DecodedFrame>;

// ---------------------------------------------------------------------------------------------
// Whole slide images: describeWsiLayout (the addon's; typed here). The same JSON as the wasm
// package's describeWsiLayout and `dcmnorm --wsi-layout` (docs/cli.md has the rules).
// ---------------------------------------------------------------------------------------------

/** One pyramid level of a slide. Optional keys are left out when the file has no value. */
export interface WsiLayoutLevel {
  index: number;
  /** Position of this instance in `filePaths`. */
  inputIndex: number;
  totalColumns: number;
  totalRows: number;
  tileColumns: number;
  tileRows: number;
  numberOfFrames: number;
  dimensionOrganization: "TILED_FULL" | "TILED_SPARSE";
  focalPlanes: number;
  opticalPaths: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  transferSyntaxUid: string;
  imageType: string[];
  sopInstanceUid?: string;
  seriesInstanceUid?: string;
  /** Row and column spacing in mm. */
  pixelSpacingMm?: [number, number];
  /** Base totalColumns / this level's. */
  downsample: number;
}

/**
 * TILED_FULL: every grid cell has a tile; the frame of cell (column, row) is
 * `((opticalPath * focalPlanes + focalPlane) * tilesDown + row) * tilesAcross + column`.
 */
export interface WsiFullTiles {
  kind: "full";
  tilesAcross: number;
  tilesDown: number;
  frameOrder: string;
}

/** One TILED_SPARSE frame: its top-left in the level's pixels (0-based, not always on the grid). */
export interface WsiSparseFrame {
  frame: number;
  columnPx: number;
  rowPx: number;
  focalPlane: number;
  opticalPath: number;
}

/** TILED_SPARSE: every frame, in frame order. A position no frame covers has no tile. */
export interface WsiSparseTiles {
  kind: "sparse";
  frames: WsiSparseFrame[];
}

export interface WsiLevelLayout {
  level: WsiLayoutLevel;
  tiles: WsiFullTiles | WsiSparseTiles;
}

/** A LABEL or OVERVIEW image of the slide (a vendor slide file's layout also has THUMBNAIL). */
export interface WsiExtraImage {
  kind: "LABEL" | "OVERVIEW" | "THUMBNAIL";
  inputIndex: number;
  sopInstanceUid: string;
  columns: number;
  rows: number;
}

/** A level candidate left out of the layout, and why. */
export interface WsiSkippedInstance {
  inputIndex: number;
  sopInstanceUid: string;
  reason: string;
}

export interface WsiOpticalPath {
  identifier: string;
  description?: string;
  objectiveLensPower?: number;
  hasIccProfile: boolean;
}

export interface WsiSlideLayout {
  /** Base (largest) first. */
  levels: WsiLevelLayout[];
  extras: WsiExtraImage[];
  skipped: WsiSkippedInstance[];
  opticalPaths: WsiOpticalPath[];
  /** The optical paths that `levels` don't have, because they are in instances of their own (one file per channel). */
  channels?: WsiChannel[];
}

/** Optical paths in instances of their own: a pyramid over the same total pixel matrix as the slide's. */
export interface WsiChannel {
  /** Base (largest) first. A level that the slide has can be missing. */
  levels: WsiLevelLayout[];
  /** What the `opticalPath` of these levels counts, from 0. */
  opticalPaths: WsiOpticalPath[];
}

/**
 * The tile layout of a whole slide image from its files (any of its instances, in any order;
 * only headers are read): each level with its tile grid (TILED_FULL) or every frame's position
 * (TILED_SPARSE), the LABEL/OVERVIEW extras, the level candidates left out and the optical paths.
 */
export declare function describeWsiLayout(filePaths: string[]): Promise<WsiSlideLayout>;

// ---------------------------------------------------------------------------------------------
// Vendor whole slide files: describeSlideFile, isSlideFile, convertSlideFile
// ---------------------------------------------------------------------------------------------

/** What a vendor slide file says about the scan. */
export interface SlideVendorInfo {
  /** "aperio-svs" | "tiff" | "ome-tiff" | "philips-tiff" | "leica-scn" | "ventana-bif" | "hamamatsu-ndpi" */
  format: string;
  vendor?: string;
  scanner?: string;
  scannerSerial?: string;
  software?: string;
  /** Micrometres per pixel at the base level. */
  mppX?: number;
  mppY?: number;
  objectivePower?: number;
  /** DICOM DT (YYYYMMDDHHMMSS). */
  acquisitionDateTime?: string;
  properties: Record<string, string>;
}

/**
 * A slide file's layout: describeWsiLayout's shape plus `vendor`. A level's `inputIndex` is its
 * index in `levels`, an extra's its index in `extras`.
 */
export interface SlideLayout extends WsiSlideLayout {
  vendor: SlideVendorInfo;
}

/** The layout of a vendor slide file (reads its directories only). */
export declare function describeSlideFile(path: string): Promise<SlideLayout>;

/** The slide format id from a file's first bytes and name, or null. */
export declare function isSlideFile(head: Buffer, name: string): string | null;

export interface ConvertedSlideFile {
  path: string;
  sopInstanceUid: string;
  /** "VOLUME" | "LABEL" | "OVERVIEW" | "THUMBNAIL" */
  kind: string;
  levelIndex: number | null;
  extraIndex: number | null;
  transferSyntaxUid: string;
  numberOfFrames: number;
  bytesWritten: number;
}

/**
 * Converts a vendor slide file to DICOM VL Whole Slide Microscopy Image files in `outputDir`
 * (one per level, then label / overview / thumbnail), copying JPEG and JPEG 2000 tiles as they
 * are. `attrs`: DICOM attributes for every instance (keyword, tag or path to value), an object
 * or JSON text; UIDs not given are generated.
 */
export declare function convertSlideFile(
  path: string,
  outputDir: string,
  attrs?: Record<string, string | number | boolean | null | Array<string | number>> | string | null,
  options?: { rawEncoding?: "native" | "jpeg2000" | "htj2k"; includeExtras?: boolean },
): Promise<{ format: string; instances: ConvertedSlideFile[] }>;

// ---------------------------------------------------------------------------------------------
// Edits of a DICOM whole slide image: editWsi
// ---------------------------------------------------------------------------------------------

/** A region of a slide in pixels of its base level (the largest). */
export interface WsiRegionToRedact {
  /** Left edge; a negative value counts from the right end. */
  x: number;
  /** Top edge; a negative value counts from the bottom. */
  y: number;
  /** Pixels, or a percentage of the base level such as "25%". */
  width: number | string;
  height: number | string;
}

export interface EditWsiOptions {
  /** Painted over on every magnification level that shows them. */
  redact?: WsiRegionToRedact[];
  /** "#RRGGBB", "R,G,B" or [R, G, B] (default black). */
  redactColor?: string | [number, number, number];
  /** Images to leave out, by the third value of their Image Type. */
  drop?: Array<"LABEL" | "OVERVIEW" | "THUMBNAIL">;
  /**
   * Attributes to set in every file: keyword, tag or path into sequences
   * ("SpecimenDescriptionSequence.SpecimenIdentifier" for every item, "Seq[0].Keyword" for one) to
   * value. "" empties the attribute, a sequence too.
   */
  set?: Record<string, string | number | boolean | null | Array<string | number>>;
  /** Attributes to remove from every file: keywords, tags or paths. */
  remove?: string[];
  /** Remove all private attributes at the top level. */
  removePrivateTags?: boolean;
}

export interface EditedWsiFile {
  /** The file read, and the one written: null when it was left out, or for files in memory. */
  input: string | null;
  output: string | null;
  inputIndex: number;
  /** "OTHER": not a VL Whole Slide Microscopy Image. */
  kind: "LEVEL" | "THUMBNAIL" | "LABEL" | "OVERVIEW" | "OTHER";
  dropped: boolean;
  tiles: number;
  /** Tiles that a region touches. */
  tilesRedacted: number;
  /** All tiles were encoded again, not only those that a region touches. */
  allTilesEncoded: boolean;
  /** Specimen Label in Image: "YES" when the image says that it shows the label of the slide. */
  specimenLabelInImage: string | null;
  /** What did not go as asked but is no error. */
  notes: string[];
}

/**
 * Writes the DICOM files of one slide (its levels, label, overview, thumbnail) to `outputDir`,
 * under the same names, with the changes of `options`; `dcmnorm wsi edit`. A region is painted on
 * every magnification level that shows it, and only the tiles it touches are encoded again. With
 * regions, give all the levels. The inputs are never changed, and on an error nothing is written.
 */
export declare function editWsi(
  filePaths: string[],
  outputDir: string,
  options?: EditWsiOptions,
): Promise<{ files: EditedWsiFile[] }>;

// ---------------------------------------------------------------------------------------------
// Video: videoFrameCountNote, videoConversionNote (the addon's; typed here)
// ---------------------------------------------------------------------------------------------

/**
 * What to know before relying on the frames of a video file: that NumberOfFrames is not the number
 * of frames the video stream holds (the number that counts when the video is converted or
 * rendered), that per-frame attributes describe another number, that only one view of a stereo
 * video is read or each frame holds both, or that the video is incomplete. Resolves to the text, or
 * `null` if there is nothing to say, the file is no video, or its video stream can't be read. An
 * unreadable file rejects.
 *
 * The frames are counted without decoding them.
 */
export declare function videoFrameCountNote(filePath: string): Promise<string | null>;

/**
 * What converting a file to `transferSyntaxUid` changes for good: H.264 (`.102`, `.104`) makes
 * colour of grey video, with the file's window fixed in or, if it shows next to nothing, ignored,
 * and an odd Rows or Columns grows by one. Also says if the SOP Class allows grey only, so that
 * strict readers may refuse the result.
 * Resolves to the text, or `null` if there is nothing of the kind to say; whether the conversion
 * works is told by doing it. An unreadable file rejects.
 *
 * Only grey video with a window has to be decoded for this.
 */
export declare function videoConversionNote(filePath: string, transferSyntaxUid: string): Promise<string | null>;
