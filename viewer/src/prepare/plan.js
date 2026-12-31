// What of a study is worth preparing (docs/viewer-host-contract.md 5.1), from the instances' state and headers alone:
// no file is read. The rules of what the viewer asks for are the viewer's (viewer-core, volume-texture.js,
// frame-jobs.js), and a volume's geometry and size are dcmnorm-wasm's.
//
// Left out, because the viewer has nothing to gain from them or never asks for them:
// - frames that take no longer to decode than a stored copy takes to read (DECODE_MS_PER_MB): uncompressed ones above
//   all, in a deflated file too, and RLE and 8-bit JPEG, but for a colour JPEG cine (frameDecodeMsPerMb: it and 12-bit
//   grey JPEG extended are stored);
// - frames the viewer doesn't draw from a texture: an image with an overlay plane;
// - the tiles of a whole slide image: the viewer reads the few it shows;
// - videos, whole: their decoder's place in a stream is a state of one build of dcmnorm-wasm, and nothing says its size
//   before the file is read;
// - a volume that is its slices in order (its frames are), unless the host asks for the series' MPR volume (`volumes`);
// - whatever dcmnorm-wasm has no decoder for, and instances that are removed or failed.

import viewerCore from "../core/viewer-core/index.js";
import { WSI_SOP_CLASS_UID, instanceOrderValue, isReportInCapture, seriesPictures, setFields, viewFields } from "../core/viewer-core/series-parts.js";
import { bySopFile, coded, fitDimensionsToViewport, frameCountOf } from "../core/decode/frame-jobs.js";
import { checkVolumeBytes, checkVolumeImages } from "../core/decode/volume-texture.js";
import { canDecodeWith, transferSyntaxOf, valueOf } from "./can-decode.js";
import { withFinishedSize } from "../core/decode/volume-size.js";
import { MAX_FRAMES, THUMB_VIEWPORT, framesKey, indexKey, thumbBytes, thumbKey, volumeKey } from "./formats.js";
import { frameDecodeMsPerMb, frameSlabs, isVideo, storedVolume, volumesAskedFor } from "./series-assets.js";

const VC = viewerCore;
const MIB = 1024 * 1024;

const READ_MS_PER_MB = 1;
// The transfer syntaxes whose frames are in the file as they are: implicit, explicit, big endian, encapsulated.
const NATIVE = new Set(["", ".1", ".2", ".1.98"].map((end) => `1.2.840.10008.1.2${end}`));
// Opening an instance: its header and frame index.
const HEADER_MS = 4;
// A render around its frame's decode.
const RENDER_MS = 8;
const RESAMPLE_MS_PER_MB = 12;

// The most slabs of one item: what an abandoned run has to do again.
const SLABS_PER_ITEM = 4;

// The memory of a thumbnail beside its frame's, and how many times the frame is held (as stored, decoded, as RGB).
const RENDER_MEMORY = 32 * MIB;
const RENDER_COPIES = 4;
// The bytes a sample of a volume takes while it is finished: its frame's, the stack's and the f32 it is computed in.
const FINISH_BYTES = 2 + 2 + 4;
const DESHEAR_BYTES = 4; // the deshearing writes another grid

// The fewest bytes of a file that a frame compressed by one of the codecs above can take: a fragment and its headers.
const MIN_CODED_FRAME_BYTES = 32;
const MAX_SIDE = 65535;

// ---- headers --------------------------------------------------------------------------------------------------------

