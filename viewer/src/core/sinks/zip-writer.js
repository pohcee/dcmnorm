// A store-only zip writer (no compression), with CRC-32. Entries are {path, bytes}; paths are written as UTF-8.

let table = null;
function crcTable() {
  if (table) return table;
  table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

/** CRC-32 (IEEE) of bytes, as an unsigned integer. */
export function crc32(bytes) {
  const t = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** @returns {Uint8Array} the zip archive. Throws if it would need zip64 (4 GiB or 65535 entries). */
export function writeZip(entries, now = new Date()) {
  const enc = new TextEncoder();
  const { time, date } = dosDateTime(now);
  const prepared = entries.map((e) => ({ name: enc.encode(e.path), bytes: e.bytes, crc: crc32(e.bytes) }));
  if (prepared.length > 0xffff) throw new Error("too many zip entries");
  let size = 22;
  for (const e of prepared) size += 30 + e.name.length + e.bytes.length + 46 + e.name.length;
  if (size > 0xffffffff) throw new Error("zip too large");
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  let o = 0;
  const offsets = [];
  for (const e of prepared) {
    offsets.push(o);
    v.setUint32(o, 0x04034b50, true);
    v.setUint16(o + 4, 20, true);
    v.setUint16(o + 6, 0x0800, true); // UTF-8 names
    v.setUint16(o + 8, 0, true); // stored
    v.setUint16(o + 10, time, true);
    v.setUint16(o + 12, date, true);
    v.setUint32(o + 14, e.crc, true);
    v.setUint32(o + 18, e.bytes.length, true);
    v.setUint32(o + 22, e.bytes.length, true);
    v.setUint16(o + 26, e.name.length, true);
    v.setUint16(o + 28, 0, true);
    out.set(e.name, o + 30);
    out.set(e.bytes, o + 30 + e.name.length);
    o += 30 + e.name.length + e.bytes.length;
  }
  const cdStart = o;
  prepared.forEach((e, i) => {
    v.setUint32(o, 0x02014b50, true);
    v.setUint16(o + 4, 20, true);
    v.setUint16(o + 6, 20, true);
    v.setUint16(o + 8, 0x0800, true);
    v.setUint16(o + 10, 0, true);
    v.setUint16(o + 12, time, true);
    v.setUint16(o + 14, date, true);
    v.setUint32(o + 16, e.crc, true);
    v.setUint32(o + 20, e.bytes.length, true);
    v.setUint32(o + 24, e.bytes.length, true);
    v.setUint16(o + 28, e.name.length, true);
    // extra, comment, disk, internal/external attrs stay 0
    v.setUint32(o + 42, offsets[i], true);
    out.set(e.name, o + 46);
    o += 46 + e.name.length;
  });
  v.setUint32(o, 0x06054b50, true);
  v.setUint16(o + 8, prepared.length, true);
  v.setUint16(o + 10, prepared.length, true);
  v.setUint32(o + 12, o - cdStart, true);
  v.setUint32(o + 16, cdStart, true);
  return out;
}
