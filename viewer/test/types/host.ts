// A host written against the package's types (test/package-build.test.js compiles it; it never runs): a storage, a
// prepared store, a station and a sink of its own, what it does with them today, and mistakes the types have to find.
import { mount, load, CONTRACT } from "dcmnorm-viewer";
import type {
  AssetKey, DemandItem, HostStation, InstanceHeader, InstanceState, PreparedAsset, PreparedStore, StudyChanges,
  StudyEvent, StudyHandle, StudySink, StudySnapshot, StudyStorage, StudySummary, ViewerError, ViewerExtension,
  ViewerStores, WorkerReadable,
} from "dcmnorm-viewer";
import { canDecode, createPreparer, WORKERS_UNAVAILABLE } from "dcmnorm-viewer/prepare";
import { describe, planOpen, selectPrior, selectProtocol, validate } from "dcmnorm-viewer/hanging";
import { conformanceReport, createFakeStorage, part10, runConformance, syntheticStudy, uid, withLevels } from "dcmnorm-viewer/testing";
import type { ConformanceHost } from "dcmnorm-viewer/testing";

const summary: StudySummary = { studyInstanceUID: "1.2.3", studyDate: "20260601", modalities: ["CT"] };
const instance: InstanceState = {
  sop: "1.2.3.4.5", series: "1.2.3.4", sopClass: "1.2.840.10008.5.1.4.1.1.2", header: "ready", bytes: "partial",
  available: 4096, content: "a", headerContent: "b",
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
  demand(items: DemandItem[]) {
    this.wanted = items;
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
    return { stored: objects.map((o) => o.sopInstanceUid), failed: [] };
  },
};

export const station: HostStation = {
  screens: async () => [{ id: "a", role: "primary", bounds: { left: 0, top: 0, width: 2560, height: 1440 } }],
  openSurface: async () => null,
  focus: () => window.focus(),
  onScreensChanged: () => () => {},
};
export const stores: ViewerStores = { identity: { current: () => ({ name: "A Reader" }) } };
export const extension: ViewerExtension = { id: "host.panel", activate: ({ signal }) => signal.throwIfAborted() };

const isCoded = (error: unknown): error is ViewerError => error instanceof Error && "code" in error;

/** The study in the viewer: from a storage, or where that isn't there yet from the files. */
export async function show(element: Element, storage: StudyStorage, files: File[]): Promise<string> {
  try {
    const session = await mount(element, { storage, studyUid: "1.2.3", sink, branding: { name: "A host" } });
    const off = session.on("closed", ({ reason }) => reason === "signed-out" && element.remove());
    session.on("layout-ready", ({ study, ms, priors, prepared = 0, source = 0 }) => console.log(study, ms.toFixed(), priors.join(), prepared, source));
    session.on("study-incomplete", ({ failed }) => failed.forEach((sop) => console.warn(sop)));
    // @ts-expect-error there is no such event
    session.on("layout-redy", () => {});
    await session.opened.finally(off);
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
  });
  const { studyUid } = await session.opened;
  await session.close();
  return `${studyUid} ${CONTRACT}`;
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
  const protocol = selectProtocol({ modalities: ["CT"] });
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