// The flat metadata viewer-core's rules read, of an instance's DICOM JSON.
const FACTS = Object.freeze({
  Rows: "00280010",
  Columns: "00280011",
  NumberOfFrames: "00280008",
  SamplesPerPixel: "00280002",
  PhotometricInterpretation: "00280004",
  BitsAllocated: "00280100",
  OverlayRows: "60000010",
  ImageLaterality: "00200062",
  Laterality: "00200060",
  ViewPosition: "00185101",
  InstanceNumber: "00200013",
  TotalPixelMatrixColumns: "00480006",
  TotalPixelMatrixRows: "00480007",
  ValueType: "0040A040",
});
const CONTENT_SEQUENCE = "0040A730";
const IMAGE_TYPE = "00080008";
// What tells the place of an image and its set (series-sets.js).
const SET_FACTS = Object.freeze({
  Modality: "00080060",
  ImageType: IMAGE_TYPE,
  ImageOrientationPatient: "00200037",
  ImagePositionPatient: "00200032",
  PixelSpacing: "00280030",
  FrameOfReferenceUID: "00200052",
  DiffusionBValue: "00189087",
  SequenceName: "00180024",
  EchoTime: "00180081",
  InversionTime: "00180082",
  FlipAngle: "00181314",
  KVP: "00180060",
  ConvolutionKernel: "00181210",
});

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// `fn()`, or `fallback` when it fails: what can't be worked out of one instance is that one's matter.
function attempt(fn, fallback = null) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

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
  if (dicom[CONTENT_SEQUENCE]) out.ContentSequence = dicom[CONTENT_SEQUENCE].Value;
  if (out.NumberOfFrames === undefined && state.frames > 1) out.NumberOfFrames = state.frames;
  return out;
}

const isSide = (value) => Number.isInteger(Number(value)) && value > 0 && value <= MAX_SIDE;
const hasSize = ({ Rows, Columns }) => isSide(Rows) && isSide(Columns);

// The frames of an instance, 0 when its header says more than its file can hold or than anything has.
function framesOf(state, metadata) {
  const frames = frameCountOf(metadata);
  if (frames === 1) return 1;
  if (!(frames <= MAX_FRAMES)) return 0;
  if (!(state.size > 0)) return frames;
  return frames * leastFrameBytes(metadata) <= state.size ? frames : 0;
}

// The fewest bytes a frame takes in the file; 0 where nothing is known of it (deflated whole, a video).
function leastFrameBytes(metadata) {
  const ts = metadata.TransferSyntaxUID;
  if (frameDecodeMsPerMb(metadata) !== undefined) return MIN_CODED_FRAME_BYTES;
  if (!NATIVE.has(ts) || !hasSize(metadata)) return 0;
  const subsampled = /_42[02]/.test(String(metadata.PhotometricInterpretation));
  const samples = subsampled ? 1.5 : Number(metadata.SamplesPerPixel) || 1;
  return Math.floor((metadata.Rows * metadata.Columns * samples * (Number(metadata.BitsAllocated) || 8)) / 8);
}

/** `headers` as a Map by SOP: an iterable of {sop, dicom} (what a handle's headers() gives), or an object by SOP. */
export function headersBySop(headers) {
  if (headers instanceof Map) return headers;
  if (headers && typeof headers[Symbol.iterator] === "function") {
    return new Map(Array.from(headers, ({ sop, dicom }) => [sop, dicom]));
  }
  return new Map(Object.entries(headers || {}));
}

const isImage = (image) => VC.isRenderableImageInstance(image) && !image.metadata.EncapsulatedDocument && !isReportInCapture(image.metadata);
const isSlideImage = (image) => image.state.sopClass === WSI_SOP_CLASS_UID;

/** `from` of what is made of these instances' pixels and image attributes: their files, whatever the header says. */
const contentOf = (images) => images.map(({ state }) => ({ sop: state.sop, content: state.content }));

// ---- thumb ----------------------------------------------------------------------------------------------------------

// The images as the rule of the viewer's series list takes them (series-parts.js).
const listed = (image) => {
  const { metadata: m, dicom } = image;
  const type = isObject(dicom[IMAGE_TYPE]) ? dicom[IMAGE_TYPE].Value : null;
  return {
    image,
    sopClassUID: m.SOPClassUID,
    InstanceNumber: m.InstanceNumber,
    numberOfFrames: m.NumberOfFrames,
    imageType: Array.isArray(type) ? type : "",
    totalPixelMatrixColumns: m.TotalPixelMatrixColumns,
    totalPixelMatrixRows: m.TotalPixelMatrixRows,
    columns: m.Columns,
    rows: m.Rows,
    ...viewFields(m),
    setFields: setFields({ ...m, ...Object.fromEntries(Object.entries(SET_FACTS).map(([key, tag]) => [key, isObject(dicom[tag]) ? dicom[tag].Value : null])) }),
  };
};

// The pictures that stand for a series in that list: one for each part it shows the series as.
function picturesOf(images) {
  const list = images.map(listed).sort((a, b) => instanceOrderValue(a, 0) - instanceOrderValue(b, 0));
  return seriesPictures(list).map((entry) => entry.image);
}

