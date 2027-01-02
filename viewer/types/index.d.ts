// dcmnorm-viewer: the viewer in an element of a page (docs/viewer.md "Embedding: the host API").
import type {
  AnnotationLabel,
  AnnotationSummary,
  CommandId,
  Feature,
  HostStation,
  Identity,
  KeyImageSummary,
  PaneViews,
  ParametricMapSummary,
  StudyObject,
  StudyObjects,
  ParametricMaps,
  SegmentationChange,
  SegmentationSummary,
  Segmentations,
  Protocol,
  ProtocolPriors,
  ProtocolScope,
  NewSavedState,
  SavedState,
  StoredObject,
  PriorRule,
  ReadingProtocol,
  ReadingState,
  ReadingStep,
  StudyRule,
  StudySink,
  StudyStorage,
  ViewerConfig,
  ViewerExtension,
  SettingsFile,
  OverlayExplanation,
  OverlayRule,
  OverlayRuleScope,
  OverlayRulesChange,
  StudyRoleWords,
  UseRecording,
  ViewerStores,
  ViewPart,
  ViewPlace,
  ViewReference,
  WorkerReadable,
} from "./contract.js";

export type * from "./contract.js";
// The same names as the global of the build without ES modules (classic/dcmnorm-viewer.js).
export as namespace DcmnormViewer;

/** The contract version this viewer implements (major.minor). */
export const CONTRACT: string;

/** The optional parts this viewer has. A viewer from before this list has none of them, and no `FEATURES`. */
export const FEATURES: readonly Feature[];

/** The version of the viewer, such as "0.62.0". */
export const VERSION: string;

/**
 * Builds the viewer in `element`, which needs a height, and starts it. One viewer at a time on a page. An error the
 * host can act on is a `ViewerError`.
 */
export function mount(element: Element, options?: MountOptions): Promise<ViewerSession>;

/**
 * Loads the viewer's scripts and draws nothing, for a host that uses one of the DV* globals below before `mount`.
 * `element`, of the page, is where the link and script elements are while they load.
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
  /** What the viewer's "Open..." button does; `null`: there is no such button. Left out: with a storage there is no such button, else it loads the page again. */
  onOpen?: (() => void) | null;
  /** `null`: none. Left out: a provider gets a folder or download sink, a source none. */
  sink?: StudySink | null;
  plugins?: ViewerPlugins;
  /** The other screens, with a window for each (docs/viewer.md "More than one screen"). */
  station?: HostStation;
  config?: ViewerConfig;
  stores?: ViewerStores;
  extensions?: ViewerExtension[];
  branding?: Branding;
  /** What the start screen offers, where the viewer is given no study. A list that can't be used rejects with a TypeError. */
  startScreen?: { sources?: ("folder" | "files" | "drop" | StartSource)[] };
  /**
   * Which version of the viewer the site has, and how to get it. Left out: `version.json` of the viewer's own folder says it, and the page
   * is loaded again. Anything but functions rejects with a TypeError. Feature "updates".
   */
  updates?: {
    /** The newest version the site has, as "0.62.0"; `null`: not known. Asked soon after the start, then at most once an hour. */
    latest?: () => string | null | Promise<string | null>;
    /** Instead of `location.reload()`, once the session is closed and the files are fetched. */
    reload?: (found: { running: string; latest: string | null }) => void | Promise<void>;
  };
  /** Of a page on a patient disc, which sets `window.DV_DISC_CONTENT` (docs/viewer.md "A page on a disc"). */
  disc?: DiscPage;
  /** `false`: none. Default: one in IndexedDB. */
  frameIndexCache?: FrameIndexCache | false;
  /**
   * "browser" (default) or "none": the viewer keeps nothing of a study in the page's own storage (no frame-index cache unless
   * one is given here, the default sink's drafts in memory). Any other value rejects with a TypeError.
   */
  persistence?: "browser" | "none";
  /**
   * "full" (default): the top bar. "compact": none; the notice, Save, Help and Open... are at the end of the toolbar's row,
   * the logo at its start only when `branding.logoUrl` is given, and Save as DICOM is in Save's menu. Any other value
   * rejects with a TypeError.
   */
  chrome?: "full" | "compact";
  /**
   * `linked: true`: the windows of the station are one set. The reader closing one closes all of them (the bar doesn't say
   * so, and the host hears "windows-closed"); a study that opens and a window the reader brings up bring the others up too.
   * Anything but an object with a boolean `linked` rejects with a TypeError.
   */
  windows?: { linked?: boolean };
  /**
   * What the host calls the patient's studies, by Study Instance UID ("baseline", "nadir"), for the text on the images and
   * its rules: at most 40 characters, none of the viewer's own words (`StudyRole`). Of the study that is opened with it only:
   * `openStudy` takes others. Feature "overlay-rules".
   */
  studyRoles?: StudyRoleWords;
  /** The largest file that is read whole, where a file has to be (default 1 GiB). */
  wholeReadMaxBytes?: number;
}

