// A host written against the package's types (test/package-build.test.js compiles it; it never runs): a storage, a
// prepared store, a station and a sink of its own, what it does with them today, and mistakes the types have to find.
import { mount, load, CONTRACT, FEATURES } from "dcmnorm-viewer";
import type {
  AssetKey, DemandItem, HostStation, InstanceHeader, InstanceState, PreparedAsset, PreparedStore, StudyChanges,
  StudyEvent, StudyHandle, StudySink, StudySnapshot, StudyStorage, StudySummary, ViewerConfig, ViewerError,
  ExtensionSession, SavedState, StoredRegistration, ViewerExtension, ViewerStores, WorkerReadable,
} from "dcmnorm-viewer";
import { canDecode, createPreparer, WORKERS_UNAVAILABLE } from "dcmnorm-viewer/prepare";
import { describe, planOpen, selectPrior, selectProtocol, validate } from "dcmnorm-viewer/hanging";
import { read as readReading, toSkill, validate as checkReading } from "dcmnorm-viewer/reading";
import { DEFAULT_RULES, EXAMPLES, resolve, studyRole, validate as checkRules } from "dcmnorm-viewer/overlay-rules";
import type { OverlaySet } from "dcmnorm-viewer/overlay-rules";
import type { ReadingProtocol } from "dcmnorm-viewer/reading";
import { conformanceReport, createFakeStorage, part10, runConformance, syntheticStudy, uid, withLevels } from "dcmnorm-viewer/testing";
import type { ConformanceHost } from "dcmnorm-viewer/testing";
import { dicomweb, dicomwebStudy, gcs, idc, idcStudy } from "dcmnorm-viewer/sources";
import type { StartSource } from "dcmnorm-viewer";

const summary: StudySummary = { studyInstanceUID: "1.2.3", studyDate: "20260601", modalities: ["CT"] };
const instance: InstanceState = {
  sop: "1.2.3.4.5", series: "1.2.3.4", sopClass: "1.2.840.10008.5.1.4.1.1.2", header: "ready", bytes: "partial",
  available: 4096, received: 6144, content: "a", headerContent: "b",
};

class Prepared implements PreparedStore {
  private assets = new Map<string, PreparedAsset>();
  async get(key: AssetKey, formats: string[]) {
    const asset = this.assets.get(JSON.stringify(key));
    if (!asset || !formats.includes(asset.format)) return null;
    const readable: WorkerReadable = { kind: "bytes", bytes: new Uint8Array(asset.bytes) };
    return { format: asset.format, from: asset.from, meta: asset.meta, readable };
  }
  async put(asset: PreparedAsset) {
    this.assets.set(JSON.stringify(asset.key), asset);
    return "stored" as const;
  }
}

class Handle implements StudyHandle {
  prepared = new Prepared();
  wanted: DemandItem[] = [];
  constructor(readonly studyUid: string, private file: FileSystemFileHandle) {}
  async snapshot(): Promise<StudySnapshot> {
    return { revision: 1, listing: "partial", summary, instances: [instance] };
  }
  async changes(since: number): Promise<StudyChanges> {
    return { revision: since + 1, instances: [{ ...instance, bytes: "complete" }] };
  }
  subscribe(listener: (event: StudyEvent) => void) {
    const timer = setInterval(() => listener({ type: "changed", revision: 2 }), 1000);
    return () => clearInterval(timer);
  }
  async *headers(sops: string[]): AsyncIterable<InstanceHeader> {
    for (const sop of sops) yield { sop, dicom: { "00080018": { vr: "UI", Value: [sop] } } };
  }
  async readable(): Promise<WorkerReadable> {
    return { kind: "parts", size: 8192, parts: [{ at: 0, handle: this.file, offset: 512, length: 4096 }] };
  }
  // 1.2: any byte range of an instance, when asked (`ranges` of a demand item).
  onDemand = { bytes: true };
  demand(items: DemandItem[]) {
    this.wanted = items;
    for (const item of items) for (const [offset, length] of item.ranges ?? []) void (offset + length);
  }
  close() {}
}

