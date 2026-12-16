// The layouts of the prepared assets (formats.js): how `bytes` and `meta` are made, and how the viewer reads them back.
// A reader gives what the decode worker would have given for the file, so whatever draws it is the same code. Each
// checks the bytes against what `meta` says of them, and `meta` itself: an asset that was cut short or damaged is
// refused with DV_ASSET_INVALID, and the viewer makes its own.
//
//   index    one series: {series, instances, volumePlan, slide}, as JSON (UTF-8) of `meta.json` bytes; its arrays of
//            doubles follow at the next multiple of 8 (`meta.numbers` of them, little-endian) and the JSON has {"$f64":
//            [first, count]} where one was; then zeros, up to the size that was planned: `meta.size` in all.
//   thumb    the JPEG the viewer's series list draws, `meta.length` bytes; then zeros: `meta.size` in all.
//   frames   the decoded samples of `meta.count` frames from `meta.first` on, `meta.stride` bytes each with nothing
//            between: uint16 or int16 grey (stored values) or rgba8, little-endian, `meta.width` x `meta.height`.
//   volume   the samples of `meta.texture` (a TextureMeta), slice by slice.

import { headerResult } from "../core/index/header-result.js";
import { asRgba, coded } from "../core/decode/frame-jobs.js";
import { frameValuesAt, image2dMeta } from "../core/decode/frame-texture.js";
import { ASSET_INVALID, DATA_DAMAGED } from "../errors.js";
import { THUMB_VIEWPORT } from "./formats.js";

// The bytes of a sample, or of a colour pixel.
const SAMPLE_BYTES = { uint16: 2, int16: 2, rgba8: 4 };
// A thumbnail's side is at most its viewport's.
const MAX_THUMB_SIDE = Math.max(THUMB_VIEWPORT.width, THUMB_VIEWPORT.height);
const isColour = (sampleFormat) => sampleFormat === "rgba8";

// ---- checks ---------------------------------------------------------------------------------------------------------

const invalid = (why) => coded(ASSET_INVALID, `the prepared asset can't be used: ${why}`);
const need = (ok, why) => {
  if (!ok) throw invalid(why);
};
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value > 0;
const isIndex = (value) => Number.isSafeInteger(value) && value >= 0;

function bytesOf(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  need(bytes instanceof ArrayBuffer, "there are no bytes");
  return new Uint8Array(bytes);
}

// The sample format and the size of `depth` images, against the bytes they take.
function needImages({ sampleFormat, width, height }, depth, size) {
  need(Object.hasOwn(SAMPLE_BYTES, sampleFormat), "its sample format is unknown");
  need([width, height, depth].every(isCount), "it has no size");
  const expected = width * height * depth * SAMPLE_BYTES[sampleFormat];
  need(expected === size, `${width}x${height}x${depth} of ${sampleFormat} take ${expected} bytes, not ${size}`);
}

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

// ---- index ----------------------------------------------------------------------------------------------------------

const PLAN_VECTORS = ["origin", "rowDir", "colDir", "normalDir", "positions"];
const mapPlan = (plan, fn) => ({ ...plan, ...Object.fromEntries(PLAN_VECTORS.map((key) => [key, fn(plan[key])])) });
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
  const bytes = joined([json, padding, doubles], size);
  return { meta: { json: json.length, numbers: count, size: bytes.byteLength }, bytes };
}

// `value` with its arrays of doubles in place again, out of `numbers` ({all, used}).
function restored(value, numbers) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value.$f64)) {
    const [first, count] = value.$f64;
    need(isIndex(first) && isIndex(count) && first + count <= numbers.all.length, "it names numbers it hasn't got");
    numbers.used += count;
    return numbers.all.slice(first, first + count);
  }
  for (const key of Object.keys(value)) value[key] = restored(value[key], numbers);
  return value;
}

function decodeInstance(instance, numbers) {
  need(isObject(instance) && typeof instance.sop === "string", "an instance has no name");
  const item = { id: instance.sop, path: instance.sop, size: instance.size };
  if (instance.unreadable) return { id: item.id, path: item.path, kind: "unreadable", reason: instance.unreadable };
  need(isObject(instance.metadata), "an instance has no metadata");
  const result = headerResult(item, instance.metadata);
  need(result.kind === "dicom", "an instance has no study or series");
  return { ...result, frameIndex: restored(instance.frameIndex, numbers) };
}

/**
 * An index back: {series, instances, volumePlan, slide}. Each instance is what the worker's header op gives for the
 * file with the host's header ({kind: "dicom", id and path: the SOP Instance UID, size, facts, metadata, frameIndex})
 * or {kind: "unreadable", id, path, reason}.
 */
export function decodeIndex(meta, buffer) {
  const bytes = bytesOf(buffer);
  need(isObject(meta) && isCount(meta.json) && isIndex(meta.numbers) && isCount(meta.size), "its meta is no index's");
  need(meta.size === bytes.byteLength, `it has ${bytes.byteLength} bytes, not ${meta.size}`);
  const at = aligned(meta.json);
  need(at + 8 * meta.numbers <= meta.size, "its meta says more than it holds");
  const numbers = { all: new Float64Array(bytes.slice(at, at + 8 * meta.numbers).buffer), used: 0 };
  try {
    const document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, meta.json)));
    const { series, volumePlan: planned, slide } = document;
    need(typeof series === "string" && Array.isArray(document.instances), "it has no series or instances");
    const instances = document.instances.map((instance) => decodeInstance(instance, numbers));
    const plan = planned && mapPlan(planned.plan, (v) => Array.from(restored(v, numbers)));
    need(!planned || Array.isArray(planned.sops), "its volume plan names no instances");
    const layout = restored(slide, numbers);
    need(numbers.used === meta.numbers, "its numbers are not the ones its meta says");
    return { series, instances, volumePlan: planned && { ...planned, plan }, slide: layout };
  } catch (error) {
    throw error.code === ASSET_INVALID ? error : invalid(error.message);
  }
}

