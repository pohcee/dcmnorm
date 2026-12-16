// The layouts of the prepared assets (formats.js): how `bytes` and `meta` are made, and how the viewer reads them back.
// A reader gives what the decode worker would have given for the file, so whatever draws it is the same code.
//
//   index    one series: {series, instances, volumePlan, slide}, as JSON (UTF-8) of `meta.json` bytes; its arrays of doubles
//            follow at the next multiple of 8 (`meta.numbers` of them, little-endian) and the JSON has {"$f64": [first,
//            count]} where one was; then zeros, up to the size that was planned.
//   thumb    the JPEG the viewer's series list draws, `meta.length` bytes; then zeros.
//   frames   the decoded samples of `meta.count` frames from `meta.first` on, `meta.stride` bytes each with nothing between:
//            uint16 or int16 grey (stored values) or rgba8, little-endian, `meta.width` x `meta.height`.
//   volume   the samples of `meta.texture` (a TextureMeta), slice by slice.

import { headerResult } from "../core/index/header-result.js";
import { asRgba } from "../core/decode/frame-jobs.js";
import { image2dMeta } from "../core/decode/frame-texture.js";

const isColour = (sampleFormat) => sampleFormat === "rgba8";
const bytesOf = (bytes) => (bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));

// `parts` one after the other in a buffer of at least `size` bytes.
function joined(parts, size = 0) {
  const out = new Uint8Array(Math.max(size, parts.reduce((n, part) => n + part.byteLength, 0)));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out.buffer;
}

// ---- index -------------------------------------------------------------------------------------------------------------

const PLAN_VECTORS = ["origin", "rowDir", "colDir", "normalDir", "positions"];
const mapPlan = (plan, fn) =>
  plan ? { ...plan, ...Object.fromEntries(PLAN_VECTORS.map((key) => [key, fn(plan[key])])) } : null;
const aligned = (n) => Math.ceil(n / 8) * 8;

/**
 * -> {meta, bytes} of `series`' index, at least `size` bytes long:
 *   instances    [{sop, size, metadata, frameIndex} | {sop, unreadable: reason}]
 *   volumePlan   {sops, plan} | null: dcmnorm-wasm planVolume's answer over those instances' headers, in that order
 *   slide        {layout, sopByInputIndex} | null: describeWsiLayout's
 */
export function encodeIndex({ series, instances, volumePlan = null, slide = null }, size) {
  const numbers = [];
  let count = 0;
  const plan = volumePlan && { ...volumePlan, plan: mapPlan(volumePlan.plan, (v) => Float64Array.from(v)) };
  const text = JSON.stringify({ series, instances, volumePlan: plan, slide }, (key, value) => {
    if (!(value instanceof Float64Array)) return value;
    numbers.push(value);
    count += value.length;
    return { $f64: [count - value.length, value.length] };
  });
  const json = new TextEncoder().encode(text);
  const doubles = new Uint8Array(joined(numbers.map((v) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength))));
  const padding = new Uint8Array(aligned(json.length) - json.length);
  return { meta: { json: json.length, numbers: count }, bytes: joined([json, padding, doubles], size) };
}

/**
 * An index back: {series, instances, volumePlan, slide}. Each instance is what the worker's header op gives for the file with
 * the host's header ({kind: "dicom", id and path: the SOP Instance UID, size, facts, metadata, frameIndex}) or
 * {kind: "unreadable", id, path, reason}.
 */
export function decodeIndex(meta, buffer) {
  const bytes = bytesOf(buffer);
  const document = JSON.parse(new TextDecoder().decode(bytes.subarray(0, meta.json)));
  const at = aligned(meta.json);
  const numbers = new Float64Array(bytes.slice(at, at + 8 * meta.numbers).buffer);
  const restored = (value) => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value.$f64)) return numbers.slice(value.$f64[0], value.$f64[0] + value.$f64[1]);
    for (const key of Object.keys(value)) value[key] = restored(value[key]);
    return value;
  };
  const instances = document.instances.map((instance) => {
    const item = { id: instance.sop, path: instance.sop, size: instance.size };
    if (instance.unreadable) return { id: item.id, path: item.path, kind: "unreadable", reason: instance.unreadable };
    return { ...headerResult(item, instance.metadata), frameIndex: restored(instance.frameIndex) };
  });
  const planned = document.volumePlan;
  return {
    series: document.series,
    instances,
    volumePlan: planned && { ...planned, plan: mapPlan(planned.plan, (v) => Array.from(restored(v))) },
    slide: restored(document.slide),
  };
}