// ---- volume ---------------------------------------------------------------------------------------------------------

// What planVolume reads of a header.
const GEOMETRY_TAGS = [
  "00080060", "0020000D", "0020000E", "00200032", "00200037", "00200052", "00180050", "00180088", "00280004",
  "00280008", "00280010", "00280011", "00280030", "3004000C", "52009229", "52009230",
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
  if (!images.every((image) => image.frames && hasSize(image.metadata))) return null;
  return attempt(() => {
    checkVolumeImages(images.map((i) => i.metadata), { isVideo, maxBytes });
    return withFinishedSize(wasm, wasm.planVolume(images.map((image) => geometryHeader(wasm, image))));
  });
}

// ---- index ----------------------------------------------------------------------------------------------------------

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

// The size an index is padded to. Its JSON has each element once, as the DICOM JSON does, with a keyword for a tag and
// a vr; an element left out of that is a reference in it. Besides: the frame index, the volume plan and the slide's
// layout.
function indexBytes(images, all, plan) {
  let bytes = 2048;
  for (const { dicom, frames } of all) {
    const header = Math.ceil(1.05 * utf8.encode(JSON.stringify(dicom)).length) + 90 * leftOutCount(dicom);
    bytes += header + 1400 + 48 * frames;
  }
  if (plan) bytes += 60 * plan.depth;
  if (images.length && images.every(isSlideImage)) bytes += 1500 * images.length;
  return Math.ceil(bytes / 4096) * 4096;
}

// ---- the plan -------------------------------------------------------------------------------------------------------

/**
 * createPlanner(wasm, {maxVolumeBytes}) -> plan(instances, headers, listing?, {volumes}?) -> PrepareItem[]:
 * {produces: [{key, bytes}], needs, savesMs, memoryBytes?, size?, from}. `from` is the assets' own (what they are made
 * of, as the instances' state says it now), `memoryBytes` what making it takes, `size` a volume's. Of each series in
 * turn: its index, its thumbnails, its volume and its frames. The index and the volume are of the whole series, so they
 * are left out until `listing` is "complete" and every instance of it has its header: plan again when there are more.
 * An instance that failed or was removed isn't in them; when it arrives later, the same keys are planned with another
 * `from`. `volumes` (volumesAskedFor): the series whose MPR volume is asked for, also where it is its slices in order.
 */
