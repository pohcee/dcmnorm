// WorkerReadable (spec section 5.1): what a decode worker needs to read one file synchronously. Every variant is
// structured-cloneable, so a provider's readable() goes to a worker as it is:
//   { kind: "file",  file: File | Blob }                  FileReaderSync (workers only)
//   { kind: "opfs",  handle: FileSystemFileHandle }       createSyncAccessHandle({ mode: "read-only" }) (workers only)
//   { kind: "bytes", bytes: Uint8Array }                  small or in-memory (archive entries)
//   { kind: "parts", size, parts: [{ at, handle: FileSystemFileHandle, offset, length }] }
//                                                         one file over parts of OPFS files (docs/viewer-host-contract.md 3.4)
//
// toSyncSource(r) -> { size, read(offset, length) -> Uint8Array }: dcmnorm's random-access source. An "opfs" or "parts"
// readable needs access handles, which only open asynchronously: openReadable(r) opens them first (the decode worker does so
// for the readables of a job), and closeReadable(r) closes them.
// readRange(r, offset, length) -> Promise<Uint8Array>: the page side (no FileReaderSync there).
//
// Parts: bytes [at, at + length) of the file are at `offset` in the file behind `handle`. They cover [0, available) in order
// and without holes; `size` is the whole file's, so a file that is still arriving has available < size. A read that goes
// beyond what is there throws an Error with code "DV_DATA_PENDING" and `needBytes`, the `available` it needs. Parts that are
// not laid out so, a file that holds less than its part says, and a file ("opfs" too) that can't be opened or read throw
// "DV_STORAGE_FAILED", with what the browser threw as `cause`.
// Sparse parts (`sparse: true`, contract 1.2: a host that brings byte ranges on demand): the parts are in order and don't
// overlap, and may have holes; `available` is how far they cover the file from 0 without one. A read of bytes in a hole
// throws "DV_DATA_PENDING" with `needRange` ([offset, length]: the read's) besides `needBytes`.

// A read can block its worker for as long as a slow disk or share takes. `say(true)` is called before each one that
// goes to the file, `say(false)` after it, so that the page can tell that from a worker that is gone (decode-pool.js).
let say = () => {};
export function onReading(listener) {
  say = listener;
}
function reading(read) {
  say(true);
  try {
    return read();
  } finally {
    say(false);
  }
}

// 256 KiB blocks: a header is read in a few hundred small calls (the import engine's cachedSource rule).
const BLOCK_BYTES = 256 * 1024;
export const WHOLE_MOST = 512 * 1048576; // bytes of a file that is read as a whole where a part of it can't be

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const storageFailed = (cause) => Object.assign(coded("DV_STORAGE_FAILED", `a stored file can't be read: ${(cause && cause.message) || cause}`), { cause });

// access.read, whose failure is the storage's. Chromium returns some failures as a count beyond the buffer (a negative error
// code, read as unsigned).
function readAccess(access, out, at) {
  let n;
  try {
    n = reading(() => access.read(out, { at }));
  } catch (error) {
    throw storageFailed(error);
  }
  if (!(n >= 0 && n <= out.length)) throw storageFailed(new Error(`its read returned ${n}`));
  return n;
}

// `endFor(end)`: how far a block for a read up to `end` may go.
function blockCached(size, readAt, endFor = () => size) {
  let start = -1;
  let block = null;
  return {
    size,
    read(offset, length) {
      if (offset >= size || length <= 0) return new Uint8Array(0);
      const n = Math.min(length, size - offset);
      if (block && offset >= start && offset + n <= start + block.length) return block.subarray(offset - start, offset - start + n);
      if (n > BLOCK_BYTES) return readAt(offset, n);
      block = readAt(offset, Math.min(BLOCK_BYTES, endFor(offset + n) - offset));
      start = offset;
      return block.subarray(0, n);
    },
  };
}

// The bytes of a Blob, whose failure is the storage's: its file was moved, or the browser had no room for it.
function readBlob(reader, blob) {
  try {
    return new Uint8Array(reading(() => reader.readAsArrayBuffer(blob)));
  } catch (error) {
    throw storageFailed(error);
  }
}