/** The session's "playback" event. */
export interface PlaybackEvent {
  /** Whether a pane, of any window, plays a cine now. */
  playing: boolean;
  /** How many panes play one. */
  panes: number;
  /** The pane this is about: true, it started; false, it stopped. */
  started: boolean;
  study?: string;
  series?: string;
  sop?: string;
  /** Of a pane that started: the rate it plays at, and whether it goes by the clock (buffering, never skipping a frame). */
  fps?: number;
  clock?: boolean;
  /** Whether the pane waits for decoded frames now (before it moves, or stalled); told again, `started` true, when it changes. */
  buffering: boolean;
}

/** The session's "protocols-changed" event. The lists have ids. */
export interface ProtocolsChange {
  /** "viewer": changed here, by the reader or through `session.hanging`. "store": what keeps them has others now. */
  source: "viewer" | "store";
  /** All there are now but the built-in ones, in their order. */
  protocols: Protocol[];
  added: string[];
  updated: string[];
  removed: string[];
  /** The ones that stay are in another order. */
  reordered: boolean;
}

export interface ViewerSession {
  /** "1.5". */
  readonly contract: string;
  /** `FEATURES`. */
  readonly features: readonly Feature[];
  /** `false`: this browser can't run the viewer; the page says so. */
  readonly supported: boolean;
  /**
   * Once a study is open (of a storage: laid out, images may still be missing). Rejects when it can't be opened, or with an
   * AbortError when the session is closed first. After the reader's "Try again" it is another promise, the new opening's;
   * after `openStudy`, the same of that study.
   */
  readonly opened: Promise<{ studyUid: string }>;
  /** The session has ended and the element is empty. Returns what takes the listener off. */
  on(event: "closed", listener: (event: { reason: ClosedReason }) => void): () => void;
  /** How far a study has come (docs/viewer.md "Events"). A listener that comes late first hears what still holds. */
  on<Name extends keyof LoadEventMap>(event: Name, listener: (event: LoadEventMap[Name]) => void): () => void;
  /**
   * First what there is, once a study is open, and so for each next study; then whenever it is another than the listener was
   * told last, once for a turn. Nothing after the session is closed, or of a study that was left. -> takes the listener off.
   */
  on<Name extends keyof WorkEventMap>(event: Name, listener: (event: WorkEventMap[Name]) => void | Promise<void>): () => void;
  /** The site has a newer version than this one: once for each, also to a listener that comes later. Feature "updates". */
  on(event: "update-available", listener: (found: { running: string; latest: string }) => void): () => void;
  /** What is on the screens is another now, at most ten times a second. -> takes the listener off. */
  on(event: "layout-changed", listener: (state: LayoutState) => void): () => void;
  /**
   * The set of windows was closed: by the reader closing one of a linked set (`screen`: which, "Screen 2" ...), or by
   * `windows.closeAll()` ("host"). For a host that closes windows of its own with them. -> takes the listener off.
   */
  on(event: "windows-closed", listener: (event: { reason: "reader" | "host"; screen?: string }) => void): () => void;
  /**
   * A pane's cine started or stopped (feature "playback"): a host may make way for it (fewer workers of its own while
   * `playing`). The latest of each study is kept: a listener that comes later hears whether one plays now. -> takes the
   * listener off.
   */
  on(event: "playback", listener: (event: PlaybackEvent) => void): () => void;
  /**
   * 1.3 (feature "protocol-changes"): the reader's or the organisation's hanging protocols are others now, whoever changed them.
   * Only differences are told, so what a host passes on and gets back isn't told again. -> takes the listener off.
   */
  on(event: "protocols-changed", listener: (event: ProtocolsChange) => void): () => void;
  /**
   * The kept rules of the text on the images are others now: saved here ("viewer"), or by anyone else ("store"). -> takes the
   * listener off. Feature "overlay-rules".
   */
  on(event: "overlay-rules-changed", listener: (event: OverlayRulesChange) => void): () => void;
  /** A reading protocol went on, ended (`null`), or the reader left its step. Feature "reading-protocols". */
  on(event: "reading-changed", listener: (event: ReadingState | null) => void): () => void;
  /** The reader's use is recorded now, or no more: then with the file, whoever stopped it. Feature "use-recording". */
  on(event: "use-recording-changed", listener: (event: { recording: boolean; file: UseRecording | null }) => void): () => void;
  /** `set` and `applyProtocol` wait for a study that is being opened, and answer with what was applied. */
  readonly layout: {
    get(): LayoutState;
    set(state: LayoutRequest): Promise<LayoutState>;
    applyProtocol(id: string): Promise<LayoutState>;
  };
  /** The windows on the `station`'s other screens. */
  readonly windows: {
    list(): { screenId: string; state: "open" | "blank" | "closed" }[];
    /** Closes them; after `close()` those that no later session has. */
    closeAll(): void;
    /** Brings them to the front: the other screens' windows first, this page's last. */
    focusAll(): void;
  };
  /** What the panes show, as an extension has it. Feature "page-view". */
  readonly view: PaneViews & {
    /** `pane`: that pane, which becomes the active one; `false` when there is none of that number. Feature "pane-control". */
    open(reference: ViewReference, options?: { onMissing?(parts: ViewPart[]): void; pane?: number }): Promise<boolean>;
  };
  /**
   * A pane's cine, through the frames of its image or the time points of its scan, also in MPR and 3D. `pane`: its number, as
   * `view.state().pane`; without one the active pane. Feature "pane-control".
   */
  readonly playback: {
    /** -> whether it plays: `false` when there is nothing to play. `fps`: images or time points a second, up to 120; else the pane's own rate. */
    start(options?: { pane?: number; fps?: number }): boolean;
    /** Without `pane`: all of them. */
    stop(options?: { pane?: number }): void;
    /** `index`: from 0. null when there is no such pane. */
    state(pane?: number): { playing: boolean; canPlay: boolean; of: "time" | "frames"; index: number; count: number; fps: number | null } | null;
  };
  /**
   * Does what a key does (`config.shortcuts`), by the command's name: for dictation, a foot pedal, a button of the host's. `pane` becomes
   * the active one. -> whether the command was for what the pane shows: `false` also for one that the config switches off. A name that is
   * no command's throws a TypeError. Feature "pane-control".
   */
  readonly commands: { run(id: CommandId | `${string}/${string}`, options?: { pane?: number }): boolean };
  /** Reading protocols: the steps of reading one kind of exam (docs/viewer.md "Reading protocols"). Feature "reading-protocols". */
  readonly reading: {
    /** The reader's own and the viewer's. `fits`: for the open study. Empty with `config.allow.reading: false`. */
    list(): { id: string; version?: number; name: string; scope: "personal" | "builtin"; fits: boolean; status: "draft" | "reviewed" | null; steps: number }[];
    /**
     * Shows its first step, or `step`. "learning" opens the Guide beside the images. `false`: no step of it is for this study, or reading
     * protocols are switched off. Rejects with the code "not-a-reading-protocol" and `errors` when what is given can't be used.
     */
    start(protocol: string | ReadingProtocol, options?: {
      mode?: "reading" | "learning";
      step?: string;
      /** Where marks of the protocol are, in the patient's coordinates, for who knows it: the reader isn't asked for them. */
      marks?: Record<string, [number, number, number]>;
      /** The steps go on by themselves, each shown as long as its text takes to read, until the reader does something in the viewer. */
      autoplay?: boolean;
    }): Promise<boolean>;
    /** Lets the steps go on by themselves, or stops that -> whether a protocol runs. */
    autoplay(on?: boolean): boolean;
    /** Past the last step the protocol ends, and the answer is `false`. */
    next(): Promise<boolean>;
    previous(): Promise<boolean>;
    goTo(stepId: string): Promise<boolean>;
    /** Back to the step that the reader left by laying the panes out otherwise. */
    resume(): Promise<boolean>;
    stop(): void;
    state(): ReadingState | null;
    /** Makes a protocol of what the reader does from now on, with the sign of it in the bottom bar; `null` when that was given up meanwhile. */
    record(options?: { name?: string }): Promise<{
      /** What is on screen now is a step; `null` when no image is. */
      newStep(title?: string): ReadingStep | null;
      /** The protocol, which isn't stored: `import` does that. */
      finish(): Promise<ReadingProtocol>;
      cancel(): void;
    } | null>;
    /** Stores it as the reader's own -> its id. */
    import(protocol: ReadingProtocol | string): Promise<string>;
    export(id: string): ReadingProtocol;
    /** One of the reader's own. */
    remove(id: string): Promise<void>;
    /** The same steps as instructions for an agent: the text of a SKILL.md file. */
    toSkill(id: string): string;
  };
  /**
   * Which controls and keys the reader uses, and when, for those who design the viewer (docs/viewer.md "How a reader uses the viewer"). Only with
   * `config.allow.recordUse: true`; the reader sees that it is on and can stop it. The viewer never sends it. Feature "use-recording".
   */
  readonly useRecording: {
    /** -> whether it records. */
    start(): boolean;
    /** `null`: it wasn't on. */
    stop(): UseRecording | null;
    state(): { recording: boolean; ms: number; events: number };
  };
  /** The segmentations of the study and of the priors that are open, as an extension has them. Feature "segmentations". */
  readonly segmentations: Segmentations;
  /** The parametric maps, likewise. Feature "parametric-maps". */
  readonly parametricMaps: ParametricMaps;
  /** What the study has beside its images, likewise. Feature "study-objects". */
  readonly objects: StudyObjects;
  /** Whether the site has a newer version of the viewer (docs/viewer.md "Newer versions"). Feature "updates". */
  readonly updates: {
    /** The version of the files that run here, `VERSION`. */
    readonly running: string;
    /** The newest one heard of; `null` before the first answer. */
    readonly latest: string | null;
    /** Asks now. Rejects when there is no answer. `latest` is `null` where nothing says which version the site has. */
    check(): Promise<{ running: string; latest: string | null; isNewer: boolean }>;
    /**
     * Closes the session (reason "reload"), asking as `close()` does, fetches the viewer's files past the browser's cache and loads the page
     * again, or calls `MountOptions.updates.reload`. `false`: the reader stays. Rejects, with the study still open, when the new version
     * can't be reached.
     */
    reload(): Promise<boolean>;
  };
  /** Changes the config: what `partial` names, the rest stays. `null` puts the viewer's own back (ViewerConfig). */
  configure(partial: ViewerConfig): void;
  /**
   * The reader's own settings and hanging protocols, as "Export my settings" and "Import my settings" have them. Feature
   * "settings-file".
   */
  readonly settings: {
    export(): Promise<SettingsFile>;
    /**
     * Uses `file` (the object, or its JSON text). `settings`: the names of those used. `protocols`: those stored; one that
     * the reader has already isn't stored again. `skipped`, in the viewer's language: what can't be used, and why.
     * `notes`, likewise: what else the reader should know, such as how many rules of the text on the images changed. Rejects
     * with the code "not-settings" or "newer-settings", and then nothing has changed.
     */
    import(file: SettingsFile | string): Promise<{ settings: string[]; protocols: Protocol[]; skipped: string[]; notes: string[] }>;
  };
  /** The rules of the text on the images (docs/viewer.md "Text on the images"). Feature "overlay-rules". */
  readonly overlayRules: {
    /** Those that count, in the order they are asked: the first that fits a pane and sets a corner gives it. */
    get(): { rule: OverlayRule; scope: OverlayRuleScope | "builtin" }[];
    /** Which rule gave each corner of a pane (its number, the active one without); `null` when it shows no study. */
    explain(pane?: number): OverlayExplanation | null;
    /** Shows the editor; `false` where `config.allow.editOverlays` is `false` or no study is open. */
    edit(): boolean;
  };
  /** As `MountOptions.studyRoles`, for the study that is open: replaces all of them. */
  setStudyRoles(roles: StudyRoleWords | null): void;
  readonly hanging: {
    /** Shows a protocol in "Manage my protocols"; whether there is one. */
    edit(id: string): boolean;
    /** Stores what is on the screens as a protocol. */
    saveCurrentAs(given: {
      name: string;
      scope?: "personal" | "org";
      auto?: boolean;
      /** For one kind of study, any one of the modalities. Rejected when two kinds are on the screens. */
      match?: Protocol["match"];
      /** 1.3: over what is derived from the screens, a rule for each kind of study there. Not with `match`. */
      studies?: (StudyRule | PriorRule)[];
      /** "keep" rejects when the store doesn't say that it `accepts` "emptyPanes". */
      emptyPanes?: "drop" | "keep";
      /** As the protocol that is hung has them when absent. Rejects when the store doesn't say that it `accepts` "priors". */
      priors?: ProtocolPriors;
    }): Promise<Protocol>;
    /** 1.3: the reader's and the organisation's protocols as the viewer knows them now. */
    list(): Protocol[];
    /**
     * 1.3: reads them again where they are kept, and answers with them. For a host whose store has no `onChange`. Rejects when
     * they can't be read, and `list` is what was known before.
     */
    refresh(): Promise<Protocol[]>;
    /** 1.3: the bytes of a DICOM Hanging Protocol file of a protocol, also a built-in one. */
    exportDicom(id: string): Promise<Uint8Array>;
    /**
     * 1.3: stores the protocol of such a file, under a name that is free. `notes`, in the viewer's language: what the file asks
     * for and isn't used. Rejects with the code "not-a-protocol" or "no-panes".
     */
    importDicom(
      bytes: Uint8Array | ArrayBuffer,
      given?: { scope?: "personal" | "org" },
    ): Promise<{ protocol: Protocol; notes: string[] }>;
  };
  /**
   * With a storage: the session goes on with another study of it (docs/viewer.md "The next study"). Nothing of the one
   * before is on any screen when something of the next one is. -> `true` once it is laid out; `false`: work would be
   * lost (no draft can keep it) or an extension objected, and the reader stays. Work that a draft keeps is written to it.
   * `ask: false` asks nobody. Rejects as `opened` does when the study can't be opened (then none is), and with an
   * AbortError when it was called again (whatever the reader answered) or the session was closed meanwhile. For the
   * study that is open already nothing changes.
   */
  openStudy(studyUid: string, options?: { ask?: boolean; studyRoles?: StudyRoleWords }): Promise<boolean>;
  /**
   * Closes the viewer and leaves the element empty. The windows on other screens stay open, blank. -> `false`: work
   * would be lost (no draft can keep it) or an extension objected, and the reader stays; the viewer goes on. Work that
   * a draft keeps is written to it without a question. `ask: false` asks nobody (the reader signs out, the page is
   * leaving).
   */
  close(options?: { ask?: boolean }): Promise<boolean>;
  /**
   * Whether the page's end, now, would lose work: for the host's question in `beforeunload`. Work is safe that is stored, that is in
   * a draft the sink has confirmed, or that the sink takes as the page goes (`StudySink.lastDraftMaxBytes`; the browser's own
   * store does, while the browser's storage can be reached). Something deleted counts as a change. A measurement on a slide, and
   * without a sink any mark, is kept nowhere: `true` while there is one. So with such a sink a change of a moment ago brings no question; with one that can't, it does until its draft
   * is written. An extension isn't asked.
   */
  unsaved(): boolean;
  /**
   * The host's element at the right end of the status bar's row, for its own controls: in that row instead of a bar of
   * its own. The row is always there, one thin row (30 px), in every window of the session (a copy on other screens, whose
   * clicks are clicks on the host's own elements). The same element for the whole session. Throws after `close()`.
   */
  statusSlot(): HTMLElement;
  /**
   * Writes what no draft has yet to the draft now, without the usual pause, and settles once that is over: after another
   * window's lock was waited for, and the sink has answered. -> `true`: all of it is stored or in a draft; `false`: a draft
   * couldn't be written, or there is work that no draft keeps (as `unsaved()`). Never rejects. After `close()` or `openStudy` it is about the last write of the study that was left
   * too, and tries it again if it has failed. With a sink that never answers it never settles: race it with a limit of your own.
   */
  drafted(): Promise<boolean>;
  /**
   * Saves the study as the Save button does: measurements, key images, presentation states, the report. For a host with a step of
   * its own after which the work has to be in the study. Settles once everything is stored or safely on its way, or it is known why
   * not; with nothing to save at once. It waits for `opened` first. Never rejects: the answer says it. Calls at the same time are one save. It is about the open
   * study only: with `study` another one isn't saved ("not-open"). Registrations and pictures saved as DICOM aren't in it. The reader may be asked for a name, as by the button. With a sink
   * that never answers it never settles.
   */
  save(options?: { study?: string }): Promise<StudySaved>;
}

