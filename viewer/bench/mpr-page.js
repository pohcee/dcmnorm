// The page of bench/mpr.mjs: a host over the fake storage (src/testing/) with one CT series in it, prepared as a state asks,
// that mounts the viewer with a protocol opening the series as three MPR planes, and measures the opening.
//   window.bench.load(dir, manifest)   the series' files (fetched from `dir`) stored whole, in the page's private file system
//   window.bench.prepare(state)        "cold": nothing prepared; "frames": what the preparer plans by default (index,
//                                      thumbnails, decoded frames); "volume": that and the series' MPR volume
//   window.bench.open()                mounts the viewer -> the measurements (below)
import { createFakeStorage } from "../src/testing/fake-storage.js";
import { opfsDisk } from "../src/testing/disks.js";
import { summaryOf } from "../src/testing/synthetic.js";

const s = {};

// Everything a WebGL context of the page is given to upload, in bytes, and how many calls.
const uploads = { bytes: 0, calls: 0, volumes: 0 };
for (const proto of [WebGL2RenderingContext.prototype]) {
  for (const name of ["texImage2D", "texSubImage2D", "texImage3D", "texSubImage3D"]) {
    const original = proto[name];
    proto[name] = function (...args) {
      const data = args.find((a) => ArrayBuffer.isView(a));
      if (data) {
        uploads.bytes += data.byteLength;
        uploads.calls += 1;
      }
      return original.apply(this, args);
    };
  }
  const storage = proto.texStorage3D;
  proto.texStorage3D = function (target, levels, format, w, h, d) {
    if (target === this.TEXTURE_3D) uploads.volumes += 1;
    return storage.call(this, target, levels, format, w, h, d);
  };
}

// The longest tasks of the main thread, while it opens.
const tasks = [];
new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) tasks.push({ start: entry.startTime, ms: entry.duration });
}).observe({ type: "longtask", buffered: true });

const PROTOCOL = {
  id: "org:bench-mpr", scope: "org", name: "Bench MPR", enabled: true, auto: true, match: { modalities: ["CT"] }, layout: "1x3", link: false,
  panes: [{ study: "current", view: "axial" }, { study: "current", view: "coronal" }, { study: "current", view: "sagittal" }],
};
const protocols = {
  list: async () => [PROTOCOL],
  create: async () => {},
  update: async () => {},
  remove: async () => {},
  reorder: async () => {},
};

async function load(dir, manifest) {
  const disk = opfsDisk();
  await disk.clear();
  s.storage = createFakeStorage({ disk });
  s.objects = [];
  await Promise.all(manifest.files.map(async ({ name, size, header }, i) => {
    const bytes = new Uint8Array(await (await fetch(`${dir}/${name}`)).arrayBuffer());
    s.objects[i] = { study: manifest.study, series: manifest.series, sop: header["00080018"].Value[0], sopClass: header["00080016"].Value[0], transferSyntax: manifest.transferSyntax, frames: 1, size, header, bytes };
  }));
  s.studyUid = manifest.study;
  s.study = s.storage.study(s.studyUid);
  s.study.list(s.objects, { listing: "complete", summary: summaryOf(s.studyUid, s.objects) });
  for (const { sop } of s.objects) await s.study.arrive(sop);
  return { files: s.objects.length };
}

async function prepare(state) {
  if (state === "cold") return { assets: 0, bytes: 0, ms: 0 };
  const startedAt = performance.now();
  const { createPreparer } = await import("../src/prepare/index.js");
  const preparer = createPreparer({});
  const handle = await s.storage.open(s.studyUid);
  const { instances, listing } = s.study.snapshot();
  const bySop = new Map(s.objects.map((o) => [o.sop, o.header]));
  const headers = instances.map(({ sop }) => ({ sop, dicom: bySop.get(sop) }));
  const options = state === "volume" ? { volumes: "mpr" } : undefined;
  const items = preparer.plan(instances, headers, listing, options);
  const assets = [];
  await Promise.all(items.map(async (item) => assets.push(...(await preparer.run(item, { handle })))));
  handle.close();
  preparer.close();
  s.study.prepared.add(...assets);
  // The store writes an asset to its disk when first asked for it: done here, not while the viewer opens.
  for (const asset of assets) await s.study.prepared.store.get(asset.key, [asset.format]);
  s.study.prepared.asked = [];
  const kinds = {};
  for (const { key } of assets) kinds[key.kind] = (kinds[key.kind] || 0) + 1;
  return { assets: assets.length, kinds, bytes: assets.reduce((n, a) => n + a.bytes.byteLength, 0), ms: Math.round(performance.now() - startedAt) };
}