export class Storage implements StudyStorage {
  contract = "1.0";
  constructor(private file: FileSystemFileHandle) {}
  async open(studyUid: string, { signal }: { signal?: AbortSignal } = {}) {
    signal?.throwIfAborted();
    return new Handle(studyUid, this.file);
  }
  async related() {
    return [summary];
  }
}

export const sink: StudySink = {
  kind: "server",
  capabilities: new Set(["gsps", "kos"] as const),
  async store(objects) {
    return { stored: [], queued: objects.map((o) => o.sopInstanceUid), failed: [] };
  },
  onStatus(listener) {
    listener({ sopInstanceUid: "1.2.3", state: "failed", error: "the disk is full" });
    return () => {};
  },
  lastDraftMaxBytes: 60000,
  async loadDraft(studyUid) {
    const { revision, drafts } = await (await fetch(`/drafts/${studyUid}`)).json();
    const draft: unknown[] | null = drafts.length ? drafts : null;
    if (draft) revisions.set(draft, revision);
    else noDraft.set(studyUid, revision);
    return draft;
  },
  async saveDraft(studyUid, draft, hint) {
    const on = hint?.base ? revisions.get(hint.base as object) : hint?.base === null ? noDraft.get(studyUid) : "unknown";
    const res = await fetch(`/drafts/${studyUid}?on=${on}${hint?.last ? "&last" : ""}`, { method: "POST", body: JSON.stringify(draft), keepalive: !!hint?.last });
    if (res.status === 409) throw Object.assign(new Error("another draft is stored"), { code: "DV_DRAFT_CHANGED" });
  },
};
const revisions = new WeakMap<object, string>();
const noDraft = new Map<string, string>(); // study UID -> the revision at which it had no draft

