// What of a study is worth preparing (docs/viewer-host-contract.md 5.1), from the instances' state and headers alone: no
// file is read. The rules of what the viewer asks for are the viewer's (viewer-core, volume-texture.js, frame-jobs.js), and
// a volume's geometry and size are dcmnorm-wasm's.
//
// Left out, because the viewer has nothing to gain from them or never asks for them:
// - frames that take no longer to decode than a stored copy takes to read (DECODE_MS_PER_MB): uncompressed ones above all,
//   in a deflated file too, and RLE and 8-bit JPEG;
// - frames the viewer doesn't draw from a texture: an image with an overlay plane, a colour JPEG baseline image;
// - the tiles of a whole slide image: the viewer reads the few it shows;
// - videos, whole: their decoder's place in a stream is a state of one build of dcmnorm-wasm, and nothing says its size
//   before the file is read;
// - whatever dcmnorm-wasm has no decoder for, and instances that are removed or failed.

import viewerCore from "../core/viewer-core/index.js";
import { VIDEO_TRANSFER_SYNTAXES } from "../core/decode/video-ops.js";
import { bySopFile, fitDimensionsToViewport, frameCountOf } from "../core/decode/frame-jobs.js";
import { checkVolumeBytes, checkVolumeImages, needsResample } from "../core/decode/volume-texture.js";
import { canDecodeWith, transferSyntaxOf, valueOf } from "./can-decode.js";
import { THUMB_VIEWPORT, VOLUME_MAX_DIM, framesKey, indexKey, slabsOf, thumbBytes, thumbKey, volumeKey } from "./formats.js";

const VC = viewerCore;
const MIB = 1024 * 1024;

export const WSI_SOP_CLASS = "1.2.840.10008.5.1.4.1.1.77.1.6";

// Milliseconds dcmnorm-wasm takes to decode a MiB of samples, measured on one desktop core (CT, MR and DX sized 16-bit frames;
// 8-bit ones are within a factor of two). Reading a stored copy takes about 1: what isn't in this list decodes in under 3, so
// storing it would save nothing anyone waits for.
const DECODE_MS_PER_MB = new Map([
  ...[90, 91, 92, 93].map((n) => [n, 30]), // JPEG 2000
  ...[201, 202, 203].map((n) => [n, 6]), // HTJ2K
  ...[80, 81].map((n) => [n, 8]), // JPEG-LS
  ...[57, 70].map((n) => [n, 6]), // JPEG lossless
  ...[110, 111, 112].map((n) => [n, 30]), // JPEG XL
].map(([n, ms]) => [`1.2.840.10008.1.2.4.${n}`, ms]));
const READ_MS_PER_MB = 1;
// Opening an instance: its header and frame index.
const HEADER_MS = 4;
// A render around its frame's decode.
const RENDER_MS = 8;
const RESAMPLE_MS_PER_MB = 12;

// The most slabs of one item: what an abandoned run has to do again.
const SLABS_PER_ITEM = 4;

// ---- headers -----------------------------------------------------------------------------------------------------------

// The flat metadata viewer-core's rules read, of an instance's DICOM JSON.
const FACTS = Object.freeze({
  Rows: "00280010",
  Columns: "00280011",
  NumberOfFrames: "00280008",
  SamplesPerPixel: "00280002",
  PhotometricInterpretation: "00280004",
  OverlayRows: "60000010",
  ImageLaterality: "00200062",
  Laterality: "00200060",
  ViewPosition: "00185101",
  InstanceNumber: "00200013",
  TotalPixelMatrixColumns: "00480006",
  TotalPixelMatrixRows: "00480007",
});
const IMAGE_TYPE = "00080008";

function metadataOf(state, dicom) {
  const out = { SOPClassUID: state.sopClass, TransferSyntaxUID: transferSyntaxOf(dicom, state.transferSyntax) };
  for (const [key, tag] of Object.entries(FACTS)) {
    const value = valueOf(dicom, tag);
    if (value !== null) out[key] = value;
  }
  for (let group = 0x6002; group <= 0x601e; group += 2) {
    const tag = `${group.toString(16).toUpperCase()}0010`;
    if (valueOf(dicom, tag) !== null) out[tag] = valueOf(dicom, tag);
  }
  if (out.NumberOfFrames === undefined && state.frames > 1) out.NumberOfFrames = state.frames;
  const type = dicom && dicom[IMAGE_TYPE] && dicom[IMAGE_TYPE].Value;
  out.imageType3 = String((Array.isArray(type) && type[2]) || "").trim().toUpperCase();
  return out;
}

/** `headers` as a Map by SOP: an iterable of {sop, dicom} (what a handle's headers() gives), or an object by SOP. */
export function headersBySop(headers) {
  if (headers instanceof Map) return headers;
  if (headers && typeof headers[Symbol.iterator] === "function") {
    return new Map(Array.from(headers, ({ sop, dicom }) => [sop, dicom]));
  }
  return new Map(Object.entries(headers || {}));
}