// ---- thumb -------------------------------------------------------------------------------------------------------------

/** -> {meta, bytes} of a render result {mimeType, width, height, dataBytes}, at least `size` bytes long. */
export function encodeThumb({ mimeType, width, height, dataBytes }, size) {
  return { meta: { mimeType, width, height, length: dataBytes.length }, bytes: joined([dataBytes], size) };
}

/** {mimeType, width, height, dataBytes}: what the viewer's render of it gives. */
export function decodeThumb(meta, buffer) {
  const { mimeType, width, height, length } = meta;
  return { mimeType, width, height, dataBytes: bytesOf(buffer).subarray(0, length) };
}

// ---- frames ------------------------------------------------------------------------------------------------------------

/**
 * -> {meta, bytes} of consecutive frames from their `frame` results. A colour frame is stored as RGBA8. What the texture
 * export says of a frame of its own (a Modality LUT, an ICC profile: route "legacy") can't be had from the index: it is kept
 * in `meta.textures`.
 */
export function encodeFrames(first, results) {
  const frames = results.map(asRgba);
  const { width, height, sampleFormat, dataBytes } = frames[0];
  const stride = dataBytes.byteLength;
  if (frames.some((f) => f.sampleFormat !== sampleFormat || f.dataBytes.byteLength !== stride || f.width !== width)) {
    throw Object.assign(new Error("the frames differ in size or sample format"), { code: "DV_DATA_DAMAGED" });
  }
  const meta = { first, count: frames.length, width, height, sampleFormat, stride };
  if (!isColour(sampleFormat)) {
    meta.storedMin = frames.map((f) => f.storedMin);
    meta.storedMax = frames.map((f) => f.storedMax);
  }
  if (frames.some((f) => f.route === "legacy")) {
    const texture = (f) => ({ ...f.texture, sampleFormat, payloadBytesRaw: stride, payloadBytesStored: stride });
    meta.textures = frames.map((f) => (f.route === "legacy" ? texture(f) : null));
  }
  return { meta, bytes: joined(frames.map((f) => f.dataBytes)) };
}

function placeOf(meta, frameIndex) {
  const at = frameIndex - meta.first;
  if (!Number.isInteger(at) || at < 0 || at >= meta.count) throw new Error(`frame ${frameIndex} is not in this slab`);
  return at;
}

/** [offset, length] of one frame in the asset's bytes: all that has to be read to show it. */
export const frameRange = (meta, frameIndex) => [placeOf(meta, frameIndex) * meta.stride, meta.stride];

/**
 * One frame, from the bytes of its frameRange: the decode worker's FrameResult, with `route` "prepared" (or "legacy" where
 * the frame carries its export's texture, as there). `values`: its file's FrameValues (the index's frameIndex.values).
 */
export function decodeFrame(meta, frameIndex, buffer, { values = null } = {}) {
  const at = placeOf(meta, frameIndex);
  const dataBytes = bytesOf(buffer);
  if (dataBytes.byteLength !== meta.stride) {
    throw new Error(`a frame of this slab has ${meta.stride} bytes, not ${dataBytes.byteLength}`);
  }
  const own = meta.textures && meta.textures[at];
  const { width, height, sampleFormat } = meta;
  const result = { frameIndex, route: own ? "legacy" : "prepared", width, height, sampleFormat, dataBytes };
  if (meta.storedMin) Object.assign(result, { storedMin: meta.storedMin[at], storedMax: meta.storedMax[at] });
  result.texture = own ? { ...own } : image2dMeta(result, { values, frameIndex });
  return result;
}

// ---- volume ------------------------------------------------------------------------------------------------------------

/** -> {meta, bytes} of volumeTexture's result. As JSON gives it back: a direction's -0 is 0. */
export function encodeVolume({ texture, dataBytes, dataParts }) {
  return { meta: { texture: JSON.parse(JSON.stringify(texture)) }, bytes: joined(dataParts || [dataBytes]) };
}

/** {texture, dataBytes}: what the viewer's volume request gives, with the file's own window. */
export const decodeVolume = (meta, buffer) => ({ texture: { ...meta.texture }, dataBytes: bytesOf(buffer) });
