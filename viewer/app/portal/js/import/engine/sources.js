// Where the import engine's files come from (#1489, docs/browser-built-ingest.md "Browser modules" > sources.js): a folder
// (FileSystemDirectoryHandle), a File[] with paths, or one archive File (.zip, .tar, .tgz / .tar.gz). Every candidate comes out
// as `{path, blob}`: a File, a slice of the archive (a stored zip entry), or a File in the OPFS spool (a deflated zip entry, a
// tar entry: a .tgz has no random access, so its entries are spooled on the single pass).
//
// Non-DICOM is skipped cheaply: by the first 132 bytes (DICM at 128, or a plausible raw dataset start); what is not DICOM is
// counted by kind (`skipped.byKind`), by its name. dcmnorm decides about the rest (scan.js).
//
// Pure apart from the injected `spool` ({writer(name) -> {write(bytes), close() -> File}}) and Blob/stream APIs, which Node 22
// has too: the parsers are tested under node --test.

export const HEAD_BYTES = 132;

const OS_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini", "ehthumbs.db", "icon\r", ".directory"]);
const OS_DIRS = /(^|\/)(__macosx|\$recycle\.bin|system volume information|\.trashes|\.spotlight-v100|\.fseventsd)(\/|$)/i;
const KINDS = [
  ["pdf", /\.pdf$/i],
  ["image", /\.(jpe?g|png|gif|bmp|tiff?|heic|webp)$/i],
  ["archive", /\.(zip|tgz|gz|tar|rar|7z|iso)$/i],
  ["viewer", /\.(exe|dll|msi|bat|cmd|com|inf|ini|cab|ocx|sys|so|dylib|jar|class|js|html?|css|xml|chm|lnk|ico|cfg|xsl|swf|manifest|dat|bin|lic|plist|sh|app)$/i],
];

/** The skipped kind of a non-DICOM file by its path: os, pdf, image, archive, viewer, other. */
export function kindOf(path) {
  const name = String(path).split("/").pop().toLowerCase();
  if (OS_NAMES.has(name) || name.startsWith("._") || OS_DIRS.test(path)) return "os";
  for (const [kind, re] of KINDS) if (re.test(name)) return kind;
  return "other";
}

export const isDicomdirName = (path) => String(path).split("/").pop().replace(/;1$/, "").toUpperCase() === "DICOMDIR";

/** The archive kind of a file name: "zip", "tar", "tgz", or null. */
export function archiveKind(name) {
  if (/\.zip$/i.test(name)) return "zip";
  if (/\.(tgz|tar\.gz)$/i.test(name)) return "tgz";
  if (/\.tar$/i.test(name)) return "tar";
  return null;
}

// ---- folders and file lists --------------------------------------------------------------------------------------

/** Every file under a directory handle, as {path, handle}, depth first, names sorted for a stable order. */
export async function walkDirectory(dir, prefix = "", out = [], onFile) {
  const entries = [];
  for await (const [name, handle] of dir.entries()) entries.push([name, handle]);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [name, handle] of entries) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (handle.kind === "directory") await walkDirectory(handle, path, out, onFile);
    else {
      out.push({ path, handle });
      if (onFile) onFile(out.length);
    }
  }
  return out;
}

/** A File[] (and the page's `paths`, parallel, for dropped folders) as {path, blob}. */
export function listFiles(files, paths) {
  return Array.from(files || []).map((file, i) => ({ path: (paths && paths[i]) || file.webkitRelativePath || file.name, blob: file }));
}

// ---- ZIP (random access through Blob.slice) ----------------------------------------------------------------------

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 0x100000000;
const bytesOf = async (blob, start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());
const utf8 = new TextDecoder("utf-8");
const cp437 = (b) => Array.from(b, (c) => String.fromCharCode(c)).join("");

export class ArchiveError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/**
 * The entries of a ZIP: [{path, method, flags, compressedSize, size, localOffset}] (directories left out), from its central
 * directory (ZIP64 included). Reads only the tail and the directory.
 */
