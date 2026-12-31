// dcmnorm-viewer/testing: the conformance kit (docs/viewer.md "Testing a host's storage"). For tests, in a page.
import type { mount } from "./index.js";
import type { AssetKey, DemandItem, DicomJson, DicomJsonElement, InstanceState, PreparedAsset, StudySnapshot, StudyStorage, StudySummary } from "./contract.js";

/** An object of a study, as a storage gets it. */
export interface TestObject {
  study: string;
  series: string;
  sop: string;
  sopClass: string;
  transferSyntax: string;
  frames: number;
  /** Of `bytes`. */
  size: number;
  /** As a host gives it: DICOM JSON without Pixel Data. */
  header: DicomJson;
  /** The Part 10 file. */
  bytes: Uint8Array;
}

// ---- the suite ------------------------------------------------------------------------------------------------------

/** How the suite gets objects into the storage under test. A method may return a promise, which is awaited. */
export interface ConformanceHost {
  storage: StudyStorage;
  /**
   * The objects are known, with their headers and no bytes. Called again for a study: these are added. After
   * `clear` the person may see the study, also where it was taken back before.
   */
  list(
    studyUid: string,
    objects: TestObject[],
    more: { summary: StudySummary; listing: "complete" | "partial" },
  ): unknown;
  /** The object's first `available` bytes are there; left out, all of it is. */
  arrive(object: TestObject, available?: number): unknown;
  /**
   * The study is taken back: every open handle is told `revoked`, and `open` refuses the study
   * (DV_ACCESS_DENIED, or DV_STUDY_NOT_FOUND where it is deleted).
   */
  revoke(studyUid: string, reason: "access"): unknown;
  /**
   * The study is gone, with every file that was ever its own, and its assets. Rejects while one of them is open: by that the
   * suite finds a file that is never closed. Also called before a case, for what an earlier run left.
   */
  clear(studyUid: string): unknown;

  // What may happen to a study later. Without one of these its case is skipped, and the result says what wasn't checked.

  /**
   * Another file came for the same SOP Instance UID: `object` has its bytes, its header is the same. The old file isn't given
   * any more; `arrive(object)` follows, and may have nothing left to do.
   */
  replace?(object: TestObject): unknown;
  /** Attributes were corrected: `objects` have the new headers (and the bytes they had). */
  correct?(studyUid: string, objects: TestObject[], more: { summary: StudySummary }): unknown;
  /** The object can't be fetched. `arrive(object)` follows: a later attempt succeeded. */
  fail?(object: TestObject, error: NonNullable<InstanceState["error"]>): unknown;
  /** The bytes from `available` on (or more) were no good and are gone. `arrive(object)` follows. */
  withdraw?(object: TestObject, available: number): unknown;
  /** The object is no longer part of the study. */
  remove?(object: TestObject): unknown;
  /** The patient's other studies: what `storage.related(studyUid)` has to name. They are listed before. */
  relate?(studyUid: string, summaries: StudySummary[]): unknown;
  /** These are in the study's prepared store, as the host's own preparing would put them, whatever they are made of. */
  prepare?(studyUid: string, assets: PreparedAsset[]): unknown;
}

/** A case's number in the contract (section 11), or its name. */
export type CaseId = number | string;

export interface ConformanceResult {
  id: CaseId;
  title: string;
  /** `null`: the case was skipped, and nothing is known of what it checks. */
  ok: boolean | null;
  /** What wasn't so. */
  error?: string;
  /** With `error`: the sentence of the contract that it breaks, after the number of its section. */
  contract?: string;
  /** Why the case was skipped, and what wasn't checked. */
  skipped?: string;
  /** Of a case that passed, to be read: what took long, what couldn't be checked, a change that no event told of. */
  note?: string;
}

export interface ConformanceCase {
  readonly id: CaseId;
  readonly title: string;
  /** Without one of these it is skipped: optional methods of `ConformanceHost`, and "mount". */
  readonly needs: readonly string[];
  /** What nobody has looked at when it is skipped. */
  readonly unchecked: string;
}

export const CASES: readonly ConformanceCase[];

/**
 * Runs the cases one after the other, in `element`, which is empty and has a height. A failed case doesn't reject. Without
 * `mount` and `element` the cases that look at the viewer are skipped.
 */
export function runConformance(options: {
  mount?: typeof mount;
  element?: Element;
  host: ConformanceHost;
  /** The `id`s to run; an unknown one is a TypeError. Default: all. */
  only?: CaseId[] | null;
  /** Milliseconds for what the contract sets no limit for. Default 20000. */
  timeout?: number;
}): Promise<ConformanceResult[]>;