export const station: HostStation = {
  screens: async () => [{ id: "a", role: "primary", bounds: { left: 0, top: 0, width: 2560, height: 1440 } }],
  openSurface: async () => null,
  focus: () => window.focus(),
  onScreensChanged: () => () => {},
};
const registrations = new Map<string, StoredRegistration>();
// What the host has is newer than the one the reader saw, or is there where a new one was made.
function unlessNewer(id: string, version?: number): void {
  const registration = registrations.get(id);
  if (registration && registration.version !== version) {
    throw Object.assign(new Error("another is stored"), { status: 409, registration });
  }
}
const states: SavedState[] = [];
export const stores: ViewerStores = {
  registrations: {
    list: async () => [...registrations.values()],
    put: async (given) => {
      unlessNewer(given.id, given.version);
      const stored = { ...given, version: (given.version ?? 0) + 1 };
      registrations.set(given.id, stored);
      return stored;
    },
    remove: async (id, version) => {
      unlessNewer(id, version);
      registrations.delete(id);
    },
  },
  identity: { current: () => ({ name: "A Reader" }) },
  protocols: {
    list: async () => [],
    create: async (protocol) => ({ ...protocol, id: "p1", version: 1 }),
    update: async () => {},
    remove: async () => {},
    reorder: async () => {},
    onChange: (listener) => {
      window.addEventListener("focus", listener);
      return () => window.removeEventListener("focus", listener);
    },
  },
  states: {
    list: async (studyUids) => states.filter((state) => state.studies.some((uid) => studyUids.includes(uid))),
    save: async (state) => {
      states.push({ ...state, id: `s${states.length}` });
    },
    remove: async () => {},
  },
  preferences: { load: async () => ({}), save: async () => {} },
  overlays: {
    load: async () => ({ org: { set: DEFAULT_RULES, version: 1 }, personal: null }),
    save: async (scope, set, version) => {
      if (scope === "org" || !checkRules(set).valid) throw Object.assign(new Error("not allowed"), { status: 403 });
      return Number(version ?? 0) + 1;
    },
    onChange: (listener) => {
      addEventListener("online", listener);
      return () => removeEventListener("online", listener);
    },
  },
};
const corners = resolve({ personal: { version: 1, rules: [...EXAMPLES] } }, { headers: [{ Modality: "CT" }], view: "stack", study: studyRole({ studyInstanceUID: "1", studyDate: "20260101", modalities: ["CT"] }, { studyInstanceUID: "2", studyDate: "20250101", modalities: ["CT"] }) });
console.log(corners.bl.lines.map((line) => line.map(({ shown }) => shown).join(" · ")).join());
export const config: ViewerConfig = {
  tools: { hide: ["tiles", "measure-text"], mouse: { left: "measure", middle: "pan", right: null, wheel: "zoom" } },
  shortcuts: { "tool-zoom": "Shift+Z", "key-image": null, "window-preset-9": "F9" },
  windowPresets: { CT: [{ name: "Lung", center: -600, width: 1500 }] },
  panels: { hide: ["report", "documents"], open: ["findings"] },
  overlay: [{ corner: "tl", fields: ["patientName", "series"] }],
  theme: { primary: "#0a7", bar: null },
  notice: null,
  allow: { save: false },
};
export const extension: ViewerExtension = {
  id: "host.panel",
  activate({ session, signal }) {
    signal.throwIfAborted();
    const { commands, toolbar, paneMenu, panels, badges, overlay, view, annotations, keyImages, before, on } = session;
    const run = async ({ window: from }: { window: Window }) => {
      from.focus();
      const state = view.state();
      if (state && (await view.open(state))) await view.capture(state.pane);
      const kept = JSON.stringify(state?.view);
      const mpr = view.state(1)?.view?.view?.mpr;
      if (state && view.state(state)?.view?.version === 1) console.log(mpr?.basis[2][0], mpr?.vr?.crop?.[5], state.view?.fusion?.overlay?.window?.low, state.view?.slide?.scale);
      for (const { view: drawnIn, presentationState } of annotations.list()) if (drawnIn) console.log(presentationState, await view.open({ view: drawnIn }));
      await view.open({ view: JSON.parse(kept) }, { onMissing: (parts) => console.warn(parts.includes("window"), state?.view?.version) });
      const ended = on("annotations-changed", () => {
        for (const { state: is, values, statistics, patient } of annotations.list()) {
          console.log(is, values.map(({ name, value, unit }) => `${name} ${value.toFixed(1)} ${unit}`), patient?.points[0]?.[2]);
          const texts: string[] = values.map(({ shown }) => `${shown.text} ${shown.value.toFixed(1)} ${shown.unit}`);
          if (statistics?.state === "ready") texts.push(`${statistics.shown.mean} ${statistics.shown.unit}`);
          if (statistics?.state === "ready") console.log(texts, statistics.mean, statistics.unit, statistics.clipped, statistics.approximate);
        }
      });
      ended();
      on("study-opened", ({ studyUid }) => console.log(studyUid.length));
      // @ts-expect-error the others tell nothing
      on("view-changed", ({ studyUid }) => console.log(studyUid));
      await view.open({ measurement: annotations.list()[0]?.id });
    };
    commands.register({ id: "go", title: "Go", icon: "pencil", shortcut: "Shift+G", when: () => true, run });
    toolbar.add({ command: "go", group: "host", order: 1 });
    paneMenu.add({ command: "go" });
    panels.add({ id: "p", title: "P", side: "right", mount: (el) => el.append("text"), unmount: () => {} });
    badges.add({ target: "series", text: ({ series }) => (keyImages.list().some((k) => k.series === series) ? "Key" : null) });
    overlay.add({ corner: "tr", text: ({ sop, frame }) => (sop ? `${sop} ${frame ?? ""}` : null) });
    before("close", async () => "There is something left.");
  },
};

const isCoded = (error: unknown): error is ViewerError => error instanceof Error && "code" in error;