/** A random-access source over a Blob or File (FileReaderSync, so workers only). */
export function blobSource(blob) {
  const reader = new FileReaderSync(); // eslint-disable-line no-undef
  let all = null;
  return blockCached(blob.size, (offset, length) => {
    if (!all) {
      try {
        return readBlob(reader, blob.slice(offset, offset + length));
      } catch (error) {
        // A browser whose room for files is full can't make a slice, and still reads the file as a whole.
        if (blob.size > WHOLE_MOST) throw error;
        all = readBlob(reader, blob);
      }
    }
    return all.slice(offset, offset + length);
  });
}

function bytesSource(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    size: b.length,
    read(offset, length) {
      if (offset >= b.length || length <= 0) return new Uint8Array(0);
      return b.subarray(offset, Math.min(b.length, offset + length));
    },
  };
}

function accessSource(access) {
  const size = access.getSize();
  return blockCached(size, (offset, length) => {
    const out = new Uint8Array(length);
    const n = readAccess(access, out, offset);
    return n === length ? out : out.subarray(0, n);
  });
}

// ---- parts ------------------------------------------------------------------------------------------------------------

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;

// The layout of a "parts" readable -> available (the bytes of the file that are there). Throws before anything is read.
// A sparse readable's holes are no fault of its layout.
function checkParts(r) {
  const refuse = (why) => coded("DV_STORAGE_FAILED", `a "parts" WorkerReadable ${why}`);
  if (!isCount(r.size) || !Array.isArray(r.parts)) throw refuse("needs a size and a list of parts");
  let end = 0;
  let available = -1;
  r.parts.forEach((part, i) => {
    if (!part || !part.handle || !isCount(part.at) || !isCount(part.offset) || !isCount(part.length)) throw refuse(`has no handle, place or length in part ${i}`);
    if (part.at < end || (part.at > end && !r.sparse)) throw refuse(`${part.at > end ? "has a hole" : "overlaps or is out of order"} at part ${i}: it is at ${part.at}, the one before ends at ${end}`);
    if (part.at > end && available < 0) available = end;
    end = part.at + part.length;
  });
  if (end > r.size) throw refuse(`has ${end} bytes of a file of ${r.size}`);
  return available < 0 ? end : available;
}

/** Whether bytes [from, to) of a "parts" readable are all in its parts (holes and all: a sparse one's). */
export function partsCover(parts, from, to) {
  let at = from;
  for (const part of parts) {
    if (at >= to) break;
    if (part.at > at) return false;
    if (part.at + part.length > at) at = part.at + part.length;
  }
  return at >= to;
}

// How much of length bytes at offset there is in the file (a read is cut short at its end, as any file's). Throws for bytes
// that are not there yet.
function presentLength(size, available, offset, length, r = null) {
  if (offset >= size || length <= 0) return 0;
  const n = Math.min(length, size - offset);
  if (offset + n <= available || (r && r.sparse && partsCover(r.parts, offset, offset + n))) return n;
  const error = coded("DV_DATA_PENDING", `${offset + n} bytes of the file are needed, ${available} of ${size} are here`);
  error.needBytes = offset + n;
  if (r && r.sparse) error.needRange = [offset, n];
  throw error;
}

/**
 * The DV_DATA_PENDING or DV_STORAGE_FAILED error that `error` is, or that caused it (dcmnorm-wasm wraps what a source's read
 * throws), or null: what went wrong is then not the DICOM file's fault.
 */
export function readFailure(error) {
  for (let e = error, depth = 0; e && depth < 8; e = e.cause, depth += 1) if (e.code === "DV_DATA_PENDING" || e.code === "DV_STORAGE_FAILED") return e;
  return null;
}

// The pieces [part index, place in the part, length, place in the read] of `length` bytes at `offset`, all of them there.
function* piecesOf(parts, offset, length) {
  let low = 0;
  let high = parts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (parts[middle].at <= offset) low = middle;
    else high = middle - 1;
  }
  for (let i = low, done = 0; done < length; i += 1) {
    const from = offset + done - parts[i].at;
    const n = Math.min(parts[i].length - from, length - done);
    if (n > 0) yield [i, from, n, done];
    done += n;
  }
}

const shortPart = (i, part) => coded("DV_STORAGE_FAILED", `part ${i} of the file holds less than its ${part.length} bytes`);