/** The results as text, for a log: each case, what failed, what wasn't checked. */
export function conformanceReport(results: ConformanceResult[]): string;

/** A host over the fake storage, with every optional method. */
export function fakeHost(options?: { disk?: TestDisk }): Required<ConformanceHost> & { storage: FakeStorage };

// ---- a storage to play the host with --------------------------------------------------------------------------------

/** Where a fake storage has its files. */
export interface TestDisk {
  write(name: string, bytes: Uint8Array): Promise<FileSystemFileHandle>;
  /** Rejects while the file is open. */
  remove(name: string): Promise<void>;
  clear(): Promise<void>;
  /** `null`: can't be known. */
  openHandles(): number | null;
}

/** In the page's private file system: what the viewer's workers can read. */
export function opfsDisk(directory?: string): TestDisk;
/** In memory, for tests without workers: its handles can't be sent to one. */
export function memoryDisk(): TestDisk;

/** A StudyStorage that keeps to the contract while a test makes its studies late, partial, wrong or gone. */
export interface FakeStorage extends StudyStorage {
  disk: TestDisk;
  /** The handles that are open. */
  opened: Set<unknown>;
  /** The study's controls; made when first asked for. */
  study(studyUid: string): FakeStudy;
  /** What `related(studyUid)` answers. */
  relate(studyUid: string, summaries: StudySummary[] | Promise<StudySummary[]>): void;
  /** Deletes the study and its files, and `related()` doesn't name it any more. Rejects while one of them is open. */
  clear(studyUid: string): Promise<void>;
}

export interface FakeStudy {
  list(
    objects: TestObject[],
    more?: {
      /** Default true: their headers are there. */
      header?: boolean;
      listing?: "complete" | "partial";
      summary?: StudySummary;
      expected?: StudySnapshot["expected"];
    },
  ): FakeStudy;
  listed(listing?: "complete" | "partial"): void;
  describe(summary: Partial<StudySummary>): void;
  /** Its header is given, or corrected. */
  header(sop: string, header?: DicomJson): void;
  /** `damaged`: the bytes that come are not its own. */
  arrive(sop: string, available?: number, more?: { damaged?: boolean }): Promise<void>;
  arriveTogether(sops: string[]): Promise<void>;
  /** The parts from `available` on are taken back. */
  withdraw(sop: string, available?: number): void;
  /** Other bytes under the same SOP Instance UID, which have yet to arrive. */
  replace(object: TestObject, more?: { header?: boolean }): void;
  fail(sop: string, error?: Partial<NonNullable<InstanceState["error"]>>): void;
  remove(sop: string): void;
  /** The next `changes()` answers with a full snapshot. */
  forget(): void;
  revoke(reason?: "signed-out" | "access" | "storage-cleared"): void;
  /** How an event gets to the viewer: not at all, twice, later. Default: at once. */
  deliver: (event: object, send: (event: object) => void) => void;
  /** Awaited before each answer; may throw. */
  before: (call: "open" | "snapshot" | "changes" | "headers" | "readable") => unknown;
  /** How often each was called. */
  calls: Record<"open" | "snapshot" | "changes" | "headers" | "readable", number>;
  /** What the viewer demanded, call by call. */
  demands: object[][];
  /** Of a storage with `onDemand` (1.2): the bytes it brought for demanded ranges, by SOP Instance UID. */
  fetched: Map<string, number>;
  /** Of a storage with `onDemand`: ms before a demanded range is there. Default 0. */
  latency: number;
  /** Of a storage with `onDemand`: what it does with each demand; by default it brings the ranges, highest priority first. null: nothing. */
  serve: ((items: DemandItem[]) => unknown) | null;
  /** Of a storage with `onDemand.frames` (1.5): the single frames that were asked for. */
  framed: { sop: string; indexes: number[]; priority: string; signal: AbortSignal }[];
  /** Of a storage with `onDemand.frames`: what it answers. By default it refuses. */
  serveFrames: (asked: { sop: string; indexes: number[]; priority: string; signal: AbortSignal }) => Promise<{ transferSyntax: string; frames: Uint8Array[] }>;
  /** Bytes [offset, offset + length) of the object are there, as a part (with holes before it where they are). Resolves to how many were new. */
  arriveRange(sop: string, offset: number, length: number): Promise<number>;
  /** Its prepared assets: none, and none is taken, unless the test says so. */
  prepared: FakePrepared;
}

export interface FakePrepared {
  add(...assets: PreparedAsset[]): void;
  /** By key, as a text. */
  assets: Map<string, PreparedAsset>;
  /** put() keeps what it is offered. Default false: "declined". */
  takes: boolean;
  /** get() gives what it has, whatever its format and what it was made from. */
  careless: boolean;
  /** Awaited before each answer; may throw. */
  before: (call: "get" | "put", key: AssetKey) => unknown;
  /** What get() was asked for. */
  asked: AssetKey[];
  /** What put() was given. */
  offered: PreparedAsset[];
}