// mode "protocol": the host's protocol opens the series as three planes. "toolbar": the series opens as a stack (the
// built-in protocol), and once it shows, MPR is chosen in its pane as the toolbar does (one pane, the axial plane).
async function open({ mode = "protocol", timeoutMs = 120000 } = {}) {
  const { mount } = await import("../src/index.js");
  uploads.bytes = 0;
  uploads.calls = 0;
  uploads.volumes = 0;
  const events = {};
  const t0 = performance.now();
  // When each step of an MPR opening happened (ms from mount), for a look at where the time goes.
  const steps = [];
  const step = (name) => steps.push([name, Math.round(performance.now() - t0)]);
  const wrap = (proto, name) => {
    const original = proto[name];
    proto[name] = async function (...args) {
      step(`${name}>${name === "uploadVolumeTexture" ? (args[2] && args[2].onFilling ? "progressive" : "whole") : ""}${name === "_applyGpuVolumeTexture" ? (args[2] ? "draw" : "") + (this.active ? "active" : "") : ""}`);
      try {
        return await original.apply(this, args);
      } finally {
        step(`${name}<`);
      }
    };
  };
  const session = await mount(document.getElementById("viewer"), { storage: s.storage, studyUid: s.studyUid, ...(mode === "protocol" ? { stores: { protocols } } : {}) });
  const DV = globalThis.DV;
  if (DV && DV.MprController && !DV.MprController.prototype.__benchWrapped) {
    DV.MprController.prototype.__benchWrapped = true;
    wrap(DV.MprController.prototype, "activate");
    wrap(DV.MprController.prototype, "_applyGpuVolumeTexture");
    wrap(DV.GpuVolumeRenderer.prototype, "uploadVolumeTexture");
    // The first plane draws (a volume still going up is drawn as far as it is in).
    const draw = DV.MprController.prototype._drawGpuPlane;
    let draws = 0;
    DV.MprController.prototype._drawGpuPlane = function (...args) {
      const result = draw.apply(this, args);
      if (draws++ < 6) step(`draw${this._filling && this._filling.meta.filled ? `[${this._filling.meta.filled}]` : ""}:${this.currentView}:${this.controller.showsItsContent}`);
      return result;
    };
  }
  for (const name of ["study-opening", "first-image", "layout-ready"]) {
    session.on(name, (event) => {
      if (!(name in events)) events[name] = { at: performance.now() - t0, ms: event && event.ms };
    });
  }
  await session.opened;
  const wanted = mode === "protocol" ? 3 : 1;
  let clickedAt = null;
  if (mode === "toolbar") {
    while (!("layout-ready" in events) && performance.now() < t0 + timeoutMs) await new Promise((resolve) => requestAnimationFrame(resolve));
    clickedAt = performance.now() - t0;
    globalThis.DV.viewportGrid.controllers[0].activateMpr("axial");
  }
  // All three planes drawn from the whole volume: each pane's MPR is on the GPU and shows its plane.
  const planesDrawn = () => {
    const panes = globalThis.DV.viewportGrid.controllers.filter((c) => !c.destroyed && c.isOnScreen && c.selectedSeries);
    return panes.length === wanted && panes.every((c) => c.mprController.active && c.mprController.gpuMode && c.showsItsContent);
  };
  let planesAt = null;
  const until = t0 + timeoutMs;
  while (performance.now() < until) {
    if (planesAt == null && planesDrawn()) planesAt = performance.now() - t0;
    if (planesAt != null && "layout-ready" in events) break;
    if (planesAt != null && mode === "toolbar") break;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  // What was still uploading lands now: the bytes are of the whole opening.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const opening = events["study-opening"] ? events["study-opening"].at : 0;
  const during = tasks.filter((t) => t.start >= t0 + opening - 1 && t.start <= t0 + (planesAt || timeoutMs));
  const result = {
    firstImageMs: events["first-image"] ? events["first-image"].ms : null,
    layoutReadyMs: events["layout-ready"] ? events["layout-ready"].ms : null,
    // toolbar: from the click
    planesMs: planesAt == null ? null : Math.round(planesAt - (clickedAt == null ? opening : clickedAt)),
    uploadMb: Math.round((uploads.bytes / 1048576) * 10) / 10,
    volumeTextures: uploads.volumes,
    longestTaskMs: Math.round(during.reduce((most, t) => Math.max(most, t.ms), 0)),
    longTasks: during.length,
    longTaskAt: during.map((t) => [Math.round(t.start - t0), Math.round(t.ms)]),
    preparedReads: s.study.prepared.asked.length,
    steps,
    heapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
  };
  return result;
}

window.bench = { load, prepare, open };
window.benchReady = true;