export async function readZipDirectory(file) {
  const tailStart = Math.max(0, file.size - (65535 + 22));
  const tail = await bytesOf(file, tailStart, file.size);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (u32(tail, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArchiveError("invalid_zip", "no end of central directory");
  let count = u16(tail, eocd + 10);
  let dirSize = u32(tail, eocd + 12);
  let dirOffset = u32(tail, eocd + 16);
  // ZIP64: the locator sits just before the end record.
  if (eocd >= 20 && u32(tail, eocd - 20) === 0x07064b50) {
    const end64At = u64(tail, eocd - 20 + 8);
    const end64 = await bytesOf(file, end64At, end64At + 56);
    if (u32(end64, 0) !== 0x06064b50) throw new ArchiveError("invalid_zip", "bad ZIP64 end record");
    count = u64(end64, 32);
    dirSize = u64(end64, 40);
    dirOffset = u64(end64, 48);
  }
  if (dirOffset + dirSize > file.size) throw new ArchiveError("invalid_zip", "central directory outside the file");
  const dir = await bytesOf(file, dirOffset, dirOffset + dirSize);
  const entries = [];
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    if (at + 46 > dir.length || u32(dir, at) !== 0x02014b50) throw new ArchiveError("invalid_zip", "bad central header");
    const flags = u16(dir, at + 8);
    const method = u16(dir, at + 10);
    let compressedSize = u32(dir, at + 20);
    let size = u32(dir, at + 24);
    const nameLen = u16(dir, at + 28);
    const extraLen = u16(dir, at + 30);
    const commentLen = u16(dir, at + 32);
    let localOffset = u32(dir, at + 42);
    const nameBytes = dir.subarray(at + 46, at + 46 + nameLen);
    const path = flags & 0x800 ? utf8.decode(nameBytes) : cp437(nameBytes);
    // ZIP64 extra (0x0001): only the fields that overflowed, in this order.
    let e = at + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = u16(dir, e);
      const len = u16(dir, e + 2);
      if (id === 0x0001) {
        let f = e + 4;
        if (size === 0xffffffff) (size = u64(dir, f)), (f += 8);
        if (compressedSize === 0xffffffff) (compressedSize = u64(dir, f)), (f += 8);
        if (localOffset === 0xffffffff) (localOffset = u64(dir, f)), (f += 8);
      }
      e += 4 + len;
    }
    if (!path.endsWith("/")) entries.push({ path: path.replace(/\\/g, "/").replace(/^\/+/, ""), method, flags, compressedSize, size, localOffset });
    at = extraEnd + commentLen;
  }
  return entries;
}

/** Where an entry's data starts (its local header's name and extra lengths can differ from the central ones). */
export async function zipDataOffset(file, entry) {
  const local = await bytesOf(file, entry.localOffset, entry.localOffset + 30);
  if (u32(local, 0) !== 0x04034b50) throw new ArchiveError("invalid_zip", "bad local header");
  return entry.localOffset + 30 + u16(local, 26) + u16(local, 28);
}

// ---- streams -----------------------------------------------------------------------------------------------------

/**
 * Pulls exact byte counts out of a ReadableStream of Uint8Array chunks: read(n) -> Uint8Array (shorter only at the end),
 * pipeTo(n, onChunk) streams n bytes through a callback without holding them, skip(n).
 */