export function createPlanner(wasm, { maxVolumeBytes }) {
  const canDecode = canDecodeWith(wasm);

  function framesItems(image) {
    const { state, metadata } = image;
    const rate = frameDecodeMsPerMb(metadata, image.frames);
    const slabs = frameSlabs(metadata, image.frames).map(({ first, count, bytes }) => ({
      key: framesKey(state.sop, first, count),
      bytes,
    }));
    const items = [];
    for (let i = 0; i < slabs.length; i += SLABS_PER_ITEM) {
      const produces = slabs.slice(i, i + SLABS_PER_ITEM);
      const bytes = produces.reduce((n, p) => n + p.bytes, 0);
      const savesMs = (rate - READ_MS_PER_MB) * (bytes / MIB);
      items.push({ produces, needs: [state.sop], savesMs, from: contentOf([image]) });
    }
    return items;
  }

  function thumbItem(series, image) {
    const { state, metadata } = image;
    const { Rows, Columns } = metadata;
    const { width, height } = fitDimensionsToViewport(Columns, Rows, THUMB_VIEWPORT.width, THUMB_VIEWPORT.height);
    const colour = VC.isColorInstance(metadata);
    const frameBytes = Number(Rows) * Number(Columns) * (colour ? 4 : 2);
    return {
      produces: [{ key: thumbKey(series, state.sop), bytes: thumbBytes(width, height, colour) }],
      needs: [state.sop],
      savesMs: RENDER_MS + (frameDecodeMsPerMb(metadata) || READ_MS_PER_MB) * (frameBytes / MIB),
      memoryBytes: RENDER_MEMORY + RENDER_COPIES * frameBytes,
      from: contentOf([image]),
    };
  }

  // A volume that isn't its slices in order; one that is (its frames) only when the host asks for the series' MPR volume
  // (`ordinary`): then MPR opens on it with nothing to build.
  function volumeItems(series, all, images, plan, ordinary) {
    if (!plan) return [];
    const stored = storedVolume(plan, { ordinary });
    if (!stored) return [];
    // An inverted one (MONOCHROME1) is never taken (isVolumeOfPlan): it isn't made only for the slices to be in order.
    if (stored.ordinary && images.some((image) => String(image.metadata.PhotometricInterpretation || "").trim() === "MONOCHROME1")) return [];
    const { targetMaxDim } = stored;
    const voxels = plan.width * plan.height * plan.depth;
    // 4 bytes a voxel: what is held while it is made, its source (decoded frames, or the finished volume) and the volume.
    checkVolumeBytes(voxels, 4, maxVolumeBytes);
    const [width, height, depth] = stored.size;
    const bytes = width * height * depth * 2;
    // Each image's decode rate as its frames are ranked (a 12-bit grey JPEG extended slice's too), else the read rate.
    const rateOf = (image) => frameDecodeMsPerMb(image.metadata, 1) || READ_MS_PER_MB;
    const rate = images.reduce((most, image) => Math.max(most, rateOf(image)), 0);
    const grid = plan.needsDeshear ? stored.whole.reduce((n, side) => n * side) * DESHEAR_BYTES : 0;
    return [{
      produces: [{ key: volumeKey(series, targetMaxDim), bytes }],
      needs: all.map((i) => i.state.sop),
      // In order: its frames are decoded and put side by side (the decoded frames and the volume are held at once).
      savesMs: (rate + (stored.ordinary ? READ_MS_PER_MB : RESAMPLE_MS_PER_MB)) * ((voxels * 2) / MIB),
      memoryBytes: stored.ordinary ? 2 * bytes + RENDER_MEMORY : voxels * FINISH_BYTES + grid + bytes,
      size: { width, height, depth },
      from: contentOf(all),
    }];
  }

  function indexItem(series, all, images, plan) {
    const frames = all.reduce((n, i) => n + i.frames, 0);
    return {
      produces: [{ key: indexKey(series), bytes: indexBytes(images, all, plan) }],
      needs: all.map((i) => i.state.sop),
      savesMs: HEADER_MS * all.length + 0.002 * frames,
      from: all.map(({ state: { sop, content, headerContent } }) => ({ sop, content, headerContent })),
    };
  }

  function recordOf(state, dicom) {
    if (!isObject(dicom)) return null;
    const metadata = metadataOf(state, dicom);
    return { state, dicom, metadata, frames: framesOf(state, metadata) };
  }

  function seriesItems(series, states, headers, isListed, isAsked) {
    const all = states
      .map((state) => attempt(() => recordOf(state, headers.get(state.sop))))
      .filter(Boolean)
      .sort((a, b) => bySopFile(a.state.sop, b.state.sop));
    const images = all.filter((image) => attempt(() => isImage(image), false));
    const complete = isListed && all.length === states.length;
    const plan = complete ? volumePlanOf(wasm, images, maxVolumeBytes) : null;
    const items = [];
    const add = (make) => {
      for (const item of attempt(make, [])) items.push(item);
    };
    if (complete && states.every((state) => state.headerContent)) add(() => [indexItem(series, all, images, plan)]);
    const isDrawable = (i) =>
      hasSize(i.metadata) && !isVideo(i.metadata) && canDecode(i.dicom, i.state.transferSyntax) === true;
    const drawable = new Set(images.filter((image) => attempt(() => isDrawable(image), false)));
    for (const image of attempt(() => picturesOf(images), [])) {
      if (drawable.has(image)) add(() => [thumbItem(series, image)]);
    }
    if (images.every((image) => drawable.has(image))) add(() => volumeItems(series, all, images, plan, isAsked(series)));
    for (const image of drawable) add(() => framesItems(image));
    return items;
  }

  return function plan(instances, headers, listing, { volumes } = {}) {
    const bySop = headersBySop(headers);
    const isAsked = volumesAskedFor(volumes);
    const series = new Map();
    for (const state of instances || []) {
      if (state.bytes === "removed" || state.bytes === "failed") continue;
      if (!series.has(state.series)) series.set(state.series, []);
      series.get(state.series).push(state);
    }
    return [...series].flatMap(([uid, states]) => seriesItems(uid, states, bySop, listing === "complete", isAsked));
  };
}