/** What `session.save()` did. The lists are always there, empty when there is nothing of it; what had nothing to save is in none. */
export interface StudySaved {
  /** Everything is stored or on its way: nothing in `failed` or `skipped`, and not `cancelled`. Never `true` otherwise. */
  saved: boolean;
  /**
   * Why not. "failed": tried and not kept. "unsavable": something that can't be saved as it is. "reader": it needs the reader (no name
   * was given, earlier work was brought in, a report to choose, another reader's work). "unavailable": no sink, or saving is switched
   * off. "not-open": the study isn't open, or was left meanwhile (its work is in its draft). "changed": the reader goes on changing it.
   * A later minor version may add others: one that a host doesn't know means "not saved".
   */
  reason?: "failed" | "unsavable" | "reader" | "unavailable" | "not-open" | "changed" | (string & {});
  /** The same in a sentence for the reader. With `reason` only. */
  message?: string;
  /** The SOP Instance UIDs that are with the sink now. */
  stored: string[];
  /** Those that the sink has queued: kept, and on their way. None of them is in `failed`. */
  queued: string[];
  /** The reader's work that was tried and isn't in the study. Without `sopInstanceUid` it came to no object. */
  failed: { sopInstanceUid?: string; error: string; kind?: string }[];
  /** The reader's work that isn't in the study as it can't be saved as it is: of what (`part`), which mark (`id`), and why. */
  skipped: { part: string; reason: string; id?: string; text?: string }[];
  /** Only ever `true`: the study was left or kept changing, or it needs the reader. What isn't stored is still the reader's work. */
  cancelled?: true;
}