function partsSource(r) {
  const { size, parts } = r;
  const available = checkParts(r);
  if (!r.opened || (parts.length && !r.opened.files.length)) throw new Error("a parts WorkerReadable needs openReadable(r) before toSyncSource(r)");
  const { files } = r.opened;
  const readAt = (offset, length) => {
    const out = new Uint8Array(length);
    for (const [i, from, n, to] of piecesOf(parts, offset, length)) {
      if (!files[i]) throw new Error(`part ${i} was not opened: it is outside the ranges given to openReadable`);
      if (readAccess(files[i].access, out.subarray(to, to + n), parts[i].offset + from) !== n) throw shortPart(i, parts[i]);
    }
    return out;
  };
  // Read-ahead stays in the part a read ends in: the next one may not be open, or not be there.
  const endOfPart = (end) => {
    const [[i]] = piecesOf(parts, end - 1, 1);
    return parts[i].at + parts[i].length;
  };
  const source = blockCached(size, readAt, endOfPart);
  return { size, available, read: (offset, length) => source.read(offset, presentLength(size, available, offset, length, r)) };
}

/**
 * dcmnorm's {size, read(offset, length)} over a WorkerReadable (an "opfs" or "parts" one opened by openReadable). Over parts
 * it also has `available`, how many bytes of the file are there.
 */
export function toSyncSource(r) {
  switch (r && r.kind) {
    case "bytes":
      return bytesSource(r.bytes);
    case "file":
      return blobSource(r.file);
    case "opfs":
      if (!r.opened || !r.opened.files.length) throw new Error("an opfs WorkerReadable needs openReadable(r) before toSyncSource(r)");
      return accessSource(r.opened.files[0].access);
    case "parts":
      return partsSource(r);
    default:
      throw new Error(`unknown WorkerReadable kind: ${r && r.kind}`);
  }
}

/** The whole file (a copy only where the source has to read one). */
export function readAll(r) {
  if (r && r.kind === "bytes") return r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
  if (r && r.kind === "file") return readBlob(new FileReaderSync(), r.file); // eslint-disable-line no-undef
  const source = toSyncSource(r);
  return source.read(0, source.size);
}

// Whether this browser's file handles have createSyncAccessHandle (they do in workers only).
const hasAccessHandles = () => typeof FileSystemFileHandle === "function" && "createSyncAccessHandle" in FileSystemFileHandle.prototype; // eslint-disable-line no-undef

async function openAccess(handle) {
  let access = null;
  try {
    // A handle without the method in a browser that has it is no file's: what is wrong is this one readable.
    if (typeof handle.createSyncAccessHandle !== "function" && hasAccessHandles()) throw new Error("its handle is not a file's");
    say(true);
    access = await handle.createSyncAccessHandle({ mode: "read-only" }).finally(() => say(false));
    // Chromium opens a handle of a removed file all the same: its size is then a negative error code, read as unsigned.
    if (!isCount(access.getSize())) throw new Error("it is not there");
    return access;
  } catch (error) {
    // createSyncAccessHandle's options ({mode: "read-only"}, which lets several workers read one file at once) came in
    // Chromium 121; an older one throws a TypeError for them. Without "read-only" a second worker's handle on the same
    // file would fail, so the readable is refused in plain words instead.
    if (error instanceof TypeError) {
      const unsupported = coded("LOCAL_OPFS_UNSUPPORTED", "OPFS read-only access needs Chromium 121 or later");
      unsupported.cause = error;
      throw unsupported;
    }
    if (access) access.close();
    throw storageFailed(error);
  }
}

/**
 * The open access handles that several readables share (a job's), one per file however many parts and handle objects name it:
 * {take(handle) -> Promise<{access}>, give(file), close()}. A file that nobody has taken stays open for the next readable
 * while there are no more than `keep` of them. A file with an open handle can't be deleted: close() closes every one.
 */