/** The study in the viewer: from a storage, or where that isn't there yet from the files. */
export async function show(element: Element, storage: StudyStorage, files: File[]): Promise<string> {
  try {
    const session = await mount(element, { storage, studyUid: "1.2.3", sink, onOpen: () => console.log("the list of studies"), branding: { name: "A host", subtitle: "Studies of the archive", links: false, helpUrl: null, start: { title: "Studies", footer: "" } }, disc: { label: "IMAGES", script: "APP/DISC.JS" }, chrome: "compact", windows: { linked: true } });
    const off = session.on("closed", ({ reason }) => reason === "signed-out" && element.remove());
    session.on("layout-ready", ({ study, ms, priors, prepared = 0, source = 0 }) => console.log(study, ms.toFixed(), priors.join(), prepared, source));
    const offs = [
      session.on("annotations-changed", ({ study, annotations }) => console.log(study, annotations.map((a) => [a.series, a.points?.[0]?.[0]]))),
      session.on("key-images-changed", async ({ keyImages }) => console.log(keyImages[0]?.sop)),
      session.on("view-changed", ({ study, series, view }) => localStorage.setItem(`${study} ${series}`, JSON.stringify(view))),
    ];
    offs.forEach((end) => end());
    session.on("study-complete", ({ series = 0, bytes = 0 }) => console.log(series, bytes));
    session.on("study-incomplete", ({ failed }) => failed.forEach((sop) => console.warn(sop)));
    // @ts-expect-error there is no such event
    session.on("layout-redy", () => {});
    await session.opened.finally(off);
    addEventListener("beforeunload", (event) => session.unsaved() && event.preventDefault());
    if (!(await session.drafted())) console.warn("the draft could not be written");
    if (session.features.includes("status-slot")) session.statusSlot().append(document.createElement("button"));
    session.windows.focusAll();
    if (await session.view.open({ series: "1.2.3.4" }, { pane: 1 })) session.playback.start({ pane: 1, fps: 5 });
    const steps: ReadingProtocol = { type: "dcmnorm-reading-protocol", version: 1, id: "a", name: "A", marks: { target: { structure: "^gtv", else: "ask" } }, steps: [{ id: "one", title: "One", hang: { layout: "1x1", panes: [{ study: "current", view: "coronal" }] }, panes: [{ at: { mark: "target" }, time: "farthest" }], ask: { measure: "length" } }] };
    if (checkReading(steps).valid && readReading(JSON.stringify(steps)).steps.length && (await session.reading.start(steps, { mode: "learning" }))) await session.reading.next();
    session.on("reading-changed", (state) => state && console.log(state.status, state.step?.facts.range));
    const recorder = await session.reading.record({ name: "Mine" });
    recorder?.newStep("First");
    if (recorder) console.log(toSkill(await recorder.finish()));
    session.on("use-recording-changed", ({ file }) => file && console.log(file.summary.repeats.length, file.events.filter((event) => event.kind === "key").map((event) => event.command)));
    session.configure({ allow: { recordUse: true, reading: null }, shortcuts: { "reading-next-step": "Shift+J" } });
    if (session.useRecording.start()) session.useRecording.stop();
    if (session.playback.state(1)?.of === "time") session.playback.stop();
    session.commands.run("host.tools/send");
    if (!session.commands.run("measure-length", { pane: 0 })) console.warn("nothing to measure");
    // @ts-expect-error no command's name
    session.commands.run("measure-everything");
    session.on("windows-closed", ({ reason, screen }) => console.log(reason === "reader" ? screen : "host"));
    if (await session.openStudy("1.2.4")) await session.openStudy("1.2.5", { ask: false });
    // @ts-expect-error which study?
    session.openStudy();
    return session.contract;
  } catch (error) {
    if (!isCoded(error) || error.code !== "DV_UNSUPPORTED") throw error;
  }
  await load(element);
  const session = await mount(element, {
    provider: new DVProviders.FileListProvider(files),
    sink: null,
    plugins: { identity: { current: async () => ({ name: "A Reader", id: "reader-1" }) } },
    frameIndexCache: false,
    station,
    config,
    stores,
    extensions: [extension],
  });
  session.configure({ measurementReport: false, dateFormat: "MM/DD/YYYY", overlay: null, tools: { mouse: null } });
  if (!session.hanging.edit("p1")) await session.hanging.saveCurrentAs({ name: "Mine", match: { modalities: ["CT"] } });
    await session.hanging.saveCurrentAs({ name: "With the baseline", studies: [{ modalities: ["MG"] }, { prior: 1 }, { prior: "oldest" }] });
    await session.hanging.saveCurrentAs({ name: "A pair", studies: [{ modalities: ["CT", "PT"] }, { modalities: ["SM"] }] });
    session.on("protocols-changed", ({ source, protocols, added, reordered }) => source === "viewer" && console.log(protocols.length, added.join(), reordered));
    console.log(session.hanging.list().length, (await session.hanging.refresh()).length);
    const mine = await session.settings.export();
    const { settings: used, protocols: added, skipped, notes: remarks } = await session.settings.import(JSON.stringify(mine));
    console.log(mine.settings.brush?.size, mine.settings.screen?.sidebarHidden, used.join(), added[0]?.id, skipped.join(), remarks.join());
    const rules: OverlaySet = {
      version: 1,
      rules: [
        { id: "ct", match: { modalities: ["CT"], study: ["baseline", { prior: "oldest" }] }, corners: { bl: [[{ tag: "SliceThickness", after: " mm", decimals: 1 }, { value: "window" }]], tr: [] } },
      ],
    };
    session.configure({ overlay: rules, allow: { editOverlays: true, editOrgOverlays: false } });
    session.setStudyRoles({ "1.2.3": "baseline", "1.2.4": ["nadir", "outside"] });
    const offRules = session.on("overlay-rules-changed", ({ scope, source, set }) => console.log(scope, source, set?.rules.length));
    console.log(session.overlayRules.get()[0]?.rule.id, session.overlayRules.explain(0)?.corners.bl.rule, session.overlayRules.edit());
    offRules();
    const { protocol: imported, notes } = await session.hanging.importDicom(await session.hanging.exportDicom("p1"), { scope: "personal" });
    console.log(imported.studies?.length, notes.join());
  const { studyUid } = await session.opened;
  const off = session.on("layout-changed", ({ screens }) => console.log(screens.length));
  const { screens, protocol } = await session.layout.applyProtocol("builtin:compare");
  await session.layout.set({ screens: [{ screenId: screens[0].screenId, cols: 2, panes: [screens[0].panes[0], null] }] });
  console.log(protocol?.name, session.layout.get().active.pane, session.windows.list().map((w) => w.state));
  off();
  session.windows.closeAll();
  if (!(await session.close())) await session.close({ ask: false });
  return `${studyUid} ${CONTRACT} ${FEATURES.includes("draft-base") && session.features.length}`;
}