/** With a storage. Left out with other sources. */
export interface LoadCounts {
  /** How many series of the study are known so far. Not with "study-opening". */
  series?: number;
  /** The size of those of its files that are here. Not with "study-opening". */
  bytes?: number;
  // The frames made ready to show since the study was opened:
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
  "study-laid-out": LoadEvent;
  /** Presented on the screen. `ms`: since "study-opening". */
  "first-image": LoadEvent & { ms: number };
  /** Every visible pane, in all windows. `priors`: the other studies that have a pane by then. */
  "layout-ready": LoadEvent & { ms: number; priors: string[] };
  "study-complete": LoadEvent & { instances: number };
  /** `failed`: SOP Instance UIDs. */
  "study-incomplete": LoadEvent & { failed: string[] };
  "study-changed": LoadEvent & { added: number; replaced: number };
}

/** What the reader does with the study that is open (docs/viewer.md "Events"), each with all there is now. */
export interface WorkEventMap {
  "annotations-changed": { study: string | null; annotations: AnnotationSummary[] };
  "key-images-changed": { study: string | null; keyImages: KeyImageSummary[] };
  /** `changes`: what was done since the last time; none the first time. */
  "segmentations-changed": { study: string | null; segmentations: SegmentationSummary[]; changes: SegmentationChange[] };
  /** What the reader draws now, or null. */
  "active-segment-changed": { segmentation: string; segment: string } | null;
  "parametric-maps-changed": { study: string | null; parametricMaps: ParametricMapSummary[] };
  /** Feature "study-objects". */
  "objects-changed": { study: string | null; objects: StudyObject[] };
  /** The active pane: another one, another image or plane, or another look of it. */
  "view-changed": ViewPlace;
  /** What the left button does in the active pane, as an extension's tools.current(). */
  "tool-changed": { study: string | null; tool: { tool: string; extension?: string; label?: AnnotationLabel } | null };
}