// ---- thumb ----------------------------------------------------------------------------------------------------------

/** -> {meta, bytes} of a render result {mimeType, width, height, dataBytes}, at least `size` bytes long. */
export function encodeThumb({ mimeType, width, height, dataBytes }, size) {
  const bytes = joined([dataBytes], size);
  return { meta: { mimeType, width, height, length: dataBytes.length, size: bytes.byteLength }, bytes };
}

/** {mimeType, width, height, dataBytes}: what the viewer's render of it gives. */
export function decodeThumb(meta, buffer) {
  const bytes = bytesOf(buffer);
  need(isObject(meta), "it has no meta");
  const { mimeType, width, height, length, size } = meta;
  need(mimeType === "image/jpeg", "it is no JPEG");
  need(size === bytes.byteLength, `it has ${bytes.byteLength} bytes, not ${size}`);
  need([width, height, length].every(isCount) && length <= size, "its meta is no thumbnail's");
  need(width <= MAX_THUMB_SIDE && height <= MAX_THUMB_SIDE, "it is larger than a thumbnail");
  const dataBytes = bytes.subarray(0, length);
  const isMarker = (at, code) => dataBytes[at] === 0xff && dataBytes[at + 1] === code;
  need(isMarker(0, 0xd8) && isMarker(length - 2, 0xd9), "its JPEG has no start or no end");
  return { mimeType, width, height, dataBytes };
}

// ---- frames ---------------------------------------------------------------------------------------------------------

/**
 * -> {meta, bytes} of consecutive frames from their `frame` results. A colour frame is stored as RGBA8. What the
 * texture export says of a frame of its own (a Modality LUT, an ICC profile: route "legacy") can't be had from the
 * index: it is kept in `meta.textures`.
 */
export function encodeFrames(first, results) {
  const frames = results.map(asRgba);
  const { width, height, sampleFormat, dataBytes } = frames[0];
  const stride = dataBytes.byteLength;
  const differs = (f) => f.sampleFormat !== sampleFormat || f.dataBytes.byteLength !== stride || f.width !== width;
  if (frames.some(differs)) throw coded(DATA_DAMAGED, "the frames differ in size or sample format");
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

// The place of a frame in the slab, whose meta is checked for it.
function placeOf(meta, frameIndex) {
  need(isObject(meta) && isIndex(meta.first) && isCount(meta.count), "its meta is no slab's");
  needImages(meta, 1, meta.stride);
  const at = frameIndex - meta.first;
  need(isIndex(at) && at < meta.count, `frame ${frameIndex} is not in this slab`);
  const each = (list, ok) => Array.isArray(list) && list.length === meta.count && ok(list[at]);
  if (!isColour(meta.sampleFormat)) {
    need(each(meta.storedMin, Number.isFinite) && each(meta.storedMax, Number.isFinite), "it has no stored range");
  }
  need(meta.textures === undefined || each(meta.textures, (t) => t === null || isObject(t)), "its textures are none");
  return at;
}

/**
 * [offset, length] of one frame in the asset's bytes: all that has to be read to show it. With `size`, the asset's
 * length as it is stored, one that isn't what the meta says is refused before anything is read.
 */
export function frameRange(meta, frameIndex, size) {
  const at = placeOf(meta, frameIndex);
  const expected = meta.count * meta.stride;
  need(size === undefined || size === expected, `it has ${size} bytes, not ${expected}`);
  return [at * meta.stride, meta.stride];
}

/**
 * One frame, from the bytes of its frameRange: the decode worker's FrameResult, with `route` "prepared" (or "legacy"
 * where the frame carries its export's texture, as there). `values`: its file's FrameValues (the index's
 * frameIndex.values), which a grey frame without a texture of its own can't be shown without.
 */
export function decodeFrame(meta, frameIndex, buffer, { values = null } = {}) {
  const at = placeOf(meta, frameIndex);
  const dataBytes = bytesOf(buffer);
  const { width, height, sampleFormat, stride } = meta;
  need(dataBytes.byteLength === stride, `a frame of this slab has ${stride} bytes, not ${dataBytes.byteLength}`);
  const own = meta.textures && meta.textures[at];
  const result = { frameIndex, route: own ? "legacy" : "prepared", width, height, sampleFormat, dataBytes };
  if (!isColour(sampleFormat)) {
    Object.assign(result, { storedMin: meta.storedMin[at], storedMax: meta.storedMax[at] });
    const { slope, intercept } = frameValuesAt(values, frameIndex) || {};
    const hasValues = typeof slope === "number" && typeof intercept === "number";
    need(own || hasValues, `frame ${frameIndex} came without values`);
  }
  result.texture = own ? { ...own } : image2dMeta(result, { values, frameIndex });
  return result;
}

// ---- volume ---------------------------------------------------------------------------------------------------------

/** -> {meta, bytes} of volumeTexture's result. As JSON gives it back: a direction's -0 is 0. */
export function encodeVolume({ texture, dataBytes, dataParts }) {
  return { meta: { texture: JSON.parse(JSON.stringify(texture)) }, bytes: joined(dataParts || [dataBytes]) };
}

/** {texture, dataBytes}: what the viewer's volume request gives, with the file's own window. */
export function decodeVolume(meta, buffer) {
  const dataBytes = bytesOf(buffer);
  need(isObject(meta) && isObject(meta.texture) && meta.texture.contentKind === "volume", "its meta is no volume's");
  needImages(meta.texture, meta.texture.depth, dataBytes.byteLength);
  return { texture: { ...meta.texture }, dataBytes };
}
