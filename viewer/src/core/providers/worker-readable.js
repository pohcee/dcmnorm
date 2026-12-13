// WorkerReadable (spec section 5.1): what a decode worker needs to read one file synchronously. Every variant is
// structured-cloneable, so a provider's readable() goes to a worker as it is:
//   { kind: "file",  file: File | Blob }                  FileReaderSync (workers only)
//   { kind: "opfs",  handle: FileSystemFileHandle }       createSyncAccessHandle({ mode: "read-only" }) (workers only)
//   { kind: "bytes", bytes: Uint8Array }                  small or in-memory (archive entries)
//
// toSyncSource(r) -> { size, read(offset, length) -> Uint8Array }: dcmnorm's random-access source. An "opfs" readable needs
// an access handle, which only opens asynchronously: openReadable(r) opens it first (the decode worker does so for every
// readable of a job, and closeReadable(r) closes it after the job).
// readRange(r, offset, length) -> Promise<Uint8Array>: the page side (no FileReaderSync there).

// 256 KiB blocks: a header is read in a few hundred small calls (the import engine's cachedSource rule).
const BLOCK_BYTES = 256 * 1024;

function blockCached(size, readAt) {
  let start = -1;
  let block = null;
  return {
    size,
    read(offset, length) {
      if (offset >= size || length <= 0) return new Uint8Array(0);
      const n = Math.min(length, size - offset);
      if (block && offset >= start && offset + n <= start + block.length) return block.subarray(offset - start, offset - start + n);
      if (n > BLOCK_BYTES) return readAt(offset, n);
      block = readAt(offset, Math.min(BLOCK_BYTES, size - offset));
      start = offset;
      return block.subarray(0, n);
    },
  };
}

/** A random-access source over a Blob or File (FileReaderSync, so workers only). */
export function blobSource(blob) {
  const reader = new FileReaderSync(); // eslint-disable-line no-undef
  return blockCached(blob.size, (offset, length) => new Uint8Array(reader.readAsArrayBuffer(blob.slice(offset, offset + length))));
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
    const n = access.read(out, { at: offset });
    return n === length ? out : out.subarray(0, n);
  });
}

/** dcmnorm's {size, read(offset, length)} over a WorkerReadable (an "opfs" one opened by openReadable). */
export function toSyncSource(r) {
  switch (r && r.kind) {
    case "bytes":
      return bytesSource(r.bytes);
    case "file":
      return blobSource(r.file);
    case "opfs":
      if (!r.access) throw new Error("an opfs WorkerReadable needs openReadable(r) before toSyncSource(r)");
      return accessSource(r.access);
    default:
      throw new Error(`unknown WorkerReadable kind: ${r && r.kind}`);
  }
}

/** The whole file (a copy only where the source has to read one). */
export function readAll(r) {
  if (r && r.kind === "bytes") return r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes);
  if (r && r.kind === "file") return new Uint8Array(new FileReaderSync().readAsArrayBuffer(r.file)); // eslint-disable-line no-undef
  const source = toSyncSource(r);
  return source.read(0, source.size);
}

/**
 * Opens what an "opfs" readable needs to be read synchronously (workers only); any other readable is returned as is.
 * Rejects with {code: "LOCAL_OPFS_UNSUPPORTED"} where the browser can't open a read-only access handle.
 */
export async function openReadable(r) {
  if (!r || r.kind !== "opfs" || r.access) return r;
  let access;
  try {
    access = await r.handle.createSyncAccessHandle({ mode: "read-only" });
  } catch (error) {
    // createSyncAccessHandle's options ({mode: "read-only"}, which lets several workers read one file at once) came in
    // Chromium 121; an older one throws a TypeError for them. Without "read-only" a second worker's handle on the same
    // file would fail, so the readable is refused in plain words instead.
    if (error instanceof TypeError) {
      const unsupported = new Error("OPFS read-only access needs Chromium 121 or later");
      unsupported.code = "LOCAL_OPFS_UNSUPPORTED";
      unsupported.cause = error;
      throw unsupported;
    }
    throw error;
  }
  return { ...r, access };
}

export function closeReadable(r) {
  if (r && r.kind === "opfs" && r.access) {
    try {
      r.access.close();
    } catch {
      // already closed
    }
  }
}

async function blobOf(r) {
  if (r.kind === "file") return r.file;
  if (r.kind === "opfs") return r.handle.getFile();
  throw new Error(`unknown WorkerReadable kind: ${r && r.kind}`);
}

/** Bytes offset .. offset+length of a readable (cut short at its end), on the page. */
export async function readRange(r, offset, length) {
  if (r && r.kind === "bytes") return bytesSource(r.bytes).read(offset, length).slice();
  const blob = await blobOf(r);
  return new Uint8Array(await blob.slice(offset, offset + Math.max(0, length)).arrayBuffer());
}

/** The same file as a "bytes" readable (reads it whole: for small files, tests, and hosts without workers). */
export async function toBytesReadable(r) {
  if (r && r.kind === "bytes") return r;
  return { kind: "bytes", bytes: new Uint8Array(await (await blobOf(r)).arrayBuffer()) };
}