// ---- layout (docs/viewer.md "Layout") -------------------------------------------------------------------------------

export interface LayoutState {
  /** The viewer's own window first. */
  screens: { screenId: string; rows: number; cols: number; panes: PaneState[] }[];
  active: { screenId: string; pane: number };
  /** The hanging protocol in force, if one is. */
  protocol?: { id: string; name: string };
}

export interface PaneState {
  study?: string;
  series?: string;
  sop?: string;
  /** From 0, of a file with several frames. */
  frame?: number;
  view: ViewName;
  state: "empty" | "waiting" | "ready" | "failed";
}

export type ViewName =
  | "stack"
  | "tiles"
  | "slide"
  | "document"
  | "axial"
  | "coronal"
  | "sagittal"
  | "oblique"
  | "3d";

/** The screens that are named are laid out; what a pane has beside `series` may be left out. */
export interface LayoutRequest {
  screens: { screenId: string; rows?: number; cols?: number; panes?: (Partial<PaneState> | null)[] }[];
  active?: { screenId: string; pane: number };
}

/** "closed": by `close()`. "reload": the page is about to be loaded again for a newer version (`updates.reload()`, or the reader's own). Else why the storage took the study back (StudyEvent "revoked"). */
export type ClosedReason = "closed" | "reload" | "signed-out" | "access" | "storage-cleared";