export async function prepare(handle: StudyHandle, signal: AbortSignal): Promise<void> {
  const preparer = createPreparer({ workers: 2 });
  const { instances, listing } = await handle.snapshot();
  const headers: InstanceHeader[] = [];
  for await (const header of handle.headers(instances.map((i) => i.sop))) headers.push(header);
  for (const { sop, dicom } of headers) {
    const can = canDecode(dicom, instances.find((i) => i.sop === sop)?.transferSyntax);
    if (can !== true) console.warn(can.code, can.detail);
  }
  for (const item of preparer.plan(instances, headers, listing)) {
    try {
      for (const asset of await preparer.run(item, { handle, signal })) await handle.prepared.put(asset);
    } catch (error) {
      if (!isCoded(error) || error.code !== WORKERS_UNAVAILABLE) throw error;
    }
  }
  preparer.close();
}

export function order(headers: InstanceHeader[], others: StudySummary[]): DemandItem[] {
  const protocol = selectProtocol({ modalities: ["CT"], studyInstanceUID: "1.2.3" }, [], [summary]);
  const { valid } = validate(protocol);
  console.log(describe(protocol), valid, selectPrior(summary, others)?.studyDate);
  const plan = planOpen({
    current: { summary, headers: headers.map((h) => h.dicom) },
    candidates: others,
    station: { screens: [{ role: "primary" }] },
  });
  return [...plan.order, ...plan.priors.flatMap((uid) => plan.priorOrder[uid])];
}

// ---- mistakes -------------------------------------------------------------------------------------------------------

// @ts-expect-error: a storage says which contract it was written for
export const noContract: StudyStorage = { open: async () => new Handle("1", null!), related: async () => [] };
// @ts-expect-error: there is no such state
export const noState: InstanceState = { ...instance, bytes: "loading" };
// @ts-expect-error: there is no such tool
export const noTool: ViewerConfig = { tools: { hide: ["brush"] } };
// @ts-expect-error: no button of the mouse measures but the left one
export const noMouse: ViewerConfig = { tools: { mouse: { right: "measure" } } };
// @ts-expect-error: a registration has an id
export const noId: StoredRegistration = { version: 1 };
const inSession = (session: ExtensionSession) => {
  // @ts-expect-error: a series badge knows no image
  session.badges.add({ target: "series", text: ({ sop }) => sop });
  // @ts-expect-error: there is no such side
  session.panels.add({ id: "p", title: "P", side: "bottom", mount: () => {}, unmount: () => {} });
  // @ts-expect-error: a command does something
  session.commands.register({ id: "c", title: "C" });
};
export const noExtension: ViewerExtension = { id: "host.none", activate: (ctx) => inSession(ctx.session) };
// @ts-expect-error: there is no such code
export const noCode = (error: ViewerError) => error.code === "DV_SOMETHING";
// @ts-expect-error: a part names its file
export const noHandle: WorkerReadable = { kind: "parts", size: 1, parts: [{ at: 0, offset: 0, length: 1 }] };
// @ts-expect-error: only what the types name can be reached
export const inner = import("dcmnorm-viewer/src/index.js");

