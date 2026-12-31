// Where the frames of an object are, read with byte ranges (docs/viewer-host-contract.md 3.5): for a host that brings any
// byte range of an instance on demand, so that a tile of a large slide is drawn from that tile's bytes and the header's, not
// the whole file's. Pure but for `read`: no I/O of its own, no clock.
//
// The header comes first, through the decode worker's header op over the bytes [0, n) that are there (headWanted says how many
// to ask for): it gives the pixel facts, where Pixel Data is and the metadata. RangedFrames then finds the frames' spans in the
// shape indexFrames gives them (offset, length; an encapsulated frame from its first fragment's item tag to the end of its last
// fragment's value), from the fewest bytes:
//   native          arithmetic: nothing more is read
//   eot             the Extended Offset Table (7FE0,0001) and its lengths (7FE0,0002): in the header already
//   bot             the Basic Offset Table: 8 bytes, then 4 per frame
//   scan            neither (or a table that doesn't check out): the fragments' item headers, walked in bounded windows up to
//                   the frame that is wanted (want(k)) and no further: 16 bytes a fragment, 64 KiB at a time while fragments are
//                   up to 16 KiB (indexFrames' own rule for a file that is still arriving)
// A table is checked as indexFrames checks one: strictly increasing starts inside the value, an item tag (and the codec's start
// marker, where it has one) at the first, middle and last start; the last frame ends where its fragments end. A table that
// fails is dropped for the scan; a scan that can't group the fragments into frames is `unsupported` ("fragments_ambiguous").
//
//   new RangedFrames({ index, metadata, size, read, tables? })
//       index      the header op's frameIndex of the bytes that were there (CachedFrameIndex: pixel, pixelDataOffset,
//                  valueOffset, valueLength, spans of the frames whole in them)
//       metadata   its flat metadata: where the Extended Offset Table is in the header (a BulkDataURI readJson gave)
//       size       of the whole file
//       read       async ([[offset, length], ...]) -> [Uint8Array, ...]: those bytes, once the host has them
//       tables     false: no offset table is trusted (the recovery path when a table's span turned out wrong)
//   ensure(k) -> Promise<boolean>   frame k's span is known (false: it can't be: `unsupported`, or k is out of range)
//   hasTable() -> Promise<boolean>  the frames are found without a walk: native, or a table that checks out. Nothing is walked
//   spanOf(k) -> [offset, length] | null,  spans (flat: offset, length, ...; the frames known, from 0), method, unsupported,
//   frames, complete (every frame's span is known)

export const RANGED_HEAD_BYTES = 64 * 1024; // what is asked for of a header first
const CONFIRM = 16; // an item header and the first 8 bytes of its value: whether a fragment starts a frame
const SMALL_FRAGMENT = 16 * 1024; // fragments up to this size are walked
const SMALL_WINDOW = 64 * 1024; // ...this many bytes at a time
const MAX_FRAGMENTS_PER_FRAME = 64;
const MAX_SCAN_FRAGMENTS = 1 << 22;

const ITEM = 0xe000;
const DELIMITER = 0xe0dd;

/**
 * The bytes [0, n) to ask for while the header isn't read: RANGED_HEAD_BYTES at first, then, once the header op said that it
 * needs more than is there, at least that and twice as much as is there (a header of many per-frame items is found in few
 * steps). While what it last said it needs is there, nothing more: it looks again first. Never past the file.
 */
export function headWanted({ size, available = 0, needBytes = 0 }) {
  const need = Number(needBytes) || 0;
  const more = need > available;
  const want = Math.max(RANGED_HEAD_BYTES, need, more && available > 0 ? 2 * available : available);
  return Number.isFinite(size) && size > 0 ? Math.min(size, want) : want;
}