export interface Branding {
  name?: string;
  logoUrl?: string;
  /** `null`: no Help. */
  helpUrl?: string | null;
  /** Where the logo and the name lead. Left out: to the project where its `links` are shown, else nowhere. */
  homeUrl?: string;
  notice?: string;
  /** The line under the name. "", or left out by a host: none. */
  subtitle?: string;
  /** The viewer's version and the project's links in the top bar. Left out: shown only in a viewer without a host. */
  links?: boolean;
  start?: StartTexts;
}

/** A source of the page on the start screen: a button that opens its panel (docs/viewer.md "The start screen's sources"). */
export interface StartSource {
  /** Its own, not "folder", "files" or "drop". */
  id: string;
  /** The button's text, or its name in the menu that several sources are in. */
  label: string;
  /** A few words about it, under its name in the menu. */
  about?: string;
  /** The panel's title; default the label. */
  title?: string;
  /** The name of a Glyphicon ("search", "list"); default "cloud". */
  icon?: string;
  /** Fills the panel. What it returns is called when the panel goes, which is emptied then. */
  render(panel: HTMLElement, ctx: StartSourceContext): void | (() => void);
}
export interface StartSourceContext {
  /** The viewer's: "en", "es-419", ... */
  readonly language: string;
  /** Aborts when the panel goes. */
  readonly signal: AbortSignal;
  /** Back to the buttons. */
  close(): void;
  /**
   * Opens a study in this session. Resolves once it is open. Rejects with the storage's own error, or as `session.opened` does for a provider; the reader has
   * been told then, and the panel is there again. `credit`: an element for the status bar, about where the study is from.
   */
  open(pick: ({ storage: StudyStorage; studyUid: string } | { provider: StudyFileProvider }) & { credit?: HTMLElement }): Promise<ViewerSession>;
}