/** The conformance suite over a host's own storage. */
export async function conforms(element: Element, storage: StudyStorage, files: Map<string, Uint8Array>): Promise<string[]> {
  const host: ConformanceHost = {
    storage,
    list: (studyUid, objects, { listing }) => void files.set(`${studyUid} ${listing} ${objects.length}`, new Uint8Array()),
    arrive: async (object, available = object.size) => void files.set(object.sop, object.bytes.subarray(0, available)),
    prepare: (studyUid, assets) => assets.forEach(({ key, bytes }) => files.set(`${studyUid} ${key.kind} ${key.uid}`, new Uint8Array(bytes))),
    revoke: () => files.clear(),
    clear: () => files.clear(),
    replace: (object) => void files.set(object.sop, object.bytes),
    fail: (object, { code, retrying }) => console.log(object.sop, code, retrying),
  };
  const results = await runConformance({ mount, element, host, only: [1, 2, "content"] });
  // The cases that ask the storage alone, and what a host logs.
  console.log(conformanceReport(await runConformance({ host })));
  const { studyUid, stack } = syntheticStudy(1, { slices: 3 });
  const fake = createFakeStorage();
  fake.study(studyUid).list(stack).fail(stack[0]!.sop, { retrying: true });
  // An object of the host's own, and the file that replaces one.
  const sop = uid(1, 9);
  const file = part10({ "00080016": { vr: "UI", Value: ["1.2.840.10008.5.1.4.1.1.7"] }, "00080018": { vr: "UI", Value: [sop] }, "00420011": { vr: "OB", bytes: new Uint8Array(4) } });
  files.set(sop, file).set(stack[1]!.sop, withLevels(stack[1]!, [200]).bytes);
  return results.filter((r) => !r.ok).map((r) => `${r.id} ${r.ok === null ? r.skipped : `${r.error} (${r.contract})`}`);
}

// ---- labeling, and a model ----

import { compareResults, labeling, reviewing, type LabelingResult } from "dcmnorm-viewer/labeling";
import { framesOf, httpModel, runModel } from "dcmnorm-viewer/model";

export async function label(el: HTMLElement, keep: (result: LabelingResult) => Promise<void>) {
  const work = labeling({
    task: {
      id: "t", labels: [{ id: "a", shape: "polygon", max: 2 }],
      questions: [{ id: "q", text: "?", options: ["yes", "no"] }, { id: "why", text: "Why?", type: "text", when: { question: "q", is: "no" } }],
    },
    save: keep,
    model: { send: httpModel({ url: "/label", headers: async () => ({ authorization: "x" }) }), maxSize: 512, batch: 4 },
  });
  await mount(el, work.options({ studyUid: "1.2.3", onOpen: null }));
  work.apply([{ sop: "1.2", labels: [{ label: "a", box: [1, 2, 3, 4] }], answers: { q: "yes" } }], { by: "a model" });
  void work.suggest("view");
  void work.suggest({ region: [0, 0, 512, 512] });
  // @ts-expect-error a region has four numbers
  void work.suggest({ region: [0, 0, 512] });
  // @ts-expect-error there is no such shape
  labeling({ task: { id: "t", labels: [{ id: "a", shape: "blob" }] } });
}
export async function review(el: HTMLElement, results: LabelingResult[]) {
  const all = results.map((result, i) => ({ reader: `Reader ${i + 1}`, result }));
  const view = reviewing({ task: { id: "t", labels: [{ id: "a" }] }, load: () => all, overlap: 0.3 });
  await mount(el, view.options({ studyUid: "1.2.3" }));
  return compareResults(view.task, all).items.filter((item) => item.differs).map((item) => item.labels[0]?.marks[1]?.points);
}
export const report = (session: ExtensionSession, send: (request: object) => Promise<string>) =>
  runModel<{ text: string }>({ session, send, kind: "report", images: [framesOf(session.images.list())], read: (answer) => ({ text: String(answer) }) });