const isImage = (image) => VC.isRenderableImageInstance(image) && !image.metadata.EncapsulatedDocument;
const isVideo = (metadata) => VIDEO_TRANSFER_SYNTAXES.has(metadata.TransferSyntaxUID);
const isSlideImage = (image) => image.state.sopClass === WSI_SOP_CLASS;

/** `from` of what is made of these instances' pixels and image attributes: their files, whatever the header says. */
const contentOf = (images) => images.map(({ state }) => ({ sop: state.sop, content: state.content }));

// ---- thumb -------------------------------------------------------------------------------------------------------------

// The pictures that stand for a series in the viewer's list (study-store.js splitIntoVirtualSeries and groupSlideSeries, over
// images alone): the first image of each part it shows the series as. A slide's is its THUMBNAIL or smallest level, never
// the LABEL or the OVERVIEW, which may show the patient's name.
export function thumbnailImages(images) {
  const numeric = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const order = (image) => numeric(image.metadata.InstanceNumber);
  const list = [...images].sort((a, b) => order(a) - order(b));
  if (!list.length) return [];
  if (list.every(isSlideImage)) {
    const size = ({ metadata: m }) =>
      [m.TotalPixelMatrixColumns ?? m.Columns, m.TotalPixelMatrixRows ?? m.Rows].map(numeric);
    const levels = list.filter((i) => i.metadata.imageType3 !== "LABEL" && i.metadata.imageType3 !== "OVERVIEW");
    levels.sort((a, b) => size(b)[0] - size(a)[0] || size(b)[1] - size(a)[1]);
    const distinct = levels.filter((image, i) => i === 0 || String(size(image)) !== String(size(levels[i - 1])));
    const thumbnail = levels.filter((i) => i.metadata.imageType3 === "THUMBNAIL").pop() || distinct[distinct.length - 1];
    return thumbnail ? [thumbnail] : [];
  }
  const clips = list.length >= 2 ? list.filter((i) => frameCountOf(i.metadata) > 1) : [];
  const views = new Set(list.map((i) => VC.imageViewLabel(i.metadata)).filter(Boolean)).size >= 2;
  const parts = new Map();
  for (const image of list) {
    const part = clips.includes(image) ? image : views ? VC.imageViewLabel(image.metadata) : "";
    if (!parts.has(part)) parts.set(part, image);
  }
  return [...parts.values()];
}

// ---- volume ------------------------------------------------------------------------------------------------------------

// What planVolume reads of a header.
const GEOMETRY_TAGS = [
  "00080060", "0020000D", "0020000E", "00200032", "00200037", "00200052", "00180050", "00180088", "00280004", "00280008",
  "00280010", "00280011", "00280030", "3004000C", "52009229", "52009230",
];

function geometryHeader(wasm, { state, dicom }) {
  const out = { "00080016": { vr: "UI", Value: [state.sopClass] }, "00080018": { vr: "UI", Value: [state.sop] } };
  for (const tag of GEOMETRY_TAGS) {
    const element = dicom[tag] || dicom[tag.toLowerCase()];
    if (element) out[tag] = element;
  }
  return wasm.writeJson(JSON.stringify(out), { format: "standard" });
}

// The volume plan of a series' images, or null: they make none (dcmnorm-wasm says so, or the viewer's own rules).
function volumePlanOf(wasm, images, maxBytes) {
  try {
    checkVolumeImages(images.map((i) => i.metadata), { isVideo, maxBytes });
    return wasm.planVolume(images.map((image) => geometryHeader(wasm, image)));
  } catch {
    return null;
  }
}

// ---- index -------------------------------------------------------------------------------------------------------------

const utf8 = new TextEncoder();

function leftOutCount(dicom) {
  let n = 0;
  for (const element of Object.values(dicom)) {
    if (!element || typeof element !== "object") continue;
    if (element.Value === undefined && element.InlineBinary === undefined) n += 1;
    else if (element.vr === "SQ" && Array.isArray(element.Value)) {
      for (const item of element.Value) n += leftOutCount(item || {});
    }
  }
  return n;
}

// The size an index is padded to. Its JSON has each element once, as the DICOM JSON does, with a keyword for a tag and a vr;
// an element left out of that is a reference in it. Besides: the frame index, the volume plan and the slide's layout.
function indexBytes(images, all, plan) {
  let bytes = 2048;
  for (const { dicom, metadata } of all) {
    const header = Math.ceil(1.05 * utf8.encode(JSON.stringify(dicom)).length) + 90 * leftOutCount(dicom);
    bytes += header + 1400 + 48 * frameCountOf(metadata);
  }
  if (plan) bytes += 60 * plan.depth;
  if (images.length && images.every(isSlideImage)) bytes += 1500 * images.length;
  return Math.ceil(bytes / 4096) * 4096;
}

// ---- the plan ----------------------------------------------------------------------------------------------------------

/**
 * createPlanner(wasm, {maxVolumeBytes}) -> plan(instances, headers) -> PrepareItem[]: {produces: [{key, bytes}], needs, savesMs,
 * from}. `from` is the assets' own (what they are made of, as the instances' state says it now). Of each series in turn: its
 * index, its thumbnails, its volume and its frames. An instance without a header is left out, and so is the index of its
 * series: plan again when there are more.
 */