export function byteReader(stream) {
  const reader = stream.getReader();
  let chunk = new Uint8Array(0);
  let at = 0;
  let done = false;
  let consumed = 0;
  async function fill() {
    while (at >= chunk.length && !done) {
      const r = await reader.read();
      if (r.done) done = true;
      else {
        chunk = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value);
        at = 0;
      }
    }
    return at < chunk.length;
  }
  return {
    get consumed() {
      return consumed;
    },
    async read(n) {
      const out = new Uint8Array(n);
      let got = 0;
      while (got < n && (await fill())) {
        const take = Math.min(n - got, chunk.length - at);
        out.set(chunk.subarray(at, at + take), got);
        at += take;
        got += take;
      }
      consumed += got;
      return got === n ? out : out.subarray(0, got);
    },
    async pipeTo(n, onChunk) {
      let left = n;
      while (left > 0 && (await fill())) {
        const take = Math.min(left, chunk.length - at);
        await onChunk(chunk.subarray(at, at + take));
        at += take;
        left -= take;
        consumed += take;
      }
      return n - left;
    },
    async skip(n) {
      return this.pipeTo(n, () => {});
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

// ---- tar (streamed: plain, or gzip through DecompressionStream) ---------------------------------------------------

const ascii = (b, o, n) => {
  let s = "";
  for (let i = o; i < o + n && b[i] !== 0; i += 1) s += String.fromCharCode(b[i]);
  return s;
};

function tarNumber(b, o, n) {
  if (b[o] & 0x80) {
    // base-256 (GNU, sizes over 8 GB)
    let v = b[o] & 0x7f;
    for (let i = 1; i < n; i += 1) v = v * 256 + b[o + i];
    return v;
  }
  const s = ascii(b, o, n).trim();
  return s ? Number.parseInt(s, 8) : 0;
}

function paxRecords(bytes) {
  const out = {};
  const text = utf8.decode(bytes);
  let at = 0;
  while (at < text.length) {
    const space = text.indexOf(" ", at);
    if (space < 0) break;
    const len = Number.parseInt(text.slice(at, space), 10);
    if (!Number.isSafeInteger(len) || len <= 0) break;
    const record = text.slice(space + 1, at + len - 1);
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    at += len;
  }
  return out;
}

/** gzip magic in the first bytes. */
export const isGzip = (head) => head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b;

/**
 * Walks a tar stream; for each regular file calls `onEntry({path, size, reader})`, which must consume exactly `size` bytes
 * through `reader.read` / `reader.pipeTo` / `reader.skip` (whatever it leaves is skipped for it). GNU long names, pax headers
 * (path, size), base-256 sizes. Returns the number of entries.
 */
export async function readTar(stream, onEntry) {
  const r = byteReader(stream);
  let longName = null;
  let pax = {};
  let globalPax = {};
  let count = 0;
  for (;;) {
    const header = await r.read(512);
    if (header.length < 512) break;
    if (header.every((b) => b === 0)) break; // end of archive
    const type = String.fromCharCode(header[156] || 0x30);
    const magic = ascii(header, 257, 6);
    let size = tarNumber(header, 124, 12);
    let name = ascii(header, 0, 100);
    if (magic.startsWith("ustar")) {
      const prefix = ascii(header, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const padded = Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = utf8.decode(await r.read(size)).replace(/\0+$/, "");
      await r.skip(padded - size);
      continue;
    }
    if (type === "x" || type === "g") {
      const records = paxRecords(await r.read(size));
      await r.skip(padded - size);
      if (type === "g") globalPax = { ...globalPax, ...records };
      else pax = records;
      continue;
    }
    const meta = { ...globalPax, ...pax };
    if (meta.path) name = meta.path;
    if (longName) name = longName;
    if (meta.size) size = Number(meta.size);
    longName = null;
    pax = {};
    const isFile = type === "0" || type === "\0" || type === "7";
    const dataPadded = Math.ceil(size / 512) * 512;
    if (!isFile) {
      await r.skip(dataPadded);
      continue;
    }
    count += 1;
    const start = r.consumed;
    await onEntry({ path: name.replace(/^\.\//, "").replace(/^\/+/, ""), size, reader: r });
    const used = r.consumed - start;
    if (used > size) throw new ArchiveError("invalid_tar", "entry read past its size");
    await r.skip(dataPadded - used);
  }
  r.cancel();
  return count;
}

/** The decompressed stream of a .tar or .tgz File (gzip told by its magic, whatever the name says). */
export async function tarStream(file) {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const raw = file.stream();
  return isGzip(head) ? raw.pipeThrough(new DecompressionStream("gzip")) : raw;
}

// ---- spooling archive entries -------------------------------------------------------------------------------------

/**
 * Spools one entry's bytes (pulled with `pump(onChunk)`) into the spool when its first bytes say DICOM, or a DICOMDIR by name.
 * Returns {blob, head} spooled, or {skipped: kind} without writing (the rest is left for the caller to skip).
 * `looksDicom(head, path)`: the caller's sniff.
 */
export async function spoolEntry({ path, size, read, pipe, spool, name, looksDicom }) {
  const head = await read(Math.min(HEAD_BYTES, size));
  if (!isDicomdirName(path) && !looksDicom(head, path)) return { skipped: kindOf(path), head };
  const w = await spool.writer(name);
  try {
    await w.write(head);
    await pipe(size - head.length, (chunk) => w.write(chunk));
    return { blob: await w.close(), head };
  } catch (err) {
    if (w.abort) await w.abort();
    throw err;
  }
}