export const part = async (session: ExtensionSession) => {
  const { sop = "", region, level } = session.view.state() ?? {};
  if (level && level.index < level.count) console.log(level.sop, level.columns * level.rows);
  const picture = region && (await session.images.render({ sop: sop ?? "", region }, { maxSize: 256 }));
  return picture ? picture.micronsPerPixel?.toFixed(2) : null;
};
export function own(session: ExtensionSession) {
  const id = session.annotations.add({ type: "rect", sop: "1.2", points: [[0, 0], [4, 4]], label: { name: "A", color: "#ff0000" } });
  if (id) session.annotations.update(id, { points: [[1, 1], [4, 4]] });
  const content = session.annotations.toDicom({ ids: id ? [id] : undefined, coordinates3d: true });
  for (const { sop, sopClass } of content?.images ?? []) console.log(sop, sopClass, content?.groups[0]?.["0040A730"]?.Value, content?.skipped[0]?.reason);
  session.on("tool-changed", () => session.tools.current()?.label?.name);
  return session.tools.use("ellipse", { label: { name: "A" } });
}

export async function masks(session: import("dcmnorm-viewer").ViewerSession, result: LabelingResult): Promise<void> {
  const work = labeling({ task: { id: "m", labels: [{ id: "liver", shape: "mask", min: 1, type: { value: "10200004", scheme: "SCT", meaning: "Liver" } }] } });
  work.apply([{ sop: "1.2.3", labels: [{ label: "liver", polygons: [[[0, 0], [4, 0], [4, 4]]] }, { label: "liver", mask: { size: [64, 64], encoding: "rle", order: "columns", counts: [4, 4092] } }] }]);
  const id = await session.segmentations.create({ on: { series: "1.2" }, keep: false });
  for (const { mask, sop, frame } of result.items[0].labels) {
    if (!mask || mask.tiles) continue;
    const { size, ...plane } = mask;
    await session.segmentations.add(id, { label: { id: "liver" }, source: { kind: "manual" } }, { size, planes: [{ on: { sop, frame: frame - 1 }, ...plane }] });
  }
}

// What the start screen offers: a source of the host's own, and the Imaging Data Commons.
export async function startScreen(element: Element, storage: StudyStorage) {
  const worklist: StartSource = {
    id: "worklist", label: "Worklist...",
    render(panel, ctx) {
      panel.textContent = ctx.language;
      ctx.open({ storage, studyUid: "1.2.3" }).then((session) => session.close(), () => ctx.close());
      return () => panel.classList.remove("worklist");
    },
  };
  await mount(element, { startScreen: { sources: ["files", worklist, idc({ collections: ["nlst"] }), "drop"] } });
  // @ts-expect-error a source that there isn't
  await mount(element, { startScreen: { sources: ["cloud"] } });
  // @ts-expect-error a storage needs the study
  const bad: StartSource = { id: "bad", label: "Bad", render: (_, ctx) => void ctx.open({ storage }) };
  const { storage: own, studyUid, credit } = idcStudy({ studyUid: "1.2.3" });
  const session = await mount(element, { storage: own, studyUid });
  session.statusSlot().append(credit);
  return [bad, idc.connect];
}

// Open servers.
export async function cloudSources(element: Element) {
  const { storage, studyUid } = dicomwebStudy({ url: "https://pacs.example/dicom-web", studyUid: "1.2.3" });
  await mount(element, { storage, studyUid });
  // @ts-expect-error one study needs its server
  dicomwebStudy({ studyUid: "1.2.3" });
  return mount(element, { startScreen: { sources: [dicomweb({ url: "https://pacs.example/dicom-web" }), dicomweb({ id: "any" }), gcs(), gcs({ id: "ours", bucket: "b", prefix: "ct" })] } });
}