/** `onDemand`: its handles have it (contract 1.2, 3.5), and it answers `ranges` in a demand by itself (`serve`). */
export function createFakeStorage(options?: { disk?: TestDisk; contract?: string; onDemand?: { bytes?: boolean; rest?: boolean; frames?: boolean } }): FakeStorage;

// ---- synthetic studies ----------------------------------------------------------------------------------------------

/** For objects of one's own: a UID under the kit's root. The kit's studies are `uid(n)`, the suite's `uid(101)` and on. */
export function uid(...numbers: (number | string)[]): string;

/**
 * A Part 10 file (Explicit VR Little Endian) of DICOM JSON elements: SOP Class and Instance UID at least. An element with a
 * binary value has `bytes` in place of `Value`.
 */
export function part10(elements: Record<string, DicomJsonElement & { bytes?: Uint8Array }>): Uint8Array;

/** A patient that nobody is. */
export interface SyntheticPatient {
  name: string;
  id: string;
  /** DICOM DA. */
  birthDate: string;
  sex: string;
}

/** An image of flat grey frames, each of its own level (0 to 255, as displayed). */
export interface SyntheticObject extends TestObject {
  levels: number[];
}

export function syntheticImage(options: {
  study: string;
  series: string;
  sop: string;
  levels: number[];
  number?: number;
  seriesNumber?: number;
  rows?: number;
  cols?: number;
  description?: string;
  seriesDescription?: string;
  /** DICOM DA. */
  date?: string;
  patient?: SyntheticPatient;
  /** Characters of filler in the header. */
  padding?: number;
  /** Bytes of an ICC Profile: in the file, and marked as left out in the header. */
  profile?: number;
}): SyntheticObject;

/** Study number `n`: a series of single images, one of one multi-frame object, one of one image. */
export function syntheticStudy(
  n?: number,
  options?: {
    slices?: number;
    frames?: number;
    rows?: number;
    cols?: number;
    date?: string;
    description?: string;
    patient?: SyntheticPatient;
  },
): {
  studyUid: string;
  objects: SyntheticObject[];
  stack: SyntheticObject[];
  multiframe: SyntheticObject;
  single: SyntheticObject;
};

/** The same object with other pixels: a file that replaces it. `binary`: elements that its header leaves out, as `part10` takes them. */
export function withLevels(object: TestObject, levels: number[], binary?: Record<string, DicomJsonElement & { bytes: Uint8Array }>): SyntheticObject;

/** The summary of objects, from the first one's header. `patient`: for what that doesn't say, and where there is none. */
export function summaryOf(studyUid: string, objects: TestObject[], patient?: SyntheticPatient): StudySummary;

/** The header with some text elements (tag -> text) set, or removed (`null`). */
export function corrected(header: DicomJson, values: Record<string, string | null>): DicomJson;

/** Numbers that are the same for the same seed. */
export function seeded(seed: number): {
  next(): number;
  int(n: number): number;
  pick<T>(list: T[]): T;
  chance(p: number): boolean;
};

/** What a reader sees of the viewer in `element`. Pane 0 is the first. */
export function viewerPage(element: Element): {
  pane(n?: number): Element | null;
  panes(): number;
  /** The grey level in the middle of the pane's image; `null`: it shows none. */
  level(n?: number): number | null;
  /** The pane's image as it is drawn, RGBA; `null`: it shows none. */
  picture(n?: number): { width: number; height: number; data: Uint8ClampedArray } | null;
  /** What pane n shows is missing of its series (what its line at the foot waits for, else why images of it failed, beside the image or in place of it); "" when nothing is. A pane says nothing of its study: studyMissing() is the status row. */
  missing(n?: number): string;
  studyMissing(): string;
  /** Why the pane shows no image. */
  note(n?: number): string;
  /** The series of the series panel that have images, in order. */
  series(): Element[];
  /** The rows of the list of findings and documents, in order, whether the list is open or not. */
  objects(): { kind: string; name: string; open(): void }[];
  patient(): string;
  measurements(n?: number): (string | null)[];
  /** Draws a length, from one place of the pane to another ([x, y], each 0 to 1). */
  measure(from: [number, number], to: [number, number], n?: number): void;
  /** Opens the n-th series of the series panel in the active pane. */
  open(n: number): void;
  /** One notch of the wheel: 1 the next image, -1 the one before. */
  scroll(n?: number, direction?: 1 | -1): void;
};