/** The texts of the start screen. Left out: the viewer's own. "": none, but a button always has one. */
export interface StartTexts {
  title?: string;
  /** The line under the title. Left out with a host: none. */
  lead?: string;
  /** The button for a folder or disc. */
  folder?: string;
  /** The button for files. */
  files?: string;
  /** The menu of the page's own sources, when there are several: "Open from the web". */
  others?: string;
  /** The field that files are dropped on. */
  drop?: string;
  /** The last line, after a lock. Left out with a host: none. */
  footer?: string;
}

export interface DiscPage {
  /** What the disc's drive is called. Default "dcmnorm images". */
  label?: string;
  /** The script that sets `window.DV_DISC_CONTENT`, from the top of the disc; the page is in the same folder. Default "VIEWER/DISC.JS". */
  script?: string;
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
  /** false: it could not be cleared, or that is not known yet. */
  clear(): Promise<boolean | void>;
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
  /**
   * The source knows which studies are one patient's: whether `studyUid` may be shown beside the open study, whatever
   * their headers say. Without it the viewer compares Patient ID, issuer and birth date.
   */
  samePatient?(openStudyUid: string, studyUid: string): boolean;
  close?(): void;
  [member: string]: unknown;
}

// ---- plugins --------------------------------------------------------------------------------------------------------

/** A feature whose plugin is missing hides its UI, or uses the viewer's own. */
export interface ViewerPlugins {
  protocolStore?: ProtocolStore;
  /** 1.3. */
  stateStore?: StateStore;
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
  /** As in `ViewerStores.protocols`. */
  accepts?: string[];
  /** Never rejects. */
  load(): Promise<Protocol[]>;
  /** Rejects when they can't be read: `list` is then what was known before. */
  refresh(): Promise<Protocol[]>;
  /** What is known now. */
  list(): Protocol[];
  save(protocol: Protocol): Promise<Protocol>;
  update(id: string, changes: Partial<Protocol>): Promise<Protocol>;
  remove(id: string): Promise<void>;
  reorder(scope: ProtocolScope, ids: string[]): Promise<Protocol[]>;
  on(listener: (protocols: Protocol[]) => void): () => void;
}

/** `save` rejects with the code "name_taken" for a name that is taken. */
export interface StateStore {
  list(studyUids: string[]): Promise<SavedState[]>;
  save(state: NewSavedState): Promise<unknown>;
  remove(id: string): Promise<unknown>;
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
