// The prepared assets of one open study (docs/viewer-host-contract.md 5): asked of the host's store, checked, and offered
// to it when the viewer had to make something itself. An asset is only ever a quicker way to what the file gives, so
// whatever is wrong with one, or with the store, it is as if there were none.
//
// What is checked of an asset before it is used: its format; that its `from` names, as a whole, the instances it is asked
// for with the content (an index: and the header) that they have now, every one of them with all its bytes there; its bytes
// against its meta (assets.js); and what it shows against the instance's own header, a volume against its plan. `from`
// again once its bytes have been read: the study may have changed meanwhile. What the viewer shows is of one version of an instance
// (storage-source.js), so an asset used a moment before its instance is replaced goes with everything else that was drawn.
// What is held of an instance that was replaced, taken back or removed goes as well (letGo), whatever content the next bytes
// come with.
//
// What isn't there is asked for again after `again` ms: the host may be making it. A store that doesn't give a frame or a
// thumbnail, found and read, within `prepared` ms holds nothing up: the file is taken, and nothing is asked of the store
// for QUIET_MS. A volume is read in pieces, and each has that long.

import viewerCore from "../viewer-core/index.js";
import { readRange } from "../providers/worker-readable.js";
import {
  decodeFrame, decodeIndex, decodeThumb, decodeVolume, checkVolume, encodeFrames, encodeIndex, encodeThumb, encodeVolume, frameRange,
} from "../../prepare/assets.js";
import { FORMATS, framesKey, indexKey, thumbBytes, thumbKey, volumeKey } from "../../prepare/formats.js";

const VC = viewerCore;

const QUIET_MS = 5000;
const MOST_KNOWN = 4096; // answers of the store that are remembered
// What is kept for the store at a time, as bytes of samples; more than that is not offered.
const MOST_OFFERED_BYTES = 256 * 1024 * 1024;
// A store that declines this many of a kind one after the other is offered no more of them.
const MOST_DECLINED = 8;
const BUSY_MS = 100;
const VOLUME_PIECE_BYTES = 16 * 1024 * 1024;
// A timer that comes this late says that the page was busy, not that the store was slow: what came meanwhile is heard first.
const LATE_TIMER_MS = 50;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isAbout = (from, sops) => from.some((f) => !!f && sops.has(f.sop));
const nameOf = ({ kind, uid, params }) => [kind, uid, params === undefined ? "" : params].join("\n");

/**
 * What an asset of these catalog entries says it is made of, as of now: [{sop, content, headerContent?}], or null while one
 * of them isn't all there or the host doesn't say what its content is. `header`: the asset has header values in it.
 */
export function fromOf(entries, { header = false } = {}) {
  const out = [];
  for (const { sop, state } of entries) {
    if (state.bytes !== "complete" || !state.content) return null;
    if (header && (state.header !== "ready" || !state.headerContent)) return null;
    out.push(header ? { sop, content: state.content, headerContent: state.headerContent } : { sop, content: state.content });
  }
  return out.length ? out : null;
}

/** Whether `from` names the same instances as `now` (fromOf), no more and no fewer, each with the same content. */
export function sameFrom(from, now) {
  if (!Array.isArray(from) || !now || from.length !== now.length) return false;
  const named = new Map(from.map((f) => [f && f.sop, f]));
  return named.size === now.length && now.every(({ sop, content, headerContent }) => {
    const f = named.get(sop);
    return !!f && f.content === content && (headerContent === undefined || f.headerContent === headerContent);
  });
}

async function sizeOf(readable) {
  if (readable.kind === "file") return readable.file.size;
  if (readable.kind === "opfs") return (await readable.handle.getFile()).size;
  return readable.kind === "bytes" ? readable.bytes.byteLength : readable.size;
}

// Whether a slab's meta is of images as `metadata` has them.
function isFrameOf({ sampleFormat, width, height, textures }, metadata) {
  if ((sampleFormat === "rgba8") !== VC.isColorInstance(metadata) || width !== Number(metadata.Columns) || height !== Number(metadata.Rows)) return false;
  // Stored values are as the header says they are; what an export made of them (`textures`) is its own.
  const isExport = Array.isArray(textures) && textures.some(Boolean);
  return sampleFormat === "rgba8" || isExport || (sampleFormat === "int16") === (Number(metadata.PixelRepresentation) === 1);
}