export function openFiles(keep = 0) {
  const files = []; // {handle, access, users}, the one taken last at the end
  const shut = (file) => {
    files.splice(files.indexOf(file), 1);
    try {
      file.access.close();
    } catch {
      // already closed
    }
  };
  async function find(handle) {
    const same = files.find((f) => f.handle === handle);
    if (same) return same;
    for (const f of files) if (f.handle.name === handle.name && typeof handle.isSameEntry === "function" && (await handle.isSameEntry(f.handle).catch(() => false))) return f;
    return null;
  }
  return {
    async take(handle) {
      let file = await find(handle);
      if (file) files.splice(files.indexOf(file), 1);
      else file = { handle, access: await openAccess(handle), users: 0 };
      files.push(file);
      file.users += 1;
      return file;
    },
    give(file) {
      file.users -= 1;
      const idle = files.filter((f) => !f.users);
      idle.slice(0, Math.max(0, idle.length - keep)).forEach(shut);
    },
    close() {
      [...files].forEach(shut);
    },
  };
}

/**
 * Opens what an "opfs" or "parts" readable needs to be read synchronously (workers only); any other readable, and one that
 * is open, is returned as is. `ranges` ([[offset, length], ...]): all that will be read, so that only the files of those
 * parts are opened; `shared`: the openFiles() to take them from.
 * Rejects with {code: "LOCAL_OPFS_UNSUPPORTED"} where the browser can't open a read-only access handle, and with
 * {code: "DV_STORAGE_FAILED"} for a bad layout or a file that doesn't open.
 */
export async function openReadable(r, { ranges = null, shared = openFiles() } = {}) {
  if (!r || (r.kind !== "opfs" && r.kind !== "parts") || r.opened) return r;
  if (r.kind === "parts") checkParts(r);
  const read = (part) => part.length > 0 && (!ranges || ranges.some(([offset, length]) => part.at < offset + length && offset < part.at + part.length));
  const handles = r.kind === "opfs" ? [r.handle] : r.parts.map((part) => (read(part) ? part.handle : null));
  const opened = { files: [], shared };
  try {
    for (const handle of handles) opened.files.push(handle && (await shared.take(handle)));
  } catch (error) {
    closeReadable({ opened });
    throw error;
  }
  return { ...r, opened };
}

export function closeReadable(r) {
  if (!r || !r.opened) return;
  for (const file of r.opened.files.splice(0)) if (file) r.opened.shared.give(file);
}

const fileOf = (handle) => handle.getFile().catch((error) => Promise.reject(storageFailed(error)));

// A blob's bytes; a failure is the storage's where the blob is a stored file's (`stored`).
async function bytesOfBlob(blob, stored) {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    throw stored ? storageFailed(error) : error;
  }
}

async function blobOf(r) {
  if (r.kind === "file") return r.file;
  if (r.kind === "opfs") return fileOf(r.handle);
  throw new Error(`unknown WorkerReadable kind: ${r && r.kind}`);
}

async function readParts(r, offset, length) {
  const n = presentLength(r.size, checkParts(r), offset, length, r);
  const out = new Uint8Array(n);
  const blobs = new Map(); // handle -> File
  for (const [i, from, count, to] of n ? piecesOf(r.parts, offset, n) : []) {
    const { handle, offset: start } = r.parts[i];
    if (!blobs.has(handle)) blobs.set(handle, await fileOf(handle));
    const bytes = await bytesOfBlob(blobs.get(handle).slice(start + from, start + from + count), true);
    if (bytes.length !== count) throw shortPart(i, r.parts[i]);
    out.set(bytes, to);
  }
  return out;
}

/** Bytes offset .. offset+length of a readable (cut short at its end), on the page. */
export async function readRange(r, offset, length) {
  if (r && r.kind === "bytes") return bytesSource(r.bytes).read(offset, length).slice();
  if (r && r.kind === "parts") return readParts(r, offset, length);
  const blob = await blobOf(r);
  return bytesOfBlob(blob.slice(offset, offset + Math.max(0, length)), r.kind === "opfs");
}

/** The same file as a "bytes" readable (reads it whole: for small files, tests, and hosts without workers). */
export async function toBytesReadable(r) {
  if (r && r.kind === "bytes") return r;
  if (r && r.kind === "parts") return { kind: "bytes", bytes: await readRange(r, 0, r.size) };
  return { kind: "bytes", bytes: await bytesOfBlob(await blobOf(r), r.kind === "opfs") };
}