/** The ranges of `ranges` ([[offset, length]]) merged where they touch or overlap, in order. */
export function mergeRanges(ranges) {
  const sorted = ranges.filter(([, length]) => length > 0).map(([offset, length]) => [offset, offset + length]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out.map(([from, to]) => [from, to - from]);
}

const u32 = (bytes, at) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
const u16 = (bytes, at) => bytes[at] | (bytes[at + 1] << 8);

// [group, element, length] of an item header (little endian), or null.
function itemHeader(bytes, at = 0) {
  if (bytes.length < at + 8) return null;
  return [u16(bytes, at), u16(bytes, at + 2), u32(bytes, at + 4)];
}
const isItem = (head) => !!head && head[0] === 0xfffe && head[1] === ITEM && head[2] !== 0xffffffff;
const isDelimiter = (head) => !!head && head[0] === 0xfffe && head[1] === DELIMITER;

// The offset and length a BulkDataURI of readJson's ("?offset=..&length=..") names, or null.
function bulkOf(element) {
  const uri = element && typeof element === "object" ? element.BulkDataURI : null;
  const match = typeof uri === "string" ? /offset=(\d+)&length=(\d+)/.exec(uri) : null;
  return match ? [Number(match[1]), Number(match[2])] : null;
}

// What tells a frame's first fragment, by transfer syntax (frame_index.rs FrameStart): -> (length, head) -> boolean, or null
// where nothing does (a fragment is then a frame).
function frameStartOf(pixel) {
  const ts = String(pixel.transferSyntaxUid || "");
  const process = /^1\.2\.840\.10008\.1\.2\.4\.(\d+)$/.exec(ts);
  const n = process ? Number(process[1]) : -1;
  const has = (head, bytes) => bytes.every((b, i) => head[i] === b);
  if ((n >= 50 && n <= 70) || n === 80 || n === 81) return (length, head) => has(head, [0xff, 0xd8]);
  if (n === 90 || n === 91 || (n >= 201 && n <= 203)) return (length, head) => has(head, [0xff, 0x4f, 0xff, 0x51]) || has(head, [0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20]);
  if (n >= 110 && n <= 112) return (length, head) => has(head, [0xff, 0x0a]) || has(head, [0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20]);
  if (ts === "1.2.840.10008.1.2.5") return (length, head) => head[0] >= 1 && head[0] <= 15 && has(head.subarray(1), [0, 0, 0, 64, 0, 0, 0]);
  if (ts === "1.2.840.10008.1.2.1.98") {
    const bytes = Math.ceil((pixel.rows * pixel.columns * pixel.samplesPerPixel * pixel.bitsAllocated) / 8);
    const frame = bytes + (bytes % 2);
    return (length) => length === frame;
  }
  return null;
}
const hasMarker = (pixel) => /^1\.2\.840\.10008\.1\.2\.4\.(5\d|6\d|70|80|81|90|91|20[123]|11[012])$/.test(String(pixel.transferSyntaxUid || ""));
// Any codec's start marker: a table over frames of another codec than the transfer syntax says is still a good one.
const anyMarker = (head) => [[0xff, 0xd8], [0xff, 0x4f, 0xff, 0x51], [0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20], [0xff, 0x0a], [0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20]].some((m) => m.every((b, i) => head[i] === b));

const coded = (code, message) => Object.assign(new Error(message), { code });

export class RangedFrames {
  constructor({ index, metadata = {}, size, read, tables = true }) {
    if (!index || !index.pixel || !(index.valueOffset > 0)) throw coded("RANGED_NO_INDEX", "the header gives no pixel layout to find frames from");
    Object.assign(this, { index, metadata, size, read, tables });
    this.pixel = index.pixel;
    this.frames = Math.max(1, Number(this.pixel.numberOfFrames) || 1);
    this.spans = [];
    this.method = null;
    this.unsupported = null;
    this._wanted = -1;
    this._running = null;
    this._scan = null; // {pos, frameStart (offset of the frame being walked, or -1), last (fragment length), fragments, done}
    this._tables = null; // undefined: not looked at yet; then the outcome
  }

  get complete() {
    return this.spans.length >= 2 * this.frames;
  }

  spanOf(k) {
    return 2 * k + 1 < this.spans.length ? [this.spans[2 * k], this.spans[2 * k + 1]] : null;
  }

  /** Until frame k's span is known -> whether it is. Calls are serialized: one look at the file at a time. */
  async ensure(k) {
    if (!(k >= 0 && k < this.frames)) return false;
    this._wanted = Math.max(this._wanted, k);
    for (;;) {
      if (this.spanOf(k)) return true;
      if (this.unsupported) return false;
      if (!this._running) this._running = this._step().finally(() => { this._running = null; });
      await this._running;
    }
  }

  /** Whether the frames are found without walking the fragments (their spans are then known). */
  async hasTable() {
    if (!this.pixel.encapsulated) return this.ensure(0);
    while (this._tables === null) {
      if (!this._running) this._running = this._lookAtTables().finally(() => { this._running = null; });
      await this._running;
    }
    return this._tables && !this.unsupported;
  }

  async _lookAtTables() {
    this._tables = this.tables ? await this._fromTables() : false;
  }

  // One step towards the frames wanted: the native arithmetic, the tables, or a window more of the scan.
  async _step() {
    if (!this.pixel.encapsulated) return this._native();
    if (this._tables === null) {
      await this._lookAtTables();
      if (this._tables) return undefined;
    }
    return this._scanStep();
  }

  _native() {
    const { rows, columns, samplesPerPixel, bitsAllocated } = this.pixel;
    const bits = rows * columns * samplesPerPixel * bitsAllocated;
    if (!(bits > 0) || bits % 8 || this.pixel.byteSwapped) {
      this.unsupported = bits % 8 ? "bitpacked" : this.pixel.byteSwapped ? "byteswapped" : "no_pixel_data";
      return;
    }
    const length = bits / 8;
    const { valueOffset } = this.index;
    if (valueOffset + this.frames * length > this.size) {
      this.unsupported = "truncated";
      return;
    }
    const spans = new Array(2 * this.frames);
    for (let k = 0; k < this.frames; k += 1) {
      spans[2 * k] = valueOffset + k * length;
      spans[2 * k + 1] = length;
    }
    Object.assign(this, { spans, method: "native" });
  }

  // The frames' starts from the Extended Offset Table, else the Basic Offset Table; checked. -> whether they were taken.
  async _fromTables() {
    const { valueOffset } = this.index;
    const eot = bulkOf(this.metadata.ExtendedOffsetTable);
    const eotLengths = bulkOf(this.metadata.ExtendedOffsetTableLengths);
    const wanted = [[valueOffset, 8]];
    if (eot && eotLengths && eot[1] === 8 * this.frames && eotLengths[1] === 8 * this.frames) wanted.push(eot, eotLengths);
    const [botItem, eotBytes, lengthBytes] = await this.read(wanted);
    const bot = itemHeader(botItem);
    if (!isItem(bot)) {
      this.unsupported = "fragments_ambiguous";
      return true;
    }
    const firstItem = valueOffset + 8 + bot[2];
    this._firstItem = firstItem;
    let starts = null;
    let method = null;
    if (eotBytes) {
      const view = new DataView(eotBytes.buffer, eotBytes.byteOffset, eotBytes.byteLength);
      starts = Array.from({ length: this.frames }, (_, i) => firstItem + Number(view.getBigUint64(8 * i, true)));
      method = "eot";
      if (!(await this._check(starts))) starts = null;
    }
    if (!starts && bot[2] === 4 * this.frames && bot[2] > 0) {
      const [table] = await this.read([[valueOffset + 8, bot[2]]]);
      const offsets = Array.from({ length: this.frames }, (_, i) => u32(table, 4 * i));
      starts = offsets[0] === 0 ? offsets.map((offset) => firstItem + offset) : null;
      method = "bot";
      if (starts && !(await this._check(starts))) starts = null;
    }
    if (!starts) return false;
    const end = await this._lastEnd(starts[starts.length - 1]);
    if (end === null) return false;
    const spans = new Array(2 * this.frames);
    for (let k = 0; k < this.frames; k += 1) {
      const to = k + 1 < this.frames ? starts[k + 1] : end;
      spans[2 * k] = starts[k];
      spans[2 * k + 1] = to - starts[k];
    }
    Object.assign(this, { spans, method });
    return true;
  }

  // Strictly increasing starts inside the file, an item tag and a start marker at the first, middle and last.
  async _check(starts) {
    const n = starts.length;
    if (!n || starts[0] < this._firstItem || starts[n - 1] + 8 > this.size) return false;
    for (let i = 1; i < n; i += 1) if (!(starts[i] > starts[i - 1])) return false;
    const looked = [...new Set([0, n >> 1, n - 1])];
    const heads = await this.read(looked.map((i) => [starts[i], CONFIRM]));
    const marked = hasMarker(this.pixel);
    return heads.every((head) => isItem(itemHeader(head)) && (!marked || anyMarker(head.subarray(8, 16))));
  }

  // Where the last frame's fragments end (its last item's value, before the delimiter or the end of the file), or null.
  async _lastEnd(from) {
    let pos = from;
    for (let n = 0; n < MAX_FRAGMENTS_PER_FRAME * 4 && pos + 8 <= this.size; n += 1) {
      const [bytes] = await this.read([[pos, 8]]);
      const head = itemHeader(bytes);
      if (isDelimiter(head)) return pos;
      if (!isItem(head)) return n ? pos : null;
      pos += 8 + head[2];
    }
    return pos >= this.size ? Math.min(pos, this.size) : null;
  }

  // A window more of the walk of the fragments: what it learns of frame starts makes spans.
  async _scanStep() {
    const { valueOffset } = this.index;
    if (!this._scan) {
      if (this._firstItem === undefined) {
        const [botItem] = await this.read([[valueOffset, 8]]);
        const bot = itemHeader(botItem);
        if (!isItem(bot)) {
          this.unsupported = "fragments_ambiguous";
          return;
        }
        this._firstItem = valueOffset + 8 + bot[2];
      }
      this._scan = { pos: this._firstItem, frameStart: -1, last: 0, fragments: 0, starts: [] };
      this.spans = [];
      this.method = "scan";
    }
    const scan = this._scan;
    const opens = frameStartOf(this.pixel);
    const window = Math.min(this.size - scan.pos, scan.last && scan.last <= SMALL_FRAGMENT ? SMALL_WINDOW : CONFIRM);
    if (window < 8) {
      this._endScan(this.size);
      return;
    }
    const [bytes] = await this.read([[scan.pos, window]]);
    let at = 0;
    while (at + 8 <= bytes.length) {
      const head = itemHeader(bytes, at);
      const pos = scan.pos + at;
      if (isDelimiter(head)) {
        this._endScan(pos);
        return;
      }
      if (!isItem(head) || pos + 8 + head[2] > this.size) {
        this._endScan(pos, !isItem(head));
        return;
      }
      // Whether it starts a frame needs the first bytes of its value.
      const value = bytes.subarray(at + 8, at + 16);
      if (value.length < Math.min(8, head[2]) && at > 0) break;
      const starts = scan.frameStart < 0 || !opens || opens(head[2], value);
      if (starts) this._frameAt(pos);
      scan.fragments += 1;
      scan.last = head[2];
      if (scan.fragments > Math.min(MAX_SCAN_FRAGMENTS, this.frames * MAX_FRAGMENTS_PER_FRAME) || this.unsupported) {
        this.unsupported = this.unsupported || "fragments_ambiguous";
        return;
      }
      at += 8 + head[2];
      // Past the frame wanted, the walk stops: the next one's start ends it.
      if (scan.starts.length > this._wanted + 1) break;
    }
    scan.pos += at;
  }

  // A fragment at `pos` starts a frame: the one before ends there.
  _frameAt(pos) {
    const scan = this._scan;
    if (scan.starts.length >= this.frames) {
      this.unsupported = "fragments_ambiguous"; // more frames than the header says
      return;
    }
    if (scan.frameStart >= 0) this.spans.push(scan.frameStart, pos - scan.frameStart);
    scan.starts.push(pos);
    scan.frameStart = pos;
  }

  // The fragments end at `end` (a delimiter, the end of the file, or something that is no item: `broken`).
  _endScan(end, broken = false) {
    const scan = this._scan;
    if (scan.frameStart >= 0 && !broken) this.spans.push(scan.frameStart, end - scan.frameStart);
    if (broken || scan.starts.length !== this.frames) this.unsupported = "fragments_ambiguous";
    scan.frameStart = -1;
  }
}

/** The parts of `ranges` ([[offset, length]]) that `parts` (a "parts" readable's, in order) don't cover, merged. */
export function uncovered(parts, ranges) {
  const out = [];
  for (const [offset, length] of mergeRanges(ranges)) {
    let at = offset;
    const end = offset + length;
    for (const part of parts || []) {
      if (at >= end) break;
      const from = part.at;
      const to = part.at + part.length;
      if (to <= at) continue;
      if (from >= end) break;
      if (from > at) out.push([at, from - at]);
      at = Math.max(at, to);
    }
    if (at < end) out.push([at, end - at]);
  }
  return out;
}