// `promise`'s value, or `otherwise` once `ms` have gone by.
function orAfter(promise, ms, otherwise) {
  return new Promise((resolve, reject) => {
    let timer;
    const wait = (left) => {
      const due = performance.now() + left;
      timer = setTimeout(() => (performance.now() - due > LATE_TIMER_MS ? wait(LATE_TIMER_MS) : resolve(otherwise)), left);
    };
    wait(Math.max(0, ms));
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const tooSlow = () => Object.assign(new Error("the store didn't give the asset's bytes in time"), { isSlow: true });

export class PreparedAssets {
  /** opts: store (a PreparedStore, or nothing), timing {prepared, again, answer}, isBusy() (nothing is put while it is). */
  constructor({ store, timing, isBusy = () => false }) {
    this.store = store && typeof store === "object" ? store : null;
    this.timing = timing;
    this.isBusy = isBusy;
    this.closed = false;
    /** used: by kind; refused: assets that were there and not fit to use; put: offered; stored: of those, taken. */
    this.stats = { index: 0, thumb: 0, frames: 0, volume: 0, refused: 0, put: 0, stored: 0 };
    this._known = new Map(); // name -> {promise, at (when it was answered), asset, without (sops: about these it is no answer)}
    this._quietUntil = 0;
    /**
     * name -> key: the assets that were passed over at least once, for the store was too slow or was left alone for having been.
     * What they give was then made from the file, also when the store gave it later.
     */
    this.passedOver = new Map();
    this._slabs = new Map(); // name -> a slab whose frames are being collected
    this._queue = []; // {key, name, from, bytes, make}
    this._held = 0; // bytes in _slabs and _queue
    this._done = new Map(); // name -> the `from` that was put last, or was found in the store
    this._declined = new Map(); // kind -> how many in a row
    this._putting = false;
    this._making = null; // the one of _queue whose turn it is
  }

  get canGet() {
    return !this.closed && !!this.store && typeof this.store.get === "function";
  }

  // ---- asking ------------------------------------------------------------------------------------------------------------

  _ask(key, name) {
    const known = { at: null, asset: null, promise: null, without: new Set() };
    const answer = async () => {
      const given = await this.store.get(key, [FORMATS[key.kind]]);
      if (!isObject(given) || given.format !== FORMATS[key.kind] || !isObject(given.meta) || !isObject(given.readable)) return null;
      if (!Array.isArray(given.from)) {
        this._unnamed();
        return null;
      }
      return { name, meta: given.meta, from: given.from, readable: given.readable, size: await sizeOf(given.readable) };
    };
    known.promise = Promise.resolve().then(answer).catch(() => null).then((given) => {
      const asset = given && !isAbout(given.from, known.without) ? given : null;
      Object.assign(known, { asset, at: Date.now() });
      return asset;
    });
    this._known.delete(name);
    this._known.set(name, known);
    if (this._known.size > MOST_KNOWN) this._known.delete(this._known.keys().next().value);
    return known;
  }

  // An asset that doesn't say what it is made of can't be used, whatever it is: said once, for it only makes nothing quicker.
  _unnamed() {
    this.stats.refused += 1;
    if (this._hasWarned) return;
    this._hasWarned = true;
    console.warn("[prepared] the store's get() gave an asset without `from`: it isn't used (docs/viewer-host-contract.md 5.1)");
  }

  _isQuiet() {
    return Date.now() < this._quietUntil;
  }

  _quiet() {
    this._quietUntil = Date.now() + QUIET_MS;
  }

  _passOver(key) {
    if (this.passedOver.size < MOST_KNOWN) this.passedOver.set(nameOf(key), key);
    return null;
  }

  // The store's asset for `key` if it is made of what now() (fromOf, as of when it is called) says, else null.
  // mayQuiet false: a late answer is passed over without the store being let be for every other asset (quiet).
  async _find(key, now, limit, mayQuiet = true) {
    if (!this.canGet || !now()) return null;
    if (this._isQuiet()) return this._passOver(key);
    const name = nameOf(key);
    const fits = (asset) => !!asset && !asset.isBad && sameFrom(asset.from, now());
    let known = this._known.get(name);
    if (known && known.at !== null && !fits(known.asset) && Date.now() - known.at > this.timing.again) known = null;
    if (!known) known = this._ask(key, name);
    const late = {};
    const asset = known.at === null ? await orAfter(known.promise, limit, late) : known.asset;
    if (asset === late) {
      if (mayQuiet) this._quiet();
      return this._passOver(key);
    }
    if (fits(asset)) return asset;
    if (asset && !asset.isBad) this.stats.refused += 1;
    known.asset = null;
    return null;
  }

  // read(asset, left()) -> what the asset gives, or null when there is none to use; left(): the ms of `limit` that are left.
  // inTurn(run): runs the asking when it may. One that turns out to be damaged isn't used again.
  async _use(key, now, read, { limit = this.timing.prepared, inTurn = (run) => run(), mayQuiet = true } = {}) {
    const end = performance.now() + limit;
    const asset = await inTurn(() => this._find(key, now, limit, mayQuiet));
    if (!asset) return null;
    let out = null;
    try {
      out = await read(asset, () => end - performance.now());
    } catch (error) {
      if (error.code === "CANCELLED") throw error; // whoever asked has gone: nothing is wrong with the asset
      if (error.isSlow) {
        if (mayQuiet) this._quiet();
        this._done.set(asset.name, JSON.stringify(asset.from)); // it has this one
        return this._passOver(key);
      }
      asset.isBad = true;
      this._done.delete(asset.name);
      this.stats.refused += 1;
      return null;
    }
    if (this.closed || asset.isBad || !sameFrom(asset.from, now())) return null;
    this._done.set(asset.name, JSON.stringify(now()));
    this.stats[key.kind] += 1;
    return out;
  }

  async _bytes({ readable, size }, limit, offset = 0, length = size) {
    const late = {};
    const bytes = await orAfter(readRange(readable, offset, length), limit, late);
    if (bytes === late) throw tooSlow();
    if (!bytes || bytes.byteLength !== length) throw new Error("the asset can't be read");
    return bytes;
  }

  /** The index of `series` (decodeIndex's), or null, however late. now(): the series' fromOf, with headers. */
  index(series, now) {
    return this._use(indexKey(series), now, async (asset, left) => {
      const index = decodeIndex(asset.meta, await this._bytes(asset, left()));
      const sops = new Set(index.instances.map((i) => i.id));
      if (index.series !== series || sops.size !== asset.from.length || !asset.from.every((f) => sops.has(f.sop))) throw new Error("another series' index");
      return index;
    }, { limit: this.timing.answer });
  }

  /** The picture {mimeType, width, height, dataBytes} of `sop` that stands for `series`, or null. */
  thumb(series, sop, { width, height }, now) {
    return this._use(thumbKey(series, sop), now, async (asset, left) => {
      const thumb = decodeThumb(asset.meta, await this._bytes(asset, left()));
      if (thumb.width !== width || thumb.height !== height) throw new Error("a picture of another size");
      return { ...thumb, dataBytes: thumb.dataBytes.slice() };
    });
  }

  /** Frame k (a FrameResult) out of `slab` ({first, count}) of `sop`, or null. `metadata`, `values`: the instance's. */
  frame(sop, slab, k, { metadata, values }, now) {
    return this._use(framesKey(sop, slab.first, slab.count), now, async (asset, left) => {
      const { meta, size } = asset;
      if (meta.first !== slab.first || meta.count !== slab.count || !isFrameOf(meta, metadata)) throw new Error("other frames");
      const bytes = await this._bytes(asset, left(), ...frameRange(meta, k, size));
      return decodeFrame(meta, k, bytes, { values });
    });
  }

  /**
   * The volume {texture, dataBytes} of `series`, or null. isFit(texture): whether it is the one that was planned. inTurn(read):
   * runs each read of a piece when it may.
   */
  // mayQuiet false: one looked for alongside the build of the same volume, which goes on when the store is slow.
  // onFit(): the store has one that fits, and its bytes are read next.
  volume(series, { targetMaxDim, isFit, mayQuiet = true, onFit = null }, inTurn, now) {
    return this._use(volumeKey(series, targetMaxDim), now, async (asset) => {
      const { meta, size } = asset;
      checkVolume(meta, size);
      if (!isFit(meta.texture)) throw new Error("another volume than the one planned");
      if (onFit) onFit();
      const bytes = new Uint8Array(size);
      for (let at = 0; at < size; at += VOLUME_PIECE_BYTES) {
        const length = Math.min(VOLUME_PIECE_BYTES, size - at);
        bytes.set(await inTurn(() => this._bytes(asset, this.timing.prepared, at, length)), at);
        if (this.closed || asset.isBad || !sameFrom(asset.from, now())) return null;
      }
      return decodeVolume(meta, bytes);
    }, { inTurn, mayQuiet });
  }

  // ---- offering ----------------------------------------------------------------------------------------------------------

  // Whether the store may want `key` made of `from`.
  _wants(key, from) {
    if (this.closed || !this.store || typeof this.store.put !== "function" || !from) return false;
    if ((this._declined.get(key.kind) || 0) >= MOST_DECLINED) return false;
    return this._done.get(nameOf(key)) !== JSON.stringify(from);
  }

  // make() -> {meta, bytes} (or a Promise of them; null: none after all), called when its turn comes. `bytes`: what it keeps.
  _offer(key, from, bytes, make) {
    if (!this._wants(key, from) || this._held + bytes > MOST_OFFERED_BYTES) return;
    this._done.set(nameOf(key), JSON.stringify(from));
    this._held += bytes;
    this._queue.push({ key, from, bytes, make });
    this._pump();
  }

  /** A frame that the viewer decoded: its slab is offered once all its frames have been. */
  offerFrame(sop, slab, k, result, from) {
    const key = framesKey(sop, slab.first, slab.count);
    if (!this._wants(key, from)) return;
    if (slab.count === 1) {
      this._offer(key, from, result.dataBytes.byteLength, () => encodeFrames(k, [result]));
      return;
    }
    const name = nameOf(key);
    let held = this._slabs.get(name);
    if (held && !sameFrom(held.from, from)) held = this._dropSlab(name);
    if (!held) {
      held = { from, results: new Map(), bytes: 0 };
      this._slabs.set(name, held);
    }
    if (held.results.has(k)) return;
    held.results.set(k, result);
    held.bytes += result.dataBytes.byteLength;
    this._held += result.dataBytes.byteLength;
    if (held.results.size === slab.count) {
      this._dropSlab(name);
      const results = [...held.results].sort(([a], [b]) => a - b).map(([, r]) => r);
      this._offer(key, from, held.bytes, () => encodeFrames(slab.first, results));
    }
    while (this._held > MOST_OFFERED_BYTES && this._slabs.size) this._dropSlab(this._slabs.keys().next().value);
  }

  _dropSlab(name) {
    this._held -= this._slabs.get(name).bytes;
    this._slabs.delete(name);
    return undefined;
  }

  offerThumb(series, sop, rendered, isColour, from) {
    const { width, height, dataBytes } = rendered;
    this._offer(thumbKey(series, sop), from, dataBytes.byteLength, () => encodeThumb(rendered, thumbBytes(width, height, isColour)));
  }

  offerVolume(series, targetMaxDim, built, from) {
    const bytes = built.dataParts ? built.dataParts.reduce((n, part) => n + part.byteLength, 0) : built.dataBytes.byteLength;
    this._offer(volumeKey(series, targetMaxDim), from, bytes, () => encodeVolume(built));
  }

  /** make() -> Promise of encodeIndex's input, or null. */
  offerIndex(series, make, from) {
    this._offer(indexKey(series), from, 0, async () => {
      const index = await make();
      return index && encodeIndex(index);
    });
  }

  // One at a time, and none while the reader waits for something.
  async _pump() {
    if (this._putting) return;
    this._putting = true;
    while (this._queue.length && !this.closed) {
      await new Promise((resolve) => setTimeout(resolve, this.isBusy() ? BUSY_MS : 0));
      if (this.closed) break;
      if (this.isBusy() || !this._queue.length) continue; // it may have been let go meanwhile
      const item = this._making = this._queue.shift();
      const { key, from, bytes, make } = item;
      const declined = this._declined.get(key.kind) || 0;
      const made = declined < MOST_DECLINED ? await Promise.resolve().then(make).catch(() => null) : null;
      if (made && !item.isLetGo && !this.closed) {
        this.stats.put += 1;
        const put = Promise.resolve().then(() => this.store.put({ key, format: FORMATS[key.kind], from, ...made })).catch(() => "declined");
        const isStored = (await orAfter(put, this.timing.answer, "declined")) === "stored";
        if (isStored) this.stats.stored += 1;
        if (isStored) this._known.delete(nameOf(key));
        this._declined.set(key.kind, isStored ? 0 : declined + 1);
      }
      this._making = null;
      this._held = Math.max(0, this._held - bytes);
    }
    this._putting = false;
  }

  /**
   * The instances `sops` (a Set) are not what they were, whatever the host calls their content from now on: what the store
   * gave for them, and what was made of them and hasn't been offered yet, is let go.
   */
  letGo(sops) {
    const isOf = (from) => isAbout(from, sops);
    // An answer that is still on its way is none if it turns out to be about one of these (_ask); who comes later asks anew.
    for (const [name, known] of this._known) {
      if (known.at !== null && !(known.asset && isOf(known.asset.from))) continue;
      if (known.at === null) for (const sop of sops) known.without.add(sop);
      else known.asset.isBad = true;
      this._known.delete(name);
    }
    for (const [name, from] of this._done) if (isOf(JSON.parse(from))) this._done.delete(name);
    for (const [name, { from }] of this._slabs) if (isOf(from)) this._dropSlab(name);
    if (this._making && isOf(this._making.from)) this._making.isLetGo = true;
    const gone = this._queue.filter(({ from }) => isOf(from));
    this._held -= gone.reduce((n, { bytes }) => n + bytes, 0);
    this._queue = this._queue.filter((item) => !gone.includes(item));
  }

  close() {
    this.closed = true;
    this._known.clear();
    this._slabs.clear();
    this._queue.length = 0;
    this._done.clear();
    this._held = 0;
  }
}