export function createPlanner(wasm, { maxVolumeBytes }) {
  const canDecode = canDecodeWith(wasm);

  function framesItems(image) {
    const { state, metadata } = image;
    const rate = DECODE_MS_PER_MB.get(metadata.TransferSyntaxUID);
    if (!rate || isSlideImage(image)) return [];
    if (VC.hasOverlayPlane(metadata) || VC.isColorPassthroughEligible(metadata)) return [];
    const frameBytes = Number(metadata.Rows) * Number(metadata.Columns) * (VC.isColorInstance(metadata) ? 4 : 2);
    const slabs = slabsOf(frameCountOf(metadata), frameBytes).map(([first, count]) => ({
      key: framesKey(state.sop, first, count),
      bytes: count * frameBytes,
    }));
    const items = [];
    for (let i = 0; i < slabs.length; i += SLABS_PER_ITEM) {
      const produces = slabs.slice(i, i + SLABS_PER_ITEM);
      const bytes = produces.reduce((n, p) => n + p.bytes, 0);
      items.push({ produces, needs: [state.sop], savesMs: (rate - READ_MS_PER_MB) * (bytes / MIB), from: contentOf([image]) });
    }
    return items;
  }

  function thumbItem(series, image) {
    const { state, metadata } = image;
    const { Rows, Columns, TransferSyntaxUID } = metadata;
    const { width, height } = fitDimensionsToViewport(Columns, Rows, THUMB_VIEWPORT.width, THUMB_VIEWPORT.height);
    const mib = (Number(Rows) * Number(Columns) * 2) / MIB;
    return {
      produces: [{ key: thumbKey(series, state.sop), bytes: thumbBytes(width, height) }],
      needs: [state.sop],
      savesMs: RENDER_MS + (DECODE_MS_PER_MB.get(TransferSyntaxUID) || READ_MS_PER_MB) * mib,
      from: contentOf([image]),
    };
  }

  // Only a volume that isn't its slices in order: one that is, is its frames.
  function volumeItems(series, all, images, plan) {
    if (!plan || !images.every((i) => canDecode(i.dicom, i.state.transferSyntax) === true)) return [];
    const targetMaxDim = Math.max(plan.width, plan.height, plan.depth) > VOLUME_MAX_DIM ? VOLUME_MAX_DIM : undefined;
    if (!needsResample(plan, targetMaxDim)) return [];
    const voxels = plan.width * plan.height * plan.depth;
    let size;
    try {
      checkVolumeBytes(voxels, 4, maxVolumeBytes);
      size = wasm.finishedVolumeSize(plan, targetMaxDim);
    } catch {
      return [];
    }
    const rate = Math.max(...images.map((i) => DECODE_MS_PER_MB.get(i.metadata.TransferSyntaxUID) || READ_MS_PER_MB));
    return [{
      produces: [{ key: volumeKey(series, targetMaxDim), bytes: size.width * size.height * size.depth * 2 }],
      needs: all.map((i) => i.state.sop),
      savesMs: (rate + RESAMPLE_MS_PER_MB) * ((voxels * 2) / MIB),
      from: contentOf(all),
    }];
  }

  function seriesItems(series, states, headers) {
    const all = states
      .filter((state) => headers.get(state.sop))
      .map((state) => ({ state, dicom: headers.get(state.sop), metadata: metadataOf(state, headers.get(state.sop)) }))
      .sort((a, b) => bySopFile(a.state.sop, b.state.sop));
    const images = all.filter(isImage);
    const complete = all.length === states.length;
    const plan = complete ? volumePlanOf(wasm, images, maxVolumeBytes) : null;
    const items = [];
    if (complete && states.every((state) => state.headerContent)) {
      const frames = all.reduce((n, i) => n + frameCountOf(i.metadata), 0);
      items.push({
        produces: [{ key: indexKey(series), bytes: indexBytes(images, all, plan) }],
        needs: all.map((i) => i.state.sop),
        savesMs: HEADER_MS * all.length + 0.002 * frames,
        from: all.map(({ state }) => ({ sop: state.sop, content: state.content, headerContent: state.headerContent })),
      });
    }
    const drawable = images.filter((i) => !isVideo(i.metadata) && canDecode(i.dicom, i.state.transferSyntax) === true);
    for (const image of thumbnailImages(images)) if (drawable.includes(image)) items.push(thumbItem(series, image));
    items.push(...volumeItems(series, all, images, plan));
    for (const image of drawable) items.push(...framesItems(image));
    return items;
  }

  return function plan(instances, headers) {
    const bySop = headersBySop(headers);
    const series = new Map();
    for (const state of instances || []) {
      if (state.bytes === "removed" || state.bytes === "failed") continue;
      if (!series.has(state.series)) series.set(state.series, []);
      series.get(state.series).push(state);
    }
    return [...series].flatMap(([uid, states]) => seriesItems(uid, states, bySop));
  };
}
